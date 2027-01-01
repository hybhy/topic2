// P5 视频服务的接口客户端。路径和字段见 P5 的 service.py 和任务书「建议接口与分工」。

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export class P5Api {
  /**
   * @param {string} base 接口地址前缀，例如 /p5（经开发服务器转发）或 http://10.64.1.200:8080
   * @param {string} p5Origin P5 自己拼出来的绝对地址用的源（如 http://10.64.1.200:8080）；填了就把这类地址改走 base
   */
  constructor(base, p5Origin = '') {
    this.base = base.replace(/\/+$/, '');
    this.p5Origin = p5Origin.replace(/\/+$/, '');
  }

  /** 底图等静态资源的地址：P5 给的是它自己域名下的绝对地址，能转发的就改成走 base。 */
  resolve(assetUrl) {
    if (this.p5Origin && assetUrl.startsWith(this.p5Origin)) return this.base + assetUrl.slice(this.p5Origin.length);
    return assetUrl;
  }

  async request(method, path) {
    let res;
    try {
      res = await fetch(this.base + path, { method, cache: 'no-store', headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' } });
    } catch (e) {
      throw new ApiError(0, 'network', `连不上 P5 服务（${this.base}）：${e.message}`);
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      throw new ApiError(res.status, body?.error || `http_${res.status}`, body?.message || `HTTP ${res.status}`, body || {});
    }
    return body;
  }

  getMap() {
    return this.request('GET', '/api/map');
  }

  getOverlay(clipId) {
    return this.request('GET', `/api/overlay/${encodeURIComponent(clipId)}`);
  }

  play(clipId) {
    return this.request('POST', `/api/overlay/${encodeURIComponent(clipId)}/play`);
  }

  stop(clipId) {
    return this.request('POST', `/api/overlay/${encodeURIComponent(clipId)}/stop`);
  }

  replay(clipId) {
    return this.request('POST', `/api/overlay/${encodeURIComponent(clipId)}/replay`);
  }

  status(clipId) {
    return this.request('GET', `/api/overlay/${encodeURIComponent(clipId)}/status`);
  }

  /** 只有开发服务器的 mock 模式才有：切换要模拟的异常（底图版本错误 / 错误四角 / 定位无效）。 */
  async setMockFault(fault) {
    let res;
    try {
      res = await fetch(`${this.base}/_mock/fault`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fault }) });
    } catch (e) {
      throw new ApiError(0, 'network', `连不上开发服务器：${e.message}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, body?.error || `http_${res.status}`, body?.message || `HTTP ${res.status}`);
    return body;
  }
}
