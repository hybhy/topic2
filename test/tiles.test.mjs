import { test } from 'node:test';
import assert from 'node:assert/strict';

// Node 里没有 canvas，给 TilePyramid 一个假的：只记录画了什么，不真画
globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: '' }),
  }),
};

const { TilePyramid } = await import('../src/tiles.js');

const tick = () => new Promise((r) => setTimeout(r, 30));

function makeUploader(maxTextureSize = 8192) {
  return {
    maxTextureSize,
    created: 0,
    deleted: 0,
    createTexture() {
      this.created++;
      return { id: this.created };
    },
    deleteTexture() {
      this.deleted++;
    },
  };
}

test('金字塔层数和每级尺寸：10000×8000 逐级减半到能装进一块瓦片', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  assert.equal(p.maxLevel, 5);
  assert.equal(p.levels.length, 6);
  assert.deepEqual(p.levels.map((l) => [l.image.width, l.image.height]), [[10000, 8000], [5000, 4000], [2500, 2000], [1250, 1000], [625, 500], [313, 250]]);
  assert.equal(p.content, 496);
  assert.deepEqual([p.cols(0), p.rows(0)], [21, 17]);
  assert.deepEqual([p.cols(3), p.rows(3)], [3, 3]);
  assert.deepEqual([p.cols(5), p.rows(5)], [1, 1]);
  p.dispose();
});

test('声明的尺寸和图片实际尺寸不一致时，按声明尺寸重采样', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 6000, height: 5000, image: { width: 4000, height: 3000 }, uploader: up, onReady() {} });
  assert.deepEqual([p.levels[0].image.width, p.levels[0].image.height], [6000, 5000]);
  assert.equal(p.maxLevel, 4); // 6000/512 = 11.7 → 2^4 = 16
  p.dispose();
});

test('tileRect：瓦片负责的底图区域', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  assert.deepEqual(p.tileRect(0, 2, 3), { x: 992, y: 1488, w: 496, h: 496 });
  assert.deepEqual(p.tileRect(2, 1, 1), { x: 1984, y: 1984, w: 1984, h: 1984 });
  p.dispose();
});

test('chooseLevel：让一块瓦片纹理在屏幕上占 1～2 个物理像素', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  assert.equal(p.chooseLevel(1, 1), 0);
  assert.equal(p.chooseLevel(4, 2), 0);
  assert.equal(p.chooseLevel(0.5, 1), 1);
  assert.equal(p.chooseLevel(0.3, 1), 1);
  assert.equal(p.chooseLevel(0.25, 1), 2);
  assert.equal(p.chooseLevel(0.094, 2), 2); // 整图 + 高分屏
  assert.equal(p.chooseLevel(0.01, 1), 5);
  p.dispose();
});

test('visibleTiles：只报窗口里那几块', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  const vis = p.visibleTiles(0, { x: 0, y: 0, w: 1000, h: 1000 });
  assert.equal(vis.length, 9);
  assert.deepEqual(vis[0], [0, 0]);
  assert.deepEqual(vis[8], [2, 2]);
  const far = p.visibleTiles(0, { x: 9900, y: 7900, w: 500, h: 500 });
  assert.deepEqual(far, [[19, 15], [20, 15], [19, 16], [20, 16]]);
  assert.deepEqual(p.visibleTiles(5, { x: 0, y: 0, w: 10000, h: 8000 }), [[0, 0]]);
  p.dispose();
});

test('瓦片按需上传，最上面两级常驻', async () => {
  const up = makeUploader();
  let ready = 0;
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady: () => ready++ });
  await tick();
  // 第 4 级 2×2，第 5 级 1×1
  assert.equal(p.textures.size, 5);
  assert.ok(p.textures.get('4/0/0').pinned && p.textures.get('5/0/0').pinned);
  assert.ok(ready >= 1);
  assert.equal(p.getTexture(0, 1, 1), undefined, '还没上传时先返回空并排队');
  assert.equal(p.stats().queued, 1);
  await tick();
  assert.ok(p.getTexture(0, 1, 1));
  assert.equal(p.stats().queued, 0);
  p.dispose();
  assert.equal(up.deleted, 6);
});

test('findAncestor：没到位的瓦片用上级瓦片垫着，纹理坐标算对', async () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  await tick();
  const anc = p.findAncestor(0, 1, 0); // 第 0 级 (1,0) → 第 4 级 (0,0)
  assert.equal(anc.tex, p.textures.get('4/0/0').tex);
  const g = 8 / 512;
  const n = 16;
  assert.ok(Math.abs(anc.u0 - (g + (1 / n) * (1 - 2 * g))) < 1e-12);
  assert.ok(Math.abs(anc.v0 - g) < 1e-12);
  assert.ok(Math.abs(anc.du - (1 - 2 * g) / n) < 1e-12);
  const anc2 = p.findAncestor(2, 2, 2); // 第 2 级 (2,2) 在第 4 级里属于 (0,0)
  assert.equal(anc2.tex, p.textures.get('4/0/0').tex);
  assert.ok(Math.abs(anc2.u0 - (g + 0.5 * (1 - 2 * g))) < 1e-12, '落在上级瓦片的右下四分之一');
  p.dispose();
});

test('缓存满了淘汰最久没用的，常驻的不淘汰', async () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {}, maxTiles: 7 });
  await tick();
  for (let i = 0; i < 10; i++) p.getTexture(0, i, 0);
  await tick();
  assert.equal(p.textures.size, 7);
  assert.ok(p.textures.has('5/0/0') && p.textures.has('4/1/1'), '常驻瓦片还在');
  assert.ok(!p.textures.has('0/0/0') && p.textures.has('0/9/0'), '最早的被淘汰，最新的留下');
  p.dispose();
});

test('pruneQueue：视角移走后，不在窗口里的排队瓦片不再上传', async () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  await tick();
  for (let i = 0; i < 10; i++) p.getTexture(1, i, 0);
  assert.equal(p.stats().queued, 10);
  p.pruneQueue(new Set(['1/8/0', '1/9/0']));
  assert.equal(p.stats().queued, 2);
  await tick();
  assert.ok(p.textures.has('1/8/0') && !p.textures.has('1/0/0'));
  p.dispose();
});

test('可见瓦片拼起来正好盖住窗口里的底图区域，不重不漏', () => {
  const up = makeUploader();
  const p = new TilePyramid({ width: 10000, height: 8000, image: { width: 10000, height: 8000 }, uploader: up, onReady() {} });
  for (const [k, rect] of [[0, { x: 1234, y: 5678, w: 1500, h: 900 }], [2, { x: 0, y: 0, w: 10000, h: 8000 }], [3, { x: 4000, y: 4000, w: 100, h: 100 }]]) {
    const rects = p.visibleTiles(k, rect).map(([tx, ty]) => p.tileRect(k, tx, ty));
    // rect 里任取几个点，都应该恰好落在一块瓦片里
    for (let i = 0; i <= 10; i++) {
      for (let j = 0; j <= 10; j++) {
        const x = rect.x + (rect.w * i) / 10;
        const y = rect.y + (rect.h * j) / 10;
        if (x >= 10000 || y >= 8000) continue;
        const hits = rects.filter((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
        assert.equal(hits.length, 1, `级 ${k} 点 (${x}, ${y}) 应该只被一块瓦片覆盖`);
      }
    }
  }
  p.dispose();
});
