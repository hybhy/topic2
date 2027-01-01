// 页面入口：把各部分接起来。
// 底图：/api/map → 下载 JPG → 瓦片金字塔 → WebGL
// 视频：/api/overlay/<片段> → 视频源 → <video> → WebGL 纹理 → 按四角透视映射
// 界面：SVG 边框和标签与画布共用同一个 View，状态栏显示播放状态
import { loadConfig } from './config.js';
import { P5Api } from './api.js';
import { View } from './view.js';
import { TilePyramid } from './tiles.js';
import { Renderer } from './renderer.js';
import { createVideoSource } from './video_source.js';
import { Player } from './player.js';
import { CornerOverlay } from './overlay.js';
import { bindInput } from './input.js';
import { initUi } from './ui.js';

const $ = (id) => document.getElementById(id);

async function loadImage(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`底图下载失败：HTTP ${res.status}`);
  const blob = await res.blob();
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('底图解码失败'));
    img.src = URL.createObjectURL(blob);
  });
}

async function main() {
  const config = await loadConfig();
  const stage = $('stage');
  const canvas = $('gl');
  const renderer = new Renderer(canvas);
  const view = new View();
  const api = new P5Api(config.apiBase, config.p5Origin);
  const overlay = new CornerOverlay($('overlay'));

  let pyramid = null;
  let videoTextureReady = false;
  let renderPending = false;

  const render = () => {
    renderer.draw({
      pyramid,
      view,
      video: player.visible && videoTextureReady ? { texture: true, corners: player.corners } : null,
    });
    overlay.update(view, player.corners, { border: ui.border, labels: ui.labels, videoVisible: player.visible, gps: player.cornersGps });
    ui.zoom(view);
  };
  const requestRender = () => {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      render();
    });
  };

  const resize = () => {
    const first = !view.viewWidth;
    view.setViewport(stage.clientWidth, stage.clientHeight);
    if (first) view.fit();
    requestRender();
  };

  const ui = initUi({
    config,
    api,
    onPlay: () => player.play(),
    onReplay: () => player.replay(),
    onStop: () => player.stop(),
    onFit: () => {
      view.fit();
      requestRender();
    },
    onRetry: () => player.loadOverlayAndConnect(),
    onChanged: requestRender,
  });

  const player = new Player({
    api,
    clipId: config.clipId,
    autoplay: config.autoplay,
    createSource: (ov) =>
      createVideoSource({
        source: config.source,
        whepUrl: ov.whep_url,
        // 文件模式：网址参数 ?video= 优先，其次是 mock 接口给的 file_url（就是 overlays 里登记的成片）
        videoUrl: config.videoUrl || ov.file_url || '',
        duration: ov.duration,
      }),
  });

  // 视频源建好后，每来一帧就传进显卡并重绘（只在播放中才做）
  player.on('source', (source) => {
    source.onFrame(() => {
      if (player.visible && renderer.uploadVideo(source.video)) {
        videoTextureReady = true;
        requestRender();
      }
    });
  });

  player.on('map', async (map) => {
    ui.notice(null);
    // 先按接口登记的尺寸定好视野：底图还没下载完、或者下载失败，视频和四角也落在正确的位置
    view.setMap(map.width, map.height);
    view.fit();
    resize();
    ui.setLoading(true);
    try {
      const image = await loadImage(api.resolve(map.url));
      if (player.map !== map) return; // 期间又换了底图
      const iw = image.width;
      const ih = image.height;
      if (iw !== map.width || ih !== map.height) {
        ui.notice(`底图实际尺寸 ${iw}×${ih} 和接口登记的 ${map.width}×${map.height} 不一致，已按登记尺寸显示，请核对底图版本`);
      }
      pyramid?.dispose();
      pyramid = new TilePyramid({
        width: map.width,
        height: map.height,
        image,
        uploader: renderer,
        maxTiles: config.maxTiles,
        onReady: () => {
          ui.setLoading(false);
          requestRender();
        },
      });
    } catch (e) {
      ui.setLoading(false);
      ui.notice(`底图加载失败：${e.message}，先按登记尺寸 ${map.width}×${map.height} 显示视频`);
    }
  });
  player.on('state', () => {
    // 刚进入播放时先把当前帧传上去，别等下一帧
    if (player.visible && player.source) videoTextureReady = !!renderer.uploadVideo(player.source.video);
    ui.setPlayer(player);
    ui.refresh();
    requestRender();
  });
  player.on('message', (m) => {
    ui.message(m);
    if (m.kind === 'error') ui.notice(m.text);
    else if (m.kind === 'warn') ui.notice(m.text);
  });
  player.on('status', (s) => ui.status(s));

  bindInput(stage, view, {
    onChange: requestRender,
    onCursor: (x, y) => ui.cursor(x, y),
  });
  new ResizeObserver(resize).observe(stage);

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    ui.notice('显卡上下文丢失，正在恢复…');
  });
  canvas.addEventListener('webglcontextrestored', () => location.reload());

  ui.setPlayer(player);
  window.__p6 = { config, view, player, renderer, api, get pyramid() { return pyramid; } }; // 调试用，控制台里能直接看
  resize();
  await player.init();
}

main().catch((e) => {
  const n = $('notice');
  n.hidden = false;
  n.firstElementChild.textContent = `页面初始化失败：${e.message}`;
  $('loading').hidden = true;
  console.error(e);
});
