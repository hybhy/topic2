#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P2 多图拼接（P6 自己做的版本）：35 张俯拍原片 → 一张底图。

任务书 P2 的要求：ORB 特征 + 汉明距离匹配 + RANSAC 单应，映射到统一画布，检查累计偏移，融合接缝，
裁去无效边界；交付底图 JPG、map.json（地址、map_id、宽高）、homography.json（每张原图到最终底图的 H）。

这批素材的两个坑（都是实测出来的）：
  - 广场地砖高度重复。一对照片的匹配点做 RANSAC，除了真解还会有「错开一格地砖」的伪解，内点也不少
    （例如 002→006 真解 758 个内点，伪解 336 个），单看一对分不清。
  - P1 的 GPS 四角表把所有照片的偏航都记成 -13.6°，实际无人机偏航在飞行中漂了约 12°（img_001 地砖缝横平竖直，
    img_035 斜了 12°）。GPS 先验对后面的行能偏出 500～600 px，既不能当门限，也不能拿来否定一个解。

所以流程是这样：
  1. 读 P1 的 photo_corners_gps.csv，算每张照片「像素 → 当地平面(米)」的 GPS 先验单应 G，只用来挑候选对
     （地面覆盖有重叠的才配）和给解做最粗的合理性核对。
  2. 每张图提 ORB；候选对做汉明距离 KNN 匹配（互相最近 + 比率测试），序列 RANSAC 取前 3 个候选单应，
     留下尺度≈1、没有镜像、透视项不大的。
  3. 全局对齐靠相互印证：从参考图出发，一张图只有当「至少两条独立的边给出一致的变换」时才接入；
     两端都已对齐的边，哪个候选模型闭合差在容差内就选哪个，都不行就丢弃。然后用全部留下的边做两轮
     全局平差（LM，每张图一个单应，参考图固定），把回路误差摊平。闭合差就是任务书要检查的累计偏移。
  4. 投到统一画布（参考图像素系，地砖缝是正的），每个像素归给离边界最远的那张图，多频段融合接缝；
     裁到有效区域内最大的矩形。
  5. 输出 base_map.jpg、map.json、homography.json（原图像素 → 最终底图像素，已含画布平移和裁切）和 qa/ 检查图、报告。

用法（numpy / opencv 用 workspace/.tools/py 下的轮子，PYTHONPATH 指过去）：
  python3 stitch.py --img-dir <原片目录> --gps-csv <photo_corners_gps.csv> --out-dir <输出目录> [--work-dir 缓存目录]
可选：--force 忽略缓存重算；--blend multiband|feather；--qa-pair 1,2 指定出内点分布图的照片对（默认内点最多的一对）。
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import sys
import time
from collections import Counter

import cv2
import numpy as np

EARTH_R = 6378137.0
EARTH_CIRC = 2 * math.pi * EARTH_R / 360.0  # 每度纬度的米数


def log(msg: str) -> None:
    print(time.strftime('%H:%M:%S'), msg, flush=True)


def read_gray(path: str) -> np.ndarray:
    return cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)


def read_color(path: str) -> np.ndarray:
    return cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)


def write_jpg(path: str, img: np.ndarray, quality: int = 92) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    ok, buf = cv2.imencode('.jpg', np.ascontiguousarray(img), [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        raise RuntimeError(f'JPEG 编码失败: {path}')
    buf.tofile(path)


def write_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


def apply_h(H: np.ndarray, pts) -> np.ndarray:
    """H 作用在一组 (N,2) 像素点上，返回 (N,2)。"""
    pts = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
    q = pts @ H[:, :2].T + H[:, 2]
    return q[:, :2] / q[:, 2:3]


def mat_angle(A: np.ndarray) -> float:
    """近似旋转矩阵的线性部分 → 旋转角（度）。"""
    U, _, Vt = np.linalg.svd(np.asarray(A, dtype=np.float64))
    R = U @ Vt
    return math.degrees(math.atan2(R[1, 0], R[0, 0]))


def image_corners(w: int, h: int) -> np.ndarray:
    """图像外沿的四个角（像素中心坐标系下图像覆盖 -0.5 … W-0.5）。"""
    return np.array([[-0.5, -0.5], [w - 0.5, -0.5], [w - 0.5, h - 0.5], [-0.5, h - 0.5]], dtype=np.float64)


# ---------------------------------------------------------------- 1. GPS 先验

def load_gps(csv_path: str, img_dir: str):
    """读 P1 的四角表，返回 (文件名列表, 每张图四角在当地平面上的坐标 (N,4,2) 顺序 TL,TR,BR,BL, 中心经纬度 (N,2))。"""
    with open(csv_path, encoding='utf-8-sig', newline='') as f:
        rows = [r for r in csv.DictReader(f) if r['photo_name'].lower().endswith('.jpg')]
    rows.sort(key=lambda r: os.path.basename(r['photo_name']))
    names = [os.path.basename(r['photo_name']) for r in rows]
    missing = [n for n in names if not os.path.exists(os.path.join(img_dir, n))]
    if missing:
        raise FileNotFoundError(f'原片目录里找不到: {missing}')
    lat0 = float(np.mean([float(r['center_lat']) for r in rows]))
    lon0 = float(np.mean([float(r['center_lon']) for r in rows]))
    kx = EARTH_CIRC * math.cos(math.radians(lat0))  # 每度经度的米数

    def to_xy(lat: str, lon: str) -> np.ndarray:
        return np.array([(float(lon) - lon0) * kx, -(float(lat) - lat0) * EARTH_CIRC])

    corners = np.array([[to_xy(r['TL_lat'], r['TL_lon']), to_xy(r['TR_lat'], r['TR_lon']),
                        to_xy(r['BR_lat'], r['BR_lon']), to_xy(r['BL_lat'], r['BL_lon'])] for r in rows])
    centers = np.array([[float(r['center_lat']), float(r['center_lon'])] for r in rows])
    return names, corners, centers


def gps_homography(corners_m: np.ndarray, w: int, h: int) -> np.ndarray:
    """照片像素 → 当地平面(米) 的先验单应。四角按图像外沿对应。"""
    return cv2.getPerspectiveTransform(image_corners(w, h).astype(np.float32),
                                       corners_m.astype(np.float32)).astype(np.float64)


def overlap_ratio(ca: np.ndarray, cb: np.ndarray) -> float:
    """两张照片地面覆盖的交集面积 / 单张面积。"""
    area, _ = cv2.intersectConvexConvex(ca.astype(np.float32), cb.astype(np.float32))
    return float(area) / float(cv2.contourArea(ca.astype(np.float32)))


def overlap_polygon(Gp: np.ndarray, w: int, h: int) -> np.ndarray:
    """图 i 中与图 j 重叠的多边形（图 i 像素系）。Gp 是 i→j 的单应。"""
    rect = image_corners(w, h).astype(np.float32)
    other = apply_h(np.linalg.inv(Gp), rect).astype(np.float32)
    _, poly = cv2.intersectConvexConvex(rect, other)
    if poly is None or len(poly) < 3:
        return np.zeros((0, 2))
    return poly.reshape(-1, 2).astype(np.float64)


# ---------------------------------------------------------------- 2. 特征与配对

def extract_features(img_dir: str, names, cfg, cache_dir: str):
    os.makedirs(cache_dir, exist_ok=True)
    orb = cv2.ORB_create(nfeatures=cfg.nfeatures, fastThreshold=cfg.fast_threshold)
    feats = []
    for name in names:
        cache = os.path.join(cache_dir, f'{name[:-4]}_orb{cfg.nfeatures}_f{cfg.fast_threshold}.npz')
        if os.path.exists(cache) and not cfg.force:
            z = np.load(cache)
            kps, des = z['kps'], z['des']
        else:
            g = read_gray(os.path.join(img_dir, name))
            kp, des = orb.detectAndCompute(g, None)
            kps = np.array([k.pt for k in kp], dtype=np.float32)
            des = des.astype(np.uint8)
            np.savez(cache, kps=kps, des=des)
        feats.append((kps, des))
    log(f'ORB 特征: {len(names)} 张，每张 {len(feats[0][0])} 个关键点（上限 {cfg.nfeatures}）')
    return feats


def ransac_models(pi, pj, cfg, k_max: int):
    """反复 RANSAC：每拿掉一个模型的内点就再找一次，最多给 k_max 个候选单应（i→j）。"""
    models = []
    remain = np.ones(len(pi), bool)
    for _ in range(k_max):
        if int(remain.sum()) < cfg.min_inliers:
            break
        idx = np.flatnonzero(remain)
        H, mask = cv2.findHomography(pi[idx], pj[idx], cv2.RANSAC, cfg.ransac_thr, maxIters=5000, confidence=0.999)
        if H is None or mask is None or abs(H[2, 2]) < 1e-12:
            break
        inl = mask.ravel().astype(bool)
        n = int(inl.sum())
        if n < cfg.min_inliers:
            break
        sel = idx[inl]
        H = H / H[2, 2]
        scale = math.sqrt(abs(np.linalg.det(H[:2, :2])))
        persp = abs(H[2, 0]) * cfg.img_w + abs(H[2, 1]) * cfg.img_h
        plausible = (cfg.scale_min <= scale <= cfg.scale_max and persp <= cfg.max_persp
                     and np.linalg.det(H[:2, :2]) > 0)
        models.append({'idx': sel, 'H': H, 'n': n, 'scale': scale, 'persp': persp, 'plausible': bool(plausible)})
        remain[sel] = False
    return models


def match_pair(fei, fej, Gp: np.ndarray, cfg):
    """一对照片：汉明距离 KNN + 互相最近 + 比率测试 → 序列 RANSAC，返回候选单应列表（按内点数降序）。

    候选只做最粗的物理核对：尺度在 [scale_min, scale_max]、没有镜像、透视项不大、离 GPS 先验不超过 max_disp。
    哪个候选是真的留给全局对齐去印证（见 robust_align）。
    """
    ki, di = fei
    kj, dj = fej
    bf = cv2.BFMatcher(cv2.NORM_HAMMING)
    m_ij = bf.knnMatch(di, dj, k=2)
    m_ji = bf.knnMatch(dj, di, k=2)
    rt = cfg.ratio
    rev = {b[0].queryIdx: b[0].trainIdx for b in m_ji if len(b) == 2 and b[0].distance < rt * b[1].distance}
    good = [(a[0].queryIdx, a[0].trainIdx) for a in m_ij
            if len(a) == 2 and a[0].distance < rt * a[1].distance and rev.get(a[0].trainIdx) == a[0].queryIdx]
    stats = {'good': len(good), 'models': []}
    if len(good) < cfg.min_inliers:
        stats['why'] = f'比率测试后只剩 {len(good)} 对'
        return [], stats
    pi = ki[[a for a, _ in good]].astype(np.float64)
    pj = kj[[b for _, b in good]].astype(np.float64)
    ov = overlap_polygon(Gp, cfg.img_w, cfg.img_h)
    if len(ov) > 64:
        ov = ov[np.linspace(0, len(ov) - 1, 64).astype(int)]
    gps_ov = apply_h(Gp, ov) if len(ov) else ov
    cands = []
    for m in ransac_models(pi, pj, cfg, cfg.k_models):
        disp = float(np.linalg.norm(apply_h(m['H'], ov) - gps_ov, axis=1).mean()) if len(ov) else float('inf')
        ok = m['plausible'] and disp <= cfg.max_disp
        entry = {'n': m['n'], 'scale': round(m['scale'], 4), 'persp': round(m['persp'], 4), 'disp_px': round(disp, 1)}
        if ok:
            cands.append({'q': pi[m['idx']], 'p': pj[m['idx']], 'H': m['H'], 'n': m['n'], 'disp': disp})
            stats['models'].append(entry)  # 只记通过的，序号和缓存文件里的 q{k}/p{k}/H{k} 对应
        else:
            stats.setdefault('rejected_models', []).append(entry)
    cands.sort(key=lambda c: -c['n'])
    stats['models'].sort(key=lambda e: -e['n'])
    if not cands:
        stats['why'] = '候选模型都没通过尺度/镜像/透视/GPS 核对'
    return cands, stats


def match_all(feats, G, corners_m, names, cfg, work_dir: str):
    """所有候选对（GPS 覆盖重叠 ≥ min_overlap）两两匹配，结果缓存到 work_dir/pairs。"""
    pdir = os.path.join(work_dir, 'pairs')
    os.makedirs(pdir, exist_ok=True)
    n = len(names)
    cands_pairs = [(i, j) for i in range(n) for j in range(i + 1, n) if overlap_ratio(corners_m[i], corners_m[j]) >= cfg.min_overlap]
    log(f'候选对: {len(cands_pairs)}（GPS 重叠 ≥ {cfg.min_overlap:.0%}，共 {n * (n - 1) // 2} 对）')
    tag = os.path.join(work_dir, 'pairs_done.json')
    sig = json.dumps({k: getattr(cfg, k) for k in ('nfeatures', 'fast_threshold', 'ratio', 'ransac_thr', 'min_overlap',
                                                    'min_inliers', 'scale_min', 'scale_max', 'max_disp', 'max_persp',
                                                    'k_models')})
    done = {}
    if os.path.exists(tag) and not cfg.force:
        with open(tag, encoding='utf-8') as f:
            done = json.load(f)
        if done.get('_params') != sig:  # 参数变了，缓存作废
            done = {}
    done['_params'] = sig
    edges, all_stats, t0 = {}, {}, time.time()
    for cnt, (i, j) in enumerate(cands_pairs, 1):
        cache = os.path.join(pdir, f'{i:02d}_{j:02d}.npz')
        key = f'{i:02d}_{j:02d}'
        if key in done and os.path.exists(cache):
            res = done[key]
        else:
            cands, st = match_pair(feats[i], feats[j], np.linalg.inv(G[j]) @ G[i], cfg)
            res = {'ok': bool(cands), **st}
            arrays = {}
            for ci, c in enumerate(cands):
                arrays.update({f'q{ci}': c['q'].astype(np.float32), f'p{ci}': c['p'].astype(np.float32), f'H{ci}': c['H']})
            np.savez(cache, **arrays)
            done[key] = res
            if cnt % 20 == 0:
                with open(tag, 'w', encoding='utf-8') as f:
                    json.dump(done, f, ensure_ascii=False)
        all_stats[(i, j)] = res
        if res['ok']:
            z = np.load(cache)
            cands = [{'q': z[f'q{ci}'].astype(np.float64), 'p': z[f'p{ci}'].astype(np.float64), 'H': z[f'H{ci}'],
                      'n': res['models'][ci]['n'], 'disp': res['models'][ci]['disp_px']}
                     for ci in range(len(res['models']))]
            edges[(i, j)] = {'cands': cands, 'chosen': None, 'close': None}
        if cnt % 50 == 0 or cnt == len(cands_pairs):
            log(f'  匹配 {cnt}/{len(cands_pairs)}，有候选的 {len(edges)} 对，{time.time() - t0:.0f}s')
    with open(tag, 'w', encoding='utf-8') as f:
        json.dump(done, f, ensure_ascii=False)
    return edges, all_stats


# ---------------------------------------------------------------- 3. 全局对齐

def robust_align(n: int, edges, cfg):
    """全局对齐（相互印证）。返回 (参考图序号, 各图→画布的单应列表, 未接入的图)。

    - 接入规则：未对齐的图 k，把它每条边、每个候选模型都换算成「k → 画布」的提议，把彼此一致（在 k 的角点上
      相差 ≤ attach_tol）的提议归成一簇；总内点最多的一簇如果有 ≥ 2 条独立的边，就按它接入。
      只有一条边时，要求这条边没有第二个候选且内点数 ≥ solo_min_inliers。
    - 选边规则：两端都已对齐的边，哪个候选模型的闭合差（内点经各自变换落到画布后的不一致）最小就选哪个，
      超过 close_tol 的整条边丢弃。
    """
    def total(i):
        return sum(e['cands'][0]['n'] for (a, b), e in edges.items() if i in (a, b) and e['cands'])

    ref = max(range(n), key=total)
    Hs = [None] * n
    Hs[ref] = np.eye(3)
    probe = np.vstack([image_corners(cfg.img_w, cfg.img_h), [[cfg.img_w / 2, cfg.img_h / 2]]])
    attach_log = {}
    # 种子：参考图和它与内点最多的一条边连着的图（要求主候选压倒次候选）。之后全靠「≥2 条边一致」往外长，
    # 种子选错了也不要紧：收敛后哪个图一条一致边都没有，就摘掉重新接。
    seed_edges = sorted(((a, b) for (a, b), e in edges.items() if ref in (a, b) and e['cands']
                         and (len(e['cands']) == 1 or e['cands'][0]['n'] >= 3 * e['cands'][1]['n'])),
                        key=lambda ab: -edges[ab]['cands'][0]['n'])
    if seed_edges:
        a, b = seed_edges[0]
        other = b if a == ref else a
        Hc = edges[seed_edges[0]]['cands'][0]['H']  # a → b
        Hs[other] = Hc if a == other else np.linalg.inv(Hc)
        attach_log[other] = {'seed': True}

    def disagree(H1, H2):
        return float(np.linalg.norm(apply_h(H1, probe) - apply_h(H2, probe), axis=1).mean())

    def closure(i, j, c):
        return float(np.linalg.norm(apply_h(Hs[j], c['p']) - apply_h(Hs[i], c['q']), axis=1).mean())

    while True:
        changed = False
        for (i, j), e in edges.items():  # A：两端都已对齐的边，选候选（记序号）或丢弃
            if Hs[i] is None or Hs[j] is None:
                continue
            best, best_err = None, float('inf')
            for ci, c in enumerate(e['cands']):
                err = closure(i, j, c)
                if err < best_err:
                    best, best_err = ci, err
            new = best if best_err <= cfg.close_tol else None
            if e['chosen'] != new:
                e['chosen'], e['close'] = new, best_err
                changed = True
        for k in range(n):  # 一条一致边都没有的图摘掉，让 B 重新接
            if k != ref and Hs[k] is not None and not any(e['chosen'] is not None and k in (i, j) for (i, j), e in edges.items()):
                Hs[k] = None
                attach_log.pop(k, None)
                changed = True

        def best_cluster(k):  # 未对齐的图 k：所有「k → 画布」的提议里，总内点最多的一致簇
            props = []
            for (a, b), e in edges.items():
                if k not in (a, b) or not e['cands']:
                    continue
                other = b if a == k else a
                if Hs[other] is None:
                    continue
                for c in e['cands']:
                    props.append((Hs[other] @ (c['H'] if a == k else np.linalg.inv(c['H'])), (a, b), c['n']))
            if not props:
                return 0, 0, None, None, 0
            best_score, best_set = -1, []
            for x, (Hx, _, _) in enumerate(props):
                S_ = [y for y, (Hy, _, _) in enumerate(props) if disagree(Hx, Hy) <= cfg.attach_tol]
                score = sum(props[y][2] for y in S_)
                n_edges = len({props[y][1] for y in S_})
                if (score, n_edges) > (best_score, len({props[y][1] for y in best_set})):
                    best_score, best_set = score, S_
            top = max(best_set, key=lambda y: props[y][2])
            return len({props[y][1] for y in best_set}), int(best_score), props[top][0], edges[props[top][1]], len(props)

        while True:  # B1：先用「≥ 2 条独立的边一致」接到接不动为止
            attached = False
            for k in range(n):
                if Hs[k] is not None:
                    continue
                n_edges, score, Hk, _, n_props = best_cluster(k)
                if n_edges >= 2:
                    Hs[k] = Hk
                    attach_log[k] = {'edges_agreeing': n_edges, 'inliers_sum': score, 'proposals': n_props}
                    attached = changed = True
            if not attached:
                break
        for k in range(n):  # B2：剩下的图允许单边接入，但要求这条边没有第二个候选且内点够多
            if Hs[k] is not None:
                continue
            n_edges, score, Hk, edge_top, n_props = best_cluster(k)
            if n_edges == 1 and len(edge_top['cands']) == 1 and edge_top['cands'][0]['n'] >= cfg.solo_min_inliers:
                Hs[k] = Hk
                attach_log[k] = {'edges_agreeing': 1, 'inliers_sum': score, 'proposals': n_props, 'solo': True}
                changed = True
        if not changed:
            break
    return ref, Hs, attach_log


def consistent(edges):
    """已经选定候选模型的边：[(i, j, 候选)]"""
    return [(i, j, e['cands'][e['chosen']]) for (i, j), e in edges.items() if e['chosen'] is not None]


def loop_stats(Hs, triples):
    """每条边的内点经各自的变换落到画布后还差多少（像素）。非树边上的差就是回路闭合差（累计偏移）。"""
    out = {}
    for (i, j, c) in triples:
        r = np.linalg.norm(apply_h(Hs[j], c['p']) - apply_h(Hs[i], c['q']), axis=1)
        out[f'{i:02d}_{j:02d}'] = {'i': i, 'j': j, 'n': c['n'], 'mean': float(r.mean()), 'rms': float(np.sqrt((r ** 2).mean())),
                                   'p95': float(np.percentile(r, 95)), 'max': float(r.max())}
    return out


def bundle_adjust(Hs, triples, ref: int, norm, cfg, rng):
    """全局平差：每张图一个单应（参考图固定），最小化所有边的内点在画布上的不一致（伪 Huber，LM）。"""
    free = [k for k, H in enumerate(Hs) if H is not None and k != ref]
    col = {k: 8 * idx for idx, k in enumerate(free)}
    dim = 8 * len(free)
    cnorm = norm[ref]
    s = float(cnorm[0, 0]) ** -1  # 归一化的尺度（像素）
    Hn = {k: cnorm @ Hs[k] @ np.linalg.inv(norm[k]) for k in range(len(Hs)) if Hs[k] is not None}
    E = []
    for (i, j, c) in triples:
        q, p = c['q'], c['p']
        if len(q) > cfg.ba_max_pts:
            sel = rng.choice(len(q), cfg.ba_max_pts, replace=False)
            q, p = q[sel], p[sel]
        E.append((i, j, apply_h(norm[i], q), apply_h(norm[j], p)))

    def proj(H, pts):
        x, y = pts[:, 0], pts[:, 1]
        X = H[0, 0] * x + H[0, 1] * y + H[0, 2]
        Y = H[1, 0] * x + H[1, 1] * y + H[1, 2]
        W = H[2, 0] * x + H[2, 1] * y + 1.0
        u, v = X / W, Y / W
        J = np.zeros((len(x), 2, 8))
        J[:, 0, 0] = x / W; J[:, 0, 1] = y / W; J[:, 0, 2] = 1.0 / W
        J[:, 1, 3] = x / W; J[:, 1, 4] = y / W; J[:, 1, 5] = 1.0 / W
        J[:, 0, 6] = -u * x / W; J[:, 0, 7] = -u * y / W
        J[:, 1, 6] = -v * x / W; J[:, 1, 7] = -v * y / W
        return np.stack([u, v], 1), J

    def unpack(x):
        for idx, k in enumerate(free):
            Hn[k] = np.append(x[8 * idx:8 * idx + 8], 1.0).reshape(3, 3)

    def residuals(x):
        unpack(x)
        out = []
        for (i, j, qn, pn) in E:
            ui, Ji = proj(Hn[i], qn)
            uj, Jj = proj(Hn[j], pn)
            out.append((i, j, (uj - ui) * s, Ji * s, Jj * s))
        return out

    def rho(r):
        d = np.sqrt((r ** 2).sum(1)) + 1e-12
        return cfg.huber_px ** 2 * (np.sqrt(1.0 + (d / cfg.huber_px) ** 2) - 1.0), 1.0 / np.sqrt(1.0 + (d / cfg.huber_px) ** 2)

    x = np.concatenate([Hn[k].ravel()[:8] for k in free])
    res = residuals(x)
    cost = float(sum(rho(r)[0].sum() for _, _, r, _, _ in res))
    lam = 1e-3
    hist = []
    for it in range(cfg.ba_iters):
        JtJ = np.zeros((dim, dim))
        Jtr = np.zeros(dim)
        for (i, j, r, Ji, Jj) in res:
            w = rho(r)[1][:, None]
            cols, Ks = [], []
            if i != ref:
                Ks.append(-Ji); cols += list(range(col[i], col[i] + 8))
            if j != ref:
                Ks.append(Jj); cols += list(range(col[j], col[j] + 8))
            K = np.concatenate(Ks, axis=2) * w[:, :, None]
            c = np.array(cols)
            JtJ[np.ix_(c, c)] += np.einsum('mki,mkj->ij', K, K)
            Jtr[c] += np.einsum('mki,mk->i', K, r)
        improved, rel = False, 0.0
        for _ in range(10):
            A = JtJ + lam * np.diag(np.diag(JtJ) + 1e-9)
            try:
                dx = np.linalg.solve(A, -Jtr)
            except np.linalg.LinAlgError:
                lam *= 10
                continue
            res_new = residuals(x + dx)
            cost_new = float(sum(rho(r)[0].sum() for _, _, r, _, _ in res_new))
            if cost_new < cost:
                rel = (cost - cost_new) / cost
                x, res, cost = x + dx, res_new, cost_new
                lam = max(lam / 3.0, 1e-12)
                improved = True
                break
            lam *= 10
        rms = math.sqrt(float(np.mean(np.concatenate([np.sum(r ** 2, 1) for _, _, r, _, _ in res]))) / 2)
        hist.append({'iter': it, 'cost': cost, 'rms_px': rms, 'lambda': lam})
        log(f'  平差 {it + 1:2d}: 残差 RMS {rms:.3f}px  cost {cost:.1f}  λ {lam:.1e}')
        if not improved or rel < cfg.ba_tol:
            break
    unpack(x)
    out = list(Hs)
    for k in free:
        out[k] = np.linalg.inv(cnorm) @ Hn[k] @ norm[k]
    return out, hist


# ---------------------------------------------------------------- 4. 融合与裁边

def estimate_gains(img_dir: str, names, triples, cfg) -> np.ndarray:
    """各图亮度匀色：重叠区均值相等的最小二乘（对数域），参考图均值为 0，再取回指数。"""
    scale = 0.125
    small = []
    for name in names:
        g = read_gray(os.path.join(img_dir, name))
        small.append(cv2.resize(g, (cfg.img_w // 8, cfg.img_h // 8), interpolation=cv2.INTER_AREA).astype(np.float32))
    rows, rhs, used = [], [], 0
    for (i, j, c) in triples:
        if c['n'] < 200:
            continue
        ov_i = overlap_polygon(c['H'], cfg.img_w, cfg.img_h)
        if len(ov_i) < 3:
            continue
        ov_j = apply_h(c['H'], ov_i)
        mi = np.zeros(small[0].shape, np.uint8); cv2.fillPoly(mi, [np.round(ov_i * scale).astype(np.int32)], 1)
        mj = np.zeros(small[0].shape, np.uint8); cv2.fillPoly(mj, [np.round(ov_j * scale).astype(np.int32)], 1)
        if mi.sum() < 200 or mj.sum() < 200:
            continue
        a, b = float(small[i][mi > 0].mean()), float(small[j][mj > 0].mean())
        if a <= 1 or b <= 1:
            continue
        row = np.zeros(len(names))
        row[i], row[j] = -1.0, 1.0
        rows.append(row); rhs.append(math.log(a / b)); used += 1
    if not rows:
        return np.ones(len(names))
    g, *_ = np.linalg.lstsq(np.array(rows), np.array(rhs), rcond=None)
    g -= g.mean()
    gains = np.exp(np.clip(g, math.log(0.85), math.log(1.18)))
    log(f'亮度匀色: {used} 条边，增益范围 {gains.min():.4f} ~ {gains.max():.4f}')
    return gains


def canvas_box(Hs, cfg):
    """所有图落到画布后的外接框 (x0, y0, x1, y1)，画布 = 参考图像素系。"""
    allc = np.vstack([apply_h(H, image_corners(cfg.img_w, cfg.img_h)) for H in Hs if H is not None])
    return (math.floor(allc[:, 0].min()), math.floor(allc[:, 1].min()),
            math.ceil(allc[:, 0].max()), math.ceil(allc[:, 1].max()))


def render(img_dir: str, names, Hpx, gains, w_c: int, h_c: int, cfg):
    """把各图投到画布并融合。返回 (BGR uint8, 有效区掩码, 覆盖张数图, 分区标签图)。"""
    ones = np.full((cfg.img_h, cfg.img_w), 255, np.uint8)
    cover = np.zeros((h_c, w_c), np.uint8)
    best = np.zeros((h_c, w_c), np.float32)
    label = np.full((h_c, w_c), 255, np.uint8)
    t0 = time.time()
    # 第一遍：每张图的有效区和「离自己边界多远」，每个像素归给离边界最远的那张（就是离图中心最近的那张）
    for k, H in enumerate(Hpx):
        if H is None:
            continue
        m = cv2.warpPerspective(ones, H, (w_c, h_c), flags=cv2.INTER_NEAREST)
        m = cv2.erode(m, np.ones((3, 3), np.uint8))
        dist = cv2.distanceTransform(m, cv2.DIST_L2, 5)
        cover += (m > 0).astype(np.uint8)
        upd = dist > best
        best[upd] = dist[upd]
        label[upd] = k
    log(f'分区: {time.time() - t0:.0f}s，覆盖张数 最多 {int(cover.max())}，中位 {int(np.median(cover[cover > 0]))}')
    valid = cv2.erode((cover > 0).astype(np.uint8), np.ones((3, 3), np.uint8))

    if cfg.blend == 'multiband':
        # MultiBandBlender 只吃 16SC3 / 8UC3：乘 64 存 int16 保住增益的小数精度，出来再除回去
        blender = cv2.detail.MultiBandBlender(0, cfg.num_bands, cv2.CV_32F)
        blender.prepare((0, 0, w_c, h_c))
        fed = 0
        for k, H in enumerate(Hpx):
            if H is None:
                continue
            img = read_color(os.path.join(img_dir, names[k])).astype(np.float32)
            if abs(gains[k] - 1.0) > 1e-4:
                img *= gains[k]
            warped = cv2.warpPerspective(img, H, (w_c, h_c), flags=cv2.INTER_LINEAR)
            m = cv2.erode(cv2.warpPerspective(ones, H, (w_c, h_c), flags=cv2.INTER_NEAREST), np.ones((5, 5), np.uint8))
            mask = ((label == k) & (m > 0)).astype(np.uint8) * 255
            blender.feed(np.round(warped * 64.0).astype(np.int16), mask, (0, 0))
            del warped
            fed += 1
            if fed % 10 == 0:
                log(f'  融合 {fed}')
        dst, dst_mask = blender.blend(None, None)
        out = np.clip(dst / 64.0, 0, 255).astype(np.uint8)
        del dst
        valid &= (dst_mask > 0).astype(np.uint8)
    else:
        acc = np.zeros((h_c, w_c, 3), np.float32)
        wacc = np.zeros((h_c, w_c), np.float32)
        for k, H in enumerate(Hpx):
            if H is None:
                continue
            img = read_color(os.path.join(img_dir, names[k])).astype(np.float32) * gains[k]
            warped = cv2.warpPerspective(img, H, (w_c, h_c), flags=cv2.INTER_LINEAR)
            m = cv2.warpPerspective(ones, H, (w_c, h_c), flags=cv2.INTER_NEAREST)
            w = cv2.distanceTransform(cv2.erode(m, np.ones((3, 3), np.uint8)), cv2.DIST_L2, 5)
            acc += warped * w[:, :, None]
            wacc += w
        out = np.zeros_like(acc)
        nz = wacc > 0
        out[nz] = acc[nz] / wacc[nz][:, None]
        out = np.clip(out, 0, 255).astype(np.uint8)
    return out, valid, cover, label


def max_rect(valid: np.ndarray, stride: int = 4, win: int = 16):
    """有效区内面积最大的轴对齐矩形 (x0, y0, x1, y1)。先在 stride 倍缩小的掩码上用直方图法找近似解，
    再在原分辨率上以它为起点做坐标下降精修（用积分图 O(1) 判断一块是否全有效）。"""
    h, w = valid.shape
    S = valid.astype(np.int32).cumsum(0).cumsum(1)
    S = np.pad(S, ((1, 0), (1, 0)))
    hs, ws = h // stride, w // stride
    # 缩小图：一个 stride×stride 块全有效才算有效（积分图求块和）
    small = (S[stride:stride * hs + 1:stride, stride:stride * ws + 1:stride]
             - S[0:stride * hs:stride, stride:stride * ws + 1:stride]
             - S[stride:stride * hs + 1:stride, 0:stride * ws:stride]
             + S[0:stride * hs:stride, 0:stride * ws:stride]) == stride * stride
    small = small.astype(np.int32)
    heights = np.zeros(ws, np.int32)
    best = (0, 0, 0, 0, 0)
    for r in range(hs):
        heights = (heights + 1) * small[r]
        stack = []
        for c in range(ws + 1):
            cur = int(heights[c]) if c < ws else 0
            left = c
            while stack and stack[-1][1] >= cur:
                idx, hh = stack.pop()
                area = hh * (c - idx)
                if area > best[0]:
                    best = (area, idx * stride, (r + 1 - hh) * stride, c * stride, (r + 1) * stride)
                left = idx
            if not stack or cur > stack[-1][1]:
                stack.append((left, cur))
    x0, y0, x1, y1 = best[1:]

    # 原分辨率精修：轮流动上下边（列方向全有效的最长段）和左右边（行方向全有效的最长段）
    def h_run(ya, yb, xc):
        okv = (S[yb, 1:] - S[ya, 1:] - S[yb, :-1] + S[ya, :-1]) == (yb - ya)
        l = xc
        while l > 0 and okv[l - 1]:
            l -= 1
        r = xc
        while r < w and okv[r]:
            r += 1
        return l, r

    def v_run(xa, xb, yc):
        okv = (S[1:, xb] - S[1:, xa] - S[:-1, xb] + S[:-1, xa]) == (xb - xa)
        t = yc
        while t > 0 and okv[t - 1]:
            t -= 1
        b = yc
        while b < h and okv[b]:
            b += 1
        return t, b

    best_area = (x1 - x0) * (y1 - y0)
    for _ in range(6):
        xc, yc = (x0 + x1) // 2, (y0 + y1) // 2
        improved = False
        for ya in range(max(0, y0 - win), min(h, y0 + win + 1)):
            for yb in range(max(ya + 1, y1 - win), min(h + 1, y1 + win + 1)):
                l, r = h_run(ya, yb, xc)
                if (r - l) * (yb - ya) > best_area:
                    best_area, x0, y0, x1, y1, improved = (r - l) * (yb - ya), l, ya, r, yb, True
        for xa in range(max(0, x0 - win), min(w, x0 + win + 1)):
            for xb in range(max(xa + 1, x1 - win), min(w + 1, x1 + win + 1)):
                t, b = v_run(xa, xb, yc)
                if (xb - xa) * (b - t) > best_area:
                    best_area, x0, y0, x1, y1, improved = (xb - xa) * (b - t), xa, t, xb, b, True
        if not improved:
            break
    return x0, y0, x1, y1


def qa_outputs(img_dir: str, names, Hfinal, triples, ref, canvas, cover, label, crop, out_dir, cfg):
    qa = os.path.join(out_dir, 'qa')
    os.makedirs(qa, exist_ok=True)
    x0, y0, x1, y1 = crop
    # 1. 总览：成图缩小 + 每张原图的落位框 + 参考图标记
    sc = min(1.0, 2200.0 / (x1 - x0))
    ov = cv2.resize(canvas[y0:y1, x0:x1], (int((x1 - x0) * sc), int((y1 - y0) * sc)), interpolation=cv2.INTER_AREA)
    for k, H in enumerate(Hfinal):
        if H is None:
            continue
        pts = (apply_h(H, image_corners(cfg.img_w, cfg.img_h)) * sc).astype(np.int32)
        cv2.polylines(ov, [pts], True, (0, 0, 255) if k == ref else (0, 200, 255), 2, cv2.LINE_AA)
    cv2.imwrite(os.path.join(qa, 'overview_footprints.jpg'), ov, [cv2.IMWRITE_JPEG_QUALITY, 88])
    # 2. 覆盖张数热力图
    hm = cv2.applyColorMap(np.clip(cover.astype(np.float32) * 255.0 / max(1, int(cover.max())), 0, 255).astype(np.uint8), cv2.COLORMAP_JET)
    hm[cover == 0] = 0
    cv2.putText(hm, f'images covering each pixel (max {int(cover.max())})', (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (255, 255, 255), 3)
    cv2.imwrite(os.path.join(qa, 'coverage.png'), cv2.resize(hm, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA))
    # 3. 1:1 接缝抽查：参考图和它各条边的分界处各切一块，分区边界描红
    tiles = []
    neigh = sorted({j if i == ref else i for (i, j, _) in triples if i == ref or j == ref})
    c_ref = apply_h(Hfinal[ref], [[cfg.img_w / 2, cfg.img_h / 2]])[0]
    for nb in neigh[:8]:
        c_nb = apply_h(Hfinal[nb], [[cfg.img_w / 2, cfg.img_h / 2]])[0]
        X, Y = [int(v) for v in (c_ref + c_nb) / 2]
        if X - 300 < x0 or Y - 300 < y0 or X + 300 > x1 or Y + 300 > y1:
            continue
        tile = canvas[Y - 300:Y + 300, X - 300:X + 300].copy()
        lab = label[Y - 300:Y + 300, X - 300:X + 300]
        border = (lab != np.roll(lab, 1, 0)) | (lab != np.roll(lab, 1, 1))  # 分区边界
        border = cv2.dilate(border.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        tile[border] = (0, 0, 255)
        cv2.putText(tile, f'{names[ref][:7]}|{names[nb][:7]}', (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 255), 2)
        tiles.append(tile)
    if tiles:
        while len(tiles) % 4:
            tiles.append(np.zeros_like(tiles[0]))
        write_jpg(os.path.join(qa, 'seam_tiles_1to1.jpg'), np.vstack([np.hstack(tiles[r:r + 4]) for r in range(0, len(tiles), 4)]), 90)
    # 4. 一对照片的内点分布 + 叠加预览（任务书 P2-03）
    if cfg.qa_pair:
        i, j = cfg.qa_pair
    else:
        i, j = max(((i, j) for (i, j, _) in triples), key=lambda k: next(c['n'] for a, b, c in triples if (a, b) == k))
    c = next((c for a, b, c in triples if (a, b) == (i, j)), None)
    if c is None:  # 指定的那对没被选中，就退到内点最多的一对
        i, j, c = max(triples, key=lambda t: t[2]['n'])
    if c is not None:
        a = read_color(os.path.join(img_dir, names[i]))
        b = read_color(os.path.join(img_dir, names[j]))
        s = 0.25
        a_s = cv2.resize(a, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        b_s = cv2.resize(b, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        lines = np.hstack([a_s, b_s])
        step = max(1, len(c['q']) // 400)
        for qi, pj in zip(c['q'][::step], c['p'][::step]):
            cv2.line(lines, (int(qi[0] * s), int(qi[1] * s)), (int(pj[0] * s) + a_s.shape[1], int(pj[1] * s)), (0, 220, 255), 1, cv2.LINE_AA)
        cv2.putText(lines, f'{names[i]} | {names[j]}  ORB+Hamming mutual+ratio, RANSAC inliers={c["n"]}', (10, 30),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)
        write_jpg(os.path.join(qa, f'pair_inliers_{i + 1:03d}_{j + 1:03d}.jpg'), lines, 88)
        Hji = np.linalg.inv(c['H'])
        bw = cv2.warpPerspective(b, Hji, (cfg.img_w, cfg.img_h), flags=cv2.INTER_LINEAR)
        mask = cv2.warpPerspective(np.full((cfg.img_h, cfg.img_w), 255, np.uint8), Hji, (cfg.img_w, cfg.img_h), flags=cv2.INTER_NEAREST) > 0
        blend = a.copy()
        blend[mask] = cv2.addWeighted(a, 0.5, bw, 0.5, 0)[mask]
        write_jpg(os.path.join(qa, f'pair_overlay_{i + 1:03d}_{j + 1:03d}.jpg'),
                  cv2.resize(blend, None, fx=0.3, fy=0.3, interpolation=cv2.INTER_AREA), 88)


def main():
    ap = argparse.ArgumentParser(description='P2 多图拼接（P6 版）')
    ap.add_argument('--img-dir', required=True)
    ap.add_argument('--gps-csv', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--work-dir', default='')
    ap.add_argument('--map-id', default='plaza_p6_stitch_v1')
    ap.add_argument('--map-file', default='base_map.jpg')
    ap.add_argument('--jpg-quality', type=int, default=92)
    ap.add_argument('--nfeatures', type=int, default=20000)
    ap.add_argument('--fast-threshold', type=int, default=20)
    ap.add_argument('--ratio', type=float, default=0.8, help='比率测试阈值')
    ap.add_argument('--ransac-thr', type=float, default=3.0, help='RANSAC 内点阈值（像素）')
    ap.add_argument('--k-models', type=int, default=3, help='每对照片最多保留几个候选单应')
    ap.add_argument('--min-overlap', type=float, default=0.25, help='GPS 判定重叠 ≥ 这个比例才配')
    ap.add_argument('--min-inliers', type=int, default=40)
    ap.add_argument('--scale-min', type=float, default=0.95)
    ap.add_argument('--scale-max', type=float, default=1.05)
    ap.add_argument('--max-disp', type=float, default=1500.0, help='候选模型离 GPS 先验的最大平均偏差（像素），只拦离谱的')
    ap.add_argument('--max-persp', type=float, default=0.15)
    ap.add_argument('--attach-tol', type=float, default=10.0, help='接入新图时各边提议允许的分歧（像素）')
    ap.add_argument('--close-tol', type=float, default=10.0, help='边的闭合差容差（像素），超过就丢弃')
    ap.add_argument('--close-tol-ba', type=float, default=5.0, help='平差后再筛一遍边的闭合差容差（像素）')
    ap.add_argument('--solo-min-inliers', type=int, default=300, help='只有一条边支持时要接入，该边至少要有这么多内点')
    ap.add_argument('--ba-max-pts', type=int, default=1200)
    ap.add_argument('--ba-iters', type=int, default=30)
    ap.add_argument('--ba-tol', type=float, default=1e-7)
    ap.add_argument('--huber-px', type=float, default=2.0)
    ap.add_argument('--blend', choices=['multiband', 'feather'], default='multiband')
    ap.add_argument('--num-bands', type=int, default=6)
    ap.add_argument('--qa-pair', default='')
    ap.add_argument('--force', action='store_true')
    cfg = ap.parse_args()
    cfg.qa_pair = tuple(int(v) - 1 for v in cfg.qa_pair.split(',')) if cfg.qa_pair else None
    if os.environ.get('P2_THREADS'):
        cv2.setNumThreads(int(os.environ['P2_THREADS']))
    work = cfg.work_dir or os.path.join(cfg.out_dir, '_work')
    os.makedirs(work, exist_ok=True)
    t_start = time.time()

    names, corners_m, centers = load_gps(cfg.gps_csv, cfg.img_dir)
    n = len(names)
    g0 = read_gray(os.path.join(cfg.img_dir, names[0]))
    cfg.img_w, cfg.img_h = g0.shape[1], g0.shape[0]
    del g0
    G = [gps_homography(corners_m[k], cfg.img_w, cfg.img_h) for k in range(n)]
    log(f'{n} 张原片 {cfg.img_w}×{cfg.img_h}；GPS 判定的覆盖范围 {np.ptp(corners_m[:, :, 0]):.1f} m × {np.ptp(corners_m[:, :, 1]):.1f} m')

    # 2. 特征与配对
    feats = extract_features(cfg.img_dir, names, cfg, os.path.join(work, 'features'))
    edges, all_stats = match_all(feats, G, corners_m, names, cfg, work)
    log(f'配对: {len(all_stats)} 对里 {len(edges)} 对有候选模型；'
        f'有 ≥2 个候选的 {sum(1 for e in edges.values() if len(e["cands"]) >= 2)} 对；'
        f'没候选的原因: {dict(Counter(s.get("why", "") for s in all_stats.values() if not s["ok"]))}')
    if not edges:
        sys.exit('没有任何照片对通过检查')

    # 3. 全局对齐：相互印证接入 → 回路检查 → 平差 → 再筛边 → 再平差
    ref, Hs, attach_log = robust_align(n, edges, cfg)
    lost = [k for k in range(n) if Hs[k] is None]
    log(f'参考图 {names[ref]}；接入 {n - len(lost)}/{n}' + (f'，未接入: {[names[k] for k in lost]}' if lost else ''))
    solo = [names[k] for k, v in attach_log.items() if v.get('solo')]
    if solo:
        log(f'  只有一条边支持就接入的图: {solo}')
    triples = consistent(edges)
    loops0 = loop_stats(Hs, triples)
    log(f'  平差前: 留下 {len(triples)}/{len(edges)} 条边（闭合差 ≤ {cfg.close_tol}px），丢弃 {len(edges) - len(triples)} 条；'
        f'闭合差 mean 中位 {np.median([v["mean"] for v in loops0.values()]):.2f}px，最大 {max(v["mean"] for v in loops0.values()):.2f}px')
    norm = [np.array([[1 / 2000.0, 0, -cfg.img_w / 4000.0], [0, 1 / 2000.0, -cfg.img_h / 4000.0], [0, 0, 1.0]]) for _ in range(n)]
    Hs, hist = bundle_adjust(Hs, triples, ref, norm, cfg, np.random.default_rng(0))
    for (i, j), e in edges.items():  # 平差后再筛一遍边
        if Hs[i] is None or Hs[j] is None:
            e['chosen'] = None
            continue
        best, best_err = None, float('inf')
        for ci, c in enumerate(e['cands']):
            err = float(np.linalg.norm(apply_h(Hs[j], c['p']) - apply_h(Hs[i], c['q']), axis=1).mean())
            if err < best_err:
                best, best_err = ci, err
        e['chosen'], e['close'] = (best if best_err <= cfg.close_tol_ba else None), best_err
    triples = consistent(edges)
    Hs, hist = bundle_adjust(Hs, triples, ref, norm, cfg, np.random.default_rng(0))
    loops1 = loop_stats(Hs, triples)
    swapped = [f'{names[i]}|{names[j]} #{e["chosen"]}' for (i, j), e in edges.items() if e['chosen'] not in (None, 0)]
    log(f'  平差后: 留下 {len(triples)}/{len(edges)} 条边（闭合差 ≤ {cfg.close_tol_ba}px）；'
        f'闭合差 mean 中位 {np.median([v["mean"] for v in loops1.values()]):.2f}px，最大 {max(v["mean"] for v in loops1.values()):.2f}px；'
        f'选用非首选候选的边 {len(swapped)} 条' + (f': {swapped}' if swapped else ''))
    if len(triples) < n - 1:
        sys.exit('留下的边不足以把所有图连起来')

    # 画布 = 参考图像素系平移到非负
    bx0, by0, bx1, by1 = canvas_box(Hs, cfg)
    w_c, h_c = bx1 - bx0, by1 - by0
    T = np.array([[1.0, 0, -bx0], [0, 1.0, -by0], [0, 0, 1.0]])
    Hpx = [None if H is None else T @ H for H in Hs]
    log(f'画布 {w_c}×{h_c}（参考图像素系，平移 ({-bx0}, {-by0})）')

    # 4. 匀色、融合、裁边
    gains = estimate_gains(cfg.img_dir, names, triples, cfg)
    canvas, valid, cover, label = render(cfg.img_dir, names, Hpx, gains, w_c, h_c, cfg)
    valid_area = int((valid > 0).sum())
    cx0, cy0, cx1, cy1 = max_rect(valid)
    crop_area = (cx1 - cx0) * (cy1 - cy0)
    log(f'裁边: 最大内接矩形 ({cx0}, {cy0})-({cx1}, {cy1}) = {cx1 - cx0}×{cy1 - cy0}，'
        f'占画布 {crop_area / (w_c * h_c):.1%}，占有效区 {crop_area / max(1, valid_area):.1%}')
    Tc = np.array([[1.0, 0, -cx0], [0, 1.0, -cy0], [0, 0, 1.0]])
    Hfinal = [None if H is None else Tc @ H for H in Hpx]
    Hfinal = [None if H is None else H / H[2, 2] for H in Hfinal]

    # 5. 输出
    final = np.ascontiguousarray(canvas[cy0:cy1, cx0:cx1])
    mh, mw = final.shape[:2]
    map_path = os.path.join(cfg.out_dir, cfg.map_file)
    write_jpg(map_path, final, cfg.jpg_quality)
    with open(map_path, 'rb') as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    gsd = {k: math.sqrt(abs(np.linalg.det((G[k] @ np.linalg.inv(Hfinal[k]))[:2, :2]))) for k in range(n) if Hfinal[k] is not None}

    def map_to_m(pt):
        return apply_h(G[ref] @ np.linalg.inv(Hfinal[ref]), [pt])[0]

    d = map_to_m([mw / 2, 0]) - map_to_m([mw / 2, mh / 2])
    up_bearing = math.degrees(math.atan2(d[0], -d[1]))  # 地图「上」方向的方位角（从北顺时针）
    gsd_med = float(np.median(list(gsd.values())))

    def hlist(H):
        return [[float(v) for v in row] for row in H]

    write_json(os.path.join(cfg.out_dir, 'homography.json'), {
        'schema': 'p2_homography_v1',
        'map_id': cfg.map_id,
        'map_file': cfg.map_file,
        'map_width': mw,
        'map_height': mh,
        'map_sha256': sha,
        'coordinate_system': {'origin': 'top_left', 'x_direction': 'right', 'y_direction': 'down',
                              'unit': 'original_image_pixels', 'pixel_center': 'zero_based'},
        'H_semantics': '原图像素 (u,v,1) → 最终底图像素 (x,y,1) = H·(u,v,1)（齐次，除以第三项）；已含画布平移和裁切偏移',
        'reference_image': names[ref],
        'images': [{'name': names[k], 'width': cfg.img_w, 'height': cfg.img_h, 'H': hlist(Hfinal[k]),
                    'gps_center_latlon': [centers[k][0], centers[k][1]], 'gsd_m_per_px': round(gsd[k], 6)}
                   for k in range(n) if Hfinal[k] is not None],
        'excluded_images': [names[k] for k in range(n) if Hfinal[k] is None],
    })
    write_json(os.path.join(cfg.out_dir, 'map.json'), {
        'map_id': cfg.map_id,
        'url': cfg.map_file,
        'width': mw,
        'height': mh,
        'map_file': cfg.map_file,
        'map_sha256': sha,
        'coordinate_system': 'original_image_pixels, origin top_left, x right, y down',
        'gsd_m_per_px': round(gsd_med, 6),
        'up_bearing_deg_clockwise_from_north': round(up_bearing, 3),
        'generated_by': 'topic2-p6 tools/p2_stitch/stitch.py',
    })
    write_json(os.path.join(cfg.out_dir, 'p2_report.json'), {
        'map_id': cfg.map_id,
        'inputs': {'img_dir': cfg.img_dir, 'gps_csv': cfg.gps_csv, 'n_images': n, 'image_size': [cfg.img_w, cfg.img_h]},
        'params': {k: (list(v) if isinstance(v, tuple) else v) for k, v in vars(cfg).items()},
        'pairs': {
            'candidates': len(all_stats),
            'with_candidates': len(edges),
            'no_candidate_reasons': {f'{names[i]}|{names[j]}': v.get('why', '') for (i, j), v in all_stats.items() if not v['ok']},
            'inliers_per_pair_primary': {f'{names[i]}|{names[j]}': v['models'][0]['n'] for (i, j), v in all_stats.items() if v['ok']},
            'n_candidates_per_pair': {f'{names[i]}|{names[j]}': len(v['models']) for (i, j), v in all_stats.items() if v['ok']},
            'rejected_models': {f'{names[i]}|{names[j]}': v['rejected_models'] for (i, j), v in all_stats.items() if v.get('rejected_models')},
        },
        'global_alignment': {
            'reference_image': names[ref],
            'excluded_images': [names[k] for k in range(n) if Hfinal[k] is None],
            'attach_log': {names[k]: v for k, v in attach_log.items()},
            'edges_kept': len(triples),
            'edges_dropped': len(edges) - len(triples),
            'edges_using_non_primary_candidate': swapped,
            'loop_closure_before_ba_px': loops0,
            'loop_closure_after_ba_px': loops1,
            'ba_history': hist,
        },
        'gains': {names[k]: round(float(gains[k]), 4) for k in range(n)},
        'canvas': {'width': w_c, 'height': h_c, 'offset': [bx0, by0]},
        'crop': {'x0': cx0, 'y0': cy0, 'x1': cx1, 'y1': cy1, 'width': cx1 - cx0, 'height': cy1 - cy0,
                 'fraction_of_valid_area': round(crop_area / max(1, valid_area), 4)},
        'gsd_m_per_px': {'median': round(gsd_med, 6), 'min': round(min(gsd.values()), 6), 'max': round(max(gsd.values()), 6)},
        'up_bearing_deg_clockwise_from_north': round(up_bearing, 3),
        'elapsed_s': round(time.time() - t_start, 1),
    })
    qa_outputs(cfg.img_dir, names, Hfinal, triples, ref, canvas, cover, label, (cx0, cy0, cx1, cy1), cfg.out_dir, cfg)
    log(f'完成: {map_path} ({os.path.getsize(map_path) / 1e6:.1f} MB)，{mw}×{mh}，GSD 中位 {gsd_med * 100:.3f} cm/px，'
        f'用时 {time.time() - t_start:.0f}s')


if __name__ == '__main__':
    main()
