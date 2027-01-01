#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""换了一张底图后重算 P4 成片的四角（P3 定位 → P4 裁剪 → 新底图像素）。

为什么要重算：P4 给的 A/B/C/D 是在它算四角时那张底图上的像素坐标。底图换了（重新裁剪、缩放或重新拼接），
像素系就不同，直接套会贴错位置。做法和 P4 自己算 H_out = H_r·C 一样，只是 H_r 换成在新底图上重新定位的结果：

  1. 用 P3 交付的 step2_locate_ref_frame.locate_reference_frame 在新底图上定位参考帧
     （DJI_0426.MP4 第 60 帧，和 P3/P4 用的同一帧），得到 H_r：视频原图像素(3840×2160) → 新底图像素；
  2. 从 P4 的 p4_overlay_meta.json 取 C_out_to_ref（成片像素 → 参考帧像素），成片四角
     (u,v) ∈ {(0,0), (1919,0), (1919,1273), (0,1273)} 按 corners = H_r·C·(u,v,1) 投到新底图，
     点序严格保持 A 左上、B 右上、C 右下、D 左下；
  3. 校验：凸四边形、顺时针、四个角都在底图内；
  4. 交叉印证：P4 原四角和重算的四角之间应当是一个尺度≈1、转角≈0 的相似变换，
     残差小说明两张底图在视频区域几何一致；
  5. 写出 P5 的 data 目录（底图、map.json、overlays/001.json、clips/），再出一张四角对照图。

用法：
  python3 recompute_corners.py --map-dir <新底图目录> --video <DJI_0426.MP4> --p3-src <P3 交付的 src 目录>
      --p4-meta <p4_overlay_meta.json> --p4-dir <P4 交付目录> --out-dir <P5 data 目录>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys

import cv2
import numpy as np


def log(msg: str) -> None:
    print(msg, flush=True)


def read_json(path: str):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def write_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def apply_h(H: np.ndarray, pts) -> np.ndarray:
    pts = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
    q = pts @ H[:, :2].T + H[:, 2]
    return q[:, :2] / q[:, 2:3]


def quad_check(pts: np.ndarray):
    """凸且顺时针（图像坐标系 x 右 y 下，A→B→C→D 顺时针时叉积全为正）。"""
    crosses = []
    for i in range(4):
        p0, p1, p2 = pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]
        v1, v2 = p1 - p0, p2 - p1
        crosses.append(float(v1[0] * v2[1] - v1[1] * v2[0]))
    return all(c > 0 for c in crosses), crosses


def similarity_fit(src: np.ndarray, dst: np.ndarray):
    """最小二乘相似变换 src → dst（Procrustes），返回 (3×3, 各点残差)。"""
    ms, md = src.mean(0), dst.mean(0)
    sc, dc = src - ms, dst - md
    num = complex((dc[:, 0] * sc[:, 0] + dc[:, 1] * sc[:, 1]).sum(), (dc[:, 0] * sc[:, 1] - dc[:, 1] * sc[:, 0]).sum())
    den = (sc ** 2).sum()
    a = num / den
    M = np.array([[a.real, -a.imag, md[0] - (a.real * ms[0] - a.imag * ms[1])],
                  [a.imag, a.real, md[1] - (a.imag * ms[0] + a.real * ms[1])],
                  [0, 0, 1.0]])
    res = np.linalg.norm(apply_h(M, src) - dst, axis=1)
    return M, res, float(abs(a)), float(np.degrees(np.angle(a)))


def draw_reference(map_bgr: np.ndarray, corners: np.ndarray, out_path: str, title: str) -> None:
    """四角对照图：底图缩小 + A/B/C/D 框 + 四个角 1:1 放大。"""
    h, w = map_bgr.shape[:2]
    s = min(1.0, 1500.0 / max(w, h))
    img = cv2.resize(map_bgr, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA) if s < 1 else map_bgr.copy()
    pts = (corners * s).astype(np.int32)
    cv2.polylines(img, [pts.reshape(-1, 1, 2)], True, (0, 0, 0), 5, cv2.LINE_AA)
    cv2.polylines(img, [pts.reshape(-1, 1, 2)], True, (0, 215, 255), 2, cv2.LINE_AA)
    for lbl, p in zip('ABCD', pts):
        cv2.circle(img, (int(p[0]), int(p[1])), 7, (0, 0, 0), -1, cv2.LINE_AA)
        cv2.circle(img, (int(p[0]), int(p[1])), 6, (0, 215, 255), 1, cv2.LINE_AA)
        cv2.putText(img, lbl, (int(p[0]) + 8, int(p[1]) - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(img, lbl, (int(p[0]) + 8, int(p[1]) - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 215, 255), 1, cv2.LINE_AA)
    zooms = []
    for lbl, p in zip('ABCD', corners):
        x, y = int(round(p[0])), int(round(p[1]))
        x0, y0 = max(0, min(w - 200, x - 100)), max(0, min(h - 200, y - 100))
        tile = map_bgr[y0:y0 + 200, x0:x0 + 200].copy()
        cx, cy = x - x0, y - y0
        cv2.line(tile, (cx - 40, cy), (cx + 40, cy), (0, 0, 255), 1)
        cv2.line(tile, (cx, cy - 40), (cx, cy + 40), (0, 0, 255), 1)
        cv2.rectangle(tile, (0, 0), (200, 22), (0, 0, 0), -1)
        cv2.putText(tile, f'{lbl} ({p[0]:.1f},{p[1]:.1f})', (3, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 215, 255), 1)
        zooms.append(tile)
    panel = np.vstack(zooms)
    canvas = np.full((max(img.shape[0], panel.shape[0]) + 30, img.shape[1] + panel.shape[1] + 10, 3), 20, np.uint8)
    canvas[30:30 + img.shape[0], :img.shape[1]] = img
    canvas[30:30 + panel.shape[0], img.shape[1] + 10:] = panel
    cv2.rectangle(canvas, (0, 0), (canvas.shape[1], 28), (0, 0, 0), -1)
    cv2.putText(canvas, title, (8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1, cv2.LINE_AA)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    ok, buf = cv2.imencode('.jpg', canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
    buf.tofile(out_path)


def main():
    ap = argparse.ArgumentParser(description='在新底图上重算 P4 成片四角')
    ap.add_argument('--map-dir', required=True, help='新底图目录（含 map.json 和底图）')
    ap.add_argument('--video', required=True, help='P1 的 DJI_0426.MP4')
    ap.add_argument('--p3-src', required=True, help='P3 交付的 src 目录（step2_locate_ref_frame.py、p3_core.py）')
    ap.add_argument('--p4-meta', required=True, help='P4 的 p4_overlay_meta.json')
    ap.add_argument('--p4-dir', default='', help='P4 交付目录（有 corrected.mp4 就复制到 P5 的 clips/）')
    ap.add_argument('--out-dir', required=True, help='输出的 P5 data 目录')
    ap.add_argument('--qa-dir', default='', help='定位中间结果和对照图放哪（默认 <out-dir>/../p2_ours/p3_locate）')
    ap.add_argument('--ref-frame', type=int, default=60)
    args = ap.parse_args()

    map_json = read_json(os.path.join(args.map_dir, 'map.json'))
    map_path = os.path.join(args.map_dir, os.path.basename(map_json['url']))
    map_id = map_json['map_id']
    meta = read_json(args.p4_meta)
    C = np.array(meta['C_out_to_ref'], dtype=np.float64)
    W, H = int(meta['width']), int(meta['height'])
    src_pts = np.array([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], dtype=np.float64)  # A B C D
    qa_dir = args.qa_dir or os.path.join(os.path.dirname(os.path.abspath(args.out_dir)), 'p2_ours', 'p3_locate')

    # 1. P3 的定位代码在新底图上跑
    sys.path.insert(0, os.path.abspath(args.p3_src))
    from step2_locate_ref_frame import locate_reference_frame  # noqa: E402
    log(f'[1] 用 P3 代码在 {map_path} 上定位参考帧（第 {args.ref_frame} 帧）…')
    info = locate_reference_frame(args.video, map_path, map_id, args.ref_frame, qa_dir, matcher='auto')
    H_r = np.array(info['H_r'], dtype=np.float64)
    log(f'    采用 {info["chosen_matcher"].upper()}：内点 {info["inliers"]}/{info["good_matches"]}，'
        f'重投影中位 {info["reproj_median_px"]} px，视频相对底图旋转 {info["rotation_deg"]}°，尺度 {info["scale_map_per_vid"]}')

    # 2. 成片四角 = H_r · C · (u,v,1)
    ref_pts = apply_h(C, src_pts)
    corners = apply_h(H_r, ref_pts)
    H_out = H_r @ C
    H_out /= H_out[2, 2]
    corners_dict = {k: [float(corners[i, 0]), float(corners[i, 1])] for i, k in enumerate('ABCD')}
    corners_list = [[float(corners[i, 0]), float(corners[i, 1])] for i in range(4)]

    # 3. 校验
    convex, crosses = quad_check(corners)
    mh, mw = info['map_size'][1], info['map_size'][0]
    margins = {'left': float(corners[:, 0].min()), 'top': float(corners[:, 1].min()),
               'right': float(mw - 1 - corners[:, 0].max()), 'bottom': float(mh - 1 - corners[:, 1].max())}
    inside = min(margins.values()) >= 0.0
    # 和 P3 直接投视频四角得到的 A/B/C/D 比：成片的 A 应落在参考帧裁剪框左上角对应的位置
    p3_corners = np.array([info['corners_px'][k] for k in 'ABCD'])
    log(f'[3] 凸且顺时针: {convex}；四角在底图内: {inside}（最小余量 {min(margins.values()):.2f}px）；'
        f'成片在底图上约 {np.linalg.norm(corners[1] - corners[0]):.0f}×{np.linalg.norm(corners[3] - corners[0]):.0f} px')
    for k in 'ABCD':
        log(f'    {k}: ({corners_dict[k][0]:.2f}, {corners_dict[k][1]:.2f})')

    # 4. 交叉印证：P4 在 P2 底图上的四角 → 我们的四角
    xcheck = None
    if 'corners_px' in meta:
        p4c = meta['corners_px']
        p4_pts = np.array([p4c[k] if isinstance(p4c, dict) else p4c[i] for i, k in enumerate('ABCD')], dtype=np.float64)
        M, res, sc, ang = similarity_fit(p4_pts, corners)
        xcheck = {'p4_map': meta.get('map_id'), 'p4_map_size': meta.get('map_size'), 'our_map': map_id, 'our_map_size': [mw, mh],
                  'similarity_p4map_to_ourmap': M.tolist(), 'scale': round(sc, 5), 'rotation_deg': round(ang, 4),
                  'translation_px': [round(float(M[0, 2]), 2), round(float(M[1, 2]), 2)],
                  'corner_residual_px': {k: round(float(r), 2) for k, r in zip('ABCD', res)},
                  'max_residual_px': round(float(res.max()), 2)}
        log(f'[4] P2 底图四角 → 我们底图四角 的相似变换：尺度 {sc:.4f}，转角 {ang:.3f}°，平移 ({M[0, 2]:.1f}, {M[1, 2]:.1f})，'
            f'四角残差最大 {res.max():.2f} px')

    # 5. P5 的 data 目录
    os.makedirs(os.path.join(args.out_dir, 'overlays'), exist_ok=True)
    os.makedirs(os.path.join(args.out_dir, 'clips'), exist_ok=True)
    shutil.copyfile(map_path, os.path.join(args.out_dir, os.path.basename(map_path)))
    map_out = dict(map_json)
    map_out['url'] = os.path.basename(map_path)
    map_out['map_sha256'] = sha256(map_path)
    write_json(os.path.join(args.out_dir, 'map.json'), map_out)
    copied = []
    if args.p4_dir:
        for name in (meta.get('video_file') or 'corrected.mp4',):
            src = os.path.join(args.p4_dir, name)
            if os.path.exists(src):
                shutil.copyfile(src, os.path.join(args.out_dir, 'clips', '001.mp4'))
                copied.append(name)
        idle = os.path.join(os.path.dirname(os.path.abspath(args.p4_meta)), '..', 'p5_data_ready', 'clips', '001_idle.mp4')
    idle_src = os.path.join(os.path.dirname(os.path.abspath(args.out_dir)), 'p5_data_ready', 'clips', '001_idle.mp4')
    if os.path.exists(idle_src) and not os.path.exists(os.path.join(args.out_dir, 'clips', '001_idle.mp4')):
        shutil.copyfile(idle_src, os.path.join(args.out_dir, 'clips', '001_idle.mp4'))
        copied.append('001_idle.mp4（P5 的垫片，播放器就绪前循环用）')
    clip_sha = sha256(os.path.join(args.out_dir, 'clips', '001.mp4')) if os.path.exists(os.path.join(args.out_dir, 'clips', '001.mp4')) else None
    overlay = {
        'clip_id': '001',
        'map_id': map_id,
        'map_sha256': map_out['map_sha256'],
        'video': '001.mp4',
        'video_sha256': clip_sha,
        'width': W,
        'height': H,
        'fps': meta.get('fps'),
        'frame_count': meta.get('frame_count'),
        'duration': meta.get('duration_s'),
        'corner_order': ['A', 'B', 'C', 'D'],
        'corners_px': corners_list,
        'corners_px_dict': corners_dict,
        'H_out': H_out.tolist(),
        'coordinate_system': 'original_image_pixels, origin top_left, x right, y down, zero-based pixel centers',
        'derived_from': {'p4_meta': os.path.abspath(args.p4_meta), 'p4_map_id': meta.get('map_id'),
                         'ref_frame': f'{os.path.basename(args.video)} frame {args.ref_frame}',
                         'H_r_on_this_map': H_r.tolist(), 'C_out_to_ref': C.tolist(), 'method': 'corners = H_r · C_out_to_ref · (u,v,1)'},
    }
    write_json(os.path.join(args.out_dir, 'overlays', '001.json'), overlay)
    write_json(os.path.join(qa_dir, 'recomputed_corners.json'), {
        'map_id': map_id, 'map_size': [mw, mh], 'clip_id': '001', 'video_size': [W, H],
        'corners_px': corners_dict, 'corners_px_list': corners_list, 'H_out': H_out.tolist(), 'H_r': H_r.tolist(),
        'checks': {'convex_clockwise': convex, 'inside_map': inside, 'margins_px': {k: round(v, 3) for k, v in margins.items()}},
        'cross_check_vs_p4': xcheck,
    })
    map_bgr = cv2.imdecode(np.fromfile(map_path, dtype=np.uint8), cv2.IMREAD_COLOR)
    draw_reference(map_bgr, corners, os.path.join(qa_dir, 'our_corners_reference.jpg'),
                   f'our map {map_id} ({mw}x{mh}) | out={W}x{H} | A=TL B=TR C=BR D=BL | scale vs P2 map {xcheck["scale"] if xcheck else 0:.4f}')
    log(f'[5] 已写出 {args.out_dir}（map.json、{os.path.basename(map_path)}、overlays/001.json、clips/{", ".join(copied) or "未复制"}）')
    log(f'    对照图 {os.path.join(qa_dir, "our_corners_reference.jpg")}')
    if not (convex and inside):
        log('!! 校验未通过：四角不是凸/顺时针，或有角落在底图外，不要拿去发布')
        sys.exit(1)


if __name__ == '__main__':
    main()
