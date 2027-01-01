// 用 Chrome DevTools 协议驱动一个 headless Chrome：打开页面、执行脚本、模拟鼠标键盘、截图、录屏。
// 只用 Node 标准库。tools/headless_shot.mjs（冒烟截图）、tools/capture_evidence.mjs（验收证据）、
// tools/record_demo.mjs（录屏）都建立在它上面。
//
// 需要：环境变量 CHROME_BIN 指向 Chrome 可执行文件。服务器上没有图形界面，用 SwiftShader 软件渲染 WebGL，
// 慢一些但能跑；Chrome 依赖的库目录用 LD_LIBRARY_PATH 带上；截图里想让中文正常显示，用 FONTCONFIG_FILE
// 指向一份带中文字体的 fontconfig 配置（服务器上没装中文字体，否则界面文字是方块）。
// 页面暴露了 window.__p6（config / view / player / renderer / api），方便在脚本里读状态、精确控制视图。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 启动 Chrome 并连上调试端口。args 是要额外加的命令行开关。返回一个会话对象，用完 close()。 */
export async function launch({ width = 1600, height = 1000, args = [] } = {}) {
  const BIN = process.env.CHROME_BIN;
  if (!BIN) throw new Error('请用环境变量 CHROME_BIN 指定 Chrome 可执行文件');
  const port = 9300 + Math.floor(Math.random() * 600);
  const chrome = spawn(
    BIN,
    [
      '--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars', '--mute-audio',
      '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
      `--window-size=${width},${height}`, `--remote-debugging-port=${port}`, ...args, 'about:blank',
    ],
    { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  chrome.stderr.on('data', (d) => (stderr += d));

  let wsUrl = null;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      wsUrl = tabs.find((t) => t.type === 'page')?.webSocketDebuggerUrl || null;
    } catch {}
    if (!wsUrl) await sleep(200);
  }
  if (!wsUrl) {
    chrome.kill('SIGKILL');
    throw new Error('Chrome 没起来：' + stderr.slice(-500));
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = (e) => rej(new Error('调试端口连不上：' + (e.message || e)));
  });
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  const logs = []; // 页面抛出的异常、console.error/warning、浏览器日志里的 error
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push(`[异常] ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    } else if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
      logs.push(`[${msg.params.entry.level}] ${msg.params.entry.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(msg.params.type)) {
      logs.push(`[console.${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
    for (const fn of listeners) fn(msg);
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  for (const d of ['Runtime.enable', 'Page.enable', 'Log.enable']) await send(d);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

  const session = {
    send,
    logs,
    /** 订阅所有 CDP 事件（录屏用）。返回取消函数。 */
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** 在页面里执行一段 JS，返回它的值（Promise 会被等待）。出异常就抛。 */
    async evaluate(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      return r.result?.value;
    },
    async navigate(url) {
      await send('Page.navigate', { url });
    },
    async viewport(w, h) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    },
    /** 整页截图到文件。format 默认 png（无损，用于像素级比对），要小文件用 jpeg。
     *  clip { x, y, width, height }（CSS 像素）只截一块。 */
    async screenshot(file, { format = 'png', quality, clip } = {}) {
      const shot = await send('Page.captureScreenshot', {
        format,
        ...(quality ? { quality } : {}),
        ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
      });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return file;
    },
    /** 在 (x, y) 按一下左键（走真实的 pointer 事件，页面的按钮、拖动都认）。 */
    async click(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    async drag(x1, y1, x2, y2, steps = 12) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
      for (let i = 1; i <= steps; i++) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps, button: 'left',
        });
        await sleep(16);
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
    },
    /** 按一个键，比如 key(' ', 'Space', 32)。 */
    async key(key, code, keyCode) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, text: key.length === 1 ? key : undefined });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
    },
    /** 在 (x, y) 滚动鼠标滚轮：deltaY 负数放大、正数缩小，times 是滚几格（每格间隔一小会儿，像真人操作）。 */
    async wheel(x, y, deltaY, times = 1, gapMs = 60) {
      for (let i = 0; i < times; i++) {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
        if (i < times - 1) await sleep(gapMs);
      }
    },
    /** 轮询页面里的表达式，直到它返回真值或超时。返回最后一次的值。 */
    async until(expr, { timeout = 15000, interval = 100 } = {}) {
      const t0 = Date.now();
      let v;
      while (Date.now() - t0 < timeout) {
        v = await session.evaluate(expr);
        if (v) return v;
        await sleep(interval);
      }
      throw new Error(`等了 ${timeout} ms 还没等到：${expr}（最后一次是 ${JSON.stringify(v)}）`);
    },
    /** 点击 id 对应按钮的中心。 */
    async clickId(id) {
      const r = await session.evaluate(`(() => { const b = document.getElementById(${JSON.stringify(id)}); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
      if (!r) throw new Error(`页面上没有 #${id}`);
      await session.click(r[0], r[1]);
    },
    /** 把底图上的点 (x, y) 放到屏幕中心，缩放到 scale（1 就是 1 个底图像素 1 个屏幕像素）。 */
    async lookAt(x, y, scale) {
      await session.evaluate(`(() => {
        const v = window.__p6.view;
        const cx = v.viewWidth / 2, cy = v.viewHeight / 2;
        let [sx, sy] = v.toScreen(${x}, ${y});
        v.zoomAt(sx, sy, ${scale} / v.scale);
        [sx, sy] = v.toScreen(${x}, ${y});
        v.panBy(cx - sx, cy - sy);
        document.getElementById('stage').dispatchEvent(new WheelEvent('wheel', { deltaY: 0, bubbles: true, cancelable: true }));
      })()`);
      await sleep(400);
    },
    close() {
      try {
        ws.close();
      } catch {}
      chrome.kill('SIGKILL');
    },
  };
  return session;
}

/** 页面状态栏的文字（状态、提示、元信息）和播放进度，写证据说明时引用。 */
export const STATUS_EXPR = `(() => { const g = (id) => document.getElementById(id)?.textContent ?? ''; const p = window.__p6.player; const v = p.source?.video; return { state: g('state'), message: g('message'), meta: g('meta'), player: p.state, errorCode: p.errorCode, visible: p.visible, elapsed: p.status?.elapsed ?? null, duration: p.status?.duration ?? null, videoTime: v ? +v.currentTime.toFixed(2) : null, scale: +window.__p6.view.scale.toFixed(4) }; })()`;
