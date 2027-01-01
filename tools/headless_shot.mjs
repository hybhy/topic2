#!/usr/bin/env node
// 用 headless Chrome 对页面做一次冒烟测试：打开页面、等一会儿、收集控制台报错、执行脚本或模拟鼠标，然后截图。
// 用法：CHROME_BIN=/path/to/chrome node tools/headless_shot.mjs --url URL --out a.png
//       [--wait 5000] [--eval "js"] [--wheel x,y,dy[,次数]] [--drag x1,y1,x2,y2] [--click x,y]
//       [--eval2 "js"]（动作之后再执行） [--after 1500]（动作之后再等多久截图） [--width 1600 --height 1000]
// 连接、截图、模拟输入都在 tools/cdp.mjs 里。页面暴露了 window.__p6（view / player / renderer / pyramid），方便在 --eval 里读状态。
import { launch, sleep, STATUS_EXPR } from './cdp.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);
const url = opt('url');
const out = opt('out');
if (!url || !out) {
  console.error('用法：CHROME_BIN=/path/to/chrome node tools/headless_shot.mjs --url URL --out a.png [--wait 5000] …');
  process.exit(2);
}
const wait = Number(opt('wait', 4000));
const after = Number(opt('after', 1500));
const width = Number(opt('width', 1600));
const height = Number(opt('height', 1000));

const c = await launch({ width, height });
try {
  await c.navigate(url);
  await sleep(wait);
  if (has('eval')) console.log('eval 结果：', JSON.stringify(await c.evaluate(opt('eval'))));
  if (has('wheel')) {
    const [x, y, dy, times = 1] = opt('wheel').split(',').map(Number);
    // CDP 的 wheel 事件在这里只生效一次，所以直接在页面上派发合成 WheelEvent（和真实滚轮走同一个处理函数）
    await c.evaluate(`(() => { const el = document.elementFromPoint(${x}, ${y}) || document; for (let i = 0; i < ${times}; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: ${dy}, clientX: ${x}, clientY: ${y}, bubbles: true, cancelable: true })); return window.__p6?.view.scale; })()`);
  }
  if (has('drag')) {
    const [x1, y1, x2, y2] = opt('drag').split(',').map(Number);
    await c.drag(x1, y1, x2, y2);
  }
  if (has('click')) {
    const [x, y] = opt('click').split(',').map(Number);
    await c.click(x, y);
  }
  if (has('eval') || has('wheel') || has('drag') || has('click')) await sleep(after);
  if (has('eval2')) console.log('eval2 结果：', JSON.stringify(await c.evaluate(opt('eval2'))));
  await c.screenshot(out);
  console.log(`状态：${JSON.stringify(await c.evaluate(STATUS_EXPR))}`);
  console.log(`截图：${out}；控制台报错/警告 ${c.logs.length} 条`);
  for (const l of c.logs) console.log('  ' + String(l).slice(0, 300));
} finally {
  c.close();
}
