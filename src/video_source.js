// 视频源：把画面送进一个 <video> 元素，渲染器再从 <video> 取当前帧做成 WebGL 纹理。
// 三种来源，接口一致：
//   WebRTCSource      P5 用 MediaMTX 发布的 WebRTC 流（WHEP 信令）——正式联调用
//   FileStreamSource  本地视频文件——P5 还没发流时代替
//   CanvasStreamSource 合成画面（网格 + 移动目标 + 四角字母）——mock 模式用，不需要任何素材
// 共同接口：
//   video      <video> 元素
//   connect()  建立连接并等到第一帧画面
//   restart()  从头开始播放（重播）
//   pause()    停住画面
//   close()    断开
//   onFrame(cb) 每来一帧调用 cb()
//   onEnded(cb) 流断了或文件播完了调用 cb(reason)

export function createVideoElement() {
  const video = document.createElement('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.crossOrigin = 'anonymous';
  return video;
}

/** 等到 <video> 真正送出第一帧。优先用 requestVideoFrameCallback，没有就轮询解码状态。 */
export function waitForFirstFrame(video, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let poll = 0;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('等不到视频画面：连接没建立，或者服务端没有发流')), timeoutMs);
    if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => finish());
    poll = setInterval(() => {
      if (video.readyState >= 2 && video.videoWidth > 0) finish();
    }, 100);
  });
}

/** 每来一帧就调用一次 cb。 */
export function onVideoFrame(video, cb) {
  if (typeof video.requestVideoFrameCallback === 'function') {
    const loop = () => video.requestVideoFrameCallback(() => {
      cb();
      loop();
    });
    loop();
    return;
  }
  let last = -1;
  const tick = () => {
    const frames = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : video.currentTime;
    if (frames !== last && video.readyState >= 2) {
      last = frames;
      cb();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function waitIceGathering(pc, timeoutMs) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

function waitConnected(pc, timeoutMs) {
  if (pc.connectionState === 'connected') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (err) => {
      clearTimeout(timer);
      pc.removeEventListener('connectionstatechange', check);
      if (err) reject(err);
      else resolve();
    };
    const check = () => {
      if (pc.connectionState === 'connected') finish();
      else if (pc.connectionState === 'failed') finish(new Error('WebRTC 连接失败（ICE 不通）'));
    };
    const timer = setTimeout(() => finish(new Error('WebRTC 连接超时：检查 8889/TCP 和 8189/UDP 能否访问')), timeoutMs);
    pc.addEventListener('connectionstatechange', check);
    check();
  });
}

export class WebRTCSource {
  constructor(whepUrl) {
    this.kind = 'webrtc';
    this.whepUrl = whepUrl;
    this.video = createVideoElement();
    this.frameHandlers = [];
    this.endedHandlers = [];
    this.pc = null;
    this.sessionUrl = null;
    this.disconnectTimer = null;
    onVideoFrame(this.video, () => this.frameHandlers.forEach((f) => f()));
  }

  onFrame(cb) {
    this.frameHandlers.push(cb);
  }

  onEnded(cb) {
    this.endedHandlers.push(cb);
  }

  async connect() {
    const pc = new RTCPeerConnection({ iceServers: [] }); // 服务器和浏览器都在内网，不用 STUN/TURN
    this.pc = pc;
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.ontrack = (e) => {
      if (e.track.kind !== 'video') return;
      this.video.srcObject = e.streams[0] || new MediaStream([e.track]);
      this.video.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed') this.emitEnded('disconnected');
      else if (s === 'disconnected') {
        // disconnected 有时是瞬时的，等 3 秒还没恢复才算断
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = setTimeout(() => {
          if (pc.connectionState === 'disconnected') this.emitEnded('disconnected');
        }, 3000);
      } else clearTimeout(this.disconnectTimer);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc, 2000); // 先把本机候选收集完再发 offer，省掉候选交换的往返
    const res = await fetch(this.whepUrl, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: pc.localDescription.sdp });
    if (!res.ok) throw new Error(`WHEP 信令失败：HTTP ${res.status}（MediaMTX 没启动？）`);
    const answer = await res.text();
    const location = res.headers.get('Location');
    if (location) this.sessionUrl = new URL(location, this.whepUrl).href;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    await waitConnected(pc, 10000);
    await waitForFirstFrame(this.video);
  }

  /** 服务端 replay 会从头重发流，这里不用做什么。 */
  restart() {}

  pause() {}

  emitEnded(reason) {
    this.endedHandlers.forEach((f) => f(reason));
  }

  async close() {
    clearTimeout(this.disconnectTimer);
    if (this.sessionUrl) fetch(this.sessionUrl, { method: 'DELETE' }).catch(() => {}); // WHEP 规范：挂断时删除会话
    this.sessionUrl = null;
    if (this.pc) this.pc.close();
    this.pc = null;
    this.video.srcObject = null;
  }
}

export class FileStreamSource {
  constructor(url) {
    this.kind = 'file';
    this.url = url;
    this.video = createVideoElement();
    this.frameHandlers = [];
    this.endedHandlers = [];
    onVideoFrame(this.video, () => this.frameHandlers.forEach((f) => f()));
    this.video.addEventListener('ended', () => this.endedHandlers.forEach((f) => f('ended')));
  }

  onFrame(cb) {
    this.frameHandlers.push(cb);
  }

  onEnded(cb) {
    this.endedHandlers.push(cb);
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.video.addEventListener('loadeddata', resolve, { once: true });
      this.video.addEventListener('error', () => reject(new Error(`视频文件打不开：${this.url}`)), { once: true });
      this.video.src = this.url;
      this.video.load();
    });
    await waitForFirstFrame(this.video);
    this.video.pause();
  }

  restart() {
    this.video.currentTime = 0;
    this.video.play().catch(() => {});
  }

  pause() {
    this.video.pause();
  }

  close() {
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }
}

/** 合成画面：网格背景、四角字母（核对方向用）、一个移动的圆（代替行人）和时间码。 */
export class CanvasStreamSource {
  constructor({ width = 1920, height = 1080, fps = 30, duration = 10 } = {}) {
    this.kind = 'canvas';
    this.width = width;
    this.height = height;
    this.duration = duration;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
    this.video = createVideoElement();
    this.frameHandlers = [];
    this.endedHandlers = [];
    this.raf = 0;
    this.startTime = 0;
    this.playing = false;
    this.lastDraw = 0;
    this.stream = null;
    onVideoFrame(this.video, () => this.frameHandlers.forEach((f) => f()));
    this.draw(0);
  }

  onFrame(cb) {
    this.frameHandlers.push(cb);
  }

  onEnded(cb) {
    this.endedHandlers.push(cb);
  }

  async connect() {
    this.stream = this.canvas.captureStream(30);
    this.video.srcObject = this.stream;
    this.playing = false;
    this.lastDraw = 0;
    this.draw(0); // captureStream 之后立刻画一帧，保证流里马上有画面
    await this.video.play().catch(() => {});
    this.startLoop();
    await waitForFirstFrame(this.video);
  }

  /** 一个循环管到底：播放中每帧都画，没播放时 5 帧/秒维持画面（流不能断）。 */
  startLoop() {
    cancelAnimationFrame(this.raf);
    const tick = () => {
      const now = performance.now();
      const interval = this.playing ? 0 : 200;
      if (now - this.lastDraw >= interval) {
        this.lastDraw = now;
        this.draw(this.playing ? (now - this.startTime) / 1000 : 0);
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  restart() {
    this.startTime = performance.now();
    this.playing = true;
    this.video.play().catch(() => {});
  }

  pause() {
    this.playing = false;
  }

  close() {
    cancelAnimationFrame(this.raf);
    this.video.pause();
    for (const track of this.stream?.getTracks() || []) track.stop();
    this.video.srcObject = null;
  }

  draw(t) {
    const { ctx: c, width: w, height: h } = this;
    c.fillStyle = '#2d6a4f';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = 'rgba(255,255,255,0.25)';
    c.lineWidth = 2;
    for (let x = 0; x <= w; x += 120) {
      c.beginPath();
      c.moveTo(x, 0);
      c.lineTo(x, h);
      c.stroke();
    }
    for (let y = 0; y <= h; y += 120) {
      c.beginPath();
      c.moveTo(0, y);
      c.lineTo(w, y);
      c.stroke();
    }
    // 中间一块浅色区域，像广场地面
    c.fillStyle = '#d8d2c4';
    c.fillRect(w * 0.25, h * 0.2, w * 0.5, h * 0.6);
    c.strokeStyle = '#7a7a7a';
    for (let x = w * 0.25; x <= w * 0.75; x += 80) {
      c.beginPath();
      c.moveTo(x, h * 0.2);
      c.lineTo(x, h * 0.8);
      c.stroke();
    }
    for (let y = h * 0.2; y <= h * 0.8; y += 80) {
      c.beginPath();
      c.moveTo(w * 0.25, y);
      c.lineTo(w * 0.75, y);
      c.stroke();
    }
    // 移动的目标：一个来回走的圆，先画影子再画本体
    const px = w * (0.3 + 0.4 * (0.5 + 0.5 * Math.sin(t * 1.2)));
    const py = h * (0.3 + 0.4 * (0.5 + 0.5 * Math.cos(t * 0.9)));
    c.fillStyle = 'rgba(0,0,0,0.35)';
    c.beginPath();
    c.arc(px + 12, py + 12, 48, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#e63946';
    c.beginPath();
    c.arc(px, py, 48, 0, Math.PI * 2);
    c.fill();
    // 四角字母：A 左上、B 右上、C 右下、D 左下
    c.font = 'bold 120px sans-serif';
    c.textBaseline = 'top';
    c.fillStyle = '#14213d';
    c.textAlign = 'left';
    c.fillText('A', 24, 16);
    c.textAlign = 'right';
    c.fillText('B', w - 24, 16);
    c.textBaseline = 'bottom';
    c.fillText('C', w - 24, h - 16);
    c.textAlign = 'left';
    c.fillText('D', 24, h - 16);
    // 边框和时间码
    c.strokeStyle = '#ffd166';
    c.lineWidth = 8;
    c.strokeRect(4, 4, w - 8, h - 8);
    c.font = '48px monospace';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = '#fff';
    c.fillText(`录像回放  ${t.toFixed(2)} s / ${this.duration} s`, w / 2, h / 2);
  }
}

/** 按配置造一个视频源。 */
export function createVideoSource({ source, whepUrl, videoUrl, duration }) {
  if (source === 'file') return new FileStreamSource(videoUrl);
  if (source === 'canvas') return new CanvasStreamSource({ duration: duration || 10 });
  if (whepUrl) return new WebRTCSource(whepUrl);
  throw new Error('没有 whep_url，也没有指定视频来源（?source=canvas 或 ?source=file&video=…）');
}
