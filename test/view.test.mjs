import { test } from 'node:test';
import assert from 'node:assert/strict';
import { View } from '../src/view.js';

const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;
const nearPt = (p, q, tol = 1e-9) => near(p[0], q[0], tol) && near(p[1], q[1], tol);

function setup(mapW = 10000, mapH = 8000, viewW = 1000, viewH = 800) {
  const v = new View();
  v.setMap(mapW, mapH);
  v.setViewport(viewW, viewH);
  v.fit();
  return v;
}

test('fit：整张底图居中装进窗口，四周留白', () => {
  const v = setup();
  assert.ok(near(v.scale, (800 - 48) / 8000));
  assert.ok(nearPt(v.toScreen(0, 0), [(1000 - 10000 * v.scale) / 2, 24]));
  assert.ok(nearPt(v.toScreen(10000, 8000), [1000 - (1000 - 10000 * v.scale) / 2, 776]));
});

test('zoomAt：鼠标指着的底图点在屏幕上不动', () => {
  const v = setup();
  const before = v.toMap(400, 300);
  v.zoomAt(400, 300, 3);
  assert.ok(nearPt(v.toScreen(before[0], before[1]), [400, 300]));
  assert.ok(near(v.scale, (800 - 48) / 8000 * 3));
});

test('缩放范围：不能缩到比整图还小，也不能超过上限', () => {
  const v = setup();
  const s0 = v.scale;
  v.zoomAt(500, 400, 0.1);
  assert.equal(v.scale, s0);
  v.zoomAt(500, 400, 1e9);
  assert.equal(v.scale, v.maxScale);
});

test('panBy：比窗口大的底图不会被整个拖出窗口', () => {
  const v = setup();
  v.zoomAt(500, 400, 8);
  v.panBy(-1e6, -1e6);
  assert.ok(v.tx <= 120 && v.tx >= v.viewWidth - v.mapWidth * v.scale - 120);
  assert.ok(v.ty <= 120 && v.ty >= v.viewHeight - v.mapHeight * v.scale - 120);
});

test('底图比窗口小时拖不动，始终居中', () => {
  const v = setup(100, 80, 1000, 800);
  v.panBy(500, 500);
  assert.ok(nearPt(v.toScreen(0, 0), [(1000 - 100 * v.scale) / 2, (800 - 80 * v.scale) / 2]));
});

test('setViewport：窗口变了保持原来的中心点', () => {
  const v = setup();
  v.zoomAt(300, 200, 4);
  const center = v.toMap(500, 400);
  v.setViewport(1600, 900);
  assert.ok(nearPt(v.toMap(800, 450), center, 1e-6));
});

test('visibleMapRect：裁到 [0,w]×[0,h]', () => {
  const v = setup();
  v.zoomAt(500, 400, 8);
  const r = v.visibleMapRect();
  assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 10000 && r.y + r.h <= 8000 && r.w > 0 && r.h > 0);
  // 整图时窗口里有些地方在底图外，要被裁掉
  const f = setup();
  assert.ok(near(f.visibleMapRect().x, 0) && near(f.visibleMapRect().w, 10000));
});
