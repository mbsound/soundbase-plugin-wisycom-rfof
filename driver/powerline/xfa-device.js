// A powered antenna (BFA, LFA, ADFA) as its own SoundBase device. It has no
// network port: it is reached through the unit whose input it is connected to,
// over that unit's connection, and found there by its bus id (and, when the
// device id carries one, its input). The antenna says itself which model it is:
// one that does not, or that names another model, is not opened.
//
// Settings come from the antenna's parameter table (domain 0):
//
//   id 15  filter info   44 bytes: tunable range, narrow-band range, nine wide-band
//                        ranges, each i16 min / max in MHz. The tunable range is
//                        what the tunable filter can be set to.
//   id 16  tunable info  i16 frequency, i16 min, i16 max: the band the tunable
//                        filter passes as it is tuned now. It moves with the
//                        frequency, so it is read again after each change.
//   id 17  gain info     i8 gain, i8 min, i8 max in dB. The range depends on the
//                        filter in use, so it is read again after the filter type
//                        changes.
//   id 19  filter names  the antenna's own names for the three filter types
//                        (firmware 1.4-rc1 on). Each name it gives is used; a name it leaves
//                        blank keeps its standard name.
//
// Gain applies only while Gain mode is Normal. Every change is saved on the
// antenna. The status (LED colour, DC alarms) is read every couple of seconds.
// While the host scans its inputs the antenna is not spoken to. The host's
// device list is read on open and again only when the antenna is not where it
// was; a one-entry check before a refresh or a change catches a renumbering.
// An antenna that its host no longer lists, or that gives no status, is reported
// as not connected until it answers again.

import { identify, decodeVersion, parseId } from '../identify.js';
import { loadTable, encodeValue, decodeValue, clampValue } from '../datalist/datalist.js';
import { UNIT_KEY, SETTINGS_KEY } from '../datalist/table-device.js';
import { PowerLineHost, PowerLineDataList, PL_CMD, busIdHex, hostProtocolFor, hostInputName } from './host.js';

const FILTER_TYPES = ['Tunable', 'NB', 'WB'];
const GAIN_MODES = ['OFF', 'Bypass', 'Normal'];
const ROTATIONS = ['0°', '180°'];
const DISPLAY_MODES = ['Black', 'White'];
const LED_COLORS = ['Off', 'Red', 'Orange', 'Blue', 'Green'];
const STATUS_EVERY_MS = 2000;
const DEVICE_NOT_PRESENT = 12;
const NAME_LENGTH = 8;
const FILTER_NAMES_SIZE = 30;
// first firmware with each feature: [major, minor, release candidate]
const ROTATION_FROM = [1, 3, 4];
const FILTER_NAMES_FROM = [1, 4, 1];

/** Filter ranges: tunable, SAW (narrow band) and nine fixed (wide band), each i16 min / max MHz. */
export function decodeFiltersInfo(b) {
  if (!b || b.length < 44) return null;
  const range = (at) => ({ min: b.readInt16LE(at), max: b.readInt16LE(at + 2) });
  return { tunable: range(0), saw: range(4), fixed: Array.from({ length: 9 }, (_, i) => range(8 + i * 4)) };
}

/** [current, min, max] dB, signed bytes. */
export function decodeGainInfo(b) {
  return b && b.length >= 3 ? { value: b.readInt8(0), min: b.readInt8(1), max: b.readInt8(2) } : null;
}

/** The tunable filter as tuned now: [frequency, band low, band high] MHz, i16 each. */
export function decodeTunableInfo(b) {
  return b && b.length >= 6 ? { value: b.readInt16LE(0), min: b.readInt16LE(2), max: b.readInt16LE(4) } : null;
}

/** Three zero-separated names in 30 bytes: tunable, narrow band, wide band. A blank name keeps its standard one. */
export function decodeFilterTypeNames(b) {
  if (!b || b.length < FILTER_NAMES_SIZE) return null;
  const end = Math.min(b.length, FILTER_NAMES_SIZE);
  const out = [];
  let at = 0;
  for (let n = 0; n < 3; n++) {
    while (at < end && b[at] === 0) at++;
    let stop = at;
    while (stop < end && b[stop] !== 0) stop++;
    out.push(b.subarray(at, stop).toString('latin1').trim());
    at = stop;
  }
  return out.map((s, i) => s || FILTER_TYPES[i]);
}

/** Status byte: event / error flags, DC alarms, blinking and the LED colour. */
export function decodeStatus(b) {
  if (!b || b.length < 1) return null;
  const s = b[0];
  return {
    alarmDcIn: (s & 0x04) !== 0,
    alarmDcOut: (s & 0x08) !== 0,
    blinking: (s & 0x10) !== 0,
    led: LED_COLORS[s >> 5] ?? String(s >> 5),
  };
}

/** A name as the antenna takes it: letters, digits, underscore, hyphen and blanks only, at most eight. */
export function cleanName(name) {
  return String(name ?? '').replace(/[^A-Za-z0-9_\- ]/g, '').slice(0, NAME_LENGTH);
}

const NAME_PATTERN = '^[A-Za-z0-9_ -]*$';

/** Why a name cannot be written as it stands, or null when it can. */
export function nameProblem(name) {
  const s = String(name ?? '');
  if (s.length > NAME_LENGTH) return `a name takes at most ${NAME_LENGTH} characters`;
  if (!new RegExp(NAME_PATTERN).test(s)) return 'a name takes letters, digits, blanks, - and _ only';
  return null;
}

/** The name as it is written: eight characters and a terminating zero, nine bytes. */
export function encodeName(name) {
  const b = Buffer.alloc(NAME_LENGTH + 1, 0);
  Buffer.from(cleanName(name), 'latin1').copy(b, 0, 0, NAME_LENGTH);
  return b;
}

/** The serial from power-line command 3: ten bytes, zero bytes skipped, the rest characters, trailing blanks cut; null when fewer than ten bytes. */
export function decodeSerial(b) {
  if (!b || b.length < 10) return null;
  let out = '';
  for (let i = 0; i < 10; i++) if (b[i] !== 0) out += String.fromCharCode(b[i]);
  return out.trimEnd();
}

/** Whole volts, halves to the even number. */
function wholeVolts(v) {
  if (v === null || v === undefined) return null;
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** Whether firmware fw ({ major, minor, rc }; rc 255 = release) is at least [major, minor, rc]. Version-specific settings require a known firmware. */
function atLeast(fw, [major, minor, rc]) {
  if (!fw) return false;
  if (fw.major !== major) return fw.major > major;
  if (fw.minor !== minor) return fw.minor > minor;
  return fw.rc >= rc;
}

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
/** A value given as a number or as numeric text; NaN for anything else. */
const numberOf = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN);
/** A switch read back as true / false or 1 / 0; null when unknown. */
const onOff = (v) => (v === null || v === undefined ? null : v === true || Number(v) === 1);
const rangeText = (r) => (r && r.min && r.max ? `${r.min}-${r.max} MHz` : null);

export class XfaDevice {
  /**
   * @param {object} o
   * @param {import('../link.js').Link} o.link  connection to the host unit
   * @param {object} o.model
   * @param {(key: string, value: any) => void} o.report
   * @param {number} o.busId
   * @param {number} [o.input]  the host input (1-based) the antenna was found on, when known
   * @param {string} [o.password]  the host unit's password, when it was changed
   */
  constructor({ link, model, report, busId, input = undefined, password = '', statusEveryMs = STATUS_EVERY_MS }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.password = password;
    this.busId = busId >>> 0;
    this.input = Number.isInteger(input) && input > 0 ? input : undefined;
    this.statusEveryMs = statusEveryMs;
    this.table = loadTable(model.table);
    this.byKey = new Map(this.table.params.map((p) => [p.k, p]));
    // only the BFA passes DC on to an output
    this.hasDcOut = model.id === 'bfa';
    // one channel, so the antenna gets a card; it carries no carrier, so no frequency is reported
    this.channelCount = 1;
    this.host = null;
    this.where = null; // { input, index, side }
    this.client = null;
    this.opened = false;
    this.reachable = null; // what was last reported as the antenna's connection state
    this.ranges = { gain: null, tunable: null, filters: null };
    this.filterNames = FILTER_TYPES;
    this.values = {};
    this.lastStatusAt = 0;
    this.version = null; // { major, minor, patch, rc, text }
    this.serial = null;
    this.firmware = null;
    this.wasScanning = false;
  }

  /** Finds the antenna on its host and reads what its settings depend on. */
  async open() {
    // the host unit's model decides how antenna messages are carried
    const id = await identify(this.link).catch(() => null);
    if (!id) throw new Error('the unit this antenna is connected to does not answer');
    const protocol = hostProtocolFor(id.name);
    if (!protocol) throw new Error(`${id.name} does not carry antenna messages`);
    this.host = new PowerLineHost(this.link, { protocol, name: id.name, password: this.password });
    this.hostName = id.name;
    if (!await this.host.prepare()) throw new Error(`${id.name} does not power antennas in its present configuration`);
    const scanning = await this.host.scanning({ fresh: true });
    if (scanning === null) throw new Error(`${id.name} did not report its scan state`);
    if (scanning) throw new Error(`${id.name} is scanning its inputs for antennas; try again when the scan has ended`);
    await this.#locate();
    await this.#openAntenna();
    // the antenna says which model it is, with its hardware option and board revision: the settings of one model
    // are not written to another
    let said = null;
    try { said = parseId(await this.host.send(this.where.input, this.where.index, PL_CMD.ID, null)); } catch {}
    if (!said) throw new Error(`antenna ${busIdHex(this.busId)} did not say what it is`);
    if (said.name !== this.model.name) throw new Error(`expected ${this.model.name}, the antenna identifies as ${said.name || 'nothing'}`);
    this.hardware = said;
    try {
      const v = await this.host.send(this.where.input, this.where.index, PL_CMD.APP_VERSION, null, { tries: 1 });
      this.version = decodeVersion(v);
      this.firmware = this.version?.text ?? null;
    } catch {}
    try { this.serial = decodeSerial(await this.host.send(this.where.input, this.where.index, PL_CMD.SERIAL, null, { tries: 1 })); } catch {}
    // its filter board's revision
    if (this.byKey.has('FilterId')) { try { this.filterBoard = parseId(await this.#raw('FilterId')); } catch {} }
    // a firmware version that was not read does not rule rotation out
    this.hasRotation = this.byKey.has('DisplayRotate') && (!this.version || atLeast(this.version, ROTATION_FROM));
    // a splitter's input names (1A, 1B, 2A, 2B) carry the side already
    this.hostIsSpl = /^spl/i.test(id.name);
    await this.#readRanges();
    if (this.byKey.has('FilterTypeName') && atLeast(this.version, FILTER_NAMES_FROM)) {
      this.filterNames = decodeFilterTypeNames(await this.#raw('FilterTypeName')) ?? FILTER_TYPES;
    }
  }

  async #openAntenna() {
    await this.host.begin(this.where.input, this.where.index);
    try { await this.host.send(this.where.input, this.where.index, PL_CMD.OPEN, null, { tries: 1 }); } catch {}
    this.opened = true;
  }

  /** Reads the host's device list and takes the antenna's place on it; reopens it when it moved. */
  async #locate() {
    const d = await this.host.find(this.busId, this.input);
    if (!d) throw new Error(`antenna ${busIdHex(this.busId)} is not listed by its host; run the host's antenna scan`);
    const moved = this.where && (this.where.input !== d.input || this.where.index !== d.index);
    if (moved && this.opened) await this.host.end(this.where.input, this.where.index);
    this.where = { input: d.input, index: d.index, side: d.side };
    this.client = new PowerLineDataList(this.host, d.input, d.index);
    if (moved && this.opened) await this.#openAntenna();
  }

  /** Checks that the host still lists this antenna where it was (one entry asked); finds it again when not. */
  async #confirm() {
    const d = await this.host.info(this.where.input, this.where.index);
    if (!d || d.busId !== this.busId || d.input !== this.where.input || d.index !== this.where.index) await this.#locate();
  }

  /** True while the host scans its inputs. The antenna's place is checked again after a scan. */
  async #hostBusy(fresh = false) {
    const scanning = await this.host.scanning({ fresh });
    if (scanning) this.wasScanning = true;
    return scanning !== false;
  }

  /** Runs fn; when the antenna moved on the host's list (rescan), finds it again and retries once. */
  async #withAntenna(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err.code !== DEVICE_NOT_PRESENT) throw err;
      await this.#locate();
      return fn();
    }
  }

  async #raw(key) {
    const p = this.byKey.get(key);
    if (!p) return null;
    try { return await this.#withAntenna(() => this.client.readRaw(p)); } catch { return null; }
  }

  async #read(key) {
    const p = this.byKey.get(key);
    if (!p) return null;
    try {
      let v = await this.#withAntenna(() => this.client.read(p, 0, (q, b) => decodeValue(q, b, true)));
      if (key === 'Name' && typeof v === 'string') v = v.trim();
      this.values[key] = v;
      return v;
    } catch {
      this.values[key] = null;
      return null;
    }
  }

  async #readGainInfo() {
    this.ranges.gain = decodeGainInfo(await this.#raw('GainInfo'));
  }

  async #readTunableInfo() {
    this.ranges.tunable = decodeTunableInfo(await this.#raw('TunableInfo')) ?? this.ranges.tunable;
  }

  async #readRanges() {
    await this.#readGainInfo();
    await this.#readTunableInfo();
    this.ranges.filters = decodeFiltersInfo(await this.#raw('FiltersInfo')) ?? this.ranges.filters;
  }

  #fixedFilters() {
    const f = this.ranges.filters;
    if (!f) return [];
    return f.fixed.map((r, i) => ({ i, label: `${r.min}-${r.max} MHz`, r })).filter((x) => x.r.min !== 0 && x.r.max !== 0);
  }

  identity() {
    return { model: this.model.name, firmware: this.firmware ?? undefined, serial: this.serial ?? undefined };
  }

  properties() {
    const prop = (id, label, group, value, access = 'readWrite') =>
      ({ id, label, group, scope: 'device', access, stateBinding: { key: UNIT_KEY, path: [id] }, value });
    const g = this.ranges.gain, t = this.ranges.filters?.tunable;
    const out = [
      prop('Name', 'Name', 'general', { type: 'string', maxLength: NAME_LENGTH, pattern: NAME_PATTERN }),
      prop('GainMode', 'Gain mode', 'gain', { type: 'enum', options: GAIN_MODES }),
      prop('Gain', 'Gain', 'gain', { type: 'number', unit: 'dB', step: 1, ...(g ? { min: g.min, max: g.max } : {}) }),
      prop('FilterType', 'Filter type', 'filter', { type: 'enum', options: this.filterNames }),
      prop('TunableFilterFreq', 'Tunable filter frequency', 'filter', { type: 'number', unit: 'MHz', step: 1, ...(t && t.max > t.min ? { min: t.min, max: t.max } : {}) }),
      prop('TunableBand', 'Tunable filter band', 'filter', { type: 'string' }, 'readOnly'),
    ];
    const fixed = this.#fixedFilters();
    // the fixed filters are named as the antenna names its filter types; the standard names are spelled out
    const named = (i, plain) => (this.filterNames[i] === FILTER_TYPES[i] ? plain : `${this.filterNames[i]} filter`);
    if (fixed.length) out.push(prop('FixedFilter', named(2, 'Wide-band filter (WB)'), 'filter', { type: 'enum', options: fixed.map((x) => x.label) }));
    if (this.ranges.filters) out.push(prop('NarrowBandFilter', named(1, 'Narrow-band filter (NB)'), 'filter', { type: 'string' }, 'readOnly'));
    // what the antenna passes on to the antennas chained after it: DC power, and control data
    if (this.byKey.has('Boost')) out.push(prop('Boost', 'DC pass-through (Boost)', 'pass', { type: 'boolean' }));
    if (this.byKey.has('Remote')) out.push(prop('Remote', 'Data pass-through', 'pass', { type: 'boolean' }));
    out.push(
      prop('Led', 'LED', 'display', { type: 'boolean' }),
      prop('DisplayBrightness', 'Display brightness', 'display', { type: 'number', min: 1, max: 10, step: 1 }),
      prop('DisplayTimeout', 'Display timeout', 'display', { type: 'number', min: 5, max: 240, step: 1, unit: 's' }),
      prop('DisplayColorMode', 'Display colour', 'display', { type: 'enum', options: DISPLAY_MODES }),
    );
    if (this.hasRotation) out.push(prop('DisplayRotate', 'Display rotation', 'display', { type: 'enum', options: ROTATIONS }));
    out.push(prop('DcIn', 'Supply', 'status', { type: 'number', unit: 'V' }, 'readOnly'));
    if (this.byKey.has('DcOut')) out.push(prop('DcOut', 'DC out', 'status', { type: 'number', unit: 'V' }, 'readOnly'));
    out.push(
      prop('StatusLed', 'Status LED', 'status', { type: 'enum', options: LED_COLORS }, 'readOnly'),
      prop('AlarmDcIn', 'DC in alarm', 'status', { type: 'boolean' }, 'readOnly'),
    );
    if (this.hasDcOut) out.push(prop('AlarmDcOut', 'DC out alarm', 'status', { type: 'boolean' }, 'readOnly'));
    out.push(
      prop('HostInput', 'Host input', 'status', typeof hostInputName(this.hostName, 1) === 'string' ? { type: 'string' } : { type: 'number' }, 'readOnly'),
    );
    if (!this.hostIsSpl) out.push(prop('HostSide', 'Host side', 'status', { type: 'enum', options: ['A', 'B'] }, 'readOnly'));
    out.push(
      prop('Identify', 'Identify (blink)', 'general', { type: 'boolean' }),
    );
    if (this.hardware) {
      out.push(
        prop('HwOption', 'Hardware option', 'info', { type: 'string' }, 'readOnly'),
        prop('MainRev', 'Main board revision', 'info', { type: 'string' }, 'readOnly'),
      );
    }
    if (this.filterBoard) out.push(prop('FilterRev', 'Filter board revision', 'info', { type: 'number' }, 'readOnly'));
    return out;
  }

  propertyGroups() {
    return [
      { id: 'general', label: 'General' },
      ...(this.byKey.has('Boost') || this.byKey.has('Remote') ? [{ id: 'pass', label: 'Pass-through to chained antennas' }] : []),
      { id: 'gain', label: 'Gain' },
      { id: 'filter', label: 'Filter' },
      { id: 'display', label: 'Display', collapsed: true },
      { id: 'status', label: 'Status', collapsed: true },
      ...(this.hardware || this.filterBoard ? [{ id: 'info', label: 'Hardware', collapsed: true }] : []),
    ];
  }

  /** Reports the settings, plus the card's view of them on channel 1. */
  #publish() {
    const d = this.#display();
    this.report(UNIT_KEY, d);
    this.card = { ...(this.card ?? {}), ...this.#cardView(d) };
    this.report('channelName', { channels: { 1: d.Name ?? this.model.name } });
    this.report(SETTINGS_KEY, { channels: { 1: this.card } });
  }

  #cardView(d) {
    const v = {};
    // the gain with its sign (it amplifies or attenuates), or the gain mode when the gain does not apply
    if ('Gain' in d) v.gain = d.GainMode !== 'Normal' ? d.GainMode : typeof d.Gain === 'number' ? `${d.Gain > 0 ? '+' : ''}${d.Gain} dB` : null;
    if ('FilterType' in d) {
      const type = this.values.FilterType;
      // the tunable filter shows the band the antenna reports for it
      v.filter = type === 0 ? d.TunableBand ?? d.FilterType
        : type === 2 ? `${d.FilterType} ${d.FixedFilter ?? ''}`.trim()
        : type === 1 ? `${d.FilterType} ${d.NarrowBandFilter ?? ''}`.trim() : d.FilterType;
    }
    if ('DcIn' in d) v.supply = d.DcIn;
    if ('StatusLed' in d) v.statusLed = d.StatusLed;
    if ('AlarmDcIn' in d) v.alarmDcIn = d.AlarmDcIn;
    // an antenna with no DC output has no such alarm: its card shows it as off
    if ('AlarmDcOut' in d) v.alarmDcOut = d.AlarmDcOut;
    if ('Boost' in d) v.boost = d.Boost;
    return v;
  }

  #display() {
    const v = this.values;
    const enumOf = (list, n) => (n === null || n === undefined ? null : list[n] ?? String(n));
    const fixed = this.#fixedFilters().find((x) => x.i === v.FixedFilterFreq);
    const out = {
      Name: v.Name ?? null,
      GainMode: enumOf(GAIN_MODES, v.GainMode),
      Gain: v.Gain ?? null,
      FilterType: enumOf(this.filterNames, v.FilterType),
      TunableFilterFreq: v.TunableFilterFreq ?? null,
      TunableBand: rangeText(this.ranges.tunable),
      FixedFilter: fixed?.label ?? null,
      NarrowBandFilter: rangeText(this.ranges.filters?.saw),
      Led: onOff(v.Led),
      DisplayBrightness: v.DisplayBrightness ?? null,
      DisplayTimeout: v.DisplayTimeout ?? null,
      DisplayColorMode: enumOf(DISPLAY_MODES, v.DisplayColorMode),
      DcIn: wholeVolts(v.DcIn),
      // a splitter names its inputs 1A, 1B, 2A, 2B (wire inputs 0..3) and a fiber link A, B (0, 1); elsewhere the input is its number
      HostInput: this.where ? hostInputName(this.hostName, this.where.input) : null,
    };
    if (!this.hostIsSpl) out.HostSide = this.where?.side ?? null;
    if (this.hardware) { out.HwOption = String.fromCharCode(this.hardware.option); 
      // hardware class and revision, two digits each
      out.MainRev = `${String(this.hardware.hwClass).padStart(2, '0')}.${String(this.hardware.hwRev).padStart(2, '0')}`;
    }
    if (this.filterBoard) out.FilterRev = this.filterBoard.hwRev;
    if (this.hasRotation) out.DisplayRotate = enumOf(ROTATIONS, v.DisplayRotate);
    if (this.byKey.has('Boost')) out.Boost = onOff(v.Boost);
    if (this.byKey.has('Remote')) out.Remote = onOff(v.Remote);
    if (this.byKey.has('DcOut')) out.DcOut = wholeVolts(v.DcOut);
    return out;
  }

  async refresh() {
    if (await this.#hostBusy()) return;
    // a rescan on the host can renumber its antennas: confirm the position by bus id
    try {
      if (this.wasScanning) {
        await this.#locate();
        this.wasScanning = false;
      } else {
        await this.#confirm();
      }
    } catch (err) {
      // the host no longer lists the antenna: it is not shown as connected with its last values
      this.#setReachable(false);
      throw err;
    }
    for (const key of ['Name', 'GainMode', 'Gain', 'FilterType', 'TunableFilterFreq', 'FixedFilterFreq', 'Boost', 'Remote',
      'Led', 'DisplayBrightness', 'DisplayTimeout', 'DisplayColorMode', 'DcIn', 'DcOut']) {
      if (this.byKey.has(key)) await this.#read(key);
    }
    if (this.hasRotation) await this.#read('DisplayRotate');
    await this.#readGainInfo();
    await this.#readTunableInfo();
    this.#publish();
    await this.#readStatus();
  }

  async pollStatus() {
    if (Date.now() - this.lastStatusAt < this.statusEveryMs) return true;
    this.lastStatusAt = Date.now();
    if (await this.#hostBusy()) return true;
    await this.#readStatus();
    return true;
  }

  /** Reports whether the antenna answers: when that changed, and each time it does not. */
  #setReachable(yes) {
    if (yes && this.reachable === yes) return;
    this.reachable = yes;
    this.report('connection', { connected: yes });
  }

  async #readStatus() {
    this.lastStatusAt = Date.now();
    let s = null;
    try {
      s = decodeStatus(await this.#withAntenna(() => this.host.send(this.where.input, this.where.index, PL_CMD.STATUS, null, { tries: 1 })));
    } catch {}
    // an antenna that gives no status is not answering
    this.#setReachable(!!s);
    if (!s) return;
    const st = { AlarmDcIn: s.alarmDcIn, Identify: s.blinking };
    // the LED colour is left as it was while the antenna's display blinks
    if (!s.blinking) st.StatusLed = s.led;
    if (this.hasDcOut) st.AlarmDcOut = s.alarmDcOut;
    this.report(UNIT_KEY, st);
    this.card = { ...(this.card ?? {}), ...this.#cardView(st) };
    this.report(SETTINGS_KEY, { channels: { 1: this.card } });
  }

  async set({ propertyId, value }) {
    const scanning = await this.host.scanning({ fresh: true });
    if (scanning === null) throw bad(`${this.host.name} did not report its scan state`);
    if (scanning) { this.wasScanning = true; throw bad('the host is scanning its inputs for antennas; try again when the scan has ended'); }
    await this.#confirm();
    if (propertyId === 'Identify') {
      await this.#withAntenna(() => this.host.send(this.where.input, this.where.index, PL_CMD.BLINK, Buffer.from([value ? 30 : 0])));
      await this.#readStatus();
      return;
    }
    if (propertyId === 'channelName') propertyId = 'Name'; // the card's name is the antenna's name
    const pick = (list, v) => {
      const at = list.indexOf(v);
      if (at >= 0) return at;
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < list.length) return v;
      throw bad(`unknown option ${v}`);
    };
    let key = propertyId, raw, encoded = null;
    switch (propertyId) {
      case 'Name': {
        // a name the antenna would not take as it stands is refused, not cut or stripped
        const problem = nameProblem(value);
        if (problem) throw bad(problem);
        encoded = encodeName(value);
        break;
      }
      case 'GainMode':
        raw = pick(GAIN_MODES, value);
        break;
      case 'FilterType':
        raw = pick(this.filterNames, value);
        break;
      case 'DisplayRotate':
        if (!this.hasRotation) throw bad(`this ${this.model.name}'s firmware has no display rotation`);
        raw = pick(ROTATIONS, value);
        break;
      case 'DisplayColorMode':
        raw = pick(DISPLAY_MODES, value);
        break;
      case 'Gain': {
        const mode = await this.#read('GainMode');
        await this.#readGainInfo();
        if (mode !== 2) throw bad('Gain applies only when Gain mode is Normal');
        const g = this.ranges.gain;
        raw = Math.round(numberOf(value));
        if (!Number.isFinite(raw) || !g || g.max < g.min) throw bad('gain or device range unavailable');
        raw = Math.max(g.min, Math.min(g.max, raw));
        break;
      }
      case 'TunableFilterFreq': {
        if (await this.#read('FilterType') !== 0) throw bad('the tunable filter frequency can be set only while the filter type is Tunable');
        // the limits are the tunable filter's range, not the band it passes now
        const t = this.ranges.filters?.tunable;
        raw = Math.round(numberOf(value));
        if (!Number.isFinite(raw) || !t || t.max <= t.min) throw bad('frequency or device range unavailable');
        raw = Math.max(t.min, Math.min(t.max, raw));
        break;
      }
      case 'FixedFilter': {
        if (await this.#read('FilterType') !== 2) throw bad('the wide-band filter can be chosen only while the filter type is WB');
        const list = this.#fixedFilters();
        const hit = list.find((x) => x.label === value) ?? list.find((x) => x.i === Number(value));
        if (!hit) throw bad(`no wide-band filter ${value}`);
        key = 'FixedFilterFreq';
        raw = hit.i;
        break;
      }
      case 'Boost':
      case 'Remote':
      case 'Led':
        if (!this.byKey.has(propertyId)) throw bad(`${this.model.name} has no ${propertyId}`);
        raw = value ? 1 : 0;
        break;
      case 'DisplayBrightness':
      case 'DisplayTimeout': {
        const n = numberOf(value);
        if (!Number.isFinite(n)) throw bad(`${propertyId} takes a number`);
        raw = clampValue(propertyId === 'DisplayBrightness' ? { min: 1, max: 10 } : { min: 5, max: 240 }, Math.round(n));
        break;
      }
      default:
        if (this.properties().some((p) => p.id === propertyId)) throw bad(`${propertyId} is read-only`);
        throw bad(`unknown property ${propertyId}`);
    }
    const p = this.byKey.get(key);
    if (!p) throw bad(`${this.model.name} has no ${propertyId}`);
    encoded ??= encodeValue(p, raw, true);
    await this.#withAntenna(() => this.client.write(p, encoded));
    const confirmed = await this.#read(key);
    this.#publish();
    if (confirmed == null) throw new Error(`no read-back for ${key}`);
    // a name is compared without its leading and trailing blanks
    const same = key === 'Name' ? String(confirmed).trim() === cleanName(value).trim() : encodeValue(p, confirmed, true).equals(encoded);
    if (!same) throw new Error(`antenna did not retain ${key}`);
    await this.#withAntenna(() => this.host.send(this.where.input, this.where.index, PL_CMD.SAVE, null, { tries: 1 }));
    if (key === 'FilterType') {
      await this.#read('FixedFilterFreq');
      await this.#readGainInfo();
    }
    if (key === 'TunableFilterFreq') await this.#readTunableInfo();
    this.#publish();
  }

  async close() {
    if (!this.where || !this.opened) return;
    this.opened = false;
    try { await this.host.send(this.where.input, this.where.index, PL_CMD.CLOSE, null, { tries: 1, timeoutMs: 300 }); } catch {}
    await this.host.end(this.where.input, this.where.index);
  }
}
