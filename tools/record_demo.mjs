#!/usr/bin/env node
// 录制演示：用 headless Chrome 的 screencast 把网页操作过程录成 mp4（H.264），给验收看「可缩放、可重播」。
// 脚本按顺序操作页面：加载 → 播放 → 滚轮放大 → 拖动 → 整图 → 播放结束自动恢复底图 → 重播 → 关/开标签 → 停止，
// 每一步在画面底部加一行说明文字（录屏专用，不是网页本身的界面）。
// 用法：
//   CHROME_BIN=/path/to/chrome FFMPEG=/path/to/ffmpeg node tools/record_demo.mjs [--url http://127.0.0.1:5175/]
//       [--out P6_delivery/P6_演示录屏.mp4] [--width 1440 --height 900] [--frames recordings/demo_frames]
// 需要真实 P5 服务在跑（网页走 --api 模式）；ffmpeg 用 `shutil.which('ffmpeg')` 找不到就用 FFMPEG 指定。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch, sleep, STATUS_EXPR } from './cdp.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const opt = (name, def) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : def);
const CFG = {
  url: opt('url', 'http://127.0.0.1:5175/'),
  out: path.resolve(ROOT, opt('out', 'P6_delivery/P6_演示录屏.mp4')),
  width: Number(opt('width', 1440)),
  height: Number(opt('height', 900)),
  frames: path.resolve(ROOT, opt('frames', 'recordings/demo_frames')),
};
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const CAPTION_CSS = `
#demo-caption { position: fixed; left: 50%; bottom: 52px; transform: translateX(-50%); z-index: 9999; pointer-events: none;
  background: rgba(20, 22, 28, 0.82); color: #ffd166; font: 600 15px/1.4 'WenQuanYi Micro Hei', 'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  padding: 7px 16px; border-radius: 6px; border: 1px solid rgba(255, 209, 102, 0.35); white-space: nowrap; }
#demo-cursor { position: fixed; z-index: 9998; pointer-events: none; width: 18px; height: 18px; margin: -9px 0 0 -9px; border: 2px solid #ffd166; border-radius: 50%; box-shadow: 0 0 0 2px rgba(0,0,0,0.5); transition: transform 0.25s; }
`;

async function main() {
  fs.rmSync(CFG.frames, { recursive: true, force: true });
  fs.mkdirSync(CFG.frames, { recursive: true });
  const c = await launch({ width: CFG.width, height: CFG.height });
  const frames = []; // { data: Buffer, t: 秒 }
  const unsub = c.on((msg) => {
    if (msg.method !== 'Page.screencastFrame') return;
    frames.push({ data: Buffer.from(msg.params.data, 'base64'), t: msg.params.metadata.timestamp });
    c.send('Page.screencastFrameAck', { sessionId: msg.params.sessionId }).catch(() => {});
  });
  const t0 = Date.now();
  let errors = [];
  const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s  ${a.join(' ')}`);
  const caption = (text) => c.evaluate(`(() => { const el = document.getElementById('demo-caption'); if (el) el.textContent = ${JSON.stringify(text)}; })()`);
  const cursorAt = async (x, y) => c.evaluate(`(() => { const el = document.getElementById('demo-cursor'); if (el) el.style.transform = 'translate(${x}px, ${y}px)'; })()`);
  const buttonPos = (id) => c.evaluate(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const clickButton = async (id, label) => {
    const [x, y] = await buttonPos(id);
    await cursorAt(x, y);
    await sleep(400);
    await c.click(x, y);
    log(`点「${label}」`);
  };
  const pagePoint = (x, y) => c.evaluate(`(() => { const [sx, sy] = window.__p6.view.toScreen(${x}, ${y}); const r = document.getElementById('stage').getBoundingClientRect(); return [sx + r.left, sy + r.top]; })()`);

  try {
    await c.navigate(CFG.url + (CFG.url.includes('?') ? '&' : '?') + 'autoplay=0');
    await c.until(`window.__p6 && window.__p6.player.state === 'ready'`, { timeout: 60000 });
    await c.until(`(() => { const p = window.__p6.pyramid; return !!p && !p.pumpScheduled && p.queue.length === 0; })()`, { timeout: 60000 });
    // 录屏专用的说明文字和光标标记；拖动用页面事件模拟，setPointerCapture 对合成事件会抛错，先换成空函数
    await c.evaluate(`(() => {
      const style = document.createElement('style'); style.textContent = ${JSON.stringify(CAPTION_CSS)}; document.head.append(style);
      const cap = document.createElement('div'); cap.id = 'demo-caption'; document.body.append(cap);
      const cur = document.createElement('div'); cur.id = 'demo-cursor'; cur.style.transform = 'translate(-100px,-100px)'; document.body.append(cur);
      document.getElementById('stage').setPointerCapture = () => {};
    })()`);
    const ov = await c.evaluate(`({ corners: window.__p6.player.corners, map: window.__p6.player.map, overlay: window.__p6.player.overlay })`);
    log(`就绪：底图 ${ov.map.map_id} ${ov.map.width}×${ov.map.height}，片段 ${ov.overlay.clip_id}`);

    await c.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: CFG.width, maxHeight: CFG.height, everyNthFrame: 1 });
    await sleep(600);

    await caption(`① 打开页面：加载底图 ${ov.map.map_id}（${ov.map.width}×${ov.map.height}），读取片段 ${ov.overlay.clip_id} 的四角坐标，连上 P5 播放器`);
    await sleep(3500);

    await clickButton('btn-play', '播放');
    await caption('② 点「播放」：WebRTC 视频按 A/B/C/D 四角透视贴到底图上，标题栏出现「录像回放」');
    await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000, interval: 50 });
    await sleep(4000);

    // 滚轮放大到角 B：页面事件和真实滚轮走同一个处理函数
    const [bx, by] = await pagePoint(ov.corners[1][0], ov.corners[1][1]);
    await cursorAt(bx, by);
    await caption('③ 鼠标滚轮放大到角 B：光标处的角点不动，边框、标签、视频层一起放大');
    for (let i = 0; i < 5; i++) {
      await c.evaluate(`document.getElementById('stage').dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: -300, clientX: ${bx}, clientY: ${by}, bubbles: true, cancelable: true }))`);
      await sleep(160);
    }
    await sleep(1500);
    log(`放大到 ${Math.round((await c.evaluate('window.__p6.view.scale')) * 100)}%`);

    // 拖动
    await caption('④ 按住拖动：视频层和底图共用同一套缩放/平移参数，始终对齐');
    await c.evaluate(`(() => {
      const stage = document.getElementById('stage');
      const ev = (type, x, y, extra = {}) => stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, bubbles: true, cancelable: true, isPrimary: true, ...extra }));
      ev('pointerdown', ${bx}, ${by});
      let i = 0;
      window.__demoDrag = setInterval(() => { i++; const x = ${bx} - 240 * i / 16, y = ${by} - 150 * i / 16; ev('pointermove', x, y); document.getElementById('demo-cursor').style.transform = 'translate(' + x + 'px,' + y + 'px)'; if (i >= 16) { clearInterval(window.__demoDrag); ev('pointerup', x, y); } }, 90);
    })()`);
    await sleep(1800 + 800);
    log('拖动完成');

    await clickButton('btn-fit', '整图');
    await caption('⑤ 点「整图」回到全局视图');
    await sleep(2500);

    await caption('⑥ 10 秒录像播完：视频层自动撤掉，恢复完整底图');
    await c.until(`window.__p6.player.state === 'ended'`, { timeout: 20000, interval: 100 });
    log('播放结束，恢复底图');
    await sleep(2500);

    await clickButton('btn-replay', '重播');
    await caption('⑦ 点「重播」：P5 从片头重新发送，网页连接不断开');
    await c.until(`window.__p6.player.state === 'playing'`, { timeout: 20000, interval: 50 });
    await sleep(1500);

    await clickButton('chk-labels', '坐标标签');
    await clickButton('chk-border', '边框');
    await caption('⑧ 关掉「边框」和「坐标标签」：只剩视频贴在底图上');
    await sleep(2000);
    await clickButton('chk-labels', '坐标标签');
    await clickButton('chk-border', '边框');
    await caption('⑨ 再打开：标签第一行是底图像素坐标，第二行是经纬度');
    await sleep(1500);

    if ((await c.evaluate('window.__p6.player.state')) === 'playing') {
      await clickButton('btn-stop', '停止');
      await caption('⑩ 点「停止」：撤掉视频层，恢复完整底图');
    } else {
      await caption('⑩ 录像播完：视频层自动撤掉，恢复完整底图');
    }
    await c.until(`['stopped', 'ended'].includes(window.__p6.player.state)`, { timeout: 8000, interval: 100 });
    await sleep(2500);
    await caption('');
    await sleep(800);

    await c.send('Page.stopScreencast');
    await sleep(300);
    errors = c.logs.slice();
  } finally {
    unsub();
    c.close();
  }

  // 写帧文件和 concat 列表（按真实时间间隔），交给 ffmpeg 编成恒定 30 fps 的 H.264
  if (frames.length < 10) throw new Error(`只收到 ${frames.length} 帧，screencast 没工作`);
  const list = [];
  for (let i = 0; i < frames.length; i++) {
    const name = `f${String(i).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(CFG.frames, name), frames[i].data);
    const dur = i + 1 < frames.length ? Math.max(0.001, frames[i + 1].t - frames[i].t) : 1 / 30;
    list.push(`file '${name}'`, `duration ${dur.toFixed(5)}`);
  }
  list.push(`file 'f${String(frames.length - 1).padStart(5, '0')}.jpg'`);
  fs.writeFileSync(path.join(CFG.frames, 'list.txt'), `ffconcat version 1.0\n${list.join('\n')}\n`);
  const seconds = frames[frames.length - 1].t - frames[0].t;
  log(`收到 ${frames.length} 帧，时长 ${seconds.toFixed(1)} s，平均 ${(frames.length / seconds).toFixed(1)} 帧/秒`);
  fs.mkdirSync(path.dirname(CFG.out), { recursive: true });
  execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(CFG.frames, 'list.txt'), '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-movflags', '+faststart', CFG.out], { stdio: 'inherit' });
  const size = fs.statSync(CFG.out).size;
  log(`完成：${path.relative(ROOT, CFG.out)}  ${(size / 1e6).toFixed(1)} MB  ${CFG.width}×${CFG.height} 30 fps`);
  const info = { out: path.relative(ROOT, CFG.out), bytes: size, frames: frames.length, seconds: +seconds.toFixed(2), viewport: [CFG.width, CFG.height], console: errors };
  fs.writeFileSync(path.join(CFG.frames, '..', 'demo_record.json'), JSON.stringify(info, null, 1));
  if (errors.length) console.log(`页面控制台报错/警告 ${errors.length} 条：`, errors.slice(0, 5));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
