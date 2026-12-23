// Stand-in powered antennas for tests, answered by a fake host unit.
//
//   const ant = fakeAntenna({ model: 'bfa', busId: 0x1234abcd, input: 2, side: 'B' });
//   const handler = netv21AntennaHandler([ant]);
//   const host = await startFakeUnit({ model: 'matf', name: 'MATF', extra: handler });
//   const mat = await startMatFake({ extra: netv2AntennaHandler([ant]) });
//   ant.get('Gain'); ant.set('Gain', 12); ant.log
//   handler.state    { timeoutMs, scanning, begun, log }: the host's power-line side
//
// The antenna's message layouts are the real ones: a name is nine bytes on the
// wire (eight characters and a terminator), the gain range is signed, the version
// is [rc, minor, major], the ID reply names the model, and the rotation and
// filter-name entries exist only from the firmware that introduced them.
//
// Stand-ins, chosen for the tests and not known to be what a real unit does: the
// type byte in the host's list (any of 1, 2, 3; it does not follow the model), the
// refusal of a write of the wrong size, the band the tunable-info blob gives around
// the present frequency, and how a host answers for a device it cannot reach: here
// code 11 while it scans, 12 for a place with no device, and on a host that
// brackets device traffic (MATF) 13 outside begin and end. Such a host here lets
// several devices be between begin and end at once; whether a real one does is not
// known.

import { address, encodeValue, decodeValue, loadTable } from '../datalist/datalist.js';
import { GROUP, SYSTEM } from '../wire/netv21.js';

const PL = { OPEN: 0, CLOSE: 1, ID: 2, SERIAL: 3, APP_VERSION: 5, STATUS: 7, SAVE: 17, BLINK: 20, DATA_LIST: 27 };
const SIZES = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4 };
const NAME_BYTES = 9;

/** An identity block: name, hardware option (a letter), hardware class, board revision. */
function idBlock(name, rev) {
  const b = Buffer.alloc(10);
  Buffer.from(name.slice(0, 7), 'latin1').copy(b);
  b[7] = 0x42; b[8] = 1; b[9] = rev;
  return b;
}

/** firmware [rc, minor, major] is at least major.minor-rc (rc 255 = release). */
const atLeast = (fw, M, m, r) => { if (!fw) return true; const [rc, minor, major] = fw; return (major !== M ? major > M : minor !== m ? minor > m : rc >= r); };

export function fakeAntenna({
  model = 'bfa', busId = 0x00c0ffee, input = 1, side = 'A', firmware = [0xff, 7, 1], seed = {},
  gain = { value: 10, min: 0, max: 20 }, tunable = { value: 600, min: 470, max: 790 }, bandHalfWidth = 20,
  saw = { min: 606, max: 614 }, fixed = [{ min: 470, max: 550 }, { min: 550, max: 630 }, { min: 0, max: 0 }, { min: 630, max: 710 }],
  filterNames = ['Tunable', 'NB', 'WB'],
  serial = 'WA0012345', // ten bytes on the wire: blank-padded or zero-padded text
  status = 0x40, // LED orange
  type = 1, // the list entry's type byte: 1, 2 or 3 marks a powered antenna
  idName = model.toUpperCase(), // the model name the antenna gives in its ID reply
} = {}) {
  const table = loadTable(model);
  const byAddr = new Map(table.params.map((p) => [address(p.d, p.id), p]));
  const store = new Map();
  const log = [];
  const state = { status, saves: 0, blink: 0, open: false, gain: { ...gain } };

  const tunedTo = () => (store.has('TunableFilterFreq') ? store.get('TunableFilterFreq').readUInt16LE(0) : tunable.value);
  const infoBlobs = {
    GainInfo: () => { const b = Buffer.alloc(3); b.writeInt8(store.get('Gain')?.readInt8(0) ?? state.gain.value, 0); b.writeInt8(state.gain.min, 1); b.writeInt8(state.gain.max, 2); return b; },
    // the band the tunable filter passes at the frequency it is tuned to
    TunableInfo: () => { const f = tunedTo(); const b = Buffer.alloc(6); b.writeInt16LE(f, 0); b.writeInt16LE(f - bandHalfWidth, 2); b.writeInt16LE(f + bandHalfWidth, 4); return b; },
    FiltersInfo: () => {
      const b = Buffer.alloc(44);
      b.writeInt16LE(tunable.min, 0); b.writeInt16LE(tunable.max, 2);
      b.writeInt16LE(saw.min, 4); b.writeInt16LE(saw.max, 6);
      fixed.slice(0, 9).forEach((r, i) => { b.writeInt16LE(r.min, 8 + i * 4); b.writeInt16LE(r.max, 10 + i * 4); });
      return b;
    },
    FilterId: () => idBlock('FILTER', 1),
    FilterTypeName: () => { const b = Buffer.alloc(30); filterNames.forEach((n, i) => Buffer.from(n.slice(0, 9), 'latin1').copy(b, i * 10)); return b; },
  };
  const exists = (p) => {
    if (p.k === 'DisplayRotate') return atLeast(firmware, 1, 3, 4);
    if (p.k === 'FilterTypeName') return atLeast(firmware, 1, 4, 1);
    return true;
  };
  const wireSize = (p) => (p.k === 'Name' ? NAME_BYTES : SIZES[p.t]);
  const defaults = { Name: model.toUpperCase(), GainMode: 2, Gain: gain.value, FilterType: 0, TunableFilterFreq: tunable.value, FixedFilterFreq: 0,
    Boost: 0, Remote: 1, Led: 1, DisplayBrightness: 5, DisplayTimeout: 30, DisplayColorMode: 0, DisplayRotate: 0, DcIn: 12.1, DcOut: 11.9, ...seed };
  const put = (p, value) => {
    if (p.k === 'Name') {
      const b = Buffer.alloc(NAME_BYTES, 0);
      Buffer.from(String(value).slice(0, NAME_BYTES - 1), 'latin1').copy(b);
      store.set(p.k, b);
    } else {
      store.set(p.k, encodeValue(p, value, true));
    }
  };
  for (const p of table.params) if (defaults[p.k] !== undefined) put(p, defaults[p.k]);

  function dataList(payload) {
    if (payload[0] !== 1 || payload.length < 5) return { code: 8 };
    const a = payload.readUInt32LE(1);
    const p = byAddr.get((a & 0xffff0000) >>> 0);
    if (!p || !exists(p)) return { code: 8 };
    if (payload.length > 5) {
      if (p.a === 'r') return { code: 14 };
      const value = payload.subarray(5);
      if (value.length !== wireSize(p)) return { code: 4 };
      if (p.k === 'Name' && value[NAME_BYTES - 1] !== 0) return { code: 8 };
      store.set(p.k, Buffer.from(value));
    }
    const value = infoBlobs[p.k]?.() ?? store.get(p.k) ?? Buffer.alloc(wireSize(p) ?? 1);
    return { data: Buffer.concat([payload.subarray(0, 5), value]) };
  }

  return {
    model, busId, input, side, type, log, state,
    index: 0,
    handle(cmd, payload) {
      log.push({ cmd, payload: Buffer.from(payload) });
      switch (cmd) {
        case PL.OPEN: state.open = true; return { data: Buffer.alloc(0) };
        case PL.CLOSE: state.open = false; return { data: Buffer.alloc(0) };
        case PL.ID: return idName === null ? { code: 6 } : { data: idBlock(idName, 1) };
        case PL.SERIAL: return serial === null ? { data: Buffer.alloc(0) } : { data: Buffer.concat([Buffer.from(serial, 'latin1'), Buffer.alloc(10, 0x20)]).subarray(0, 10) };
        case PL.APP_VERSION: return firmware ? { data: Buffer.from(firmware) } : { code: 6 }; // null: the antenna gives no version
        case PL.STATUS: return { data: Buffer.from([state.status | (state.blink ? 0x10 : 0)]) };
        case PL.SAVE: state.saves++; return { data: Buffer.alloc(0) };
        case PL.BLINK: state.blink = payload[0] ?? 0; return { data: Buffer.alloc(0) };
        case PL.DATA_LIST: return dataList(payload);
        default: return { code: 6 };
      }
    },
    get(key) {
      const p = table.params.find((x) => x.k === key);
      return p && store.has(key) ? decodeValue(p, store.get(key), true) : undefined;
    },
    set(key, value) {
      put(table.params.find((x) => x.k === key), value);
    },
  };
}

function arrange(antennas, inputs) {
  const by = Array.from({ length: inputs }, () => []);
  for (const a of antennas) { a.index = by[a.input - 1].length; by[a.input - 1].push(a); }
  return by;
}

function info(a) {
  const b = Buffer.alloc(8);
  b[0] = a.input - 1; b[1] = a.index; b[2] = a.side === 'B' ? 1 : 0; b[3] = a.type;
  b.writeUInt32LE(a.busId >>> 0, 4);
  return b;
}

/** The host's power-line side, shared by a handler and the test that drives it. */
function hostState(timeoutMs) {
  return { timeoutMs, scanning: false, begun: new Set(), log: [], scans: [], discoveryMode: 1, scanTimer: null, scanMs: null, toFind: [] };
}

/** The PL reply body: [input, index, cmd, status, data...]. */
function tunnel(antennas, body, st, beginEnd) {
  const [input, index, cmd] = body;
  const a = antennas.find((x) => x.input === input + 1 && x.index === index);
  const head = (code) => Buffer.from([input, index, cmd, 0x40 | code]);
  if (st.scanning) return head(11);
  if (!a) return head(12);
  if (beginEnd && !st.begun.has(`${input}.${index}`)) return head(13);
  const r = a.handle(cmd, body.subarray(3));
  return Buffer.concat([head(r.code ?? 0), r.data ?? Buffer.alloc(0)]);
}

/**
 * For startFakeUnit({ extra }): the host's power-line group (NETv21 group 3).
 *   beginEnd  true: the host passes messages on only between cmd 8 and cmd 9 (a stand-in for a MATF; off unless asked for)
 *   config    the host's configuration reply (system cmd 15), for hosts that have one
 *   answersScan  false: the host gives no reply to the query for its scan state
 */
export function netv21AntennaHandler(antennas, { inputs = 4, beginEnd = false, timeoutMs = 300, config = null, answersScan = true } = {}) {
  const st = hostState(timeoutMs);
  const handler = (req) => {
    if (config && req.group === GROUP.SYSTEM && req.cmd === SYSTEM.CONFIG) return Buffer.from(config);
    if (req.group !== GROUP.POWER_LINE) return undefined;
    st.log.push({ cmd: req.cmd, payload: Buffer.from(req.payload) });
    const by = arrange(antennas, inputs);
    const p = req.payload;
    switch (req.cmd) {
      case 0: {
        if (p.length >= 2) st.timeoutMs = p.readUInt16LE(0);
        const b = Buffer.alloc(2); b.writeUInt16LE(st.timeoutMs);
        return b;
      }
      case 1: return tunnel(antennas, p, st, beginEnd);
      case 2: return Buffer.from(by.map((l) => l.length));
      case 3:
        if (!answersScan && !p.length) return { code: 6 }; // the host does not report its scan state
        // [1, input] starts a scan, [0] stops it, nothing reads its state
        if (p.length >= 2 && p[0] === 1) {
          st.scanning = true;
          st.scans.push({ input: p[1], mode: st.discoveryMode });
          clearTimeout(st.scanTimer);
          // antennas in st.toFind join the list when the scan ends
          st.scanTimer = setTimeout(() => { st.scanning = false; antennas.push(...st.toFind.splice(0)); }, st.scanMs ?? 600);
          st.scanTimer.unref?.();
        } else if (p.length >= 1 && p[0] === 0) {
          st.scanning = false;
          clearTimeout(st.scanTimer);
        }
        return Buffer.from([st.scanning ? 1 : 0]);
      case 4:
        if (p.length >= 1) st.discoveryMode = p[0];
        return Buffer.from([st.discoveryMode ?? 1]);
      case 6: {
        const a = by[p[0]]?.[p[1]];
        return a ? info(a) : { code: 12 };
      }
      case 8: st.begun.add(`${p[0]}.${p[1]}`); return Buffer.alloc(0);
      case 9: st.begun.delete(`${p[0]}.${p[1]}`); return Buffer.alloc(0);
      default: return { code: 6 };
    }
  };
  handler.state = st;
  return handler;
}

/**
 * For startMatFake({ extra }): the MAT's antenna list (0x5D sub 0x0A / 0x0B), its scan state
 * (0x5D sub 8), its power-line timeout (0x11 sub 5) and its NET (0x11) sub 6 tunnel.
 */
export function netv2AntennaHandler(antennas, { inputs = 8, timeoutMs = 300 } = {}) {
  const st = hostState(timeoutMs);
  const handler = (req) => {
    const p = req.payload;
    if (req.dst !== 0) return undefined;
    const by = arrange(antennas, inputs);
    if (req.cmd === 0x5d && p[0] === 0x08 && p.length === 1) return Buffer.from([0x08, st.scanning ? 1 : 0]);
    if (req.cmd === 0x5d && p[0] === 0x0a) return Buffer.from([0x0a, ...by.map((l) => l.length)]);
    if (req.cmd === 0x5d && p[0] === 0x0b) {
      const a = by[p[1]]?.[p[2]];
      return a ? Buffer.concat([Buffer.from([0x0b]), info(a)]) : { code: 12 };
    }
    if (req.cmd === 0x11 && p[0] === 5) {
      st.log.push({ cmd: 0, payload: Buffer.from(p.subarray(1)) });
      if (p.length >= 3) st.timeoutMs = p.readUInt16LE(1);
      const b = Buffer.alloc(3); b[0] = 5; b.writeUInt16LE(st.timeoutMs, 1);
      return b;
    }
    if (req.cmd === 0x11 && p[0] === 6) return Buffer.concat([Buffer.from([6]), tunnel(antennas, p.subarray(1), st, false)]);
    return undefined;
  };
  handler.state = st;
  return handler;
}
