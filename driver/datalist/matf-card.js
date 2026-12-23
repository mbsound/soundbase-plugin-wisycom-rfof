// The MATF as ten cards, a fixed set since SoundBase fixes a device's channels when it is added:
//
//   channel 1      the outputs: the A and B output level bars (one pair in 8 -> 4; two pairs, inputs 1-4 and 5-8,
//                  in 2 x 4 -> 2), with the matrix setting, the AC and DC supplies and the hottest board beside them
//   channel 2      the inputs: a line for each of the eight input slots, lit while the input is on
//   channels 3-10  the optical input boards, one card per input slot: optical receive power of side A and B with
//                  its state, and the wavelengths; a slot with no optical board says what it holds instead
//
// Every setting stays the unit's own, from its table, in the settings dialog. This wraps the table driver for
// the settings and reads the unit's configuration (which boards are fitted) and extended status for the rest.

import { sameWidth } from '../textwidth.js';
import { TableDevice } from './table-device.js';
import { GROUP, SYSTEM } from '../wire/netv21.js';
import { ResponseError } from '../link.js';
import { ScanControl, SCAN_GROUP } from '../powerline/scan-control.js';
import { MatfAlarms, ALARM_GROUP, ALARM_ADDRESS } from './matf-alarms.js';

const SLOTS = 8;
const UNIT_KEY = 'x.wisycom-rfof.unit';
const SETTINGS_KEY = 'x.wisycom-rfof.settings';
export const MATF_CHANNELS = 2 + SLOTS;

const SIDES = { AB: 'A+B', A: 'A', B: 'B' };
const MODES = { '8:4': '8:4', '2x4:2': '2x4:2' };
// input board types in the configuration
export const BOARD = Object.freeze({ RF: 0, OPTICAL: 1, OPTICAL_M: 3, NOT_PRESENT: -2, ERROR: -3 });
const isOptical = (t) => t === BOARD.OPTICAL || t === BOARD.OPTICAL_M;
// the names of the input board types
// the colours of a supply light and of an input light, by the byte the unit sends
const SUPPLY_COLOUR = { 1: 'red', 2: 'green', 3: 'blue', 4: 'orange', 5: 'white' };
const INPUT_COLOUR = { 1: 'red', 2: 'green', 3: 'blue', 4: 'off green', 5: 'off blue' };
const colourOf = (table, byte) => (typeof byte === 'number' ? table[byte] ?? 'off' : 'unknown');
// optical power is shown in mW, clamped to the range the unit's readings are kept in; the bar is 10 x log10(mW)
export const OPTICAL_MW_MIN = 0.03;
export const OPTICAL_MW_MAX = 10;
export const OPTICAL_BAR_MIN = Math.round(10 * Math.log10(OPTICAL_MW_MIN) * 1e4) / 1e4; // -15.2288
export const OPTICAL_BAR_MAX = 10;
// at most this many input slots may carry a high-current DC setting (DC values from 4 up)
const HIGH_DC = 4;
const HIGH_DC_SLOTS = 2;
const bad = (message) => Object.assign(new Error(message), { status: 400 });
export const OPTICAL_STATE = ['Not ready', 'Lost', 'Low', 'OK', 'High', 'Overload'];

/** A stream of [id u8][size u8][size bytes] chunks. */
function* chunks(p) {
  let o = 0;
  while (p && o + 2 <= p.length) {
    const id = p[o], size = p[o + 1];
    if (o + 2 + size > p.length) return;
    yield [id, p.subarray(o + 2, o + 2 + size)];
    o += 2 + size;
  }
}

/** A configuration of which nothing is known. */
const noConfig = () => ({ configured: null, detected: null, configuredOutput: null, detectedOutput: null, configuredConnection: null, detectedConnection: null, limits: {}, wavelengths: {} });

/** The configuration reply: which board each slot was set up for and which is detected, and each optical board's wavelengths. */
export function decodeMatfConfig(p) {
  const out = noConfig();
  for (const [id, c] of chunks(p)) {
    if (id === 1 && c.length >= 22) {
      // eight input slots, two outputs and the connection board, as configured; then the same as detected
      out.configured = Array.from({ length: SLOTS }, (_, i) => c.readInt8(i));
      out.configuredOutput = [c.readInt8(8), c.readInt8(9)];
      out.configuredConnection = c.readInt8(10);
      out.detected = Array.from({ length: SLOTS }, (_, i) => c.readInt8(11 + i));
      out.detectedOutput = [c.readInt8(19), c.readInt8(20)];
      out.detectedConnection = c.readInt8(21);
    } else if (id === 3 && out.detected) {
      // two power limits for the unit, then four for each detected optical slot, in slot order
      let o = 4;
      for (let i = 0; i < SLOTS; i++) {
        if (!isOptical(out.detected[i]) || o + 8 > c.length) continue;
        out.limits[i + 1] = true;
        o += 8;
      }
    } else if (id === 4 && out.detected) {
      // two wavelengths per side, for each optical slot that has power limits
      let o = 0;
      for (let i = 0; i < SLOTS; i++) {
        if (!isOptical(out.detected[i]) || !out.limits[i + 1] || o + 8 > c.length) continue;
        const w = [c.readInt16LE(o), c.readInt16LE(o + 2), c.readInt16LE(o + 4), c.readInt16LE(o + 6)];
        out.wavelengths[i + 1] = { A: w.slice(0, 2), B: w.slice(2, 4) };
        o += 8;
      }
    }
  }
  return out;
}

/**
 * The extended status: supplies and input LEDs, the output level bars (0-3), each input's optical power per side,
 * and the addresses whose errors are pending.
 */
export function decodeMatfStatus(p) {
  const out = { acLed: null, dcLed: null, inputLed: [], outputs: null, inputs: {}, errorsPending: [] };
  for (const [id, c] of chunks(p)) {
    // each part starts with its flags: errors pending is bit 2 of the unit's, bit 1 of a board's (the part's
    // number is the board's address)
    if (id <= 9 && c.length >= 2 && (c.readUInt16LE(0) & (id === 0 ? 4 : 2))) out.errorsPending.push(id);
    if (id === 0 && c.length >= 12) {
      out.acLed = c[2]; out.dcLed = c[3];
      out.inputLed = Array.from(c.subarray(4, 12));
    } else if (id === 1 && c.length >= 14) {
      out.outputs = { A14: c[10], A58: c[11], B14: c[12], B58: c[13] };
    } else if (id >= 2 && id <= 9 && c.length >= 12) {
      out.inputs[id - 1] = {
        A: { mW: c.readFloatLE(2), state: c[6] },
        B: { mW: c.readFloatLE(7), state: c[11] },
      };
    }
  }
  return out;
}

/**
 * The addresses whose alarms are read, from the configuration: the unit itself always; the connection board when it
 * is detected (0); an input slot when it is configured for a board type (coaxial or optical), whatever is detected
 * there; an output when one of the two output board types (0, 1) is detected there. With no configuration, the unit only.
 */
export function matfAlarmAddresses(config) {
  const out = [ALARM_ADDRESS.MAIN];
  if (config?.detectedConnection === 0) out.push(ALARM_ADDRESS.CONNECTION);
  (config?.configured ?? []).forEach((t, i) => { if (t === BOARD.RF || isOptical(t)) out.push(ALARM_ADDRESS.INPUT_1 + i); });
  (config?.detectedOutput ?? []).forEach((t, i) => { if (t === 0 || t === 1) out.push(ALARM_ADDRESS.OUTPUT_A + i); });
  return out;
}

const clampMw = (mw) => Math.min(OPTICAL_MW_MAX, Math.max(OPTICAL_MW_MIN, mw));

/** The state of an optical board's two links in a few words: one word when both agree, else the side that is not OK. */
export function linkText(s) {
  const a = OPTICAL_STATE[s?.A.state], b = OPTICAL_STATE[s?.B.state];
  if (!a || !b) return a || b || '-';
  if (a === b) return a;
  if (b === 'OK') return `A ${a}`;
  if (a === 'OK') return `B ${b}`;
  return `${a}/${b}`;
}

const mwText = (mw) => (typeof mw === 'number' && Number.isFinite(mw) ? `${clampMw(mw).toFixed(1)} mW` : '-');
// the bar position of a reading: 0 mW draws at the minimum
const barOf = (mw) => (typeof mw === 'number' && Number.isFinite(mw) ? Math.round(10 * Math.log10(clampMw(mw)) * 1e4) / 1e4 : null);
// a wavelength pair as text: equal -> the number when it is not 0, else nothing; different -> both
const wavelengthText = (w) => (!w ? '' : w[0] === w[1] ? (w[0] ? String(w[0]) : '') : `${w[0]}-${w[1]}`);
// a gain, signed, in 0.5 dB steps: +3, -6.5, 0
const att = (g) => {
  if (typeof g !== 'number' || !Number.isFinite(g)) return '?';
  const v = Math.round(g * 2) / 2;
  const t = Number.isInteger(v) ? String(Math.abs(v)) : Math.abs(v).toFixed(1);
  return v > 0 ? `+${t}` : v < 0 ? `-${t}` : '0';
};

export class MatfCard {
  constructor(opts) {
    this.model = opts.model;
    this.link = opts.link;
    this.out = opts.report;
    this.channelCount = MATF_CHANNELS;
    this.values = {};
    this.config = null;
    this.status = null;
    // the table driver sees a unit with no channels of its own: all of its settings are the unit's
    const inner = { ...opts.model, channels: [], traits: { ...(opts.model.traits ?? {}), channelCount: 0 } };
    this.dev = new TableDevice({ ...opts, model: inner, report: (key, value) => this.#take(key, value) });
    this.allEntries = [...this.dev.deviceEntries];
    // one input at a time: the input slots configured for a coaxial board that is also the board detected there,
    // sent as slot number - 1
    this.scan = new ScanControl({
      link: opts.link, report: opts.report, unitKey: UNIT_KEY, name: opts.model.id,
      inputs: () => (this.config?.configured ?? []).map((t, i) => ({ t, i }))
        .filter(({ t, i }) => t === BOARD.RF && this.config.detected?.[i] === t).map(({ i }) => ({ label: String(i + 1), index: i })),
    });
    // alarms are kept by the unit and by the boards its configuration names
    this.alarms = new MatfAlarms({
      link: opts.link, report: opts.report, unitKey: UNIT_KEY, queueEveryMs: opts.alarmQueueEveryMs,
      addresses: () => matfAlarmAddresses(this.config),
    });
  }

  /**
   * The settings a unit has are fixed from its configuration when it is opened, so a unit that does not answer
   * the configuration request is not opened: it would be shown without its board settings until opened again.
   */
  async open() {
    await this.dev.open?.();
    const answered = await this.#readConfig({ tries: 3 });
    if (!answered) throw new Error(`${this.model.name} did not answer with its configuration`);
  }

  close() { return this.dev.close(); }
  async refresh() {
    this.#syncEntries();
    const r = await this.dev.refresh();
    if (!this.config?.detected) await this.#readConfig();
    await this.scan.refresh().catch(() => {});
    await this.alarms.refresh().catch(() => {});
    this.#publish();
    return r;
  }
  identity() { return this.dev.identity?.(); }
  get versions() { return this.dev.versions; }
  get id() { return this.dev.id; }
  properties() { this.#syncEntries(); return [...this.dev.properties(), ...this.scan.properties(), ...this.alarms.properties()]; }
  propertyGroups() { this.#syncEntries(); return [...this.dev.propertyGroups(), SCAN_GROUP, ALARM_GROUP]; }
  async set(command) {
    if (this.scan.handles(command.propertyId)) return this.scan.set(command);
    if (this.alarms.handles(command.propertyId)) return this.alarms.set(command);
    await this.#guard(command);
    return this.dev.set(command);
  }
  takeScanFinished() { return this.scan.takeFinished(); }

  /** Reads the configuration; false when the unit did not answer the request (a refusal is an answer). */
  async #readConfig({ tries = 1 } = {}) {
    let answered = true;
    try {
      this.config = decodeMatfConfig(await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.CONFIG, null, { tries, timeoutMs: 800 }));
    } catch (err) {
      this.config = this.config ?? noConfig();
      answered = err instanceof ResponseError;
    }
    this.#syncEntries();
    return answered;
  }

  /**
   * Which board group a board setting belongs to, from its property id: { kind: 'in' | 'out', slot, group }.
   * An input slot's settings are those of the board type it is configured for (IB1XX for a coaxial board, IB2XX for
   * the optical types); an output's those of the type detected there (OB4XX, OB7XX). Settings of a board are only
   * read, offered or written when the configured and the detected board are the same.
   */
  #boardSetting(id) {
    let m = /^IB([12])XX_(\d+)_/.exec(id);
    if (m) return { kind: 'in', slot: +m[2], group: +m[1] };
    m = /^OB([47])XX_(\d+)_/.exec(id);
    return m ? { kind: 'out', slot: +m[2], group: +m[1] } : null;
  }

  /** Why a board setting may not be used now, or null when it may (or is not a board setting). */
  #boardRefusal(id) {
    const b = this.#boardSetting(id);
    if (!b) return null;
    const c = this.config;
    const configured = (b.kind === 'in' ? c?.configured : c?.configuredOutput)?.[b.slot];
    const detected = (b.kind === 'in' ? c?.detected : c?.detectedOutput)?.[b.slot];
    const what = b.kind === 'in' ? `input ${b.slot + 1}` : `output ${b.slot + 1}`;
    if (configured === undefined || detected === undefined) return `The board configuration of ${what} is not known`;
    if (configured !== detected) return `The board detected in ${what} is not the one it is configured for: its settings cannot be used`;
    const group = b.kind === 'in' ? (configured === BOARD.RF ? 1 : isOptical(configured) ? 2 : 0) : (configured === 0 ? 4 : configured === 1 ? 7 : 0);
    if (!group) return `${what[0].toUpperCase()}${what.slice(1)} has no board configured`;
    if (group !== b.group) return `This setting is not one of the board configured for ${what}`;
    return null;
  }

  /** The table driver lists, reads and reports only the settings of the boards that may be used. */
  #syncEntries() {
    this.dev.deviceEntries = this.allEntries.filter((e) => !this.#boardRefusal(e.id));
  }

  /** Refuses a write that the unit's configuration does not allow. */
  async #guard(command) {
    const id = command.propertyId;
    const why = this.#boardRefusal(id);
    if (why) throw bad(why);
    const m = /^IB1XX_(\d+)_DC$/.exec(id);
    if (!m) return;
    const p = this.dev.propsById.get(id)?.p;
    const hit = p?.enum?.find((e) => e[1] === command.value || e[0] === command.value || String(e[0]) === String(command.value));
    const code = hit ? hit[0] : Number(command.value);
    if (!(code >= HIGH_DC)) return;
    // the other slots that already carry a high-current setting, read now
    let high = 0;
    for (let k = 0; k < SLOTS; k++) {
      if (k === +m[1] || this.#boardRefusal(`IB1XX_${k}_DC`) || this.config?.configured?.[k] !== BOARD.RF) continue;
      const q = this.dev.byKey.get(`IB1XX_${k}.DC`);
      if (!q) continue;
      let v = this.dev.values.get(`${q.d}:${q.id}#0`);
      try { v = await this.dev.client.read(q, 0, { dst: this.dev.client.dst }); } catch { /* the last value read stands */ }
      if (typeof v === 'number' && v >= HIGH_DC) high++;
    }
    if (high >= HIGH_DC_SLOTS) throw bad(`At most ${HIGH_DC_SLOTS} inputs can have a high-current DC setting: ${high} already do`);
  }

  /** The extended status, polled with the meters. */
  async pollStatus() {
    let p;
    try {
      p = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.STATUS_EXT, null, { priority: true, tries: 1, timeoutMs: 700 });
    } catch (err) {
      // a unit that does not answer shows no readings, not the last ones it gave
      this.status = null;
      this.#publish();
      throw err;
    }
    this.status = decodeMatfStatus(p);
    this.#publish();
    // a part of the status that says errors are pending has its alarm queue read, where that address keeps alarms
    const kept = matfAlarmAddresses(this.config);
    const pending = (this.status?.errorsPending ?? []).filter((addr) => kept.includes(addr));
    if (pending.length) await this.alarms.readPending(pending);
    return true;
  }

  #take(key, value) {
    if (key === UNIT_KEY) {
      this.values = { ...this.values, ...value };
      this.out(key, value);
      this.#publish();
      return;
    }
    this.out(key, value);
  }

  /**
   * The state of slot n (1-8): the board type when the slot is configured for a type and that board is the one
   * detected; NOT_PRESENT when the slot is not configured for a board, or none is detected; ERROR when the unit
   * reports a board error; otherwise null (not known).
   */
  #slotType(n) {
    const configured = this.config?.configured?.[n - 1];
    const detected = this.config?.detected?.[n - 1];
    if (configured === undefined || detected === undefined) return null;
    if (configured !== BOARD.RF && !isOptical(configured)) return BOARD.NOT_PRESENT;
    if (detected === configured) return configured;
    if (detected === BOARD.NOT_PRESENT) return BOARD.NOT_PRESENT;
    if (detected === BOARD.ERROR) return BOARD.ERROR;
    return null;
  }

  /** The settings of the board in slot n, from whichever board type it holds. */
  #board(n) {
    const slot = this.#slotType(n);
    if (slot !== BOARD.RF && !isOptical(slot)) return {};
    const type = isOptical(slot) ? 'IB2XX' : 'IB1XX';
    const get = (f) => this.values[`${type}_${n - 1}_${f}`];
    return { name: get('NAME'), on: get('ON'), rf: get('RF'), gainA: get('GAIN_A'), gainB: get('GAIN_B'), temp: get('TEMPERATURE') };
  }

  #publish() {
    const name = this.model.name;
    const titles = { 1: `${name} RF`, 2: `${name} Inputs` };
    for (let n = 1; n <= SLOTS; n++) titles[2 + n] = `${name} OPT ${n}`;
    this.out('channelName', { channels: titles });

    const mode = MODES[this.values.CONFIG_CONFIG] ?? null;
    const split = mode === '2x4:2';
    const boards = Array.from({ length: SLOTS }, (_, i) => this.#board(i + 1));
    const temps = boards.map((b) => b.temp).filter((t) => typeof t === 'number');
    const st = this.status;
    const o = st?.outputs;
    const configStr = typeof this.values.CONFIG_CONFIG_STR === 'string' && this.values.CONFIG_CONFIG_STR.trim() ? this.values.CONFIG_CONFIG_STR.trim() : null;

    // channel 1: the outputs; channel 2: the inputs
    const settings = {
      1: {
        card: 'out', bars: !mode ? 'none' : split ? 'split' : 'AB', matrix: mode, temperature: temps.length ? Math.max(...temps) : null,
        acLed: colourOf(SUPPLY_COLOUR, st?.acLed), dcLed: colourOf(SUPPLY_COLOUR, st?.dcLed),
        // the unit's own configuration string
        config: configStr,
        fitted: 'n/a', // only the optical cards hold a board: neither of their slot lines shows here
        // the input lights only exist on the inputs card
        ...Object.fromEntries(Array.from({ length: SLOTS }, (_, i) => [`in${i + 1}Led`, null])),
      },
      2: { card: 'in', bars: 'none', fitted: 'n/a' },
    };
    for (let n = 1; n <= SLOTS; n++) {
      const t = this.#slotType(n);
      const b = boards[n - 1];
      const fitted = t === BOARD.RF || isOptical(t);
      const label = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : `Input ${n}`;
      const empty = t === BOARD.NOT_PRESENT ? 'Not present' : t === BOARD.ERROR ? 'Error' : 'unknown';
      // the light of each input: the colour the unit reports for it
      settings[2][`in${n}Led`] = colourOf(INPUT_COLOUR, st?.inputLed?.[n - 1]);
      // the line of an input: its name, the sides in use and their gains; a board with a multiplexer says so
      settings[2][`in${n}Text`] = !fitted ? `${n} ${empty}`
        : `${label} ${SIDES[b.rf] ?? ''} ${att(b.gainA)}/${att(b.gainB)}${t === BOARD.OPTICAL_M ? ' MUX' : ''}`.replace(/\s+/g, ' ').trim();
      // channels 3-10: the optical board in each slot
      const s = st?.inputs?.[n];
      const wl = this.config?.wavelengths?.[n];
      const off = b.on === false; // an input that is switched off shows no readings
      const wavelength = [wavelengthText(wl?.A), wavelengthText(wl?.B)];
      settings[2 + n] = isOptical(t)
        ? {
          // an optical board is named with the slot it is in, as a coaxial one is
          card: 'opt', bars: 'opt', fitted: true, label: `Fiber - ${n}`,
          sideA: off ? '-' : mwText(s?.A.mW),
          sideB: off ? '-' : mwText(s?.B.mW),
          links: off ? '-' : linkText(s),
          overA: s ? s.A.state === 5 : null, overB: s ? s.B.state === 5 : null,
          wavelength: wavelength.some(Boolean) ? wavelength.map((x) => x || '-').join(' / ') : null,
        }
        // a coaxial board is named with the slot it is in
        : { card: 'opt', bars: 'none', fitted: false, slot: fitted ? `Coaxial - ${n}` : t == null ? 'Unknown board' : empty };
    }
    // the lines of the inputs card are filled out to one width, so that they start at the same place
    sameWidth(Array.from({ length: SLOTS }, (_, k) => settings[2][`in${k + 1}Text`]))
      .forEach((x, k) => { settings[2][`in${k + 1}Text`] = x; });
    this.out(SETTINGS_KEY, { channels: settings });

    // the bars: output levels 0-3 on channel 1, optical power (10 x log10 of mW) on the optical cards
    const meters = { 1: {} };
    if (o && mode) {
      Object.assign(meters[1], split
        ? { out1A: o.A14, out1B: o.B14, out2A: o.A58, out2B: o.B58 }
        : { outA: Math.max(o.A14, o.A58), outB: Math.max(o.B14, o.B58) });
    }
    for (let n = 1; n <= SLOTS; n++) {
      const s = st?.inputs?.[n];
      if (!isOptical(this.#slotType(n)) || !s) { meters[2 + n] = {}; continue; }
      meters[2 + n] = boards[n - 1].on === false ? { optA: OPTICAL_BAR_MIN, optB: OPTICAL_BAR_MIN } : { optA: barOf(s.A.mW), optB: barOf(s.B.mW) };
    }
    this.out('meters', { timestamp: Date.now(), channels: meters });
  }
}
