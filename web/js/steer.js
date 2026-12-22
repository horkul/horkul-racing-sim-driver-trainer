// Steering drill: session loop, jerk detection, scoring and scorecard.
// No DOM here; the screen code feeds samples in and draws what comes out.

import { steerTarget, steerTimeline, resample, averageTraces, sampleAt } from './curves.js';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export const STEER_DEFAULTS = {
  angle: 90,        // final angle, degrees of wheel (always positive here)
  direction: 'right', // 'right' | 'left' | 'random' | 'slalom' (left, then right)
  T: 0.6,           // turn-in time, s
  hold: 1.0,        // hold at the final angle, s (0..5)
  tauIn: 0.25,      // turn-in curve: smaller = slower start, quicker finish
  tauOut: 0.3,      // unwind time constant: time to cover 63% of the unwind
  pause: 0,         // pause between repetitions, s (0..10; countdown runs in it)
  random: false,    // draw a target once per session within the ranges below
  ranges: { angle: [45, 180], T: [0.4, 1.2] },
};

// Fixed repetition parameters for a session (random draws happen once here).
export function sessionTarget(cfg, rng = Math.random) {
  const pick = ([lo, hi]) => lo + (hi - lo) * rng();
  const angle = cfg.random ? Math.round(pick(cfg.ranges.angle) / 5) * 5 : cfg.angle;
  const T = cfg.random ? Math.round(pick(cfg.ranges.T) * 20) / 20 : cfg.T;
  const slalom = cfg.direction === 'slalom';
  // A slalom starts to the left (-angle, then +angle) unless random mode picks the side.
  const dir = cfg.direction === 'random' || cfg.random ? (rng() < 0.5 ? -1 : 1) : cfg.direction === 'left' || slalom ? -1 : 1;
  return { angle: dir * angle, T, hold: cfg.hold, tauIn: cfg.tauIn, tauOut: cfg.tauOut, slalom };
}

// ---------------------------------------------------------------------------
// Jerk detection, streaming. A smooth move has a wheel speed that only rises
// during turn-in and, after its peak, only falls during unwind. A jerk is the
// speed going the wrong way by more than a noise threshold.
// ---------------------------------------------------------------------------
export class JerkDetector {
  constructor({ smoothing = 0.04, minThreshold = 40, fraction = 0.25 } = {}) {
    this.smoothing = smoothing;
    this.minThreshold = minThreshold;
    this.fraction = fraction;
    this.reset();
  }
  reset() {
    this.prev = null;
    this.rate = 0;
    this.phase = null;
    this.ref = 0;      // turn-in: running max; unwind: peak
    this.trough = 0;
    this.dipping = false;
    this.pastPeak = false;
    this.localMax = 0;
    this.count = 0;
  }
  // t: s, angle: deg, phase: expected phase now, dir: +1/-1 move direction.
  update(t, angle, phase, dir) {
    if (this.prev) {
      const dt = t - this.prev.t;
      if (dt > 0) {
        const raw = (angle - this.prev.angle) / dt;
        this.rate += (1 - Math.exp(-dt / this.smoothing)) * (raw - this.rate);
      }
    }
    this.prev = { t, angle };
    if (phase !== this.phase) {
      this.phase = phase;
      this.ref = 0; this.trough = 0; this.dipping = false; this.pastPeak = false; this.localMax = 0;
    }
    let jerk = false;
    if (phase === 'turn-in') {
      const r = this.rate * dir; // speed toward the final angle
      const thr = Math.max(this.fraction * this.ref, this.minThreshold);
      if (!this.dipping) {
        if (r > this.ref) this.ref = r;
        else if (this.ref > this.minThreshold && r < this.ref - thr) { this.dipping = true; this.trough = r; }
      } else {
        this.trough = Math.min(this.trough, r);
        if (r > this.trough + thr) { jerk = true; this.dipping = false; this.ref = r; }
      }
    } else if (phase === 'unwind') {
      const r = -this.rate * dir; // speed back toward the centre
      if (!this.pastPeak) {
        this.ref = Math.max(this.ref, r);
        if (this.ref > this.minThreshold && r < 0.8 * this.ref) { this.pastPeak = true; this.trough = r; }
      } else {
        const thr = Math.max(this.fraction * this.ref, this.minThreshold);
        if (!this.dipping) {
          this.trough = Math.min(this.trough, r);
          if (r > this.trough + thr && r > 0.3 * this.ref) { jerk = true; this.dipping = true; this.localMax = r; }
        } else {
          this.localMax = Math.max(this.localMax, r);
          if (r < this.localMax - 0.5 * thr) { this.dipping = false; this.trough = r; }
        }
      }
    }
    if (jerk) this.count++;
    return jerk;
  }
}

// ---------------------------------------------------------------------------
// Scoring one repetition. trace: [[t, angle], ...] with t from the guide start.
// ---------------------------------------------------------------------------
export function bestLag(trace, p, duration, maxLag = 0.5, step = 1 / 60) {
  let best = { lag: 0, rms: Infinity };
  for (let lag = -maxLag; lag <= maxLag + 1e-9; lag += step) {
    let se = 0, n = 0;
    for (let t = 0; t <= duration; t += 1 / 60) {
      const e = steerTarget(t, p).angle;
      const u = sampleAt(trace, t + lag);
      se += (u - e) ** 2; n++;
    }
    const rms = Math.sqrt(se / n);
    if (rms < best.rms - 1e-9) best = { lag, rms };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Exponential shape. Each move is cut out of the trace and scaled to its own
// size and duration (5% to 95% of the way), then compared with the ideal
// scaled curve. Size and timing don't matter here; only the curve does.
// ---------------------------------------------------------------------------
const N_SHAPE = 41;        // points compared per move
const SHAPE_ZERO = 0.15;   // RMS gap (share of the move) that scores 0
const K_RANGE = [0.5, 2];  // turn-in bend allowed, as a multiple of T/tau

// Ideal scaled turn-in with bend k: f(x) = (e^(kx) - 1) / (e^k - 1).
export function idealTurnIn(k) {
  const f = (x) => Math.expm1(k * x) / Math.expm1(k);
  const inv = (y) => Math.log1p(y * Math.expm1(k)) / k;
  const x5 = inv(0.05), x95 = inv(0.95);
  return Array.from({ length: N_SHAPE }, (_, i) => (f(x5 + (i / (N_SHAPE - 1)) * (x95 - x5)) - 0.05) / 0.9);
}
// Time the ideal turn-in takes from 5% to 95% of the way.
export function idealTurnInTime(p) {
  const k = p.T / p.tauIn;
  const inv = (y) => Math.log1p(y * Math.expm1(k)) / k;
  return (inv(0.95) - inv(0.05)) * p.T;
}
// Ideal scaled unwind, progress 1 - e^(-t): one shape whatever tau is.
export const IDEAL_UNWIND = (() => {
  const t5 = -Math.log(0.95), t95 = Math.log(20);
  return Array.from({ length: N_SHAPE }, (_, i) => (1 - Math.exp(-(t5 + (i / (N_SHAPE - 1)) * (t95 - t5))) - 0.05) / 0.9);
})();

const rmsGap = (a, b) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length);

// Your move between ws and we, as progress from level a0 to level a1,
// scaled onto the 5%..95% band. Returns null if the move never got half way.
export function scaledMove(trace, ws, we, a0, a1) {
  const span = a1 - a0;
  if (Math.abs(span) < 3) return null;
  const pts = trace.filter(([t]) => t >= ws && t <= we);
  if (pts.length < 4) return null;
  const prog = pts.map(([t, a]) => [t, (a - a0) / span]);
  const i5 = prog.findIndex(([, y]) => y >= 0.05);
  if (i5 < 0) return null;
  let i95 = prog.findIndex(([, y], i) => i > i5 && y >= 0.95);
  let top = 0.95;
  if (i95 < 0) {
    // Never got all the way: use the furthest point it reached.
    i95 = prog.reduce((bi, [, y], i) => (i > i5 && y > prog[bi][1] ? i : bi), i5);
    top = prog[i95][1];
    if (top < 0.5) return null;
  }
  // Interpolate the exact crossing times between samples.
  const cross = (i, level) => {
    if (i === 0) return prog[0][0];
    const [t0, y0] = prog[i - 1], [t1, y1] = prog[i];
    return y1 === y0 ? t1 : t0 + ((level - y0) / (y1 - y0)) * (t1 - t0);
  };
  const ts = cross(i5, 0.05);
  const te = top === 0.95 ? cross(i95, 0.95) : prog[i95][0];
  if (te - ts < 0.03) return null;
  const curve = Array.from({ length: N_SHAPE }, (_, i) => {
    const y = sampleAt(prog, ts + (i / (N_SHAPE - 1)) * (te - ts));
    return (y - 0.05) / (top - 0.05);
  });
  return { curve, ts, te };
}

export function moveShape(move, kTarget) {
  if (!move) return { score: 0, rms: 1 };
  if (kTarget == null) {
    const rms = rmsGap(move.curve, IDEAL_UNWIND);
    return { score: 100 * clamp(1 - rms / SHAPE_ZERO, 0, 1), rms };
  }
  let best = Infinity, bestK = kTarget;
  for (let j = 0; j <= 16; j++) {
    const k = kTarget * K_RANGE[0] * (K_RANGE[1] / K_RANGE[0]) ** (j / 16);
    const r = rmsGap(move.curve, idealTurnIn(k));
    if (r < best) { best = r; bestK = k; }
  }
  return { score: 100 * clamp(1 - best / SHAPE_ZERO, 0, 1), rms: best, k: bestK };
}

// Cut every turn-in and unwind out of the trace, using the guide's timeline
// shifted by your lag to find roughly where each one is.
export function moveScores(trace, p, lag = 0) {
  const { moves } = steerTimeline(p);
  const endT = trace.length ? trace[trace.length - 1][0] : 0;
  const k = p.T / p.tauIn;
  const out = [];
  let from = 0;      // where the next move's window starts
  let level = trace.length ? trace[0][1] : 0;
  moves.forEach((m, i) => {
    if (m.phase === 'hold') return;
    const hold = m.phase === 'turn-in' ? moves[i + 1] : null;
    const next = moves.slice(i + 1).find((x) => x.phase !== 'hold');
    if (m.phase === 'turn-in') {
      const we = Math.min(endT, hold.end + lag);
      const win = trace.filter(([t]) => t >= from && t <= we);
      const peak = win.reduce((b, [t, a]) => (a * m.side > b[1] * m.side ? [t, a] : b), [from, level]);
      const mv = scaledMove(trace, from, we, level, peak[1]);
      const sh = moveShape(mv, k);
      out.push({ phase: 'turn-in', ...sh, size: Math.abs(peak[1]), target: Math.abs(m.to), time: mv ? mv.te - mv.ts : null });
      from = Math.max(from, Math.min(peak[0], we));
      level = sampleAt(trace, we);
    } else {
      const we = next ? Math.min(endT, next.end + lag) : endT;
      const mv = scaledMove(trace, from, we, level, 0);
      out.push({ phase: 'unwind', ...moveShape(mv, null), time: mv ? mv.te - mv.ts : null });
      // The next move starts where you reached the centre.
      from = mv ? mv.te : from;
      level = 0;
    }
  });
  return out;
}

export function corrections(trace, p, lag = 0) {
  const A = Math.abs(p.angle);
  const tol = Math.max(3, 0.05 * A);
  const { moves } = steerTimeline(p);
  let n = 0;
  // Turning past your own final angle and winding back before the unwind.
  moves.forEach((m, i) => {
    if (m.phase !== 'turn-in') return;
    const hold = moves[i + 1];
    const win = trace.filter(([t]) => t >= m.start + Math.min(lag, 0) && t < hold.end + lag - 0.1).map(([t, a]) => [t, a * m.side]);
    if (!win.length) return;
    const peak = Math.max(...win.map(([, a]) => a));
    const afterPeak = win.slice(win.findIndex(([, a]) => a === peak));
    if (afterPeak.some(([, a]) => a < peak - tol)) n++;
  });
  // Overshoot past the centre at the end of the last unwind.
  const last = moves[moves.length - 1];
  const tail = trace.filter(([t]) => t >= last.start + lag).map(([, a]) => a * last.side);
  if (tail.length && Math.min(...tail) < -tol) n++;
  return n;
}

// Score = exponential shape only, minus 10 per jerk and per correction.
// Size, timing and pace are measured for display.
export function scoreRep(trace, p, jerks = 0) {
  const tl = steerTimeline(p);
  const fit = bestLag(trace, p, tl.end);
  const mv = moveScores(trace, p, fit.lag);
  const corr = corrections(trace, p, fit.lag);
  const shapeScore = mean(mv.map((m) => m.score));
  const ins = mv.filter((m) => m.phase === 'turn-in');
  const timedIns = ins.filter((m) => m.time != null);
  const score = clamp(shapeScore - 10 * jerks - 10 * corr, 0, 100);
  return {
    score: Math.round(score),
    shapeScore: Math.round(shapeScore),
    moves: mv.map((m) => ({ phase: m.phase, score: Math.round(m.score) })),
    sizeDeg: mean(ins.map((m) => m.size)),            // your final angle (average over turn-ins)
    targetDeg: Math.abs(p.angle),
    pace: timedIns.length ? mean(timedIns.map((m) => m.time)) / idealTurnInTime(p) : null, // 1 = on pace, >1 slower
    offDeg: fit.rms,     // average gap to the guide after lining up, degrees
    lag: fit.lag,        // + = you were late, - = early
    jerks,
    corrections: corr,
  };
}

// ---------------------------------------------------------------------------
// Session: countdown in the pause, repetition, repeat until stop().
// ---------------------------------------------------------------------------
export class SteeringSession {
  constructor(cfg, { rng = Math.random } = {}) {
    this.cfg = { ...STEER_DEFAULTS, ...cfg, ranges: { ...STEER_DEFAULTS.ranges, ...(cfg.ranges || {}) } };
    this.target = sessionTarget(this.cfg, rng);
    this.timeline = steerTimeline(this.target);
    this.reps = [];
    this.state = 'idle';
    this.repStart = null;
    this.pauseStart = null;
    this.trace = [];
    this.jerk = new JerkDetector();
    this.lastBeep = null;
  }

  start(t) {
    this.state = 'pause';
    this.pauseStart = t;
    this.lastBeep = null;
  }

  // Returns what the screen and sound need for this frame.
  update(t, angle) {
    const out = { state: this.state, guide: 0, phase: null, countdown: null, events: [] };
    if (this.state === 'pause') {
      const len = this.pauseLength();
      const left = len - (t - this.pauseStart);
      out.countdown = Math.max(0, Math.ceil(left));
      // Beep at 3, 2, 1 and a higher one at go (no beeps with no pause).
      if (len > 0 && left <= 3 && out.countdown !== this.lastBeep) {
        this.lastBeep = out.countdown;
        out.events.push({ type: 'beep', last: out.countdown === 0 });
      }
      if (left <= 0) {
        this.state = 'rep';
        this.repStart = this.pauseStart + len;
        this.trace = [];
        this.jerk.reset();
        out.events.push({ type: 'rep-start', index: this.reps.length + 1 });
      }
    }
    if (this.state === 'rep') {
      const rt = t - this.repStart;
      const tg = steerTarget(rt, this.target);
      out.guide = tg.angle;
      out.phase = tg.phase;
      this.trace.push([rt, angle]);
      if (this.jerk.update(rt, angle, tg.phase, tg.side)) out.events.push({ type: 'jerk' });
      if (rt >= this.timeline.end + 0.25) {
        const result = { ...scoreRep(this.trace, this.target, this.jerk.count), trace: this.trace };
        this.reps.push(result);
        out.events.push({ type: 'rep-done', result, index: this.reps.length });
        if (result.corrections) out.events.push({ type: 'correction' });
        this.state = 'pause';
        this.pauseStart = t;
        this.lastBeep = null;
      }
    }
    out.state = this.state;
    return out;
  }

  // The first repetition always gets at least a 3 s countdown to get ready;
  // later ones use the pause setting, which may be 0.
  pauseLength() {
    const p = Math.min(10, Math.max(0, Number(this.cfg.pause) || 0));
    return this.reps.length === 0 ? Math.max(3, p) : p;
  }

  stop() {
    this.state = 'stopped';
    return this.scorecard();
  }

  scorecard() {
    const reps = this.reps;
    const dur = this.timeline.end;
    const grids = reps.map((r) => resample(r.trace, dur));
    const avg = averageTraces(grids);
    const expected = resample(
      Array.from({ length: Math.round(dur * 60) + 1 }, (_, i) => [i / 60, steerTarget(i / 60, this.target).angle]),
      dur,
    );
    return {
      target: this.target,
      duration: dur,
      reps: reps.length,
      avg: Math.round(mean(reps.map((r) => r.score))),
      best: reps.length ? Math.max(...reps.map((r) => r.score)) : 0,
      shape: Math.round(mean(reps.map((r) => r.shapeScore))),
      size: mean(reps.map((r) => r.sizeDeg)),
      lag: mean(reps.map((r) => r.lag)),
      jerks: reps.reduce((s, r) => s + r.jerks, 0),
      corrections: reps.reduce((s, r) => s + r.corrections, 0),
      scores: reps.map((r) => r.score),
      expected,         // degrees on a 1/60 s grid
      average: avg,     // your average on the same grid
    };
  }
}
