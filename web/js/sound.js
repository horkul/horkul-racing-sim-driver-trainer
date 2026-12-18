// Sound: every cue is generated with the Web Audio API, no sound files.
// Browsers only allow audio after a click, so the app turns it on from the
// "Sound on" button. Cues keep playing when the tab is in the background.

export class Sound {
  constructor() {
    this.ctx = null;
    this.on = false;
  }

  enable() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.ctx.resume();
    this.on = true;
  }
  disable() { this.on = false; this.stopFlute(); }
  toggle() { if (this.on) this.disable(); else this.enable(); return this.on; }

  tone(freq, dur, { type = 'sine', gain = 0.18, delay = 0 } = {}) {
    if (!this.on || !this.ctx) return;
    const t = this.ctx.currentTime + delay;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.ctx.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  // Named cues from the requirements.
  countdownBeep(last = false) { this.tone(last ? 1320 : 880, 0.09); }
  tooMuch() { this.tone(220, 0.06, { type: 'triangle', gain: 0.2 }); }   // low beep: release faster
  tooLittle() { this.tone(880, 0.05, { gain: 0.14 }); }                    // high beep: hold it longer
  missed() { this.tone(300, 0.07, { type: 'triangle' }); this.tone(300, 0.07, { type: 'triangle', delay: 0.1 }); }
  click() { this.tone(1600, 0.025, { type: 'square', gain: 0.1 }); }       // jerk or correction
  slipFront() { this.tone(520, 0.05); }
  slipRear() { this.tone(1040, 0.05); }
  score(score) {
    if (score >= 85) { this.tone(660, 0.12); this.tone(990, 0.22, { delay: 0.11 }); }
    else if (score >= 60) this.tone(660, 0.18);
    else this.tone(170, 0.3, { type: 'sawtooth', gain: 0.12 });
  }
  // Continuous flute-like note whose pitch follows a steering angle.
  startFlute(volume = 0.5) {
    if (!this.on || !this.ctx) return null;
    if (this.flute) this.flute.stop();
    this.flute = new Flute(this.ctx, volume);
    return this.flute;
  }
  stopFlute() { if (this.flute) { this.flute.stop(); this.flute = null; } }
  test() { this.tone(660, 0.1); this.tone(990, 0.15, { delay: 0.1 }); }
}

// Pitch for a steering angle: D4 at centre, one octave up per 180 degrees of
// wheel, the same left or right.
export const FLUTE_BASE = 293.66;
export const fluteFreq = (deg) => FLUTE_BASE * 2 ** (Math.min(Math.abs(deg), 540) / 180);

// A soft flute-like voice: a sine, a quieter overtone an octave up, and a
// faint breath of band-passed noise. Gentle attack and release, and the pitch
// glides with a ~20 ms time constant so it never clicks.
class Flute {
  constructor(ctx, volume) {
    this.ctx = ctx;
    const t = ctx.currentTime;
    this.out = ctx.createGain();
    this.out.gain.setValueAtTime(0, t);
    this.out.connect(ctx.destination);
    this.level = 0.16;
    this.setVolume(volume, 0.08);
    this.o1 = ctx.createOscillator();
    this.o2 = ctx.createOscillator();
    this.o1.type = 'sine';
    this.o2.type = 'sine';
    const g2 = ctx.createGain();
    g2.gain.value = 0.18;
    this.o1.connect(this.out);
    this.o2.connect(g2).connect(this.out);
    // Breath: looped white noise through a band-pass that tracks the pitch.
    const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    this.noise = ctx.createBufferSource();
    this.noise.buffer = buf;
    this.noise.loop = true;
    this.bp = ctx.createBiquadFilter();
    this.bp.type = 'bandpass';
    this.bp.Q.value = 2;
    const gn = ctx.createGain();
    gn.gain.value = 0.05;
    this.noise.connect(this.bp).connect(gn).connect(this.out);
    this.setAngle(0, true);
    this.o1.start(t); this.o2.start(t); this.noise.start(t);
  }
  setAngle(deg, now = false) {
    const f = fluteFreq(deg);
    const t = this.ctx.currentTime;
    for (const [param, v] of [[this.o1.frequency, f], [this.o2.frequency, 2 * f], [this.bp.frequency, f]]) {
      if (now) param.setValueAtTime(v, t); else param.setTargetAtTime(v, t, 0.02);
    }
  }
  setVolume(v, fade = 0.05) {
    const t = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setTargetAtTime(Math.max(0, Math.min(1, v)) * this.level, t, fade);
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    const t = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setTargetAtTime(0, t, 0.08);
    for (const n of [this.o1, this.o2, this.noise]) n.stop(t + 0.6);
    setTimeout(() => this.out.disconnect(), 800);
  }
}
