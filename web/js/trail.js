// Trail braking drill: attempt detection, guidance, scoring and scorecard.
// No DOM here; the screen code feeds brake samples in and draws what comes out.
//
// An attempt: press the brake past the start pressure (armed), then release.
// The attempt starts the moment the pedal falls back through the start
// pressure and ends when it reaches the end pressure, or on a timeout.
// A press that never reaches the start pressure is a missed stop.

import { releaseTarget, RELEASE_CURVES, resample, averageTraces, sampleAt } from './curves.js';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export const TRAIL_DEFAULTS = {
  startPct: 80,       // release starts here, % brake
  endPct: 1,          // and ends here
  releaseTime: 1.5,   // s
  curve: 'linear',    // 'linear' | 'exponential' | 'late'
  band: 5,            // on-target band, ± % brake
  random: false,      // new random target for every attempt
  ranges: { start: [40, 100], time: [0.8, 2.5] },
};

export const PRESETS = [
  { startPct: 80, endPct: 1 },
  { startPct: 60, endPct: 1 },
  { startPct: 40, endPct: 5 },
  { startPct: 100, endPct: 0 },
];

const REAPPLY = 3;         // pressing back on by more than this (% brake) counts
const BEEP_EVERY = 0.15;   // s between guidance beeps
const SHAPE_ZERO = 20;     // mean error (% brake) that scores 0 for shape
const TIMING_ZERO = 1.5;   // |log2(actual / target time)| that scores 0 for timing

// The target for one attempt. Random mode draws a fresh one each time.
export function attemptTarget(cfg, rng = Math.random) {
  if (!cfg.random) {
    return { startPct: cfg.startPct, endPct: Math.min(cfg.endPct, cfg.startPct - 1), releaseTime: cfg.releaseTime, curve: cfg.curve };
  }
  const pick = ([lo, hi]) => lo + (hi - lo) * rng();
  const startPct = clamp(Math.round(pick(cfg.ranges.start) / 5) * 5, 10, 100);
  const ends = [0, 1, 2, 5].filter((e) => e < startPct - 5);
  const endPct = ends[Math.floor(rng() * ends.length)] ?? 0;
  const releaseTime = Math.round(pick(cfg.ranges.time) * 10) / 10;
  return { startPct, endPct, releaseTime, curve: cfg.curve };
}

export const timeoutFor = (tg) => tg.releaseTime * 2 + 1;

// Score one release. trace: [[t, brake%]] from the start crossing (t = 0).
export function scoreAttempt(trace, tg, { reapplies = 0, timedOut = false } = {}) {
  const time = trace.length ? trace[trace.length - 1][0] : 0;
  const window = Math.max(time, tg.releaseTime);
  const errs = [];
  for (let t = 0; t <= window + 1e-9; t += 1 / 60) errs.push(Math.abs(sampleAt(trace, t) - releaseTarget(t, tg)));
  const meanErr = mean(errs);
  const shapeScore = Math.round(100 * clamp(1 - meanErr / SHAPE_ZERO, 0, 1));
  const ratio = time / tg.releaseTime;
  const timingScore = timedOut || ratio <= 0 ? 0 : Math.round(100 * clamp(1 - Math.abs(Math.log2(ratio)) / TIMING_ZERO, 0, 1));
  const score = Math.round(clamp(0.7 * shapeScore + 0.3 * timingScore - 10 * reapplies, 0, 100));
  const pace = timedOut ? 'held too long' : ratio < 0.8 ? 'released too fast' : ratio > 1.25 ? 'released too slowly' : 'on pace';
  return { score, shapeScore, timingScore, meanErr, time, ratio, timedOut, reapplies, pace };
}

export class TrailSession {
  constructor(cfg, { rng = Math.random } = {}) {
    this.cfg = { ...TRAIL_DEFAULTS, ...cfg, ranges: { ...TRAIL_DEFAULTS.ranges, ...(cfg.ranges || {}) } };
    this.rng = rng;
    this.attempts = [];
    this.missed = 0;
    this.state = 'idle';
    this.target = attemptTarget(this.cfg, rng);
    this.trace = [];
  }

  start(t) {
    this.state = 'wait';
    this.t0 = null;
    this.prev = null;
    this.touched = false;  // pressed, but not past the start pressure yet
    this.cleared = true;   // brake has come off since the last attempt
    this.lastBeep = -Infinity;
    this.startedAt = t;
  }

  // brake in % (0..100). Returns what the screen and sound need this frame.
  update(t, brake) {
    const out = { state: this.state, target: null, error: 0, events: [] };
    const tg = this.target;
    const touchAt = Math.min(10, tg.startPct / 2);

    if (this.state === 'wait') {
      if (brake < 2) {
        if (this.touched) { this.missed++; out.events.push({ type: 'missed' }); }
        this.touched = false;
        this.cleared = true;
      } else if (this.cleared && brake > touchAt) {
        this.touched = true;
      }
      if (brake > tg.startPct || (tg.startPct >= 100 && brake >= 99.5)) {
        this.state = 'armed';
        this.touched = false;
        out.events.push({ type: 'armed' });
      }
    } else if (this.state === 'armed') {
      const armLevel = tg.startPct >= 100 ? 99.5 : tg.startPct;
      if (brake <= armLevel) {
        // Interpolate the moment the pedal fell through the start pressure.
        let tc = t;
        if (this.prev && this.prev.brake > brake) {
          const f = (this.prev.brake - armLevel) / (this.prev.brake - brake);
          tc = this.prev.t + clamp(f, 0, 1) * (t - this.prev.t);
        }
        this.state = 'release';
        this.t0 = tc;
        this.trace = [[0, tg.startPct]];
        this.runMin = brake;
        this.reapplying = false;
        this.reapplies = 0;
        out.events.push({ type: 'release-start' });
      }
    }

    if (this.state === 'release') {
      const rt = t - this.t0;
      if (rt > 0) this.trace.push([rt, brake]);
      const target = releaseTarget(rt, tg);
      out.target = target;
      out.error = brake - target;

      // Pressing back on.
      if (!this.reapplying && brake > this.runMin + REAPPLY) {
        this.reapplies++;
        this.reapplying = true;
        out.events.push({ type: 'reapply' });
      } else if (this.reapplying && this.prev && brake < this.prev.brake) {
        this.reapplying = false;
        this.runMin = brake;
      }
      if (!this.reapplying) this.runMin = Math.min(this.runMin, brake);

      // Guidance beeps: low = too much brake, high = too little, none = on target.
      if (Math.abs(out.error) > this.cfg.band && t - this.lastBeep >= BEEP_EVERY) {
        this.lastBeep = t;
        out.events.push({ type: out.error > 0 ? 'too-much' : 'too-little' });
      }

      const reachedEnd = brake <= tg.endPct + 0.5;
      const timedOut = rt >= timeoutFor(tg);
      if (reachedEnd || timedOut) {
        const result = { ...scoreAttempt(this.trace, tg, { reapplies: this.reapplies, timedOut: !reachedEnd }), trace: this.trace, target: tg };
        this.attempts.push(result);
        out.events.push({ type: 'attempt-done', result, index: this.attempts.length });
        this.state = 'wait';
        this.cleared = false;
        this.touched = false;
        if (this.cfg.random) this.target = attemptTarget(this.cfg, this.rng);
      }
    }

    this.prev = { t, brake };
    out.state = this.state;
    return out;
  }

  stop() {
    this.state = 'stopped';
    return this.scorecard();
  }

  // Average release against the target. With one fixed target the graph is in
  // % brake over seconds. In random mode each attempt is scaled to its own
  // target first: 100% = start pressure, 0% = end pressure, x = share of the
  // release time.
  scorecard() {
    const atts = this.attempts;
    const normalized = !!this.cfg.random;
    const fixed = attemptTarget({ ...this.cfg, random: false });
    const dur = normalized ? 1.3 : fixed.releaseTime * 1.3;
    const toGrid = (a) => {
      if (!normalized) return resample(a.trace, dur);
      const { startPct, endPct, releaseTime } = a.target;
      const span = startPct - endPct || 1;
      return resample(a.trace.map(([t, b]) => [t / releaseTime, (100 * (b - endPct)) / span]), dur);
    };
    const n = Math.round(dur * 60) + 1;
    const expected = Array.from({ length: n }, (_, i) => {
      const x = (i * dur) / (n - 1);
      if (!normalized) return releaseTarget(x, fixed);
      return releaseTarget(x, { startPct: 100, endPct: 0, releaseTime: 1, curve: this.cfg.curve });
    });
    return {
      target: fixed,
      normalized,
      duration: dur,
      attempts: atts.length,
      missed: this.missed,
      avg: Math.round(mean(atts.map((a) => a.score))),
      best: atts.length ? Math.max(...atts.map((a) => a.score)) : 0,
      shape: Math.round(mean(atts.map((a) => a.shapeScore))),
      timing: Math.round(mean(atts.map((a) => a.timingScore))),
      meanErr: mean(atts.map((a) => a.meanErr)),
      ratio: mean(atts.filter((a) => !a.timedOut).map((a) => a.ratio)),
      reapplies: atts.reduce((s, a) => s + a.reapplies, 0),
      timeouts: atts.filter((a) => a.timedOut).length,
      scores: atts.map((a) => a.score),
      expected,                                  // on a 1/60 grid over duration
      average: averageTraces(atts.map(toGrid)),  // same grid
    };
  }
}

export { RELEASE_CURVES };
