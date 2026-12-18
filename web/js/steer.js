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

export function corrections(trace, p) {
  const A = Math.abs(p.angle);
  const tol = Math.max(3, 0.05 * A);
  const { moves } = steerTimeline(p);
  let n = 0;
  // Overshoot past each turn-in's final angle, then wound back to it.
  moves.forEach((m, i) => {
    if (m.phase !== 'turn-in') return;
    const hold = moves[i + 1];
    const win = trace.filter(([t]) => t >= m.start && t < hold.end + 0.3).map(([t, a]) => [t, a * m.side]);
    if (!win.length) return;
    const peak = Math.max(...win.map(([, a]) => a));
    const afterPeak = win.slice(win.findIndex(([, a]) => a === peak));
    if (peak > A + tol && afterPeak.some(([, a]) => a < peak - tol)) n++;
  });
  // Overshoot past the centre at the end of the last unwind.
  const last = moves[moves.length - 1];
  const tail = trace.filter(([t]) => t >= last.start).map(([, a]) => a * last.side);
  if (tail.length && Math.min(...tail) < -tol) n++;
  return n;
}

export function scoreRep(trace, p, jerks = 0) {
  const tl = steerTimeline(p);
  const A = Math.abs(p.angle) || 1;
  const fit = bestLag(trace, p, tl.end);
  const corr = corrections(trace, p);
  const shapeScore = clamp(100 * (1 - fit.rms / (0.2 * A)), 0, 100);
  const timingScore = clamp(100 * (1 - Math.abs(fit.lag) / 0.4), 0, 100);
  const score = clamp(0.6 * shapeScore + 0.4 * timingScore - 10 * jerks - 10 * corr, 0, 100);
  return {
    score: Math.round(score),
    shapeScore: Math.round(shapeScore),
    timingScore: Math.round(timingScore),
    offDeg: fit.rms,     // average gap after lining up, degrees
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
      timing: Math.round(mean(reps.map((r) => r.timingScore))),
      lag: mean(reps.map((r) => r.lag)),
      jerks: reps.reduce((s, r) => s + r.jerks, 0),
      corrections: reps.reduce((s, r) => s + r.corrections, 0),
      scores: reps.map((r) => r.score),
      expected,         // degrees on a 1/60 s grid
      average: avg,     // your average on the same grid
    };
  }
}
