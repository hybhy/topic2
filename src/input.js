// 鼠标、触摸、键盘的缩放平移。改的是 View，改完调 onChange 让外面重绘。

const KEY_STEP = 80;

export function bindInput(stage, view, { onChange, onCursor }) {
  const pointers = new Map();
  let drag = null;
  let pinch = null;

  const local = (e) => {
    const r = stage.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
  };

  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.notice, .loading')) return; // 提示条上的按钮照常点，不当作拖动
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) drag = local(e);
    else if (pointers.size === 2) {
      drag = null;
      pinch = pinchState();
    }
  });

  stage.addEventListener('pointermove', (e) => {
    const p = local(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
    if (pointers.size >= 2 && pinch) {
      // 双指：按两指距离的比例缩放，两指中点跟着动
      const now = pinchState();
      const factor = now.d / pinch.d;
      view.zoomAt(now.mid[0], now.mid[1], factor);
      view.panBy(now.mid[0] - pinch.mid[0], now.mid[1] - pinch.mid[1]);
      pinch = now;
      onChange();
    } else if (drag) {
      view.panBy(p[0] - drag[0], p[1] - drag[1]);
      drag = p;
      onChange();
    }
    const [mx, my] = view.toMap(p[0], p[1]);
    onCursor?.(mx, my);
  });

  const release = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) drag = null;
    else if (pointers.size === 1) drag = [...pointers.values()][0];
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    // 触控板（ctrl+滚轮捏合）和鼠标滚轮每格的幅度差很多，分开调系数
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
    view.zoomAt(...local(e), factor);
    onChange();
  }, { passive: false });

  stage.addEventListener('dblclick', (e) => {
    view.zoomAt(...local(e), 2);
    onChange();
  });

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    let handled = true;
    switch (e.key) {
      case '+':
      case '=':
        view.zoomAt(view.viewWidth / 2, view.viewHeight / 2, 1.25);
        break;
      case '-':
      case '_':
        view.zoomAt(view.viewWidth / 2, view.viewHeight / 2, 0.8);
        break;
      case '0':
        view.fit();
        break;
      case 'ArrowLeft':
        view.panBy(KEY_STEP, 0);
        break;
      case 'ArrowRight':
        view.panBy(-KEY_STEP, 0);
        break;
      case 'ArrowUp':
        view.panBy(0, KEY_STEP);
        break;
      case 'ArrowDown':
        view.panBy(0, -KEY_STEP);
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      onChange();
    }
  });

  stage.addEventListener('pointerleave', () => onCursor?.(null, null));
}
