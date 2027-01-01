// 四角边框和坐标标签。用 SVG 画在 WebGL 画布上面，和画布共用同一个视图变换（View），
// 所以缩放、拖动、改窗口大小的时候始终和视频层对齐。
// 坐标只在显示时取舍小数位，内部传递的一直是接口给的浮点原值。

const NAMES = ['A', 'B', 'C', 'D']; // 左上、右上、右下、左下

export function formatCoord(v) {
  const r = Math.round(v * 100) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

/** 经纬度显示到小数点后 6 位（约 0.1 m），带半球字母。 */
export function formatGps([lat, lon]) {
  const one = (v, pos, neg) => `${Math.abs(v).toFixed(6)}°${v >= 0 ? pos : neg}`;
  return `${one(lat, 'N', 'S')}, ${one(lon, 'E', 'W')}`;
}

function el(ns, tag, attrs = {}) {
  const node = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

export class CornerOverlay {
  constructor(svg) {
    this.ns = 'http://www.w3.org/2000/svg';
    this.svg = svg;
    this.polygon = el(this.ns, 'polygon', { class: 'quad' });
    this.tag = el(this.ns, 'text', { class: 'tag' });
    this.tag.textContent = '录像回放';
    this.corners = NAMES.map((name) => {
      const g = el(this.ns, 'g', { class: 'corner' });
      const dot = el(this.ns, 'circle', { r: 5 });
      const label = el(this.ns, 'text', { class: 'corner-label' });
      const px = el(this.ns, 'tspan'); // 第一行：编号 + 底图像素
      const gps = el(this.ns, 'tspan', { class: 'corner-gps' }); // 第二行：经纬度，接口给了才显示
      label.append(px, gps);
      g.append(dot, label);
      return { g, dot, label, px, gps, name };
    });
    svg.append(this.polygon, ...this.corners.map((c) => c.g), this.tag);
    this.last = null;
  }

  /**
   * @param {View} view
   * @param {Array<[number, number]>|null} corners 底图像素坐标，A、B、C、D
   * @param {{ border: boolean, labels: boolean, videoVisible: boolean, gps?: Array<[number, number]>|null }} opts
   *   gps 是四角的 [纬度, 经度]（可选），有就在每个角的标签下多显示一行
   */
  update(view, corners, { border, labels, videoVisible, gps = null }) {
    const { svg } = this;
    if (!corners) {
      svg.style.display = 'none';
      return;
    }
    svg.style.display = '';
    const pts = corners.map(([x, y]) => view.toScreen(x, y));

    this.polygon.setAttribute('points', pts.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' '));
    this.polygon.style.display = border ? '' : 'none';
    this.polygon.classList.toggle('live', videoVisible);

    // 标签往四边形外侧挪，免得压住视频画面
    const cx = pts.reduce((a, p) => a + p[0], 0) / 4;
    const cy = pts.reduce((a, p) => a + p[1], 0) / 4;
    this.corners.forEach((c, i) => {
      const [sx, sy] = pts[i];
      c.g.style.display = labels ? '' : 'none';
      c.dot.setAttribute('cx', sx.toFixed(1));
      c.dot.setAttribute('cy', sy.toFixed(1));
      const dx = sx - cx;
      const dy = sy - cy;
      const len = Math.hypot(dx, dy) || 1;
      const lx = sx + (dx / len) * 14;
      const ly = sy + (dy / len) * 14;
      c.label.setAttribute('x', lx.toFixed(1));
      c.label.setAttribute('y', ly.toFixed(1));
      c.label.setAttribute('text-anchor', dx >= 0 ? 'start' : 'end');
      c.label.setAttribute('dominant-baseline', dy >= 0 ? 'hanging' : 'auto');
      c.px.setAttribute('x', lx.toFixed(1));
      c.px.textContent = `${c.name} (${formatCoord(corners[i][0])}, ${formatCoord(corners[i][1])})`;
      const g = gps?.[i];
      c.gps.textContent = g ? formatGps(g) : '';
      // 经纬度那行：标签在角点下方就往下排，在上方就往上排，始终离视频远一点
      c.gps.setAttribute('x', lx.toFixed(1));
      c.gps.setAttribute('dy', g ? (dy >= 0 ? '1.3em' : '-1.3em') : '0');
    });

    // 「录像回放」居中放在四边形上边缘外侧。不能跟着 A 角走：视频转了 94°，A 在右上，会压住 A 的标签
    this.tag.style.display = videoVisible ? '' : 'none';
    const minX = Math.min(...pts.map((p) => p[0]));
    const maxX = Math.max(...pts.map((p) => p[0]));
    const minY = Math.min(...pts.map((p) => p[1]));
    this.tag.setAttribute('x', ((minX + maxX) / 2).toFixed(1));
    this.tag.setAttribute('y', (minY - 10).toFixed(1));
    this.tag.setAttribute('text-anchor', 'middle');
  }
}
