// 3×3 单应矩阵与四边形几何。纯函数，不碰 DOM，浏览器和 Node 里都能用。

/** 列主元高斯消元解 A·x = b，A 为 n×n。奇异时返回 null。 */
export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  let maxAbs = 0;
  for (const row of M) for (const v of row) maxAbs = Math.max(maxAbs, Math.abs(v));
  const eps = 1e-12 * (maxAbs || 1);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) <= eps) return null;
    if (pivot !== col) [M[col], M[pivot]] = [M[pivot], M[col]];
    const d = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

export function mul3(a, b) {
  const r = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
    }
  }
  return r;
}

export function invert3(m) {
  const det =
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  if (Math.abs(det) < 1e-300) return null;
  const id = 1 / det;
  return [
    [(m[1][1] * m[2][2] - m[1][2] * m[2][1]) * id, (m[0][2] * m[2][1] - m[0][1] * m[2][2]) * id, (m[0][1] * m[1][2] - m[0][2] * m[1][1]) * id],
    [(m[1][2] * m[2][0] - m[1][0] * m[2][2]) * id, (m[0][0] * m[2][2] - m[0][2] * m[2][0]) * id, (m[0][2] * m[1][0] - m[0][0] * m[1][2]) * id],
    [(m[1][0] * m[2][1] - m[1][1] * m[2][0]) * id, (m[0][1] * m[2][0] - m[0][0] * m[2][1]) * id, (m[0][0] * m[1][1] - m[0][1] * m[1][0]) * id],
  ];
}

/** 平移到质心并把平均距离缩放到 √2（Hartley 归一化），返回 [新点集, 变换矩阵]。 */
function normalizePoints(pts) {
  const n = pts.length;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;
  let d = 0;
  for (const [x, y] of pts) d += Math.hypot(x - cx, y - cy);
  const s = Math.SQRT2 / ((d / n) || 1);
  return [
    pts.map(([x, y]) => [(x - cx) * s, (y - cy) * s]),
    [[s, 0, -s * cx], [0, s, -s * cy], [0, 0, 1]],
  ];
}

/**
 * 求把四个点 src 映射到 dst 的 3×3 单应矩阵（行主序，H[2][2] 归一为 1）。
 * 点数不是 4、或者四点退化（三点共线）时返回 null。
 */
export function homography(src, dst) {
  if (src.length !== 4 || dst.length !== 4) return null;
  const [s, Ts] = normalizePoints(src);
  const [d, Td] = normalizePoints(dst);
  const TdInv = invert3(Td);
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = s[i];
    const [X, Y] = d[i];
    A.push([x, y, 1, 0, 0, 0, -X * x, -X * y]);
    b.push(X);
    A.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]);
    b.push(Y);
  }
  const h = solveLinear(A, b);
  if (!h) return null;
  const H = mul3(TdInv, mul3([[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]], Ts));
  if (Math.abs(H[2][2]) < 1e-300) return null;
  // DLT 的方程是齐次的，目标点退化时会解出把某个点送到无穷远的奇异矩阵，这里把它们挡掉
  const maxAbs = Math.max(...H.flat().map(Math.abs));
  const det =
    H[0][0] * (H[1][1] * H[2][2] - H[1][2] * H[2][1]) -
    H[0][1] * (H[1][0] * H[2][2] - H[1][2] * H[2][0]) +
    H[0][2] * (H[1][0] * H[2][1] - H[1][1] * H[2][0]);
  if (Math.abs(det) <= 1e-12 * maxAbs * maxAbs * maxAbs) return null;
  for (const [x, y] of src) {
    const w = H[2][0] * x + H[2][1] * y + H[2][2];
    if (w * H[2][2] <= 0) return null;
  }
  return H.map((row) => row.map((v) => v / H[2][2]));
}

/** 用 H 变换一个点，返回 [x, y]。w 为 0 时返回 null。 */
export function applyHomography(H, [x, y]) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2];
  if (w === 0 || !Number.isFinite(w)) return null;
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
}

/** 有向面积（鞋带公式），顶点逆时针为正。 */
export function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** 凸四边形：四个顶点依次转向相同且没有共线。顶点顺序不限。 */
export function isConvexQuad(pts) {
  if (pts.length !== 4) return false;
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]);
    if (c === 0) return false;
    if (c > 0) pos++;
    else neg++;
  }
  return pos === 4 || neg === 4;
}

/** 两条线段 p1p2 与 p3p4 的交点，平行或在线段外相交时返回 null。 */
export function segmentIntersection(p1, p2, p3, p4) {
  const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
  if (d === 0) return null;
  const t = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
  const u = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])];
}

/** 四边形对角线交点，也就是视频画面正中心落在底图上的位置。 */
export function quadCenter(pts) {
  return segmentIntersection(pts[0], pts[2], pts[1], pts[3]);
}

/** 点是否在凸四边形内（四边形顶点顺序不限）。 */
export function pointInConvexQuad([x, y], pts) {
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(pts[i], pts[(i + 1) % 4], [x, y]);
    if (c > 0) pos++;
    else if (c < 0) neg++;
  }
  return pos === 4 || neg === 4;
}

/** 四边形与矩形 [0, 0, w, h] 是否有重叠（用于判断四角是否完全落在底图外）。 */
export function quadIntersectsRect(pts, w, h) {
  const rect = [[0, 0], [w, 0], [w, h], [0, h]];
  if (pts.some((p) => p[0] >= 0 && p[1] >= 0 && p[0] <= w && p[1] <= h)) return true;
  if (rect.some((p) => pointInConvexQuad(p, pts))) return true;
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (segmentIntersection(pts[i], pts[(i + 1) % 4], rect[j], rect[(j + 1) % 4])) return true;
    }
  }
  return false;
}

const RECT_AREA_TOLERANCE = 16; // 像素²，小于这个面积视为退化

/** P5 接口给的 corners_px 是 A、B、C、D 四个 [x, y] 的数组；有的组按 {A, B, C, D} 字典给，这里统一成数组。 */
export function normalizeCorners(corners, order = ['A', 'B', 'C', 'D']) {
  if (corners && typeof corners === 'object' && !Array.isArray(corners)) return order.map((k) => corners[k]);
  return corners;
}

/**
 * corners_gps（可选）：A、B、C、D 四个 [纬度, 经度]，WGS-84 十进制度，由 P2 的地理配准算出。
 * 合法就统一成数组；没给或格式不对返回 null —— 它只是给人看的补充信息，不能让它挡住播放。
 */
export function normalizeCornersGps(cornersGps, order = ['A', 'B', 'C', 'D']) {
  const list = normalizeCorners(cornersGps, order);
  const ok = Array.isArray(list) && list.length === 4 && list.every(
    (p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v))
      && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180,
  );
  return ok ? list : null;
}

/**
 * 校验 P5 给来的 corners_px。返回 { ok, reason }，reason 是给网页提示用的中文。
 * 检查：四个有限的 [x, y]、构成凸四边形、面积不至于退化、和底图有重叠。
 */
export function validateCorners(corners, mapWidth, mapHeight) {
  const bad = (reason) => ({ ok: false, reason });
  if (corners == null) return bad('四角为空（定位无效）');
  if (!Array.isArray(corners) || corners.length !== 4) return bad('corners_px 必须是 A、B、C、D 四个 [x, y]');
  const pts = [];
  for (const p of corners) {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'number' || typeof p[1] !== 'number') {
      return bad('corners_px 里有不是 [x, y] 的点');
    }
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return bad('corners_px 里有非有限数值');
    pts.push([p[0], p[1]]);
  }
  if (!isConvexQuad(pts)) return bad('四角不构成凸四边形（点序错乱或三点共线）');
  if (Math.abs(signedArea(pts)) < RECT_AREA_TOLERANCE) return bad('四角围成的区域过小');
  if (!quadIntersectsRect(pts, mapWidth, mapHeight)) return bad('四角完全落在底图范围之外');
  return { ok: true, reason: '' };
}
