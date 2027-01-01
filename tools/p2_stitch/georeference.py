#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""给拼好的底图做地理配准，算出成片四角（局部更新视频区域）的 WGS-84 经纬度。

能用的数据只有一样：35 张原片 XMP 里的 GPS 位置（无人机位置；云台垂直向下，就是画面中心）。
  - 原片 XMP 里的 GimbalYawDegree 是固件写死的常数（35 张全是 -13.6°，和画面内容矛盾），不能用来看方向；
  - 视频 MP4 被重新封装过，一点位置信息都没有；P1 的 geojson/kml 里也只有照片。
所以方向只能从 35 个中心点在底图上和在地面上的排布来定。

做法：
  1. 各图的单应矩阵（homography.json，或 P2 正式交付的 global_transforms.json）里每张照片的 H 作用在图像中心，
     得到照片中心在底图上的像素 p_k（y 取反成上为正，否则和 ENU 手性相反，相似变换表示不了）；
  2. 照片 GPS 转成当地东北天坐标（ENU，原点取 35 个点的均值，x 东、y 北，单位米）g_k；
  3. 最小二乘拟合相似变换 S（旋转、尺度、平移）：S(p_k) ≈ g_k。残差就是 GPS 的相对噪声；
     拟合出的尺度应当和航高算出来的 GSD（约 0.527 cm/px）一致，互相印证；
  4. 成片四角 A/B/C/D 的底图像素经 S 得到 ENU，再经 ECEF 转成 WGS-84 经纬度。
精度：这样定出的是「相对 35 张照片 GPS 均值」的位置，照片间 GPS 相对误差（0.3～1 m）被平均掉一部分；
无人机 GPS 的绝对偏差（消费级约 1 m）是 35 张共有的，这里看不出来，也不影响它在底图上的位置。

用法：
  python3 georeference.py --map-dir <底图目录> --img-dir <原片目录> --overlay <overlays/001.json> [--overlay …]
给几个 --overlay 就往几个 overlays/001.json 里写 corners_gps（p5_data_ready、data/local、P5 的 data 都要同步）。
产物：<map-dir>/georeference.json、<map-dir>/video_footprint.geojson。

<底图目录> 里的各图单应矩阵认两种格式：
  - homography.json（stitch.py 的产物）：{map_id, map_file, map_sha256, images: [{name, width, height, H}]}
  - global_transforms.json（P2 正式交付的格式）：{transforms: {img_xxx.jpg: {image_to_base_map: H}}, base_map: {…}}
    这个格式里没有版本号和哈希，要从同目录的 map.json 读；照片尺寸从 --img-dir 里的 JPEG 文件头读
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import re
import sys

import numpy as np

WGS_A = 6378137.0
WGS_F = 1.0 / 298.257223563
WGS_E2 = WGS_F * (2.0 - WGS_F)


# ---------------------------------------------------------------- WGS-84 <-> ECEF <-> ENU

def geodetic_to_ecef(lat_deg: float, lon_deg: float, h: float = 0.0):
    lat, lon = math.radians(lat_deg), math.radians(lon_deg)
    s, c = math.sin(lat), math.cos(lat)
    n = WGS_A / math.sqrt(1.0 - WGS_E2 * s * s)
    return np.array([(n + h) * c * math.cos(lon), (n + h) * c * math.sin(lon), (n * (1.0 - WGS_E2) + h) * s])


def ecef_to_geodetic(x, y, z):
    """迭代法，米级高度、几十米范围内收敛到 1e-14 rad 以内。返回 (lat_deg, lon_deg, h)。"""
    lon = math.atan2(y, x)
    p = math.hypot(x, y)
    lat = math.atan2(z, p * (1.0 - WGS_E2))
    h = 0.0
    for _ in range(20):
        s = math.sin(lat)
        n = WGS_A / math.sqrt(1.0 - WGS_E2 * s * s)
        h = p / math.cos(lat) - n
        new = math.atan2(z, p * (1.0 - WGS_E2 * n / (n + h)))
        if abs(new - lat) < 1e-15:
            lat = new
            break
        lat = new
    return math.degrees(lat), math.degrees(lon), h


class EnuFrame:
    """以某点为原点的东北天坐标。"""

    def __init__(self, lat0: float, lon0: float):
        self.lat0, self.lon0 = lat0, lon0
        la, lo = math.radians(lat0), math.radians(lon0)
        self.east = np.array([-math.sin(lo), math.cos(lo), 0.0])
        self.north = np.array([-math.sin(la) * math.cos(lo), -math.sin(la) * math.sin(lo), math.cos(la)])
        self.origin = geodetic_to_ecef(lat0, lon0, 0.0)

    def to_enu(self, lat_deg: float, lon_deg: float):
        d = geodetic_to_ecef(lat_deg, lon_deg, 0.0) - self.origin
        return np.array([float(d @ self.east), float(d @ self.north)])

    def to_latlon(self, x: float, y: float):
        ecef = self.origin + x * self.east + y * self.north
        return ecef_to_geodetic(*ecef)[:2]


# ---------------------------------------------------------------- 输入

def read_xmp_gps(path: str):
    """从 DJI 原片的 XMP 里读 GPS 位置和相对航高（文件开头的 APP1 段）。"""
    head = open(path, 'rb').read(400_000)
    seg = head.decode('latin-1', 'replace')

    def get(key):
        m = re.search(r'drone-dji:%s="([+-]?[0-9.]+)"' % key, seg)
        return float(m.group(1)) if m else None

    lat, lon = get('GpsLatitude'), get('GpsLongitude')
    if lat is None or lon is None:
        raise ValueError(f'{path}: XMP 里没有 GPS')
    return lat, lon, get('RelativeAltitude')


def load_csv_centers(csv_path: str):
    with open(csv_path, encoding='utf-8-sig', newline='') as f:
        rows = [r for r in csv.DictReader(f) if r['photo_name'].lower().endswith('.jpg')]
    return {os.path.basename(r['photo_name']): (float(r['center_lat']), float(r['center_lon'])) for r in rows}


def jpeg_size(path: str):
    """读 JPEG 的像素尺寸（找 SOF 段），返回 (width, height)；读不了抛 ValueError。"""
    with open(path, 'rb') as f:
        data = f.read(256_000)
    if data[:2] != b'\xff\xd8':
        raise ValueError(f'{path}: 不是 JPEG')
    pos = 2
    while pos + 4 <= len(data):
        if data[pos] != 0xFF:
            break
        marker = data[pos + 1]
        if 0xD0 <= marker <= 0xD9:  # 没有长度字段的段（SOI、RSTn、EOI）
            pos += 2
            continue
        length = int.from_bytes(data[pos + 2:pos + 4], 'big')
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return int.from_bytes(data[pos + 7:pos + 9], 'big'), int.from_bytes(data[pos + 5:pos + 7], 'big')
        pos += 2 + length
    raise ValueError(f'{path}: 前 256 KB 里没找到尺寸段')


def load_homographies(map_dir: str, img_dir: str):
    """读底图目录里各图的单应矩阵，统一成 stitch.py 的 homography.json 那种格式（见文件头）。"""
    own = os.path.join(map_dir, 'homography.json')
    if os.path.exists(own):
        return json.load(open(own, encoding='utf-8'))
    p2 = os.path.join(map_dir, 'global_transforms.json')
    if not os.path.exists(p2):
        sys.exit(f'{map_dir} 里既没有 homography.json 也没有 global_transforms.json')
    gt = json.load(open(p2, encoding='utf-8'))
    mp = os.path.join(map_dir, 'map.json')
    if not os.path.exists(mp):
        sys.exit('P2 的 global_transforms.json 里没有版本号和哈希，同目录要放 map.json（map_id、map_sha256）')
    m = json.load(open(mp, encoding='utf-8'))
    images = []
    for name, t in gt['transforms'].items():
        w, h = jpeg_size(os.path.join(img_dir, name))
        images.append({'name': name, 'width': w, 'height': h, 'H': t['image_to_base_map']})
    return {'map_id': m['map_id'], 'map_file': m.get('map_file') or m.get('url'), 'map_sha256': m.get('map_sha256'),
            'images': images, 'source': os.path.basename(p2)}


# ---------------------------------------------------------------- 拟合

def fit_similarity(pts: np.ndarray, goals: np.ndarray, huber_m: float = 0.75, iters: int = 8):
    """（鲁棒）最小二乘拟合相似变换 p → [[a,-b],[b,a]]·p + t。

    先普通最小二乘，再用 Huber 权重（残差超过 huber_m 的点按比例降权）迭代几次，免得个别 GPS 跳点把拟合带偏。
    返回 (参数, 残差 (N,2), 权重 (N,), (JᵀWJ)⁻¹)；参数协方差 = σ²·(JᵀWJ)⁻¹。
    """
    rows, rhs = [], []
    for (xi, yi), (gx, gy) in zip(pts, goals):
        rows.append([xi, -yi, 1.0, 0.0]); rhs.append(gx)
        rows.append([yi, xi, 0.0, 1.0]); rhs.append(gy)
    J = np.array(rows)
    g = np.array(rhs)
    w = np.ones(len(pts))
    theta, inv_jtj = None, None
    for _ in range(iters):
        sw = np.sqrt(np.repeat(w, 2))
        theta, *_ = np.linalg.lstsq(J * sw[:, None], g * sw, rcond=None)
        inv_jtj = np.linalg.inv((J * sw[:, None]).T @ (J * sw[:, None]))
        resid = goals - (J @ theta).reshape(-1, 2)
        r = np.linalg.norm(resid, axis=1)
        w = np.minimum(1.0, huber_m / np.maximum(r, 1e-9))
    return theta, resid, w, inv_jtj


def apply_sim(theta, p: np.ndarray) -> np.ndarray:
    a, b, tx, ty = theta
    return np.stack([a * p[:, 0] - b * p[:, 1] + tx, b * p[:, 0] + a * p[:, 1] + ty], 1)


def main():
    ap = argparse.ArgumentParser(description='给拼好的底图做地理配准，算成片四角的经纬度')
    ap.add_argument('--map-dir', required=True, help='底图目录（homography.json 或 P2 的 global_transforms.json 在里面）')
    ap.add_argument('--img-dir', required=True, help='原片目录，读 XMP GPS')
    ap.add_argument('--gps-csv', default='', help='P1 的 photo_corners_gps.csv，有就拿来核对')
    ap.add_argument('--overlay', action='append', default=[], help='要写入 corners_gps 的 overlays/001.json，可重复')
    ap.add_argument('--force', action='store_true', help='覆盖已有的 corners_gps')
    args = ap.parse_args()

    hom = load_homographies(args.map_dir, args.img_dir)
    csv_centers = load_csv_centers(args.gps_csv) if args.gps_csv else {}
    names, latlon, alts, pts = [], [], [], []
    for im in hom['images']:
        H = np.array(im['H'], dtype=np.float64)
        c = np.array([(im['width'] - 1) / 2.0, (im['height'] - 1) / 2.0, 1.0])
        q = H @ c
        x, y = q[0] / q[2], q[1] / q[2]
        pts.append([x, -y])  # 底图 y 朝下（南），取反成「上为正」，和 ENU 同手性，相似变换才表示得了
        lat, lon, alt = read_xmp_gps(os.path.join(args.img_dir, im['name']))
        if im['name'] in csv_centers:
            clat, clon = csv_centers[im['name']]
            if abs(clat - lat) > 1e-6 or abs(clon - lon) > 1e-6:
                print(f'提示：{im["name"]} 的 XMP GPS ({lat}, {lon}) 和 CSV 中心 ({clat}, {clon}) 差 > 0.1 m')
        names.append(im['name']); latlon.append((lat, lon)); alts.append(alt)
    latlon = np.array(latlon)
    pts = np.array(pts)
    n = len(names)
    lat0, lon0 = float(latlon[:, 0].mean()), float(latlon[:, 1].mean())
    frame = EnuFrame(lat0, lon0)
    goals = np.array([frame.to_enu(a, b) for a, b in latlon])
    theta, resid, w, inv_jtj = fit_similarity(pts, goals)
    a, b, tx, ty = theta
    scale = math.hypot(a, b)
    rot = math.degrees(math.atan2(b, a))  # 底图 x 轴相对正东的角（逆时针为正）
    n_dof = 2 * n - 4
    sigma = float(math.sqrt((w[:, None] * resid ** 2).sum() / n_dof))  # GPS 相对噪声（每张照片、每个方向，鲁棒估计）
    rmse = float(np.sqrt((resid ** 2).sum(1).mean()))
    down = [names[k] for k in range(n) if w[k] < 0.999]
    print(f'{n} 张照片，原点 ({lat0:.7f}, {lon0:.7f})')
    print(f'相似变换：尺度 {scale * 100:.4f} cm/px，底图 x 轴方位 {rot:.3f}°（从正东逆时针），平移 ({tx:.2f}, {ty:.2f}) m')
    print(f'底图「上」指向北偏{"西" if rot >= 0 else "东"}{abs(rot):.2f}°（XMP 偏航记的是 -13.6°，可对照）')
    print(f'GPS 相对噪声 σ ≈ {sigma:.2f} m，中心点残差 RMS {rmse:.2f} m，最大 {np.linalg.norm(resid, axis=1).max():.2f} m；'
          f'被降权的照片: {down}')

    # 误差传播：参数协方差 = σ²·(JᵀWJ)⁻¹；某点的位置误差 = J_p·Cov·J_pᵀ
    cov = sigma ** 2 * inv_jtj

    def sigma_at(p):
        jp = np.array([[p[0], -p[1], 1.0, 0.0], [p[1], p[0], 0.0, 1.0]])
        return float(math.sqrt(np.trace(jp @ cov @ jp.T)))

    overlay_path = args.overlay[0] if args.overlay else None
    corners_px = None
    if overlay_path:
        ov = json.load(open(overlay_path, encoding='utf-8'))
        corners_px = np.array(ov['corners_px'], dtype=np.float64)
    if corners_px is None:
        sys.exit('没给 --overlay，算不了四角')
    corners_up = corners_px * np.array([1.0, -1.0])
    enu = apply_sim(theta, corners_up)
    ll = np.array([frame.to_latlon(x, y) for x, y in enu])
    center_ll = frame.to_latlon(*apply_sim(theta, corners_up.mean(0)[None, :])[0])
    sig = [sigma_at(p) for p in corners_up]
    width_m = float(np.linalg.norm(enu[1] - enu[0]))
    height_m = float(np.linalg.norm(enu[3] - enu[0]))
    print('成片四角（WGS-84，lat lon）及相对 35 张照片均值的 1σ 误差：')
    for k, (lat, lon), s in zip('ABCD', ll, sig):
        print(f'  {k}: {lat:.7f}, {lon:.7f}   ±{s:.2f} m')
    print(f'  中心: {center_ll[0]:.7f}, {center_ll[1]:.7f}')
    print(f'  地面尺寸约 {width_m:.2f} m × {height_m:.2f} m')

    per_photo = [{'name': names[k], 'map_px': [round(float(pts[k][0]), 2), round(float(-pts[k][1]), 2)], 'latlon': [latlon[k, 0], latlon[k, 1]],
                  'rel_alt_m': alts[k], 'resid_m': [round(float(resid[k, 0]), 3), round(float(resid[k, 1]), 3)]} for k in range(n)]
    out = {
        'schema': 'p2_georeference_v1',
        'map_id': hom['map_id'], 'map_file': hom.get('map_file'), 'map_sha256': hom.get('map_sha256'),
        'method': '35 张照片中心（底图像素 ↔ XMP GPS）最小二乘相似变换；原片 XMP 偏航为常数不可用，方向来自中心点排布',
        'origin': {'lat': lat0, 'lon': lon0},
        'similarity': {'a': a, 'b': b, 'tx': tx, 'ty': ty, 'scale_m_per_px': scale, 'x_axis_bearing_deg_ccw_from_east': rot,
                       'x_axis_bearing_deg_clockwise_from_north': 90.0 - rot,
                       'map_up_bearing_deg_clockwise_from_north': -rot,
                       'formula': 'ENU = [[a,-b],[b,a]]·(x, -y) + (tx, ty)，(x, y) 是底图像素（y 向下），ENU 单位米、原点见 origin'},
        'fit': {'n_points': n, 'sigma_m_per_axis': sigma, 'rmse_m': rmse, 'max_resid_m': float(np.linalg.norm(resid, axis=1).max()),
                'downweighted': down, 'per_photo': per_photo,
                'accuracy_note': 'corner_sigma_m 是由照片间 GPS 相对噪声传播出来的 1σ（相对 35 张照片均值）；'
                                 '考虑到成片的系统性残差（第一排约 1 m），相对精度按 ±0.5 m 估计；'
                                 '无人机 GPS 的绝对偏差（消费级约 1～2 m）35 张共有，这里看不出来'},
        'clip': {'clip_id': ov.get('clip_id'), 'corners_px': corners_px.tolist(),
                 'corners_gps': {k: [float(lat), float(lon)] for k, (lat, lon) in zip('ABCD', ll)},
                 'corners_gps_list': [[float(lat), float(lon)] for lat, lon in ll],
                 'corner_sigma_m': {k: round(s, 3) for k, s in zip('ABCD', sig)},
                 'center_gps': [float(center_ll[0]), float(center_ll[1])],
                 'ground_size_m': [width_m, height_m]},
    }
    with open(os.path.join(args.map_dir, 'georeference.json'), 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    ring = [[float(lon), float(lat)] for lat, lon in ll] + [[float(ll[0, 1]), float(ll[0, 0])]]
    geojson = {'type': 'FeatureCollection', 'features': [{
        'type': 'Feature',
        'geometry': {'type': 'Polygon', 'coordinates': [ring]},
        'properties': {'name': 'P4 成片 / 局部更新视频覆盖区', 'clip_id': ov.get('clip_id'), 'map_id': hom['map_id'],
                       'corner_order_lonlat': 'A,B,C,D', 'corner_sigma_m': out['clip']['corner_sigma_m'],
                       'ground_size_m': [width_m, height_m], 'center_latlon': out['clip']['center_gps']},
    }]}
    with open(os.path.join(args.map_dir, 'video_footprint.geojson'), 'w', encoding='utf-8') as f:
        json.dump(geojson, f, ensure_ascii=False, indent=2)

    written = []
    for path in args.overlay:
        ov = json.load(open(path, encoding='utf-8'))
        if ov.get('map_id') != hom['map_id']:
            print(f'跳过 {path}：map_id={ov.get("map_id")}，不是 {hom["map_id"]}')
            continue
        if 'corners_gps' in ov and not args.force:
            print(f'跳过 {path}：已有 corners_gps（要覆盖加 --force）')
            continue
        ov['corners_gps'] = out['clip']['corners_gps_list']
        ov['corners_gps_dict'] = out['clip']['corners_gps']
        ov['corners_gps_convention'] = 'WGS-84 经纬度，十进制度，每项 [lat, lon]，顺序同 corner_order（A 左上、B 右上、C 右下、D 左下）；由底图地理配准算出，相对精度见 georeference.json'
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(ov, f, ensure_ascii=False, indent=2)
        written.append(path)
    print('已写入 georeference.json、video_footprint.geojson' + (f'，并给 {len(written)} 个 overlays/001.json 加上 corners_gps' if written else ''))


if __name__ == '__main__':
    main()
