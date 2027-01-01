// 瓦片金字塔：把一张可能超过显卡纹理上限的大底图切成小瓦片，按需上屏。
// 先把底图逐级减半得到一组缩略图（每一级都是上一级的 1/2，避免一次缩太多出现锯齿），
// 显示时按当前缩放比例选一级，只把窗口里看得见的瓦片从那一级切下来传给显卡。

const TILES_PER_TICK = 6; // 每次让出一帧事件循环最多处理几块瓦片

function createCanvas(width, height) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function drawScaled(source, sw, sh, width, height) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sw, sh, 0, 0, width, height);
  return canvas;
}

export class TilePyramid {
  /**
   * @param {object} opts
   * @param {number} opts.width 底图声明的宽（像素，四角坐标就是按这个尺寸算的）
   * @param {number} opts.height
   * @param {CanvasImageSource} opts.image 解码出来的底图
   * @param {{ createTexture: Function, deleteTexture: Function }} opts.uploader 由渲染器提供
   * @param {Function} opts.onReady 有新瓦片上传完成时调用（用来重绘）
   */
  constructor({ width, height, image, uploader, onReady, tileSize = 512, gutter = 8, maxTiles = 160 }) {
    this.width = width;
    this.height = height;
    this.uploader = uploader;
    this.onReady = onReady;
    this.tileSize = Math.min(tileSize, uploader.maxTextureSize || tileSize);
    this.gutter = gutter;
    this.content = this.tileSize - 2 * gutter; // 一块瓦片真正负责的边长（以所在级的像素计）
    this.maxTiles = maxTiles;
    this.maxLevel = Math.max(1, Math.ceil(Math.log2(Math.max(width, height) / this.tileSize)));
    this.levels = [];
    this.textures = new Map(); // key "级/列/行" → { tex, pinned }，Map 的插入顺序就是 LRU 顺序
    this.queue = [];
    this.queued = new Set();
    this.pumpScheduled = false;
    this.disposed = false;

    const iw = image.naturalWidth || image.width || image.videoWidth;
    const ih = image.naturalHeight || image.height || image.videoHeight;
    // 声明尺寸和图片实际尺寸不一致时，把图片重采样到声明尺寸，四角坐标才对得上
    this.levels.push({ image: iw === width && ih === height ? image : drawScaled(image, iw, ih, width, height) });
    for (let k = 1; k <= this.maxLevel; k++) {
      const prev = this.levels[k - 1];
      const w = Math.ceil(width / 2 ** k);
      const h = Math.ceil(height / 2 ** k);
      this.levels.push({ image: drawScaled(prev.image, prev.image.width, prev.image.height, w, h) });
    }
    // 最上面两级很小，常驻显存，瓦片没到位时先用它们垫着
    for (let k = Math.max(0, this.maxLevel - 1); k <= this.maxLevel; k++) {
      for (let ty = 0; ty < this.rows(k); ty++) {
        for (let tx = 0; tx < this.cols(k); tx++) this.requestTile(k, tx, ty);
      }
    }
    this.schedulePump();
  }

  /** 第 k 级的一个像素等于多少底图像素。 */
  levelScale(k) {
    return 2 ** k;
  }

  cols(k) {
    return Math.ceil(this.levels[k].image.width / this.content);
  }

  rows(k) {
    return Math.ceil(this.levels[k].image.height / this.content);
  }

  /** 按缩放比例选级：让一块瓦片纹理像素在屏幕上占 1～2 个物理像素。 */
  chooseLevel(viewScale, devicePixelRatio) {
    const s = viewScale * devicePixelRatio;
    if (s <= 0) return this.maxLevel;
    return Math.min(this.maxLevel, Math.max(0, Math.floor(Math.log2(1 / s))));
  }

  /** 窗口里看得见的瓦片编号。 */
  visibleTiles(k, rect) {
    const { content } = this;
    const ls = this.levelScale(k);
    const x0 = Math.max(0, Math.floor(rect.x / ls / content));
    const y0 = Math.max(0, Math.floor(rect.y / ls / content));
    const x1 = Math.min(this.cols(k) - 1, Math.floor((rect.x + rect.w) / ls / content));
    const y1 = Math.min(this.rows(k) - 1, Math.floor((rect.y + rect.h) / ls / content));
    const out = [];
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) out.push([tx, ty]);
    return out;
  }

  /** 瓦片负责的那块底图区域（像素）。 */
  tileRect(k, tx, ty) {
    const size = this.content * this.levelScale(k);
    return { x: tx * size, y: ty * size, w: size, h: size };
  }

  /** 四角在整张瓦片纹理里的位置（去掉边缘的重叠带）。 */
  contentUv() {
    const g = this.gutter / this.tileSize;
    return { u0: g, v0: g, u1: 1 - g, v1: 1 - g };
  }

  key(k, tx, ty) {
    return `${k}/${tx}/${ty}`;
  }

  getTexture(k, tx, ty) {
    const entry = this.textures.get(this.key(k, tx, ty));
    if (!entry) {
      this.requestTile(k, tx, ty);
      return undefined;
    }
    this.textures.delete(this.key(k, tx, ty)); // 刷新 LRU 顺序
    this.textures.set(this.key(k, tx, ty), entry);
    return entry.tex;
  }

  /** 找一块已经到位的上级瓦片垫着显示；返回它负责的区域里，目标瓦片对应的纹理坐标范围。 */
  findAncestor(k, tx, ty) {
    for (let ka = k + 1; ka <= this.maxLevel; ka++) {
      const shift = ka - k;
      const ax = tx >> shift;
      const ay = ty >> shift;
      const entry = this.textures.get(this.key(ka, ax, ay));
      if (!entry) continue;
      const n = 2 ** shift;
      const { u0, v0, u1, v1 } = this.contentUv();
      const du = (u1 - u0) / n;
      const dv = (v1 - v0) / n;
      return { tex: entry.tex, u0: u0 + (tx - ax * n) * du, v0: v0 + (ty - ay * n) * dv, du, dv };
    }
    return null;
  }

  requestTile(k, tx, ty) {
    if (this.disposed || tx < 0 || ty < 0 || tx >= this.cols(k) || ty >= this.rows(k)) return;
    const key = this.key(k, tx, ty);
    if (this.textures.has(key) || this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push(key);
    this.schedulePump();
  }

  /** 视角变了以后，队列里已经不在窗口内的瓦片不用做了。 */
  pruneQueue(visibleKeys) {
    if (!this.queue.length) return;
    this.queue = this.queue.filter((key) => {
      if (visibleKeys.has(key)) return true;
      this.queued.delete(key);
      return false;
    });
  }

  schedulePump() {
    if (this.pumpScheduled || this.disposed) return;
    this.pumpScheduled = true;
    setTimeout(() => this.pump(), 0);
  }

  pump() {
    this.pumpScheduled = false;
    if (this.disposed) return;
    let uploaded = 0;
    while (this.queue.length && uploaded < TILES_PER_TICK) {
      const key = this.queue.shift();
      this.queued.delete(key);
      if (this.textures.has(key)) continue;
      const [k, tx, ty] = key.split('/').map(Number);
      this.textures.set(key, { tex: this.uploader.createTexture(this.crop(k, tx, ty)), pinned: k >= this.maxLevel - 1 });
      uploaded++;
    }
    this.evict();
    if (uploaded) this.onReady?.();
    if (this.queue.length) this.schedulePump();
  }

  /** 从第 k 级缩略图上切一块瓦片（1:1 拷贝，不重采样）；边缘不够的部分留透明。 */
  crop(k, tx, ty) {
    const { tileSize, gutter, content } = this;
    const level = this.levels[k].image;
    const canvas = createCanvas(tileSize, tileSize);
    const ctx = canvas.getContext('2d', { alpha: true });
    const sx = tx * content - gutter;
    const sy = ty * content - gutter;
    const x0 = Math.max(0, sx);
    const y0 = Math.max(0, sy);
    const x1 = Math.min(level.width, sx + tileSize);
    const y1 = Math.min(level.height, sy + tileSize);
    if (x1 > x0 && y1 > y0) ctx.drawImage(level, x0, y0, x1 - x0, y1 - y0, x0 - sx, y0 - sy, x1 - x0, y1 - y0);
    return canvas;
  }

  evict() {
    for (const [key, entry] of this.textures) {
      if (this.textures.size <= this.maxTiles) break;
      if (entry.pinned) continue;
      this.uploader.deleteTexture(entry.tex);
      this.textures.delete(key);
    }
  }

  stats() {
    return { cached: this.textures.size, queued: this.queue.length };
  }

  dispose() {
    this.disposed = true;
    this.queue = [];
    this.queued.clear();
    for (const entry of this.textures.values()) this.uploader.deleteTexture(entry.tex);
    this.textures.clear();
  }
}
