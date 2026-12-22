// App shell: mode switch, status bar, live inputs, Setup panel.
import { GamepadSource, FakeSource, demoScript, CONTROLS, AxisWatcher } from './input.js';
import { Store } from './storage.js';
import { Sound, VOLUME_STEP } from './sound.js';
import { initSteer } from './steer-ui.js';
import { initTrail } from './trail-ui.js';
import { initSlip } from './slip-ui.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const store = new Store();
const sound = new Sound();
const app = { store, sound, sample: null, listeners: new Set() };
window.trainer = app; // handy in the browser console

// ---------------------------------------------------------------------------
// Input source
// ---------------------------------------------------------------------------
const gamepad = new GamepadSource(
  (id) => store.mapping(id),
  () => store.get('device'),
);
const demo = new FakeSource(demoScript);
let source = null;

function useSource(kind) {
  if (source) source.stop();
  store.set('source', kind);
  source = kind === 'demo' ? demo : gamepad;
  source.start(onSample);
}

function onSample(s) {
  app.sample = s;
  for (const fn of app.listeners) fn(s);
}
// Later steps subscribe their drills here.
app.onSample = (fn) => { app.listeners.add(fn); return () => app.listeners.delete(fn); };
// iRacing telemetry from trainer.py (slip angle mode).
app.telemetryListeners = new Set();
app.onTelemetry = (fn) => { app.telemetryListeners.add(fn); return () => app.telemetryListeners.delete(fn); };

// Pick a device automatically: the saved one, else the first that appears.
function autoPickDevice() {
  const list = gamepad.devices();
  const saved = store.get('device');
  if (saved && list.some((d) => d.id === saved)) return;
  if (list.length) store.set('device', list[0].id);
}
window.addEventListener('gamepadconnected', () => { autoPickDevice(); renderDeviceList(); renderControls(); });
window.addEventListener('gamepaddisconnected', () => { renderDeviceList(); });

// ---------------------------------------------------------------------------
// Mode switch and status bar
// ---------------------------------------------------------------------------
const screens = {};
function setMode(mode) {
  store.set('mode', mode);
  for (const [k, s] of Object.entries(screens)) if (k !== mode && s && s.hide) s.hide();
  requestAnimationFrame(() => screens[mode] && screens[mode].redraw());
  $$('.modes button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === mode)));
  $$('.mode').forEach((p) => p.classList.toggle('active', p.dataset.panel === mode));
}
$$('.modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

function setPill(el, text, cls) { el.textContent = text; el.className = 'pill ' + cls; }

// Sound is on by default. Browsers only let audio start after a click or a
// key press, so the first one anywhere on the page wakes it up.
if (store.get('soundOn')) {
  sound.enable();
  setPill($('#btn-sound'), 'Sound on', 'on');
  const wake = () => { if (sound.on) sound.enable(); };
  document.addEventListener('pointerdown', wake, { once: true, capture: true });
  document.addEventListener('keydown', wake, { once: true, capture: true });
}
$('#btn-sound').addEventListener('click', () => {
  const on = sound.toggle();
  store.set('soundOn', on);
  setPill($('#btn-sound'), on ? 'Sound on' : 'Sound off', on ? 'on' : 'off');
  if (on) sound.test();
});

// App-wide volume.
function setVolume(percent) {
  const v = sound.setVolume(percent);
  $('#vol-value').textContent = `${v}%`;
  $('#vol-down').disabled = v <= 0;
  $('#vol-up').disabled = v >= 100;
  return v;
}
function stepVolume(d) { store.set('volume', setVolume(sound.volume + d)); sound.previewVolume(); }
setVolume(store.get('volume'));
$('#vol-down').addEventListener('click', () => stepVolume(-VOLUME_STEP));
$('#vol-up').addEventListener('click', () => stepVolume(VOLUME_STEP));

// iRacing helper status (real telemetry arrives in step 4).
function watchHelper() {
  if (!location.protocol.startsWith('http')) {
    setPill($('#st-iracing'), 'iRacing: start trainer.py', 'warn');
    return;
  }
  const es = new EventSource('/stream');
  let was = null;
  es.onmessage = (m) => {
    const d = JSON.parse(m.data);
    app.iracing = d;
    if (d.connected !== was) {
      was = d.connected;
      setPill($('#st-iracing'), d.connected ? 'iRacing: connected' : 'iRacing: not connected', d.connected ? 'on' : 'off');
      $('#st-iracing').title = d.connected ? (d.car && d.car.name) || 'iRacing telemetry' : d.reason || '';
    }
    for (const fn of app.telemetryListeners) fn(d);
  };
  es.onerror = () => {
    was = null;
    app.iracing = { connected: false, reason: 'trainer.py stopped' };
    setPill($('#st-iracing'), 'iRacing: helper stopped', 'warn');
    for (const fn of app.telemetryListeners) fn(app.iracing);
  };
}

// ---------------------------------------------------------------------------
// Live inputs strip
// ---------------------------------------------------------------------------
function renderLive() {
  const s = app.sample;
  const wheelPill = $('#st-wheel');
  if (!s || !s.connected) {
    const anyPads = gamepad.devices().length > 0;
    setPill(wheelPill, store.get('source') === 'demo' ? 'Wheel: demo' : anyPads ? 'Wheel: pick in Setup' : 'Wheel: not found', 'warn');
    $('#input-hint').textContent = store.get('source') === 'demo' ? '' :
      'Press a pedal or a wheel button once so the browser can see your wheel, then check Setup.';
  } else {
    const m = store.mapping(store.get('device'));
    const unmapped = CONTROLS.filter((c) => m[c].axis === null);
    setPill(wheelPill, store.get('source') === 'demo' ? 'Wheel: demo' : 'Wheel: connected', unmapped.length && store.get('source') !== 'demo' ? 'warn' : 'on');
    $('#input-hint').textContent = unmapped.length && store.get('source') !== 'demo'
      ? `Not mapped yet: ${unmapped.join(', ')}. Open Setup to map them.` : '';
  }
  const steer = s ? s.steerDeg : 0;
  $('#steer-val').textContent = Math.round(steer);
  // Rotate the drawing inside the SVG, not the SVG box, so the page never grows scroll bars.
  $('#wheel .rot').setAttribute('transform', `rotate(${steer})`);
  for (const p of ['gas', 'brake', 'clutch']) {
    const v = s ? s[p] : 0;
    const el = $(`.pedal[data-pedal="${p}"]`);
    $('.fill', el).style.height = v + '%';
    $('.val', el).textContent = Math.round(v);
  }
}

// ---------------------------------------------------------------------------
// Setup panel
// ---------------------------------------------------------------------------
const LABELS = { steer: 'Steering', gas: 'Gas', brake: 'Brake', clutch: 'Clutch' };
let detecting = null; // { control, watcher, until }

function openSetup() { $('#setup').hidden = false; renderDeviceList(); renderControls(); }
function closeSetup() { $('#setup').hidden = true; }
$('#btn-setup').addEventListener('click', openSetup);
$('#setup-close').addEventListener('click', closeSetup);
$('#setup').addEventListener('click', (e) => { if (e.target.id === 'setup') closeSetup(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSetup(); });

$('#source').addEventListener('change', (e) => { useSource(e.target.value); renderControls(); });
$('#device').addEventListener('change', (e) => { store.set('device', e.target.value); renderControls(); });

function renderDeviceList() {
  const sel = $('#device');
  const list = gamepad.devices();
  sel.innerHTML = list.length
    ? list.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.id)}</option>`).join('')
    : '<option value="">No controllers seen yet</option>';
  if (store.get('device')) sel.value = store.get('device');
  $('#source').value = store.get('source');
}

function currentAxes() {
  if (store.get('source') === 'demo') return null;
  return gamepad.raw;
}

function renderControls() {
  const box = $('#controls');
  const demoMode = store.get('source') === 'demo';
  const id = store.get('device');
  if (demoMode || !id) {
    box.innerHTML = `<p class="hint">${demoMode ? 'The demo wheel needs no mapping.' : 'Pick a controller first.'}</p>`;
    return;
  }
  const m = store.mapping(id);
  const n = (gamepad.raw || []).length || 8;
  const axisOptions = (sel) => ['<option value="">Not used</option>']
    .concat(Array.from({ length: n }, (_, i) => `<option value="${i}" ${sel === i ? 'selected' : ''}>Axis ${i}</option>`)).join('');
  box.innerHTML = CONTROLS.map((c) => `
    <div class="control" data-control="${c}">
      <span class="name">${LABELS[c]}</span>
      <div class="opts">
        <select data-k="axis" aria-label="${LABELS[c]} axis">${axisOptions(m[c].axis)}</select>
        <button data-act="detect">Detect</button>
        ${c === 'steer' ? `
          <label>Rotation <input data-k="rotation" type="number" min="90" max="2520" step="10" value="${m.steer.rotation}">°</label>
          <label><input data-k="invert" type="checkbox" ${m.steer.invert ? 'checked' : ''}> Invert</label>
          <button data-act="center">Set centre</button>` : `
          <button data-act="released">Set released</button>
          <button data-act="pressed">Set fully pressed</button>`}
      </div>
      <span class="live" data-live>–</span>
    </div>`).join('');

  $$('.control', box).forEach((row) => {
    const c = row.dataset.control;
    const save = () => store.setMapping(id, m);
    $('[data-k="axis"]', row).addEventListener('change', (e) => { m[c].axis = e.target.value === '' ? null : Number(e.target.value); save(); });
    $('[data-act="detect"]', row).addEventListener('click', (e) => startDetect(c, e.target));
    if (c === 'steer') {
      $('[data-k="rotation"]', row).addEventListener('change', (e) => { m.steer.rotation = Number(e.target.value) || 900; save(); });
      $('[data-k="invert"]', row).addEventListener('change', (e) => { m.steer.invert = e.target.checked; save(); });
      $('[data-act="center"]', row).addEventListener('click', () => {
        const a = currentAxes(); if (a && m.steer.axis !== null) { m.steer.center = a[m.steer.axis]; save(); }
      });
    } else {
      for (const end of ['released', 'pressed']) {
        $(`[data-act="${end}"]`, row).addEventListener('click', () => {
          const a = currentAxes(); if (a && m[c].axis !== null) { m[c][end] = a[m[c].axis]; save(); }
        });
      }
    }
  });
}

function startDetect(control, btn) {
  const a = currentAxes();
  if (!a) return;
  detecting = { control, watcher: new AxisWatcher(a), until: performance.now() + 3000, btn };
  btn.classList.add('busy');
  btn.textContent = `Move ${LABELS[control].toLowerCase()}…`;
}

function tickDetect() {
  if (!detecting) return;
  const a = currentAxes();
  if (a) detecting.watcher.update(a);
  if (performance.now() < detecting.until) return;
  const axis = detecting.watcher.best();
  const id = store.get('device');
  const m = store.mapping(id);
  if (axis !== null) {
    m[detecting.control].axis = axis;
    if (detecting.control !== 'steer') {
      // Guess the end points from what was seen; the user can refine them.
      const lo = detecting.watcher.min[axis], hi = detecting.watcher.max[axis];
      const startedLow = Math.abs(detecting.watcher.start[axis] - lo) < Math.abs(detecting.watcher.start[axis] - hi);
      m[detecting.control].released = startedLow ? lo : hi;
      m[detecting.control].pressed = startedLow ? hi : lo;
    }
    store.setMapping(id, m);
  }
  detecting = null;
  renderControls();
}

function renderSetupLive() {
  if ($('#setup').hidden) return;
  const a = currentAxes();
  const box = $('#raw-axes');
  const m = store.mapping(store.get('device'));
  const used = new Map(CONTROLS.filter((c) => m[c].axis !== null).map((c) => [m[c].axis, LABELS[c]]));
  box.innerHTML = a ? a.map((v, i) => `
    <div class="axis ${used.has(i) ? 'used' : ''}"><span>${used.get(i) || 'Axis ' + i}</span>
      <span class="track"><span class="dot" style="left:${((v + 1) / 2) * 100}%"></span></span>
      <span class="num">${v.toFixed(2)}</span></div>`).join('') : '';
  const s = app.sample;
  $$('.control').forEach((row) => {
    const c = row.dataset.control;
    const live = $('[data-live]', row);
    if (!s || !s.connected) { live.textContent = '–'; return; }
    live.textContent = c === 'steer' ? `${Math.round(s.steerDeg)}°` : `${Math.round(s[c])}%`;
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// Settings file
$('#export').addEventListener('click', () => {
  const blob = new Blob([store.exportJson()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'driver-trainer-settings.json';
  a.click();
  URL.revokeObjectURL(a.href);
});
$('#import').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    store.importJson(await file.text());
    $('#io-msg').textContent = 'Imported.';
    renderDeviceList(); renderControls(); setVolume(store.get('volume')); setMode(store.get('mode'));
  } catch (err) {
    $('#io-msg').textContent = 'Could not import: ' + err.message;
  }
});

// ---------------------------------------------------------------------------
// Main loop and start-up
// ---------------------------------------------------------------------------
function frame() {
  tickDetect();
  renderLive();
  renderSetupLive();
  requestAnimationFrame(frame);
}

screens.steer = initSteer(app);
screens.trail = initTrail(app);
screens.slip = initSlip(app);
setMode(store.get('mode'));
autoPickDevice();
useSource(store.get('source'));
watchHelper();
requestAnimationFrame(frame);
