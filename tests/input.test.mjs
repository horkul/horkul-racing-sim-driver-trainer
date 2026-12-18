import test from 'node:test';
import assert from 'node:assert/strict';
import { pedalPercent, steerDegrees, applyMapping, detectAxis, AxisWatcher, defaultMapping } from '../web/js/input.js';
import { Store, STORAGE_KEY, HISTORY_LIMIT } from '../web/js/storage.js';

test('pedal maps either axis direction to 0..100%', () => {
  assert.equal(pedalPercent(-1, { released: -1, pressed: 1 }), 0);
  assert.equal(pedalPercent(1, { released: -1, pressed: 1 }), 100);
  assert.equal(pedalPercent(0, { released: -1, pressed: 1 }), 50);
  // Inverted axis: released at +1.
  assert.equal(pedalPercent(1, { released: 1, pressed: -1 }), 0);
  assert.equal(pedalPercent(-0.5, { released: 1, pressed: -1 }), 75);
  // Clamped past the end points, safe on bad input.
  assert.equal(pedalPercent(1.2, { released: -1, pressed: 1 }), 100);
  assert.equal(pedalPercent(NaN, { released: -1, pressed: 1 }), 0);
  assert.equal(pedalPercent(0.3, { released: 0.3, pressed: 0.3 }), 0);
});

test('steering maps -1..1 over the wheel rotation, with centre and invert', () => {
  const cal = { center: 0, rotation: 900, invert: false };
  assert.equal(steerDegrees(1, cal), 450);
  assert.equal(steerDegrees(-0.2, cal), -90);
  assert.equal(steerDegrees(1, { ...cal, invert: true }), -450);
  assert.equal(steerDegrees(0.02, { ...cal, center: 0.02 }), 0);
  assert.equal(steerDegrees(NaN, cal), 0);
});

test('applyMapping reads the mapped axes and leaves unmapped controls at 0', () => {
  const m = defaultMapping();
  m.steer.axis = 0; m.brake.axis = 2; m.brake.released = 1; m.brake.pressed = -1;
  const s = applyMapping([0.1, 0.9, 0], m, 12.5);
  assert.equal(s.t, 12.5);
  assert.equal(s.steerDeg, 45);
  assert.equal(s.brake, 50);
  assert.equal(s.gas, 0);
  assert.equal(s.clutch, 0);
});

test('detect finds the axis that moved', () => {
  assert.equal(detectAxis([0, -1, 0], [0.01, 0.8, 0.02]), 1);
  assert.equal(detectAxis([0, 0], [0.05, 0.1]), null);
  const w = new AxisWatcher([0, -1, 0]);
  w.update([0.02, 1, 0]);  // pressed...
  w.update([0.01, -1, 0]); // ...and released again before the end
  assert.equal(w.best(), 1);
  assert.equal(w.min[1], -1);
  assert.equal(w.max[1], 1);
});

class MemStore { constructor() { this.m = new Map(); } getItem(k) { return this.m.get(k) ?? null; } setItem(k, v) { this.m.set(k, v); } }

test('store keeps mappings per device and survives a reload', () => {
  const mem = new MemStore();
  const a = new Store(mem);
  const m = a.mapping('MOZA R9 Base');
  m.brake.axis = 3;
  a.setMapping('MOZA R9 Base', m);
  a.set('mode', 'trail');
  const b = new Store(mem);
  assert.equal(b.mapping('MOZA R9 Base').brake.axis, 3);
  assert.equal(b.mapping('Other pad').brake.axis, null);
  assert.equal(b.get('mode'), 'trail');
});

test('store caps history and recovers from corrupt data', () => {
  const mem = new MemStore();
  const s = new Store(mem);
  for (let i = 0; i < HISTORY_LIMIT + 5; i++) s.addHistory('steer', { score: i });
  assert.equal(s.get('history').steer.length, HISTORY_LIMIT);
  assert.equal(s.get('history').steer[0].score, 5);
  mem.setItem(STORAGE_KEY, '{not json');
  const t = new Store(mem);
  assert.equal(t.get('mode'), 'steer');
});

test('export and import round-trip, and reject other files', () => {
  const s = new Store(new MemStore());
  s.set('mode', 'slip');
  const json = s.exportJson();
  const t = new Store(new MemStore());
  t.importJson(json);
  assert.equal(t.get('mode'), 'slip');
  assert.throws(() => t.importJson('{"hello":1}'));
});
