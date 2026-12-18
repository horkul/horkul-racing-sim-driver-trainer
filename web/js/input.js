// Input layer: reads the wheel and pedals and hands the rest of the app one
// sample per frame: { t, steerDeg, gas, brake, clutch, connected }.
// Pedals are 0..100 (% of travel), steering is degrees of wheel rotation,
// t is seconds. The mapping maths is pure so it can be tested in Node.

export const PEDALS = ['gas', 'brake', 'clutch'];
export const CONTROLS = ['steer', ...PEDALS];

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function defaultMapping() {
  return {
    steer: { axis: null, center: 0, rotation: 900, invert: false },
    gas: { axis: null, released: -1, pressed: 1 },
    brake: { axis: null, released: -1, pressed: 1 },
    clutch: { axis: null, released: -1, pressed: 1 },
  };
}

// A pedal axis -> 0..100 % of travel, whichever way round the axis runs.
export function pedalPercent(raw, cal) {
  const span = cal.pressed - cal.released;
  if (!Number.isFinite(raw) || Math.abs(span) < 1e-6) return 0;
  return clamp((100 * (raw - cal.released)) / span, 0, 100);
}

// A steering axis (-1..1 over the wheel's full rotation) -> degrees.
// Positive = turning right.
export function steerDegrees(raw, cal) {
  if (!Number.isFinite(raw)) return 0;
  const deg = (raw - (cal.center || 0)) * (cal.rotation / 2);
  return cal.invert ? -deg : deg;
}

// Apply a mapping to a raw axes array.
export function applyMapping(axes, mapping, t) {
  const read = (c) => (mapping[c].axis === null || mapping[c].axis === undefined ? NaN : axes[mapping[c].axis]);
  return {
    t,
    connected: true,
    steerDeg: steerDegrees(read('steer'), mapping.steer),
    gas: pedalPercent(read('gas'), mapping.gas),
    brake: pedalPercent(read('brake'), mapping.brake),
    clutch: pedalPercent(read('clutch'), mapping.clutch),
  };
}

// "Detect": the axis that moved most between a snapshot and now.
export function detectAxis(before, after, minChange = 0.3) {
  let best = null;
  let bestDelta = minChange;
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    const d = Math.abs(after[i] - before[i]);
    if (d > bestDelta) { bestDelta = d; best = i; }
  }
  return best;
}

// Tracks the extremes an axis reaches while the driver works a control, so
// "Detect" also works when the axis is moved back before the snapshot ends.
export class AxisWatcher {
  constructor(axes) {
    this.start = [...axes];
    this.min = [...axes];
    this.max = [...axes];
  }
  update(axes) {
    axes.forEach((v, i) => {
      if (v < this.min[i]) this.min[i] = v;
      if (v > this.max[i]) this.max[i] = v;
    });
  }
  best(minChange = 0.3) {
    let best = null;
    let bestRange = minChange;
    this.start.forEach((_, i) => {
      const r = this.max[i] - this.min[i];
      if (r > bestRange) { bestRange = r; best = i; }
    });
    return best;
  }
}

// ---------------------------------------------------------------------------
// Sources. Each has start(onSample), stop(), and devices().
// ---------------------------------------------------------------------------

// The browser Gamepad API. Controllers only appear after they are touched
// once with the page in front, and are only reported while it stays in front.
export class GamepadSource {
  constructor(getMapping, getDeviceId) {
    this.getMapping = getMapping;
    this.getDeviceId = getDeviceId;
    this.running = false;
    this.raw = null; // latest raw pad, for the Setup panel
  }
  devices() {
    if (!navigator.getGamepads) return [];
    return [...navigator.getGamepads()].filter(Boolean).map((p) => ({
      index: p.index, id: p.id, axes: [...p.axes], buttons: p.buttons.length,
    }));
  }
  pad() {
    const id = this.getDeviceId();
    const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
    return pads.find((p) => p.id === id) || null;
  }
  start(onSample) {
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      const p = this.pad();
      this.raw = p ? [...p.axes] : null;
      const t = performance.now() / 1000;
      if (p) onSample(applyMapping(p.axes, this.getMapping(p.id), t));
      else onSample({ t, connected: false, steerDeg: 0, gas: 0, brake: 0, clutch: 0 });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  stop() { this.running = false; }
}

// A scripted wheel for tests and for trying the app without hardware.
// script(t) returns { steerDeg, gas, brake, clutch }.
export class FakeSource {
  constructor(script, { hz = 60 } = {}) {
    this.script = script;
    this.hz = hz;
    this.timer = null;
  }
  devices() { return [{ index: 0, id: 'Fake wheel (demo)', axes: [0, 0, 0, 0], buttons: 0 }]; }
  start(onSample) {
    const t0 = performance.now() / 1000;
    this.timer = setInterval(() => {
      const t = performance.now() / 1000;
      onSample({ t, connected: true, ...this.script(t - t0) });
    }, 1000 / this.hz);
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}

// A gentle demo driver: brake stops with a trail-off, and smooth turn-ins.
export function demoScript(s) {
  const cycle = s % 8;
  const brake = cycle < 1 ? 85 : cycle < 2.5 ? 85 * (1 - (cycle - 1) / 1.5) : 0;
  const gas = cycle > 5 && cycle < 7.5 ? 100 : 0;
  const turn = cycle < 1.2 ? 0 : cycle < 4.5 ? 120 * Math.min(1, ((cycle - 1.2) / 0.6) ** 2) : 120 * Math.exp(-(cycle - 4.5) / 0.3);
  const clutch = cycle > 7.5 ? 100 : 0;
  return { steerDeg: turn, gas, brake, clutch };
}
