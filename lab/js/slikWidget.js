// ─────────────────────────────────────────────────────────────
// samplux Lab — SLIK Continuous Drag-Slider & Gesture Kinetics
// ─────────────────────────────────────────────────────────────
// Zero-dependency touch & mouse continuous slider capturing fine
// motor/cognitive paradata (latency, hesitation, reversals, path
// length, peak velocity, pointer pressure, and downsampled trace).
// ─────────────────────────────────────────────────────────────

const STYLE_ID = 'samplux-slik-widget-styles';
const MAX_TRACE_POINTS = 40;
const HESITATION_THRESHOLD_UNITS = 2;

function ensureStyles() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .slik-widget {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      user-select: none;
      -webkit-user-select: none;
      padding: 12px 4px 8px;
      width: 100%;
      box-sizing: border-box;
    }
    .slik-header {
      display: flex;
      justify-content: flex-end;
      align-items: center;
      min-height: 28px;
      margin-bottom: 8px;
    }
    .slik-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 44px;
      padding: 3px 10px;
      border-radius: 999px;
      background: #1d4ed8;
      color: #ffffff;
      font-size: 14px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      opacity: 0;
      transform: scale(0.9);
      transition: opacity 140ms ease, transform 140ms ease;
      pointer-events: none;
    }
    .slik-badge.visible {
      opacity: 1;
      transform: scale(1);
    }
    .slik-track-hit {
      position: relative;
      height: 52px;
      display: flex;
      align-items: center;
      cursor: pointer;
      touch-action: none;
      outline: none;
    }
    .slik-track {
      position: relative;
      width: 100%;
      height: 12px;
      border-radius: 999px;
      background: #e2e8f0;
      box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.14);
    }
    .slik-fill {
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #3b82f6, #1d4ed8);
      opacity: 0;
      pointer-events: none;
    }
    .slik-fill.visible {
      opacity: 1;
    }
    .slik-ticks {
      position: absolute;
      inset: 0;
      pointer-events: none;
    }
    .slik-tick {
      position: absolute;
      top: 50%;
      width: 2px;
      height: 18px;
      background: rgba(100, 116, 139, 0.35);
      transform: translate(-50%, -50%);
      border-radius: 1px;
    }
    .slik-thumb {
      position: absolute;
      top: 50%;
      left: 0%;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      background: #ffffff;
      border: 3px solid #1d4ed8;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.28);
      transform: translate(-50%, -50%);
      opacity: 0;
      pointer-events: none;
      transition: transform 80ms ease;
    }
    .slik-thumb.visible {
      opacity: 1;
    }
    .slik-track-hit.dragging .slik-thumb {
      transform: translate(-50%, -50%) scale(1.14);
      box-shadow: 0 4px 14px rgba(29, 78, 216, 0.38);
    }
    .slik-track-hit:focus-visible .slik-track {
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.4);
    }
    .slik-labels {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      margin-top: 6px;
      font-size: 13px;
      line-height: 1.25;
      color: #475569;
    }
    .slik-label-left { text-align: left; flex: 1; }
    .slik-label-mid { text-align: center; flex: 1; color: #64748b; }
    .slik-label-right { text-align: right; flex: 1; }
  `;
  document.head.appendChild(style);
}

function decimalsForStep(step) {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const s = String(step);
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

function snapValue(raw, min, max, step) {
  const clamped = Math.max(min, Math.min(max, raw));
  if (!step || step <= 0) return Math.round(clamped * 100) / 100;
  const snapped = min + Math.round((clamped - min) / step) * step;
  const dec = decimalsForStep(step);
  const factor = 10 ** dec;
  return Math.max(min, Math.min(max, Math.round(snapped * factor) / factor));
}

function downsampleTrace(points, maxPoints = MAX_TRACE_POINTS) {
  if (points.length <= maxPoints) return points.map(([t, v]) => [t, v]);
  const out = [points[0]];
  const innerCount = maxPoints - 2;
  const span = points.length - 2;
  for (let i = 1; i <= innerCount; i++) {
    const idx = Math.round((i / (innerCount + 1)) * span);
    out.push(points[idx]);
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * Mounts an interactive SLIK continuous drag-slider inside `container`.
 * Returns `{ getValue(), getKinetics(), destroy() }`.
 */
export function mountSlikSlider(container, options = {}) {
  if (!container) throw new Error('mountSlikSlider requires a container element');
  ensureStyles();

  const {
    id = 'slik',
    min = 0,
    max = 100,
    step = 1,
    leftLabel = 'Nada',
    rightLabel = 'Totalmente',
    midLabel = '',
    initialValue = null,
    onChange = null
  } = options;

  const span = max - min || 1;
  const dirThreshold = Math.max(0.25, span * 0.005);
  const renderedAt = performance.now();

  let currentValue = initialValue != null ? snapValue(Number(initialValue), min, max, step) : null;
  let touched = false;

  // Kinetics state
  let firstTouchAt = null;
  let firstTouchMs = null;
  let firstTouchValue = null;
  let hesitationBeforeMoveMs = null;
  let dragDurationMs = 0;
  let touchCount = 0;
  let reversals = 0;
  let pathLength = 0;
  let maxVelocity = 0;
  let finalPressure = null;
  let pointerType = null;
  const rawTrace = [];

  // Active pointer tracking
  let activePointerId = null;
  let activeDownAt = null;
  let prevRawVal = null;
  let prevMoveAt = null;
  let pivotVal = null;
  let currentDir = 0; // -1, 0, +1

  // Build DOM
  const root = document.createElement('div');
  root.className = 'slik-widget';
  root.dataset.slikId = String(id);

  const header = document.createElement('div');
  header.className = 'slik-header';
  const badge = document.createElement('span');
  badge.className = 'slik-badge';
  badge.setAttribute('aria-live', 'polite');
  header.appendChild(badge);

  const hit = document.createElement('div');
  hit.className = 'slik-track-hit';
  hit.setAttribute('role', 'slider');
  hit.setAttribute('tabindex', '0');
  hit.setAttribute('aria-valuemin', String(min));
  hit.setAttribute('aria-valuemax', String(max));
  if (currentValue != null) hit.setAttribute('aria-valuenow', String(currentValue));
  if (leftLabel || rightLabel) hit.setAttribute('aria-label', `${leftLabel} — ${rightLabel}`);

  const track = document.createElement('div');
  track.className = 'slik-track';

  const ticks = document.createElement('div');
  ticks.className = 'slik-ticks';
  [0, 25, 50, 75, 100].forEach((pct) => {
    const t = document.createElement('span');
    t.className = 'slik-tick';
    t.style.left = `${pct}%`;
    ticks.appendChild(t);
  });

  const fill = document.createElement('div');
  fill.className = 'slik-fill';

  const thumb = document.createElement('div');
  thumb.className = 'slik-thumb';

  track.append(ticks, fill, thumb);
  hit.appendChild(track);

  const labels = document.createElement('div');
  labels.className = 'slik-labels';
  const lblLeft = document.createElement('span');
  lblLeft.className = 'slik-label-left';
  lblLeft.textContent = leftLabel;
  labels.appendChild(lblLeft);

  if (midLabel) {
    const lblMid = document.createElement('span');
    lblMid.className = 'slik-label-mid';
    lblMid.textContent = midLabel;
    labels.appendChild(lblMid);
  }

  const lblRight = document.createElement('span');
  lblRight.className = 'slik-label-right';
  lblRight.textContent = rightLabel;
  labels.appendChild(lblRight);

  root.append(header, hit, labels);
  container.replaceChildren(root);

  const syncVisuals = () => {
    if (currentValue == null) {
      thumb.classList.remove('visible');
      fill.classList.remove('visible');
      badge.classList.remove('visible');
      return;
    }
    const pct = Math.max(0, Math.min(100, ((currentValue - min) / span) * 100));
    thumb.style.left = `${pct}%`;
    fill.style.width = `${pct}%`;
    thumb.classList.add('visible');
    fill.classList.add('visible');
    hit.setAttribute('aria-valuenow', String(currentValue));

    if (touched) {
      badge.textContent = String(currentValue);
      badge.classList.add('visible');
    } else {
      badge.classList.remove('visible');
    }
  };

  const clientXToRawValue = (clientX) => {
    const rect = track.getBoundingClientRect();
    if (!rect.width) return min;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return min + ratio * span;
  };

  const recordTracePoint = (now, val) => {
    const elapsed = Math.round(now - renderedAt);
    const last = rawTrace[rawTrace.length - 1];
    if (!last || last[1] !== val || elapsed - last[0] >= 35) {
      rawTrace.push([elapsed, val]);
    }
  };

  const emitChange = (prevVal) => {
    if (typeof onChange === 'function' && currentValue !== prevVal) {
      try {
        onChange(currentValue, getKinetics());
      } catch { /* ignore user callback error */ }
    }
  };

  const onPointerDown = (e) => {
    if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
    if (activePointerId !== null) return;

    const now = performance.now();
    activePointerId = e.pointerId;
    activeDownAt = now;
    touchCount += 1;
    touched = true;
    pointerType = e.pointerType || pointerType || 'mouse';
    if (Number.isFinite(e.pressure)) finalPressure = Math.round(e.pressure * 1000) / 1000;

    if (firstTouchAt === null) {
      firstTouchAt = now;
      firstTouchMs = Math.round(now - renderedAt);
    }

    try { hit.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    hit.classList.add('dragging');

    const rawVal = clientXToRawValue(e.clientX);
    if (firstTouchValue === null) firstTouchValue = rawVal;
    prevRawVal = rawVal;
    prevMoveAt = now;
    pivotVal = rawVal;
    currentDir = 0;

    const prevVal = currentValue;
    currentValue = snapValue(rawVal, min, max, step);
    recordTracePoint(now, currentValue);
    syncVisuals();
    emitChange(prevVal);
  };

  const onPointerMove = (e) => {
    if (e.pointerId !== activePointerId) return;
    const now = performance.now();
    const rawVal = clientXToRawValue(e.clientX);
    if (Number.isFinite(e.pressure) && e.pressure > 0) {
      finalPressure = Math.round(e.pressure * 1000) / 1000;
    }

    if (hesitationBeforeMoveMs === null && firstTouchAt !== null && firstTouchValue !== null) {
      if (Math.abs(rawVal - firstTouchValue) > HESITATION_THRESHOLD_UNITS) {
        hesitationBeforeMoveMs = Math.round(now - firstTouchAt);
      }
    }

    if (prevRawVal !== null && prevMoveAt !== null) {
      const dv = rawVal - prevRawVal;
      const absDv = Math.abs(dv);
      pathLength += absDv;

      const dtMs = now - prevMoveAt;
      if (dtMs >= 4 && absDv > 0) {
        const vel = absDv / (dtMs / 1000);
        if (vel > maxVelocity) maxVelocity = vel;
      }

      const pivotDelta = rawVal - pivotVal;
      if (currentDir === 0) {
        if (Math.abs(pivotDelta) >= dirThreshold) {
          currentDir = pivotDelta > 0 ? 1 : -1;
          pivotVal = rawVal;
        }
      } else if (currentDir > 0) {
        if (rawVal > pivotVal) {
          pivotVal = rawVal;
        } else if (pivotVal - rawVal >= dirThreshold) {
          reversals += 1;
          currentDir = -1;
          pivotVal = rawVal;
        }
      } else {
        if (rawVal < pivotVal) {
          pivotVal = rawVal;
        } else if (rawVal - pivotVal >= dirThreshold) {
          reversals += 1;
          currentDir = 1;
          pivotVal = rawVal;
        }
      }
    }

    prevRawVal = rawVal;
    prevMoveAt = now;

    const prevVal = currentValue;
    currentValue = snapValue(rawVal, min, max, step);
    recordTracePoint(now, currentValue);
    syncVisuals();
    emitChange(prevVal);
  };

  const endPointer = (e) => {
    if (e.pointerId !== activePointerId) return;
    const now = performance.now();
    if (activeDownAt !== null) {
      dragDurationMs += Math.max(0, now - activeDownAt);
    }
    if (Number.isFinite(e.pressure) && e.pressure > 0) {
      finalPressure = Math.round(e.pressure * 1000) / 1000;
    }
    if (currentValue != null) {
      recordTracePoint(now, currentValue);
    }
    try {
      if (hit.hasPointerCapture?.(e.pointerId)) hit.releasePointerCapture(e.pointerId);
    } catch { /* ignore */ }
    hit.classList.remove('dragging');
    activePointerId = null;
    activeDownAt = null;
    prevRawVal = null;
    prevMoveAt = null;
    currentDir = 0;
  };

  const onKeyDown = (e) => {
    const keyStep = step > 0 ? step : Math.max(1, span / 20);
    let next = currentValue ?? Math.round((min + max) / 2);
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next += keyStep;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next -= keyStep;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    else return;

    e.preventDefault();
    const now = performance.now();
    touched = true;
    touchCount += 1;
    if (firstTouchAt === null) {
      firstTouchAt = now;
      firstTouchMs = Math.round(now - renderedAt);
    }
    const prevVal = currentValue;
    currentValue = snapValue(next, min, max, step);
    if (prevVal != null) pathLength += Math.abs(currentValue - prevVal);
    recordTracePoint(now, currentValue);
    syncVisuals();
    emitChange(prevVal);
  };

  hit.addEventListener('pointerdown', onPointerDown);
  hit.addEventListener('pointermove', onPointerMove);
  hit.addEventListener('pointerup', endPointer);
  hit.addEventListener('pointercancel', endPointer);
  hit.addEventListener('keydown', onKeyDown);

  syncVisuals();

  const getValue = () => currentValue;

  const getKinetics = () => {
    const liveDragMs = activeDownAt !== null ? Math.max(0, performance.now() - activeDownAt) : 0;
    return {
      id,
      value: currentValue,
      touched,
      renderedAt: Math.round(renderedAt * 100) / 100,
      firstTouchMs,
      hesitationBeforeMoveMs,
      dragDurationMs: Math.round(dragDurationMs + liveDragMs),
      touchCount,
      reversals,
      pathLength: Math.round(pathLength * 100) / 100,
      maxVelocity: Math.round(maxVelocity * 100) / 100,
      finalPressure,
      pointerType,
      trace: downsampleTrace(rawTrace, MAX_TRACE_POINTS)
    };
  };

  const destroy = () => {
    hit.removeEventListener('pointerdown', onPointerDown);
    hit.removeEventListener('pointermove', onPointerMove);
    hit.removeEventListener('pointerup', endPointer);
    hit.removeEventListener('pointercancel', endPointer);
    hit.removeEventListener('keydown', onKeyDown);
    root.remove();
  };

  return { getValue, getKinetics, destroy };
}
