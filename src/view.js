// 视图变换：底图像素 → 屏幕 CSS 像素，只有缩放和平移，底图和视频层共用这一套参数。
// 不碰 DOM，可以在 Node 里测。

const FIT_PADDING = 24; // 刚好装进窗口时四周留白
const EDGE_MARGIN = 120; // 平移时至少留多少像素的底图在窗口里

export class View {
  constructor() {
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.mapWidth = 0;
    this.mapHeight = 0;
    this.viewWidth = 0;
    this.viewHeight = 0;
    this.maxScale = 8;
  }

  setMap(width, height) {
    this.mapWidth = width;
    this.mapHeight = height;
  }

  setViewport(width, height) {
    const cx = this.toMap(this.viewWidth / 2, this.viewHeight / 2);
    this.viewWidth = width;
    this.viewHeight = height;
    this.clamp();
    if (cx) {
      // 窗口大小变了，保持原来的中心点
      const [sx, sy] = this.toScreen(cx[0], cx[1]);
      this.panBy(width / 2 - sx, height / 2 - sy);
    }
  }

  get minScale() {
    if (!this.mapWidth || !this.viewWidth) return 0.01;
    return Math.min((this.viewWidth - 2 * FIT_PADDING) / this.mapWidth, (this.viewHeight - 2 * FIT_PADDING) / this.mapHeight);
  }

  /** 整张底图装进窗口。 */
  fit() {
    if (!this.mapWidth) return;
    const s = this.minScale;
    this.scale = s;
    this.tx = (this.viewWidth - this.mapWidth * s) / 2;
    this.ty = (this.viewHeight - this.mapHeight * s) / 2;
  }

  toScreen(x, y) {
    return [x * this.scale + this.tx, y * this.scale + this.ty];
  }

  toMap(sx, sy) {
    return [(sx - this.tx) / this.scale, (sy - this.ty) / this.scale];
  }

  /** 以屏幕点 (sx, sy) 为中心缩放，该点对应的底图位置不动。 */
  zoomAt(sx, sy, factor) {
    const next = Math.min(this.maxScale, Math.max(this.minScale, this.scale * factor));
    if (next === this.scale) return;
    const k = next / this.scale;
    this.scale = next;
    this.tx = sx - (sx - this.tx) * k;
    this.ty = sy - (sy - this.ty) * k;
    this.clamp();
  }

  panBy(dx, dy) {
    this.tx += dx;
    this.ty += dy;
    this.clamp();
  }

  /** 屏幕上能看到的那块底图（像素），超出底图的部分裁掉。 */
  visibleMapRect() {
    const [x0, y0] = this.toMap(0, 0);
    const [x1, y1] = this.toMap(this.viewWidth, this.viewHeight);
    const xa = Math.max(0, Math.min(x0, x1));
    const ya = Math.max(0, Math.min(y0, y1));
    const xb = Math.min(this.mapWidth, Math.max(x0, x1));
    const yb = Math.min(this.mapHeight, Math.max(y0, y1));
    return { x: xa, y: ya, w: xb - xa, h: yb - ya };
  }

  /** 底图比窗口小就居中，比窗口大就别把它整个拖出窗口。 */
  clamp() {
    if (!this.mapWidth || !this.viewWidth) return;
    const w = this.mapWidth * this.scale;
    const h = this.mapHeight * this.scale;
    this.tx = w <= this.viewWidth ? (this.viewWidth - w) / 2 : Math.min(EDGE_MARGIN, Math.max(this.viewWidth - w - EDGE_MARGIN, this.tx));
    this.ty = h <= this.viewHeight ? (this.viewHeight - h) / 2 : Math.min(EDGE_MARGIN, Math.max(this.viewHeight - h - EDGE_MARGIN, this.ty));
  }
}
