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

// Steering repetition parameters, with angle signed (+ right, - left).
//   { angle, T, hold, tauIn, tauOut }
export function steerTimeline(p) {
  const tIn = p.T;
  const tHold = tIn + p.hold;
  const tEnd = tHold + unwindDuration(p.tauOut);
  return { turnInEnd: tIn, holdEnd: tHold, end: tEnd };
}

export function steerTarget(t, p) {
  const tl = steerTimeline(p);
  if (t < 0) return { angle: 0, phase: 'before' };
  if (t < tl.turnInEnd) return { angle: turnIn(t, p.angle, p.T, p.tauIn), phase: 'turn-in' };
  if (t < tl.holdEnd) return { angle: p.angle, phase: 'hold' };
  if (t < tl.end) return { angle: unwind(t - tl.holdEnd, p.angle, p.tauOut), phase: 'unwind' };
  return { angle: 0, phase: 'done' };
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
