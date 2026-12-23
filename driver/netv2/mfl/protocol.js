// MFL and MFLC fiber-optic RF links: NETv2 messages and reply layouts.
//
// One chassis processor answers on bus address 0. It knows which of the four
// link slots hold a card, and whether each card is a receiver (optical in,
// RF out) or a transmitter (RF in, optical out). The card in slot n
// (0-based) answers on bus address n + 1; an MFL transmitter card's tunable
// band-pass filter board answers on n + 5. The MFLC also has a fan module on
// address 9 and a power module on address 10. Every multi-byte value is
// big-endian.

export const SLOTS = 4;
export const NAME_SIZE = 12;
export const FAN_MODULE_ADDRESS = 9;
export const POWER_MODULE_ADDRESS = 10;
export const cardAddress = (slot) => slot + 1;
/** The band-pass filter board of the transmitter card in a slot answers on its own address. */
export const bandPassAddress = (slot) => slot + 5;

export const CMD = Object.freeze({
  OPEN: 0x00,
  CLOSE: 0x01,
  ID: 0x02,
  APP_VERSION: 0x06,
  STATUS_EXT: 0x0c,
  STATUS: 0x0d,
  EVENTS: 0x0e,
  ERRORS: 0x0f,
  NAME: 0x20,
  CONFIG: 0x24,
  LOCK: 0x28,
  TEMPERATURE: 0x2f,
  CURRENTS: 0x3c,
  VOLTAGES: 0x44,
  LINK: 0x55,
  SAVE_PARAM: 0x59,
  AUTOSTATUS: 0x5c,
  FAN_MODULE: 0x60,
  POWER_SUPPLY: 0x67,
  ALARM: 0x6d,
  POWER_MODULE: 0x6e,
});

/** Link (cmd 0x55) sub-commands. A reply carries the sub-command in byte 0, the value after it. */
export const LINK = Object.freeze({
  ON: 0x01,
  MODE: 0x02,
  FILTER: 0x03,
  GAIN: 0x04,
  BAND_PASS_FREQ: 0x05,
  BOOSTER: 0x06,
  FAILSAFE: 0x07,
  OPT_PWR_CORR: 0x08,
  EXT_FILTER_ATT: 0x09,
  BPF_INFO: 0x0a,
  GAIN_MODE: 0x0b,
  GAIN_RANGE: 0x0c,
  MAIN_WAVELENGTH: 0x0f,
  FIXED_FILTER_INFO: 0x10,
  // the bandwidth of the tunable filter of a board that also has fixed filters; the reply is [0x11, u16 MHz]
  TUN_FILTER_BANDWIDTH: 0x11,
});

/** Alarm code of the "optical power too high" alarm, enabled with cmd 0x6D [00, code, on]. */
export const HIGH_OPTICAL_POWER_ALARM = 0xc0;

/** Gain and external filter attenuation travel as dB x 10 and move in 0.5 dB steps. */
export const GAIN_RESOLUTION = 10;
export const GAIN_STEP = 0.5;
export const EXT_FILTER_ATT = Object.freeze({ min: 0, max: 5, step: 0.5 });

export const CARD_TYPE = Object.freeze({ 0: 'RX', 1: 'TX' });

/** Gain modes: Manual uses the gain setting; the others are fixed working points. */
export const GAIN_MODES = ['Manual', 'Low noise', 'Normal', 'High IP3'];
export const MODE_ANT = 0;
export const GAIN_MODE_MANUAL = 0;
/** The gain each fixed gain mode stands for, dB, by gain mode code (Manual has none: it uses the gain setting). */
export const FIXED_MODE_GAIN = Object.freeze({ 1: 6, 2: 0, 3: -6 });

/**
 * Firmware gate: true when version { major, minor, rc } is at least [major, minor, rc].
 * A release carries rc 255, so it ranks above every release candidate of the same number.
 */
export function versionAtLeast(v, min) {
  if (!v || !min) return false;
  const a = [v.major, v.minor, v.rc], b = min;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

export const VARIANTS = Object.freeze({
  mfl: {
    mainStatusSize: 2,
    txStatusSize: 9,
    // a receiver's block is the short size before this firmware and the long size from it
    rxStatusSizes: [7, 11],
    rxStatusExtFrom: [1, 7, 0],
    // the unit is refused below this firmware (a release is rc 255)
    minFirmware: [1, 5, 255],
    modes: ['ANT', 'IFB'],
    // the pass bands of the two internal filters when the configuration does not carry them, MHz
    intFilters: [{ min: 150, max: 840 }, { min: 470, max: 840 }],
    // modes 2..5, on firmware from 1.15-rc10
    extraModes: ['1ifb', '2ifb', '3ifb', '4ifb'],
    extraModesFrom: [1, 15, 10],
    highOpticalAlarmFrom: [1, 15, 0],
    powerModuleFrom: null,
    gainModes: GAIN_MODES,
    temperatureSize: 5,
    voltages: [['extDc', 'External DC'], ['pos12', '+12 V raw'], ['pos5Dig', '+5 V digital'], ['pos5Ana', '+5 V analog'], ['neg5', '-5 V raw']],
  },
  mflc: {
    mainStatusSize: 3,
    txStatusSize: 10,
    rxStatusSizes: [6, 10],
    rxStatusExtFrom: [1, 3, 0],
    minFirmware: [1, 0, 255],
    modes: ['ANT', 'IFB'],
    intFilters: [{ min: 150, max: 840 }, { min: 470, max: 840 }],
    extraModes: [],
    extraModesFrom: null,
    highOpticalAlarmFrom: [1, 7, 0],
    powerModuleFrom: [1, 8, 4],
    gainModes: GAIN_MODES,
    temperatureSize: 7,
    voltages: [['dcPri', 'DC primary'], ['dcSec', 'DC secondary'], ['pos12', '+12 V raw'], ['pos5Dig', '+5 V digital'], ['pos5Ana', '+5 V analog'], ['neg5', '-5 V raw']],
  },
});

/** Filter codes 0..3; a band-pass board with fixed filters reports the code of each of them. */
export const FILTER = Object.freeze({ BAND_PASS: 0, EXTERNAL: 1, INT_1: 2, INT_2: 3 });
// the tunable band-pass filter, the external filter loop, and the two internal filters
export const FILTERS = ['TUNABLE', 'EXTERNAL', 'Internal 1', 'Internal 2'];

/** Event codes a card lists in answer to cmd 0x0E. */
export const EVENT = Object.freeze({ PARAMETERS_CHANGED: 1, GAIN_RANGE_CHANGED: 5 });

/** A filter range in MHz is usable when 0 < min < max < 5000. */
export const validRange = (min, max) => min > 0 && max < 5000 && min < max;

/** The firmware as text for a [major, minor, rc] gate: a release (rc 255) has no rc part. */
export const gateText = (g) => `${g[0]}.${g[1]}${g[2] !== 255 ? `-rc${g[2]}` : ''}`;

export const INVALID_TEMPERATURE = -128;

const i16 = (p, o) => (p.length >= o + 2 ? p.readInt16BE(o) : null);
const u16 = (p, o) => (p.length >= o + 2 ? p.readUInt16BE(o) : null);
const round = (v, d = 2) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * Text as the unit stores it: the whole field, every byte that is not printable ASCII (a NUL included)
 * read as a blank, trailing blanks trimmed. A reply shorter than the field carries no name (null).
 */
export function parseName(p, size = NAME_SIZE) {
  if (!p || p.length < size) return null;
  let s = '';
  for (let i = 0; i < size; i++) {
    const c = p[i];
    s += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : ' ';
  }
  return s.trimEnd();
}

export function encodeName(name, size = NAME_SIZE) {
  const s = String(name ?? '').replace(/[^\x20-\x7e]/g, ' ').slice(0, size);
  return Buffer.from(s, 'latin1');
}

/**
 * Chassis configuration (cmd 0x24): [0..3] card type per slot (0 RX, 1 TX),
 * [4..7] slot holds a working card, [8..11] transmitter has a band-pass board;
 * longer replies add [12] hardware type, [13..14] board options (bit 0: receiver
 * cards have a booster), [15] output, then [16..19] and [20..23] the pass bands
 * of the two internal filters (min, max in MHz).
 */
export function parseConfig(p) {
  if (!p || p.length < 12) return null;
  const slots = [];
  for (let i = 0; i < SLOTS; i++) {
    const present = p[4 + i] !== 0;
    const type = present ? (CARD_TYPE[p[i]] ?? null) : null;
    slots.push({ slot: i, present: present && type !== null, type, bandPass: type === 'TX' && p[8 + i] !== 0 });
  }
  const out = { slots };
  if (p.length >= 16) {
    out.hwType = p[12];
    out.boards = p.readUInt16BE(13);
    out.out = p[15];
    out.boosterOnRx = !!(out.boards & 1);
  }
  if (p.length >= 24) {
    out.intFilters = [16, 20].map((o) => ({ min: p.readUInt16BE(o), max: p.readUInt16BE(o + 2) }));
  }
  return out;
}

/** Chassis main status, the first bytes of the extended status (cmd 0x0C). */
export function parseMainStatus(variant, p) {
  if (!p || p.length < VARIANTS[variant].mainStatusSize) return null;
  const a = p[0], b = p[1];
  const s = {
    bootFailed: !!(a & 0x01),
    locked: !!(a & 0x02),
    errorsPending: !!(a & 0x04),
    eventsPending: !!(a & 0x08),
  };
  if (variant === 'mfl') {
    Object.assign(s, {
      ledFan1: !!(b & 0x01), ledFan2: !!(b & 0x02), ledAc: !!(b & 0x04), ledDc: !!(b & 0x08),
      alarmRed: !!(b & 0x10), alarmYellow: !!(b & 0x20), tempAlarmRed: !!(b & 0x40), tempAlarmYellow: !!(b & 0x80),
    });
  } else {
    const c = p[2];
    Object.assign(s, {
      fanModuleDataValid: !!(a & 0x10), fanModuleAlarm: !!(a & 0x20), primaryPresent: !!(a & 0x40), secondaryPresent: !!(a & 0x80),
      primaryAlarm: !!(b & 0x01), secondaryAlarm: !!(b & 0x02), overTemp: !!(b & 0x04), powerModuleDataValid: !!(b & 0x08),
      alarmRed: !!(c & 0x01), alarmYellow: !!(c & 0x02),
    });
  }
  return s;
}

/**
 * One card's status block (cmd 0x0D to the card, or one block of the chassis's
 * extended status). RF level: i16 / 100; optical receive power: i16 / 100.
 *
 *   Both  [0] also 0x04 errors pending, 0x08 events pending (read with cmd 0x0E)
 *   MFL   [0] 0x01 on, 0x02 failsafe alarm   [1] LEDs   [2..3] RF level
 *         RX [4] 0x01 booster, 0x02 optical power lost, 0x04 low, 0x08 high alarm  [5..6] optical power
 *            (11-byte form adds [7..8] booster V x100, [9..10] booster mA)
 *         TX [4] 0x01 booster, 0x02 gain outside nominal, 0x04 gain outside real range
 *            [5..6] booster V x100, [7..8] booster mA
 *   MFLC  [0] 0x01 on, 0x02 failsafe alarm, 0x10 gain outside nominal, 0x20 gain outside real range
 *         [1..2] RF level
 *         RX [3] 0x01 optical power lost, 0x02 low, 0x04 high, 0x08 booster alarm  [4..5] optical power
 *            (10-byte form adds [6..7] booster V x100, [8..9] booster mA)
 *         TX [3] 0x01 booster, 0x02 laser current alarm  [4..5] booster V x100, [6..7] booster mA,
 *            [8..9] laser current mA x10
 */
export function parseCardStatus(variant, type, p, o = 0) {
  const v = VARIANTS[variant];
  const need = type === 'TX' ? v.txStatusSize : v.rxStatusSizes[0];
  if (!p || p.length - o < need) return null;
  const f = p[o];
  const s = { on: !!(f & 0x01), failsafeAlarm: !!(f & 0x02), errorsPending: !!(f & 0x04), eventsPending: !!(f & 0x08) };
  let a;
  if (variant === 'mfl') {
    s.rfLevel = round(p.readInt16BE(o + 2) / 100);
    a = o + 4;
  } else {
    s.gainOutOfNominal = !!(f & 0x10);
    s.gainOutOfReal = !!(f & 0x20);
    s.rfLevel = round(p.readInt16BE(o + 1) / 100);
    a = o + 3;
  }
  const al = p[a];
  if (type === 'RX') {
    if (variant === 'mfl') {
      s.boosterAlarm = !!(al & 0x01); s.opticalPowerLost = !!(al & 0x02); s.opticalPowerLow = !!(al & 0x04); s.opticalPowerHigh = !!(al & 0x08);
    } else {
      s.opticalPowerLost = !!(al & 0x01); s.opticalPowerLow = !!(al & 0x02); s.opticalPowerHigh = !!(al & 0x04); s.boosterAlarm = !!(al & 0x08);
    }
    s.opticalPower = round(p.readInt16BE(a + 1) / 100);
    if (p.length - o >= v.rxStatusSizes[1]) {
      s.boosterVoltage = round(p.readInt16BE(a + 3) / 100);
      s.boosterCurrent = p.readInt16BE(a + 5);
    }
  } else {
    s.boosterAlarm = !!(al & 0x01);
    if (variant === 'mfl') {
      s.gainOutOfNominal = !!(al & 0x02);
      s.gainOutOfReal = !!(al & 0x04);
    } else {
      s.laserCurrentAlarm = !!(al & 0x02);
    }
    s.boosterVoltage = round(p.readInt16BE(a + 1) / 100);
    s.boosterCurrent = p.readInt16BE(a + 3);
    if (variant === 'mflc') s.laserCurrent = round(p.readInt16BE(a + 5) / 10, 1);
  }
  return s;
}

/**
 * The chassis's extended status: main status, then one block per working card
 * in slot order. A receiver block has a short and a long form: the long one
 * from the firmware in the variant's `rxStatusExtFrom`. A reply whose length is
 * not what that firmware's blocks add up to carries no cards.
 * @param cards  [{ slot, type }] for every working card, in slot order
 * @param version  the unit's firmware { major, minor, rc }
 * @returns {{ main, cards: Record<number, object> } | null}  cards keyed by slot
 */
export function parseStatusExt(variant, cards, p, version) {
  const v = VARIANTS[variant];
  const main = parseMainStatus(variant, p);
  if (!main) return null;
  const rxSize = versionAtLeast(version, v.rxStatusExtFrom) ? v.rxStatusSizes[1] : v.rxStatusSizes[0];
  const sizeOf = (c) => (c.type === 'TX' ? v.txStatusSize : rxSize);
  const expected = v.mainStatusSize + cards.reduce((n, c) => n + sizeOf(c), 0);
  if (p.length !== expected) return { main, cards: {} };
  const out = {};
  let o = v.mainStatusSize;
  for (const c of cards) {
    const size = sizeOf(c);
    const s = parseCardStatus(variant, c.type, p.subarray(o, o + size));
    if (s) out[c.slot] = s;
    o += size;
  }
  return { main, cards: out };
}

/**
 * Temperatures (cmd 0x2F), signed degrees C, -128 = no reading: [0] chassis, [1..4] slot cards. An MFLC's
 * reply is two bytes longer; the fan module's temperatures are taken from the module's own status instead.
 */
export function parseTemperatures(variant, p) {
  if (!p || p.length < 5) return null;
  const t = (i) => (p.length > i && p.readInt8(i) !== INVALID_TEMPERATURE ? p.readInt8(i) : null);
  return { main: t(0), slots: [t(1), t(2), t(3), t(4)] };
}

/** Supply rails (cmd 0x44), i16 / 1000 V each, in the order of the variant's voltage list. */
export function parseVoltages(variant, p) {
  const names = VARIANTS[variant].voltages;
  if (!p || p.length < names.length * 2) return null;
  const out = {};
  names.forEach(([k], i) => { out[k] = round(p.readInt16BE(i * 2) / 1000, 3); });
  return out;
}

/** Gain range (Link 0x0C): nominal and real min / max, dB. `p` is the reply payload, sub-command first. */
export function parseGainRange(p) {
  if (!p || p.length < 9) return null;
  return {
    nominalMin: p.readInt16BE(1) / 10, nominalMax: p.readInt16BE(3) / 10,
    realMin: p.readInt16BE(5) / 10, realMax: p.readInt16BE(7) / 10,
  };
}

/**
 * The kind of band-pass board, from the model name it answers to the ID request:
 * a name with TBF01 or TBF02 is a board with a tunable filter only (0), TBF04 one that
 * also has fixed filters (1); any other board is not known (-1).
 */
export function bandPassModelType(name) {
  const n = String(name ?? '');
  if (n.includes('TBF01') || n.includes('TBF02')) return 0;
  if (n.includes('TBF04')) return 1;
  return -1;
}

/**
 * Band-pass board info (Link 0x0A): [1] the board's data is valid, [2] its memory
 * check flags, [3..4] bandwidth, [5..6] and [7..8] tuning range, all MHz. A board
 * of type 1 answers longer (at least 18 bytes after the sub-command) and adds [9]
 * how many fixed filters it has, then its name. The reply of a board that is not
 * known (type -1) is ignored; a reply too short for its type says the board's data
 * is not valid. `tunable` says the board has a usable tunable filter.
 */
export function parseBpfInfo(p, type) {
  if (!p || (type !== 0 && type !== 1)) return null;
  const need = type === 1 ? 19 : 9;
  if (p.length < need) return { validated: false, flags: 0, bandwidth: null, minFreq: null, maxFreq: null, tunable: false, fixedFilters: 0 };
  const minFreq = u16(p, 5), maxFreq = u16(p, 7);
  const validated = p[1] !== 0;
  return {
    validated,
    flags: p[2],
    bandwidth: u16(p, 3),
    minFreq,
    maxFreq,
    tunable: validated && validRange(minFreq, maxFreq),
    fixedFilters: type === 1 ? p[9] : 0,
  };
}

/**
 * One fixed filter of a band-pass board (Link 0x10 [index]): [1] index, [2] the
 * code that selects it, [3..4] and [5..6] pass band in MHz, [7] attenuation dB x 10.
 */
export function parseFixedFilter(p) {
  if (!p || p.length < 8) return null;
  const min = p.readUInt16BE(3), max = p.readUInt16BE(5);
  if (!validRange(min, max)) return null;
  return { index: p[1], code: p.readInt8(2), min, max, attenuation: p.readInt8(7) / 10 };
}

/** Event codes pending on a card or the chassis (cmd 0x0E): one byte each. */
export function parseEvents(p) {
  return p ? [...p] : [];
}

/** Bandwidth of the tunable filter as tuned (Link 0x11): MHz. Null when the reply is too short. */
export function parseTunBandwidth(p) {
  return p ? u16(p, 1) : null;
}

/** Band-pass working point (Link 0x05): tuned centre MHz, filter attenuation dB. */
export function parseBandPass(p) {
  if (!p || p.length < 3) return null;
  return { freqMHz: u16(p, 1), attenuation: p.length >= 4 ? p[3] / 10 : null };
}

/**
 * MFLC fan module status (cmd 0x0D to address 9): [1] intake, [2] exhaust (signed
 * degrees C), [3..4] two bits per fan, low byte first
 * (0 stopped, 1 running, 2 raising duty, 3 alarm), [5] alarms, then duty per fan (%).
 * A 12-byte status is a six-fan module; longer ones add the front panel fan.
 */
export const FAN_STATES = ['Stopped', 'Running', 'Raising duty', 'Alarm'];
export const FAN_NAMES = ['Intake 1', 'Intake 2', 'Intake 3', 'Exhaust 1', 'Exhaust 2', 'Exhaust 3', 'Front panel'];
export function parseFanStatus(p) {
  if (!p || p.length < 12) return null;
  const bits = p.readUInt16LE(3);
  const count = p.length === 12 ? 6 : 7;
  const fans = FAN_NAMES.slice(0, count).map((name, i) => ({
    name,
    state: FAN_STATES[(bits >> (i * 2)) & 3],
    duty: p[6 + i],
  }));
  const temp = (i) => p.readInt8(i);
  const a = p[5];
  return {
    tempIn: temp(1), tempOut: temp(2), fans,
    overTempAlarm: !!(a & 0x01), deltaTempAlarm: !!(a & 0x02), tempSensorInAlarm: !!(a & 0x04),
    tempSensorOutAlarm: !!(a & 0x08), extSupplyTempAlarm: !!(a & 0x10),
  };
}

/**
 * MFLC power module status (cmd 0x0D to address 10), 30 bytes:
 * [0..1] 0x08 fan on, 0x10 fan alarm, 0x20 over temperature, 0x40 battery charging;
 * [2] temperature (signed, degrees C); [3..7] LED colours; [8..23] eight supply
 * voltages (u16 / 1000 V); [24..29] three currents (i16).
 */
export const POWER_SUPPLIES = [['v24', '24 V input'], ['v48', '48 V input'], ['lead', 'Lead-acid battery'], ['ext', 'External input'], ['lithium1', 'Lithium battery 1'], ['lithium2', 'Lithium battery 2'], ['pri', 'Primary output'], ['sec', 'Secondary output']];
export const POWER_CURRENTS = [['primary', 'Primary'], ['secondary', 'Secondary'], ['lead', 'Lead-acid']];
export function parsePowerStatus(p) {
  if (!p || p.length < 30) return null;
  const f = p.readUInt16BE(0);
  const voltages = {};
  POWER_SUPPLIES.forEach(([k], i) => { voltages[k] = round(p.readUInt16BE(8 + i * 2) / 1000, 3); });
  const currents = {};
  POWER_CURRENTS.forEach(([k], i) => { currents[k] = p.readInt16BE(24 + i * 2); });
  return {
    fanOn: !!(f & 0x08), fanAlarm: !!(f & 0x10), overTempAlarm: !!(f & 0x20), charging: !!(f & 0x40),
    temperature: p.readInt8(2), voltages, currents,
  };
}

/** MFLC power module configuration (cmd 0x24 to address 10): which inputs are fitted. */
export function parsePowerConfig(p) {
  if (!p || p.length < 1) return null;
  const b = p[0];
  return { ext: !!(b & 0x01), lead: !!(b & 0x02), lithium1: !!(b & 0x04), lithium2: !!(b & 0x08), v48: !!(b & 0x10) };
}

/** MFLC power module user settings (cmd 0x6E [01, param]); the reply is [01, param, value]. */
export const POWER_USER_PARAMS = Object.freeze({ extOutSel: 0, leadOutSel: 1, shareLithium: 2 });
export const POWER_OUTPUTS = ['Primary', 'Secondary'];

/** Error codes a card or the chassis lists in answer to cmd 0x0F: one byte each. */
export function parseErrors(p) {
  return p ? [...p] : [];
}

/** Code 38 is listed by the unit but not shown. */
export const HIDDEN_ERROR = 38;

/** The text of each error code that has one. */
export const ERROR_TEXT = Object.freeze({
  0: 'Unknown error',
  1: 'External E2 memory access error',
  2: 'Error in Fan #1',
  3: 'Error in Fan #2',
  4: 'High internal temperature',
  5: 'Transmitted power reduced',
  6: 'Calibration data on internal E2 not valid',
  7: 'CRC on internal E2 not valid',
  8: 'Error during CRC update on internal E2',
  9: 'Boot HW initialization error',
  10: 'No optical channels found',
  11: 'Optical channel not found',
  12: 'Power supply alarm',
  13: 'Communication error on I2C #0 bus',
  14: 'Communication error on I2C #1 bus',
  15: 'Communication error with temperature sensor',
  16: 'Low battery',
  17: 'Optical channel mismatch',
  18: 'Optical channel E2 memory not valid',
  19: 'Optical channel E2 copy #1 calibration data not valid',
  20: 'Optical channel E2 copy #2 calibration data not valid',
  21: 'Optical channel calibration CRCs copies different',
  22: 'Optical channel CRC update error',
  23: 'Band pass filter not found',
  24: 'Band pass filter E2 memory not valid',
  25: 'Band pass filter E2 copy #1 calibration data not valid',
  26: 'Band pass filter E2 copy #2 calibration data not valid',
  27: 'Band pass filter not calibrated',
  28: 'Band pass filter calibration CRCs copies different',
  29: 'Failsafe function activated',
  30: 'Boost alarm',
  31: 'Optical channel end of life',
  32: 'Optical channel activation error',
  33: 'Optical power lost',
  34: 'Failsafe function activated on TX module',
  35: 'Alarm memory not valid',
  36: 'Wavelengh declaration error',
  37: 'External device not supported',
  38: 'Ethernet module busy',
  39: 'RF tx power setting failure',
  40: 'Error on Antenna-A booster',
  41: 'Error on Antenna-B booster',
  42: 'External primary DC low level',
  43: 'External secondary DC low level',
  44: 'Antenna mismatch!\nHigh SWR on Tx out',
  45: 'Power reduced due external attenuation',
  46: 'Bus error accessing frequency measure',
  47: 'Low level signal at frequency measure input',
  48: 'Signal at frequency measure input lost',
  49: 'High level signal at frequency measure input',
  50: 'Frequency not stable. TX switched OFF',
  51: 'Frequency out of range.\nCheck frequencies limits',
  52: 'Frequency not allowed.\nCheck selected power profile',
  53: 'Error in Fan #3',
  54: 'High temperature. TXs will be switched OFF',
  55: 'TXs switched OFF due to high internal temperature',
  56: 'Communication errors with fans module',
  57: 'Alarms active on fan module',
  58: 'High optical power',
  59: 'Low optical power',
  60: 'Supply diagnostic error',
  61: 'PLL supply voltage error',
  62: 'High SWR',
  63: 'Master/Slave board: communication bus error',
  64: 'Master/Slave board: no input signal',
  65: 'Master/Slave board: low RF input signal',
  66: 'Master/Slave board: high RF input signal',
  67: 'Master/Slave board: input RF frequency unstable',
  68: 'Master/Slave board: input RF frequency not stable',
  69: 'Master/Slave board: input RF frequency not allowed.\nCheck power profile limit',
  70: 'Run time error',
  71: 'External DC low level',
  72: 'RF board HW initialization error',
  73: 'Frequency not allowed by RF power profile',
  80: 'SD card almost full',
  81: 'Error in PLL step in power profile',
  82: 'BT not functional',
  83: 'BT boot timeout',
  84: 'BT boot failed',
  85: 'BT bad BL version',
  86: 'BT bad APP version',
  87: 'BT upgrade BL error',
  88: 'BT upgrade BL error',
  89: 'BT upgrade APP error',
  90: 'BT EEPROM error',
  91: 'BT SPIF bad format',
  92: 'BT SPIF checksum error',
  93: 'BT SPIF I/O error',
  94: 'Battery charge failed',
  128: 'Internal E2 copy #1 calibration data not valid',
  129: 'Internal E2 copy #2 calibration data not valid',
  130: 'External E2 area header not valid',
  131: 'DSP board not found',
  132: 'PLL lock error',
  133: 'Channel memory area header not valid',
  134: 'Receiver data memory area header not valid',
  135: 'External E2 copy #1 calibration data not valid',
  136: 'External E2 copy #2 calibration data not valid',
  137: 'RX1 copy #1 calibration data not valid',
  138: 'RX1 copy #2 calibration data not valid',
  139: 'RX2 copy #1 calibration data not valid',
  140: 'RX2 copy #2 calibration data not valid',
  141: 'Internal E2 formatted',
  142: 'Preset memory area header not valid',
  143: '2W board power failed',
  144: '2W board not found',
  145: '2W board bad connection',
  146: '2W board power activation error',
  147: 'Power profiles area header not valid',
  148: 'DSP boot failed',
  149: 'Device configuration memory not valid',
  150: 'Device configuration memory copy #1 not valid',
  151: 'Device configuration memory copy #2 not valid',
  152: 'RF memory not valid',
  153: 'RF memory not calibrated',
  154: 'RF memory copy #1 not valid',
  155: 'RF memory copy #2 not valid',
  156: 'RF memory not valid',
  157: 'Flash memory copy #1 not valid',
  158: 'Flash memory copy #2 not valid',
  159: 'Flash memory not valid',
  160: 'Flash memory not calibrated',
  161: 'System memory copy #1 not valid',
  162: 'System memory copy #2 not valid',
  163: 'System memory not valid',
  164: 'System memory not calibrated',
  165: 'Expansion board memory copy #1 not valid',
  166: 'Expansion board memory copy #2 not valid',
  167: 'Expansion board memory not valid',
  168: 'Expansion board memory not calibrated',
  169: 'Expansion board unknown model',
  170: 'One or more invalid parameter of out of range. Dump memories content and restore factory settings',
  171: 'Compander and/or modulation bandwidth mismatch',
  172: 'RX board EEPROM SYS area 1 not valid',
  173: 'RX board EEPROM SYS area 2 not valid',
  174: 'RX board EEPROM SYS not valid',
  175: 'RX board EEPROM SYS not calibrated',
  176: 'RX board EEPROM TEST_RX area 1 not valid',
  177: 'RX board EEPROM TEST_RX area 2 not valid',
  178: 'RX board EEPROM TEST_RX not calibrated',
  179: 'RX board EEPROM TEST_RX not valid',
  255: 'Error code not valid',
});

/** The alarms of the unit itself: codes with no text in the general list, named per model. */
export const DEVICE_ALARM_TEXT = Object.freeze({
  mfl: Object.freeze({
    192: 'Optical power overload. Damage may occur',
  }),
  mflc: Object.freeze({
    192: 'Optical power overload. Damage may occur',
    193: 'Communication timeout with power module',
    194: 'Fan alarm on power module',
    195: 'Temperature alarm on power module',
  }),
});

/**
 * One error as a line of text, `[XX] - description.`: the general text of the code, else the text the
 * model (`variant`) has for it as one of its own alarms. A code with neither has an empty description.
 */
export function describeError(code, variant) {
  const text = ERROR_TEXT[code] ?? DEVICE_ALARM_TEXT[variant]?.[code] ?? '';
  const hex = code.toString(16).toUpperCase().padStart(2, '0');
  return `[${hex}] - ${text}.`;
}

/** The lines to show for a list of held error codes of a unit of the given model. */
export const errorLines = (codes, variant) => (codes ?? []).filter((c) => c !== HIDDEN_ERROR).map((c) => describeError(c, variant));
