import test from 'node:test';
import assert from 'node:assert/strict';
import { turnIn, unwind, unwindDuration, steerTarget, steerTimeline, resample, averageTraces, sampleAt } from '../web/js/curves.js';
import { SteeringSession, scoreRep, sessionTarget, JerkDetector, STEER_DEFAULTS } from '../web/js/steer.js';

const P = { angle: 90, T: 0.6, hold: 1, tauIn: 0.25, tauOut: 0.3 };
const HZ = 60;

// Deterministic noise.
function noise(seed = 1) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return (s / 2147483647 - 0.5) * 2; };
}

// Build a trace from a function of time over one repetition.
function trace(fn, p = P, extra = 0.25) {
  const end = steerTimeline(p).end + extra;
  const out = [];
  for (let i = 0; i <= Math.round(end * HZ); i++) out.push([i / HZ, fn(i / HZ)]);
  return out;
}
function jerksOf(tr, p = P) {
  const d = new JerkDetector();
  for (const [t, a] of tr) d.update(t, a, steerTarget(t, p).phase, Math.sign(p.angle));
  return d.count;
}
const ideal = (t) => steerTarget(t, P).angle;

test('turn-in starts slow and is quickest at the final angle', () => {
  assert.equal(turnIn(0, 90, 0.6, 0.25), 0);
  assert.equal(turnIn(0.6, 90, 0.6, 0.25), 90);
  const early = turnIn(0.1, 90, 0.6, 0.25) - turnIn(0, 90, 0.6, 0.25);
  const late = turnIn(0.6, 90, 0.6, 0.25) - turnIn(0.5, 90, 0.6, 0.25);
  assert.ok(late > 3 * early, `late step ${late} vs early ${early}`);
  assert.ok(turnIn(0.3, 90, 0.6, 0.25) < 45, 'less than half way at half time');
});

test('unwind is quickest leaving the angle and eases into the centre', () => {
  assert.equal(unwind(0, 90, 0.3), 90);
  assert.ok(Math.abs(unwind(0.3, 90, 0.3) - 90 * Math.exp(-1)) < 1e-9);
  assert.ok(Math.abs(unwind(unwindDuration(0.3), 90, 0.3) - 1.8) < 1e-9, '98% back');
  const first = unwind(0, 90, 0.3) - unwind(0.1, 90, 0.3);
  const last = unwind(0.8, 90, 0.3) - unwind(0.9, 90, 0.3);
  assert.ok(first > 10 * last);
});

test('timeline: turn-in, hold, unwind, done; left turns are negative', () => {
  assert.equal(steerTarget(0.3, P).phase, 'turn-in');
  assert.equal(steerTarget(1.0, P).phase, 'hold');
  assert.equal(steerTarget(1.0, P).angle, 90);
  assert.equal(steerTarget(1.7, P).phase, 'unwind');
  assert.equal(steerTarget(3, P).phase, 'done');
  assert.equal(steerTarget(1.0, { ...P, angle: -90 }).angle, -90);
});

test('resample and average', () => {
  const tr = [[0, 0], [1, 10]];
  assert.equal(sampleAt(tr, 0.5), 5);
  assert.equal(sampleAt(tr, 2), 10);
  const g = resample(tr, 1, 4);
  assert.deepEqual(g, [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(averageTraces([[0, 2], [2, 4]]), [1, 3]);
});

test('following the guide exactly scores high', () => {
  const tr = trace(ideal);
  const r = scoreRep(tr, P, jerksOf(tr));
  assert.ok(r.score >= 95, JSON.stringify(r));
  assert.equal(r.jerks, 0);
  assert.equal(r.corrections, 0);
  assert.ok(Math.abs(r.lag) < 0.02);
});

test('following with sensor noise still scores high and finds no jerks', () => {
  const n = noise(7);
  const tr = trace((t) => ideal(t) + 0.4 * n());
  const j = jerksOf(tr);
  const r = scoreRep(tr, P, j);
  assert.equal(j, 0);
  assert.ok(r.score >= 85, JSON.stringify(r));
});

test('a late driver: lag is reported but the score stays high', () => {
  const tr = trace((t) => ideal(t - 0.2));
  const r = scoreRep(tr, P, jerksOf(tr));
  assert.ok(Math.abs(r.lag - 0.2) < 0.03, `lag ${r.lag}`);
  assert.ok(r.score >= 90, `score ${r.score}`);
});

test('a stabbed turn-in (stop, then push again) counts a jerk', () => {
  // Quick move to 45, pause, then a second quick move to 90.
  const stab = (t) => {
    if (t < 0.6) return t < 0.15 ? 45 * (t / 0.15) : t < 0.4 ? 45 : 45 + 45 * ((t - 0.4) / 0.2);
    return ideal(t);
  };
  const tr = trace(stab);
  const j = jerksOf(tr);
  assert.ok(j >= 1, `jerks ${j}`);
  const r = scoreRep(tr, P, j);
  assert.ok(r.score < scoreRep(trace(ideal), P, 0).score - 10);
});

test('a second push during the unwind counts a jerk', () => {
  const tl = steerTimeline(P);
  const fn = (t) => {
    if (t < tl.holdEnd) return ideal(t);
    const u = t - tl.holdEnd;
    // Unwind half way, stop for 0.3 s, then snap back.
    if (u < 0.15) return 90 - 45 * (u / 0.15);
    if (u < 0.45) return 45;
    if (u < 0.6) return 45 - 45 * ((u - 0.45) / 0.15);
    return 0;
  };
  assert.ok(jerksOf(trace(fn)) >= 1);
});

test('overshooting the final angle and winding back counts a correction', () => {
  const fn = (t) => (t >= 0.6 && t < 0.9 ? 105 : ideal(t));
  const r = scoreRep(trace(fn), P, 0);
  assert.equal(r.corrections, 1);
});

test('direction: a left turn scores the same as a right turn', () => {
  const L = { ...P, angle: -90 };
  const tr = trace((t) => steerTarget(t, L).angle, L);
  const r = scoreRep(tr, L, jerksOf(tr, L));
  assert.ok(r.score >= 95);
});

test('random mode draws one target within the ranges', () => {
  let i = 0;
  const seq = [0.5, 0.25, 0.9];
  const tg = sessionTarget({ ...STEER_DEFAULTS, random: true, ranges: { angle: [40, 120], T: [0.4, 1.2] } }, () => seq[i++]);
  assert.equal(Math.abs(tg.angle), 80);
  assert.equal(tg.T, 0.6);
  assert.equal(Math.sign(tg.angle), 1);
});

test('session: countdown beeps, repeats with a 3 s pause, scorecard averages reps', () => {
  const s = new SteeringSession({ ...P, pause: 3 });
  s.start(0);
  const events = [];
  const tl = steerTimeline(s.target);
  const total = 3 + 3 * (tl.end + 0.25 + 3) - 1; // stop during the 4th pause
  for (let i = 0; i <= total * HZ; i++) {
    const t = i / HZ;
    const out = s.update(t, out0(t));
    events.push(...out.events);
  }
  function out0(t) {
    // Follow the guide whenever a repetition is running.
    return s.state === 'rep' ? steerTarget(t - s.repStart, s.target).angle : 0;
  }
  const beeps = events.filter((e) => e.type === 'beep');
  assert.ok(beeps.length >= 9, `beeps ${beeps.length}`);
  assert.equal(events.filter((e) => e.type === 'rep-done').length, 3);
  const card = s.stop();
  assert.equal(card.reps, 3);
  assert.ok(card.avg >= 90, JSON.stringify({ avg: card.avg, scores: card.scores }));
  assert.equal(card.expected.length, card.average.length);
  const maxGap = Math.max(...card.expected.map((e, i) => Math.abs(e - card.average[i])));
  assert.ok(maxGap < 8, `max gap ${maxGap}`);
});

test('session: pause 0 runs repetitions back to back after a 3 s first countdown', () => {
  const s = new SteeringSession({ ...P, pause: 0 });
  s.start(0);
  const tl = steerTimeline(s.target);
  const rep = tl.end + 0.25;
  const events = [];
  const starts = [];
  for (let i = 0; i <= (3 + 3 * rep + 0.1) * HZ; i++) {
    const t = i / HZ;
    const angle = s.state === 'rep' ? steerTarget(t - s.repStart, s.target).angle : 0;
    for (const e of s.update(t, angle).events) {
      events.push(e);
      if (e.type === 'rep-start') starts.push(s.repStart);
    }
  }
  assert.equal(events.filter((e) => e.type === 'beep').length, 4, 'only the first countdown beeps');
  assert.equal(events.filter((e) => e.type === 'rep-done').length, 3);
  assert.ok(Math.abs(starts[0] - 3) < 1e-9);
  for (let k = 1; k < starts.length; k++) assert.ok(starts[k] - starts[k - 1] - rep < 2 / HZ, `gap ${starts[k] - starts[k - 1] - rep}`);
  assert.ok(s.stop().avg >= 90);
});

test('session: a 5 s pause is used between repetitions', () => {
  const s = new SteeringSession({ ...P, pause: 5 });
  assert.equal(s.pauseLength(), 5);
  s.reps.push({});
  assert.equal(s.pauseLength(), 5);
  const z = new SteeringSession({ ...P, pause: 1 });
  assert.equal(z.pauseLength(), 3, 'first countdown is at least 3 s');
  z.reps.push({});
  assert.equal(z.pauseLength(), 1);
});

// ---- slalom ----
const S = { angle: -90, T: 0.6, hold: 0.5, tauIn: 0.25, tauOut: 0.3, slalom: true };
const slalomTrace = (fn) => trace(fn, S);

test('slalom: left to -90, swing through centre, right to +90, unwind, all progressive', () => {
  const tl = steerTimeline(S);
  assert.deepEqual(tl.moves.map((m) => m.phase), ['turn-in', 'hold', 'unwind', 'turn-in', 'hold', 'unwind']);
  assert.deepEqual(tl.moves.map((m) => m.to), [-90, -90, 0, 90, 90, 0]);
  const swingEnd = tl.moves[2].end;
  assert.ok(Math.abs(steerTarget(swingEnd - 1e-6, S).angle) < 0.01, 'swing lands on the centre');
  // Turn-in to the right speeds up; the swing slows into the centre.
  const sp = (t) => (steerTarget(t + 0.01, S).angle - steerTarget(t, S).angle) / 0.01;
  const ti2 = tl.moves[3];
  assert.ok(sp(ti2.start + 0.05) < sp(ti2.end - 0.05));
  assert.ok(Math.abs(sp(tl.moves[2].start + 0.02)) > Math.abs(sp(tl.moves[2].end - 0.05)));
});

test('slalom: following the guide scores high with no jerks or corrections', () => {
  const tr = slalomTrace((t) => steerTarget(t, S).angle);
  const d = new JerkDetector();
  for (const [t, a] of tr) { const g = steerTarget(t, S); d.update(t, a, g.phase, g.side); }
  const r = scoreRep(tr, S, d.count);
  assert.equal(d.count, 0);
  assert.equal(r.corrections, 0, 'crossing the centre mid-slalom is not a correction');
  assert.ok(r.score >= 95, `score ${r.score}`);
});

test('slalom: overshooting the second turn-in counts a correction', () => {
  const tl = steerTimeline(S);
  const m = tl.moves[3];
  const tr = slalomTrace((t) => {
    const g = steerTarget(t, S).angle;
    const u = t - m.end;
    return u > 0 && u < 0.4 ? g + 20 * Math.sin((u / 0.4) * Math.PI) : g;
  });
  assert.equal(scoreRep(tr, S, 0).corrections, 1);
});

test('slalom: random mode keeps the slalom and picks the first side', () => {
  const t = sessionTarget({ ...STEER_DEFAULTS, direction: 'slalom' });
  assert.equal(t.slalom, true);
  assert.equal(t.angle, -90, 'starts left');
  const r = sessionTarget({ ...STEER_DEFAULTS, direction: 'slalom', random: true }, () => 0.9);
  assert.equal(r.slalom, true);
  assert.equal(r.angle > 0, true);
});

test('defaults: no pause between repetitions', () => {
  assert.equal(STEER_DEFAULTS.pause, 0);
});

// ---- exponential-shape scoring ----
test('score: turning more or less, early or late, keeps a high score if the curve is exponential', () => {
  for (const [scale, shift] of [[1.3, 0.25], [0.7, -0.15], [0.6, 0.3]]) {
    const tr = trace((t) => scale * ideal(t - shift), P, 0.5);
    const r = scoreRep(tr, P, jerksOf(tr));
    assert.ok(r.score >= 90, `scale ${scale} shift ${shift}: score ${r.score} ${JSON.stringify(r.moves)}`);
    assert.ok(Math.abs(r.sizeDeg - 90 * scale) < 2, `size ${r.sizeDeg}`);
  }
});

test('score: a gentler or sharper exponential still counts, within the allowed bend', () => {
  for (const tauIn of [0.4, 0.15]) {
    const q = { ...P, tauIn };
    const tr = trace((t) => steerTarget(t, q).angle);
    assert.ok(scoreRep(tr, P, 0).score >= 90, `tauIn ${tauIn}`);
  }
});

test('score: linear and S-shaped moves score low', () => {
  const lin = (t) => (t < 0.6 ? 150 * t : t < 1.6 ? 90 : Math.max(0, 90 - (90 * (t - 1.6)) / 1.2));
  const s = (t) => 90 * (t < 0.6 ? (1 - Math.cos((Math.PI * t) / 0.6)) / 2 : t < 1.6 ? 1 : t < 2.4 ? (1 + Math.cos((Math.PI * (t - 1.6)) / 0.8)) / 2 : 0);
  for (const [n, f] of [['linear', lin], ['s-curve', s]]) {
    const r = scoreRep(trace(f), P, 0);
    assert.ok(r.score <= 40, `${n} ${r.score}`);
  }
});

test('score: slalom with smaller angles and late still scores high', () => {
  const tr = trace((t) => 0.8 * steerTarget(t - 0.2, S).angle, S, 0.5);
  const r = scoreRep(tr, S, 0);
  assert.equal(r.moves.length, 4);
  assert.ok(r.score >= 85, `score ${r.score} ${JSON.stringify(r.moves)}`);
});
