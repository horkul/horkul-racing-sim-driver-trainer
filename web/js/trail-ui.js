// Trail braking drill screen: settings, brake meter, live chart, scorecard.
import { TrailSession, TRAIL_DEFAULTS, PRESETS, attemptTarget } from './trail.js';
import { releaseTarget } from './curves.js';
import { lineChart, scoreBars, COLORS } from './charts.js';

const FORMAT = {
  startPct: (v) => `${v}%`, endPct: (v) => `${v}%`, releaseTime: (v) => `${(+v).toFixed(1)} s`, band: (v) => `±${v}%`,
};
const BAND_FILL = 'rgba(94, 200, 255, 0.16)';
const scoreClass = (s) => (s >= 85 ? 'good' : s >= 60 ? 'ok' : 'bad');
const pct = (v) => `${Math.round(v)}%`;
const rows = (pairs) => pairs.map(([k, v]) => `<span>${k}</span><b>${v}</b>`).join('');
const curveName = { linear: 'linear', exponential: 'exponential', late: 'late' };
const targetText = (tg) => `${tg.startPct}% → ${tg.endPct}% in ${tg.releaseTime.toFixed(1)} s, ${curveName[tg.curve]}`;

export function initTrail(app) {
  const root = document.querySelector('[data-panel="trail"]');
  const $ = (sel) => root.querySelector(sel);
  const store = app.store;
  const settings = store.get('settings');
  const saved = settings.trail || {};
  const cfg = { ...TRAIL_DEFAULTS, ...saved, ranges: { ...TRAIL_DEFAULTS.ranges, ...(saved.ranges || {}) } };
  const snd = { guide: true, chime: true, missed: true, ...(saved.sound || {}) };
  const save = () => { settings.trail = { ...cfg, sound: snd }; store.set('settings', settings); };

  let session = null;
  let live = null;
  let lastAttempt = null;
  let brake = 0;
  let flash = null; // { text, until }

  // ---- settings ----
  const inputs = {};
  const showCfg = (k) => {
    const el = inputs[k];
    if (!el) return;
    if (el.type === 'checkbox') el.checked = !!cfg[k]; else el.value = cfg[k];
    const out = root.querySelector(`[data-out="${k}"]`);
    if (out) out.textContent = FORMAT[k](cfg[k]);
  };
  // End pressure always stays below the start pressure.
  const fixOrder = (changed) => {
    if (cfg.endPct < cfg.startPct) return;
    if (changed === 'startPct') cfg.endPct = Math.max(0, cfg.startPct - 1);
    else cfg.startPct = Math.min(100, cfg.endPct + 1);
  };
  root.querySelectorAll('[data-cfg]').forEach((el) => {
    const k = el.dataset.cfg;
    inputs[k] = el;
    showCfg(k);
    el.addEventListener('input', () => {
      cfg[k] = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : Number(el.value);
      if (k === 'startPct' || k === 'endPct') { fixOrder(k); showCfg('startPct'); showCfg('endPct'); }
      showCfg(k);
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
  const presets = $('[data-presets]');
  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = `${p.startPct} → ${p.endPct}`;
    b.addEventListener('click', () => {
      Object.assign(cfg, p);
      showCfg('startPct'); showCfg('endPct');
      save(); drawIdle();
    });
    presets.appendChild(b);
  }
  const lockSettings = (on) => root.querySelectorAll('.side input, .side select, .side button').forEach((el) => { if (!el.dataset.snd) el.disabled = on; });

  // ---- start / stop ----
  const btn = $('[data-act="start"]');
  btn.addEventListener('click', () => (session ? stop() : start()));
  $('[data-act="again"]').addEventListener('click', () => { $('[data-view="card"]').hidden = true; drawIdle(); });

  function start() {
    session = new TrailSession(cfg);
    session.start(app.sample ? app.sample.t : performance.now() / 1000);
    lastAttempt = null;
    btn.textContent = 'Stop'; btn.classList.add('stop');
    lockSettings(true);
    showTargetHint();
  }

  function stop() {
    const card = session.stop();
    session = null;
    live = null;
    btn.textContent = 'Start'; btn.classList.remove('stop');
    lockSettings(false);
    setStatus('Ready');
    setText('sub', 'Press Start, brake past the start pressure, then release along the blue line.');
    if (card.attempts > 0) {
      store.addHistory('trail', {
        attempts: card.attempts, missed: card.missed, avg: card.avg, best: card.best, shape: card.shape,
        timing: card.timing, reapplies: card.reapplies, target: card.target, random: card.normalized, score: card.avg,
      });
      showCard(card);
    }
    drawIdle();
    drawHistory();
  }

  function showTargetHint() {
    const tg = session.target;
    setStatus(`Brake past ${tg.startPct}%`);
    setText('sub', targetText(tg));
  }

  // ---- per-sample ----
  app.onSample((s) => {
    brake = s.connected ? s.brake : 0;
    if (!session) return;
    live = session.update(s.t, brake);
    for (const e of live.events) {
      if (e.type === 'too-much' && snd.guide) app.sound.tooMuch();
      else if (e.type === 'too-little' && snd.guide) app.sound.tooLittle();
      else if (e.type === 'missed') { if (snd.missed) app.sound.missed(); flash = { text: 'Missed: not past the start pressure', until: s.t + 1.5 }; }
      else if (e.type === 'reapply' && snd.guide) app.sound.click();
      else if (e.type === 'attempt-done') {
        lastAttempt = e.result;
        showAttempt(e.result, e.index);
        if (snd.chime) app.sound.score(e.result.score);
        flash = { text: `${e.result.score}`, until: s.t + 1.2, cls: scoreClass(e.result.score) };
      }
    }
  });

  // ---- drawing ----
  function setText(k, v) { $(`[data-val="${k}"]`).textContent = v; }
  function setStatus(v, cls = '') { const el = $('[data-val="status"]'); el.textContent = v; el.className = 'big ' + cls; }

  function showAttempt(r, i) {
    const el = $('[data-val="score"]');
    el.textContent = r.score; el.className = 'score ' + scoreClass(r.score);
    $('[data-val="breakdown"]').innerHTML = rows([
      ['Attempt', i], ['Shape', `${r.shapeScore} (±${r.meanErr.toFixed(1)}%)`],
      ['Timing', `${r.timingScore} (${r.time.toFixed(2)} s)`], ['Pace', r.pace], ['Pressed back on', r.reapplies],
    ]);
  }

  function showCard(c) {
    $('[data-view="card"]').hidden = false;
    const paceText = !c.ratio ? '–' : c.ratio < 0.8 ? 'too fast' : c.ratio > 1.25 ? 'too slow' : 'on pace';
    $('[data-val="card-stats"]').innerHTML = [
      ['Attempts', c.attempts], ['Average', c.avg], ['Best', c.best], ['Shape', c.shape], ['Timing', c.timing],
      ['Off the line', `±${c.meanErr.toFixed(1)}%`], ['Release pace', paceText], ['Pressed back on', c.reapplies],
      ['Missed stops', c.missed], ['Target', c.normalized ? 'Random' : `${c.target.startPct} → ${c.target.endPct}%`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    $('[data-val="card-note"]').textContent = c.normalized
      ? ' (random targets: each release scaled to its own start, end and time)'
      : '';
    requestAnimationFrame(() => {
      const pts = (arr) => arr.map((v, i) => [(i * c.duration) / (arr.length - 1), v]);
      lineChart($('[data-chart="card"]'), {
        xMax: c.duration, yMin: 0, yMax: c.normalized ? 105 : Math.min(100, c.target.startPct + 10), yUnit: '%',
        xLabel: c.normalized ? '' : 's',
        series: [
          { points: pts(c.expected), color: COLORS.target, width: 2, dash: [6, 4] },
          { points: pts(c.average), color: COLORS.input, width: 2.5 },
        ],
        note: `Average of ${c.attempts} attempt${c.attempts === 1 ? '' : 's'}`,
      });
      scoreBars($('[data-chart="card-bars"]'), c.scores);
    });
  }

  function drawHistory() {
    const list = store.get('history').trail || [];
    const scores = list.map((h) => h.avg);
    const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : '–';
    $('[data-val="stats"]').innerHTML = `<span>Sessions<b>${scores.length}</b></span><span>Average<b>${avg}</b></span><span>Best<b>${scores.length ? Math.max(...scores) : '–'}</b></span>`;
    scoreBars($('[data-chart="hist"]'), scores);
  }

  // Chart of the current (or last) release against its target and band.
  function currentTarget() {
    if (session && session.state === 'release') return session.target;
    if (lastAttempt) return lastAttempt.target;
    return session ? session.target : attemptTarget({ ...cfg, random: false });
  }
  function drawChart() {
    const tg = currentTarget();
    const dur = Math.max(tg.releaseTime * 1.4, 1);
    const line = [], up = [], lo = [];
    for (let t = 0; t <= dur + 1e-9; t += 1 / 60) {
      const v = releaseTarget(t, tg);
      line.push([t, v]); up.push([t, Math.min(100, v + cfg.band)]); lo.push([t, Math.max(0, v - cfg.band)]);
    }
    const trace = session && session.state === 'release' ? session.trace : lastAttempt ? lastAttempt.trace : [];
    lineChart($('[data-chart="rep"]'), {
      xMax: dur, yMin: 0, yMax: Math.min(100, tg.startPct + 15), yUnit: '%',
      bands: [{ upper: up, lower: lo, color: BAND_FILL }],
      series: [
        { points: line, color: COLORS.target, width: 2, dash: [6, 4] },
        { points: trace.filter(([t]) => t <= dur), color: COLORS.input, width: 2.5 },
      ],
      note: session && session.state === 'release' ? 'This attempt' : lastAttempt ? 'Last attempt' : 'Target',
    });
  }
  function drawIdle() { if (!session) { drawChart(); drawMeter(); } }

  // Brake meter: live fill, start and end marks, moving target and band.
  const el = (k) => $(`[data-el="${k}"]`);
  function drawMeter() {
    const tg = session ? session.target : attemptTarget({ ...cfg, random: false });
    el('fill').style.height = `${brake}%`;
    setText('brake', pct(brake));
    el('start').style.bottom = `${tg.startPct}%`;
    el('start').firstChild.textContent = `${tg.startPct}`;
    el('end').style.bottom = `${tg.endPct}%`;
    el('end').firstChild.textContent = `${tg.endPct}`;
    const releasing = session && live && session.state === 'release' && live.target != null;
    el('target').hidden = !releasing;
    el('band').hidden = !releasing;
    if (releasing) {
      el('target').style.bottom = `${live.target}%`;
      el('band').style.bottom = `${Math.max(0, live.target - cfg.band)}%`;
      el('band').style.height = `${Math.min(100, live.target + cfg.band) - Math.max(0, live.target - cfg.band)}%`;
      const off = Math.abs(live.error) > cfg.band;
      el('fill').style.background = off ? (live.error > 0 ? 'var(--bad)' : 'var(--target)') : 'var(--good)';
    } else {
      el('fill').style.background = '';
    }
  }

  function frame() {
    if (root.classList.contains('active')) {
      drawMeter();
      if (session) {
        const now = app.sample ? app.sample.t : 0;
        if (flash && now < flash.until) setStatus(flash.text, flash.cls === 'good' ? 'on' : '');
        else if (session.state === 'armed') { setStatus('Release'); setText('sub', targetText(session.target)); }
        else if (session.state === 'release' && live) {
          const off = Math.abs(live.error) > cfg.band;
          setStatus(!off ? 'On the line' : live.error > 0 ? 'Release faster' : 'Hold it longer', off ? '' : 'on');
        } else showTargetHint();
        drawChart();
      }
    }
    requestAnimationFrame(frame);
  }

  app.trailSession = () => session; // for tests and the console
  drawIdle();
  drawHistory();
  requestAnimationFrame(frame);
  window.addEventListener('resize', () => { drawIdle(); drawHistory(); });
  return { redraw: () => { drawIdle(); drawHistory(); } };
}

