// Storage: settings, device mappings, car profiles and history, kept in the
// browser's localStorage under one versioned key. Works with any object that
// has getItem/setItem, so tests can pass a plain in-memory store.

import { defaultMapping } from './input.js';

export const STORAGE_KEY = 'irdt.v1';
export const HISTORY_LIMIT = 200;

export function defaults() {
  return {
    version: 1,
    mode: 'steer',
    sound: false,            // old key, no longer read
    soundOn: true,           // sound is on unless the user turns it off
    volume: 50,              // app-wide volume, percent
    device: null,            // gamepad id the user picked
    source: 'gamepad',       // 'gamepad' | 'demo'
    mappings: {},            // gamepad id -> mapping
    settings: { trail: {}, steer: {}, slip: {} },
    profiles: {},            // car profiles, filled in step 4
    history: { trail: [], steer: [] },
  };
}

function merge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const k of Object.keys(extra)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], extra[k]) : extra[k];
  }
  return out;
}

export class Store {
  constructor(backend = globalThis.localStorage) {
    this.backend = backend;
    this.data = defaults();
    try {
      const raw = backend && backend.getItem(STORAGE_KEY);
      if (raw) this.data = merge(defaults(), JSON.parse(raw));
    } catch {
      this.data = defaults(); // corrupt storage: start clean rather than crash
    }
  }

  save() {
    try { this.backend && this.backend.setItem(STORAGE_KEY, JSON.stringify(this.data)); } catch { /* quota: ignore */ }
  }

  get(key) { return this.data[key]; }
  set(key, value) { this.data[key] = value; this.save(); }

  mapping(deviceId) {
    if (!deviceId) return defaultMapping();
    if (!this.data.mappings[deviceId]) this.data.mappings[deviceId] = defaultMapping();
    return this.data.mappings[deviceId];
  }
  setMapping(deviceId, mapping) { this.data.mappings[deviceId] = mapping; this.save(); }

  addHistory(drill, entry) {
    const list = this.data.history[drill] || (this.data.history[drill] = []);
    list.push({ ...entry, at: entry.at || Date.now() });
    if (list.length > HISTORY_LIMIT) list.splice(0, list.length - HISTORY_LIMIT);
    this.save();
  }
  clearHistory(drill) { this.data.history[drill] = []; this.save(); }

  exportJson() { return JSON.stringify(this.data, null, 2); }
  importJson(text) {
    const parsed = JSON.parse(text);
    if (!parsed || parsed.version !== 1) throw new Error('Not a Horkul Racing Sim Driver Trainer export');
    this.data = merge(defaults(), parsed);
    this.save();
  }
}
