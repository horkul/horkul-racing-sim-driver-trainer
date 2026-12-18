// Small canvas chart helpers shared by the drills.

export const COLORS = {
  input: '#ffb020', target: '#5ec8ff', grid: '#2a2f37', text: '#8b929c', good: '#49d17d', warn: '#ffb020', bad: '#ff5c5c',
};

// Size a canvas to its CSS box at device pixel ratio; returns ctx, w, h in CSS px.
export function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = canvas.clientHeight || 260;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

const niceStep = (span, n) => {
  const raw = span / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) || raw;
};

// Line chart in data units. series: [{ points: [[x, y]], color, width, dash }]
// bands: [{ upper: [[x, y]], lower: [[x, y]], color }] filled between the two edges.
export function lineChart(canvas, { xMax, yMin, yMax, xLabel = 's', yUnit = '', series, bands = [], note }) {
  const { ctx, w, h } = fitCanvas(canvas);
  const box = { x: 48, y: 12, w: w - 60, h: h - 40 };
  const X = (x) => box.x + (x / xMax) * box.w;
  const Y = (y) => box.y + box.h - ((y - yMin) / (yMax - yMin)) * box.h;
  ctx.font = '11px ui-monospace, Consolas, monospace';
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.grid;
  ctx.fillStyle = COLORS.text;
  const ys = niceStep(yMax - yMin, 5);
  for (let y = Math.ceil(yMin / ys) * ys; y <= yMax + 1e-9; y += ys) {
    ctx.beginPath(); ctx.moveTo(box.x, Y(y)); ctx.lineTo(box.x + box.w, Y(y)); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(`${Math.round(y)}${yUnit}`, box.x - 6, Y(y) + 4);
  }
  const xs = niceStep(xMax, 8);
  ctx.textAlign = 'center';
  for (let x = 0; x <= xMax + 1e-9; x += xs) ctx.fillText(`${+x.toFixed(2)}${xLabel}`, X(x), box.y + box.h + 16);
  ctx.textAlign = 'left';
  for (const b of bands) {
    if (!b.upper.length) continue;
    ctx.fillStyle = b.color;
    ctx.beginPath();
    b.upper.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
    [...b.lower].reverse().forEach(([x, y]) => ctx.lineTo(X(x), Y(y)));
    ctx.closePath(); ctx.fill();
  }
  for (const s of series) {
    if (!s.points.length) continue;
    ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 2; ctx.setLineDash(s.dash || []);
    ctx.beginPath();
    s.points.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  if (note) { ctx.fillStyle = COLORS.text; ctx.font = '12px system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.fillText(note, box.x + box.w, box.y + 14); }
  return { X, Y, box, ctx };
}

// Score bars, newest last.
export function scoreBars(canvas, scores) {
  const { ctx, w, h } = fitCanvas(canvas);
  const items = scores.slice(-60);
  const bw = Math.min(28, w / Math.max(20, items.length));
  items.forEach((s, i) => {
    const bh = Math.max(2, (s / 100) * (h - 6));
    ctx.fillStyle = s >= 85 ? COLORS.good : s >= 60 ? COLORS.warn : COLORS.bad;
    ctx.fillRect(i * bw + 1, h - bh, bw - 2, bh);
  });
  if (!items.length) { ctx.fillStyle = COLORS.text; ctx.font = '12px system-ui, sans-serif'; ctx.fillText('No scores yet', 4, h / 2); }
}
