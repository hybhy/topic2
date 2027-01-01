// 拼图页面里注入的函数库（在 headless Chrome 的一个 file:// 页面里跑）：加载图片、归一化互相关、整幅像素比对、覆盖区域几何。
// 由 tools/capture_evidence.mjs 用 Runtime.evaluate 注入；单独成文件方便别的脚本复用。
// 浏览器要以 --allow-file-access-from-files 启动，否则 canvas 读不了 file:// 图片的像素。
export const LIB = `
window.__lib = {
  load(url) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('图片打不开：' + url)); i.src = url; }); },
  gray(img, x, y, w, h) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, x, y, w, h, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data; const out = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
    return out;
  },
  // 归一化互相关：在 b 里以 rect 为中心 ±search 像素范围内找和 a 的 rect 最像的位置。返回最佳位移和相关系数，以及零位移处的相关系数
  async nccShift(aUrl, bUrl, rect, search) {
    const [ia, ib] = await Promise.all([this.load(aUrl), this.load(bUrl)]);
    const { x, y, w, h } = rect;
    const A = this.gray(ia, x, y, w, h);
    let ma = 0; for (let i = 0; i < A.length; i++) ma += A[i]; ma /= A.length;
    let sa = 0; for (let i = 0; i < A.length; i++) { A[i] -= ma; sa += A[i] * A[i]; } sa = Math.sqrt(sa) || 1;
    const W = w + 2 * search, H = h + 2 * search;
    const B = this.gray(ib, x - search, y - search, W, H);
    const n = w * h; let best = { dx: 0, dy: 0, r: -2 }, r0 = null;
    for (let dy = -search; dy <= search; dy++) for (let dx = -search; dx <= search; dx++) {
      let sb = 0, sbb = 0, sab = 0;
      for (let j = 0; j < h; j++) { const rb = (j + dy + search) * W + dx + search, ra = j * w; for (let i = 0; i < w; i++) { const b = B[rb + i]; sb += b; sbb += b * b; sab += A[ra + i] * b; } }
      const r = sab / (sa * Math.sqrt(sbb - (sb * sb) / n) || 1);
      if (r > best.r) best = { dx, dy, r: +r.toFixed(4) };
      if (dx === 0 && dy === 0) r0 = +r.toFixed(4);
    }
    return { ...best, r0 };
  },
  // 两幅同尺寸图逐像素比。poly（像素坐标）给了就分成四边形内外两组统计；边线两侧 dilate 像素内算作“边上”（抗锯齿），两组都不计
  async compare(aUrl, bUrl, poly, dilate = 6) {
    const [ia, ib] = await Promise.all([this.load(aUrl), this.load(bUrl)]);
    const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
    const px = (img) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data; };
    const A = px(ia), B = px(ib);
    const mask = new Uint8Array(w * h); // 1 四边形内，其余 0
    let pip = null, nearEdge = null;
    if (poly) {
      pip = (px, py) => { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside; } return inside; };
      const distSeg = (px, py, ax, ay, bx, by) => { const vx = bx - ax, vy = by - ay; const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy || 1))); return Math.hypot(px - ax - t * vx, py - ay - t * vy); };
      nearEdge = (x, y) => { for (let i = 0; i < poly.length; i++) { const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length]; if (distSeg(x, y, ax, ay, bx, by) <= dilate) return true; } return false; };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (pip(x + 0.5, y + 0.5)) mask[y * w + x] = 1;
    }
    const stat = () => ({ count: 0, changed: 0, max: 0, sum: 0 });
    const out = { outside: stat(), inside: stat(), edge: 0 };
    const dc = document.createElement('canvas'); dc.width = w; dc.height = h;
    const g = dc.getContext('2d'); const img = g.createImageData(w, h); const D = img.data;
    const unc = new Uint8Array(w * h); // 四边形内部（不含边上）两幅图完全相同的像素
    for (let i = 0; i < w * h; i++) {
      let d = 0;
      for (let ch = 0; ch < 3; ch++) d = Math.max(d, Math.abs(A[4 * i + ch] - B[4 * i + ch]));
      const pxl = (i % w) + 0.5, pyl = Math.floor(i / w) + 0.5;
      if (mask[i] && !nearEdge(pxl, pyl)) { const s = out.inside; s.count++; s.sum += d; if (d) s.changed++; else unc[i] = 1; if (d > s.max) s.max = d; }
      else if (mask[i] || (nearEdge && nearEdge(pxl, pyl))) out.edge++;
      else { const s = out.outside; s.count++; s.sum += d; if (d) s.changed++; if (d > s.max) s.max = d; }
      const v = Math.min(255, d * 8); D[4 * i] = v; D[4 * i + 1] = v; D[4 * i + 2] = v; D[4 * i + 3] = 255;
    }
    // 没盖到的像素：零星单个像素相等只是巧合（平坦地面两幅图恰好同值），上下左右四个邻点也都相等的才算真没盖到
    out.inside.uncovered = unc.reduce((a, b) => a + b, 0);
    out.inside.uncoveredCore = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; if (unc[i] && unc[i - 1] && unc[i + 1] && unc[i - w] && unc[i + w]) out.inside.uncoveredCore++; }
    g.putImageData(img, 0, 0);
    if (poly) { g.strokeStyle = '#00e5ff'; g.lineWidth = 1; g.beginPath(); poly.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.stroke(); }
    for (const k of ['outside', 'inside']) { const s = out[k]; s.mean = s.count ? +(s.sum / s.count).toFixed(4) : 0; delete s.sum; }
    return { ...out, width: w, height: h, diffUrl: dc.toDataURL('image/jpeg', 0.88) };
  },
  // b 相对 a 变化区域的凸包，取每个 polygon 角所在方向上的凸包顶点，返回它和该角的偏差。用来核对视频层实际覆盖的四边形
  async quadOffsets(aUrl, bUrl, poly) {
    const [ia, ib] = await Promise.all([this.load(aUrl), this.load(bUrl)]);
    const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
    const px = (img) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data; };
    const A = px(ia), B = px(ib);
    const pts = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; if (A[i] !== B[i] || A[i + 1] !== B[i + 1] || A[i + 2] !== B[i + 2]) pts.push([x + 0.5, y + 0.5]); }
    pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
    const lower = []; for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
    const upper = []; for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
    const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
    const cx = poly.reduce((s, p) => s + p[0], 0) / poly.length, cy = poly.reduce((s, p) => s + p[1], 0) / poly.length;
    return poly.map(([px, py]) => {
      const dx = px - cx, dy = py - cy, L = Math.hypot(dx, dy) || 1;
      let best = hull[0], bestDot = -Infinity;
      for (const p of hull) { const dot = ((p[0] - cx) * dx + (p[1] - cy) * dy) / L; if (dot > bestDot) { bestDot = dot; best = p; } }
      return { hull: [Math.round(best[0] * 10) / 10, Math.round(best[1] * 10) / 10], offset: [+(best[0] - px).toFixed(1), +(best[1] - py).toFixed(1)] };
    });
  },
  // 画面里会动的东西（行人等）在哪：maskA、maskB 两帧差得多的地方（只在 poly 四边形里找），向外扩 r 像素。
  // 然后只在这些像素上算 w 和 cand、w 和 maskA、maskB 的均方根差（静止的地面两帧相减就是 0，不参与）：
  // w 更像哪一帧，数字一眼就能分出来。
  async motionStats(wUrl, candUrl, maskAUrl, maskBUrl, poly, thr = 24, r = 6) {
    const [iw, ic, ia, ib] = await Promise.all([this.load(wUrl), this.load(candUrl), this.load(maskAUrl), this.load(maskBUrl)]);
    const w = Math.min(iw.width, ic.width, ia.width, ib.width), h = Math.min(iw.height, ic.height, ia.height, ib.height);
    const px = (img) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data; };
    const W = px(iw), C = px(ic), A = px(ia), B = px(ib);
    const gray = (D, i) => 0.299 * D[4 * i] + 0.587 * D[4 * i + 1] + 0.114 * D[4 * i + 2];
    const pip = (px, py) => { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside; } return inside; };
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
    const x0 = Math.max(r, Math.floor(Math.min(...xs))), x1 = Math.min(w - r - 1, Math.ceil(Math.max(...xs)));
    const y0 = Math.max(r, Math.floor(Math.min(...ys))), y1 = Math.min(h - r - 1, Math.ceil(Math.max(...ys)));
    const raw = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (pip(x + 0.5, y + 0.5) && Math.abs(gray(A, y * w + x) - gray(B, y * w + x)) > thr) raw.push([x, y]);
    const mask = new Uint8Array(w * h);
    let bx0 = w, bx1 = 0, by0 = h, by1 = 0;
    for (const [x, y] of raw) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) mask[(y + dy) * w + x + dx] = 1;
    const idx = [];
    for (let y = y0 - r; y <= y1 + r; y++) for (let x = x0 - r; x <= x1 + r; x++) if (mask[y * w + x]) { idx.push(y * w + x); if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
    const n = idx.length;
    const bbox = [bx0, by0, bx1 - bx0 + 1, by1 - by0 + 1];
    if (n < 50) return { n, bbox, note: '四边形里没找到会动的区域，首尾帧没法区分' };
    const rms = (P, Q) => { let s = 0; for (const i of idx) { const d = gray(P, i) - gray(Q, i); s += d * d; } return +Math.sqrt(s / n).toFixed(2); };
    return { n, raw: raw.length, bbox, rmsWC: rms(W, C), rmsWA: rms(W, A), rmsWB: rms(W, B), rmsAB: rms(A, B) };
  },
};

`;
