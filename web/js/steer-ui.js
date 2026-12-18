// Steering drill screen: settings, guide wheel, live chart, scorecard.
import { SteeringSession, STEER_DEFAULTS } from './steer.js';
import { steerTarget, steerTimeline } from './curves.js';
import { lineChart, scoreBars, COLORS } from './charts.js';

const FORMAT = {
  angle: (v) => `${v}°`, T: (v) => `${(+v).toFixed(2)} s`, hold: (v) => `${(+v).toFixed(1)} s`,
  tauIn: (v) => `${(+v).toFixed(2)} s`, tauOut: (v) => `${(+v).toFixed(2)} s`,
};
const scoreClass = (s) => (s >= 85 ? 'good' : s >= 60 ? 'ok' : 'bad');
const deg = (v) => `${Math.round(v)}°`;
const rows = (pairs) => pairs.map(([k, v]) => `<span>${k}</span><b>${v}</b>`).join('');
const lagText = (lag) => (Math.abs(lag) < 0.03 ? 'on time' : `${Math.round(Math.abs(lag) * 1000)} ms ${lag > 0 ? 'late' : 'early'}`);

export function initSteer(app) {
  const root = document.querySelector('[data-panel="steer"]');
  const $ = (sel) => root.querySelector(sel);
  const store = app.store;
  const settings = store.get('settings');
  const cfg = { ...STEER_DEFAULTS, ...(settings.steer || {}), ranges: { ...STEER_DEFAULTS.ranges, ...((settings.steer || {}).ranges || {}) } };
  const snd = { click: true, chime: true, ...(cfg.sound || {}) };
  const save = () => { settings.steer = { ...cfg, sound: snd }; store.set('settings', settings); };

  let session = null;
  let live = null;     // last update() output
  let lastRep = null;
  let you = 0;

  // ---- settings ----
  root.querySelectorAll('[data-cfg]').forEach((el) => {
    const k = el.dataset.cfg;
    const out = root.querySelector(`[data-out="${k}"]`);
    if (el.type === 'checkbox') el.checked = !!cfg[k]; else el.value = cfg[k];
    if (out) out.textContent = FORMAT[k](cfg[k]);
    el.addEventListener('input', () => {
      cfg[k] = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : Number(el.value);
      if (out) out.textContent = FORMAT[k](cfg[k]);
      save(); drawIdle();
    });
  });
  root.querySelectorAll('[data-range]').forEach((el) => {
    const [k, i] = el.dataset.range.split('.');
    el.value = cfg.ranges[k][+i];
    el.addEventListener('change', () => {
      const r = [...cfg.ranges[k]]; r[+i] = Number(el.value);
      if (r[0] > r[1]) r.reverse();
      cfg.ranges[k] = r; save();
    });
  });
  root.querySelectorAll('[data-snd]').forEach((el) => {
    el.checked = snd[el.dataset.snd];
    el.addEventListener('change', () => { snd[el.dataset.snd] = el.checked; save(); });
  });
  const lockSettings = (on) => root.querySelectorAll('.side input, .side select').forEach((el) => { if (!el.dataset.snd) el.disabled = on; });

  // ---- start / stop ----
  const btn = $('[data-act="start"]');
  btn.addEventListener('click', () => (session ? stop() : start()));
  $('[data-act="again"]').addEventListener('click', () => { $('[data-view="card"]').hidden = true; drawIdle(); });

  function start() {
    session = new SteeringSession(cfg);
    session.start(app.sample ? app.sample.t : performance.now() / 1000);
    lastRep = null;
    btn.textContent = 'Stop'; btn.classList.add('stop');
    lockSettings(true);
    setText('status', 'Get ready');
    const tg = session.target;
    setText('sub', `${deg(Math.abs(tg.angle))} ${tg.angle < 0 ? 'left' : 'right'}, turn-in ${tg.T.toFixed(2)} s`);
  }

  function stop() {
    const card = session.stop();
    session = null;
    btn.textContent = 'Start'; btn.classList.remove('stop');
    lockSettings(false);
    setText('status', 'Ready');
    setText('sub', 'Press Start, then follow the blue wheel.');
    if (card.reps > 0) {
      store.addHistory('steer', {
        reps: card.reps, avg: card.avg, best: card.best, shape: card.shape, timing: card.timing,
        lag: card.lag, jerks: card.jerks, corrections: card.corrections, target: card.target, score: card.avg,
      });
      showCard(card);
    }
    drawHistory();
  }

  // ---- per-sample ----
  app.onSample((s) => {
    you = s.connected ? s.steerDeg : 0;
    if (!session) return;
    live = session.update(s.t, you);
    for (const e of live.events) {
      if (e.type === 'beep') app.sound.countdownBeep(e.last);
      else if ((e.type === 'jerk' || e.type === 'correction') && snd.click) app.sound.click();
      else if (e.type === 'rep-done') { lastRep = e.result; showRep(e.result, e.index); if (snd.chime) app.sound.score(e.result.score); }
    }
  });

  // ---- drawing ----
  function setText(k, v) { $(`[data-val="${k}"]`).textContent = v; }

  function showRep(r, i) {
    const el = $('[data-val="score"]');
    el.textContent = r.score; el.className = 'score ' + scoreClass(r.score);
    $('[data-val="breakdown"]').innerHTML = rows([
      ['Repetition', i], ['Shape', r.shapeScore], ['Timing', `${r.timingScore} (${lagText(r.lag)})`],
      ['Off the guide', `${r.offDeg.toFixed(1)}°`], ['Jerks', r.jerks], ['Corrections', r.corrections],
    ]);
  }

  function showCard(c) {
    $('[data-view="card"]').hidden = false;
    const dir = c.target.angle < 0 ? 'left' : 'right';
    $('[data-val="card-stats"]').innerHTML = [
      ['Repetitions', c.reps], ['Average', c.avg], ['Best', c.best], ['Shape', c.shape],
      ['Timing', `${c.timing}`], ['You were', lagText(c.lag)], ['Jerks', c.jerks], ['Corrections', c.corrections],
      ['Target', `${deg(Math.abs(c.target.angle))} ${dir}`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    requestAnimationFrame(() => {
      const pts = (arr) => arr.map((v, i) => [(i * c.duration) / (arr.length - 1), v]);
      const all = [...c.expected, ...c.average];
      lineChart($('[data-chart="card"]'), {
        xMax: c.duration, yMin: Math.min(0, ...all) - 5, yMax: Math.max(0, ...all) + 5, yUnit: '°',
        series: [
          { points: pts(c.expected), color: COLORS.target, width: 2, dash: [6, 4] },
          { points: pts(c.average), color: COLORS.input, width: 2.5 },
        ],
        note: `Average of ${c.reps} repetition${c.reps === 1 ? '' : 's'}`,
      });
      scoreBars($('[data-chart="card-bars"]'), c.scores);
    });
  }

  function drawHistory() {
    const list = store.get('history').steer || [];
    const scores = list.map((h) => h.avg);
    const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : '–';
    $('[data-val="stats"]').innerHTML = `<span>Sessions<b>${scores.length}</b></span><span>Average<b>${avg}</b></span><span>Best<b>${scores.length ? Math.max(...scores) : '–'}</b></span>`;
    scoreBars($('[data-chart="hist"]'), scores);
  }

  // Chart of the current (or next) repetition: guide curve plus your trace.
  function drawRepChart() {
    const target = session ? session.target : { ...cfg, angle: cfg.direction === 'left' ? -cfg.angle : cfg.angle };
    const tl = steerTimeline(target);
    const dur = tl.end + 0.25;
    const guide = [];
    for (let t = 0; t <= dur; t += 1 / 60) guide.push([t, steerTarget(t, target).angle]);
    const trace = session && session.state === 'rep' ? session.trace : lastRep ? lastRep.trace : [];
    const lo = Math.min(0, target.angle, ...trace.map(([, a]) => a)) - 5;
    const hi = Math.max(0, target.angle, ...trace.map(([, a]) => a)) + 5;
    lineChart($('[data-chart="rep"]'), {
      xMax: dur, yMin: lo, yMax: hi, yUnit: '°',
      series: [
        { points: guide, color: COLORS.target, width: 2, dash: [6, 4] },
        { points: trace.filter(([t]) => t <= dur), color: COLORS.input, width: 2.5 },
      ],
      note: session ? (session.state === 'rep' ? 'This repetition' : 'Last repetition') : 'Target for the next session',
    });
  }
  function drawIdle() { if (!session) drawRepChart(); }

  function frame() {
    if (root.classList.contains('active')) {
      const guide = session && live && session.state === 'rep' ? live.guide : 0;
      root.querySelector('[data-wheel="guide"]').style.transform = `rotate(${guide}deg)`;
      root.querySelector('[data-wheel="you"]').style.transform = `rotate(${you}deg)`;
      setText('guide', deg(guide));
      setText('you', deg(you));
      if (session && live) {
        if (session.state === 'pause') setText('status', live.countdown > 0 ? String(live.countdown) : 'Go');
        else if (session.state === 'rep') setText('status', `Rep ${session.reps.length + 1}`);
      }
      if (session) drawRepChart();
    }
    requestAnimationFrame(frame);
  }

  app.steerSession = () => session; // for tests and the console
  drawIdle();
  drawHistory();
  requestAnimationFrame(frame);
  window.addEventListener('resize', () => { drawIdle(); drawHistory(); });
  return { redraw: () => { drawIdle(); drawHistory(); } };
}
