// Slip angle estimates from iRacing telemetry, with a bicycle model.
// No DOM here; used by the live view, the .ibt replay and the tests.
//
//   a = L(1 - w_f), b = L w_f, delta = SteeringWheelAngle / steering ratio
//   alpha_f = atan((v_y + a r) / v_x) - delta
//   alpha_r = atan((v_y - b r) / v_x)
//
// iRacing channels (car frame): VelocityX forward, VelocityY to the left,
// YawRate counter-clockwise (left), SteeringWheelAngle positive to the left,
// all in m/s, rad/s and rad. With every quantity left-positive the formula
// above holds as written. Checking these signs against a recorded lap is
// task 4.8.

const DEG = 180 / Math.PI;

// iRacing Mazda MX-5 Cup. iRacing doesn't publish these: wheelbase and weight
// split are the ND road car's (2310 mm, 53/47), steering ratio is the ND's
// 15.5:1. Target windows are a starting point for the driver to tune.
export const MX5_CUP = {
  id: 'mx5-cup',
  name: 'Mazda MX-5 Cup',
  match: 'mx5',           // matched against the iRacing CarPath, e.g. "mx5 mx52016"
  wheelbase: 2.31,        // m
  frontWeight: 0.53,      // share of weight on the front axle
  steeringRatio: 15.5,    // steering wheel angle : road wheel angle
  front: [6, 9],          // target window, degrees
  rear: [6, 9],
};

export const SLIP_DEFAULTS = {
  profile: MX5_CUP.id,
  autoProfile: true,      // pick the profile from the car iRacing reports
  minSpeed: 30,           // km/h; below this the estimate is ignored
  smoothing: 0.1,         // s, first-order low-pass
  alertFront: true,
  alertRear: true,
  alertHold: 0.2,         // s an alert note is kept after leaving the window
};

export const defaultProfiles = () => ({ [MX5_CUP.id]: { ...MX5_CUP, front: [...MX5_CUP.front], rear: [...MX5_CUP.rear] } });

// The profile whose match text appears in the car path, if any.
export function profileForCar(profiles, carPath) {
  const path = (carPath || '').toLowerCase();
  if (!path) return null;
  return Object.values(profiles).find((p) => p.match && path.includes(p.match.toLowerCase())) || null;
}

// Signed slip angles in degrees, or null when the car isn't moving forward.
// s: { vx, vy, r, steer } in m/s, m/s, rad/s, rad.
export function slipAngles(s, p) {
  if (!(s.vx > 0.5)) return null;
  const a = p.wheelbase * (1 - p.frontWeight);
  const b = p.wheelbase * p.frontWeight;
  const delta = s.steer / p.steeringRatio;
  return {
    front: (Math.atan((s.vy + a * s.r) / s.vx) - delta) * DEG,
    rear: Math.atan((s.vy - b * s.r) / s.vx) * DEG,
  };
}

// Front minus rear slip angle size. Positive reads as understeer.
export function balance(front, rear) {
  const d = Math.abs(front) - Math.abs(rear);
  return { value: d, label: d > 1 ? 'understeer' : d < -1 ? 'oversteer' : 'neutral' };
}

export const inWindow = (deg, [lo, hi]) => Math.abs(deg) >= lo && Math.abs(deg) <= hi;

// Streaming estimate: low-speed filter, smoothing and alert timing.
// update() takes { t, vx, vy, r, steer, speed } (speed in m/s) and returns
// { valid, front, rear, balance, alerts: ['front'|'rear'] }, where alerts lists
// the axles whose note should be sounding now.
export class SlipTracker {
  constructor(profile, cfg = {}) {
    this.profile = profile;
    this.cfg = { ...SLIP_DEFAULTS, ...cfg };
    this.reset();
  }
  reset() {
    this.prevT = null;
    this.front = null;
    this.rear = null;
    this.lastIn = { front: -Infinity, rear: -Infinity };
  }
  update(s) {
    const out = { valid: false, front: null, rear: null, balance: null, alerts: [] };
    const speedKmh = (s.speed ?? s.vx) * 3.6;
    const raw = speedKmh >= this.cfg.minSpeed ? slipAngles(s, this.profile) : null;
    if (!raw) { this.reset(); this.prevT = s.t; return out; }
    if (this.front == null || this.prevT == null || s.t <= this.prevT || s.t - this.prevT > 0.5) {
      this.front = raw.front; this.rear = raw.rear;
    } else {
      const k = 1 - Math.exp(-(s.t - this.prevT) / this.cfg.smoothing);
      this.front += k * (raw.front - this.front);
      this.rear += k * (raw.rear - this.rear);
    }
    this.prevT = s.t;
    out.valid = true;
    out.front = this.front;
    out.rear = this.rear;
    out.balance = balance(this.front, this.rear);
    for (const axle of ['front', 'rear']) {
      const on = axle === 'front' ? this.cfg.alertFront : this.cfg.alertRear;
      if (inWindow(this[axle], this.profile[axle])) this.lastIn[axle] = s.t;
      const since = s.t - this.lastIn[axle]; // negative if the session clock restarted
      if (on && since >= 0 && since <= this.cfg.alertHold) out.alerts.push(axle);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// .ibt analysis
// ---------------------------------------------------------------------------
export const IBT_CHANNELS = ['SessionTime', 'Lap', 'LapDistPct', 'Speed', 'VelocityX', 'VelocityY', 'YawRate', 'SteeringWheelAngle', 'Brake', 'Throttle', 'IsOnTrack'];

// Turn .ibt channels into samples the tracker understands.
export function samplesFromIbt(data) {
  const c = data.channels;
  for (const k of ['VelocityX', 'VelocityY', 'YawRate', 'SteeringWheelAngle']) {
    if (!c[k]) throw new Error(`This .ibt file has no ${k} channel`);
  }
  const out = new Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = {
      t: c.SessionTime ? c.SessionTime[i] : i / data.hz,
      vx: c.VelocityX[i], vy: c.VelocityY[i], r: c.YawRate[i], steer: c.SteeringWheelAngle[i],
      speed: c.Speed ? c.Speed[i] : c.VelocityX[i],
      lap: c.Lap ? c.Lap[i] : 0,
      dist: c.LapDistPct ? c.LapDistPct[i] : 0,
      onTrack: c.IsOnTrack ? !!c.IsOnTrack[i] : true,
    };
  }
  return out;
}

// Split into laps. A lap counts as complete when it runs from near the line
// (dist < 5%) to near the line again (> 95%) on track.
export function splitLaps(samples) {
  const laps = new Map();
  for (const s of samples) {
    if (!s.onTrack) continue;
    if (!laps.has(s.lap)) laps.set(s.lap, []);
    laps.get(s.lap).push(s);
  }
  return [...laps.entries()].map(([lap, ss]) => {
    const dists = ss.map((s) => s.dist);
    const complete = ss.length > 10 && Math.min(...dists.slice(0, 10)) < 0.05 && Math.max(...dists.slice(-10)) > 0.95;
    return { lap, samples: ss, complete, time: ss[ss.length - 1].t - ss[0].t };
  });
}

// Slip angles over one lap: [{ dist (0..100), front, rear }] where valid.
export function lapSlip(lapSamples, profile, cfg = {}) {
  const tr = new SlipTracker(profile, { ...cfg, alertFront: false, alertRear: false });
  const pts = [];
  for (const s of lapSamples) {
    const o = tr.update(s);
    if (o.valid) pts.push({ dist: s.dist * 100, t: s.t, front: o.front, rear: o.rear });
  }
  return pts;
}

// Share of the valid samples with each axle in its window, and peak sizes.
export function lapSummary(pts, profile) {
  const n = pts.length || 1;
  const share = (axle) => pts.filter((p) => inWindow(p[axle], profile[axle])).length / n;
  const peak = (axle) => pts.reduce((m, p) => Math.max(m, Math.abs(p[axle])), 0);
  return { frontIn: share('front'), rearIn: share('rear'), frontPeak: peak('front'), rearPeak: peak('rear') };
}
