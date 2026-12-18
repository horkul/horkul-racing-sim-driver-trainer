// Target curves. Pure functions of time, shared by the drills, the guide
// animation, the charts and the tests.

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---------------------------------------------------------------------------
// Steering
// ---------------------------------------------------------------------------
// Turn-in: slowest at the start, quickest as it reaches the final angle.
//   angle(t) = A * (e^(t/tau) - 1) / (e^(T/tau) - 1),  0 <= t <= T
export function turnIn(t, A, T, tau) {
  if (t <= 0) return 0;
  if (t >= T) return A;
  return (A * Math.expm1(t / tau)) / Math.expm1(T / tau);
}

// Unwind: quickest as it leaves the final angle, easing into the centre.
//   angle(t) = A * e^(-t/tau)
export function unwind(t, A, tau) {
  if (t <= 0) return A;
  return A * Math.exp(-t / tau);
}

// The unwind is counted as done at 98% of the way back: tau * ln(50).
export const unwindDuration = (tau) => tau * Math.log(50);

// The unwind into the centre in a slalom, scaled to land exactly on 0 at
// tau * ln(50), so the next turn-in starts from the centre with no jump.
export function swing(t, A, tau) {
  const D = unwindDuration(tau);
  if (t <= 0) return A;
  if (t >= D) return 0;
  return (A * (Math.exp(-t / tau) - 0.02)) / 0.98;
}

// Steering repetition parameters, with angle signed (+ right, - left).
//   { angle, T, hold, tauIn, tauOut, slalom }
// A plain repetition is turn-in, hold, unwind. A slalom does it twice, to
// angle and then to -angle, with a swing through the centre in between:
// turn-in, hold, swing to centre, turn-in the other way, hold, unwind.
// Every move is progressive: turn-ins start slow and finish quickest,
// unwinds leave quickest and ease into the centre.
// Returns moves: [{ phase, start, end, from, to, side }], side = which way
// the wheel is turned during that move (+1 right, -1 left).
export function steerTimeline(p) {
  const A = p.angle;
  const side = Math.sign(A) || 1;
  const moves = [];
  let t = 0;
  const add = (phase, len, from, to, sd) => { moves.push({ phase, start: t, end: t + len, from, to, side: sd }); t += len; };
  add('turn-in', p.T, 0, A, side);
  add('hold', p.hold, A, A, side);
  if (p.slalom) {
    add('unwind', unwindDuration(p.tauOut), A, 0, side);
    add('turn-in', p.T, 0, -A, -side);
    add('hold', p.hold, -A, -A, -side);
    add('unwind', unwindDuration(p.tauOut), -A, 0, -side);
  } else {
    add('unwind', unwindDuration(p.tauOut), A, 0, side);
  }
  const lastHold = moves.filter((m) => m.phase === 'hold').pop();
  return { turnInEnd: moves[0].end, holdEnd: lastHold.end, end: t, moves };
}

export function steerTarget(t, p) {
  if (t < 0) return { angle: 0, phase: 'before', side: Math.sign(p.angle) || 1 };
  const { moves } = steerTimeline(p);
  const last = moves.length - 1;
  for (let i = 0; i <= last; i++) {
    const m = moves[i];
    if (t >= m.end) continue;
    const u = t - m.start;
    let angle;
    if (m.phase === 'turn-in') angle = turnIn(u, m.to, p.T, p.tauIn);
    else if (m.phase === 'hold') angle = m.to;
    else angle = i === last ? unwind(u, m.from, p.tauOut) : swing(u, m.from, p.tauOut);
    return { angle, phase: m.phase, side: m.side, move: i };
  }
  return { angle: 0, phase: 'done', side: moves[last].side };
}

// ---------------------------------------------------------------------------
// Trail braking (used from step 3)
// ---------------------------------------------------------------------------
export const RELEASE_CURVES = {
  linear: (u) => u,
  exponential: (u) => (1 - Math.exp(-3 * u)) / (1 - Math.exp(-3)),
  late: (u) => u * u,
};

export function releaseTarget(dt, { startPct, endPct, releaseTime, curve }) {
  const u = clamp(dt / releaseTime, 0, 1);
  const g = (RELEASE_CURVES[curve] || RELEASE_CURVES.linear)(u);
  return startPct - (startPct - endPct) * g;
}

// ---------------------------------------------------------------------------
// Helpers for traces: [t, value] pairs
// ---------------------------------------------------------------------------
// Linear interpolation of a trace at time t (held flat outside its range).
export function sampleAt(trace, t) {
  if (!trace.length) return NaN;
  if (t <= trace[0][0]) return trace[0][1];
  const last = trace[trace.length - 1];
  if (t >= last[0]) return last[1];
  let lo = 0, hi = trace.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (trace[mid][0] <= t) lo = mid; else hi = mid;
  }
  const [t0, v0] = trace[lo];
  const [t1, v1] = trace[hi];
  return t1 === t0 ? v1 : v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
}

// Resample a trace onto a fixed grid from 0 to duration.
export function resample(trace, duration, hz = 60) {
  const n = Math.max(2, Math.round(duration * hz) + 1);
  return Array.from({ length: n }, (_, i) => sampleAt(trace, (i * duration) / (n - 1)));
}

// Point-by-point average of several resampled traces of equal length.
export function averageTraces(grids) {
  if (!grids.length) return [];
  const n = Math.min(...grids.map((g) => g.length));
  return Array.from({ length: n }, (_, i) => grids.reduce((s, g) => s + g[i], 0) / grids.length);
}
