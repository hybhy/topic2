// 生成联调样例底图：一张 10000×8000 的 PNG，画着铺砖网格、坐标刻度、回字图案和井盖，
// 并在任务书「联调示例」的四个角点位置画红十字，方便肉眼核对叠加是否落在正确位置。
// 只用 Node 标准库，逐行流式压缩，内存占用只有几行像素。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';

const WIDTH = 10000;
const HEIGHT = 8000;

// 颜色按 RGBA 字节的内存顺序写成小端 32 位整数
const rgba = (r, g, b) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
const C = {
  joint: rgba(150, 150, 145),
  major: rgba(70, 90, 130),
  ruler: rgba(30, 30, 30),
  ring: rgba(120, 120, 128),
  manhole: rgba(60, 60, 65),
  manholeRim: rgba(125, 125, 130),
  tree: rgba(90, 140, 70),
  treeCore: rgba(70, 110, 50),
  steps: rgba(190, 175, 150),
  stepLine: rgba(150, 138, 118),
  marker: rgba(210, 40, 40),
};
const shades = [rgba(205, 205, 200), rgba(198, 198, 193), rgba(212, 212, 206), rgba(201, 203, 199)];

// 5×7 点阵数字，每位一行，最高位在最左
const FONT = [
  [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
];

const MANHOLES = [[1200, 6200], [5600, 1400], [8800, 7200]];
const RING = { cx: 7000, cy: 5800, outer: 1600, band: 160 }; // 回字图案：三层方环
const TREE = { cx: 1500, cy: 1100, r: 230 };
const STEP_W = 350;

const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const hash = (a, b) => ((a * 73856093) ^ (b * 19349663)) >>> 0;
const fill = (row, x0, x1, color) => row.fill(color, Math.max(0, x0), Math.min(WIDTH, x1));

/** 把某一横行的跨度扩展成矩形/圆/环在该行的覆盖范围。 */
function ringSpans(cx, cy, half, band, y) {
  const d = Math.abs(y - cy);
  if (d > half) return [];
  if (d <= half - band) return [[cx - half, cx - half + band], [cx + half - band, cx + half]]; // 只剩左右两条竖边
  return [[cx - half, cx + half]];
}
function discSpan(cx, cy, r, y) {
  const d = r * r - (y - cy) * (y - cy);
  if (d < 0) return [];
  const s = Math.sqrt(d);
  return [[Math.round(cx - s), Math.round(cx + s) + 1]];
}

/** 生成第 y 行的像素。 */
function paintRow(row, y, markers) {
  // 铺砖：100 px 一块，每块颜色略有差异
  for (let tx = 0; tx * 100 < WIDTH; tx++) {
    fill(row, tx * 100, tx * 100 + 100, shades[hash(tx, Math.floor(y / 100)) % shades.length]);
  }
  // 砖缝：每 100 px 一条，横缝占两行
  for (let x = 0; x < WIDTH; x += 100) fill(row, x, x + 2, C.joint);
  if (y % 100 < 2) fill(row, 0, WIDTH, C.joint);
  // 主网格线：每 1000 px 一条
  for (let x = 0; x < WIDTH; x += 1000) fill(row, x, x + 6, C.major);
  if (y % 1000 < 6) fill(row, 0, WIDTH, C.major);
  // 左侧台阶
  fill(row, 0, STEP_W, C.steps);
  if (y % 60 < 3) fill(row, 0, STEP_W, C.stepLine);
  // 回字图案和树
  for (let k = 0; k < 3; k++) {
    const half = RING.outer / 2 - k * RING.band * 2;
    if (half <= 0) break;
    for (const [a, b] of ringSpans(RING.cx, RING.cy, half, RING.band, y)) fill(row, a, b, C.ring);
  }
  for (const [a, b] of discSpan(TREE.cx, TREE.cy, TREE.r, y)) fill(row, a, b, C.tree);
  for (const [a, b] of discSpan(TREE.cx + 40, TREE.cy - 20, TREE.r * 0.55, y)) fill(row, a, b, C.treeCore);
  // 井盖
  for (const [mx, my] of MANHOLES) {
    for (const [a, b] of discSpan(mx, my, 70, y)) fill(row, a, b, C.manhole);
    for (const [a, b] of discSpan(mx, my, 40, y)) fill(row, a, b, C.manholeRim);
  }
  // 边缘刻度：100 短、500 中、1000 长
  if (y < 100) {
    for (let x = 0; x < WIDTH; x += 100) {
      const len = x % 1000 === 0 ? 100 : x % 500 === 0 ? 60 : 30;
      if (y < len) fill(row, x, x + 2, C.ruler);
    }
  }
  if (y % 100 === 0) {
    const len = y % 1000 === 0 ? 100 : y % 500 === 0 ? 60 : 30;
    fill(row, 0, len, C.ruler);
  }
  // 坐标数字：横轴标在每条主线下方，纵轴标在主线的右侧
  for (let x = 1000; x < WIDTH; x += 1000) drawText(row, x + 16, 150, String(x), 4, C.ruler, y);
  for (let yy = 1000; yy < HEIGHT; yy += 1000) drawText(row, 160, yy + 16, String(yy), 4, C.ruler, y);
  // 样例四角的红十字
  for (const [mx, my] of markers) {
    if (Math.abs(y - my) <= 3) fill(row, mx - 50, mx + 50, C.marker);
    else if (Math.abs(y - my) <= 50) fill(row, mx - 3, mx + 3, C.marker);
  }
}

function drawText(row, x0, y0, text, scale, color, y) {
  const rowIdx = Math.floor((y - y0) / scale);
  if (rowIdx < 0 || rowIdx >= 7) return;
  for (let i = 0; i < text.length; i++) {
    const bits = FONT[text.charCodeAt(i) - 48][rowIdx];
    for (let col = 0; col < 5; col++) {
      if (bits & (1 << (4 - col))) fill(row, x0 + (i * 6 + col) * scale, x0 + (i * 6 + col + 1) * scale, color);
    }
  }
}

/**
 * 生成样例底图 PNG。
 * @param {string} outPath 输出文件
 * @param {Array<[number, number]>} markers 要画红十字标记的底图像素坐标
 */
export async function generateSampleMap(outPath, markers = []) {
  const bytesPerRow = WIDTH * 4;
  let raw = Buffer.alloc(bytesPerRow);
  let prev = Buffer.alloc(bytesPerRow);
  const idat = [];
  const deflate = zlib.createDeflate({ level: 4 });
  deflate.on('data', (d) => idat.push(d));
  const ended = once(deflate, 'end');

  for (let y = 0; y < HEIGHT; y++) {
    // zlib 在后台线程处理写入的数据，不会立刻拷贝，所以每一行的输出都要用新缓冲区
    const out = Buffer.alloc(1 + bytesPerRow);
    raw.fill(0);
    paintRow(new Uint32Array(raw.buffer, raw.byteOffset, WIDTH), y, markers);
    out[0] = y === 0 ? 1 : 2; // 首行用 Sub 滤波，其余用 Up 滤波（相邻行几乎相同，压缩后极小）
    for (let i = 0; i < bytesPerRow; i++) {
      const left = y === 0 ? (i >= 4 ? raw[i - 4] : 0) : prev[i];
      out[i + 1] = (raw[i] - left) & 0xff;
    }
    if (!deflate.write(out)) await once(deflate, 'drain');
    [raw, prev] = [prev, raw];
  }
  deflate.end();
  await ended;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // RGBA
  const data = Buffer.concat(idat);
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  for (let i = 0; i < data.length; i += 1 << 20) parts.push(chunk('IDAT', data.subarray(i, i + (1 << 20))));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  const png = Buffer.concat(parts);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, png);
  return { width: WIDTH, height: HEIGHT, bytes: png.length };
}
