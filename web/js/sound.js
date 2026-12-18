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
  disable() { this.on = false; }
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
  test() { this.tone(660, 0.1); this.tone(990, 0.15, { delay: 0.1 }); }
}
