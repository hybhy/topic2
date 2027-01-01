#!/usr/bin/env node
// 交接素材预检：P2 的底图、P4 的成片和四角放到一个目录后先跑这个，确认没问题再交给 P5 发布或放进 data/local。
// 用法：node tools/check_materials.mjs <目录>
// 目录里应该有：map.json、它 url 指向的底图、overlays/<编号>.json、对应的成片（clips/ 下或同级）。
// 全部通过退出码 0，否则 1。只用 Node 标准库。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateCorners, normalizeCorners, normalizeCornersGps } from '../src/math.js';

/** 读 JPEG / PNG 的像素尺寸，读不了返回 null。 */
export function imageSize(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (buf.length > 24 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { type: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= buf.length) {
      if (buf[pos] !== 0xff) break;
      const marker = buf[pos + 1];
      const len = buf.readUInt16BE(pos + 2);
      // SOF0～SOF15（除了 DHT、JPG、DAC）里带着尺寸
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: 'jpeg', height: buf.readUInt16BE(pos + 5), width: buf.readUInt16BE(pos + 7) };
      }
      pos += 2 + len;
    }
  }
  return null;
}

/** 读 MP4 的画面尺寸和时长（秒），读不了返回 null。 */
export function mp4Info(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  const boxes = (start, end) => {
    const out = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      let hdr = 8;
      if (size === 1) {
        size = Number(buf.readBigUInt64BE(pos + 8));
        hdr = 16;
      } else if (size === 0) size = end - pos;
      if (size < hdr || pos + size > end) break;
      out.push({ type, start: pos + hdr, end: pos + size });
      pos += size;
    }
    return out;
  };
  const find = (list, type) => list.find((b) => b.type === type);
  const top = boxes(0, buf.length);
  const moov = find(top, 'moov');
  if (!moov) return null;
  const moovBoxes = boxes(moov.start, moov.end);
  const mvhd = find(moovBoxes, 'mvhd');
  let duration = null;
  if (mvhd) {
    const v = buf[mvhd.start];
    if (v === 1) duration = Number(buf.readBigUInt64BE(mvhd.start + 24)) / buf.readUInt32BE(mvhd.start + 20);
    else duration = buf.readUInt32BE(mvhd.start + 16) / buf.readUInt32BE(mvhd.start + 12);
  }
  for (const trak of moovBoxes.filter((b) => b.type === 'trak')) {
    const tkhd = find(boxes(trak.start, trak.end), 'tkhd');
    if (!tkhd) continue;
    const off = tkhd.start + (buf[tkhd.start] === 1 ? 92 : 76);
    const width = buf.readUInt32BE(off) / 65536;
    const height = buf.readUInt32BE(off + 4) / 65536;
    if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height), duration: duration && Math.round(duration * 1000) / 1000 };
  }
  return null;
}

/** 有 ffprobe 就顺手查一下能不能直接给 WebRTC 用（和 P5 的 prepare_clip.py 同样的条件）。 */
function webrtcCompatible(file) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,has_b_frames', '-of', 'json', file], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return null;
  const s = JSON.parse(probe.stdout).streams?.[0];
  if (!s) return { ok: false, why: '没有视频轨' };
  const ok = s.codec_name === 'h264' && s.has_b_frames === 0 && s.pix_fmt === 'yuv420p' && s.width % 2 === 0 && s.height % 2 === 0;
  return { ok, why: ok ? '' : `codec=${s.codec_name} B帧=${s.has_b_frames} pix_fmt=${s.pix_fmt} ${s.width}x${s.height}` };
}

const rel = (dir, file) => path.relative(dir, file) || path.basename(file);

/** 检查一个目录，返回 { ok, lines: [{ level: 'ok'|'warn'|'fail', text }] }。 */
export function checkDir(dir) {
  const lines = [];
  const say = (level, text) => lines.push({ level, text });
  let fails = 0;
  const fail = (t) => {
    fails++;
    say('fail', t);
  };
  const warn = (t) => say('warn', t);
  const ok = (t) => say('ok', t);

  const mapFile = path.join(dir, 'map.json');
  if (!fs.existsSync(mapFile)) {
    fail('缺 map.json（P2 的交付：底图地址、map_id、宽、高）');
    return { ok: false, lines };
  }
  let map;
  try {
    map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  } catch (e) {
    fail(`map.json 不是合法 JSON：${e.message}`);
    return { ok: false, lines };
  }
  const mapOk = typeof map.map_id === 'string' && map.map_id && Number.isInteger(map.width) && map.width > 0 && Number.isInteger(map.height) && map.height > 0 && typeof map.url === 'string' && map.url;
  if (!mapOk) {
    fail(`map.json 字段不全：要有字符串 map_id、url，整数 width、height${map.map_url ? '（P5 的 get_map 读的字段名是 url，不是 map_url）' : ''}`);
  } else ok(`map.json：map_id=${map.map_id}，${map.width}×${map.height}`);

  if (map.url) {
    const image = path.join(dir, path.basename(map.url));
    if (!fs.existsSync(image)) fail(`底图文件不存在：${path.basename(map.url)}（map.json 的 url 指向它）`);
    else {
      const size = imageSize(image);
      if (!size) fail(`底图 ${path.basename(map.url)} 读不出尺寸（不是 JPEG/PNG？）`);
      else if (map.width && (size.width !== map.width || size.height !== map.height)) fail(`底图实际 ${size.width}×${size.height}，map.json 登记的是 ${map.width}×${map.height}，不一致。底图重新裁剪或缩放过就要更新 map.json 并换 map_id`);
      else ok(`底图 ${path.basename(map.url)}：${size.type} ${size.width}×${size.height}，和 map.json 一致`);
    }
  }

  const overlaysDir = path.join(dir, 'overlays');
  const overlays = fs.existsSync(overlaysDir) ? fs.readdirSync(overlaysDir).filter((f) => f.endsWith('.json')) : [];
  if (!overlays.length) warn('没有 overlays/*.json（P4 的成片四角还没到？只有底图也能显示）');
  for (const f of overlays) {
    const clipId = f.replace(/\.json$/, '');
    let ov;
    try {
      ov = JSON.parse(fs.readFileSync(path.join(overlaysDir, f), 'utf8'));
    } catch (e) {
      fail(`overlays/${f} 不是合法 JSON：${e.message}`);
      continue;
    }
    if (ov.clip_id !== clipId) fail(`overlays/${f}：clip_id=${ov.clip_id} 和文件名不一致`);
    if (map.map_id && ov.map_id !== map.map_id) fail(`overlays/${f}：map_id=${ov.map_id}，当前底图是 ${map.map_id}，版本不符（P2 重新出图后 P4 要重算四角）`);
    if (ov.corners_px && !Array.isArray(ov.corners_px)) {
      // P4 的模板把 corners_px 写成 {A,B,C,D} 字典，P5 的 service.py 只认 4 个 [x, y] 的数组
      ov = { ...ov, corners_px: normalizeCorners(ov.corners_px, ov.corner_order) };
      fail(`overlays/${f}：corners_px 是字典，P5 的 service.py 会报 invalid_corners。要填成 4 个 [x, y] 的数组（即 corners_px_list 的内容）`);
    }
    const check = validateCorners(ov.corners_px, map.width, map.height);
    if (!check.ok) fail(`overlays/${f}：corners_px 无效：${check.reason}`);
    else ok(`overlays/${f}：四角 ${ov.corners_px.map((p) => `(${p.map(Math.round).join(', ')})`).join(' ')}，凸四边形、在底图范围内`);
    if (ov.corners_gps != null) { // 可选项：四角的 WGS-84 经纬度，网页显示在标签第二行
      const gps = normalizeCornersGps(ov.corners_gps, ov.corner_order);
      if (!gps) warn(`overlays/${f}：corners_gps 格式不对（要 4 个 [纬度, 经度]，WGS-84 十进制度），网页会不显示经纬度`);
      else ok(`overlays/${f}：四角经纬度 ${gps.map((p) => `(${p[0].toFixed(6)}, ${p[1].toFixed(6)})`).join(' ')}`);
    }
    const videoName = path.basename(ov.video || `${clipId}.mp4`); // 没写 video 时 P5 默认找 clips/<编号>.mp4
    const videoFile = [path.join(dir, 'clips', videoName), path.join(dir, videoName)].find((p) => fs.existsSync(p));
    if (!videoFile) fail(`overlays/${f}：成片不存在：clips/${videoName}`);
    else {
      const info = mp4Info(videoFile);
      if (!info) fail(`成片 ${rel(dir, videoFile)} 读不出画面尺寸`);
      else {
        const mismatch = (ov.width && ov.width !== info.width) || (ov.height && ov.height !== info.height);
        if (mismatch) fail(`成片实际 ${info.width}×${info.height}，登记的是 ${ov.width}×${ov.height}`);
        else ok(`成片 ${rel(dir, videoFile)}：${info.width}×${info.height}，${info.duration}s`);
        if (ov.duration && info.duration && Math.abs(ov.duration - info.duration) > 0.5) warn(`成片实际 ${info.duration}s，登记 ${ov.duration}s（P5 会以实际为准）`);
      }
      const compat = webrtcCompatible(videoFile);
      if (compat && !compat.ok) warn(`成片不能直接给 WebRTC（${compat.why}），P5 会用 prepare_clip.py 转一下`);
    }
  }
  return { ok: fails === 0, lines };
}

function main() {
  const dir = process.argv[2];
  if (!dir) {
    console.log('用法：node tools/check_materials.mjs <目录>');
    process.exit(2);
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.log(`不是目录：${dir}`);
    process.exit(2);
  }
  const r = checkDir(dir);
  for (const l of r.lines) console.log(l.level === 'ok' ? `  ✓ ${l.text}` : l.level === 'warn' ? `  ! ${l.text}` : `  ✗ ${l.text}`);
  console.log(r.ok ? '预检通过' : `预检发现 ${r.lines.filter((l) => l.level === 'fail').length} 个问题`);
  process.exit(r.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
