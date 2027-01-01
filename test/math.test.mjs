import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  homography,
  applyHomography,
  solveLinear,
  mul3,
  invert3,
  signedArea,
  isConvexQuad,
  quadCenter,
  segmentIntersection,
  validateCorners,
} from '../src/math.js';

const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const nearPt = (p, q, tol = 1e-6) => near(p[0], q[0], tol) && near(p[1], q[1], tol);

// 任务书「联调示例」和 P5 的样例坐标，单位是底图像素
const UNIT = [[0, 0], [1, 0], [1, 1], [0, 1]];
const SAMPLE = [[2350, 1680], [4260, 1750], [4190, 2860], [2280, 2780]];

test('solveLinear 解出已知解', () => {
  const x = solveLinear([[2, 1, -1], [-3, -1, 2], [-2, 1, 2]], [8, -11, -3]);
  assert.ok(x);
  assert.ok(nearPt(x, [2, 3, -1]));
});

test('solveLinear 奇异矩阵返回 null', () => {
  assert.equal(solveLinear([[1, 2], [2, 4]], [1, 2]), null);
});

test('invert3 与 mul3 互为逆运算', () => {
  const m = [[3, 0, 5], [1, 2, -1], [0, 4, 2]];
  const I = mul3(invert3(m), m);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.ok(near(I[i][j], i === j ? 1 : 0));
  assert.equal(invert3([[1, 2, 3], [2, 4, 6], [0, 0, 1]]), null);
});

test('homography：单位方块映射到自身是单位矩阵', () => {
  const H = homography(UNIT, UNIT);
  assert.ok(H);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.ok(near(H[i][j], i === j ? 1 : 0));
});

test('homography：四个顶点精确落在目标四角上', () => {
  const H = homography(UNIT, SAMPLE);
  assert.ok(H);
  UNIT.forEach((p, i) => assert.ok(nearPt(applyHomography(H, p), SAMPLE[i], 1e-6)));
});

test('homography：画面中心落在四边形对角线交点上', () => {
  const H = homography(UNIT, SAMPLE);
  const c = applyHomography(H, [0.5, 0.5]);
  assert.ok(nearPt(c, quadCenter(SAMPLE), 1e-6));
  // 对角线交点就是真实值，和四个角点的平均值不同（说明确实做了透视校正，不是仿射）
  const mean = SAMPLE.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
  assert.ok(Math.hypot(c[0] - mean[0], c[1] - mean[1]) > 1);
});

test('homography：仿射情形中心等于角点平均值', () => {
  const para = [[100, 100], [500, 150], [520, 550], [120, 500]];
  const H = homography(UNIT, para);
  const c = applyHomography(H, [0.5, 0.5]);
  const mean = para.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
  assert.ok(nearPt(c, mean, 1e-6));
});

test('homography：不翻转，靠近左上角的点仍靠近左上角', () => {
  const H = homography(UNIT, SAMPLE);
  const p = applyHomography(H, [0.1, 0.1]);
  assert.ok(Math.hypot(p[0] - SAMPLE[0][0], p[1] - SAMPLE[0][1]) < 250);
  const q = applyHomography(H, [0.9, 0.9]);
  assert.ok(Math.hypot(q[0] - SAMPLE[2][0], q[1] - SAMPLE[2][1]) < 250);
});

test('homography：正反两次映射复合等于恒等', () => {
  const fwd = homography(UNIT, SAMPLE);
  const back = homography(SAMPLE, UNIT);
  const I = mul3(back, fwd);
  assert.ok(near(I[0][0] / I[2][2], 1) && near(I[0][1] / I[2][2], 0) && near(I[1][1] / I[2][2], 1) && near(I[0][2] / I[2][2], 0));
});

test('homography：很小的四边形也能精确映射', () => {
  const tiny = [[10, 10], [12, 10.5], [12.2, 13], [9.8, 12.8]];
  const H = homography(UNIT, tiny);
  assert.ok(H);
  UNIT.forEach((p, i) => assert.ok(nearPt(applyHomography(H, p), tiny[i], 1e-9)));
});

test('homography：三点共线返回 null', () => {
  assert.equal(homography(UNIT, [[0, 0], [1, 1], [2, 2], [0, 1]]), null);
});

test('几何：面积、凸性、交点', () => {
  assert.equal(signedArea(UNIT), 1);
  assert.equal(signedArea([[0, 0], [0, 1], [1, 1], [1, 0]]), -1);
  assert.ok(isConvexQuad(SAMPLE));
  assert.ok(!isConvexQuad([[0, 0], [1, 1], [1, 0], [0, 1]])); // 交叉
  assert.ok(!isConvexQuad([[0, 0], [1, 0], [2, 0], [0, 1]])); // 三点共线
  assert.ok(nearPt(segmentIntersection([0, 0], [2, 2], [0, 2], [2, 0]), [1, 1]));
  assert.equal(segmentIntersection([0, 0], [1, 0], [0, 1], [1, 1]), null);
});

test('validateCorners：接受任务书样例四角', () => {
  assert.deepEqual(validateCorners(SAMPLE, 10000, 8000), { ok: true, reason: '' });
  // 浮点坐标也接受（接口保留浮点）
  assert.equal(validateCorners(SAMPLE.map((p) => [p[0] + 0.25, p[1] - 0.5]), 10000, 8000).ok, true);
});

test('validateCorners：拒绝各种错误四角', () => {
  const cases = [
    [[0, 0], [1, 1], [1, 0], [0, 1]], // 点序交叉
    [[0, 0], [10, 0], [20, 0], [0, 10]], // 三点共线
    [[0, 0], [1, 0], [1, 1], [0, 1]], // 面积过小
    [[20000, 20000], [21000, 20000], [21000, 21000], [20000, 21000]], // 完全在底图外
    [[0, 0], [NaN, 0], [10, 10], [0, 10]], // NaN
    [[0, 0], [10, 0], [10, 10]], // 只有三点
    [[0, 0], [10, 0], ['1', 10], [0, 10]], // 类型错误
    'nope',
  ];
  for (const c of cases) {
    const r = validateCorners(c, 10000, 8000);
    assert.equal(r.ok, false, JSON.stringify(c));
    assert.ok(r.reason.length > 0);
  }
});

test('validateCorners：四角都在底图外但四边形包住整张底图也算重叠', () => {
  const big = [[-500, -500], [10500, -500], [10500, 8500], [-500, 8500]];
  assert.equal(validateCorners(big, 10000, 8000).ok, true);
});

test('normalizeCorners：字典形式 {A,B,C,D} 转成数组，数组原样返回，空值原样返回', async () => {
  const { normalizeCorners } = await import('../src/math.js');
  const dict = { A: SAMPLE[0], B: SAMPLE[1], C: SAMPLE[2], D: SAMPLE[3] };
  assert.deepEqual(normalizeCorners(dict), SAMPLE);
  assert.deepEqual(normalizeCorners(SAMPLE), SAMPLE);
  assert.equal(normalizeCorners(null), null);
  // 点序以 corner_order 为准
  assert.deepEqual(normalizeCorners(dict, ['D', 'C', 'B', 'A']), [SAMPLE[3], SAMPLE[2], SAMPLE[1], SAMPLE[0]]);
  assert.equal(validateCorners(null, 10000, 8000).reason, '四角为空（定位无效）');
});

test('normalizeCornersGps：四角经纬度 [纬度, 经度]，字典按 corner_order 排，不合法的一律 null', async () => {
  const { normalizeCornersGps } = await import('../src/math.js');
  const gps = [[30.4812159, 114.3040212], [30.4810598, 114.3040396], [30.4810499, 114.3039215], [30.4812039, 114.3039017]];
  assert.deepEqual(normalizeCornersGps(gps), gps);
  assert.deepEqual(normalizeCornersGps({ A: gps[0], B: gps[1], C: gps[2], D: gps[3] }), gps);
  assert.deepEqual(normalizeCornersGps({ A: gps[0], B: gps[1], C: gps[2], D: gps[3] }, ['D', 'C', 'B', 'A']), [gps[3], gps[2], gps[1], gps[0]]);
  // 负值（南纬 / 西经）合法
  assert.deepEqual(normalizeCornersGps([[-33.8568, 151.2153], [-33.85, 151.22], [-33.86, 151.21], [-33.855, 151.2]]).length, 4);
  assert.equal(normalizeCornersGps(null), null);
  assert.equal(normalizeCornersGps(undefined), null);
  assert.equal(normalizeCornersGps(gps.slice(0, 3)), null); // 只有两个点不够
  assert.equal(normalizeCornersGps([[91, 114], [30, 114], [30, 114], [30, 114]]), null); // 纬度超范围
  assert.equal(normalizeCornersGps([['30.48', 114.3], [30, 114], [30, 114], [30, 114]]), null); // 字符串不行
  assert.equal(normalizeCornersGps([[NaN, 114], [30, 114], [30, 114], [30, 114]]), null);
  assert.equal(normalizeCornersGps([[30.48], [30], [30], [30]]), null); // 缺经度
});

test('formatGps：经纬度显示到小数点后 6 位，带半球字母', async () => {
  const { formatGps } = await import('../src/overlay.js');
  assert.equal(formatGps([30.4812159, 114.3040212]), '30.481216°N, 114.304021°E');
  assert.equal(formatGps([-33.8568, -151.2153]), '33.856800°S, 151.215300°W');
  assert.equal(formatGps([0, 0]), '0.000000°N, 0.000000°E');
});
