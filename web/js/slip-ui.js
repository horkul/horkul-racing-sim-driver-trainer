// Slip angle screen: live gauges and alerts from iRacing, .ibt lap analysis
// and replay, and the car profile editor in Setup.
import {
  SLIP_DEFAULTS, MX5_CUP, defaultProfiles, profileForCar, SlipTracker,
  IBT_CHANNELS, samplesFromIbt, splitLaps, lapSlip, lapSummary,
} from './slip.js';
import { readIbt } from './ibt.js';
import { lineChart, COLORS } from './charts.js';

const GAUGE_MAX = 15; // degrees shown on the gauges
const STALE_MS = 500;  // silence the alerts when telemetry stops this long
const TEST_STEPS = [   // axles sounding, ms, what the page says
  [['front'], 2000, 'Playing: front in window (low note)'],
  [[], 500, ''],
  [['rear'], 2000, 'Playing: rear in window (high note)'],
  [[], 500, ''],
  [['front', 'rear'], 2000, 'Playing: both in window (both notes)'],
];
const REAR_COLOR = '#c792ff';
const BAND_FILL = 'rgba(94, 200, 255, 0.14)';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, '0')}`;

export function initSlip(app) {
  const root = document.querySelector('[data-panel="slip"]');
  const $ = (sel) => root.querySelector(sel);
  const store = app.store;
  const settings = store.get('settings');
  const cfg = { ...SLIP_DEFAULTS, ...(settings.slip || {}) };
  let profiles = store.get('profiles');
  if (!profiles || !Object.keys(profiles).length) { profiles = defaultProfiles(); store.set('profiles', profiles); }
  const saveCfg = () => { settings.slip = { ...cfg }; store.set('settings', settings); };
  const saveProfiles = () => store.set('profiles', profiles);

  let tracker = null;
  let reading = null;       // last tracker output
  let source = 'none';      // 'live' | 'replay' | 'none'
  let lastStatus = null;
  let carSeen = null;
  let ibt = null;           // { data, laps, car, track, name }
  let replay = null;        // { samples, i, t0 }
  let testing = false;      // the sound test is playing
  let testTimer = null;
  let watchdog = null;
  let lastT = null;         // time of the last sample used

  const profile = () => profiles[cfg.profile] || Object.values(profiles)[0];
  const rebuildTracker = () => { tracker = new SlipTracker(profile(), cfg); };

  // ---- side panel ----
  function renderProfileSelect() {
    const sel = $('[data-slip="profile"]');
    if (!profiles[cfg.profile]) cfg.profile = Object.keys(profiles)[0];
    sel.innerHTML = Object.values(profiles).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    sel.value = cfg.profile;
    const p = profile();
    $('[data-val="car-data"]').textContent = `Wheelbase ${Math.round(p.wheelbase * 1000)} mm, ${Math.round(p.frontWeight * 100)}% front, steering ${p.steeringRatio}:1`;
    root.querySelectorAll('[data-win]').forEach((el) => {
      const [axle, i] = el.dataset.win.split('.');
      el.value = p[axle][+i];
    });
  }
  root.querySelectorAll('[data-slip]').forEach((el) => {
    const k = el.dataset.slip;
    if (k === 'profile') {
      el.addEventListener('change', () => { cfg.profile = el.value; cfg.autoProfile = false; $('[data-slip="autoProfile"]').checked = false; saveCfg(); renderProfileSelect(); rebuildTracker(); drawLap(); });
      return;
    }
    if (el.type === 'checkbox') el.checked = !!cfg[k]; else el.value = cfg[k];
    const out = root.querySelector(`[data-out="${k}"]`);
    if (out) out.textContent = `${cfg[k]} km/h`;
    el.addEventListener('input', () => {
      cfg[k] = el.type === 'checkbox' ? el.checked : Number(el.value);
      if (out) out.textContent = `${cfg[k]} km/h`;
      saveCfg(); rebuildTracker();
    });
  });
  root.querySelectorAll('[data-win]').forEach((el) => {
    el.addEventListener('change', () => {
      const [axle, i] = el.dataset.win.split('.');
      const p = profile();
      const w = [...p[axle]]; w[+i] = Number(el.value);
      if (w[0] > w[1]) w.reverse();
      p[axle] = w;
      saveProfiles(); renderProfileSelect(); renderProfiles(); rebuildTracker(); drawGaugeWindows(); drawLap();
    });
  });

  // ---- live telemetry ----
  app.onTelemetry((d) => {
    if (!d.connected) {
      if (source === 'live') { source = 'none'; reading = null; silence(); }
      lastStatus = d.reason || 'not connected';
      return;
    }
    if (replay) return; // a replay owns the gauges until it ends
    if (d.car && d.car.path !== carSeen) {
      carSeen = d.car.path;
      const match = profileForCar(profiles, carSeen);
      if (cfg.autoProfile && match && match.id !== cfg.profile) { cfg.profile = match.id; saveCfg(); renderProfileSelect(); rebuildTracker(); drawGaugeWindows(); }
    }
    source = 'live';
    feed({ ...d, onTrack: d.onTrack !== false });
  });

  function feed(s) {
    // While iRacing is paused the helper repeats the same sample. Skipping it
    // lets the watchdog end the note.
    if (s.onTrack && s.t != null && s.t === lastT) return;
    lastT = s.t;
    if (!tracker) rebuildTracker();
    reading = s.onTrack ? tracker.update(s) : { valid: false, alerts: [] };
    reading.speed = s.speed;
    if (reading.alerts.length) { stopTest(); app.sound.setSlipNotes(reading.alerts); } else silence();
    // Telemetry can just stop (iRacing paused, tab hidden during a replay), so
    // a timer ends the note. The frame loop doesn't run in the background.
    clearTimeout(watchdog);
    watchdog = setTimeout(silence, STALE_MS);
  }
  function silence() { if (!testing) app.sound.setSlipNotes([]); } // never cuts off a sound test

  // ---- sound test: the same notes as the live alerts, without iRacing ----
  const testBtn = $('[data-act="test-sound"]');
  const testInfo = $('[data-val="test-info"]');
  const TEST_HINT = testInfo.textContent;
  function startTest() {
    if (!app.sound.on) { testInfo.textContent = 'Sound is off. Turn it on with the Sound button at the top.'; return; }
    testing = true;
    testBtn.textContent = 'Stop test';
    stepTest(0);
  }
  function stepTest(i) {
    if (i >= TEST_STEPS.length) { stopTest(); return; }
    const [axles, ms, text] = TEST_STEPS[i];
    app.sound.setSlipNotes(axles);
    if (text) testInfo.textContent = text;
    testTimer = setTimeout(() => stepTest(i + 1), ms);
  }
  function stopTest() {
    if (!testing) return;
    clearTimeout(testTimer);
    testing = false;
    app.sound.setSlipNotes([]);
    testBtn.textContent = 'Test alert sounds';
    testInfo.textContent = TEST_HINT;
  }
  testBtn.addEventListener('click', () => (testing ? stopTest() : startTest()));

  // ---- gauges ----
  function drawGaugeWindows() {
    const p = profile();
    for (const axle of ['front', 'rear']) {
      const g = $(`[data-gauge="${axle}"]`);
      const [lo, hi] = p[axle];
      const w = g.querySelector('.g-window');
      w.style.left = `${(Math.min(lo, GAUGE_MAX) / GAUGE_MAX) * 100}%`;
      w.style.width = `${((Math.min(hi, GAUGE_MAX) - Math.min(lo, GAUGE_MAX)) / GAUGE_MAX) * 100}%`;
      g.querySelector('.g-scale').innerHTML = [0, 3, 6, 9, 12, 15].map((v) => `<span style="left:${(v / GAUGE_MAX) * 100}%">${v}°</span>`).join('');
    }
  }
  function drawGauges() {
    const p = profile();
    for (const axle of ['front', 'rear']) {
      const g = $(`[data-gauge="${axle}"]`);
      const v = reading && reading.valid ? reading[axle] : null;
      const size = v == null ? 0 : Math.abs(v);
      g.querySelector('.g-fill').style.width = `${(Math.min(size, GAUGE_MAX) / GAUGE_MAX) * 100}%`;
      const inside = v != null && size >= p[axle][0] && size <= p[axle][1];
      g.classList.toggle('in', inside);
      g.classList.toggle('over', v != null && size > p[axle][1]);
      $(`[data-val="${axle}"]`).textContent = v == null ? '–' : `${size.toFixed(1)}°`;
    }
    const b = reading && reading.valid ? reading.balance : null;
    $('[data-val="balance"]').textContent = b ? `${b.value > 0 ? '+' : ''}${b.value.toFixed(1)}° ${b.label}` : '–';
    const dot = root.querySelector('[data-el="bal-dot"]');
    dot.hidden = !b;
    if (b) dot.style.left = `${50 + Math.max(-1, Math.min(1, b.value / 6)) * 50}%`;
  }
  function drawStatus() {
    const st = $('[data-val="status"]'), sub = $('[data-val="sub"]');
    if (replay) {
      const s = replay.samples[Math.min(replay.i, replay.samples.length - 1)];
      st.textContent = `Replaying lap ${replay.lap}`;
      sub.textContent = `${Math.round((s.dist || 0) * 100)}% of the lap, ${Math.round(s.speed * 3.6)} km/h`;
    } else if (source === 'live') {
      const slow = reading && !reading.valid;
      st.textContent = slow ? `Below ${cfg.minSpeed} km/h` : 'Live';
      sub.textContent = `${profile().name}${carSeen ? ` (iRacing: ${carSeen})` : ''}`;
    } else {
      st.textContent = 'Waiting for iRacing';
      sub.textContent = lastStatus === 'trainer.py stopped' ? 'Start trainer.py (run.bat) and reload this page.'
        : lastStatus && lastStatus.includes('pyirsdk') ? 'Install it once: pip install pyirsdk, then restart trainer.py.'
          : 'Start iRacing and get in the car. Or load an .ibt file below.';
    }
  }

  // ---- .ibt analysis ----
  const fileInput = $('[data-act="ibt"]');
  const lapSel = $('[data-act="lap"]');
  const replayBtn = $('[data-act="replay"]');
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    if (!f) return;
    $('[data-val="ibt-info"]').textContent = `Reading ${f.name}…`;
    try {
      const data = readIbt(await f.arrayBuffer(), IBT_CHANNELS);
      const laps = splitLaps(samplesFromIbt(data));
      ibt = { data, laps, name: f.name };
      const match = profileForCar(profiles, data.car.path);
      if (match && cfg.autoProfile) { cfg.profile = match.id; saveCfg(); renderProfileSelect(); rebuildTracker(); drawGaugeWindows(); }
      lapSel.innerHTML = laps.map((l, i) => `<option value="${i}">Lap ${l.lap}${l.complete ? ` (${fmtTime(l.time)})` : ' (part)'}</option>`).join('');
      const complete = laps.filter((l) => l.complete);
      const best = complete.length ? complete.reduce((m, l) => (l.time < m.time ? l : m)) : laps[0];
      lapSel.value = String(laps.indexOf(best));
      lapSel.disabled = replayBtn.disabled = !laps.length;
      $('[data-val="ibt-info"]').textContent = `${f.name}: ${data.car.name || data.car.path || 'unknown car'}${data.track ? ` at ${data.track}` : ''}, ${complete.length} full lap${complete.length === 1 ? '' : 's'}.` +
        (match ? '' : ' No car profile matches this car, so the selected profile is used.');
      drawLap();
    } catch (e) {
      $('[data-val="ibt-info"]').textContent = `Could not read ${f.name}: ${e.message}`;
    }
  });
  lapSel.addEventListener('change', () => { stopReplay(); drawLap(); });
  replayBtn.addEventListener('click', () => (replay ? stopReplay() : startReplay()));

  function currentLap() { return ibt && ibt.laps[+lapSel.value]; }

  function drawLap() {
    const lap = currentLap();
    const canvas = $('[data-chart="lap"]');
    const p = profile();
    if (!lap) {
      lineChart(canvas, { xMax: 100, yMin: 0, yMax: GAUGE_MAX, xLabel: '%', yUnit: '°', series: [], note: 'Load an .ibt file to plot a lap' });
      $('[data-val="lap-stats"]').innerHTML = '';
      return;
    }
    const pts = lapSlip(lap.samples, p, cfg);
    const top = Math.max(GAUGE_MAX, ...pts.map((q) => Math.max(Math.abs(q.front), Math.abs(q.rear)))) + 1;
    const marker = replay ? (replay.samples[replay.i] || {}).dist * 100 : null;
    lineChart(canvas, {
      xMax: 100, yMin: 0, yMax: Math.min(top, 40), xLabel: '%', yUnit: '°',
      bands: [{ upper: [[0, p.front[1]], [100, p.front[1]]], lower: [[0, p.front[0]], [100, p.front[0]]], color: BAND_FILL }],
      series: [
        { points: pts.map((q) => [q.dist, Math.abs(q.rear)]), color: REAR_COLOR, width: 1.5 },
        { points: pts.map((q) => [q.dist, Math.abs(q.front)]), color: COLORS.input, width: 1.5 },
        ...(marker != null && !Number.isNaN(marker) ? [{ points: [[marker, 0], [marker, Math.min(top, 40)]], color: COLORS.text, width: 1, dash: [3, 3] }] : []),
      ],
      note: `Lap ${lap.lap}, slip angle size over lap distance`,
    });
    const s = lapSummary(pts, p);
    const pc = (x) => `${Math.round(x * 100)}%`;
    $('[data-val="lap-stats"]').innerHTML = [
      ['Lap time', lap.complete ? fmtTime(lap.time) : 'part lap'], ['Front in window', pc(s.frontIn)], ['Rear in window', pc(s.rearIn)],
      ['Front peak', `${s.frontPeak.toFixed(1)}°`], ['Rear peak', `${s.rearPeak.toFixed(1)}°`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
  }

  // Replay at real speed through the same tracker and alerts as live.
  function startReplay() {
    const lap = currentLap();
    if (!lap) return;
    rebuildTracker();
    replay = { samples: lap.samples, i: 0, wall0: performance.now() / 1000, t0: lap.samples[0].t, lap: lap.lap, lastDraw: 0 };
    replayBtn.textContent = 'Stop replay';
    source = 'replay';
  }
  function stopReplay() {
    if (!replay) return;
    replay = null;
    silence();
    replayBtn.textContent = 'Replay lap';
    source = 'none';
    reading = null;
    rebuildTracker();
    drawLap();
  }
  function stepReplay() {
    const now = performance.now() / 1000;
    const target = replay.t0 + (now - replay.wall0);
    const ss = replay.samples;
    while (replay.i < ss.length && ss[replay.i].t <= target) feed(ss[replay.i++]);
    if (now - replay.lastDraw > 0.25) { replay.lastDraw = now; drawLap(); }
    if (replay.i >= ss.length) stopReplay();
  }

  // ---- car profile editor (Setup) ----
  const FIELDS = [
    ['name', 'Name', 'text'], ['match', 'Match', 'text'], ['wheelbase', 'Wheelbase (mm)', 'number', 1000, 1],
    ['frontWeight', 'Front weight (%)', 'number', 100, 0.5], ['steeringRatio', 'Steering ratio', 'number', 1, 0.1],
  ];
  function renderProfiles() {
    const box = document.getElementById('profiles');
    if (!box) return;
    box.innerHTML = Object.values(profiles).map((p) => `
      <div class="profile" data-id="${esc(p.id)}">
        ${FIELDS.map(([k, label, type, scale, step]) => `<label>${label}<input data-k="${k}" type="${type}" ${step ? `step="${step}"` : ''} value="${esc(type === 'number' ? +(p[k] * scale).toFixed(3) : p[k])}"></label>`).join('')}
        <button class="ghost" data-del ${Object.keys(profiles).length < 2 ? 'disabled' : ''}>Delete</button>
      </div>`).join('');
    box.querySelectorAll('.profile').forEach((row) => {
      const p = profiles[row.dataset.id];
      row.querySelectorAll('input').forEach((el) => {
        el.addEventListener('change', () => {
          const f = FIELDS.find(([k]) => k === el.dataset.k);
          if (f[2] === 'number') {
            const v = Number(el.value) / f[3];
            if (!(v > 0)) { el.value = +(p[f[0]] * f[3]).toFixed(3); return; }
            p[f[0]] = f[0] === 'frontWeight' ? Math.min(0.9, Math.max(0.1, v)) : v;
          } else p[f[0]] = el.value.trim();
          saveProfiles(); renderProfileSelect(); rebuildTracker(); drawLap();
        });
      });
      row.querySelector('[data-del]').addEventListener('click', () => {
        delete profiles[p.id];
        saveProfiles(); renderProfiles(); renderProfileSelect(); rebuildTracker(); drawGaugeWindows(); drawLap();
      });
    });
  }
  document.getElementById('profile-add').addEventListener('click', () => {
    const id = `car-${Date.now().toString(36)}`;
    profiles[id] = { ...MX5_CUP, id, name: 'New car', match: '', front: [...MX5_CUP.front], rear: [...MX5_CUP.rear] };
    saveProfiles(); renderProfiles(); renderProfileSelect();
  });
  document.getElementById('profile-reset').addEventListener('click', () => {
    const cur = profiles[MX5_CUP.id];
    profiles[MX5_CUP.id] = { ...defaultProfiles()[MX5_CUP.id], ...(cur ? { front: cur.front, rear: cur.rear } : {}) };
    saveProfiles(); renderProfiles(); renderProfileSelect(); rebuildTracker(); drawLap();
  });
  document.getElementById('btn-setup').addEventListener('click', renderProfiles);

  // ---- frame ----
  function frame() {
    if (replay) stepReplay();
    if (testing && !app.sound.on) stopTest(); // sound switched off mid-test
    if (root.classList.contains('active')) { drawGauges(); drawStatus(); }
    requestAnimationFrame(frame);
  }

  renderProfileSelect();
  renderProfiles();
  rebuildTracker();
  drawGaugeWindows();
  drawLap();
  requestAnimationFrame(frame);
  window.addEventListener('resize', drawLap);
  app.slip = { tracker: () => tracker, reading: () => reading, profiles: () => profiles }; // for tests and the console
  return { redraw: () => { drawGaugeWindows(); drawLap(); }, hide: stopTest };
}
