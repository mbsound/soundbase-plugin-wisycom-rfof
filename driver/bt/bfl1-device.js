// The BFLT1 (transmitting) and BFLR1 (receiving) fiber links: one channel each.
//
// The unit is driven with NETv21 messages over the connection it is given:
//
//   open      session open, status reports off, then the configuration, ID, serial, product name and the two
//             versions, then each setting once, then status reports on
//   status    the unit sends its status by itself once reports are on; nothing is polled. When no report has
//             come for half a second, reports are switched on again.
//   events    a status report can say that events are waiting: they are fetched, and each event names what
//             to read again
//   set       one setting written, then saved, then everything saved. A setting is not read back: the shown
//             value follows the unit's answer, an event or a status report. A write or a save the unit answers
//             with an error, or does not answer, fails the change.
//   answers   over Bluetooth a request can be ended by an acknowledgement to something else. The unit's own
//             answer then arrives by itself: it is waited for, and it counts like any other. Whatever the unit
//             sends is taken by its group and command, whenever it arrives.
//
// The pairing exchange belongs to the Bluetooth connection and is not part of this class.

import { ResponseError } from '../link.js';
import { GROUP, SYSTEM, DATA_LIST } from '../wire/netv21.js';

const UNIT_KEY = 'x.wisycom-rfof.unit';
const SETTINGS_KEY = 'x.wisycom-rfof.settings';

/** The settings, by number. Every one is read and written at index 0, except a filter record (index = filter). */
export const PARAM = Object.freeze({
  NAME: 0, BOOST: 200, GAIN: 201, RF_MODE: 202,
  FILTER_ID: 300, TUNE_FREQ: 302, LINK: 303, FILTER_COUNT: 304, FILTER_RECORD: 305, LASER_POWER: 306,
});
export const CONTROL = Object.freeze({ AUTOSTATUS: 0, SAVE: 2, SAVE_ALL: 3 });
export const MODE = Object.freeze({ IFB: 0, ANT: 1 });
export const FILTER = Object.freeze({ VALID: 1, VISIBLE: 2, TUNABLE: 4, SAW: 8 });
/** The two kinds of filter, as the filter type setting names them. */
export const FILTER_TYPE = Object.freeze({ TUNABLE: 'Tunable', BANDPASS: 'Bandpass' });
export const EVENT = Object.freeze({ SETTING_CHANGED: 1, FREQUENCY_CHANGED: 2 });
export const LED_RED = 1;

/** The period sent with the status report switch. */
export const STATUS_PERIOD = 50;
/** Status reports are switched on again when none has come for this long. */
export const STATUS_QUIET_MS = 500;

export const NAME_LENGTH = 12;
const NAME_CHARS = /^[0-9A-Za-z_ -]*$/;
/** A name is written as 15 bytes: the setting number, the characters, zeros to the end. */
const NAME_WRITE_SIZE = 15;
export const GAIN_CHOICES = Object.freeze([-6, 0, 6]);
export const TUNE_MIN = 460;
export const TUNE_MAX = 740;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
/** True for a failure that is the unit's doing (an error code, or no answer of its own) while the connection stands. */
const unitSaysNo = (err) => err instanceof ResponseError || err?.unconfirmed === true;
const hex = (n) => '0x' + n.toString(16).padStart(2, '0');
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); return b; };

/** Characters up to the first zero byte, at most n of them, with blanks at the end cut. */
function text(p, at, n) {
  let s = '';
  for (let i = at; i < at + n && i < p.length && p[i] !== 0; i++) s += String.fromCharCode(p[i]);
  return s.trimEnd();
}

/** A gain as it is written out: +6, ±0, -6. */
export const gainText = (g) => (g > 0 ? `+${g}` : g === 0 ? '±0' : `${g}`);
/** A mode as it is written out. */
export const modeText = (m) => (m === MODE.IFB ? 'IFB' : m === MODE.ANT ? 'ANT' : 'UNKWN');
/** A filter as it is written out: its range, or Tunable. */
export const filterText = (f) => (f.flags & FILTER.TUNABLE ? 'Tunable' : `${f.min}-${f.max}`);

/** The ID reply: model in the first six bytes, then option (7), class (8), hardware revision (9), country (10..11). */
export function decodeId(p) {
  if (!p) return null;
  return {
    name: text(p, 0, 6),
    option: p.length > 7 ? String.fromCharCode(p[7]) : null,
    hwClass: p.length > 8 ? p[8] : null,
    hwRev: p.length > 9 ? p[9] : null,
    country: p.length >= 12 ? text(p, 10, 2) : null,
  };
}

/** A version reply: [rc, revision, minor, major]. rc 1..254 marks a release candidate. */
export function decodeVersion(p) {
  if (!p || p.length < 4) return null;
  const [rc, revision, minor, major] = p;
  return { major, minor, revision, rc, text: `${major}.${minor}.${revision}${rc > 0 && rc < 255 ? `-rc${rc}` : ''}` };
}

/**
 * The configuration reply: the count of RF ranges at 6, each range [low Hz u32, high Hz u32] from 7, then the
 * count of optical ranges and each as [low nm u16, high nm u16].
 */
export function decodeConfig(p) {
  if (!p || p.length < 7) return null;
  const n = p[6];
  const ranges = [];
  for (let i = 0; i < n && 15 + 8 * i <= p.length; i++) ranges.push({ minHz: p.readUInt32LE(7 + 8 * i), maxHz: p.readUInt32LE(11 + 8 * i) });
  const optical = [];
  const at = 7 + 8 * n;
  if (at < p.length) {
    const m = p[at];
    for (let j = 0; j < m && at + 5 + 4 * j <= p.length; j++) optical.push({ minNm: p.readUInt16LE(at + 1 + 4 * j), maxNm: p.readUInt16LE(at + 3 + 4 * j) });
  }
  return { ranges, optical };
}

/** A filter record as answered: [index, -, number u16, flags, ten characters of name, low u16, high u16]. */
export function decodeFilterRecord(p) {
  if (!p || p.length < 19) return null;
  return { id: p[0], flags: p[4], name: text(p, 5, 10).replace(/[\0 ]+$/, ''), min: p.readUInt16LE(15), max: p.readUInt16LE(17) };
}

/**
 * A status report. Both models: bit 1 of the first word = panel locked, bit 2 of the first byte = events waiting,
 * byte 2 = the right light's colour (bits 0..2) and the left light's (bits 3..5), word at 4 = link on (bit 0) and
 * boost on (bit 1). Then four-byte readings: a transmitter's are antenna volts, laser current, RF detector, antenna
 * current, supply volts; a receiver's are antenna volts, photodiode monitor, supply volts, antenna current.
 * Returns null for a report shorter than its layout.
 */
export function decodeStatus(p, transmitter) {
  if (!p || p.length < (transmitter ? 26 : 22)) return null;
  const first = p.readUInt16LE(0), state = p.readUInt16LE(4);
  const st = {
    panelLocked: !!(first & 2), eventsWaiting: !!(p[0] & 4),
    rightLed: p[2] & 7, leftLed: (p[2] >> 3) & 7,
    linkOn: !!(state & 1), boostOn: !!(state & 2),
    antennaVolts: p.readUInt32LE(6),
  };
  if (transmitter) {
    return { ...st, laserCurrent: p.readUInt32LE(10), rfDetector: p.readUInt32LE(14), antennaCurrent: p.readUInt32LE(18), supplyVolts: p.readUInt32LE(22) };
  }
  return { ...st, photodiode: p.readUInt32LE(10), supplyVolts: p.readUInt32LE(14), antennaCurrent: p.readUInt32LE(18) };
}

/** True when a report says events are waiting (readable from a report of any length). */
const eventsWaiting = (p) => !!p && p.length >= 1 && (p[0] & 4) !== 0;

export class Bfl1Device {
  constructor({ link, model, report, statusQuietMs = STATUS_QUIET_MS, answerMs = link.timeoutMs }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.transmitter = model.id === 'bflt1';
    this.channelCount = 1;
    this.statusQuietMs = statusQuietMs;
    /** How long the unit's own answer is waited for once its request was ended by another acknowledgement. */
    this.answerMs = answerMs;
    /** The requests whose answer is still awaited, oldest first. */
    this.waiting = [];

    this.id = null;
    this.serial = null;
    this.productName = null;
    this.versions = { app: null, boot: null };
    this.config = null;

    this.name = null;
    this.mode = null;
    this.gain = null;
    this.boostOn = null;
    this.linkOn = null;
    this.leftLed = null;
    this.rightLed = null;
    this.supplyVolts = null;
    this.photodiode = null;
    this.laserPower = null;
    /** A transmitter's filters, by index (null until the count is read; an entry is null until its record is). */
    this.filters = null;
    this.filter = null;
    /** The fixed band-pass filter last in use: the one the Bandpass choice goes back to. */
    this.lastFixed = null;
    /** What a transmitter passes in IFB mode: the RF range of the configuration, in MHz. */
    this.ifbRange = null;

    this.ready = false;
    this.statusOn = false;
    this.lastStatusAt = null;
    this.lastQuietCheck = 0;
    this.waking = false;
    this.fetchingEvents = false;
    this.shown = '';
    this.onFrame = (m) => this.#frame(m);
  }

  // ---------------------------------------------------------------- wire

  /**
   * One request, and the unit's answer to it: resolves with the answer's payload. Throws a ResponseError when the
   * answer carries an error code, an error marked `unconfirmed` when the request was ended by an acknowledgement
   * to something else and the unit's own answer did not follow, and the Link's error when the unit does not
   * answer at all. `mine(payload)` tells an answer to this request from one to another request of the same
   * group and command.
   */
  async #exchange(group, cmd, payload = null, mine = null) {
    const body = payload ?? Buffer.alloc(0);
    const w = { group, cmd, body, mine, answer: undefined, wake: null, timer: null };
    this.waiting.push(w);
    const done = () => {
      clearTimeout(w.timer);
      const at = this.waiting.indexOf(w);
      if (at >= 0) this.waiting.splice(at, 1);
    };
    try {
      const p = await this.link.netv21(0, group, cmd, body);
      if (p !== null && (!mine || mine(p))) {
        done();
        // a message of the same kind that came straight after the answer was not for this request
        if (w.answer) this.#frame(w.answer);
        return p;
      }
      // the answer to an earlier request of the same kind goes where it belongs; this one's is still to come
      if (p !== null) this.#frame({ protocol: 'netv21', isAck: true, code: 0, group, cmd, payload: p });
      const m = w.answer !== undefined ? w.answer : await new Promise((resolve) => {
        w.wake = resolve;
        w.timer = setTimeout(() => resolve(null), this.answerMs);
      });
      const what = `${this.link.host} NETv21 ${hex(group)}/${hex(cmd)} to 0`;
      if (!m) throw Object.assign(new Error(`${what}: the unit did not answer`), { unconfirmed: true });
      if (m.code !== 0) throw new ResponseError(m.code, what);
      return m.payload;
    } finally {
      done();
    }
  }

  /** True once the Link has let go of a waiting request: it is neither under way there nor still queued. */
  #left(w) {
    const { inFlight, queue } = this.link;
    return inFlight?.req?.payload !== w.body && !queue?.some((j) => j.req?.payload === w.body);
  }

  /**
   * Hands an acknowledgement to the oldest request that is waiting for one of its kind and has already left the
   * Link (so was ended by something else). True when one took it.
   */
  #answers(m) {
    const w = this.waiting.find((x) => x.answer === undefined && x.group === m.group && x.cmd === m.cmd
      && (m.code !== 0 || !x.mine || x.mine(m.payload)) && this.#left(x));
    if (!w) return false;
    w.answer = m;
    w.wake?.(m);
    return true;
  }

  /** One request whose failure is carried on from: an error code, or no answer of the unit's own, is null here. */
  async #ask(dst, group, cmd, payload = null, mine = null) {
    try {
      return await this.#exchange(group, cmd, payload, mine);
    } catch (err) {
      if (unitSaysNo(err)) return null;
      throw err;
    }
  }

  #autostatus(on) {
    return this.#ask(0, GROUP.CONTROL, CONTROL.AUTOSTATUS, Buffer.concat([Buffer.from([on ? 1 : 0]), u16(STATUS_PERIOD)]));
  }

  /**
   * True for a setting's answer that names this setting, and for a filter record this filter (an answer too
   * short to name a setting passes).
   */
  #names(id, index) {
    return (p) => p.length < 4 || (p.readUInt16LE(2) === id && (id !== PARAM.FILTER_RECORD || p[0] === (index & 0xff)));
  }

  async #read(id, index = 0) {
    const p = await this.#ask(0, GROUP.DATA_LIST, DATA_LIST.DATA, Buffer.concat([u16(index), u16(id)]), this.#names(id, index));
    if (p) await this.#value(p);
  }

  /**
   * Writes a setting at index 0, then saves it, then saves everything: all three are sent whatever the unit
   * answers. Fails when the unit refuses the write or a save, or does not answer one of them itself.
   */
  async #write(id, bytes) {
    let body = Buffer.concat([u16(id), bytes]);
    if (id === PARAM.NAME) {
      const padded = Buffer.alloc(NAME_WRITE_SIZE);
      body.copy(padded);
      body = padded;
    }
    let failed = null;
    const step = async (what, send) => {
      try {
        return await send();
      } catch (err) {
        if (!unitSaysNo(err)) throw err;
        const why = err instanceof ResponseError ? err.message.replace(/^.*: /, '') : 'the unit did not confirm it';
        failed ??= what === 'write' ? err : new Error(`${this.model.name}: the change was not saved in the unit (${why})`);
        return null;
      }
    };
    const p = await step('write', () => this.#exchange(GROUP.DATA_LIST, DATA_LIST.DATA, Buffer.concat([u16(0), body]), this.#names(id, 0)));
    if (p) await this.#value(p);
    await step('save', () => this.#exchange(GROUP.CONTROL, CONTROL.SAVE, u16(id)));
    await step('save', () => this.#exchange(GROUP.CONTROL, CONTROL.SAVE_ALL));
    if (failed) throw failed;
  }

  // ---------------------------------------------------------------- start

  async open() {
    this.link.on('event', this.onFrame);
    this.link.on('unsolicited', this.onFrame);
    try {
      await this.#exchange(GROUP.SYSTEM, SYSTEM.OPEN);
    } catch (err) {
      throw new Error(`${this.link.host} did not open a session (${err.message})`);
    }
    await this.#autostatus(false);

    for (const cmd of [SYSTEM.CONFIG, SYSTEM.ID, SYSTEM.SERIAL, SYSTEM.PRODUCT_NAME, SYSTEM.APP_VERSION, SYSTEM.BOOT_VERSION]) {
      this.#system(cmd, await this.#ask(0, GROUP.SYSTEM, cmd));
    }

    if (this.transmitter) {
      await this.#read(PARAM.FILTER_COUNT);
      for (let i = 0; i < (this.filters?.length ?? 0); i++) await this.#read(PARAM.FILTER_RECORD, i);
    }
    for (const id of [PARAM.NAME, PARAM.BOOST, PARAM.GAIN, PARAM.RF_MODE]) await this.#read(id);
    if (this.transmitter) {
      for (const id of [PARAM.FILTER_ID, PARAM.TUNE_FREQ, PARAM.LINK, PARAM.LASER_POWER]) await this.#read(id);
    }
    await this.#autostatus(true);
    this.statusOn = true;
    this.ready = true;
  }

  /** The session itself is closed by whoever holds the connection. */
  close() {
    this.ready = false;
    this.statusOn = false;
    this.link.off('event', this.onFrame);
    this.link.off('unsolicited', this.onFrame);
    // nothing is waited for any longer
    for (const w of this.waiting) { w.answer ??= null; w.wake?.(null); }
  }

  /** What the unit says about itself, by the command it answers. */
  #system(cmd, p) {
    if (!p) return;
    switch (cmd) {
      case SYSTEM.CONFIG: this.#config(p); break;
      case SYSTEM.ID: this.id = decodeId(p); break;
      case SYSTEM.SERIAL: this.serial = text(p, 0, p.length); break;
      case SYSTEM.PRODUCT_NAME: this.productName = text(p, 0, p.length); break;
      case SYSTEM.APP_VERSION: this.versions.app = decodeVersion(p)?.text ?? null; break;
      case SYSTEM.BOOT_VERSION: this.versions.boot = decodeVersion(p)?.text ?? null; break;
      default:
    }
  }

  #config(p) {
    const c = decodeConfig(p);
    if (!c || this.config) return;
    this.config = c;
    // each RF range in turn, so the last one stands
    for (const r of c.ranges) this.ifbRange = { min: Math.trunc(r.minHz / 1_000_000) & 0xffff, max: Math.trunc(r.maxHz / 1_000_000) & 0xffff };
  }

  // ---------------------------------------------------------------- what the unit says

  /**
   * Anything the unit sends that is not the answer to the request under way: the awaited answer to a request
   * that was ended by something else, or a message taken by its group and command.
   */
  #frame(m) {
    if (m.protocol !== 'netv21') return;
    if (m.isAck && this.#answers(m)) return;
    if (m.code !== 0) return;
    if (m.group === GROUP.SYSTEM) {
      // either kind of status report shows that reports are coming
      if (m.cmd === SYSTEM.STATUS) this.lastStatusAt = Date.now();
      else if (m.cmd === SYSTEM.STATUS_EXT) this.#status(m.payload);
      else if (m.cmd === SYSTEM.EVENT) this.#events(m.payload).catch(() => {});
      else this.#system(m.cmd, m.payload);
    } else if (m.group === GROUP.DATA_LIST && m.cmd === DATA_LIST.DATA) this.#value(m.payload).then(() => this.#publish()).catch(() => {});
  }

  #status(p) {
    this.lastStatusAt = Date.now();
    if (eventsWaiting(p)) this.#fetchEvents();
    const st = decodeStatus(p, this.transmitter);
    if (!st) return;
    this.rightLed = st.rightLed;
    this.leftLed = st.leftLed;
    this.linkOn = st.linkOn;
    // a transmitter has no boost in IFB mode, a receiver none in ANT mode
    const mode = this.mode ?? MODE.IFB;
    this.boostOn = (this.transmitter ? mode !== MODE.IFB : mode !== MODE.ANT) ? st.boostOn : false;
    this.supplyVolts = st.supplyVolts;
    if (!this.transmitter) this.photodiode = st.photodiode;
    this.#publish();
  }

  /** Asks for the waiting events, one request at a time. */
  async #fetchEvents() {
    if (this.fetchingEvents) return;
    this.fetchingEvents = true;
    try {
      const p = await this.#ask(0, GROUP.SYSTEM, SYSTEM.EVENT);
      if (p) await this.#events(p);
    } catch {
      // the next status report asks again
    } finally {
      this.fetchingEvents = false;
    }
  }

  /** Each byte is one event: a changed setting reads name, gain and mode again; a changed frequency the filter. */
  async #events(p) {
    for (const code of p) {
      if (code === EVENT.SETTING_CHANGED) {
        for (const id of [PARAM.NAME, PARAM.GAIN, PARAM.RF_MODE]) await this.#read(id);
      } else if (code === EVENT.FREQUENCY_CHANGED && this.transmitter) {
        await this.#read(PARAM.FILTER_ID);
      }
    }
    this.#publish();
  }

  /** One setting's value, as answered: [index, -, number u16, value]. */
  async #value(p) {
    if (!p || p.length < 4) return;
    const id = p.readUInt16LE(2);
    const has = (n) => p.length >= 4 + n;
    switch (id) {
      case PARAM.NAME: this.name = text(p, 4, p.length - 4); return;
      case PARAM.BOOST: if (has(1)) this.boostOn = p[4] > 0; return;
      case PARAM.GAIN: if (has(1)) this.gain = p.readInt8(4); return;
      case PARAM.RF_MODE: if (has(1)) this.mode = p[4]; return;
      default: break;
    }
    if (!this.transmitter) return;
    switch (id) {
      case PARAM.LINK: if (has(1)) this.linkOn = p[4] > 0; return;
      case PARAM.LASER_POWER: if (has(2)) this.laserPower = p.readUInt16LE(4) / 10; return;
      case PARAM.FILTER_COUNT:
        if (has(1) && !this.filters) this.filters = new Array(p[4]).fill(null);
        return;
      case PARAM.FILTER_RECORD: {
        const f = decodeFilterRecord(p);
        if (!f || !this.filters || f.id >= this.filters.length) return;
        // a record read again changes the filter in place, so the selected filter follows
        if (this.filters[f.id]) Object.assign(this.filters[f.id], f);
        else this.filters[f.id] = f;
        return;
      }
      case PARAM.FILTER_ID: {
        if (!has(1) || !this.filters || p[4] >= this.filters.length) return;
        const f = this.filters[p[4]];
        const changed = this.filter !== f;
        this.filter = f;
        if (f && !(f.flags & FILTER.TUNABLE)) this.lastFixed = f;
        // a tunable filter's range moves with its tuning: its record is read again whenever it is (still) selected
        if (this.ready && f && (changed || f.flags & FILTER.TUNABLE) && (f.flags & FILTER.TUNABLE)) await this.#read(PARAM.FILTER_RECORD, f.id);
        return;
      }
      default:
        // the tuned frequency's own answer carries nothing that is shown
    }
  }

  // ---------------------------------------------------------------- settings

  /** The fixed band-pass filters that can be chosen: valid and visible ones, each once by its range. */
  #filterChoices() {
    const seen = new Set();
    return (this.filters ?? []).filter((f) => f && (f.flags & 3) === 3 && !(f.flags & FILTER.TUNABLE) && !seen.has(filterText(f)) && seen.add(filterText(f)));
  }

  /** The kinds of filter the unit has: the tunable one, the fixed band-pass ones. */
  #filterTypes() {
    return [...(this.#tunable() ? [FILTER_TYPE.TUNABLE] : []), ...(this.#filterChoices().length ? [FILTER_TYPE.BANDPASS] : [])];
  }

  /** The filter whose frequency can be tuned: the first valid, visible, tunable one. */
  #tunable() {
    return (this.filters ?? []).find((f) => f && (f.flags & 7) === 7) ?? null;
  }

  identity() {
    return { model: this.id?.name || this.model.name, firmware: this.versions.app ?? undefined, serial: this.serial ?? undefined };
  }

  properties() {
    const prop = (id, label, group, value, access = 'readWrite') =>
      ({ id, label, group, scope: 'device', access, stateBinding: { key: UNIT_KEY, path: [id] }, value });
    const out = [
      prop('name', 'Name', 'general', { type: 'string', maxLength: NAME_LENGTH }),
      prop('rfMode', 'RF mode', 'general', { type: 'enum', options: ['IFB', 'ANT'] }),
      prop('gain', 'Gain (dB)', 'general', { type: 'enum', options: GAIN_CHOICES.map(gainText) }),
      prop('boost', 'Boost', 'general', { type: 'boolean' }),
    ];
    if (this.transmitter) {
      out.push(prop('link', 'Link', 'general', { type: 'boolean' }));
      // the kind of filter first; then the band-pass filter to use, or where the tunable one is centred
      const filters = this.#filterChoices(), types = this.#filterTypes();
      const when = (type) => ({ visibleWhen: { property: 'filterType', in: [type] } });
      if (types.length) out.push(prop('filterType', 'Filter', 'filter', { type: 'enum', options: types }));
      if (filters.length) out.push({ ...prop('filter', 'Bandpass (MHz)', 'filter', { type: 'enum', options: filters.map(filterText) }), ...when(FILTER_TYPE.BANDPASS) });
      if (this.#tunable()) out.push({ ...prop('tunableFrequency', 'Tunable filter centre frequency', 'filter', { type: 'number', unit: 'MHz', min: TUNE_MIN, max: TUNE_MAX, step: 1 }), ...when(FILTER_TYPE.TUNABLE) });
      // what the unit passes now, as the card shows it
      if (types.length) out.push(prop('band', 'Pass band', 'filter', { type: 'string' }, 'readOnly'));
    }
    out.push(
      prop('opticalPower', 'Optical power', 'status', { type: 'number', unit: 'mW' }, 'readOnly'),
      prop('voltage', 'Voltage', 'status', { type: 'number', unit: 'V' }, 'readOnly'),
    );
    return out;
  }

  propertyGroups() {
    return [
      { id: 'general', label: 'General' },
      ...(this.transmitter ? [{ id: 'filter', label: 'Filter' }] : []),
      { id: 'status', label: 'Status', collapsed: true },
    ];
  }

  async refresh() {
    this.#publish(true);
  }

  /** Nothing is polled: the unit reports by itself. Reports that have stopped are switched on again. */
  async pollStatus() {
    const now = Date.now();
    if (this.statusOn && !this.waking && this.lastStatusAt !== null && now - this.lastQuietCheck >= this.statusQuietMs
      && now - this.lastStatusAt > this.statusQuietMs) {
      this.lastQuietCheck = now;
      this.waking = true;
      try { await this.#autostatus(true); } finally { this.waking = false; }
    }
    return true;
  }

  async set({ propertyId, value }) {
    const mode = this.mode ?? MODE.IFB;
    const ifb = mode === MODE.IFB;
    const only = (ok) => { if (!ok) throw bad(`${this.model.name} has no ${propertyId} setting`); };
    switch (propertyId) {
      case 'channelName':
      case 'name': {
        const name = typeof value === 'string' ? value : '';
        if (!name.trim()) throw bad('A name cannot be blank');
        if (name.length > NAME_LENGTH) throw bad(`A name has at most ${NAME_LENGTH} characters`);
        if (!NAME_CHARS.test(name)) throw bad('A name takes letters, digits, space, - and _ only');
        await this.#write(PARAM.NAME, Buffer.from(name, 'latin1'));
        break;
      }
      case 'rfMode': {
        const next = value === 'IFB' || value === MODE.IFB ? MODE.IFB : value === 'ANT' || value === MODE.ANT ? MODE.ANT : null;
        if (next === null) throw bad('The RF mode is IFB or ANT');
        if (next === mode) throw bad('The RF mode is unchanged');
        await this.#write(PARAM.RF_MODE, Buffer.from([next]));
        break;
      }
      case 'gain': {
        const next = GAIN_CHOICES.find((g) => gainText(g) === value || g === value);
        if (next === undefined) throw bad(`The gain is one of ${GAIN_CHOICES.map(gainText).join(', ')}`);
        if (!this.transmitter && !this.linkOn) throw bad('The gain cannot be changed while the link is off');
        if (ifb) throw bad('The gain cannot be changed in IFB mode');
        if (next === (this.gain ?? 0)) throw bad('The gain is unchanged');
        const b = Buffer.alloc(1);
        b.writeInt8(next);
        await this.#write(PARAM.GAIN, b);
        break;
      }
      case 'boost': {
        if (typeof value !== 'boolean') throw bad('Boost is on or off');
        if (this.transmitter && ifb) throw bad('Boost cannot be switched in IFB mode');
        if (!this.transmitter && mode === MODE.ANT) throw bad('Boost cannot be switched in ANT mode');
        // only ever switched to the other state
        if (value !== !!this.boostOn) await this.#write(PARAM.BOOST, Buffer.from([value ? 1 : 0]));
        break;
      }
      case 'link': {
        only(this.transmitter);
        if (typeof value !== 'boolean') throw bad('The link is on or off');
        if (value !== !!this.linkOn) await this.#write(PARAM.LINK, Buffer.from([value ? 1 : 0]));
        break;
      }
      case 'filterType': {
        only(this.transmitter);
        if (ifb) throw bad('The filter cannot be changed in IFB mode');
        if (!this.#filterTypes().includes(value)) throw bad(`${value} is not a kind of filter this unit has`);
        const now = this.filter && (this.filter.flags & FILTER.TUNABLE) ? FILTER_TYPE.TUNABLE : FILTER_TYPE.BANDPASS;
        if (value === now && this.filter) break;
        // the tunable filter, or the band-pass filter used last (the first the unit lists when none was)
        const f = value === FILTER_TYPE.TUNABLE ? this.#tunable()
          : this.#filterChoices().find((x) => x === this.lastFixed) ?? this.#filterChoices()[0];
        await this.#write(PARAM.FILTER_ID, Buffer.from([f.id]));
        break;
      }
      case 'filter': {
        only(this.transmitter);
        if (ifb) throw bad('The filter cannot be changed in IFB mode');
        const f = this.#filterChoices().find((x) => filterText(x) === value);
        if (!f) throw bad(`${value} is not a band-pass filter this unit offers`);
        await this.#write(PARAM.FILTER_ID, Buffer.from([f.id]));
        break;
      }
      case 'tunableFrequency': {
        only(this.transmitter);
        if (ifb) throw bad('The filter frequency cannot be changed in IFB mode');
        if (!this.#tunable()) throw bad('This unit has no tunable filter');
        const n = typeof value === 'boolean' || value === null || value === '' ? NaN : Number(value);
        if (!Number.isInteger(n) || n < TUNE_MIN || n > TUNE_MAX) throw bad(`The filter frequency is a whole number of MHz from ${TUNE_MIN} to ${TUNE_MAX}`);
        await this.#write(PARAM.TUNE_FREQ, u16(n));
        break;
      }
      case 'opticalPower':
      case 'voltage':
        throw bad(`${propertyId} is read-only`);
      default:
        throw bad(`${this.model.name} has no ${propertyId} setting`);
    }
    this.#publish();
  }

  // ---------------------------------------------------------------- what is shown

  /** A light: red when its colour is red, else green when its function is on, else unlit. */
  #light(colour, on) {
    return colour === LED_RED ? 'red' : on ? 'green' : 'off';
  }

  #views() {
    const ant = this.mode === MODE.ANT;
    const tunable = this.#tunable();
    const optical = this.transmitter ? this.laserPower : this.photodiode === null ? null : this.photodiode / 1000;
    const voltage = this.supplyVolts === null ? null : this.supplyVolts / 1000;
    const unit = {
      name: this.name ?? '',
      rfMode: this.mode === null ? null : modeText(this.mode),
      gain: this.gain === null ? null : gainText(this.gain),
      boost: this.boostOn,
      opticalPower: optical,
      voltage,
    };
    const card = {
      linkLed: this.#light(this.leftLed, this.linkOn),
      boostLed: this.#light(this.rightLed, this.boostOn),
      mode: unit.rfMode,
      // the gain is shown in ANT mode only
      gain: ant && this.gain !== null ? gainText(this.gain) : '--',
      opt: optical,
      volts: voltage,
    };
    if (this.transmitter) {
      Object.assign(unit, {
        link: this.linkOn,
        filterType: !this.filter ? null : this.filter.flags & FILTER.TUNABLE ? FILTER_TYPE.TUNABLE : FILTER_TYPE.BANDPASS,
        // the band-pass filter in use; none while the tunable filter is
        filter: this.filter && !(this.filter.flags & FILTER.TUNABLE) ? filterText(this.filter) : null,
        // the middle of the tunable filter's range
        tunableFrequency: tunable ? tunable.min + Math.trunc((tunable.max - tunable.min) / 2) : null,
      });
      const tuned = ant && !!this.filter && (this.filter.flags & FILTER.TUNABLE) !== 0;
      Object.assign(card, {
        // in IFB mode the unit passes its whole RF range instead of the selected filter
        filter: this.mode === MODE.IFB ? (this.ifbRange ? `${this.ifbRange.min}-${this.ifbRange.max}` : null)
          : this.filter ? filterText(this.filter) : null,
        tuned,
        filterFreq: tuned ? `${this.filter.min}-${this.filter.max}` : null,
      });
      // the band passed, for the strip under the card: the tuned filter's range as tuned, else the range in use
      const range = tuned ? card.filterFreq : card.filter;
      card.band = range && /^\d+-\d+$/.test(range) ? `${range} MHz` : range;
      unit.band = card.band;
    }
    return { unit, card };
  }

  /** Reports what is shown, when it has changed (or always, with `all`). */
  #publish(all = false) {
    const v = this.#views();
    const now = JSON.stringify(v);
    if (!all && now === this.shown) return;
    this.shown = now;
    this.report(UNIT_KEY, v.unit);
    this.report('channelName', { channels: { 1: v.unit.name } });
    this.report(SETTINGS_KEY, { channels: { 1: v.card } });
  }
}

export { UNIT_KEY, SETTINGS_KEY };
