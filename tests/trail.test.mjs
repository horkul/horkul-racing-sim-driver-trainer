import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseTarget, RELEASE_CURVES } from '../web/js/curves.js';
import { TrailSession, scoreAttempt, attemptTarget, TRAIL_DEFAULTS, timeoutFor } from '../web/js/trail.js';

const HZ = 60;
const TG = { startPct: 80, endPct: 1, releaseTime: 1.5, curve: 'linear' };

function noise(seed = 1) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return (s / 2147483647 - 0.5) * 2; };
}

// Drive a session with a pedal script brake(t) from t0 to t1 and collect events.
function drive(session, brake, t0, t1) {
  const events = [];
  for (let i = Math.round(t0 * HZ); i <= Math.round(t1 * HZ); i++) {
    const t = i / HZ;
    events.push(...session.update(t, brake(t)).events);
  }
  return events;
}

// A stop: ramp up to peak, hold, then release following rel(dt) from the start crossing.
function stop(at, rel, { peak = 90, tg = TG } = {}) {
  const up = 0.15, hold = 0.4;
  // Time when the pedal falls through the start pressure on the way down: a
  // quick fall from peak to start, then the release curve.
  const fall = 0.05;
  const tCross = at + up + hold + fall;
  return (t) => {
    if (t < at) return 0;
    if (t < at + up) return (peak * (t - at)) / up;
    if (t < at + up + hold) return peak;
    if (t < tCross) return peak - ((peak - tg.startPct) * (t - at - up - hold)) / fall;
    return Math.max(0, rel(t - tCross));
  };
}
const releaseEndTime = (tg) => tg.releaseTime;

test('release curves run from start to end pressure', () => {
  for (const curve of Object.keys(RELEASE_CURVES)) {
    const tg = { ...TG, curve };
    assert.equal(releaseTarget(0, tg), 80);
    assert.equal(releaseTarget(1.5, tg), 1);
    assert.equal(releaseTarget(3, tg), 1);
  }
  const mid = (curve) => releaseTarget(0.75, { ...TG, curve });
  assert.ok(Math.abs(mid('linear') - 40.5) < 1e-9);
  assert.ok(mid('exponential') < mid('linear'), 'exponential bleeds off fast first');
  assert.ok(mid('late') > mid('linear'), 'late is gentle first');
});

test('on-target release scores high', () => {
  const tr = [];
  for (let i = 0; i <= 1.5 * HZ; i++) tr.push([i / HZ, releaseTarget(i / HZ, TG)]);
  const r = scoreAttempt(tr, TG);
  assert.ok(r.score >= 98, `score ${r.score}`);
  assert.equal(r.pace, 'on pace');
});

test('dumped brake loses timing and shape', () => {
  const tr = [];
  for (let i = 0; i <= 0.4 * HZ; i++) tr.push([i / HZ, 80 - (79 * i) / (0.4 * HZ)]);
  const r = scoreAttempt(tr, TG);
  assert.equal(r.pace, 'released too fast');
  assert.ok(r.timingScore < 10, `timing ${r.timingScore}`);
  assert.ok(r.score < 50, `score ${r.score}`);
});

test('held too long is scored low and timing reads slow', () => {
  const tr = [];
  for (let i = 0; i <= 2.6 * HZ; i++) tr.push([i / HZ, 80 - (79 * i) / (2.6 * HZ)]);
  const r = scoreAttempt(tr, TG);
  assert.equal(r.pace, 'released too slowly');
  assert.ok(r.score < 75, `score ${r.score}`);
});

test('a full session: arm, release, beeps, score, scorecard', () => {
  const s = new TrailSession({ ...TRAIL_DEFAULTS });
  s.start(0);
  const rnd = noise(3);
  const good = (dt) => releaseTarget(dt, TG) + rnd() * 1.5;
  const ev1 = drive(s, stop(0.5, good), 0, 4);
  const done = ev1.filter((e) => e.type === 'attempt-done');
  assert.equal(done.length, 1);
  assert.ok(done[0].result.score >= 90, `score ${done[0].result.score}`);
  assert.ok(Math.abs(done[0].result.time - 1.5) < 0.1, `time ${done[0].result.time}`);
  assert.equal(ev1.filter((e) => e.type === 'too-much' || e.type === 'too-little').length, 0, 'no beeps when on the line');

  // Second stop: holds the brake too long, so low beeps.
  const slow = (dt) => 80 - (79 * dt) / 3;
  const ev2 = drive(s, stop(5, slow), 4.01, 10);
  assert.ok(ev2.some((e) => e.type === 'too-much'));
  assert.ok(!ev2.some((e) => e.type === 'too-little'));
  assert.equal(ev2.filter((e) => e.type === 'attempt-done').length, 1);

  const card = s.stop();
  assert.equal(card.attempts, 2);
  assert.equal(card.missed, 0);
  assert.equal(card.expected.length, card.average.length);
  assert.ok(card.average[0] > 75 && card.average[0] <= 81);
  assert.equal(card.normalized, false);
});

test('releasing too fast gives high beeps', () => {
  const s = new TrailSession({ ...TRAIL_DEFAULTS });
  s.start(0);
  const fast = (dt) => 80 - (79 * dt) / 0.7;
  const ev = drive(s, stop(0.5, fast), 0, 3);
  assert.ok(ev.some((e) => e.type === 'too-little'));
});

test('pressing back on is counted and costs 10 points each', () => {
  const s = new TrailSession({ ...TRAIL_DEFAULTS });
  s.start(0);
  const bump = (dt) => releaseTarget(dt, TG) + (dt > 0.5 && dt < 0.7 ? 8 * Math.sin(((dt - 0.5) / 0.2) * Math.PI) : 0);
  const ev = drive(s, stop(0.5, bump), 0, 4);
  assert.equal(ev.filter((e) => e.type === 'reapply').length, 1);
  const r = ev.find((e) => e.type === 'attempt-done').result;
  assert.equal(r.reapplies, 1);
  assert.ok(r.score <= 90, `score ${r.score}`);
});

test('a stop that never reaches the start pressure is missed', () => {
  const s = new TrailSession({ ...TRAIL_DEFAULTS });
  s.start(0);
  const ev = drive(s, stop(0.5, (dt) => 50 - 40 * dt, { peak: 50 }), 0, 4);
  assert.equal(ev.filter((e) => e.type === 'missed').length, 1);
  assert.equal(ev.filter((e) => e.type === 'attempt-done').length, 0);
  assert.equal(s.stop().missed, 1);
});

test('stuck on the pedal times out without a missed stop afterwards', () => {
  const s = new TrailSession({ ...TRAIL_DEFAULTS });
  s.start(0);
  const stuck = (dt) => (dt < 6 ? 30 : 0);
  const ev = drive(s, stop(0.5, stuck), 0, 8);
  const r = ev.find((e) => e.type === 'attempt-done').result;
  assert.equal(r.timedOut, true);
  assert.equal(r.timingScore, 0);
  assert.ok(Math.abs(r.time - timeoutFor(TG)) < 0.05);
  assert.equal(ev.filter((e) => e.type === 'missed').length, 0);
});

test('100 to 0 preset arms at full pedal', () => {
  const tg = { startPct: 100, endPct: 0, releaseTime: 1.5, curve: 'exponential' };
  const s = new TrailSession({ ...TRAIL_DEFAULTS, ...tg });
  s.start(0);
  const ev = drive(s, stop(0.5, (dt) => releaseTarget(dt, tg), { peak: 100, tg }), 0, 4);
  const r = ev.find((e) => e.type === 'attempt-done').result;
  assert.ok(r.score >= 95, `score ${r.score}`);
});

test('random mode draws a new target per attempt and normalizes the scorecard', () => {
  let x = 0;
  const rng = () => { x = (x + 0.37) % 1; return x; };
  const cfg = { ...TRAIL_DEFAULTS, random: true };
  const a = attemptTarget(cfg, rng);
  const b = attemptTarget(cfg, rng);
  assert.notDeepEqual(a, b);
  for (const t of [a, b]) {
    assert.ok(t.startPct >= 40 && t.startPct <= 100 && t.startPct % 5 === 0);
    assert.ok(t.endPct < t.startPct);
    assert.ok(t.releaseTime >= 0.8 && t.releaseTime <= 2.5);
  }
  const s = new TrailSession(cfg, { rng });
  s.start(0);
  const t1 = s.target;
  drive(s, stop(0.5, (dt) => releaseTarget(dt, t1), { peak: Math.min(100, t1.startPct + 10), tg: t1 }), 0, 0.5 + 0.6 + t1.releaseTime + 0.5);
  assert.equal(s.attempts.length, 1);
  assert.notDeepEqual(s.target, t1, 'a new target after the attempt');
  const card = s.stop();
  assert.equal(card.normalized, true);
  assert.ok(Math.abs(card.average[0] - 100) < 3);
  assert.ok(Math.abs(card.average[60] - card.expected[60]) < 3);
});

test('end pressure is kept below the start pressure', () => {
  const t = attemptTarget({ ...TRAIL_DEFAULTS, startPct: 5, endPct: 10 });
  assert.ok(t.endPct < t.startPct);
  assert.equal(releaseEndTime(TG), 1.5);
});
