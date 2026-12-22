import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanVolume, volumeGain } from '../web/js/sound.js';
import { Store } from '../web/js/storage.js';

test('volume: 50% is unchanged, 100% doubles, 0% is silent', () => {
  assert.deepEqual([0, 50, 100].map(volumeGain), [0, 1, 2]);
});

test('volume stays within 0 to 100 in steps of 10, and bad values fall back', () => {
  assert.deepEqual([-10, 34, 110].map(cleanVolume), [0, 30, 100]);
  assert.deepEqual([undefined, null, '80', NaN].map(cleanVolume), [50, 50, 50, 50]);
});

test('volume is remembered, and older saves start at 50%', () => {
  const m = new Map([['irdt.v1', '{"version":1}']]);
  const backend = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  const s = new Store(backend);
  assert.equal(s.get('volume'), 50);
  s.set('volume', 80);
  assert.equal(new Store(backend).get('volume'), 80);
});
