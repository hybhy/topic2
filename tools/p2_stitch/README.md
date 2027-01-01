# 底图工具：四角经纬度、换底图后重算四角、多图拼接

| 脚本 | 做什么 | 产物 |
|---|---|---|
| `georeference.py` | 给底图做地理配准（35 张照片的 GPS ↔ 底图像素），算出成片四角的 WGS-84 经纬度，网页标签的第二行就是它。各图的单应矩阵认两种格式：P2 交付的 `global_transforms.json`，或 `stitch.py` 产出的 `homography.json` | `georeference.json`、`video_footprint.geojson`，并往 `overlays/001.json` 里写 `corners_gps` |
| `recompute_corners.py` | 底图换了、拿到的四角还是旧底图上的时候：用 P3 的定位代码在新底图上重新定位参考帧，按 P4 的 `C_out_to_ref` 把成片四角投到新底图上 | P5 的 `data/` 目录 + 四角对照图 |
| `stitch.py` | 35 张俯拍原片 → 一张底图（任务书 P2：ORB + 汉明距离 + RANSAC 单应，统一画布，检查累计偏移，融合接缝，裁无效边界） | `base_map.jpg`、`map.json`、`homography.json`、`p2_report.json`、`qa/` |

## 跑法

依赖 `numpy` 和 `opencv-python-headless`。服务器上没装到系统里，用 `workspace/.tools/py` 下解压好的轮子（从 USTC 镜像下载，sha256 按 PyPI 校验过）：

```bash
export PYTHONPATH=/home/baihaoyuan/workspace/.tools/py/numpy-pkg:/home/baihaoyuan/workspace/.tools/py/opencv-pkg
P1=/home/baihaoyuan/workspace/p1-materials/采集图像
D=/home/baihaoyuan/workspace/deliveries

# 1. 四角的 GPS 经纬度：<底图目录> 里要有 map.json（map_id、map_sha256）和各图的单应矩阵。
#    给几个 --overlay 就往几个 overlays/001.json 里写 corners_gps（P5 的 data 目录、data/local 都要同步）
python3 tools/p2_stitch/georeference.py --map-dir <底图目录> --img-dir $P1/raw_img --gps-csv $P1/gps_corners_result/photo_corners_gps.csv \
    --overlay <P5 data 目录>/overlays/001.json --overlay data/local/overlays/001.json --force

# 2. 换了底图、四角要重算：
python3 tools/p2_stitch/recompute_corners.py --map-dir <新底图目录> --video $P1/raw_vedio/DJI_0426.MP4 \
    --p3-src $D/P3_to_P4_delivery/src --p4-meta $D/P4_to_P5_P6_delivery/p4_overlay_meta.json \
    --p4-dir $D/P4_to_P5_P6_delivery --out-dir <P5 data 目录>
node tools/check_materials.mjs <P5 data 目录>

# 3. 多图拼接（全流程约 5 分钟；配对结果缓存在 <out-dir>/_work，重跑只做对齐和融合）
python3 tools/p2_stitch/stitch.py --img-dir $P1/raw_img --gps-csv $P1/gps_corners_result/photo_corners_gps.csv --out-dir <输出目录>
```

## 四角的 GPS 经纬度（视频区域）

局部更新视频覆盖的那块地面（成片四角 A/B/C/D）的 WGS-84 经纬度，`georeference.py` 算出来写进 `overlays/001.json` 的 `corners_gps`（每项 `[纬度, 经度]`，顺序同 `corner_order`），网页在每个角的标签下用第二行显示。

当前值（`P6_delivery/base_map/georeference.json`）：

| 顶点 | 纬度 | 经度 | 相对误差 1σ |
|---|---|---|---|
| A | 30.4812160 | 114.3040211 | ±0.20 m |
| B | 30.4810598 | 114.3040396 | ±0.27 m |
| C | 30.4810498 | 114.3039215 | ±0.28 m |
| D | 30.4812040 | 114.3039016 | ±0.21 m |

中心 (30.4811324, 114.3039710)，地面尺寸约 17.40 m × 11.55 m。`video_footprint.geojson` 是这块地面的多边形（GeoJSON 规范的 [经度, 纬度] 顺序），可以直接叠到地图上看。

**怎么算的、能信到什么程度**：底图本身是拼出来的像素图，没有地理坐标，能用的只有 35 张原片 XMP 里的 GPS 位置（俯拍，无人机位置就是画面中心）。每张照片中心在底图上的像素（照片 → 底图的单应矩阵作用在图像中心）对应它的 GPS 转成的当地东北天坐标，鲁棒最小二乘（Huber）拟合一个相似变换；四角的底图像素经它变成米制坐标，再经 ECEF 转成经纬度。

- 原片 XMP 的 `GimbalYawDegree` 是固件写死的常数（35 张全是 -13.6°，画面却转了 12°），不能用它定方向；方向只能从 35 个中心点的排布来。拟合结果：底图「上」指向北偏西 10.08°，和 -13.6° 对得上，说明方向没定反。
- 尺度 0.5125 cm/px，和航高推出来的 GSD 相近——这是 GPS 噪声下的不确定度，所以地面尺寸按 ±0.5 m 看。
- 照片间 GPS 相对噪声 σ≈0.40 m，中心点残差 RMS 0.65 m、最大 2.14 m；第一排（img_001～003）和 img_032、img_034 被降权。上表的 1σ 是相对 35 张照片均值的位置误差；考虑到系统性残差，**相对精度按 ±0.5 m 估计**。
- 无人机 GPS 的**绝对**偏差（消费级约 1～2 m）是 35 张共有的，这里看不出来；没有地面控制点，不能给绝对精度。
- 视频 MP4 被重新封装过，没有自己的位置记录，所以视频区域的位置是从照片底图继承的，不是独立量的。

**P5 要透传这个字段**：方影的 `service.py` 在 `load_overlay` 里只返回固定几个字段，`corners_gps` 到不了网页。补丁在 `P6_delivery/p5_patch/p6_corners_gps.patch`（2 行），P6 的 mock 已透传。

## stitch.py 的做法

这批素材有两个坑，都是实测出来的，直接决定了算法怎么设计：

1. **地砖高度重复**。一对照片的匹配点做 RANSAC，除了真解还会有「错开一格地砖」的伪解，内点也不少：002→006 真解 758 个内点、伪解 336 个；581 对照片里有 330 对存在 ≥2 个像样的候选。GPS 先验也帮不上忙——它的相对误差有 0.3～1 m（60～190 px），有时恰好偏到和伪解只差十几 px。
2. **P1 的 GPS 四角表把所有照片的偏航都记成 -13.6°，实际无人机偏航在飞行中漂了约 12°**（img_001 地砖缝横平竖直，img_035 斜了 12°）。所以 GPS 先验对后面的行能偏出 500～600 px，既不能当门限，也不能拿来否定一个解。

流程：

1. **GPS 先验**：读 `photo_corners_gps.csv`，每张照片算一个「像素 → 当地平面(米)」的单应，只用来挑候选对（地面覆盖有重叠的才配，581/595 对）和给解做最粗的合理性核对（尺度 0.95～1.05、没有镜像、透视项不大、离先验不超过 1500 px）。
2. **特征与配对**：每张图 ORB 20000 个点；汉明距离 KNN（互相最近 + 0.8 比率测试）；序列 RANSAC（3 px）取前 3 个候选单应。
3. **全局对齐靠相互印证**：从参考图（连边内点最多的 img_018）出发，一张图只有当「至少两条独立的边给出一致的变换（角点平均相差 ≤ 10 px）」时才接入，一条边支持的要等其他图都接完、且该边没有第二个候选才能接。两端都已对齐的边，哪个候选的闭合差（内点落到画布后的不一致）最小就选哪个，超过 10 px 整条边丢弃。然后用留下的边做全局平差（每张图一个单应，参考图固定，伪 Huber + LM），平差后再筛一遍边（≤ 5 px）再平差一次。闭合差就是任务书要检查的累计偏移。
4. **融合**：画布取参考图像素系（地砖缝是正的），每个像素归给离自己边界最远的那张图，多频段融合（6 个频带），先做一遍亮度匀色。
5. **裁边**：有效区内面积最大的轴对齐矩形（先 4 倍缩小找近似，再在原分辨率上坐标下降精修）。`homography.json` 里的 H 已经含画布平移和裁切偏移，原图像素直接乘 H 就是最终底图像素。

## 参数

`stitch.py --help` 看全部。常调的几个：`--nfeatures`、`--ratio`（比率测试阈值）、`--k-models`（每对保留几个候选）、`--attach-tol` / `--close-tol` / `--close-tol-ba`（三个容差，像素）、`--blend multiband|feather`、`--jpg-quality`、`--map-id`。改了配对相关的参数会自动让缓存失效。
