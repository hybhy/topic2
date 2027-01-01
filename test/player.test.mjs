import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Player } from '../src/player.js';
import { ApiError } from '../src/api.js';

const SAMPLE = [[2350, 1680], [4260, 1750], [4190, 2860], [2280, 2780]];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假的 P5 接口和假的视频源，记录调用次数。 */
function makeFake(t, opts = {}) {
  const map = { map_id: 'plaza_sample_v1', url: '/p5/static/plaza_sample_v1.png', width: 10000, height: 8000 };
  const overlay = {
    clip_id: '001',
    map_id: opts.overlayMapId || 'plaza_sample_v1',
    whep_url: 'http://x/plaza001/whep',
    width: 1920,
    height: 1080,
    duration: 1,
    corners_px: opts.corners || SAMPLE,
    ...(opts.gps ? { corners_gps: opts.gps } : {}),
  };
  const api = {
    calls: [],
    serverState: 'idle',
    notReadyTimes: 0,
    pollFails: 0,
    async getMap() {
      return map;
    },
    async getOverlay() {
      if (opts.versionFault) throw new ApiError(409, 'map_version_mismatch', '四角是对着另一个底图版本算的，停止覆盖', { map_id: map.map_id, overlay_map_id: 'plaza_sample_v0' });
      if (opts.clipMissing) throw new ApiError(404, 'clip_not_found', '片段 001 还没有发布');
      return overlay;
    },
    async play(id) {
      api.calls.push(['play', id]);
      if (api.notReadyTimes-- > 0) throw new ApiError(409, 'player_not_ready', '没有已连接的播放器，正片未发送');
      if (opts.alreadyPlaying) throw new ApiError(409, 'already_playing', '片段 001 正在播放，要从头重播请用 replay');
      api.serverState = 'playing';
      return api.status(id);
    },
    async stop(id) {
      api.calls.push(['stop', id]);
      if (api.serverState === 'playing') api.serverState = 'stopped';
      return api.status(id);
    },
    async replay(id) {
      api.calls.push(['replay', id]);
      api.serverState = 'playing';
      return api.status(id);
    },
    async status(id) {
      if (api.pollFails-- > 0) throw new ApiError(0, 'network', '连不上');
      return { state: api.serverState, clip_id: id, map_id: map.map_id, duration: 1, elapsed: 0.5, reader_ready: true, error: null };
    },
  };
  const source = {
    kind: 'fake',
    connects: 0,
    restarts: 0,
    pauses: 0,
    closes: 0,
    ended: [],
    onEnded(cb) {
      this.ended.push(cb);
    },
    onFrame() {},
    async connect() {
      this.connects++;
      if (opts.connectFails) throw new Error('ICE 不通');
    },
    async close() {
      this.closes++;
    },
    restart() {
      this.restarts++;
    },
    pause() {
      this.pauses++;
    },
  };
  const player = new Player({ api, clipId: '001', createSource: () => source, autoplay: opts.autoplay ?? true, pollMs: 20, retryDelayMs: 10 });
  t.after(() => player.dispose());
  return { api, source, player };
}

test('正常时序：读信息 → 连接 → 就绪 → 自动播放 → 轮询到结束撤层', async (t) => {
  const { api, source, player } = makeFake(t);
  const events = [];
  player.on('state', (s) => events.push(s));
  await player.init();
  assert.equal(source.connects, 1);
  assert.equal(player.state, 'playing');
  assert.equal(player.visible, true);
  assert.deepEqual(player.corners, SAMPLE);
  assert.equal(source.restarts, 1);
  api.serverState = 'ended';
  await sleep(60);
  assert.equal(player.state, 'ended');
  assert.equal(player.visible, false);
  assert.equal(source.pauses, 1);
  assert.deepEqual(events, ['connecting', 'ready', 'playing', 'ended']);
});

test('接口给了四角经纬度：player.cornersGps 按数组给出；没给或格式不对就是 null，但不影响播放', async (t) => {
  const gps = { A: [30.4812159, 114.3040212], B: [30.4810598, 114.3040396], C: [30.4810499, 114.3039215], D: [30.4812039, 114.3039017] };
  const good = makeFake(t, { gps });
  await good.player.init();
  assert.equal(good.player.state, 'playing');
  assert.deepEqual(good.player.cornersGps, [gps.A, gps.B, gps.C, gps.D]);
  const bad = makeFake(t, { gps: [[30.48, 114.3], [30.48, 114.3]] });
  await bad.player.init();
  assert.equal(bad.player.state, 'playing'); // 经纬度只是显示用的补充信息，坏了也不挡播放
  assert.equal(bad.player.cornersGps, null);
  const none = makeFake(t);
  await none.player.init();
  assert.equal(none.player.cornersGps, null);
});

test('底图版本不符（409）：不连接、不叠加，提示里带上两个版本号', async (t) => {
  const { source, player } = makeFake(t, { versionFault: true });
  let message = '';
  player.on('message', (m) => (message = m.text));
  await player.init();
  assert.equal(player.state, 'error');
  assert.equal(player.errorCode, 'map_version_mismatch');
  assert.equal(player.overlay, null);
  assert.equal(player.visible, false);
  assert.equal(source.connects, 0);
  assert.match(message, /plaza_sample_v0/);
  assert.match(message, /plaza_sample_v1/);
});

test('接口给的 map_id 和底图不一致：网页这边也拦下来', async (t) => {
  const { source, player } = makeFake(t, { overlayMapId: 'plaza_other' });
  await player.init();
  assert.equal(player.state, 'error');
  assert.equal(player.errorCode, 'map_version_mismatch');
  assert.equal(source.connects, 0);
});

test('错误四角（B、C 对调）：不叠加并说明原因', async (t) => {
  const { source, player } = makeFake(t, { corners: [SAMPLE[0], SAMPLE[2], SAMPLE[1], SAMPLE[3]] });
  let message = '';
  player.on('message', (m) => (message = m.text));
  await player.init();
  assert.equal(player.errorCode, 'invalid_corners');
  assert.equal(player.visible, false);
  assert.equal(source.connects, 0);
  assert.match(message, /凸四边形/);
});

test('片段还没发布（404）：只显示底图', async (t) => {
  const { player } = makeFake(t, { clipMissing: true });
  let map = null;
  player.on('map', (m) => (map = m));
  await player.init();
  assert.equal(map.map_id, 'plaza_sample_v1');
  assert.equal(player.errorCode, 'clip_not_found');
  assert.equal(player.visible, false);
});

test('服务端说播放器没就绪：等一下再试，直到成功', async (t) => {
  const { api, player } = makeFake(t);
  api.notReadyTimes = 2;
  await player.init();
  assert.equal(player.state, 'playing');
  assert.deepEqual(api.calls.map((c) => c[0]), ['play', 'play', 'play']);
});

test('服务端说正在播：改用 replay', async (t) => {
  const { api, player } = makeFake(t, { alreadyPlaying: true });
  await player.init();
  assert.deepEqual(api.calls.map((c) => c[0]), ['play', 'replay']);
  assert.equal(player.state, 'playing');
});

test('停止：撤层、停轮询', async (t) => {
  const { api, player } = makeFake(t);
  await player.init();
  assert.ok(player.pollTimer);
  await player.stop();
  assert.equal(player.state, 'stopped');
  assert.equal(player.visible, false);
  assert.equal(player.pollTimer, null);
  assert.equal(api.serverState, 'stopped');
});

test('重播：从头开始', async (t) => {
  const { api, source, player } = makeFake(t);
  await player.init();
  await player.stop();
  await player.replay();
  assert.equal(player.state, 'playing');
  assert.equal(source.restarts, 2);
  assert.equal(api.serverState, 'playing');
});

test('WebRTC 流断了：撤层并报错', async (t) => {
  const { source, player } = makeFake(t);
  await player.init();
  source.ended.forEach((cb) => cb('disconnected'));
  assert.equal(player.state, 'error');
  assert.equal(player.errorCode, 'stream_disconnected');
  assert.equal(player.visible, false);
});

test('轮询连续失败：判定和服务失去联系', async (t) => {
  const { api, player } = makeFake(t);
  await player.init();
  api.pollFails = 100;
  await sleep(400);
  assert.equal(player.state, 'error');
  assert.equal(player.errorCode, 'poll_failed');
  assert.equal(player.pollTimer, null);
});

test('连接失败：报错且不显示视频；重试后恢复', async (t) => {
  const { player, source } = makeFake(t, { connectFails: true });
  await player.init();
  assert.equal(player.errorCode, 'connect_failed');
  assert.equal(player.visible, false);
  source.connect = async () => {};
  await player.loadOverlayAndConnect();
  assert.equal(player.state, 'playing');
});

test('不自动播放：停在就绪', async (t) => {
  const { api, player } = makeFake(t, { autoplay: false });
  await player.init();
  assert.equal(player.state, 'ready');
  assert.equal(api.calls.length, 0);
  await player.play();
  assert.equal(player.state, 'playing');
});

test('P4 模板形式：corners_px 是 {A,B,C,D} 字典也能用', async (t) => {
  const { api, player } = makeFake(t);
  api.getOverlay = async () => ({ clip_id: '001', map_id: 'plaza_sample_v1', whep_url: 'http://x/whep', width: 1920, height: 1274, duration: 10.01, corner_order: ['A', 'B', 'C', 'D'], corners_px: { A: SAMPLE[0], B: SAMPLE[1], C: SAMPLE[2], D: SAMPLE[3] } });
  await player.init();
  assert.equal(player.state, 'playing');
  assert.deepEqual(player.corners, SAMPLE);
});

test('P4 异常用例 2：四角为 null → 定位无效，不叠加', async (t) => {
  const { api, source, player } = makeFake(t);
  api.getOverlay = async () => ({ clip_id: '001', map_id: 'plaza_sample_v1', whep_url: 'http://x/whep', corners_px: null, H_out: null });
  let message = '';
  player.on('message', (m) => (message = m.text));
  await player.init();
  assert.equal(player.errorCode, 'invalid_corners');
  assert.equal(player.overlay, null);
  assert.equal(player.visible, false);
  assert.equal(source.connects, 0);
  assert.match(message, /定位无效/);
});

test('P4 异常用例 3：四角翻转且越界 → 不叠加', async (t) => {
  const { source, player } = makeFake(t, { corners: [SAMPLE[0], SAMPLE[2], SAMPLE[1], [-320, 5200]] });
  await player.init();
  assert.equal(player.errorCode, 'invalid_corners');
  assert.equal(player.overlay, null);
  assert.equal(source.connects, 0);
});
