// Power-line (PL) devices: units with no network port of their own, powered and
// controlled over the RF coax by the unit they are connected to (the host: an
// antenna distributor, splitter, fiber link or rack). Messages to them travel
// inside the host's own protocol:
//
//   NETv21 hosts  group 3. cmd 1 carries [input, index, plCmd, payload...] and the
//                 reply is [input, index, plCmd, plStatus, data...]. cmd 2 gives the
//                 device count per input, cmd 6 [input, index] describes one device:
//                 [input, index, side, type, busId u32 LE].
//   NETv2 hosts   (MAT244/288) NET (0x11) sub 6 carries the same message after the
//                 sub byte. The device list comes from antenna command 0x5D,
//                 sub 0x0A (counts per input) and 0x0B [input, index].
//
// Before its first power-line command a host is opened, asked for its power-line
// timeout (how long it waits for a device before answering) and, on the splitters
// and the MAT244/288, set to 500 ms. The reply timeout follows from it. A MATF
// is told which device is about to be spoken to (cmd 8) and when that ends
// (cmd 9). While a host scans its inputs it is left alone.
//
// Inputs and indexes are 0-based on the wire and 1-based in this module's output.
// A device keeps its bus id across rescans; its index on an input may change.

import { GROUP, SYSTEM } from '../wire/netv21.js';
import { CMD as NETV2_CMD } from '../wire/netv2.js';
import { describeCode } from '../wire/frame.js';
import { sessionOpened, DEFAULT_SESSION_PASSWORD, firmwareVersionOf } from '../identify.js';

export const PL_CMD = Object.freeze({
  OPEN: 0, CLOSE: 1, ID: 2, SERIAL: 3, WHO: 4, APP_VERSION: 5, BOOT_VERSION: 6, STATUS: 7, EVENTS: 8, ERRORS: 9,
  NAME: 10, GAIN: 11, SAVE: 17, SUPPLY: 18, TEMPERATURE: 19, BLINK: 20, DATA_LIST: 27,
});

/** Host commands in NETv21 group 3. */
export const PLM = Object.freeze({
  TIMEOUT: 0, COMMUNICATION: 1, GET_DEVICES: 2, DISCOVERY: 3, DISCOVERY_MODE: 4, DISCOVERY_INFO: 5, DEVICE_INFO: 6,
  CLEAR_MEMORY: 7, COMMUNICATION_BEGIN: 8, COMMUNICATION_END: 9,
});

/** Units that power and control antennas on their inputs, and the protocol they carry them in. */
export const HOST_PROTOCOLS = Object.freeze({
  mat288: 'netv2', mat244: 'netv2', matf: 'netv21', bflx2: 'netv21', mrk16: 'netv21', spl2208: 'netv21', spl2216: 'netv21',
});

/** The carrying protocol of a host, from the name it identifies with; undefined when it is not a host. */
export function hostProtocolFor(idName) {
  const n = String(idName ?? '').trim().toUpperCase();
  if (/^MAT(288|244)/.test(n)) return 'netv2';
  if (/^(MATF|BFL[XRT]2|MRK16|SPL)/.test(n)) return 'netv21';
  return undefined;
}

/**
 * What a host needs around its power-line commands, from its ID name or model id:
 *   beginEnd      each device's traffic is bracketed with cmd 8 / cmd 9 (MATF)
 *   setTimeout    the power-line timeout is set to 500 ms (splitters, MAT244/288)
 *   needsConfig   antennas are powered only by the transmitting kind (fiber links)
 */
export function hostTraits(name) {
  const n = String(name ?? '').trim().toUpperCase();
  return {
    beginEnd: /^MATF/.test(n),
    setTimeout: /^(SPL|MAT(288|244))/.test(n),
    needsConfig: /^BFL/.test(n),
  };
}

export const HOST_TIMEOUT_MS = 500;
const MIN_REPLY_TIMEOUT_MS = 1500;
/** The reply timeout for a power-line command on a host whose own timeout is t ms. */
export const replyTimeoutFor = (t) => Math.max(3 * ((Number(t) || 0) + 150), MIN_REPLY_TIMEOUT_MS);

/** Device type byte -> model id. */
export const PL_TYPES = Object.freeze({ 1: 'bfa', 2: 'lfa', 3: 'adfa' });

const NETV2_NET = 0x11;
const NETV2_NET_TIMEOUT = 5;
const NETV2_NET_RAW = 6;
const NETV2_ANTENNA = 0x5d;
const NETV2_SCAN = 0x08;
const NETV2_DEVICE_COUNTS = 0x0a;
const NETV2_DEVICE_INFO = 0x0b;

/** busId as the 8-digit lower-case hex used in device ids. */
export const busIdHex = (busId) => (busId >>> 0).toString(16).padStart(8, '0');

function decodeInfo(b, at) {
  if (!b || b.length < at + 8) return null;
  return {
    input: b[at] + 1,
    index: b[at + 1],
    side: b[at + 2] === 0 ? 'A' : 'B',
    type: b[at + 3],
    model: PL_TYPES[b[at + 3]] ?? null,
    busId: b.readUInt32LE(at + 4),
  };
}

// What is known about each host connection, shared by every device behind it.
const prepared = new WeakMap(); // link -> { ready: Promise, named, opened, supported, timeoutMs, scanning, scanAt }
const SCAN_STATE_MAX_AGE_MS = 1000;
// first MAT244/288 application version that lists antennas and reports a scan state: [major, minor, release candidate]
const MAT_ANTENNAS_FROM = [1, 9, 0];

/** Whether a version { major, minor, rc } (rc 255 = release) is at least [major, minor, rc]. */
function versionAtLeast(v, [major, minor, rc]) {
  if (v.major !== major) return v.major > major;
  if (v.minor !== minor) return v.minor > minor;
  return v.rc >= rc;
}

export class PowerLineHost {
  /**
   * @param {import('../link.js').Link} link  connection to the host
   * @param {object} [o]
   * @param {'netv21'|'netv2'} [o.protocol]
   * @param {number} [o.dst]  the host's processor address
   * @param {string} [o.name]  the host's ID name or model id (see hostTraits)
   */
  constructor(link, { protocol = 'netv21', dst = 0, name = '' } = {}) {
    this.link = link;
    this.protocol = protocol;
    this.dst = dst;
    this.name = String(name ?? '').toLowerCase();
    this.traits = hostTraits(name);
  }

  get #state() {
    let s = prepared.get(this.link);
    if (!s) {
      s = { ready: null, named: false, opened: false, supported: true, antennas: true, timeoutMs: MIN_REPLY_TIMEOUT_MS, scanning: false, scanAt: 0 };
      prepared.set(this.link, s);
    }
    return s;
  }

  /** The reply timeout for a command the host passes on to a device. */
  get timeoutMs() {
    return this.#state.timeoutMs;
  }

  #plm(cmd, payload = null, opts = { timeoutMs: 800, tries: 2 }) {
    return this.link.netv21(this.dst, GROUP.POWER_LINE, cmd, payload, opts);
  }

  /**
   * Once per connection, before the first power-line command: opens the host, checks
   * that it powers antennas at all, and reads (and where needed sets) its power-line
   * timeout. Resolves whether the host takes power-line commands.
   */
  prepare() {
    const s = this.#state;
    // a host first used without its name is prepared again once the name says it needs more
    const named = this.traits.beginEnd || this.traits.setTimeout || this.traits.needsConfig;
    if (!s.ready || (named && !s.named)) {
      s.named ||= named;
      s.ready = (s.ready ?? Promise.resolve()).then(() => this.#prepare(s)).catch(() => {});
    }
    return s.ready.then(() => s.supported);
  }

  async #prepare(s) {
    const quick = { timeoutMs: 800, tries: 1 };
    if (!s.opened) {
      let reply = null;
      try {
        if (this.protocol === 'netv2') reply = await this.link.netv2(this.dst, NETV2_CMD.OPEN, null, quick);
        else {
          const word = this.password || DEFAULT_SESSION_PASSWORD[this.name] || '';
          reply = await this.link.netv21(this.dst, GROUP.SYSTEM, SYSTEM.OPEN, word ? Buffer.from(word, 'latin1') : null, quick);
        }
      } catch {}
      // the host says whether the session is open: one byte with bit 0 clear
      if (!sessionOpened(reply)) throw new Error(`${this.name || 'the host'} did not open a session`);
      s.opened = true;
    }
    if (this.protocol === 'netv2' && s.antennas === true && !s.antennaVersionRead) {
      // the antenna list and scan state are asked for only by an application version that has them; a MAT that
      // gives no version is taken to have them
      s.antennaVersionRead = true;
      const v = await firmwareVersionOf(this.link, 'netv2', this.dst);
      s.antennas = v ? versionAtLeast(v, MAT_ANTENNAS_FROM) : true;
    }
    if (this.traits.needsConfig) {
      // configuration: [layout, size, kind, channels...]; kind 1 transmits (and powers antennas), 2 receives
      let kind = null;
      try {
        const c = await this.link.netv21(this.dst, GROUP.SYSTEM, SYSTEM.CONFIG, null, { timeoutMs: 800, tries: 2 });
        if (c.length >= 3 && c[0] === 1) kind = c[2];
      } catch {}
      s.supported = kind === 1;
      if (!s.supported) return;
    }
    let t = null;
    try {
      if (this.protocol === 'netv2') {
        const r = await this.link.netv2(this.dst, NETV2_NET, Buffer.from([NETV2_NET_TIMEOUT]), quick);
        if (r.length >= 3) t = r.readUInt16LE(1);
      } else {
        const r = await this.#plm(PLM.TIMEOUT, null, quick);
        if (r.length >= 2) t = r.readUInt16LE(0);
      }
    } catch {}
    if (this.traits.setTimeout) {
      const v = Buffer.alloc(2);
      v.writeUInt16LE(HOST_TIMEOUT_MS);
      try {
        if (this.protocol === 'netv2') await this.link.netv2(this.dst, NETV2_NET, Buffer.concat([Buffer.from([NETV2_NET_TIMEOUT]), v]), quick);
        else await this.#plm(PLM.TIMEOUT, v, quick);
        t = HOST_TIMEOUT_MS;
      } catch {}
    }
    if (t !== null) s.timeoutMs = replyTimeoutFor(t);
  }

  /**
   * Whether the host is scanning its inputs for devices. Devices are not spoken to
   * meanwhile. The answer is kept for a second, so a burst of commands asks once.
   */
  async scanning({ fresh = false } = {}) {
    const s = this.#state;
    if (!fresh && Date.now() - s.scanAt < SCAN_STATE_MAX_AGE_MS) return s.scanning;
    await this.prepare();
    // a MAT with an application version too old for the scan state is not asked
    if (this.protocol === 'netv2' && !s.antennas) return false;
    try {
      const quick = { timeoutMs: 800, tries: 1 };
      const r = this.protocol === 'netv2'
        ? (await this.link.netv2(this.dst, NETV2_ANTENNA, Buffer.from([NETV2_SCAN]), quick)).subarray(1)
        : await this.#plm(PLM.DISCOVERY, null, quick);
      if (!r.length) throw new Error('missing scan state');
      s.scanning = r[0] !== 0;
    } catch {
      s.scanning = null;
    }
    s.scanAt = Date.now();
    return s.scanning;
  }

  /**
   * Starts the host's scan for powered antennas: on every input, on only those whose booster is powered, or on one
   * input (0-based; the mode byte sent is 1).
   * The host powers its inputs off while it scans. NETv21 hosts only (the MAT244/288 have their own scan settings).
   */
  async startScan({ boostedOnly = false, input = 0xff } = {}) {
    if (this.protocol !== 'netv21') throw new Error('this host starts its scan from its own settings');
    await this.#plm(PLM.DISCOVERY_MODE, Buffer.from([boostedOnly ? 0 : 1]));
    await this.#plm(PLM.DISCOVERY, Buffer.from([1, input & 0xff])); // 255: all inputs, else one input (0-based)
    const s = prepared.get(this.link);
    if (s) { s.scanning = true; s.scanAt = Date.now(); }
  }

  /** Stops a running scan. */
  async stopScan() {
    if (this.protocol !== 'netv21') throw new Error('this host stops its scan from its own settings');
    await this.#plm(PLM.DISCOVERY, Buffer.from([0]));
    const s = prepared.get(this.link);
    if (s) { s.scanning = false; s.scanAt = Date.now(); }
  }

  /** Every PL device the host knows about, in input order; none when the host powers no antennas. */
  async list({ timeoutMs = 800 } = {}) {
    if (!await this.prepare()) return [];
    if (this.protocol === 'netv2' && !this.#state.antennas) return [];
    const opts = { timeoutMs, tries: 2 };
    const out = [];
    if (this.protocol === 'netv2') {
      const counts = await this.link.netv2(this.dst, NETV2_ANTENNA, Buffer.from([NETV2_DEVICE_COUNTS]), opts);
      for (let i = 0; i + 1 < counts.length; i++) {
        for (let k = 0; k < counts[i + 1]; k++) {
          const b = await this.link.netv2(this.dst, NETV2_ANTENNA, Buffer.from([NETV2_DEVICE_INFO, i, k]), opts);
          const d = decodeInfo(b, 1);
          if (d) out.push(d);
        }
      }
      return out;
    }
    const counts = await this.#plm(PLM.GET_DEVICES, null, opts);
    for (let i = 0; i < counts.length; i++) {
      for (let k = 0; k < counts[i]; k++) {
        const b = await this.#plm(PLM.DEVICE_INFO, Buffer.from([i, k]), opts);
        const d = decodeInfo(b, 0);
        if (d) out.push(d);
      }
    }
    return out;
  }

  /** What the host lists at (input, index), or null when nothing is there. */
  async info(input, index) {
    if (!await this.prepare()) return null;
    const opts = { timeoutMs: 800, tries: 1 };
    try {
      return this.protocol === 'netv2'
        ? decodeInfo(await this.link.netv2(this.dst, NETV2_ANTENNA, Buffer.from([NETV2_DEVICE_INFO, input - 1, index]), opts), 1)
        : decodeInfo(await this.#plm(PLM.DEVICE_INFO, Buffer.from([input - 1, index]), opts), 0);
    } catch {
      return null;
    }
  }

  /**
   * The device with this bus id, or null. When an input is given the device on that
   * input is preferred; a device that was moved to another input is still found as
   * long as its bus id is listed only once.
   */
  async find(busId, input = undefined) {
    const same = (await this.list()).filter((d) => d.busId === (busId >>> 0));
    if (input !== undefined && input !== null) {
      const there = same.find((d) => d.input === input);
      if (there) return there;
      return same.length === 1 ? same[0] : null;
    }
    return same.length === 1 ? same[0] : null;
  }

  /** Tells a host that brackets device traffic that (input, index) is about to be spoken to. */
  async begin(input, index) {
    if (!this.traits.beginEnd || this.protocol !== 'netv21') return;
    await this.prepare();
    try { await this.#plm(PLM.COMMUNICATION_BEGIN, Buffer.from([input - 1, index]), { timeoutMs: 800, tries: 1 }); } catch {}
  }

  /** The counterpart of begin, after the device was closed. */
  async end(input, index) {
    if (!this.traits.beginEnd || this.protocol !== 'netv21') return;
    try { await this.#plm(PLM.COMMUNICATION_END, Buffer.from([input - 1, index]), { timeoutMs: 800, tries: 1 }); } catch {}
  }

  /**
   * Sends one PL command to the device at (input, index) and returns its reply data.
   * Rejects with err.code set when the device answers with an error. The host answers
   * once the device has, or when its own power-line timeout runs out.
   */
  async send(input, index, cmd, payload = null, { timeoutMs = undefined, tries = 2 } = {}) {
    await this.prepare();
    timeoutMs ??= this.timeoutMs;
    const body = Buffer.concat([Buffer.from([input - 1, index, cmd]), payload ? Buffer.from(payload) : Buffer.alloc(0)]);
    let reply;
    if (this.protocol === 'netv2') {
      reply = await this.link.netv2(this.dst, NETV2_NET, Buffer.concat([Buffer.from([NETV2_NET_RAW]), body]), { timeoutMs, tries });
      reply = reply.subarray(1);
    } else {
      reply = await this.link.netv21(this.dst, GROUP.POWER_LINE, PLM.COMMUNICATION, body, { timeoutMs, tries });
    }
    if (!reply || reply.length < 4) throw new Error('short power-line reply');
    if (!reply.subarray(0, 3).equals(body.subarray(0, 3))) throw new Error('unexpected power-line reply target or command');
    const code = reply[3] & 0x3f;
    if (code !== 0) throw Object.assign(new Error(`power-line device: ${describeCode(code)}`), { code });
    return reply.subarray(4);
  }
}

/** A parameter-table client for one PL device (same interface as DataListClient). */
export class PowerLineDataList {
  constructor(host, input, index) {
    this.host = host;
    this.input = input;
    this.index = index;
  }

  static #addr(p, index) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(((p.d << 28) | (p.id << 16) | (index & 0xffff)) >>> 0);
    return b;
  }

  async read(p, index = 0, decode) {
    return decode(p, await this.readRaw(p, index));
  }

  async readRaw(p, index = 0) {
    const header = Buffer.concat([Buffer.from([1]), PowerLineDataList.#addr(p, index)]);
    const data = await this.host.send(this.input, this.index, PL_CMD.DATA_LIST, header);
    if (!data.subarray(0, 5).equals(header) || data.length === 5) throw new Error(`invalid parameter reply to ${p.k}`);
    return data.subarray(5);
  }

  async write(p, encoded, index = 0) {
    await this.host.send(this.input, this.index, PL_CMD.DATA_LIST, Buffer.concat([Buffer.from([1]), PowerLineDataList.#addr(p, index), encoded]));
  }
}
