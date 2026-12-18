// Reader for iRacing .ibt telemetry files, in the browser (no upload needed).
//
// Layout (all little-endian), from the iRacing SDK headers:
//   0    irsdk_header (112 bytes): ver, status, tickRate, sessionInfoUpdate,
//        sessionInfoLen, sessionInfoOffset, numVars, varHeaderOffset,
//        numBuf, bufLen, 2 pad ints, then 4 x varBuf {tickCount, bufOffset, 2 pad}
//   112  irsdk_diskSubHeader: sessionStartDate (int64), sessionStartTime (f64),
//        sessionEndTime (f64), sessionLapCount (int), sessionRecordCount (int)
//   varHeaderOffset: numVars x 144 bytes: type, offset, count (ints),
//        countAsTime (bool + 3 pad), name[32], desc[64], unit[32]
//   sessionInfoOffset: YAML text
//   varBuf[0].bufOffset: sessionRecordCount rows of bufLen bytes

const TYPES = {
  0: { size: 1, read: (dv, o) => dv.getUint8(o) },              // char
  1: { size: 1, read: (dv, o) => (dv.getUint8(o) ? 1 : 0) },     // bool
  2: { size: 4, read: (dv, o) => dv.getInt32(o, true) },         // int
  3: { size: 4, read: (dv, o) => dv.getUint32(o, true) },        // bitfield
  4: { size: 4, read: (dv, o) => dv.getFloat32(o, true) },       // float
  5: { size: 8, read: (dv, o) => dv.getFloat64(o, true) },       // double
};

const cstr = (bytes) => {
  const end = bytes.indexOf(0);
  return new TextDecoder('latin1').decode(end < 0 ? bytes : bytes.subarray(0, end));
};

export function readIbtHeader(buffer) {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 144) throw new Error('Not an .ibt file (too short)');
  const h = {
    ver: dv.getInt32(0, true),
    tickRate: dv.getInt32(8, true),
    sessionInfoLen: dv.getInt32(16, true),
    sessionInfoOffset: dv.getInt32(20, true),
    numVars: dv.getInt32(24, true),
    varHeaderOffset: dv.getInt32(28, true),
    bufLen: dv.getInt32(36, true),
    bufOffset: dv.getInt32(52, true),
    recordCount: dv.getInt32(140, true),
  };
  if (h.ver < 1 || h.ver > 10 || h.numVars <= 0 || h.numVars > 10000 || h.bufLen <= 0) throw new Error('Not an .ibt file');
  const vars = {};
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < h.numVars; i++) {
    const o = h.varHeaderOffset + i * 144;
    const name = cstr(bytes.subarray(o + 16, o + 48));
    vars[name] = {
      type: dv.getInt32(o, true), offset: dv.getInt32(o + 4, true), count: dv.getInt32(o + 8, true),
      desc: cstr(bytes.subarray(o + 48, o + 112)), unit: cstr(bytes.subarray(o + 112, o + 144)),
    };
  }
  // Some files leave recordCount at 0; fall back to what fits in the file.
  const fits = Math.floor((buffer.byteLength - h.bufOffset) / h.bufLen);
  h.records = h.recordCount > 0 ? Math.min(h.recordCount, fits) : fits;
  h.sessionInfo = new TextDecoder('latin1').decode(bytes.subarray(h.sessionInfoOffset, h.sessionInfoOffset + h.sessionInfoLen)).replace(/\0+$/, '');
  return { header: h, vars };
}

// Read the named channels (first element of arrays). Missing channels are null.
// step: keep every n-th record (e.g. 360 Hz files down to 60 Hz).
export function readIbt(buffer, names, { step } = {}) {
  const { header: h, vars } = readIbtHeader(buffer);
  const dv = new DataView(buffer);
  const every = step || Math.max(1, Math.round(h.tickRate / 60));
  const n = Math.ceil(h.records / every);
  const channels = {};
  for (const name of names) {
    const v = vars[name];
    if (!v || !TYPES[v.type]) { channels[name] = null; continue; }
    const { read } = TYPES[v.type];
    const arr = new Float64Array(n);
    for (let i = 0, r = 0; r < h.records; i++, r += every) arr[i] = read(dv, h.bufOffset + r * h.bufLen + v.offset);
    channels[name] = arr;
  }
  return { hz: h.tickRate / every, length: n, channels, car: carFromSessionInfo(h.sessionInfo), track: trackFromSessionInfo(h.sessionInfo), sessionInfo: h.sessionInfo };
}

// The player's car from the session YAML: DriverCarIdx, then that driver's CarPath.
export function carFromSessionInfo(yaml) {
  const idx = /DriverCarIdx:\s*(\d+)/.exec(yaml);
  const blocks = yaml.split(/\n\s*-\s*CarIdx:\s*/).slice(1);
  for (const b of blocks) {
    const carIdx = parseInt(b, 10);
    if (idx && carIdx !== +idx[1]) continue;
    const path = /CarPath:\s*(.+)/.exec(b);
    const name = /CarScreenName:\s*(.+)/.exec(b);
    return { path: path ? path[1].trim() : '', name: name ? name[1].trim() : '' };
  }
  const path = /CarPath:\s*(.+)/.exec(yaml);
  return { path: path ? path[1].trim() : '', name: '' };
}

export function trackFromSessionInfo(yaml) {
  const m = /TrackDisplayName:\s*(.+)/.exec(yaml);
  return m ? m[1].trim() : '';
}

// Build a minimal .ibt file (for tests). channels: { name: { type, values } }.
export function writeIbt(channels, { tickRate = 60, sessionInfo = '' } = {}) {
  const names = Object.keys(channels);
  const vars = [];
  let bufLen = 0;
  for (const name of names) {
    const { type = 4 } = channels[name];
    vars.push({ name, type, offset: bufLen });
    bufLen += TYPES[type].size;
  }
  const records = channels[names[0]].values.length;
  const varHeaderOffset = 144;
  const sessionInfoOffset = varHeaderOffset + vars.length * 144;
  const info = new TextEncoder().encode(sessionInfo);
  const bufOffset = sessionInfoOffset + info.length + 4;
  const buffer = new ArrayBuffer(bufOffset + records * bufLen);
  const dv = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  dv.setInt32(0, 2, true);
  dv.setInt32(8, tickRate, true);
  dv.setInt32(16, info.length, true);
  dv.setInt32(20, sessionInfoOffset, true);
  dv.setInt32(24, vars.length, true);
  dv.setInt32(28, varHeaderOffset, true);
  dv.setInt32(32, 1, true);
  dv.setInt32(36, bufLen, true);
  dv.setInt32(52, bufOffset, true);
  dv.setInt32(140, records, true);
  vars.forEach((v, i) => {
    const o = varHeaderOffset + i * 144;
    dv.setInt32(o, v.type, true); dv.setInt32(o + 4, v.offset, true); dv.setInt32(o + 8, 1, true);
    bytes.set(new TextEncoder().encode(v.name), o + 16);
  });
  bytes.set(info, sessionInfoOffset);
  const write = { 0: 'setUint8', 1: 'setUint8', 2: 'setInt32', 3: 'setUint32', 4: 'setFloat32', 5: 'setFloat64' };
  for (let r = 0; r < records; r++) {
    for (const v of vars) {
      const val = channels[v.name].values[r];
      const o = bufOffset + r * bufLen + v.offset;
      if (TYPES[v.type].size === 1) dv[write[v.type]](o, val ? 1 : 0); else dv[write[v.type]](o, val, true);
    }
  }
  return buffer;
}
