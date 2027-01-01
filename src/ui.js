// 页面上的按钮、开关和状态显示。不碰 WebGL 和播放逻辑，只负责把状态摆到界面上、把点击转出去。

const STATE_TEXT = { idle: '未连接', connecting: '连接中', ready: '就绪', playing: '播放中', ended: '已结束', stopped: '已停止', error: '出错' };

const fmt = (v) => (v == null || Number.isNaN(v) ? '' : Math.round(v * 100) / 100);

export function initUi({ config, api, onPlay, onReplay, onStop, onFit, onRetry, onChanged }) {
  const $ = (id) => document.getElementById(id);
  const ui = {
    border: true,
    labels: true,
    player: null,
  };

  const refresh = () => {
    const p = ui.player;
    const s = p?.state || 'idle';
    $('state').textContent = STATE_TEXT[s] || s;
    $('state').dataset.state = s;
    $('btn-play').disabled = !['ready', 'ended', 'stopped'].includes(s);
    $('btn-replay').disabled = !['ready', 'playing', 'ended', 'stopped'].includes(s);
    $('btn-stop').disabled = !['ready', 'playing'].includes(s);
    $('btn-retry').hidden = s !== 'error';
    $('badge-replay').hidden = s !== 'playing';
    if (s !== 'playing') $('progress').hidden = true;
    const map = p?.map;
    const ov = p?.overlay;
    $('meta').textContent = [map ? `底图 ${map.map_id} · ${map.width}×${map.height}` : '', ov ? `片段 ${ov.clip_id} · ${ov.width}×${ov.height} · ${ov.duration}s` : '']
      .filter(Boolean)
      .join(' ｜ ');
  };

  ui.setPlayer = (player) => {
    ui.player = player;
    refresh();
  };
  ui.refresh = refresh;

  ui.message = (m) => {
    $('message').textContent = m.text;
    $('message').dataset.kind = m.kind;
  };

  ui.status = (s) => {
    const bar = $('progress');
    if (s?.state === 'playing' && s.duration > 0) {
      bar.hidden = false;
      bar.firstElementChild.style.width = `${Math.min(100, (s.elapsed / s.duration) * 100)}%`;
      bar.title = `${fmt(s.elapsed)} / ${fmt(s.duration)} s`;
    } else bar.hidden = true;
  };

  ui.cursor = (x, y) => {
    $('cursor').textContent = x == null ? '' : `(${fmt(x)}, ${fmt(y)})`;
  };

  ui.zoom = (view) => {
    $('zoom').textContent = view.mapWidth ? `${Math.round(view.scale * 100)}%` : '';
  };

  ui.setLoading = (on, text = '底图加载中…') => {
    $('loading').hidden = !on;
    $('loading').textContent = text;
  };

  ui.notice = (text) => {
    const n = $('notice');
    if (!text) {
      n.hidden = true;
      return;
    }
    n.hidden = false;
    n.firstElementChild.textContent = text;
  };

  $('btn-play').addEventListener('click', () => onPlay());
  $('btn-replay').addEventListener('click', () => onReplay());
  $('btn-stop').addEventListener('click', () => onStop());
  $('btn-fit').addEventListener('click', () => onFit());
  $('btn-retry').addEventListener('click', () => onRetry());
  $('notice').lastElementChild.addEventListener('click', () => ui.notice(null));
  $('chk-border').addEventListener('change', (e) => {
    ui.border = e.target.checked;
    onChanged();
  });
  $('chk-labels').addEventListener('change', (e) => {
    ui.labels = e.target.checked;
    onChanged();
  });

  if (config.mock) {
    // 只有开发服务器的 mock 模式才有：切换要模拟的异常，然后重新读片段信息
    const sel = $('fault');
    sel.hidden = false;
    sel.value = config.fault || 'none';
    sel.addEventListener('change', async () => {
      try {
        await api.setMockFault(sel.value);
        ui.notice(null);
        onRetry();
      } catch (e) {
        ui.notice(e.message);
      }
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLButtonElement) return;
    e.preventDefault();
    if (ui.player?.state === 'playing') onReplay();
    else onPlay();
  });

  refresh();
  return ui;
}
