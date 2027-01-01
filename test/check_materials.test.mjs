import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { checkDir, imageSize, mp4Info } from '../tools/check_materials.mjs';

const box = (type, ...body) => {
  const b = Buffer.concat(body);
  const out = Buffer.alloc(8 + b.length);
  out.writeUInt32BE(8 + b.length);
  out.write(type, 4, 'ascii');
  b.copy(out, 8);
  return out;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

function tinyPng(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  const chunk = (type, data) => {
    const c = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length);
    c.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(c), 8 + data.length);
    return out;
  };
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** 一个只有 moov 的假 MP4：1920×1080，10 秒。 */
function fakeMp4(width = 1920, height = 1080) {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(10000, 16); // duration → 10 秒
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(width << 16, 76);
  tkhd.writeUInt32BE(height << 16, 80);
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)))]);
}

const CORNERS = [[2350, 1680], [4260, 1750], [4190, 2860], [2280, 2780]];

function makeDir(t, { mapId = 'plaza_v1', overlayMapId = mapId, corners = CORNERS, withVideo = true, videoSize = [1920, 1080], declaredSize = [1920, 1080], declaredDuration = 10 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p6-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'plaza.png'), tinyPng(10000, 8000));
  fs.writeFileSync(path.join(dir, 'map.json'), JSON.stringify({ map_id: mapId, url: 'plaza.png', width: 10000, height: 8000 }));
  fs.mkdirSync(path.join(dir, 'overlays'));
  fs.mkdirSync(path.join(dir, 'clips'));
  const ov = { clip_id: '001', map_id: overlayMapId, video: '001.mp4', width: declaredSize[0], height: declaredSize[1], duration: declaredDuration, corners_px: corners };
  fs.writeFileSync(path.join(dir, 'overlays', '001.json'), JSON.stringify(ov));
  if (withVideo) fs.writeFileSync(path.join(dir, 'clips', '001.mp4'), fakeMp4(...videoSize));
  return dir;
}

test('imageSize：PNG 和 MP4 尺寸、时长', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p6-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.png'), tinyPng(640, 480));
  assert.deepEqual(imageSize(path.join(dir, 'a.png')), { type: 'png', width: 640, height: 480 });
  fs.writeFileSync(path.join(dir, 'a.mp4'), fakeMp4(3840, 2160));
  assert.deepEqual(mp4Info(path.join(dir, 'a.mp4')), { width: 3840, height: 2160, duration: 10 });
  assert.equal(imageSize(path.join(dir, 'nope.png')), null);
});

test('checkDir：一套完整的素材全部通过', (t) => {
  const r = checkDir(makeDir(t));
  assert.equal(r.ok, true, JSON.stringify(r.lines));
  assert.ok(r.lines.every((l) => l.level === 'ok'));
});

test('checkDir：底图尺寸和 map.json 不一致要报', (t) => {
  const dir = makeDir(t);
  fs.writeFileSync(path.join(dir, 'plaza.png'), tinyPng(6000, 5000));
  const r = checkDir(dir);
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.level === 'fail' && /6000×5000/.test(l.text)));
});

test('checkDir：四角的 map_id 和底图版本不符要报', (t) => {
  const r = checkDir(makeDir(t, { overlayMapId: 'plaza_v0' }));
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.level === 'fail' && /版本不符/.test(l.text)));
});

test('checkDir：错误四角、缺成片、成片尺寸不符都要报', (t) => {
  const bad = checkDir(makeDir(t, { corners: [CORNERS[0], CORNERS[2], CORNERS[1], CORNERS[3]] }));
  assert.ok(bad.lines.some((l) => l.level === 'fail' && /凸四边形/.test(l.text)));
  const missing = checkDir(makeDir(t, { withVideo: false }));
  assert.ok(missing.lines.some((l) => l.level === 'fail' && /成片不存在/.test(l.text)));
  const size = checkDir(makeDir(t, { videoSize: [3840, 2160] }));
  assert.ok(size.lines.some((l) => l.level === 'fail' && /成片实际 3840×2160/.test(l.text)));
});

test('checkDir：没有 overlays 只提醒不报错；缺 map.json 直接报错', (t) => {
  const dir = makeDir(t);
  fs.rmSync(path.join(dir, 'overlays'), { recursive: true });
  const r = checkDir(dir);
  assert.equal(r.ok, true);
  assert.ok(r.lines.some((l) => l.level === 'warn'));
  fs.rmSync(path.join(dir, 'map.json'));
  assert.equal(checkDir(dir).ok, false);
});

test('checkDir：P4 模板原样（字典四角、map_url）要指出两处格式问题', (t) => {
  const dir = makeDir(t);
  const ov = JSON.parse(fs.readFileSync(path.join(dir, 'overlays', '001.json'), 'utf8'));
  const { corners_px, ...rest } = ov;
  fs.writeFileSync(path.join(dir, 'overlays', '001.json'), JSON.stringify({ ...rest, corners_px: { A: corners_px[0], B: corners_px[1], C: corners_px[2], D: corners_px[3] }, corners_px_list: corners_px, corner_order: ['A', 'B', 'C', 'D'] }));
  fs.writeFileSync(path.join(dir, 'map.json'), JSON.stringify({ map_id: 'plaza_v1', map_url: 'plaza.png', width: 10000, height: 8000 }));
  const r = checkDir(dir);
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.level === 'fail' && /corners_px 是字典/.test(l.text)));
  assert.ok(r.lines.some((l) => l.level === 'fail' && /不是 map_url/.test(l.text)));
  // 四角本身是好的，按数组检查应该通过
  assert.ok(r.lines.some((l) => l.level === 'ok' && /四角 \(2350, 1680\)/.test(l.text)));
});
