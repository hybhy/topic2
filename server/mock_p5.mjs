// P5 接口的本地模拟。JSON 形状、状态流转和错误码都照着 P5 的 service.py 写，
// 区别只是没有 FFmpeg 和 MediaMTX：不真的发流，播完与否按时间推算。
// 在 P5 服务还没跑起来时，用它开发和验证 P6 网页的控制逻辑。
import fs from 'node:fs';
import path from 'node:path';
import { sendFile } from './static.mjs';

const CORNER_ORDER = ['A', 'B', 'C', 'D'];
const PATH_PREFIX = 'plaza';
const CLIP_ID = /^[A-Za-z0-9_-]+$/;
const FAULTS = ['none', 'version', 'corners', 'nocorners'];

class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export class MockP5 {
  /**
   * @param {string} dataDir 存放 map.json、overlays/ 和底图的目录
   * @param {string} staticBase 拼底图地址用的前缀，网页通过它访问底图，例如 /p5/static
   */
  constructor(dataDir, staticBase) {
    this.dataDir = dataDir;
    this.staticBase = staticBase;
    this.fault = 'none';
    this.state = 'idle';
    this.clipId = null;
    this.mapId = null;
    this.duration = 0;
    this.startedAt = null;
    this.endedAt = null;
    this.lastError = null;
  }

  readJson(rel) {
    return JSON.parse(fs.readFileSync(path.join(this.dataDir, rel), 'utf8'));
  }

  getMap() {
    const m = this.readJson('map.json');
    return { map_id: m.map_id, url: `${this.staticBase}/static/${String(m.url || '').replace(/^\/+/, '')}`, width: m.width, height: m.height };
  }

  loadOverlay(clipId) {
    if (!CLIP_ID.test(clipId)) throw new ApiError(404, 'clip_not_found', '片段编号只能是字母、数字、- 和 _');
    const file = path.join(this.dataDir, 'overlays', `${clipId}.json`);
    if (!fs.existsSync(file)) throw new ApiError(404, 'clip_not_found', `片段 ${clipId} 还没有发布`);
    const ov = this.readJson(path.join('overlays', `${clipId}.json`));
    const curMap = this.readJson('map.json');
    const mapId = this.fault === 'version' ? 'plaza_sample_v0' : ov.map_id;
    if (mapId !== curMap.map_id) {
      throw new ApiError(409, 'map_version_mismatch', '四角是对着另一个底图版本算的，停止覆盖', {
        map_id: curMap.map_id,
        overlay_map_id: mapId,
      });
    }
    let corners = ov.corners_px;
    if (this.fault === 'corners') corners = [corners[0], corners[2], corners[1], corners[3]]; // B、C 对调 → 非凸
    if (this.fault === 'nocorners') corners = null; // 定位失败：四角留空（任务书：无效帧坐标留空）
    return {
      clip_id: clipId,
      map_id: ov.map_id,
      path_name: PATH_PREFIX + clipId,
      whep_url: `${this.staticBase}/${PATH_PREFIX}${clipId}/whep`,
      // P5 的接口里没有这一项：mock 模式不真的发流，告诉网页用哪个文件代替（?source=file 时用）
      file_url: ov.video ? `${this.staticBase}/static/${ov.video}` : null,
      width: ov.width,
      height: ov.height,
      duration: ov.duration,
      corners_px: corners,
      corner_order: CORNER_ORDER,
      // 可选：四角的 WGS-84 经纬度（P2 地理配准算的），overlays/*.json 里有就原样转给网页显示
      ...(ov.corners_gps ? { corners_gps: ov.corners_gps } : {}),
    };
  }

  control(clipId, action) {
    this.status(); // 先把播满时间的 playing 结算成 ended（P5 那边是 FFmpeg 退出时结算的）
    if (action === 'stop') {
      if (this.state === 'playing') {
        this.state = 'stopped';
        this.endedAt = Date.now();
      }
      return this.status();
    }
    if (action === 'replay' && this.state === 'playing') this.control(clipId, 'stop');
    const overlay = this.loadOverlay(clipId); // 和 P5 一样：发布前再核对一次编号与底图版本
    if (this.state === 'playing') throw new ApiError(409, 'already_playing', `片段 ${this.clipId} 正在播放，要从头重播请用 replay`);
    this.state = 'playing';
    this.clipId = overlay.clip_id;
    this.mapId = overlay.map_id;
    this.duration = overlay.duration;
    this.startedAt = Date.now();
    this.endedAt = null;
    this.lastError = null;
    return this.status();
  }

  status() {
    const now = Date.now();
    if (this.state === 'playing' && (this.endedAt || now) - this.startedAt >= this.duration * 1000) {
      this.state = 'ended';
      this.endedAt = this.startedAt + this.duration * 1000;
    }
    const elapsed = this.startedAt === null ? 0 : ((this.endedAt || now) - this.startedAt) / 1000;
    return {
      state: this.state,
      clip_id: this.clipId,
      map_id: this.mapId,
      duration: this.duration,
      elapsed: Math.round(Math.min(elapsed, this.duration) * 1000) / 1000,
      reader_ready: true,
      reader_reason: 'ok',
      reader_count: 1,
      error: this.lastError,
    };
  }

  sendJson(res, body, status = 200) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
    return status;
  }

  /** 处理去掉 /p5 前缀后的请求，返回 HTTP 状态码。 */
  async handle(req, res, pathname) {
    let m;
    try {
      if (req.method === 'GET' && pathname === '/api/map') return this.sendJson(res, this.getMap());
      if (req.method === 'GET' && (m = /^\/api\/overlay\/([A-Za-z0-9_-]+)$/.exec(pathname))) {
        return this.sendJson(res, this.loadOverlay(m[1]));
      }
      if (req.method === 'POST' && (m = /^\/api\/overlay\/([A-Za-z0-9_-]+)\/(play|stop|replay)$/.exec(pathname))) {
        return this.sendJson(res, this.control(m[1], m[2]));
      }
      if (req.method === 'GET' && (m = /^\/api\/overlay\/([A-Za-z0-9_-]+)\/status$/.exec(pathname))) {
        return this.sendJson(res, this.status());
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/static\/([^/]+)$/.exec(pathname))) {
        const file = path.join(this.dataDir, m[1]);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ApiError(404, 'not_found', `没有这个文件：${m[1]}`);
        sendFile(req, res, file);
        return 200;
      }
      if (pathname === '/_mock/fault') {
        if (req.method === 'GET') return this.sendJson(res, { fault: this.fault, options: FAULTS });
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!FAULTS.includes(body.fault)) throw new ApiError(400, 'bad_fault', `fault 只能是 ${FAULTS.join(' / ')}`);
        this.fault = body.fault;
        if (this.state === 'playing') this.state = 'stopped';
        return this.sendJson(res, { fault: this.fault });
      }
      throw new ApiError(404, 'not_found', `没有这个接口：${req.method} ${pathname}`);
    } catch (e) {
      if (e instanceof ApiError) {
        return this.sendJson(res, { error: e.code, message: e.message, ...e.extra }, e.status);
      }
      return this.sendJson(res, { error: 'internal', message: String(e.message || e) }, 500);
    }
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}
