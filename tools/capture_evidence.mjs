#!/usr/bin/env node
// 验收证据采集：按任务书「验收项目」里和网页有关的三项，用 headless Chrome 把网页完整跑一遍，每一步截图并记下页面状态，
// 最后写 manifest.json 和 index.md —— 每张图对应哪一项、当时的播放状态和数值、是否达标。
//   A 局部贴合   四角、边线 1:1 截图；内部地标与底图的位移估计；缩放、拖动、改窗口大小后仍对齐；区域外像素与播放前一致；
//                合成画面的覆盖几何与接口四角一致（透视映射本身对不对）
//   B 播放与重播 首帧、末帧截图（和本地成片的首末帧比对）；结束恢复底图；重播从头开始；停止
//   C 异常处理   底图版本错误 / 错误四角 / 定位无效（开发服务器 mock 模拟）；断流后重连（要给 --p5ctl）
//   D 坐标标签   四角的底图像素坐标和经纬度
// 用法：
//   CHROME_BIN=/path/to/chrome node tools/capture_evidence.mjs [--url http://127.0.0.1:5175/] [--file-url http://127.0.0.1:5173/]
//       [--out P6_delivery/evidence] [--only A,B,C,D] [--p5ctl /path/to/run_p5.sh] [--width 1600 --height 1000]
//   --url       被测网页（npm start，转发到真实 P5 服务）
//   --file-url  npm run mock:real 的地址，用本地成片的首末帧和合成画面做对照；写 --file-url '' 就跳过这两项
//   --p5ctl     方影 P5 服务的启停脚本（start|stop），给了才做「断流 → 重连」
//   环境变量 KEEP_TMP=1 保留 recordings/evidence_tmp 里比对用的无损截图（默认比对完就删）
// 像素比对、相关系数、拼图都在另一个 headless 页面里做（tools/compose_lib.mjs 注入），除了 Chrome 不需要别的工具。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch, sleep, STATUS_EXPR } from './cdp.mjs';
import { LIB } from './compose_lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const opt = (name, def) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : def);
const CFG = {
  url: opt('url', 'http://127.0.0.1:5175/'),
  fileUrl: opt('file-url', 'http://127.0.0.1:5173/'),
  out: path.resolve(ROOT, opt('out', 'recordings/evidence')),
  only: opt('only', 'A,B,C,D').split(',').map((s) => s.trim().toUpperCase()),
  p5ctl: opt('p5ctl', ''),
  width: Number(opt('width', 1600)),
  height: Number(opt('height', 1000)),
};
const DIR = { A: 'A_alignment', B: 'B_playback', C: 'C_faults', D: 'D_gps' };
const RAW = 'raw'; // 没拼过的原始截图
const TMP = path.join(ROOT, 'recordings', 'evidence_tmp'); // 像素比对用的无损截图和拼图页，比完就删
const fileUrl = (f) => `file://${path.isAbsolute(f) ? f : path.join(CFG.out, f)}`; // 相对路径按 evidence 目录算

// 内部地标（底图像素坐标，按 P2 正式底图 plaza_p2_base_map_v1 5501×4469）：回字图案（上）的内框、井盖、回字图案（下）的内框，
// 都在四边形里面、离边线 150 px 以上。底图换了要先把这三个坐标换到新底图上（找到地标，填它的中心）
const LANDMARKS = [
  { name: '回字图案（上）', x: 3222, y: 1146 },
  { name: '井盖', x: 1894, y: 2769 },
  { name: '回字图案（下）', x: 3086, y: 3524 },
];
const LANDMARK_WIN = 320; // 比对窗口边长（底图像素）
const SHIFT_SEARCH = 10; // 位移搜索范围（像素）
const GEOMETRY_TOL = 1.5; // 合成画面四角和接口四角允许的偏差（屏幕像素）

// ---------- 页面操作 ----------
const STAGE_RECT = `(() => { const r = document.getElementById('stage').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`;
const TILES_DONE = `(() => { const p = window.__p6?.pyramid; return !!p && !p.pumpScheduled && p.queue.length === 0 && document.getElementById('loading').hidden; })()`;
const MATERIALS = `({ map: window.__p6.player.map, overlay: (() => { const o = window.__p6.player.overlay; return o && { clip_id: o.clip_id, map_id: o.map_id, width: o.width, height: o.height, duration: o.duration, fps: o.fps, corners_px: o.corners_px, corner_order: o.corner_order, corners_gps: o.corners_gps ?? null }; })() })`;

async function openPage(c, url, { autoplay = false, extra = {} } = {}) {
  const u = new URL(url);
  if (!autoplay) u.searchParams.set('autoplay', '0');
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  await c.navigate(u.href);
  await c.until(`window.__p6 && ['ready', 'error'].includes(window.__p6.player.state)`, { timeout: 60000 });
  await c.until(TILES_DONE, { timeout: 60000 });
  await sleep(500);
  return c.evaluate(STATUS_EXPR);
}

async function lookAt(c, x, y, scale) {
  await c.lookAt(x, y, scale);
  await c.until(TILES_DONE, { timeout: 30000 });
  await sleep(350);
}

/** 勾选框打勾/取消（边框、坐标标签）。 */
async function setToggles(c, border, labels) {
  await c.evaluate(`(() => { for (const [id, want] of [['chk-border', ${border}], ['chk-labels', ${labels}]]) { const el = document.getElementById(id); if (el.checked !== want) el.click(); } })()`);
  await sleep(250);
}

/** 没在播放、或者服务端报的剩余时间不够 minRemaining 秒，就点「重播」。剩余时间直接问服务端，不用页面缓存的。 */
async function ensurePlaying(c, minRemaining = 4) {
  const s = await c.evaluate(`window.__p6.api.status(window.__p6.config.clipId).then((s) => ({ state: s.state, left: (s.duration || 10) - (s.elapsed ?? 99) }), () => ({ state: 'x', left: 0 }))`);
  if (s.state === 'playing' && (await c.evaluate('window.__p6.player.state')) === 'playing' && s.left >= minRemaining) return;
  await c.clickId('btn-replay');
  await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000, interval: 50 });
  await sleep(700); // 等第一帧传进显卡
}

/** 以底图点 (x, y) 为中心截 w×h（CSS 像素）。离底图边太近时中心往底图里挪，免得截到窗口外的黑边。 */
async function cropAt(c, file, x, y, w, h, { jpeg = false } = {}) {
  const r = await c.evaluate(STAGE_RECT);
  const m = await c.evaluate(`(() => { const v = window.__p6.view; const half = ${Math.round(Math.max(w, h) / 2)} / v.scale; return [Math.min(Math.max(${x}, ${w} / 2 / v.scale), v.mapWidth - ${w} / 2 / v.scale), Math.min(Math.max(${y}, ${h} / 2 / v.scale), v.mapHeight - ${h} / 2 / v.scale)]; })()`);
  const [sx, sy] = await c.evaluate(`window.__p6.view.toScreen(${m[0]}, ${m[1]})`);
  const left = r.left + sx - w / 2;
  const top = r.top + sy - h / 2;
  await c.screenshot(file, { ...(jpeg ? { format: 'jpeg', quality: 92 } : {}), clip: { x: Math.round(left), y: Math.round(top), width: w, height: h } });
  return { x: Math.round(left), y: Math.round(top), width: w, height: h, centerMap: m.map((v) => Math.round(v)) };
}

/** 只截舞台（不含标题栏和状态栏），给像素比对用。底部少截 4 行，免得把紧贴着的进度条带进来。 */
async function stageShot(c, file, { jpeg = false } = {}) {
  const r = await c.evaluate(STAGE_RECT);
  const clip = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) - 4 };
  await c.screenshot(file, { ...(jpeg ? { format: 'jpeg', quality: 92 } : {}), clip });
  return clip;
}

// ---------- 证据登记 ----------
const entries = [];
const checks = {};
const consoleLogs = {};
/** 截一张整页图并登记为证据。quiet：只截图、不登记不打日志（中间过程用的图）。 */
async function shot(c, item, id, title, { file, lossless = false, quiet = false } = {}) {
  const rel = file || `${DIR[item]}/${id}.jpg`;
  const out = path.join(CFG.out, rel);
  if (!lossless && !/\.jpe?g$/.test(rel)) throw new Error(`${rel}：截图存 jpeg 就行，要比像素的用 lossless`);
  await c.screenshot(out, lossless ? {} : { format: 'jpeg', quality: 92 });
  const entry = { id, item, title, file: rel, status: await c.evaluate(STATUS_EXPR) };
  if (quiet) return entry;
  entries.push(entry);
  console.log(`  [${item}] ${id}  ${entry.status.player}${entry.status.elapsed != null ? ` ${entry.status.elapsed}s` : ''}`);
  return entry;
}
function figure(item, id, title, file, panels, extra = {}) {
  const entry = { id, item, title, file, sources: panels.map((p) => p.src), ...extra };
  entries.push(entry);
  console.log(`  [${item}] ${id}  拼图 ${path.basename(file)}`);
  return entry;
}
function check(name, pass, detail) {
  checks[name] = { pass, detail };
  console.log(`  ${pass === null ? '跳过' : pass ? '通过' : '未通过'}  ${name}：${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

// ---------- 拼图和像素比对（在另一个 headless 页面里做） ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const COMPOSE_CSS = `
body { margin: 0; background: #14171d; color: #e6e9ef; font-family: 'WenQuanYi Micro Hei', 'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
.wrap { display: inline-block; padding: 18px 20px 20px; }
h1 { font-size: 19px; margin: 0 0 4px; font-weight: 600; }
h1 .id { color: #ffd166; margin-right: 10px; }
.sub { color: #9aa3b2; font-size: 13px; margin: 0 0 14px; line-height: 1.5; }
.grid { display: grid; gap: 12px; align-items: start; }
figure { margin: 0; background: #1d2129; border: 1px solid #2c313b; border-radius: 4px; overflow: hidden; }
img { display: block; }
.crop { position: relative; overflow: hidden; }
.crop img { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
figcaption { padding: 7px 10px; font-size: 13px; color: #d5dbe6; line-height: 1.45; border-top: 1px solid #2c313b; }
figcaption b { color: #ffd166; font-weight: 600; }
.note { margin-top: 14px; font-size: 12.5px; color: #9aa3b2; line-height: 1.6; }
`;

async function openComposer() {
  const c = await launch({ width: 1600, height: 1000, args: ['--allow-file-access-from-files'] });
  await c.navigate(`file://${TMP}/_lib.html`);
  await c.evaluate(LIB);
  return c;
}

/**
 * 把几张截图拼成一张带标题和说明的图。panels: [{ src, caption, width, crop }]，
 * width 是显示宽度（默认原宽）；crop { x, y, w, h, zoom } 只显示截图的一块并放大。
 */
async function compose(comp, { id, title, sub, columns, panels, note, file }) {
  const panelHtml = (p) => {
    let img = `<img src="${esc(fileUrl(p.src))}"${p.width ? ` style="width:${p.width}px"` : ''}>`;
    if (p.crop) {
      const { x, y, w, h, zoom } = p.crop;
      img = `<div class="crop" style="width:${Math.round(w * zoom)}px;height:${Math.round(h * zoom)}px"><img src="${esc(fileUrl(p.src))}" style="width:${CFG.width}px;transform:translate(${-x * zoom}px, ${-y * zoom}px) scale(${zoom})"></div>`;
    }
    return `<figure>${img}<figcaption>${p.caption}</figcaption></figure>`;
  };
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${COMPOSE_CSS}</style></head><body><div class="wrap">
<h1><span class="id">${esc(id)}</span>${esc(title)}</h1>
<div class="sub">${esc(sub)}</div>
<div class="grid" style="grid-template-columns:repeat(${columns}, max-content)">${panels.map(panelHtml).join('')}</div>${note ? `<div class="note">${note}</div>` : ''}</div></body></html>`;
  fs.mkdirSync(TMP, { recursive: true });
  const page = path.join(TMP, `compose_${id}.html`);
  fs.writeFileSync(page, html);
  await comp.navigate(fileUrl(page));
  await comp.evaluate(LIB); // 换了页面，库要重新注入
  await comp.evaluate(`Promise.all([...document.images].map((i) => i.decode().catch(() => {})))`);
  const size = await comp.evaluate(`(() => { const r = document.querySelector('.wrap').getBoundingClientRect(); return { width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()`);
  await comp.viewport(size.width, size.height);
  await sleep(300);
  await comp.screenshot(path.join(CFG.out, file), { format: 'jpeg', quality: 90 });
  return { width: size.width, height: size.height };
}

/** 把 compare 返回的差异图存成文件，返回相对 evidence 目录的路径。 */
function saveDiff(cmp, name) {
  const rel = `raw/${name}.jpg`;
  fs.mkdirSync(path.join(CFG.out, RAW), { recursive: true });
  fs.writeFileSync(path.join(CFG.out, rel), Buffer.from(cmp.diffUrl.split(',')[1], 'base64'));
  delete cmp.diffUrl;
  return rel;
}

/** 无损 PNG 转成 jpg 存档（比对已经做完，数字记在 manifest 里）。 */
async function toJpg(comp, src, dest, quality = 0.92) {
  const data = await comp.evaluate(`window.__lib.load(${JSON.stringify(fileUrl(src))}).then((i) => { const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; c.getContext('2d').drawImage(i, 0, 0); return c.toDataURL('image/jpeg', ${quality}); })`);
  fs.writeFileSync(dest, Buffer.from(data.split(',')[1], 'base64'));
}

const fmtPct = (x) => `${(x * 100).toFixed(0)}%`;

// ---------- A 局部贴合 + D 坐标标签 ----------
async function scenarioA(c, comp) {
  const st = await openPage(c, CFG.url);
  if (st.player !== 'ready') throw new Error(`页面没进入就绪状态：${st.player} ${st.message}`);
  const materials = await c.evaluate(MATERIALS);
  const corners = materials.overlay.corners_px;
  const names = materials.overlay.corner_order;
  const rawA = `${RAW}/A`;
  fs.mkdirSync(path.join(CFG.out, rawA), { recursive: true });
  const raw = (n) => `${rawA}/${n}.png`;

  await c.clickId('btn-fit');
  await sleep(400);
  await shot(c, 'A', 'A1_overview_ready', '播放前：整张底图 + 四角边框和坐标标签');

  // 区域外比对用的底图原样（关掉边框和标签，连「录像回放」标注一起把 SVG 层藏起来，无损截图）
  await setToggles(c, false, false);
  await c.evaluate(`document.getElementById('overlay').style.visibility = 'hidden'`);
  const before = path.join(TMP, 'A8_before.png');
  await stageShot(c, before);
  // 内部地标：只有底图时的样子（1:1）
  for (const [i, lm] of LANDMARKS.entries()) {
    await lookAt(c, lm.x, lm.y, 1);
    await cropAt(c, path.join(CFG.out, raw(`A5_map_${i}`)), lm.x, lm.y, LANDMARK_WIN, LANDMARK_WIN);
  }
  await setToggles(c, true, true);
  await c.clickId('btn-fit');
  await sleep(300);

  // 播放
  await c.clickId('btn-play');
  await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000, interval: 50 });
  await sleep(900);
  await shot(c, 'A', 'A2_overview_playing', '播放中：视频按四角贴在底图上，标题栏出现「录像回放」');

  // 区域外比对：播放中同一视野、同样藏起 SVG 层
  await setToggles(c, false, false);
  await c.evaluate(`document.getElementById('overlay').style.visibility = 'hidden'`);
  const playing = path.join(TMP, 'A8_playing.png');
  await stageShot(c, playing);
  const poly = await c.evaluate(`window.__p6.player.corners.map(([x, y]) => window.__p6.view.toScreen(x, y))`);
  const cmp = await comp.evaluate(`window.__lib.compare(${JSON.stringify(fileUrl(before))}, ${JSON.stringify(fileUrl(playing))}, ${JSON.stringify(poly)})`);
  const diffFile = saveDiff(cmp, 'A8_diff');
  const o = cmp.outside;
  const uncovered = cmp.inside.uncoveredCore;
  check('A8_outside_unchanged', o.changed === 0, `四边形（边线两侧 6 px 不计）以外 ${o.count} 个像素，播放前后不同的 ${o.changed} 个，最大差 ${o.max}`);
  check('A8_inside_covered', uncovered <= 50, `四边形内部 ${cmp.inside.count} 个像素里视频没盖到（和底图完全一样、连成片）的 ${uncovered} 个（零星相等的单点 ${cmp.inside.uncovered - uncovered} 个不算）；平均差 ${cmp.inside.mean} 灰度级`);
  await c.evaluate(`document.getElementById('overlay').style.visibility = ''`);
  await setToggles(c, true, true);

  // 内部地标：播放中同一位置
  await ensurePlaying(c, 7);
  const shifts = [];
  for (const [i, lm] of LANDMARKS.entries()) {
    await lookAt(c, lm.x, lm.y, 1);
    await cropAt(c, path.join(CFG.out, raw(`A5_video_${i}`)), lm.x, lm.y, LANDMARK_WIN, LANDMARK_WIN);
    const r = await comp.evaluate(`window.__lib.nccShift(${JSON.stringify(fileUrl(path.join(CFG.out, raw(`A5_map_${i}`))))}, ${JSON.stringify(fileUrl(path.join(CFG.out, raw(`A5_video_${i}`))))}, { x: 0, y: 0, w: ${LANDMARK_WIN}, h: ${LANDMARK_WIN} }, ${SHIFT_SEARCH})`);
    shifts.push({ ...lm, ...r });
  }
  const worst = shifts.reduce((a, s) => (Math.hypot(s.dx, s.dy) > Math.hypot(a.dx, a.dy) ? s : a));
  check('A5_landmark_shift', shifts.every((s) => Math.hypot(s.dx, s.dy) <= 5 && s.r >= 0.5), shifts.map((s) => `${s.name}: 位移 (${s.dx}, ${s.dy}) px, r=${s.r}`).join('；'));
  await setToggles(c, true, true);

  // 四角 1:1
  const cornerShots = [];
  for (const [i, name] of names.entries()) {
    await ensurePlaying(c);
    await lookAt(c, corners[i][0], corners[i][1], 1);
    await cropAt(c, path.join(CFG.out, raw(`A3_corner_${name}`)), corners[i][0], corners[i][1], 640, 480);
    cornerShots.push({ name, src: raw(`A3_corner_${name}`), pt: corners[i].map((v) => v.toFixed(2)).join(', ') });
  }
  // 边线中点 1:1
  const edgeShots = [];
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    await ensurePlaying(c);
    await lookAt(c, mx, my, 1);
    const f = await cropAt(c, path.join(CFG.out, raw(`A4_edge_${names[i]}${names[(i + 1) % 4]}`)), mx, my, 640, 480);
    edgeShots.push({ name: `${names[i]}–${names[(i + 1) % 4]}`, src: raw(`A4_edge_${names[i]}${names[(i + 1) % 4]}`), info: f });
  }
  // 缩放、拖动：真实的鼠标滚轮和拖动事件（CDP Input），放大到角 B。播放中页面很忙，每个输入事件都要等一帧，
  // 所以滚轮只发两格、拖动只发一次移动，两段之间重播一次留足时间
  await lookAt(c, corners[1][0], corners[1][1], 1);
  await ensurePlaying(c, 9);
  const r = await c.evaluate(STAGE_RECT);
  let [bx, by] = await c.evaluate(`window.__p6.view.toScreen(${corners[1][0]}, ${corners[1][1]})`);
  bx += r.left; by += r.top;
  const zx = [];
  zx.push(await shot(c, 'A', 'A6_zoom_drag_1x', '角 B，缩放 1:1', { file: `${rawA}/A6_1x.jpg` }));
  await c.wheel(bx, by, -300, 2);
  await c.until(TILES_DONE, { timeout: 30000 });
  await sleep(300);
  zx.push(await shot(c, 'A', 'A6_zoom_drag_zoomed', '角 B，鼠标滚轮放大 2 格', { file: `${rawA}/A6_zoomed.jpg` }));
  await ensurePlaying(c, 8);
  await c.drag(bx, by, bx - 260, by - 170, 1);
  await c.until(TILES_DONE, { timeout: 30000 });
  await sleep(300);
  zx.push(await shot(c, 'A', 'A6_zoom_drag_dragged', '放大后拖动 310 px', { file: `${rawA}/A6_dragged.jpg` }));
  const z = zx.map((e) => e.status.scale);
  check('A6_zoom_drag', z[1] > 2 * z[0] && z[1] === z[2] && zx.every((e) => e.status.player === 'playing' && e.status.visible), `缩放 ${fmtPct(z[0])} → ${fmtPct(z[1])}，拖动前后缩放不变，全程视频层可见`);
  // 改窗口大小
  await ensurePlaying(c, 5);
  await c.viewport(1100, 700);
  await sleep(1200);
  await c.until(TILES_DONE, { timeout: 30000 });
  await sleep(400);
  const rs = await shot(c, 'A', 'A7_resize_1100x700', '窗口从 1600×1000 改成 1100×700（保持中心）');
  await c.viewport(CFG.width, CFG.height);
  await sleep(1200);
  await c.until(TILES_DONE, { timeout: 30000 });
  check('A7_resize', rs.status.player === 'playing' && rs.status.visible, `改窗口后视频层仍在，缩放 ${fmtPct(rs.status.scale)}`);
  // 停止 → 恢复底图
  await ensurePlaying(c, 3);
  await c.clickId('btn-stop');
  await c.until(`['stopped', 'ended'].includes(window.__p6.player.state)`, { timeout: 10000 });
  await sleep(400);
  const stopped = await shot(c, 'A', 'A9_stopped', '点「停止」后：视频层撤掉，恢复完整底图');
  check('A9_stopped_restored', !stopped.status.visible && stopped.status.player === 'stopped', `状态 ${stopped.status.player}，视频层 visible=${stopped.status.visible}`);

  // D 坐标标签（角 A 放大到 2 倍）
  await ensurePlaying(c);
  await lookAt(c, corners[0][0], corners[0][1], 2);
  await cropAt(c, path.join(CFG.out, `${DIR.D}/D1_gps_labels.jpg`), corners[0][0], corners[0][1], 900, 560, { jpeg: true });
  const labelTexts = await c.evaluate(`[...document.querySelectorAll('#overlay .corner')].map((g) => g.textContent)`);
  entries.push({ id: 'D1_gps_labels', item: 'D', title: '坐标标签：角 A 放大 2 倍，标签第一行底图像素坐标，第二行经纬度', file: `${DIR.D}/D1_gps_labels.jpg`, labels: labelTexts });
  check('D1_gps_labels', labelTexts.every((t) => /°[NS], \d+\.\d+°[EW]/.test(t)), labelTexts.join(' ｜ '));

  // 透视映射的几何：开发服务器的合成画面（网格 + 字母）和底图完全不同，变化区域的轮廓就是视频层真正盖住的四边形。
  // 顺带看字母方向：画面左上角的 A 应该落在接口给的角 A 上（视频相对底图转了约 94°，所以 A 在底图的右上）。
  let geometry = null;
  if (CFG.fileUrl) {
    const ref = await launch({ width: CFG.width, height: CFG.height });
    try {
      await openPage(ref, CFG.fileUrl, { extra: { source: 'canvas' } });
      await ref.evaluate(`document.getElementById('overlay').style.visibility = 'hidden'`);
      await sleep(400);
      const g0 = path.join(TMP, 'A10_before.png');
      const g1 = path.join(TMP, 'A10_playing.png');
      await stageShot(ref, g0);
      await ref.clickId('btn-play');
      await ref.until(`window.__p6.player.state === 'playing' && window.__p6.player.visible`, { timeout: 20000 });
      await sleep(800);
      await stageShot(ref, g1);
      const poly = await ref.evaluate(`window.__p6.player.corners.map(([x, y]) => window.__p6.view.toScreen(x, y))`);
      const offs = await comp.evaluate(`window.__lib.quadOffsets(${JSON.stringify(fileUrl(g0))}, ${JSON.stringify(fileUrl(g1))}, ${JSON.stringify(poly)})`);
      await ref.evaluate(`document.getElementById('overlay').style.visibility = ''`);
      await sleep(300);
      geometry = Object.fromEntries(names.map((n, i) => [n, offs[i].offset]));
      const worst = Math.max(...offs.flatMap((o) => o.offset.map(Math.abs)));
      await shot(ref, 'A', 'A10_proto_orientation', '开发模式合成画面贴到底图上：字母 A/B/C/D 在画面四角（左上/右上/右下/左下），应分别落在标注的同名角上', {
        file: `${DIR.A}/A10_proto_orientation.jpg`,
      });
      check('A10_geometry', worst <= GEOMETRY_TOL, `合成画面实际覆盖的四边形的角相对接口四角的偏差（屏幕像素，整图视野）：${names.map((n, i) => `${n} (${offs[i].offset.join(', ')})`).join('，')}`);
    } finally {
      c.logs.push(...ref.logs.splice(0).map((l) => `[合成画面页] ${l}`));
      ref.close();
    }
  }

  // 拼图
  await compose(comp, {
    id: 'A3', title: '四角 1:1（播放中，边框 + 坐标标签）', sub: '每个角截 640×480 屏幕像素 = 底图原像素；黄点是接口给的角点，虚线是边框，画面里视频和底图在同一位置的地面纹理相接。',
    columns: 2, file: `${DIR.A}/A3_corners_1to1.jpg`,
    panels: cornerShots.map((s) => ({ src: s.src, caption: `<b>角 ${s.name}</b>　底图像素 (${s.pt})` })),
  });
  await compose(comp, {
    id: 'A4', title: '四条边线中点 1:1（播放中）', sub: '虚线两侧一边是底图、一边是视频画面，地砖缝和井盖在边线两侧应当接得上。',
    columns: 2, file: `${DIR.A}/A4_edges_1to1.jpg`,
    panels: edgeShots.map((s) => ({ src: s.src, caption: `<b>边 ${s.name}</b>　中点 (${s.info.centerMap[0]}, ${s.info.centerMap[1]}) 附近` })),
  });
  await compose(comp, {
    id: 'A5', title: '内部地标：底图（左）和播放中的视频（右）同一位置比对', sub: `${LANDMARK_WIN}×${LANDMARK_WIN} 像素窗口，1:1；在 ±${SHIFT_SEARCH} px 范围内搜归一化互相关的最大值，得到视频相对底图的位移。`,
    columns: 2, file: `${DIR.A}/A5_interior_landmarks.jpg`,
    panels: shifts.flatMap((s, i) => [
      { src: raw(`A5_map_${i}`), caption: `<b>${s.name}</b> 中心 (${s.x}, ${s.y}) — 只有底图` },
      { src: raw(`A5_video_${i}`), caption: `<b>${s.name}</b> — 视频画面：位移 (${s.dx}, ${s.dy}) px，相关系数 ${s.r}（零位移处 ${s.r0}）` },
    ]),
    note: `位移为正表示视频里的地标比底图里的偏右 / 偏下。三处最大位移 ${Math.hypot(worst.dx, worst.dy).toFixed(1)} px（底图像素，约 ${(Math.hypot(worst.dx, worst.dy) * 0.527).toFixed(1)} cm）。`,
  });
  await compose(comp, {
    id: 'A6', title: '缩放和拖动后仍对齐（真实鼠标滚轮 + 拖动）', sub: '以角 B 为中心滚轮放大（2 格，每格 ×1.57），再向左上拖 310 px；边框、标签和视频层共用同一套视图参数。',
    columns: 3, file: `${DIR.A}/A6_zoom_drag.jpg`,
    panels: [
      { src: zx[0].file, width: 800, caption: `<b>1:1</b>（缩放 ${fmtPct(z[0])}）` },
      { src: zx[1].file, width: 800, caption: `<b>滚轮放大后</b>（缩放 ${fmtPct(z[1])}，两格），光标处的角 B 不动` },
      { src: zx[2].file, width: 800, caption: `<b>拖动后</b>（缩放不变 ${fmtPct(z[2])}）` },
    ],
  });
  await compose(comp, {
    id: 'A8', title: '区域外保持原图（播放前 vs 播放中）', sub: '两张截图只含舞台区域，藏起了边框、坐标标签和「录像回放」标注，只剩 WebGL 画布；右图是差异放大 8 倍（黑 = 完全相同），青色是四边形边线。',
    columns: 3, file: `${DIR.A}/A8_outside_unchanged.jpg`,
    panels: [
      { src: path.relative(CFG.out, before), width: 760, caption: '<b>播放前</b>（底图原样）' },
      { src: path.relative(CFG.out, playing), width: 760, caption: '<b>播放中</b>' },
      { src: diffFile, width: 760, caption: `<b>差异</b>：四边形以外 ${o.count} 像素中不同的 <b>${o.changed}</b> 个（最大差 ${o.max}）；四边形内部没盖到的 ${uncovered} 个；内部平均差 ${cmp.inside.mean}` },
    ],
  });
  // 比对用的无损截图转成 jpg 留档
  for (const [png, jpg] of [[before, 'A8_before.jpg'], [playing, 'A8_playing.jpg']]) {
    await toJpg(comp, png, path.join(CFG.out, rawA, jpg));
  }
  return { materials };
}

// ---------- B 播放与重播 ----------
async function scenarioB(c, comp) {
  const rawB = `${RAW}/B`;
  fs.mkdirSync(path.join(CFG.out, rawB), { recursive: true });
  await openPage(c, CFG.url);
  await c.clickId('btn-fit');
  await sleep(300);
  // 页面里记一条时间线：状态变化、每次状态查询的结果、视频元素的时间
  await c.evaluate(`(() => { window.__tl = []; const p = window.__p6.player; const t0 = performance.now(); const push = (ev, extra) => window.__tl.push({ t: Math.round(performance.now() - t0), ev, state: p.state, videoTime: p.source?.video ? +p.source.video.currentTime.toFixed(3) : null, ...extra }); p.on('state', (s) => push('state', { to: s })); p.on('status', (s) => push('status', { reported: s.state, elapsed: s.elapsed })); p.on('message', (m) => push('message', { kind: m.kind, text: m.text })); push('start'); })()`);
  const timeline = () => c.evaluate('window.__tl');

  const ready = await shot(c, 'B', 'B0_ready', '就绪：播放器已连接，底图 + 四角');
  // 四边形在整页截图里的位置（整图视野固定不变，后面比对首末帧要用）
  const poly = await c.evaluate(`window.__p6.player.corners.map(([x, y]) => { const [sx, sy] = window.__p6.view.toScreen(x, y); const r = document.getElementById('stage').getBoundingClientRect(); return [sx + r.left, sy + r.top]; })`);
  const F = (rel) => JSON.stringify(fileUrl(path.join(CFG.out, rel)));
  const b0 = path.join(TMP, 'B0_stage.png');
  await stageShot(c, b0);

  await c.clickId('btn-play');
  await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000, interval: 20 });
  const first = await shot(c, 'B', 'B1_first_frame', '点「播放」后立刻截：片头');
  // 和本地成片的首帧比对：文件源播到同一时刻
  await c.until(`window.__p6.player.status?.elapsed >= 4.5`, { timeout: 15000, interval: 100 });
  await shot(c, 'B', 'B2_mid_frame', '播放到一半');
  // 片尾：服务端报已播 ≥ 9.3 s 时截图（播放中页面很忙，截图本身要零点几秒，可能跨过结束时刻），
  // 所以要确认截到的还是视频：和播放前的整页图比，四边形内部平均差要明显；不行就重播一次再截
  let last = null;
  for (let attempt = 0; attempt < 3 && !last; attempt++) {
    if (attempt) {
      await c.clickId('btn-replay');
      await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000 });
    }
    // 页面自己每 250 ms 才查一次状态，忙的时候会跳过最后这一秒；这里直接问服务端
    await c.until(`window.__p6.api.status(window.__p6.config.clipId).then((s) => s.state === 'playing' && s.elapsed >= 9.0 && window.__p6.player.state === 'playing')`, { timeout: 15000, interval: 20 });
    const pre = await c.evaluate(STATUS_EXPR);
    pre.serverElapsed = await c.evaluate(`window.__p6.api.status(window.__p6.config.clipId).then((s) => s.elapsed)`);
    const e = await shot(c, 'B', 'B3_last_frame', '快结束时截：片尾', { quiet: true });
    const vis = pre.player === 'playing' && pre.serverElapsed >= 9.0 ? (await comp.evaluate(`window.__lib.compare(${F(ready.file)}, ${F(e.file)}, ${JSON.stringify(poly)})`)).inside.mean : 0;
    if (vis >= 3) {
      e.pre = pre;
      e.videoVisible = +vis.toFixed(2); // 四边形内部和播放前的平均差，> 0 说明视频层还在
      entries.push(e);
      console.log(`  [B] B3_last_frame  ${e.status.player} ${e.status.elapsed}s（截图前 ${pre.elapsed}s）`);
      last = e;
    }
  }
  const endedAt = await c.until(`window.__p6.player.state === 'ended'`, { timeout: 8000, interval: 50 });
  await sleep(500);
  const ended = await shot(c, 'B', 'B4_ended', '播放结束：视频层撤掉，恢复完整底图');
  const b4 = path.join(TMP, 'B4_stage.png');
  await stageShot(c, b4);
  const cmp = await comp.evaluate(`window.__lib.compare(${JSON.stringify(fileUrl(b0))}, ${JSON.stringify(fileUrl(b4))})`);
  check('B4_ended_restored', !ended.status.visible && cmp.outside.changed === 0 && cmp.inside.changed === 0, `状态 ${ended.status.player}，visible=${ended.status.visible}；结束后的舞台截图和播放前逐像素比较，不同的像素 ${cmp.outside.changed + cmp.inside.changed} 个`);
  check('B3_duration', last && last.pre.serverElapsed >= 9.0 && Math.abs((last.status.duration ?? 0) - 10.01) < 0.05, `服务端时长 ${last?.status.duration} s，片尾截图前服务端报已播 ${last?.pre.serverElapsed} s（页面缓存 ${last?.pre.elapsed} s；截图后 ${last?.status.elapsed} s，${last?.status.player}），截图里视频层仍在（四边形内部和播放前平均差 ${last?.videoVisible}）`);

  // 重播
  await c.clickId('btn-replay');
  await c.until(`window.__p6.player.state === 'playing' && window.__p6.player.status?.elapsed >= 0`, { timeout: 20000, interval: 20 });
  const replay = await shot(c, 'B', 'B5_replay_first', '点「重播」后立刻截：又从片头开始');
  check('B5_replay_from_start', replay.status.player === 'playing' && replay.status.elapsed < 1.5, `重播后截图时服务端报已播 ${replay.status.elapsed} s`);
  await sleep(1500);
  await c.clickId('btn-stop');
  await c.until(`window.__p6.player.state === 'stopped'`, { timeout: 8000, interval: 50 });
  await sleep(400);
  const stopped = await shot(c, 'B', 'B6_stopped', '重播 1.5 s 后点「停止」：恢复完整底图');
  check('B6_stopped_restored', !stopped.status.visible, `状态 ${stopped.status.player}，visible=${stopped.status.visible}`);
  const tl = await timeline();
  fs.writeFileSync(path.join(CFG.out, DIR.B, 'B_timeline.json'), JSON.stringify(tl, null, 1));
  fs.writeFileSync(
    path.join(CFG.out, DIR.B, 'B_timeline.txt'),
    tl.map((e) => `${String(e.t).padStart(6)} ms  ${e.ev.padEnd(7)} ${e.to ? `状态 → ${e.to}` : e.reported ? `服务端 ${e.reported} 已播 ${e.elapsed}s` : e.text ? `[${e.kind}] ${e.text}` : `状态 ${e.state}`}  视频时间 ${e.videoTime}s`).join('\n') + '\n',
  );
  entries.push({ id: 'B_timeline', item: 'B', title: '播放 → 结束 → 重播 → 停止 的时间线', file: `${DIR.B}/B_timeline.txt`, events: tl.length });

  // 首末帧和本地成片比对：成片用开发服务器的文件源逐时刻定格截图，在“会动的区域”（行人）上算均方根差，找和 WebRTC 首帧/末帧最像的时刻
  if (!CFG.fileUrl) return { ready, first, last };
  const Emid = +(((last.pre.serverElapsed + last.status.elapsed) / 2) || 0).toFixed(2);
  const ref = await launch({ width: CFG.width, height: CFG.height });
  const seekShot = async (t) => {
    await ref.evaluate(`new Promise((res) => { const v = window.__p6.player.source.video; v.addEventListener('seeked', () => res(v.currentTime), { once: true }); v.currentTime = ${t}; })`);
    await sleep(350);
    return shot(ref, 'B', `file_t${String(t).replace('.', '_')}`, `成片定格在 t=${t} s`, { file: `${rawB}/file_t${String(t).replace('.', '_')}.jpg`, quiet: true });
  };
  // w 和成片某一帧 cand 的均方根差，只算在“会动的区域”上（区域 = 成片 t=0 和 t=9.9 差得多的地方，即行人走过的路线）
  const stats = async (wEntry, candEntry) => comp.evaluate(`window.__lib.motionStats(${F(wEntry.file)}, ${F(candEntry.file)}, ${F(bg.file)}, ${F(end.file)}, ${JSON.stringify(poly)})`);
  let bg; // 成片 t=0：四边形里还没有行人
  let end; // 成片 t=9.9：行人在四边形里
  try {
    await openPage(ref, CFG.fileUrl);
    // 两个页面要一模一样的视野才能逐像素比：mock 模式标题栏多了个异常模拟下拉框，比真页面高 2 px，先藏起来
    await ref.evaluate(`document.getElementById('fault').style.display = 'none'`);
    await ref.clickId('btn-fit');
    await sleep(500);
    const geo = (s) => s.evaluate(`(() => { const r = document.getElementById('stage').getBoundingClientRect(); const v = window.__p6.view; return [r.left, r.top, r.width, r.height, v.scale, v.tx, v.ty].map((x) => +x.toFixed(4)); })()`);
    const g1 = await geo(c);
    const g2 = await geo(ref);
    if (g1.join() !== g2.join()) {
      check('B_first_last_match', null, `两个页面视野不一样（${g1.join(',')} vs ${g2.join(',')}），首末帧比对跳过`);
      return { ready, first, last };
    }
    await ref.clickId('btn-play');
    await ref.until(`window.__p6.player.state === 'playing' && (window.__p6.player.source.video?.currentTime ?? 0) > 0`, { timeout: 20000, interval: 10 });
    // 不再查状态（mock 按时间会把播放结算成结束、撤掉视频层），画面定格，之后靠 seek 取指定时刻的帧
    await ref.evaluate(`window.__p6.player.stopPolling(); window.__p6.player.source.video.pause()`);
    bg = await seekShot(0);
    end = await seekShot(9.9);
    const clip = (t) => +Math.min(9.9, Math.max(0, t)).toFixed(3);
    // w 和成片 t 时刻那一帧的均方根差；同一帧解码出来几乎一样（≈1），差一帧行人就挪几个像素（几十）
    const rmsAt = async (wEntry, t) => {
      const tt = clip(t);
      const s = await stats(wEntry, tt === 0 ? bg : tt === 9.9 ? end : await seekShot(tt));
      return { t: tt, rms: s.rmsWC, n: s.n, bbox: s.bbox };
    };
    const better = (a, b) => (b.rms < a.rms ? b : a);
    // 片头：WebRTC 首帧该和成片第 0 帧一模一样，越往后差得越多
    const head = [];
    for (const t of [0, 0.034, 0.067, 0.1, 0.2, 0.5, 1, 2, 5, 9.9]) head.push(await rmsAt(first, t));
    const bestHead = head.filter((h) => h.t !== 9.9).reduce(better);
    const headVsEnd = head.find((h) => h.t === 9.9).rms;
    // 片尾：WebRTC 末帧该和成片里服务端已播时间附近的某一帧一模一样。先每 0.2 s 粗搜，再逐帧细搜（一帧 1/29.97 s）
    const tail = [await rmsAt(last, 0)];
    let bestTail = tail[0];
    for (let t = Emid - 1.2; t <= Emid + 0.6 + 1e-9; t += 0.2) bestTail = better(bestTail, await rmsAt(last, t));
    tail.push(bestTail);
    for (const step of [0.067, 0.034]) {
      let improved = true;
      while (improved) {
        improved = false;
        for (const dt of [-2 * step, -step, step, 2 * step]) {
          const r = await rmsAt(last, bestTail.t + dt);
          if (r.rms < bestTail.rms) {
            bestTail = r;
            improved = true;
          }
        }
      }
    }
    const tailVsBg = tail[0].rms;
    tail.push(bestTail);
    const fmtList = (list) => list.map((h) => `${h.t}s:${h.rms}`).join(' ');
    check(
      'B_first_last_match',
      bestHead.rms <= 2.5 && bestHead.t <= 1 && headVsEnd >= 10 * bestHead.rms && bestTail.rms <= 3 && Math.abs(bestTail.t - Emid) <= 1.5 && tailVsBg >= 10 * Math.max(bestTail.rms, 0.3),
      `行人所在区域 ${bestTail.n} 像素上的均方根差（灰度级，同一帧 ≈1，行人挪几个像素就上几十）。WebRTC 首帧 vs 成片各时刻：${fmtList(head)} → 最像 t=${bestHead.t} s（差 ${bestHead.rms}），和成片结尾差 ${headVsEnd}。WebRTC 末帧（服务端报已播 ${Emid} s）vs 成片开头差 ${tailVsBg}；在 ${(Emid - 1.2).toFixed(2)}–${Math.min(9.9, Emid + 0.6).toFixed(2)} s 里每 0.2 s 粗搜再逐帧细搜，最像 t=${bestTail.t} s（差 ${bestTail.rms}）。`,
    );
    const fileFirst = { id: 'B7_file_first_frame', item: 'B', title: `对照：成片定格在 t=${bestHead.t} s（开发服务器文件源）`, file: `${DIR.B}/B7_file_first_frame.jpg`, t: bestHead.t, rms: bestHead.rms };
    fs.copyFileSync(path.join(CFG.out, `${rawB}/file_t${String(bestHead.t).replace('.', '_')}.jpg`), path.join(CFG.out, fileFirst.file));
    const fileLast = { id: 'B8_file_last_frame', item: 'B', title: `对照：成片定格在 t=${bestTail.t} s（开发服务器文件源）`, file: `${DIR.B}/B8_file_last_frame.jpg`, t: bestTail.t, rms: bestTail.rms };
    fs.copyFileSync(path.join(CFG.out, `${rawB}/file_t${String(bestTail.t).replace('.', '_')}.jpg`), path.join(CFG.out, fileLast.file));
    entries.push(fileFirst, fileLast);
    const [bx, by, bw, bh] = bestTail.bbox;
    const pad = 40;
    const crop = { x: bx - pad, y: by - pad, w: bw + 2 * pad, h: bh + 2 * pad, zoom: Math.min(3, Math.floor((360 / Math.max(bw, bh)) * 10) / 10) };
    await compose(comp, {
      id: 'B9', title: '首尾完整：WebRTC 收到的首帧、末帧和本地成片文件比对', sub: `四边形里有一名行人走过。上排把行人所在区域放大：WebRTC 片头里行人还没走进来，和成片 t=${bestHead.t} s 最像（均方根差 ${bestHead.rms}）；WebRTC 末帧里行人走到了画面里，和成片 t=${bestTail.t} s 最像（均方根差 ${bestTail.rms}；截图时服务端报已播 ${last.pre.elapsed}–${last.status.elapsed} s）。`,
      columns: 4, file: `${DIR.B}/B9_first_last_check.jpg`,
      panels: [
        { src: first.file, crop, caption: `<b>WebRTC 片头</b>（放大）　截图时已播 ${first.status.elapsed} s` },
        { src: fileFirst.file, crop, caption: `<b>成片 t=${bestHead.t} s</b>（放大）` },
        { src: last.file, crop, caption: `<b>WebRTC 片尾</b>（放大）　截图时已播 ${last.pre.elapsed}–${last.status.elapsed} s` },
        { src: fileLast.file, crop, caption: `<b>成片 t=${bestTail.t} s</b>（放大）` },
        { src: first.file, width: 400, caption: 'WebRTC 片头（整页）' },
        { src: fileFirst.file, width: 400, caption: `成片 t=${bestHead.t} s（整页）` },
        { src: last.file, width: 400, caption: 'WebRTC 片尾（整页）' },
        { src: fileLast.file, width: 400, caption: `成片 t=${bestTail.t} s（整页）` },
      ],
      note: `放大区域：整页坐标 (${crop.x}, ${crop.y}) 起 ${crop.w}×${crop.h} 像素，放大 ${crop.zoom} 倍。成片走的是开发服务器 mock 模式的文件源（本地文件定格到指定时刻），WebRTC 走真实 P5 服务。`,
    });
  } finally {
    c.logs.push(...ref.logs.splice(0).map((l) => `[成片文件对照页] ${l}`));
    ref.close();
    for (const f of fs.readdirSync(path.join(CFG.out, rawB))) if (/^file_t/.test(f)) fs.rmSync(path.join(CFG.out, rawB, f)); // 定格截图只留头尾各一张
  }
  return { ready, first, last };
}

// ---------- C 异常处理 ----------
const FAULTS = [
  { fault: 'version', port: 5181, id: 'C1_version_mismatch', title: '模拟底图版本错误：接口返回 409 map_version_mismatch', code: 'map_version_mismatch' },
  { fault: 'corners', port: 5182, id: 'C2_invalid_corners', title: '模拟错误四角（B、C 对调，四边形自交）', code: 'invalid_corners' },
  { fault: 'nocorners', port: 5183, id: 'C3_no_corners', title: '模拟定位无效（四角留空）', code: 'invalid_corners' },
];
async function withMock(fault, port, fn) {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'main.mjs'), '--mock', '--real', '--fault', fault, '--port', String(port), '--host', '127.0.0.1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/config.json`);
        if (r.ok) break;
      } catch {}
      await sleep(200);
    }
    return await fn(`http://127.0.0.1:${port}/`, log);
  } finally {
    srv.kill('SIGTERM');
  }
}
async function scenarioC(c, comp) {
  for (const f of FAULTS) {
    await withMock(f.fault, f.port, async (url) => {
      const st = await openPage(c, url);
      await sleep(300);
      const e = await shot(c, 'C', f.id, f.title);
      const dom = await c.evaluate(`({ retryVisible: !document.getElementById('btn-retry').hidden, notice: !document.getElementById('notice').hidden, noticeText: document.getElementById('notice').firstElementChild.textContent, faultShown: document.getElementById('fault').value, mapShown: !!window.__p6.pyramid, overlay: window.__p6.player.overlay })`);
      Object.assign(e, { errorCode: st.errorCode, dom });
      check(f.id, st.player === 'error' && st.errorCode === f.code && !st.visible && dom.overlay === null && dom.mapShown && dom.retryVisible && dom.notice, `状态 ${st.player}（${st.errorCode}），提示「${st.message}」，底图仍在=${dom.mapShown}，重试按钮=${dom.retryVisible}`);
    });
  }
  if (!CFG.p5ctl) {
    check('C4_stream_lost_reconnect', null, '没给 --p5ctl，跳过断流重连');
    return;
  }
  // 断流：真实 P5 播放中途把服务停掉，再启动，点「重试」
  await openPage(c, CFG.url);
  await c.clickId('btn-play');
  await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000 });
  await sleep(2500);
  execFileSync('bash', [CFG.p5ctl, 'stop'], { stdio: 'pipe' });
  const t0 = Date.now();
  await c.until(`window.__p6.player.state === 'error'`, { timeout: 30000, interval: 100 });
  const lostMs = Date.now() - t0;
  await sleep(400);
  const errText = await c.evaluate(`document.getElementById('message').textContent`);
  const lost = await shot(c, 'C', 'C4a_stream_lost', `播放中停掉 P5 服务（ffmpeg + MediaMTX）：${lostMs} ms 后网页报「${errText}」，视频层撤掉`);
  check('C4a_stream_lost', !lost.status.visible && !!lost.status.errorCode, `停服后 ${lostMs} ms 进入 ${lost.status.player}（${lost.status.errorCode}）：${lost.status.message}；视频层撤掉，底图完整`);
  execFileSync('bash', [CFG.p5ctl, 'start'], { stdio: 'pipe' });
  await c.until(`fetch('/p5/api/map').then((r) => r.ok, () => false)`, { timeout: 60000, interval: 500 });
  await sleep(1000);
  await c.clickId('btn-retry');
  await c.until(`['ready', 'playing'].includes(window.__p6.player.state)`, { timeout: 60000, interval: 100 });
  // 测试页关了自动播放（?autoplay=0），连上后手动点播放；正常打开的页面会自动播
  if ((await c.evaluate('window.__p6.player.state')) === 'ready') await c.clickId('btn-play');
  await c.until(`window.__p6.player.state === 'playing'`, { timeout: 60000, interval: 100 });
  await sleep(800);
  const back = await shot(c, 'C', 'C4b_reconnected', '重启 P5 服务后点「重试」：重新连接，再点「播放」（正常打开的页面会自动播）');
  check('C4b_reconnected', back.status.visible && back.status.player === 'playing', `状态 ${back.status.player}，visible=${back.status.visible}`);
}

// ---------- 主流程 ----------
async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, '_lib.html'), '<!doctype html><meta charset="utf-8"><title>拼图</title>');
  fs.mkdirSync(path.join(CFG.out, RAW), { recursive: true });
  console.log(`被测网页 ${CFG.url}，视口 ${CFG.width}×${CFG.height}，项目 ${CFG.only.join(' ')}`);
  const comp = await openComposer();
  const c = await launch({ width: CFG.width, height: CFG.height });
  let materials = null;
  try {
    for (const item of CFG.only) {
      console.log(`== ${item} ==`);
      try {
        if (item === 'A') materials = (await scenarioA(c, comp)).materials;
        else if (item === 'B') await scenarioB(c, comp);
        else if (item === 'C') await scenarioC(c, comp);
        else if (item === 'D' && CFG.only.includes('A')) continue; // D1 是在 A 里顺手截的，不用再开一次页面
        else if (item === 'D') {
          // 单跑 D：开页播放，放大角 A
          await openPage(c, CFG.url);
          const m = await c.evaluate(MATERIALS);
          await c.clickId('btn-play');
          await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000 });
          await lookAt(c, m.overlay.corners_px[0][0], m.overlay.corners_px[0][1], 2);
          await cropAt(c, path.join(CFG.out, `${DIR.D}/D1_gps_labels.jpg`), m.overlay.corners_px[0][0], m.overlay.corners_px[0][1], 900, 560, { jpeg: true });
          const labelTexts = await c.evaluate(`[...document.querySelectorAll('#overlay .corner')].map((g) => g.textContent)`);
          entries.push({ id: 'D1_gps_labels', item: 'D', title: '坐标标签：角 A 放大 2 倍', file: `${DIR.D}/D1_gps_labels.jpg`, labels: labelTexts });
        }
      } finally {
        consoleLogs[item] = c.logs.splice(0);
      }
    }
  } finally {
    c.close();
    comp.close();
  }
  // 写 manifest：同一项重跑就替换该项的旧记录
  const manifestPath = path.join(CFG.out, 'manifest.json');
  let manifest = { evidence: [], checks: {} };
  if (fs.existsSync(manifestPath)) manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest = {
    generated_at: new Date().toISOString(),
    page: { url: CFG.url, file_url: CFG.fileUrl || null, viewport: [CFG.width, CFG.height] },
    materials: materials || manifest.materials || null,
    evidence: [...manifest.evidence.filter((e) => !CFG.only.includes(e.item)), ...entries],
    checks: { ...manifest.checks, ...checks },
    console: { ...manifest.console, ...Object.fromEntries(Object.entries(consoleLogs).map(([k, v]) => [k, { count: v.length, entries: v }])) },
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
  // 人看的索引
  const itemNames = { A: '局部贴合', B: '播放与重播', C: '异常处理', D: '坐标标签' };
  const rows = manifest.evidence
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => `| ${e.id} | ${itemNames[e.item]} | ${e.title} | [${e.file}](${e.file}) |`);
  fs.writeFileSync(
    path.join(CFG.out, 'index.md'),
    `# 证据索引（由 tools/capture_evidence.mjs 生成）\n\n生成时间 ${manifest.generated_at}，网页 ${CFG.url}，视口 ${CFG.width}×${CFG.height}。\n\n` +
      `| 编号 | 验收项 | 内容 | 文件 |\n|---|---|---|---|\n${rows.join('\n')}\n\n` +
      `## 自动核对\n\n| 检查 | 结果 | 说明 |\n|---|---|---|\n${Object.entries(manifest.checks).map(([k, v]) => `| ${k} | ${v.pass === null ? '跳过' : v.pass ? '通过' : '**未通过**'} | ${String(v.detail).replace(/\|/g, '\\|')} |`).join('\n')}\n\n` +
      `页面控制台报错/警告：${Object.entries(manifest.console).map(([k, v]) => `${itemNames[k]} ${v.count} 条`).join('，')}。\n`,
  );
  if (process.env.KEEP_TMP) console.log(`中间文件保留在 ${TMP}`); else fs.rmSync(TMP, { recursive: true, force: true });
  const failed = Object.entries(manifest.checks).filter(([, v]) => v.pass === false);
  console.log(`\n完成：${manifest.evidence.length} 条证据，${Object.keys(manifest.checks).length} 项核对，${failed.length ? `未通过 ${failed.map(([k]) => k).join('、')}` : '全部通过'} → ${CFG.out}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
