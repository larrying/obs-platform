// Hand-rolled SVG charts: line/area (legend toggle + click-to-drill), stacked
// bars, donut, brushable histogram, and an interactive waterfall.
import { el, svg, ms as fmtMs, num, pct, timeShort } from './ui.js';

const PALETTE = ['#8b5cf6', 'var(--chart-2)', '#22d3ee', 'var(--chart-4)', 'var(--chart-3)', 'var(--red)', '#f472b6', '#a3e635'];

function tooltip() {
  let tip = document.querySelector('.tip');
  if (!tip) { tip = el('div', { class: 'tip hidden' }); document.body.appendChild(tip); }
  return tip;
}
const showTip = (evt, html) => {
  const t = tooltip();
  t.innerHTML = html;
  t.classList.remove('hidden');
  t.style.left = Math.min(window.innerWidth - 220, evt.clientX + 14) + 'px';
  t.style.top = (evt.clientY + 14) + 'px';
};
const hideTip = () => tooltip().classList.add('hidden');

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * p;
}

// Multi-series line/area chart with clickable legend (Datadog-style) and
// optional click-to-drill on a point.
export function lineChart({
  series = [], height = null, yFmt = num, area = true, xIsTime = true, xLabels = 5,
  onSelect, band = null, markers = [], smooth = true, showLegend = true,
  unit = '', yMin = 0, yCap = null, fillToZero = true, onBrush = null, hlines = [],
} = {}) {
  const host = el('div', { class: 'chart-host' });
  const hidden = new Set();
  let hoverX = null;
  let highlight = null;
  let W = 640;

  const measure = () => Math.max(260, host.clientWidth || host.parentElement?.clientWidth || 640);
  // A 1650px-wide chart at a fixed 150px height flattens the curve to nothing.
  // Derive the height from the width, clamped to a readable band.
  const autoHeight = (w) => Math.round(Math.min(260, Math.max(180, w * 0.16)));
  let chartH = height;

  const niceTicks = (min, max, count) => {
    if (!(max > min)) return [min];
    const raw = (max - min) / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    const start = Math.ceil(min / step) * step;
    const out = [];
    for (let v = start; v <= max + step * 1e-6; v += step) out.push(Math.round(v / step) * step);
    return out;
  };

  // Monotone cubic (Fritsch–Carlson): smooth curves that never overshoot the
  // data. Catmull-Rom produced visible wiggles on stepped metrics.
  const smoothPath = (pts) => {
    if (pts.length < 2) return pts.length ? `M${pts[0][0]},${pts[0][1]}` : '';
    if (pts.length === 2) {
      return `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)} L${pts[1][0].toFixed(2)},${pts[1][1].toFixed(2)}`;
    }
    const n = pts.length;
    const dx = [], dy = [], slope = [];
    for (let i = 0; i < n - 1; i++) {
      dx.push(pts[i + 1][0] - pts[i][0]);
      dy.push(pts[i + 1][1] - pts[i][1]);
      slope.push(dx[i] === 0 ? 0 : dy[i] / dx[i]);
    }
    const m = [slope[0]];
    for (let i = 1; i < n - 1; i++) {
      if (slope[i - 1] * slope[i] <= 0) { m.push(0); continue; }
      const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1];
      m.push((w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]));
    }
    m.push(slope[n - 2]);
    let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < n - 1; i++) {
      const x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
      const h = (x2 - x1) / 3;
      d += ` C${(x1 + h).toFixed(2)},${(y1 + m[i] * h).toFixed(2)} ${(x2 - h).toFixed(2)},${(y2 - m[i + 1] * h).toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)}`;
    }
    return d;
  };

  const colorOf = (s) => s.color || PALETTE[series.indexOf(s) % PALETTE.length];

  function draw() {
    host.innerHTML = '';
    W = measure();
    // Explicit heights are a minimum, not a cap: a 1650px-wide chart at 132px
    // is unreadable, so wide charts grow up to 260px.
    const H = Math.min(260, Math.max(height || 0, autoHeight(W)));
    chartH = H;
    const hasRight = series.some(s => s.axis === 'right' && !hidden.has(s.name));
    const padL = 54, padR = hasRight ? 56 : 16, padT = 14, padB = 28;
    const iw = Math.max(10, W - padL - padR), ih = Math.max(10, H - padT - padB);
    // Trailing empty buckets were drawn as a cliff to zero (and made the legend
    // read "0"). Drop trailing zeros when the series actually has data.
    const trimmed = series.map(s => {
      const pts = (s.points || []).slice();
      if (!pts.some(p => p[1] > 0)) return s;
      let end = pts.length;
      while (end > 1 && !(pts[end - 1][1] > 0)) end--;
      return end === pts.length ? s : { ...s, points: pts.slice(0, end) };
    });
    const visible = trimmed.filter(s => !hidden.has(s.name) && (s.points || []).length);
    const allPts = visible.flatMap(s => s.points);
    if (!allPts.length) {
      host.appendChild(el('div', { class: 'chart-empty' }, el('span', {}, '该时间段没有数据'), el('span', { class: 'sub' }, '试试扩大时间范围')));
      if (showLegend && trimmed.length) host.appendChild(legend(trimmed));
      return;
    }
    const xs = allPts.map(p => p[0]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs) || x0 + 1;
    // Dual axis: money and tokens (or rates) rarely share a scale; drawing both
    // on one axis flattens one of them into a straight line.
    const leftPts = visible.filter(s => s.axis !== 'right').flatMap(s => s.points);
    const rightPts = visible.filter(s => s.axis === 'right').flatMap(s => s.points);
    const dataMaxL = Math.max(1, ...leftPts.map(p => p[1]), ...(band ? band.map(b => b[2]) : [0]));
    const dataMaxR = Math.max(1, ...rightPts.map(p => p[1]));
    let ticks = niceTicks(yMin, niceMax(dataMaxL * 1.08), 4);
    // Counts are integers: fractional ticks (0.5, 1.5) read as nonsense.
    if (dataMaxL <= 6) {
      ticks = [];
      for (let v = 0; v <= Math.ceil(dataMaxL); v++) ticks.push(v);
    }
    const yMax = yCap || Math.max(ticks[ticks.length - 1] || dataMaxL, dataMaxL) || 1;
    if (yCap) ticks = niceTicks(yMin, yCap, 4).filter(v => v <= yCap);
    let ticksR = hasRight ? niceTicks(0, niceMax(dataMaxR * 1.08), 4) : [];
    if (hasRight && dataMaxR <= 6) {
      ticksR = [];
      for (let v = 0; v <= Math.ceil(dataMaxR); v++) ticksR.push(v);
    }
    const yMaxR = ticksR.length ? Math.max(ticksR[ticksR.length - 1], dataMaxR) : 1;
    const sx = (x) => padL + (x1 === x0 ? iw / 2 : ((x - x0) / (x1 - x0)) * iw);
    const sy = (y) => padT + ih - ((y - yMin) / Math.max(1e-9, yMax - yMin)) * ih;
    const syR = (y) => padT + ih - (y / Math.max(1e-9, yMaxR)) * ih;

    const root = svg('svg', { class: 'chart', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img' });
    const defs = svg('defs', {});
    visible.forEach((s, i) => {
      const c = colorOf(s);
      const g = svg('linearGradient', { id: `grad-${host.dataset.id || (host.dataset.id = 'g' + Math.random().toString(36).slice(2))}-${i}`, x1: '0', y1: '0', x2: '0', y2: '1' });
      g.appendChild(svg('stop', { offset: '0%', 'stop-color': c, 'stop-opacity': '0.32' }));
      g.appendChild(svg('stop', { offset: '100%', 'stop-color': c, 'stop-opacity': '0.02' }));
      defs.appendChild(g);
      s.__grad = g.getAttribute('id');
    });
    root.appendChild(defs);

    // grid + y ticks
    for (const t of ticks) {
      const y = sy(t);
      root.appendChild(svg('line', { class: 'grid', x1: padL, x2: W - padR, y1: y, y2: y }));
      root.appendChild(svg('text', { class: 'axis', x: padL - 9, y: y + 3.5, 'text-anchor': 'end' }, yFmt(t)));
    }
    // right axis (only for series explicitly marked axis: 'right')
    if (hasRight) {
      for (const t of ticksR) {
        const y = syR(t);
        root.appendChild(svg('text', { class: 'axis axis-right', x: W - padR + 9, y: y + 3.5, 'text-anchor': 'start' }, yFmt(t)));
      }
    }

    // x ticks aligned to the data range; fewer labels when the chart is narrow
    const maxLabels = Math.max(2, Math.floor(iw / 150));
    const steps = xIsTime ? Math.min(xLabels, maxLabels) : Math.min(xLabels, visible[0].points.length - 1 || 1);
    for (let i = 0; i <= steps; i++) {
      const x = padL + (iw / Math.max(1, steps)) * i;
      const val = x0 + ((x1 - x0) / Math.max(1, steps)) * i;
      root.appendChild(svg('line', { class: 'grid grid-v', x1: x, x2: x, y1: padT, y2: padT + ih, opacity: i === 0 ? 0 : 0.35 }));
      const span = x1 - x0;
      const fmtTime = (t) => {
        const d = new Date(t);
        return span > 2 * 3600_000
          ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
          : d.toLocaleTimeString('zh-CN', { hour12: false });
      };
      root.appendChild(svg('text', {
        class: 'axis', x, y: H - 8, 'text-anchor': i === 0 ? 'start' : i === steps ? 'end' : 'middle',
      }, xIsTime ? fmtTime(val) : num(val)));
    }

    if (unit) {
      // top-right: top-left collides with the first y tick
      root.appendChild(svg('text', { class: 'axis unit-label', x: W - padR, y: padT - 6, 'text-anchor': 'end' }, unit));
    }

    // learned band (baseline ± range) behind the series
    if (band && band.length > 1) {
      const hi = band.map(([x, , h]) => `${sx(x).toFixed(1)},${sy(h).toFixed(1)}`);
      const lo = band.slice().reverse().map(([x, l]) => `${sx(x).toFixed(1)},${sy(l).toFixed(1)}`);
      root.appendChild(svg('path', {
        class: 'band', d: `M ${hi.join(' L ')} L ${lo.join(' L ')} Z`,
      }));
    }

    // series: fill only the leading series so overlapping percentiles stay legible
    visible.forEach((s, vi) => {
      const c = colorOf(s);
      const yScale = s.axis === 'right' ? syR : sy;
      const pts = s.points.map(p => [sx(p[0]), yScale(p[1])]);
      const d = smooth ? smoothPath(pts) : pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
      const dim = highlight && highlight !== s.name;
      // Per-series override lets the context series carry the fill while the
      // headline series stays a clean line (evals: pass rate over volume).
      const wantFill = s.area !== undefined ? s.area : (area && vi === 0);
      if (wantFill && fillToZero) {
        const zeroY = padT + ih;
        root.appendChild(svg('path', {
          d: `${d} L${pts[pts.length - 1][0].toFixed(1)},${zeroY} L${pts[0][0].toFixed(1)},${zeroY} Z`,
          fill: `url(#${s.__grad})`, stroke: 'none', opacity: dim ? 0.25 : 1,
        }));
      }
      root.appendChild(svg('path', {
        d, fill: 'none', stroke: c, 'stroke-width': highlight === s.name ? 2.6 : 1.9,
        'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: dim ? 0.3 : 1,
      }));
    });

    // horizontal reference lines (alert threshold)
    for (const hl of hlines) {
      if (hl == null || hl.y == null) continue;
      const y = sy(hl.y);
      if (y < padT - 2 || y > padT + ih + 2) continue;
      root.appendChild(svg('line', {
        class: 'href', x1: padL, x2: W - padR, y1: y, y2: y,
        stroke: hl.color || 'var(--chart-3)', 'stroke-dasharray': '5 4', 'stroke-width': 1.2,
      }));
      root.appendChild(svg('text', {
        class: 'axis', x: padL + 4, y: y - 4, 'text-anchor': 'start', fill: hl.color || 'var(--chart-3)',
      }, hl.label || String(hl.y)));
    }

    // horizontal reference lines (alert threshold)
    for (const hl of hlines) {
      if (hl == null || hl.y == null) continue;
      const y = sy(hl.y);
      if (y < padT - 2 || y > padT + ih + 2) continue;
      root.appendChild(svg('line', {
        class: 'href', x1: padL, x2: W - padR, y1: y, y2: y,
        stroke: hl.color || '#f5a524', 'stroke-dasharray': '5 4', 'stroke-width': 1.2,
      }));
      root.appendChild(svg('text', {
        class: 'axis', x: W - padR - 4, y: y - 4, 'text-anchor': 'end', fill: hl.color || '#f5a524',
      }, hl.label || String(hl.y)));
    }

    // horizontal reference lines (alert threshold)
    for (const hl of hlines) {
      if (hl == null || hl.y == null) continue;
      const y = sy(hl.y);
      if (y < padT - 2 || y > padT + ih + 2) continue;
      root.appendChild(svg('line', {
        class: 'href', x1: padL, x2: W - padR, y1: y, y2: y,
        stroke: hl.color || '#f5a524', 'stroke-dasharray': '5 4', 'stroke-width': 1.2,
      }));
      root.appendChild(svg('text', {
        class: 'axis', x: W - padR - 4, y: y - 4, 'text-anchor': 'end', fill: hl.color || '#f5a524',
      }, hl.label || String(hl.y)));
    }

    // horizontal reference lines (alert threshold)
    for (const hl of hlines) {
      if (hl == null || hl.y == null) continue;
      const y = sy(hl.y);
      if (y < padT - 2 || y > padT + ih + 2) continue;
      root.appendChild(svg('line', {
        class: 'href', x1: padL, x2: W - padR, y1: y, y2: y,
        stroke: hl.color || '#f5a524', 'stroke-dasharray': '5 4', 'stroke-width': 1.2,
      }));
      root.appendChild(svg('text', {
        class: 'axis', x: W - padR - 4, y: y - 4, 'text-anchor': 'end', fill: hl.color || '#f5a524',
      }, hl.label || String(hl.y)));
    }

    // markers (problem start / recovery)
    for (const m of markers) {
      if (!m || m.ts == null) continue;
      const x = sx(m.ts);
      if (x < padL || x > W - padR) continue;
      root.appendChild(svg('line', { class: 'marker', x1: x, x2: x, y1: padT, y2: padT + ih }));
      if (m.label) {
        root.appendChild(svg('text', { class: 'marker-label', x: x + 4, y: padT + 9 }, m.label));
      }
    }

    // hover: crosshair + focus dots + tooltip (one hit surface, not per-point)
    const cross = svg('line', { class: 'cross', x1: 0, x2: 0, y1: padT, y2: padT + ih, opacity: 0 });
    root.appendChild(cross);
    const dots = visible.map((s) => {
      const c = svg('circle', { class: 'focus-dot', r: 3.2, fill: colorOf(s), stroke: '#0d1117', 'stroke-width': 1.4, opacity: 0 });
      root.appendChild(c);
      return c;
    });
    const brush = svg('rect', { class: 'brush-rect', x: 0, y: padT, width: 0, height: ih, opacity: 0 });
    root.appendChild(brush);
    const hit = svg('rect', { x: padL, y: padT, width: iw, height: ih, fill: 'transparent' });
    hit.addEventListener('pointermove', (e) => {
      const rect = root.getBoundingClientRect();
      const px = (e.clientX - rect.left) * (W / rect.width);
      const t = x0 + ((px - padL) / iw) * (x1 - x0);
      let best = null, bestD = Infinity;
      for (const s of visible) {
        for (const p of s.points) {
          const d2 = Math.abs(p[0] - t);
          if (d2 < bestD) { bestD = d2; best = p[0]; }
        }
      }
      if (best == null) return;
      const bx = sx(best);
      cross.setAttribute('x1', bx); cross.setAttribute('x2', bx); cross.setAttribute('opacity', 1);
      const rows = visible.map((s, i) => {
        let val = null;
        for (const p of s.points) if (p[0] === best) val = p[1];
        if (val == null) { dots[i].setAttribute('opacity', 0); return null; }
        dots[i].setAttribute('cx', bx);
        dots[i].setAttribute('cy', s.axis === 'right' ? syR(val) : sy(val));
        dots[i].setAttribute('opacity', 1);
        return `<div class="tip-row"><i style="background:${colorOf(s)}"></i><span>${s.name}</span><b>${yFmt(val)}</b></div>`;
      }).filter(Boolean).join('');
      showTip(e, `<div class="tip-time">${xIsTime ? timeShort(best) : best}</div>${rows}`);
      hoverX = best;
    });
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('opacity', 0);
      dots.forEach(d => d.setAttribute('opacity', 0));
      hideTip();
    });
    // Drag to select a time range (Datadog brush): the caller narrows the
    // global window instead of making the user re-pick dates.
    let dragFrom = null;
    const pxToTime = (px) => x0 + ((px - padL) / iw) * (x1 - x0);
    const evX = (e) => {
      const rect = root.getBoundingClientRect();
      return Math.min(W - padR, Math.max(padL, (e.clientX - rect.left) * (W / rect.width)));
    };
    if (onBrush) {
      hit.style.cursor = 'crosshair';
      hit.addEventListener('pointerdown', (e) => {
        dragFrom = evX(e);
        brush.setAttribute('x', dragFrom);
        brush.setAttribute('width', 0);
        brush.setAttribute('opacity', 1);
        hit.setPointerCapture?.(e.pointerId);
      });
      hit.addEventListener('pointermove', (e) => {
        if (dragFrom == null) return;
        const x = evX(e);
        brush.setAttribute('x', Math.min(dragFrom, x));
        brush.setAttribute('width', Math.abs(x - dragFrom));
      });
      const finish = (e) => {
        if (dragFrom == null) return;
        const x = evX(e);
        const a = Math.min(dragFrom, x), b = Math.max(dragFrom, x);
        dragFrom = null;
        brush.setAttribute('opacity', 0);
        if (b - a > 10) {
          onBrush(Math.round(pxToTime(a)), Math.round(pxToTime(b)));
        }
      };
      hit.addEventListener('pointerup', finish);
      hit.addEventListener('pointercancel', finish);
    }
    if (onSelect) {
      hit.addEventListener('click', () => {
        if (hoverX != null && !onBrush) onSelect(hoverX, null);
      });
    }
    root.appendChild(hit);

    host.appendChild(root);
    if (showLegend) host.appendChild(legend(trimmed));
  }

  // One persistent legend node. It used to be rebuilt by every draw(), and
  // pointerenter triggered a draw() — so hovering replaced the very button the
  // cursor was on and clicks were swallowed. Now the items are created once and
  // only their value/off state is refreshed in place.
  let legendEl = null;
  function legend(src) {
    const list = src || series;
    if (!legendEl) {
      legendEl = el('div', { class: 'legend chart-legend' });
      legendEl.addEventListener('click', (e) => {
        const btn = e.target.closest('.legend-item');
        if (!btn || !btn.dataset.name) return;
        const name = btn.dataset.name;
        if (hidden.has(name)) hidden.delete(name); else hidden.add(name);
        draw();
      });
      legendEl.addEventListener('pointerover', (e) => {
        const btn = e.target.closest('.legend-item');
        if (!btn || btn.dataset.name === highlight) return;
        highlight = btn.dataset.name || null;
        draw();
      });
      legendEl.addEventListener('pointerleave', () => {
        if (highlight) { highlight = null; draw(); }
      });
    }
    const sig = list.map(s => s.name).join('|');
    if (legendEl.dataset.sig !== sig) {
      legendEl.innerHTML = '';
      legendEl.dataset.sig = sig;
      list.forEach((s, i) => {
        legendEl.appendChild(el('button', {
          class: 'legend-item', 'data-name': s.name, title: '点击显示/隐藏',
        },
          el('i', { style: { background: s.color || PALETTE[i % PALETTE.length] } }),
          el('span', { class: 'legend-name' }, s.name),
          el('b', { class: 'legend-val' }, '')));
      });
    }
    const items = legendEl.querySelectorAll('.legend-item');
    list.forEach((s, i) => {
      const item = items[i];
      if (!item) return;
      item.classList.toggle('off', hidden.has(s.name));
      const pts = s.points || [];
      const last = pts.length ? pts[pts.length - 1][1] : null;
      const v = item.querySelector('.legend-val');
      if (v) v.textContent = last != null ? yFmt(last) : '';
    });
    return legendEl;
  }

  draw();
  let raf = 0;
  const ro = new ResizeObserver(() => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { if (Math.abs(measure() - W) > 4) draw(); });
  });
  ro.observe(host);
  return host;
}

// Log-scale duration histogram (Datadog trace explorer): drag across buckets to
// filter by latency instead of guessing a threshold.
export function durationHistogram({ buckets = [], height = 64, onSelect } = {}) {
  const host = el('div', { class: 'dur-hist' });
  let sel = null;
  let expanded = null; // null = auto (collapse a sparse distribution)
  const label = (ms) => {
    if (ms >= 1e9) return '∞';
    if (ms >= 60000) return Math.round(ms / 60000) + 'm';
    if (ms >= 1000) return (ms / 1000) + 's';
    return Math.round(ms) + 'ms';
  };
  const draw = () => {
    host.innerHTML = '';
    const nonEmpty = buckets.filter(b => b.count > 0);
    if (!nonEmpty.length) {
      host.appendChild(el('div', { class: 'dh-compact' }, el('span', { class: 'sub' }, '延迟分布：当前条件下没有数据')));
      return;
    }
    // A concentrated distribution renders as 1-3 lonely bars: collapse it into
    // one readable line instead of a mostly-empty chart.
    // A concentrated distribution (a few buckets, most of the axis empty) reads
    // better as one summary line with an "expand" affordance than as slivers.
    if (expanded === null) {
      const firstI = buckets.findIndex(b => b.count > 0);
      let lastI = buckets.length - 1;
      while (lastI > firstI && !(buckets[lastI] || {}).count) lastI--;
      const span = lastI - firstI + 1;
      expanded = !(nonEmpty.length <= 6 && span < buckets.length * 0.7);
    }
    if (!expanded && nonEmpty.length <= 6 && nonEmpty.length > 0) {
      const total = nonEmpty.reduce((a, b) => a + b.count, 0);
      const errs = nonEmpty.reduce((a, b) => a + b.errors, 0);
      const top = nonEmpty.slice().sort((a, b) => b.count - a.count)[0];
      host.appendChild(el('div', { class: 'dh-compact' },
        el('span', { class: 'sub' }, '延迟分布'),
        el('b', {}, `${label(top.from_ms)} – ${label(top.to_ms)}`),
        el('span', { class: 'sub' }, `${total.toLocaleString()} 条 · 错误 ${Math.round(errs / Math.max(1, total) * 100)}%`),
        el('button', {
          class: 'btn ghost small', onclick: () => { expanded = true; draw(); },
        }, '展开分布')));
      return;
    }
    {
      const total = nonEmpty.reduce((a, b) => a + b.count, 0);
      const errs = nonEmpty.reduce((a, b) => a + b.errors, 0);
      const top = nonEmpty.slice().sort((a, b) => b.count - a.count)[0];
      host.appendChild(el('div', { class: 'dh-summary' },
        el('span', { class: 'sub' }, '延迟分布'),
        el('b', {}, `${label(top.from_ms)} – ${label(top.to_ms)}`),
        el('span', { class: 'sub' }, `${total.toLocaleString()} 条 · 错误 ${Math.round(errs / Math.max(1, total) * 100)}%`),
        el('span', { class: 'sub dh-hint' }, '拖动选择区间可筛选')));
    }
    const W = Math.max(320, host.clientWidth || 640), H = height;
    const padL = 6, padR = 6, padT = 6, padB = 18;
    const iw = W - padL - padR, ih = H - padT - padB;
    // Trim empty buckets at both ends: a concentrated distribution otherwise
    // draws three bars lost in a mostly-empty 0ms–7m axis.
    const firstIdx = buckets.findIndex(b => b.count > 0);
    let lastIdx = buckets.length - 1;
    while (lastIdx > firstIdx && !(buckets[lastIdx] || {}).count) lastIdx--;
    // Keep one bucket of headroom on each side for context, but no more: a
    // distribution confined to 3.2s-6.4s used to render as slivers lost in a
    // mostly blank 50ms-12.8s axis.
    const shown = buckets.slice(Math.max(0, firstIdx - 1), Math.min(buckets.length, lastIdx + 2));
    // sqrt scale: one dominant bucket would otherwise flatten every other bar
    // into an invisible sliver.
    const max = Math.sqrt(Math.max(1, ...shown.map(b => b.count)));
    const bw = iw / Math.max(1, shown.length);
    const root = svg('svg', { class: 'chart', width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    shown.forEach((b, i) => {
      const h = (Math.sqrt(b.count) / max) * ih;
      const x = padL + i * bw + 1;
      const w = Math.max(2, bw - 2);
      const errH = b.count ? (b.errors / b.count) * h : 0;
      const on = sel && i >= sel[0] && i <= sel[1];
      root.appendChild(svg('rect', {
        x, y: padT + ih - h, width: w, height: b.count ? Math.max(3, h - errH) : 0.5,
        fill: on ? 'var(--chart-1)' : 'var(--chart-6)', rx: 2, class: 'dh-ok',
      }));
      if (errH > 0.5) {
        root.appendChild(svg('rect', {
          x, y: padT + ih - errH, width: w, height: errH, fill: on ? '#ff6b73' : 'var(--danger-text)', rx: 2,
        }));
      }
      const t = svg('title', {}, `${label(b.from_ms)} – ${label(b.to_ms)}：${b.count} 条，${b.errors} 错误`);
      root.appendChild(t);
    });
    // x labels on decade-ish boundaries
    [0, Math.floor(shown.length / 3), Math.floor((2 * shown.length) / 3), shown.length - 1].forEach((i) => {
      const b = shown[i];
      if (!b) return;
      root.appendChild(svg('text', {
        class: 'axis', x: padL + i * bw + bw / 2, y: H - 5, 'text-anchor': i === 0 ? 'start' : 'middle',
      }, label(b.from_ms)));
    });
    const hit = svg('rect', { x: padL, y: padT, width: iw, height: ih, fill: 'transparent' });
    let dragFrom = null;
    const idxAt = (e) => {
      const r = root.getBoundingClientRect();
      const px = (e.clientX - r.left) * (W / r.width);
      return Math.max(0, Math.min(shown.length - 1, Math.floor((px - padL) / bw)));
    };
    hit.addEventListener('pointerdown', (e) => {
      dragFrom = idxAt(e);
      sel = [dragFrom, dragFrom];
      draw();
    });
    hit.addEventListener('pointermove', (e) => {
      if (dragFrom == null) return;
      const i = idxAt(e);
      sel = [Math.min(dragFrom, i), Math.max(dragFrom, i)];
      draw();
    });
    const finish = () => {
      if (dragFrom == null) return;
      const [a, b] = sel;
      dragFrom = null;
      const from = shown[a].from_ms, to = shown[b].to_ms;
      if (onSelect) onSelect(from, to);
    };
    hit.addEventListener('pointerup', finish);
    hit.addEventListener('pointercancel', finish);
    if (shown.length) root.appendChild(hit);
    host.appendChild(root);
    host.appendChild(el('div', { class: 'dh-legend' },
      el('span', {}, el('i', { style: { background: 'var(--chart-6)' } }), '正常'),
      el('span', {}, el('i', { style: { background: 'var(--danger-text)' } }), '错误'),
      el('span', { class: 'sub' }, '拖动选择延迟区间')));
  };
  // Redraw on width change only: the observer used to fire for every layout
  // tick (including the ones draw() itself causes) and the chart was rendered
  // at a stale width, so bars and axis labels came out mis-scaled.
  let lastW = 0;
  const redrawIfResized = () => {
    const w = host.clientWidth;
    if (w && Math.abs(w - lastW) > 8) {
      lastW = w;
      draw();
    }
  };
  lastW = host.clientWidth;
  draw();
  new ResizeObserver(redrawIfResized).observe(host);
  requestAnimationFrame(redrawIfResized);
  return host;
}

export function barChart({ items = [], height = 170, valueFmt = num, horizontal = false, onClick }) {
  if (!items.length) return el('div', { class: 'chart-empty' }, '无数据');
  if (horizontal) {
    const max = Math.max(...items.map(i => i.value), 1);
    return el('div', { class: 'hbars' }, ...items.map((it, i) => {
      const row = el('div', { class: 'hbar' + (onClick ? ' clickable' : '') },
        el('div', { class: 'clip hbar-label', title: it.label }, it.label),
        el('div', { class: 'hbar-track' },
          el('div', { class: 'hbar-fill', style: { width: Math.max(2, it.value / max * 100) + '%', background: it.color || PALETTE[i % PALETTE.length] } })),
        el('div', { class: 'mono hbar-val nowrap' }, valueFmt(it.value, it)));
      if (onClick) row.addEventListener('click', () => onClick(it));
      return row;
    }));
  }
  const host = el('div', { class: 'chart-host' });
  const W = () => Math.max(260, host.clientWidth || 640);
  const draw = () => {
    host.innerHTML = '';
    const nonEmpty = buckets.filter(b => b.count > 0);
    if (!nonEmpty.length) {
      host.appendChild(el('div', { class: 'dh-compact' }, el('span', { class: 'sub' }, '延迟分布：当前条件下没有数据')));
      return;
    }
    // A concentrated distribution renders as 1-3 lonely bars: collapse it into
    // one readable line instead of a mostly-empty chart.
    if (!expanded && nonEmpty.length <= 6 && nonEmpty.length > 0) {
      const total = nonEmpty.reduce((a, b) => a + b.count, 0);
      const errs = nonEmpty.reduce((a, b) => a + b.errors, 0);
      const top = nonEmpty.slice().sort((a, b) => b.count - a.count)[0];
      host.appendChild(el('div', { class: 'dh-compact' },
        el('span', { class: 'sub' }, '延迟分布'),
        el('b', {}, `${label(top.from_ms)} – ${label(top.to_ms)}`),
        el('span', { class: 'sub' }, `${total.toLocaleString()} 条 · 错误 ${Math.round(errs / Math.max(1, total) * 100)}%`),
        el('button', {
          class: 'btn ghost small', onclick: () => { expanded = true; draw(); },
        }, '展开分布')));
      return;
    }
    const w = W(), H = height, padL = 52, padR = 12, padT = 12, padB = 30;
    const iw = w - padL - padR, ih = H - padT - padB;
    const max = niceMax(Math.max(...items.map(i => i.value), 1) * 1.05);
    const root = svg('svg', { class: 'chart', width: w, height: H, viewBox: `0 0 ${w} ${H}` });
    for (let i = 0; i <= 4; i++) {
      const y = padT + (ih / 4) * i;
      root.appendChild(svg('line', { class: 'grid', x1: padL, x2: w - padR, y1: y, y2: y }));
      root.appendChild(svg('text', { class: 'axis', x: padL - 9, y: y + 3.5, 'text-anchor': 'end' }, valueFmt(max - (max / 4) * i)));
    }
    const bw = iw / items.length;
    items.forEach((it, i) => {
      const h = Math.max(1, (it.value / max) * ih);
      const x = padL + i * bw + bw * 0.22;
      const barW = Math.max(3, bw * 0.56);
      const color = it.color || PALETTE[i % PALETTE.length];
      const g = svg('rect', { x, y: padT + ih - h, width: barW, height: h, rx: 3, fill: color, opacity: '0.85', class: onClick ? 'bar-clickable' : '' });
      const title = svg('title', {}, `${it.label} · ${valueFmt(it.value)}`);
      g.appendChild(title);
      if (onClick) g.addEventListener('click', () => onClick(it));
      root.appendChild(g);
      const label = String(it.label || '');
      root.appendChild(svg('text', {
        class: 'axis', x: x + barW / 2, y: H - 10, 'text-anchor': 'middle',
      }, label.length > 10 ? label.slice(0, 9) + '…' : label));
    });
    host.appendChild(root);
  };
  draw();
  const ro = new ResizeObserver(() => draw());
  ro.observe(host);
  return host;
}

export function donut({ items, size = 150, thickness = 18, onClick }) {
  const total = items.reduce((a, b) => a + b.value, 0) || 1;
  const r = size / 2 - thickness / 2 - 2, c = size / 2;
  const root = svg('svg', { class: 'chart', viewBox: `0 0 ${size} ${size}`, style: `max-width:${size}px` });
  let acc = 0;
  const circ = 2 * Math.PI * r;
  items.forEach((it, i) => {
    const frac = it.value / total;
    const dash = frac * circ;
    const seg = svg('circle', {
      cx: c, cy: c, r, fill: 'none', stroke: it.color || PALETTE[i % PALETTE.length],
      'stroke-width': thickness, 'stroke-dasharray': `${dash} ${circ - dash}`,
      'stroke-dashoffset': -acc * circ, transform: `rotate(-90 ${c} ${c})`, opacity: 0.92,
      style: onClick ? 'cursor:pointer' : ''
    });
    if (onClick) seg.addEventListener('click', () => onClick(it));
    root.appendChild(seg);
    acc += frac;
  });
  root.appendChild(svg('text', { x: c, y: c + 4, 'text-anchor': 'middle', style: 'font-size:15px;fill:var(--text)' }, num(total)));
  return el('div', { style: { display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' } },
    root,
    el('div', { class: 'legend', style: { flexDirection: 'column', gap: '4px' } },
      ...items.slice(0, 8).map((it, i) => el('span', { class: 'legend-item' },
        el('i', { style: { background: it.color || PALETTE[i % PALETTE.length] } }),
        `${it.label} · ${pct(it.value / total * 100)}`))));
}

// Brushable histogram: drag to select a time window (Datadog-style zoom).
export function histogram(points, { height = 54, onSelect, onBrush, color = '#8b5cf6' } = {}) {
  if (!points.length) return el('div', { class: 'empty' }, '无数据');
  const W = 1000, H = height, n = points.length;
  const max = Math.max(...points.map(p => p.count), 1);
  const bw = W / n;
  const root = svg('svg', { class: 'chart hist', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', style: `height:${height}px` });
  let selStart = null, selRect = null;

  const barW = Math.min(Math.max(3, bw * 0.62), 120);
  points.forEach((p, i) => {
    const h = Math.max(1, (p.count / max) * (H - 14));
    const ratio = p.count ? p.errors / p.count : 0;
    const fill = ratio >= 0.2 ? 'var(--red)' : ratio >= 0.05 ? 'var(--chart-3)' : color;
    const x0 = i * bw + (bw - barW) / 2;
    const r = svg('rect', { x: x0, y: H - 12 - h, width: barW, height: h, fill, opacity: 0.8, rx: 2 });
    r.addEventListener('mousemove', (e) => showTip(e, `${timeShort(p.ts_ms)}<br>${num(p.count)} spans · ${num(p.errors)} errors`));
    r.addEventListener('mouseleave', hideTip);
    r.addEventListener('click', () => onSelect && onSelect(p));
    root.appendChild(r);
  });

  if (onBrush) {
    const overlay = svg('rect', { x: 0, y: 0, width: W, height: H, fill: 'transparent', style: 'cursor:crosshair' });
    overlay.addEventListener('mousedown', (e) => {
      const rect = root.getBoundingClientRect();
      selStart = Math.max(0, Math.min(W, (e.clientX - rect.left) / rect.width * W));
      selRect = svg('rect', { x: selStart, y: 0, width: 0, height: H, fill: 'rgba(139,92,246,.25)', stroke: '#8b5cf6' });
      root.appendChild(selRect);
    });
    overlay.addEventListener('mousemove', (e) => {
      if (selStart == null || !selRect) return;
      const rect = root.getBoundingClientRect();
      const cur = Math.max(0, Math.min(W, (e.clientX - rect.left) / rect.width * W));
      const x = Math.min(selStart, cur);
      selRect.setAttribute('x', x);
      selRect.setAttribute('width', Math.abs(cur - selStart));
    });
    overlay.addEventListener('mouseup', () => {
      if (selStart == null || !selRect) return;
      const x = parseFloat(selRect.getAttribute('x'));
      const w = parseFloat(selRect.getAttribute('width'));
      selStart = null;
      selRect.remove(); selRect = null;
      if (w < 4) return;
      const i0 = Math.floor(x / bw), i1 = Math.min(n - 1, Math.ceil((x + w) / bw));
      if (points[i0] && points[i1]) onBrush(points[i0].ts_ms, points[i1].ts_ms);
    });
    root.appendChild(overlay);
  }
  // x axis: only first / last, HH:MM (avoids overlapping labels)
  const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const idxs = n > 6 ? [0, Math.floor(n / 2), n - 1] : [0, n - 1];
  idxs.forEach((idx) => {
    if (!points[idx]) return;
    root.appendChild(svg('text', {
      x: Math.min(W - 30, Math.max(2, idx * bw + bw / 2)), y: H - 2,
      'text-anchor': idx === 0 ? 'start' : idx === n - 1 ? 'end' : 'middle',
    }, hhmm(points[idx].ts_ms)));
  });
  return root;
}

// Tiny sparkline for KPI tiles.
export function sparkline(points, { height = 26, color = '#8b5cf6' } = {}) {
  if (!points || points.length < 2) return el('div', { class: 'kpi-spark' });
  const W = 160, H = height, n = points.length;
  const ys = points.map(p => p[1]);
  const max = Math.max(...ys, 1), min = Math.min(...ys, 0);
  const sx = i => (i / (n - 1)) * W;
  const sy = v => H - 2 - ((v - min) / Math.max(1, max - min)) * (H - 4);
  const d = points.map((p, i) => (i === 0 ? 'M' : 'L') + sx(i).toFixed(1) + ',' + sy(p[1]).toFixed(1)).join(' ');
  const area = `M0,${H} ` + points.map((p, i) => `L${sx(i).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ') + ` L${W},${H} Z`;
  const root = svg('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', style: `height:${height}px` });
  root.appendChild(svg('path', { d: area, fill: color, opacity: '0.12' }));
  root.appendChild(svg('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.4 }));
  return root;
}

export function kindColor(kind) {
  return ({ llm: '#a78bfa', tool: '#38bdf8', retriever: '#22d3ee', agent: '#818cf8', chain: '#64748b', embedding: '#f472b6' })[kind] || '#94a3b8';
}

// Interactive waterfall: collapsible tree, zoom window, in-trace search,
// critical-path outline and bottleneck marker.
export function waterfall({
  spans, selfTime, criticalPathMs, bottleneck, onSelect,
  collapsed = new Set(), onToggle, zoom = null, search = '', selectedId = '', rootCause = new Set(),
  flat = false, onZoom = null, onRange = null,
}) {
  if (!spans.length) return el('div', { class: 'empty' }, '无 span');
  const byId = new Map(spans.map(s => [s.span_id, s]));
  const children = new Map();
  for (const s of spans) {
    const list = children.get(s.parent_span_id) || [];
    list.push(s);
    children.set(s.parent_span_id, list);
  }
  // depth + visibility respecting collapsed nodes. Flat mode ("时间线") drops
  // the tree and orders strictly by start time — the quickest read of "what
  // blocked the request" when nesting is deep.
  const depth = new Map(), visible = [];
  const walk = (s, d) => {
    depth.set(s.span_id, d);
    visible.push(s);
    if (flat || collapsed.has(s.span_id)) return;
    for (const c of (children.get(s.span_id) || [])) walk(c, d + 1);
  };
  if (flat) {
    for (const s of [...spans].sort((a, b) => a.start_ms - b.start_ms || (b.duration_ms - a.duration_ms))) {
      depth.set(s.span_id, 0);
      visible.push(s);
    }
  } else {
    for (const s of spans) if (!byId.has(s.parent_span_id)) walk(s, 0);
  }

  const t0 = zoom ? zoom[0] : Math.min(...spans.map(s => s.start_ms));
  const t1 = zoom ? zoom[1] : Math.max(...spans.map(s => s.end_ms));
  const total = Math.max(1, t1 - t0);
  const q = search.toLowerCase();
  const offLabel = (v) => v >= 10000 ? (v / 1000).toFixed(0) + 's'
    : v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms';

  const wrap = el('div', { class: 'wf' });
  wrap.appendChild(el('div', { class: 'wf-head' },
    el('div', {}, 'Span'),
    el('div', {}, `${timeShort(t0)} → ${timeShort(t1)} · 关键路径 ${fmtMs(criticalPathMs)}`),
    el('div', { style: { textAlign: 'right' } }, '耗时')));
  wrap.appendChild(el('div', { class: 'wf-legend' },
    ...['llm', 'tool', 'agent', 'chain', 'retriever'].map(k => el('span', {}, el('i', { style: { background: kindColor(k) } }), k)),
    el('span', {}, el('i', { style: { background: 'transparent', border: '1px solid #f5a524' } }), '关键路径'),
    el('span', {}, el('i', { style: { background: 'var(--red)' } }), '瓶颈'),
    el('span', {}, el('i', { style: { background: 'transparent', border: '1px solid #f2545b' } }), '根因候选'),
    el('span', { class: 'dim', style: { marginLeft: 'auto' } }, '拖选放大 · Ctrl/⌘ + 滚轮缩放')));

  // Time ruler: the axis is the only way to answer "at what second did this
  // span start" — the bars alone are unreadable for narrow spans.
  wrap.appendChild(el('div', { class: 'wf-axis' },
    el('div', { class: 'wf-axis-label' }, '时间轴'),
    el('div', { class: 'wf-axis-track' },
      ...[0, 25, 50, 75, 100].map(p => el('span', {
        class: 'wf-tick' + (p === 0 ? ' first' : p === 100 ? ' last' : ''),
        style: { left: p + '%' },
      }, '+' + offLabel(total * p / 100)))),
    el('div', {})));

  let suppressClick = false;
  let drag = null;
  for (const s of visible) {
    const l = Math.max(0, ((s.start_ms - t0) / total) * 100);
    const w = Math.max(0.4, Math.min(100 - l, (s.duration_ms / total) * 100));
    const self = selfTime?.[s.span_id] ?? s.duration_ms;
    const hasKids = !flat && (children.get(s.span_id) || []).length > 0;
    const isCollapsed = collapsed.has(s.span_id);
    const isCrit = criticalPathMs > 0 && self >= criticalPathMs * 0.35;
    const hit = q && (s.name.toLowerCase().includes(q) || (s.tool_name || '').toLowerCase().includes(q) || (s.model || '').toLowerCase().includes(q));
    const parent = byId.get(s.parent_span_id);
    const hop = parent && parent.service && s.service && parent.service !== s.service ? s.service : '';
    const tok = (s.input_tokens || 0) + (s.output_tokens || 0);

    const row = el('div', {
      class: 'wf-row' + (s.span_id === bottleneck ? ' on' : '') + (s.span_id === selectedId ? ' selected' : '') + (hit ? ' hit' : ''),
      dataset: { span: s.span_id },
    },
      el('div', { class: 'wf-name', style: { paddingLeft: (depth.get(s.span_id) * 12) + 'px' }, title: s.name },
        hasKids
          ? el('button', {
            class: 'caret', title: isCollapsed ? '展开' : '折叠',
            onclick: (e) => { e.stopPropagation(); onToggle && onToggle(s.span_id); },
          }, isCollapsed ? '▸' : '▾')
          : el('span', { class: 'caret ghost' }),
        el('span', { class: 'chip kind-' + s.kind, style: { padding: '0 5px', fontSize: '10px' } }, s.kind),
        el('span', { class: 'clip' }, s.name),
        hop ? el('span', { class: 'wf-hop', title: `跨服务调用 → ${hop}` }, '⇢ ' + hop) : null,
        isCollapsed ? el('span', { class: 'dim', style: { fontSize: '10px' } }, `+${countDesc(s.span_id, children)}`) : null,
        s.status === 'error' ? el('span', { class: 'badge error', style: { padding: '0 5px', fontSize: '10px' } }, 'ERR') : null,
        rootCause.has(s.span_id) ? el('span', {
          class: 'chip', title: '失败的叶子 span：下游没有更深的错误，通常是问题源头',
          style: { borderColor: 'var(--red)', color: 'var(--red)', fontSize: '10px', padding: '0 5px' },
        }, '根因') : null,
        s.span_id === bottleneck ? el('span', { class: 'chip', style: { borderColor: 'var(--red)', color: 'var(--red)', fontSize: '10px', padding: '0 5px' } }, '瓶颈') : null,
        tok ? el('span', { class: 'wf-meta', title: `输入 ${num(s.input_tokens)} / 输出 ${num(s.output_tokens)} token` }, `${num(tok)} tok`) : null,
        s.cost_usd > 0 ? el('span', { class: 'wf-meta' }, '$' + (s.cost_usd < 0.01 ? s.cost_usd.toFixed(4) : s.cost_usd.toFixed(3))) : null,
      ),
      el('div', { class: 'wf-bar-wrap' + (flat ? ' flat' : ''), title: `${s.name} · ${fmtMs(s.duration_ms)}${s.model ? ' · ' + s.model : ''}` },
        el('div', {
          class: 'wf-bar' + (isCrit ? ' wf-crit' : ''),
          style: { left: l + '%', width: w + '%', background: kindColor(s.kind), opacity: '0.38' },
        },
        el('div', { class: 'self', style: { width: Math.min(100, (self / Math.max(1, s.duration_ms)) * 100) + '%', background: kindColor(s.kind) } }))),
      el('div', { class: 'wf-dur' }, fmtMs(s.duration_ms)));
    row.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      onSelect && onSelect(s);
    });
    wrap.appendChild(row);
  }

  // Drag a range on any bar track to zoom into it; Ctrl/⌘ + wheel zooms around
  // the cursor. Both are what people reach for before finding the buttons.
  wrap.addEventListener('pointerdown', (e) => {
    const bw = e.target.closest && e.target.closest('.wf-bar-wrap');
    if (!bw || e.button !== 0) return;
    drag = { r: bw.getBoundingClientRect(), x0: e.clientX, box: null };
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const clamp = (x) => Math.max(drag.r.left, Math.min(drag.r.right, x));
    const a = Math.min(clamp(drag.r.left), clamp(e.clientX)), b = Math.max(clamp(drag.x0), clamp(e.clientX));
    if (!drag.box) {
      drag.box = el('div', { class: 'wf-selbox', style: { top: drag.r.top + 'px', height: (drag.r.height + 4) + 'px' } });
      document.body.appendChild(drag.box);
    }
    drag.box.style.left = a + 'px';
    drag.box.style.width = Math.max(0, b - a) + 'px';
  });
  const endDrag = (e) => {
    if (!drag) return;
    const { r, x0, box } = drag;
    drag = null;
    if (box) box.remove();
    const clamp = (x) => Math.max(r.left, Math.min(r.right, x));
    const a = Math.min(clamp(x0), clamp(e.clientX)), b = Math.max(clamp(x0), clamp(e.clientX));
    if (b - a < 6 || !onRange) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    onRange(t0 + total * ((a - r.left) / r.width), t0 + total * ((b - r.left) / r.width));
  };
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);
  if (onZoom) {
    wrap.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey || e.altKey)) return;
      e.preventDefault();
      const bw = wrap.querySelector('.wf-bar-wrap');
      if (!bw) return;
      const r = bw.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      onZoom(e.deltaY > 0 ? 1.4 : 0.7, ratio);
    }, { passive: false });
  }
  return wrap;
}

function countDesc(id, children) {
  let n = 0;
  const walk = (pid) => {
    for (const c of (children.get(pid) || [])) { n++; walk(c.span_id); }
  };
  walk(id);
  return n;
}
