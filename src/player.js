// 播放状态机，按 P5 README「播放时序（给 P6）」走：
//   idle → connecting → ready → playing → ended / stopped / error
//   1. 读 /api/overlay/<片段>，用 whep_url 建 WebRTC 连接。这时收到的是片头定格，视频层先不显示。
//   2. 等播放器真正收到画面后再 POST /play；服务端没就绪的播放器会返回 409。
//   3. 状态变成 playing 后显示视频层，按 corners_px 做透视映射。
//   4. 轮询 /status，state 为 ended / stopped / error 时撤掉视频层，恢复 JPG。
//   5. 重播用 POST /replay，连接一直保持。
//   6. /api/overlay 返回 409 map_version_mismatch 时不叠加，保留 JPG 并提示原因。
// 不碰 DOM：api 和 source 由构造函数注入，可以在 Node 里测。

import { validateCorners, normalizeCorners, normalizeCornersGps } from './math.js';

const POLL_MS = 250;
const POLL_FAILURES_LIMIT = 8; // 连续这么多次查不到状态就认为和服务失去联系
const NOT_READY_RETRIES = 10; // 服务端说播放器没就绪时的重试次数

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const ACTION_NAME = { play: '播放', stop: '停止', replay: '重播' };

export class Player {
  /**
   * @param {object} deps
   * @param {P5Api} deps.api
   * @param {string} deps.clipId
   * @param {(overlay: object) => object} deps.createSource 拿到片段信息后造视频源（whep_url 在里面）
   * @param {boolean} deps.autoplay 连接就绪后自动播放
   */
  constructor({ api, clipId, createSource, autoplay = true, pollMs = POLL_MS, retryDelayMs = 500 }) {
    this.api = api;
    this.clipId = clipId;
    this.createSource = createSource;
    this.autoplay = autoplay;
    this.pollMs = pollMs;
    this.retryDelayMs = retryDelayMs;
    this.source = null;
    this.state = 'idle';
    this.map = null;
    this.overlay = null;
    this.status = null;
    this.message = null;
    this.errorCode = '';
    this.handlers = new Map();
    this.pollTimer = null;
    this.pollFailures = 0;
    this.generation = 0; // 每次 (re)connect 加一，用来丢弃过期的异步结果
  }

  on(event, cb) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(cb);
    return () => this.handlers.get(event)?.delete(cb);
  }

  emit(event, data) {
    for (const cb of this.handlers.get(event) || []) cb(data);
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  say(kind, text) {
    this.message = { kind, text };
    this.emit('message', this.message);
  }

  /** 视频层现在该不该显示。 */
  get visible() {
    return this.state === 'playing' && !!this.overlay;
  }

  get corners() {
    return this.overlay?.corners_px || null;
  }

  /** 四角的经纬度 [纬度, 经度]（可选，接口没给或格式不对就是 null），只用来显示。 */
  get cornersGps() {
    return normalizeCornersGps(this.overlay?.corners_gps, this.overlay?.corner_order);
  }

  /** 读底图信息、片段信息，然后连接。 */
  async init() {
    this.generation++;
    const gen = this.generation;
    this.map = null;
    this.overlay = null;
    this.setState('idle');
    try {
      this.map = await this.api.getMap();
    } catch (e) {
      if (gen !== this.generation) return;
      this.fail(`读取底图信息失败：${e.message}`, 'map_fetch_failed');
      return;
    }
    if (gen !== this.generation) return;
    this.emit('map', this.map);
    await this.loadOverlayAndConnect();
  }

  /** 重新读片段信息并连接（出错后点「重试」用），底图不动。 */
  async loadOverlayAndConnect() {
    const gen = ++this.generation;
    this.stopPolling();
    this.overlay = null;
    this.errorCode = '';
    try {
      this.overlay = await this.api.getOverlay(this.clipId);
    } catch (e) {
      if (gen !== this.generation) return;
      if (e.code === 'map_version_mismatch') this.failVersion(e.extra);
      else if (e.code === 'clip_not_found') this.fail(`片段 ${this.clipId} 还没有发布，先只显示底图`, 'clip_not_found');
      else this.fail(`读取片段 ${this.clipId} 失败：${e.message}`, e.code || 'overlay_fetch_failed');
      return;
    }
    if (gen !== this.generation) return;
    // 网页这边再核一次版本和四角，不能全指望服务端
    if (this.map?.map_id != null && this.overlay.map_id !== this.map.map_id) {
      this.failVersion({ map_id: this.map.map_id, overlay_map_id: this.overlay.map_id });
      return;
    }
    // 四角统一成数组（有的组按 {A, B, C, D} 字典给），网页这边再核一次版本和四角，不能全指望服务端
    this.overlay = { ...this.overlay, corners_px: normalizeCorners(this.overlay.corners_px, this.overlay.corner_order) };
    const check = validateCorners(this.overlay.corners_px, this.map?.width, this.map?.height);
    if (!check.ok) {
      this.overlay = null;
      this.fail(`四角坐标无效，停止覆盖：${check.reason}`, 'invalid_corners');
      return;
    }
    this.emit('overlay', this.overlay);
    if (!this.source) {
      this.source = this.createSource(this.overlay);
      this.source.onEnded((reason) => this.onSourceEnded(reason));
      this.emit('source', this.source);
    }
    await this.connect(gen);
  }

  failVersion({ map_id: current, overlay_map_id: computed }) {
    this.overlay = null;
    this.fail(`底图版本不符，停止覆盖：四角是按底图 ${computed} 算的，当前底图是 ${current}`, 'map_version_mismatch');
  }

  async connect(gen = ++this.generation) {
    this.setState('connecting');
    this.say('info', `正在连接视频（${this.source.kind})…`);
    try {
      await this.source.close(); // 上一次没连上可能留下半截连接
      await this.source.connect();
    } catch (e) {
      if (gen !== this.generation) return;
      this.fail(`连接视频失败：${e.message}`, 'connect_failed');
      return;
    }
    if (gen !== this.generation) return;
    this.setState('ready');
    this.say('info', '播放器就绪，可以播放');
    if (this.autoplay) await this.play();
  }

  /** 调 P5 的播放控制接口，处理几种 409。失败时已经记好错误，返回 null。 */
  async control(action, attempt = 0) {
    try {
      return await this.api[action](this.clipId);
    } catch (e) {
      if (e.code === 'player_not_ready' && action === 'play' && attempt < NOT_READY_RETRIES) {
        await delay(this.retryDelayMs);
        return this.control(action, attempt + 1);
      }
      if (e.code === 'already_playing' && action === 'play') return this.control('replay'); // 服务端说要从头播就用 replay
      if (e.code === 'map_version_mismatch') this.failVersion(e.extra || {});
      else this.fail(`${ACTION_NAME[action]}失败：${e.message}`, e.code || `${action}_failed`);
      return null;
    }
  }

  async play() {
    if (!this.overlay || this.state === 'playing' || this.state === 'connecting') return;
    const gen = this.generation;
    const s = await this.control('play');
    if (s && gen === this.generation) this.applyStatus(s);
  }

  async replay() {
    if (!this.overlay) return;
    const gen = this.generation;
    const s = await this.control('replay');
    if (s && gen === this.generation) this.applyStatus(s);
  }

  async stop() {
    if (!this.overlay) return;
    const gen = this.generation;
    const s = await this.control('stop');
    if (s && gen === this.generation) this.applyStatus(s);
  }

  applyStatus(s) {
    this.status = s;
    this.emit('status', s);
    switch (s.state) {
      case 'playing':
        if (this.state !== 'playing') this.source.restart();
        this.setState('playing');
        this.say('info', `录像回放中：片段 ${s.clip_id || this.clipId}`);
        this.startPolling();
        break;
      case 'ended':
        this.setState('ended');
        this.source.pause?.();
        this.say('info', '回放结束，已恢复完整底图');
        this.stopPolling();
        break;
      case 'stopped':
        this.setState('stopped');
        this.source.pause?.();
        this.say('info', '已停止，恢复完整底图');
        this.stopPolling();
        break;
      case 'error':
        this.fail(`服务端报错：${s.error || '未知错误'}`, 'server_error');
        break;
      default:
        // idle：还没播过
        if (this.state === 'playing') this.setState('ready');
        break;
    }
  }

  startPolling() {
    if (this.pollTimer) return;
    this.pollFailures = 0;
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
  }

  stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  async poll() {
    try {
      const s = await this.api.status(this.clipId);
      this.pollFailures = 0;
      if (this.pollTimer) this.applyStatus(s);
    } catch (e) {
      if (++this.pollFailures >= POLL_FAILURES_LIMIT) this.fail(`与 P5 服务失去联系：${e.message}`, 'poll_failed');
    }
  }

  onSourceEnded(reason) {
    if (this.state !== 'playing' && this.state !== 'ready') return;
    if (reason === 'ended') {
      // 本地文件播完了：服务端那边也标记停止
      this.setState('ended');
      this.say('info', '回放结束，已恢复完整底图');
      this.stopPolling();
      this.api.stop(this.clipId).catch(() => {});
    } else {
      this.fail('视频流中断（WebRTC 连接断开），已恢复完整底图', 'stream_disconnected');
    }
  }

  fail(text, code) {
    this.stopPolling();
    this.source?.pause?.();
    this.setState('error');
    this.errorCode = code;
    this.say(code === 'clip_not_found' ? 'warn' : 'error', text);
  }

  dispose() {
    this.generation++;
    this.stopPolling();
    return this.source?.close();
  }
}
