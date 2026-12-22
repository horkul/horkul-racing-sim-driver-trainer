import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MX5_CUP, slipAngles, balance, SlipTracker, profileForCar, defaultProfiles,
  samplesFromIbt, splitLaps, lapSlip, lapSummary, IBT_CHANNELS, inWindow,
} from '../web/js/slip.js';
import { readIbt, writeIbt, carFromSessionInfo } from '../web/js/ibt.js';

const P = MX5_CUP;
const a = P.wheelbase * (1 - P.frontWeight);
const b = P.wheelbase * P.frontWeight;
const RAD = Math.PI / 180;
const near = (x, y, tol = 1e-6) => assert.ok(Math.abs(x - y) <= tol, `${x} vs ${y}`);

// A car state with chosen front and rear slip angles (deg) in a left turn.
function stateFor(frontDeg, rearDeg, { V = 25, r = 0.5 } = {}) {
  const vy = V * Math.tan(rearDeg * RAD) + b * r;
  const delta = Math.atan((vy + a * r) / V) - frontDeg * RAD;
  return { vx: V, vy, r, steer: delta * P.steeringRatio, speed: V };
}

test('pure rolling (kinematic steering) gives zero slip', () => {
  const V = 20, R = 50, r = V / R;
  const s = { vx: V, vy: b * r, r, steer: Math.atan((P.wheelbase * r) / V) * P.steeringRatio };
  const out = slipAngles(s, P);
  near(out.front, 0);
  near(out.rear, 0);
});

test('known slip angles come back out', () => {
  const out = slipAngles(stateFor(7, 4), P);
  near(out.front, 7);
  near(out.rear, 4);
});

test('left and right corners mirror', () => {
  const L = stateFor(7, 4);
  const R = { ...L, vy: -L.vy, r: -L.r, steer: -L.steer };
  const l = slipAngles(L, P), rr = slipAngles(R, P);
  near(l.front, -rr.front);
  near(l.rear, -rr.rear);
});

test('balance reads understeer and oversteer', () => {
  assert.equal(balance(8, 4).label, 'understeer');
  assert.equal(balance(-3, -7).label, 'oversteer');
  assert.equal(balance(5, -5.5).label, 'neutral');
  assert.ok(inWindow(-7, [6, 9]));
  assert.ok(!inWindow(5.9, [6, 9]));
});

test('below the minimum speed nothing is reported', () => {
  const tr = new SlipTracker(P, { minSpeed: 30 });
  const slow = { ...stateFor(7, 4, { V: 8 }), t: 0 }; // 28.8 km/h
  assert.equal(tr.update(slow).valid, false);
  assert.equal(tr.update({ ...stateFor(7, 4, { V: 9 }), t: 0.02 }).valid, true);
  assert.equal(slipAngles({ vx: 0, vy: 0, r: 0, steer: 0 }, P), null);
});

test('smoothing: 0.1 s time constant', () => {
  const tr = new SlipTracker(P, { alertFront: false, alertRear: false });
  tr.update({ ...stateFor(0, 0), t: 0 });
  let o;
  for (let i = 1; i <= 6; i++) o = tr.update({ ...stateFor(10, 0), t: i / 60 });
  near(o.front, 10 * (1 - Math.exp(-1)), 0.05);
});

test('alerts hold on every sample while in the window, per axle', () => {
  const both = new SlipTracker(P), frontOnly = new SlipTracker(P, { alertRear: false });
  for (let i = 0; i < 60; i++) {
    assert.deepEqual(both.update({ ...stateFor(7, 7), t: i / 60 }).alerts, ['front', 'rear']);
    assert.deepEqual(frontOnly.update({ ...stateFor(7, 7), t: i / 60 }).alerts, ['front']);
  }
  const out = new SlipTracker(P).update({ ...stateFor(12, 2), t: 0 });
  assert.deepEqual(out.alerts, []);
});

test('alerts end 0.2 s after leaving the window, and at once when too slow', () => {
  const tr = new SlipTracker(P, { smoothing: 1e-6 });
  tr.update({ ...stateFor(7, 0), t: 100 });
  assert.deepEqual(tr.update({ ...stateFor(12, 0), t: 100.15 }).alerts, ['front']);
  assert.deepEqual(tr.update({ ...stateFor(12, 0), t: 100.25 }).alerts, []);
  tr.update({ ...stateFor(7, 0), t: 100.3 });
  assert.deepEqual(tr.update({ ...stateFor(7, 0, { V: 5 }), t: 100.32 }).alerts, []);
  assert.deepEqual(tr.update({ ...stateFor(12, 0), t: 100.34 }).alerts, []);
  tr.update({ ...stateFor(7, 0), t: 100.4 });
  assert.deepEqual(tr.update({ ...stateFor(12, 0), t: 1 }).alerts, [], 'session clock restarted');
});

test('profiles: MX-5 matches the iRacing car path', () => {
  const profiles = defaultProfiles();
  assert.equal(profileForCar(profiles, 'mx5 mx52016').id, 'mx5-cup');
  assert.equal(profileForCar(profiles, 'ferrari296gt3'), null);
  profiles['mx5-cup'].front[0] = 1;
  assert.equal(MX5_CUP.front[0], 6, 'defaults are copied, not shared');
});

const SESSION = `---
WeekendInfo:
 TrackDisplayName: Okayama International Circuit
DriverInfo:
 DriverCarIdx: 1
 Drivers:
 - CarIdx: 0
   CarScreenName: Pace car
   CarPath: safety pcporsche911cup
 - CarIdx: 1
   CarScreenName: Global Mazda MX-5 Cup
   CarPath: mx5 mx52016
...
`;

// Two laps of a 60 Hz recording, a left-hand constant-radius "track".
function fakeLapFile() {
  const ch = Object.fromEntries(IBT_CHANNELS.map((k) => [k, { type: k === 'Lap' ? 2 : k === 'IsOnTrack' ? 1 : k === 'SessionTime' ? 5 : 4, values: [] }]));
  const lapTime = 20, hz = 60;
  for (let i = 0; i < 2.5 * lapTime * hz; i++) {
    const t = i / hz;
    const lapF = t / lapTime;
    const st = stateFor(5 + 3 * Math.sin(lapF * 2 * Math.PI), 4);
    ch.SessionTime.values.push(t);
    ch.Lap.values.push(Math.floor(lapF) + 1);
    ch.LapDistPct.values.push(lapF % 1);
    ch.Speed.values.push(st.speed);
    ch.VelocityX.values.push(st.vx);
    ch.VelocityY.values.push(st.vy);
    ch.YawRate.values.push(st.r);
    ch.SteeringWheelAngle.values.push(st.steer);
    ch.Brake.values.push(0);
    ch.Throttle.values.push(0.5);
    ch.IsOnTrack.values.push(1);
  }
  return writeIbt(ch, { sessionInfo: SESSION });
}

test('.ibt: write, read back, find the car, split laps, plot slip', () => {
  const data = readIbt(fakeLapFile(), IBT_CHANNELS);
  assert.equal(data.hz, 60);
  assert.equal(data.length, 3000);
  assert.equal(data.car.path, 'mx5 mx52016');
  assert.equal(data.track, 'Okayama International Circuit');
  const laps = splitLaps(samplesFromIbt(data));
  assert.deepEqual(laps.map((l) => [l.lap, l.complete]), [[1, true], [2, true], [3, false]]);
  near(laps[0].time, 20, 0.05);
  const pts = lapSlip(laps[1].samples, P);
  assert.ok(pts.length > 1100);
  const quarter = pts.find((p) => p.dist >= 25);
  near(quarter.front, 8, 0.2);
  near(quarter.rear, 4, 0.05);
  const sum = lapSummary(pts, P);
  assert.ok(sum.frontIn > 0.3 && sum.frontIn < 0.8, `${sum.frontIn}`);
  assert.equal(sum.rearIn, 0);
  near(sum.frontPeak, 8, 0.1);
});

test('.ibt: 360 Hz files are thinned to 60 Hz, and junk is refused', () => {
  const ch = { SessionTime: { type: 5, values: Array.from({ length: 720 }, (_, i) => i / 360) } };
  const data = readIbt(writeIbt(ch, { tickRate: 360 }), ['SessionTime', 'Missing']);
  assert.equal(data.hz, 60);
  assert.equal(data.length, 120);
  near(data.channels.SessionTime[1], 6 / 360);
  assert.equal(data.channels.Missing, null);
  assert.throws(() => readIbt(new ArrayBuffer(400), ['Speed']));
  assert.deepEqual(carFromSessionInfo('nothing'), { path: '', name: '' });
});
