// Wisycom MFL and MFLC fiber-optic RF links as SoundBase devices.
//
// Channels: one per link slot (four), so a card keeps its channel when another
// slot is emptied or refilled. A slot's channel carries that card's name and
// settings; an empty slot reports no name and the card type "Empty". Receiver
// cards (optical in, RF out) and transmitter cards (RF in, optical out) share
// the same controls; the ones that exist on one kind only are shown only on
// channels holding that kind.
//
// Meters: the chassis's extended status gives every card's RF level in one
// reply. The RF level runs from -40 to +10, and +10 is the overload point (a bar
// from -40 with a clip mark at +10). It is reported as `rfLevel` with
// `rfOverload` (lit at exactly +10), and on the audio-style level meter as
// `af` = RF level - 10 (-50 to 0), with `afPeak` at overload. Receiver cards
// add the optical power they receive (`opticalPower`, the unit's value as it is).
//
// Errors: a card or the chassis whose status says errors are pending is asked
// for them (cmd 0x0F); the codes are held, and shown as `[XX] - description.`.
// Events pending on the chassis are read too (cmd 0x0E).
//
// Writes: a card takes changes other than on / off and its name only while it
// is on, and some only in a given mode (see `set`). A change lives in the unit's
// working memory until it is told to save, so half a second after the last
// write the chassis and every card are told to save.

import {
  CMD, LINK, SLOTS, NAME_SIZE, FAN_MODULE_ADDRESS, POWER_MODULE_ADDRESS, HIGH_OPTICAL_POWER_ALARM,
  GAIN_RESOLUTION, GAIN_STEP, EXT_FILTER_ATT, VARIANTS, FILTER, FILTERS, EVENT, MODE_ANT,
  GAIN_MODE_MANUAL, FAN_NAMES, POWER_SUPPLIES, POWER_CURRENTS,
  POWER_USER_PARAMS, POWER_OUTPUTS, cardAddress, bandPassAddress, bandPassModelType, parseErrors, errorLines, gateText, parseName, encodeName, parseConfig, parseMainStatus,
  parseCardStatus, parseStatusExt, parseTemperatures, parseVoltages, parseGainRange, parseBpfInfo, parseBandPass,
  parseFixedFilter, parseEvents, parseFanStatus, parsePowerStatus, parsePowerConfig, validRange, versionAtLeast,
} from './protocol.js';
import { decodeVersion, parseId } from '../../identify.js';

export const UNIT_KEY = 'x.wisycom-rfof.unit';
export const SETTINGS_KEY = 'x.wisycom-rfof.settings';

export const MODELS = [
  {
    id: 'mfl', name: 'MFL', displayName: 'Wisycom MFL', family: 'mfl', ids: ['MFL'], driver: 'mfl',
    // five channels: an overview of the four card slots, then one per slot
    variant: 'mfl', modelId: 3000, channels: SLOTS + 1, status: 'mfl',
    traits: { isRackDevice: true, channelCount: SLOTS + 1 },
  },
  {
    id: 'mflc', name: 'MFLC', displayName: 'Wisycom MFLC', family: 'mfl', ids: ['MFLC'], driver: 'mfl',
    variant: 'mflc', modelId: 3002, channels: SLOTS + 1, status: 'mfl',
    traits: { isRackDevice: true, channelCount: SLOTS + 1 },
  },
];

export const FAMILY_NAME = 'MFL fiber links';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const snap = (v, step) => Math.round(v / step) * step;
const toBool = (v) => v === true || v === 1 || v === 'true' || v === 'on' || v === '1';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A PAW amplifier on a receiver card: 100 mW out at a card gain of 0 dB, and 10 to 200 mW over -10 to +3 dB.
const PAW_MW_AT_0_DB = 100;
const PAW_GAIN_MIN = -10;
const PAW_GAIN_MAX = 3;

/** How long after the last write the unit is told to save, ms. */
export const SAVE_DELAY_MS = 500;
/** A card's pending events are read at most this often, ms. */
const EVENTS_INTERVAL_MS = 1000;

/** Overload point of the RF level. */
export const RF_LEVEL_MAX = 10;
export const RF_LEVEL_MIN = -40;

/** Meter fields for one card's status. */
export function cardMeters(s) {
  if (!s) return null;
  const m = {
    rfLevel: s.rfLevel,
    rfOverload: s.rfLevel === RF_LEVEL_MAX,
    rfPowerOn: s.on,
    af: Math.round((clamp(s.rfLevel, RF_LEVEL_MIN, RF_LEVEL_MAX) - RF_LEVEL_MAX) * 100) / 100,
    afPeak: s.rfLevel === RF_LEVEL_MAX,
  };
  if (s.opticalPower !== undefined) m.opticalPower = s.opticalPower;
  return m;
}

const ALARM_KEYS = ['failsafeAlarm', 'boosterAlarm', 'opticalPowerLost', 'opticalPowerLow', 'opticalPowerHigh',
  'gainOutOfNominal', 'gainOutOfReal', 'laserCurrentAlarm'];
const ALARM_LABELS = {
  failsafeAlarm: 'Failsafe alarm', boosterAlarm: 'Booster alarm', opticalPowerLost: 'Optical power lost',
  opticalPowerLow: 'Optical power low', opticalPowerHigh: 'Optical power high', gainOutOfNominal: 'Gain outside nominal range',
  gainOutOfReal: 'Gain outside real range', laserCurrentAlarm: 'Laser current alarm',
};

export class MflDevice {
  /**
   * @param {object} o
   * @param {import('../../link.js').Link} o.link
   * @param {object} o.model   one of MODELS
   * @param {(key: string, value: any) => void} o.report
   * @param {number} [o.saveDelayMs]  quiet time after a write before the unit is told to save
   */
  constructor({ link, model, report, saveDelayMs = SAVE_DELAY_MS }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.variant = model.variant ?? (model.id === 'mflc' ? 'mflc' : 'mfl');
    this.v = VARIANTS[this.variant];
    this.channelCount = SLOTS;
    this.config = null;
    this.cards = Array.from({ length: SLOTS }, (_, slot) => ({ slot, present: false, type: null }));
    this.unit = {};
    this.settings = {};
    this.lastAlarms = {};
    // error codes held from the last read, of the chassis and of each card slot
    this.errors = { chassis: [], cards: {} };
    this.mainStatus = null;
    this.chassisHold = {};
    this.version = null;
    this.saveDelayMs = saveDelayMs;
    this.saveTimer = null;
    this.onEvent = (m) => this.#onEvent(m);
    link.on?.('event', this.onEvent);
  }

  #cmd(dst, cmd, payload, opts) {
    return this.link.netv2(dst, cmd, payload ? Buffer.from(payload) : null, opts);
  }

  async #try(fn) {
    try { return await fn(); } catch { return null; }
  }

  async #link(slot, sub, value) {
    const payload = value === undefined ? [sub] : [sub, ...value];
    return this.#cmd(cardAddress(slot), CMD.LINK, payload);
  }

  /** Opens the session (NETv2 Open with an empty password) and reads the firmware version. */
  async open() {
    await this.#try(() => this.#cmd(0, CMD.OPEN, null, { tries: 1, timeoutMs: 800 }));
    this.version = await this.#try(async () => decodeVersion(await this.#cmd(0, CMD.APP_VERSION, null, { tries: 1 })));
    // a unit with older firmware than this is not driven
    const min = this.v.minFirmware;
    if (this.version && !versionAtLeast(this.version, min)) {
      this.link.off?.('event', this.onEvent);
      throw new Error(`firmware ${this.version.text} is not supported: the ${this.model.name} needs ${gateText(min)} or later`);
    }
  }

  async close() {
    this.link.off?.('event', this.onEvent);
    if (this.saveTimer) await this.#save();
    await this.#try(() => this.#cmd(0, CMD.CLOSE, null, { tries: 1, timeoutMs: 300 }));
  }

  identity() {
    return { model: this.model.name, firmware: this.version?.text ?? undefined };
  }

  /** Card modes this firmware has. */
  get modes() {
    return versionAtLeast(this.version, this.v.extraModesFrom) ? [...this.v.modes, ...this.v.extraModes] : this.v.modes;
  }

  /** Every mode a card can report, whatever the firmware offers to choose from. */
  get allModes() {
    return [...this.v.modes, ...this.v.extraModes];
  }

  /** Whether this firmware has the switch for the "optical power too high" alarm. */
  get hasHighOpticalAlarm() {
    return versionAtLeast(this.version, this.v.highOpticalAlarmFrom);
  }

  get hasPowerModule() {
    return versionAtLeast(this.version, this.v.powerModuleFrom);
  }

  get presentCards() {
    return this.cards.filter((c) => c.present);
  }

  // ------------------------------------------------------------ reading

  async #readConfig() {
    const cfg = parseConfig(await this.#cmd(0, CMD.CONFIG));
    if (!cfg) throw new Error('the unit sent no configuration');
    this.config = cfg;
    for (const s of cfg.slots) {
      const c = this.cards[s.slot];
      if (c.type !== s.type || c.present !== s.present) {
        this.cards[s.slot] = { slot: s.slot, present: s.present, type: s.type, bandPass: s.bandPass };
      } else {
        if (c.bandPass !== s.bandPass) c.bpfType = undefined;
        c.bandPass = s.bandPass;
      }
    }
  }

  /**
   * Whether the card has a booster to switch: a transmitter; an MFL receiver on a main board with that
   * option; any MFLC receiver.
   */
  #hasBooster(c) {
    if (c.type === 'TX') return true;
    return this.variant === 'mflc' || !!this.config?.boosterOnRx;
  }

  /**
   * Whether the booster can be switched now: on a transmitter in ANT mode; on an
   * MFL receiver (main board permitting) in the IFB modes; on an MFLC receiver in every mode.
   */
  #boosterAvailable(c, w = c.values ?? {}) {
    if (!this.#hasBooster(c)) return false;
    if (c.type === 'TX') return w.mode === MODE_ANT;
    if (this.variant === 'mflc') return true;
    return w.mode !== null && w.mode !== undefined && w.mode !== MODE_ANT;
  }

  /**
   * The filters a transmitter card can select, [{ code, label }]: the two internal
   * ones (with their pass band when the chassis reports it), the tunable band-pass
   * and the fixed filters of its band-pass board when that board is valid, and the
   * external filter loop.
   */
  #filterOptions(c) {
    const int = (i) => {
      const r = this.config?.intFilters?.[i];
      // a filter with a known pass band is named by it
      return r && validRange(r.min, r.max) ? `${r.min} - ${r.max} MHz` : `Internal ${i + 1}`;
    };
    const out = [{ code: FILTER.INT_1, label: int(0) }, { code: FILTER.INT_2, label: int(1) }];
    if (c.bandPass && c.bpf?.tunable) out.push({ code: FILTER.BAND_PASS, label: FILTERS[FILTER.BAND_PASS] });
    if (c.bandPass && c.bpf?.validated) {
      for (const f of c.fixedFilters ?? []) {
        let label = `${f.min} - ${f.max} MHz`;
        if (out.some((o) => o.label === label)) label += ` (${f.code})`;
        out.push({ code: f.code, label });
      }
    }
    out.push({ code: FILTER.EXTERNAL, label: FILTERS[FILTER.EXTERNAL] });
    return out;
  }

  /**
   * The pass band of the tunable filter as tuned: from half its bandwidth below the tuned frequency, one
   * bandwidth wide. Null when the board gives no bandwidth or nothing is tuned.
   */
  #tunedBand(c, w = c.values ?? {}) {
    const f = w.bandPassFreq, bw = c.bpf?.bandwidth;
    if (typeof f !== 'number' || typeof bw !== 'number' || !(bw > 0)) return null;
    const low = f - Math.trunc(bw / 2);
    return `${low}-${low + bw} MHz`;
  }

  /**
   * The output power of a PAW amplifier fed by a receiver card, mW, for the card's gain: 100 mW at 0 dB,
   * within the 10 to 200 mW the amplifier gives (gain -10 to +3 dB). Null outside that.
   */
  #pawPower(gain) {
    if (typeof gain !== 'number' || gain < PAW_GAIN_MIN || gain > PAW_GAIN_MAX) return null;
    return Math.round(PAW_MW_AT_0_DB * 10 ** (gain / 10));
  }

  #filterLabel(c, code) {
    if (code === null || code === undefined) return null;
    return this.#filterOptions(c).find((o) => o.code === code)?.label ?? FILTERS[code] ?? String(code);
  }

  async #readCard(c) {
    const a = cardAddress(c.slot);
    const val = (p) => (p && p.length >= 2 ? p[1] : null);
    const w = {};
    w.name = await this.#try(async () => parseName(await this.#cmd(a, CMD.NAME)));
    w.on = await this.#try(async () => { const v = val(await this.#link(c.slot, LINK.ON)); return v === null ? null : v !== 0; });
    w.mode = await this.#try(async () => val(await this.#link(c.slot, LINK.MODE)));
    w.gain = await this.#try(async () => { const p = await this.#link(c.slot, LINK.GAIN); return p.length >= 3 ? p.readInt16BE(1) / GAIN_RESOLUTION : null; });
    w.gainMode = await this.#try(async () => val(await this.#link(c.slot, LINK.GAIN_MODE)));
    w.booster = this.#hasBooster(c)
      ? await this.#try(async () => { const v = val(await this.#link(c.slot, LINK.BOOSTER)); return v === null ? null : v !== 0; })
      : null;
    // the range follows the card's mode, so it is read every time
    c.gainRange = await this.#try(async () => parseGainRange(await this.#link(c.slot, LINK.GAIN_RANGE))) ?? c.gainRange ?? null;
    c.wavelength = await this.#try(async () => { const p = await this.#link(c.slot, LINK.MAIN_WAVELENGTH); return p.length >= 3 ? p.readUInt16BE(1) : null; }) ?? c.wavelength ?? null;
    if (c.type === 'RX') {
      w.optPwrCorr = await this.#try(async () => { const v = val(await this.#link(c.slot, LINK.OPT_PWR_CORR)); return v === null ? null : v !== 0; });
    } else {
      w.failsafe = await this.#try(async () => { const v = val(await this.#link(c.slot, LINK.FAILSAFE)); return v === null ? null : v !== 0; });
      w.filter = await this.#try(async () => val(await this.#link(c.slot, LINK.FILTER)));
      w.extFilterAtt = await this.#try(async () => { const p = await this.#link(c.slot, LINK.EXT_FILTER_ATT); return p.length >= 3 ? p.readInt16BE(1) / GAIN_RESOLUTION : null; });
      if (c.bandPass) {
        // the kind of board is what its own ID says
        if (c.bpfType === undefined || c.bpfType === null) {
          c.bpfType = await this.#try(async () => {
            const id = parseId(await this.#cmd(bandPassAddress(c.slot), CMD.ID));
            return id ? bandPassModelType(id.name) : null;
          });
        }
        c.bpf = await this.#try(async () => parseBpfInfo(await this.#link(c.slot, LINK.BPF_INFO), c.bpfType)) ?? (c.bpfType === -1 ? null : c.bpf ?? null);
        const n = c.bpf?.validated ? c.bpf.fixedFilters : 0;
        if (!c.fixedFilters || c.fixedFiltersCount !== n) {
          const list = [];
          for (let i = 0; i < n; i++) {
            const f = await this.#try(async () => parseFixedFilter(await this.#link(c.slot, LINK.FIXED_FILTER_INFO, [i])));
            if (f) list.push(f);
          }
          c.fixedFilters = list;
          c.fixedFiltersCount = n;
        }
        const bp = await this.#try(async () => parseBandPass(await this.#link(c.slot, LINK.BAND_PASS_FREQ)));
        w.bandPassFreq = bp?.freqMHz ?? null;
        w.bandPassAtt = bp?.attenuation ?? null;
      }
    }
    c.values = w;
    return w;
  }

  /**
   * The colour of the link alarms of an MFLC receiver card follows the chassis's red alarm light: true when
   * it is lit. An MFL card and a transmitter have no such lights.
   */
  #alarmRed(c) {
    if (this.variant !== 'mflc' || c.type !== 'RX' || !this.mainStatus) return null;
    return this.mainStatus.alarmRed === true;
  }

  /** The settings that follow a card's live status: its alarms, and the booster's and the laser's readings. */
  #liveSettings(c, st) {
    const out = {};
    for (const k of ALARM_KEYS) if (st[k] !== undefined) out[k] = st[k];
    // the booster's supply is shown only while the booster is on
    const boostOn = this.#boosterAvailable(c) && c.values?.booster === true;
    if (st.boosterVoltage !== undefined) out.boosterVoltage = boostOn ? st.boosterVoltage : null;
    if (st.boosterCurrent !== undefined) out.boosterCurrent = boostOn ? st.boosterCurrent : null;
    if (st.laserCurrent !== undefined) out.laserCurrent = st.laserCurrent;
    const red = this.#alarmRed(c);
    if (red !== null) out.alarmRed = red;
    return out;
  }

  #cardSettings(c, temps) {
    if (!c.present) return { cardType: 'Empty', pawShown: false, bandShown: false };
    const w = c.values ?? {};
    const boosterAvailable = this.#boosterAvailable(c, w);
    const held = this.errors.cards[c.slot] ?? [];
    const s = {
      cardType: c.type,
      on: w.on ?? null,
      mode: w.mode === null || w.mode === undefined ? null : (this.allModes[w.mode] ?? String(w.mode)),
      gain: w.gain ?? null,
      gainMode: w.gainMode === null || w.gainMode === undefined ? null : (this.v.gainModes[w.gainMode] ?? String(w.gainMode)),
      booster: w.booster ?? null,
      boosterAvailable,
      temperature: temps?.slots?.[c.slot] ?? null,
      wavelength: c.wavelength ?? null,
      gainRange: c.gainRange ? `${c.gainRange.nominalMin} to ${c.gainRange.nominalMax} dB` : null,
      errors: errorLines(held).join(' ') || null,
      hasErrors: errorLines(held).length > 0,
      alarmRed: this.#alarmRed(c),
    };
    if (c.type === 'RX') {
      s.optPwrCorr = w.optPwrCorr ?? null;
      // while a receiver card feeds DC to an amplifier, what a PAW amplifier puts out at this gain
      const paw = boosterAvailable && w.booster === true && w.mode !== MODE_ANT ? this.#pawPower(w.gain) : null;
      s.pawPower = paw;
      s.pawText = paw === null ? null : `${paw} mW`;
      s.pawShown = paw !== null;
      s.bandShown = false;
    } else {
      s.pawShown = false;
      s.failsafe = w.failsafe ?? null;
      // outside ANT mode the card has no choice of filter: it is on internal filter 1
      s.filter = this.#filterLabel(c, w.mode === undefined || w.mode === null || w.mode === MODE_ANT ? w.filter : FILTER.INT_1);
      s.extFilterAtt = w.extFilterAtt ?? null;
      if (c.bandPass) s.bandPassFreq = w.bandPassFreq ?? null;
      // what the card passes: the tunable filter's band as tuned, or the selected filter
      const tuned = (w.mode === undefined || w.mode === null || w.mode === MODE_ANT) && w.filter === FILTER.BAND_PASS;
      s.band = tuned ? this.#tunedBand(c, w) ?? s.filter : s.filter;
      // a choice of filter exists in ANT mode only, so only then is the band worth showing on the card
      s.bandShown = w.mode === undefined || w.mode === null || w.mode === MODE_ANT;
    }
    if (c.status) Object.assign(s, this.#liveSettings(c, c.status));
    return s;
  }

  async #readChassis() {
    const u = {};
    u.temps = await this.#try(async () => parseTemperatures(this.variant, await this.#cmd(0, CMD.TEMPERATURE)));
    u.voltages = await this.#try(async () => parseVoltages(this.variant, await this.#cmd(0, CMD.VOLTAGES)));
    u.lock = await this.#try(async () => { const p = await this.#cmd(0, CMD.LOCK); return p.length ? p[0] !== 0 : null; });
    u.autostatus = await this.#try(async () => {
      const p = await this.#cmd(0, CMD.AUTOSTATUS);
      return p.length >= 3 ? { enabled: p[0] !== 0, period: p.readUInt16BE(1) } : null;
    });
    u.status = await this.#try(async () => parseMainStatus(this.variant, await this.#cmd(0, CMD.STATUS_EXT)));
    u.highOptAlarm = this.hasHighOpticalAlarm ? await this.#try(async () => {
      const p = await this.#cmd(0, CMD.ALARM, [0x00, HIGH_OPTICAL_POWER_ALARM]);
      return p.length >= 3 ? p[2] !== 0 : null;
    }) : null;
    if (this.variant === 'mflc') {
      u.fanConnected = await this.#try(async () => { const p = await this.#cmd(0, CMD.FAN_MODULE, [0x00]); return p.length >= 2 ? p[1] !== 0 : null; });
      u.powerModuleEnabled = this.hasPowerModule
        ? await this.#try(async () => { const p = await this.#cmd(0, CMD.POWER_MODULE, [0x00]); return p.length >= 2 ? p[1] !== 0 : null; })
        : null;
      u.supplyShared = await this.#try(async () => { const p = await this.#cmd(0, CMD.POWER_SUPPLY, [0x02]); return p.length >= 2 ? p[1] !== 0 : null; });
      // the modules are asked only while the chassis says it is in touch with them
      if (u.fanConnected === true && u.status?.fanModuleDataValid) {
        u.fan = await this.#try(async () => parseFanStatus(await this.#cmd(FAN_MODULE_ADDRESS, CMD.STATUS)));
      }
      if (u.status?.powerModuleDataValid) {
        // its readings are asked for, and shown, only while the module is supported and enabled
        if (this.hasPowerModule && u.powerModuleEnabled === true) {
          u.power = await this.#try(async () => parsePowerStatus(await this.#cmd(POWER_MODULE_ADDRESS, CMD.STATUS)));
        }
        if (!this.powerConfig) this.powerConfig = await this.#try(async () => parsePowerConfig(await this.#cmd(POWER_MODULE_ADDRESS, CMD.CONFIG)));
        u.powerUser = await this.#readPowerUser();
      }
    }
    return u;
  }

  #unitState(name, u) {
    const out = {};
    out.temperature = u.temps?.main ?? null;
    for (const [k] of this.v.voltages) out[`voltage_${k}`] = u.voltages?.[k] ?? null;
    out.remoteLock = u.lock ?? null;
    out.autoStatus = u.autostatus ? (u.autostatus.enabled ? `On, every ${u.autostatus.period} ms` : 'Off') : null;
    out.highOpticalPowerAlarm = u.highOptAlarm ?? null;
    out.errors = errorLines(this.errors.chassis).join(' ') || null;
    for (let i = 0; i < SLOTS; i++) {
      const c = this.cards[i];
      out[`slot${i + 1}`] = c.present ? c.type : 'Empty';
    }
    const st = u.status ?? {};
    for (const [k] of this.#statusFlags()) out[`status_${k}`] = st[k] ?? null;
    if (this.variant === 'mflc') {
      out.fanModuleConnected = u.fanConnected ?? null;
      out.fanTempIn = u.fan?.tempIn ?? u.temps?.fanIn ?? null;
      out.fanTempOut = u.fan?.tempOut ?? u.temps?.fanOut ?? null;
      FAN_NAMES.forEach((_, i) => {
        const f = u.fan?.fans[i]; // a six-fan module has no front panel fan
        out[`fan${i + 1}`] = f ? `${f.state}, ${f.duty} %` : null;
      });
      for (const k of ['overTempAlarm', 'deltaTempAlarm', 'tempSensorInAlarm', 'tempSensorOutAlarm', 'extSupplyTempAlarm']) {
        out[`fan_${k}`] = u.fan ? u.fan[k] : null;
      }
      out.powerModuleEnabled = u.powerModuleEnabled ?? null;
      out.powerSupplyShared = u.supplyShared ?? null;
      // the power module's readings are shown only when it is supported, enabled and in touch
      const power = this.hasPowerModule && u.powerModuleEnabled === true && u.status?.powerModuleDataValid ? u.power : null;
      out.powerTemperature = power?.temperature ?? null;
      out.powerCharging = power?.charging ?? null;
      out.powerFanOn = power?.fanOn ?? null;
      out.powerFanAlarm = power?.fanAlarm ?? null;
      out.powerOverTemp = power?.overTempAlarm ?? null;
      for (const [k] of POWER_SUPPLIES) out[`supply_${k}`] = power?.voltages?.[k] ?? null;
      for (const [k] of POWER_CURRENTS) {
        const a = power?.currents?.[k];
        // the lead-acid battery's current is shown without a sign (whether it charges is `powerCharging`)
        out[`current_${k}`] = a === undefined ? null : (k === 'lead' ? Math.abs(a) : a);
      }
      for (const k of ['ext', 'lead', 'lithium1', 'lithium2', 'v48']) out[`fitted_${k}`] = this.powerConfig?.[k] ?? null;
      const pu = u.powerUser ?? {};
      out.extOutSel = pu.extOutSel === null || pu.extOutSel === undefined ? null : (POWER_OUTPUTS[pu.extOutSel] ?? String(pu.extOutSel));
      out.leadOutSel = pu.leadOutSel === null || pu.leadOutSel === undefined ? null : (POWER_OUTPUTS[pu.leadOutSel] ?? String(pu.leadOutSel));
      out.shareLithium = pu.shareLithium === null || pu.shareLithium === undefined ? null : pu.shareLithium !== 0;
    }
    return out;
  }

  #statusFlags() {
    const common = [['bootFailed', 'Boot failed'], ['locked', 'Front panel locked'], ['errorsPending', 'Errors pending'], ['eventsPending', 'Events pending']];
    if (this.variant === 'mfl') {
      return [...common, ['ledAc', 'AC supply'], ['ledDc', 'DC supply'], ['ledFan1', 'Fan 1'], ['ledFan2', 'Fan 2'],
        ['alarmRed', 'Alarm (red)'], ['alarmYellow', 'Alarm (yellow)'], ['tempAlarmRed', 'Temperature alarm (red)'], ['tempAlarmYellow', 'Temperature alarm (yellow)']];
    }
    return [...common, ['primaryPresent', 'Primary supply'], ['secondaryPresent', 'Secondary supply'], ['primaryAlarm', 'Primary supply alarm'],
      ['secondaryAlarm', 'Secondary supply alarm'], ['overTemp', 'Over temperature'], ['fanModuleDataValid', 'Fan module data valid'],
      ['fanModuleAlarm', 'Fan module alarm'], ['powerModuleDataValid', 'Power module data valid'], ['alarmRed', 'Alarm (red)'], ['alarmYellow', 'Alarm (yellow)']];
  }

  /** Reads everything and reports it. */
  async refresh() {
    await this.#readConfig();
    const name = await this.#try(async () => parseName(await this.#cmd(0, CMD.NAME)));
    this.unitName = name;
    const u = await this.#readChassis();
    this.chassis = u;
    if (u.status) this.mainStatus = u.status;
    if (u.status && 'locked' in u.status && u.lock === null) u.lock = u.status.locked;
    const names = {};
    for (const c of this.cards) {
      if (c.present) await this.#readCard(c);
      else c.values = null;
      names[c.slot + 1] = c.present ? (c.values?.name ?? null) : null;
    }
    const settings = {};
    for (const c of this.cards) settings[c.slot + 1] = this.#cardSettings(c, u.temps);
    this.settings = settings;
    this.unit = this.#unitState(name, u);
    if (name !== null) this.report('deviceName', name);
    this.report('channelName', { channels: names });
    this.report(SETTINGS_KEY, { channels: settings });
    this.report(UNIT_KEY, this.unit);
  }

  /** Reads every card's live status in one request and reports meters. */
  async pollStatus() {
    if (!this.config) return false;
    const present = this.presentCards;
    const p = await this.#cmd(0, CMD.STATUS_EXT, null, { priority: true, tries: 1, timeoutMs: 700 });
    let parsed = parseStatusExt(this.variant, present, p, this.version);
    if (parsed && present.length && Object.keys(parsed.cards).length < present.length) {
      // the reply did not carry every card: ask the cards themselves
      for (const c of present) {
        if (parsed.cards[c.slot]) continue;
        const s = await this.#try(async () => parseCardStatus(this.variant, c.type,
          await this.#cmd(cardAddress(c.slot), CMD.STATUS, null, { priority: true, tries: 1, timeoutMs: 500 })));
        if (s) parsed.cards[c.slot] = s;
      }
    }
    if (!parsed) return true;
    this.#applyStatus(parsed);
    return true;
  }

  #applyStatus(parsed) {
    if (parsed.main) {
      this.mainStatus = parsed.main;
      if (this.chassis) this.chassis.status = parsed.main;
    }
    const meters = {};
    const changed = {};
    for (const c of this.presentCards) {
      const s = parsed.cards[c.slot];
      if (!s) continue;
      c.status = s;
      // pending events are read first; errors when there are none
      if (s.eventsPending) this.#readEvents(c);
      else if (s.errorsPending) this.#readErrors(c);
      meters[c.slot + 1] = cardMeters(s);
      const alarms = this.#liveSettings(c, s);
      if (!same(alarms, this.lastAlarms[c.slot])) {
        this.lastAlarms[c.slot] = alarms;
        changed[c.slot + 1] = alarms;
        if (this.settings[c.slot + 1]) Object.assign(this.settings[c.slot + 1], alarms);
      }
    }
    if (Object.keys(meters).length) this.report('meters', { timestamp: Date.now(), channels: meters });
    if (Object.keys(changed).length) this.report(SETTINGS_KEY, { channels: changed });
    if (parsed.main) {
      if (parsed.main.errorsPending) this.#readChassisErrors();
      if (parsed.main.eventsPending) this.#readChassisEvents();
      const flags = {};
      for (const [k] of this.#statusFlags()) if (parsed.main[k] !== undefined) flags[`status_${k}`] = parsed.main[k];
      const diff = Object.fromEntries(Object.entries(flags).filter(([k, v]) => this.unit[k] !== v));
      if (Object.keys(diff).length) {
        Object.assign(this.unit, diff);
        this.report(UNIT_KEY, diff);
      }
    }
  }

  /** Runs `fn` for a card or the chassis at most once a second, and never twice at the same time. */
  async #throttled(holder, key, fn) {
    const now = Date.now();
    if (holder[`${key}Busy`] || now - (holder[`${key}At`] ?? 0) < EVENTS_INTERVAL_MS) return;
    holder[`${key}Busy`] = true;
    holder[`${key}At`] = now;
    try {
      await fn();
    } catch { /* asked again at a later status */ } finally {
      holder[`${key}Busy`] = false;
    }
  }

  /**
   * A card with events pending is asked what happened; when its parameters or
   * its gain range changed (at the front panel, or as a result of a mode change)
   * the card is read again.
   */
  #readEvents(c) {
    return this.#throttled(c, 'events', async () => {
      const codes = parseEvents(await this.#cmd(cardAddress(c.slot), CMD.EVENTS, null, { tries: 1 }));
      if (codes.includes(EVENT.PARAMETERS_CHANGED) || codes.includes(EVENT.GAIN_RANGE_CHANGED)) {
        await this.#readCard(c);
        if (this.cards[c.slot] === c) this.#reportCard(c);
      }
    });
  }

  /** A card with errors pending is asked for them; the codes it lists are held until it lists others. */
  #readErrors(c) {
    return this.#throttled(c, 'errors', async () => {
      const codes = parseErrors(await this.#cmd(cardAddress(c.slot), CMD.ERRORS, null, { tries: 1 }));
      this.errors.cards[c.slot] = codes;
      if (this.cards[c.slot] === c) this.#reportCard(c);
    });
  }

  /** The chassis with errors pending is asked for them. */
  #readChassisErrors() {
    return this.#throttled(this.chassisHold, 'errors', async () => {
      this.errors.chassis = parseErrors(await this.#cmd(0, CMD.ERRORS, null, { tries: 1 }));
      const text = errorLines(this.errors.chassis).join(' ') || null;
      if (this.unit.errors !== text) {
        this.unit.errors = text;
        this.report(UNIT_KEY, { errors: text });
      }
    });
  }

  /**
   * The chassis with events pending is asked what happened; when its user data changed it is read
   * again: the name, the optical power alarm switch and, on the MFLC, the shared supplies and the
   * power module's settings.
   */
  #readChassisEvents() {
    return this.#throttled(this.chassisHold, 'events', async () => {
      const codes = parseEvents(await this.#cmd(0, CMD.EVENTS, null, { tries: 1 }));
      if (!codes.includes(EVENT.PARAMETERS_CHANGED) || !this.chassis) return;
      const u = this.chassis;
      const name = await this.#try(async () => parseName(await this.#cmd(0, CMD.NAME)));
      if (name !== null) { this.unitName = name; this.report('deviceName', name); }
      if (this.hasHighOpticalAlarm) {
        u.highOptAlarm = await this.#try(async () => {
          const p = await this.#cmd(0, CMD.ALARM, [0x00, HIGH_OPTICAL_POWER_ALARM]);
          return p.length >= 3 ? p[2] !== 0 : null;
        });
      }
      if (this.variant === 'mflc') {
        u.supplyShared = await this.#try(async () => { const p = await this.#cmd(0, CMD.POWER_SUPPLY, [0x02]); return p.length >= 2 ? p[1] !== 0 : null; });
        if (this.mainStatus?.powerModuleDataValid) u.powerUser = await this.#readPowerUser();
      }
      const state = this.#unitState(name, u);
      const diff = Object.fromEntries(Object.entries(state).filter(([k, v]) => !same(this.unit[k], v)));
      Object.assign(this.unit, diff);
      if (Object.keys(diff).length) this.report(UNIT_KEY, diff);
    });
  }

  async #readPowerUser() {
    const out = {};
    for (const [k, param] of Object.entries(POWER_USER_PARAMS)) {
      out[k] = await this.#try(async () => {
        const p = await this.#cmd(POWER_MODULE_ADDRESS, CMD.POWER_MODULE, [0x01, param]);
        return p.length >= 3 ? p[2] : null;
      });
    }
    return out;
  }

  /** Extended status the unit sends on its own (autostatus). */
  #onEvent(m) {
    if (!this.config || m?.protocol !== 'netv2' || m.cmd !== CMD.STATUS_EXT || m.src !== 0) return;
    const parsed = parseStatusExt(this.variant, this.presentCards, m.payload, this.version);
    if (parsed) this.#applyStatus(parsed);
  }

  // ------------------------------------------------------------ describing

  properties() {
    const ch = (id, label, group, value, access = 'readWrite', extra = {}) => ({
      id, label, group, scope: 'channel', access, stateBinding: { key: SETTINGS_KEY, path: [id] }, value, ...extra,
    });
    const dev = (id, label, group, value, access = 'readOnly', extra = {}) => ({
      id, label, group, scope: 'device', access, stateBinding: { key: UNIT_KEY, path: [id] }, value, ...extra,
    });
    const onRx = { visibleWhen: { property: 'cardType', in: ['RX'] } };
    const onTx = { visibleWhen: { property: 'cardType', in: ['TX'] } };
    const onCard = { visibleWhen: { property: 'cardType', in: ['RX', 'TX'] } };
    const bool = { type: 'boolean' };
    const num = (unit, extra = {}) => ({ type: 'number', unit, ...extra });
    const text = { type: 'string', maxLength: 32 };

    const out = [
      { id: 'deviceName', label: 'Unit name', group: 'unit', scope: 'device', access: 'readWrite', stateBinding: { key: 'deviceName' }, value: { type: 'string', maxLength: NAME_SIZE } },
      {
        id: 'channelName', label: 'Card name', group: 'channel', scope: 'channel', access: 'readWrite',
        stateBinding: { key: 'channelName' }, value: { type: 'string', maxLength: NAME_SIZE }, ...onCard,
      },
      ch('cardType', 'Card', 'channel', { type: 'enum', options: ['RX', 'TX', 'Empty'] }, 'readOnly'),
      ch('on', 'Link on', 'channel', bool, 'readWrite', onCard),
      ch('mode', 'Mode', 'channel', { type: 'enum', options: this.modes }, 'readWrite', onCard),
      ch('gainMode', 'Gain mode', 'channel', { type: 'enum', options: this.v.gainModes }, 'readWrite', onCard),
    ];
    // gain: each card has its own nominal range
    const ranges = this.cards.map((c) => c.gainRange);
    const any = ranges.find(Boolean);
    const gainDesc = (r) => num('dB', { ...(r ? { min: r.nominalMin, max: r.nominalMax } : {}), step: GAIN_STEP });
    out.push(ch('gain', 'Gain', 'channel', gainDesc(any), 'readWrite', onCard));
    this.cards.forEach((c, i) => {
      if (c.present && c.gainRange && !same(c.gainRange, any)) {
        out.push(ch('gain', 'Gain', 'channel', gainDesc(c.gainRange), 'readWrite', { ...onCard, channelIndex: i + 1 }));
      }
    });
    out.push(
      ch('failsafe', 'Failsafe', 'channel', bool, 'readWrite', onTx),
      ch('booster', 'Booster', 'channel', bool, 'readWrite', { visibleWhen: { property: 'boosterAvailable', in: [true] } }),
      ch('optPwrCorr', 'Optical power correction', 'channel', bool, 'readWrite', onRx),
    );
    // filter: each transmitter card has its own list
    const txCards = this.cards.filter((c) => c.present && c.type === 'TX');
    const filterDesc = (c) => ({ type: 'enum', options: (c ? this.#filterOptions(c) : this.#filterOptions({})).map((o) => o.label) });
    out.push(ch('filter', 'Filter', 'channel', filterDesc(txCards[0]), 'readWrite', onTx));
    for (const c of txCards.slice(1)) {
      if (!same(filterDesc(c), filterDesc(txCards[0]))) {
        out.push(ch('filter', 'Filter', 'channel', filterDesc(c), 'readWrite', { ...onTx, channelIndex: c.slot + 1 }));
      }
    }
    const bpfCards = this.cards.filter((c) => c.present && c.type === 'TX' && c.bandPass && c.bpf?.tunable);
    const bpDesc = (b) => num('MHz', { min: b?.minFreq ?? 0, max: b?.maxFreq ?? 2000, step: 1 });
    out.push(ch('bandPassFreq', 'Tunable filter centre frequency', 'channel', bpDesc(bpfCards[0]?.bpf), 'readWrite',
      { visibleWhen: { property: 'filter', in: [FILTERS[FILTER.BAND_PASS]] } }));
    for (const c of bpfCards.slice(1)) {
      if (!same(c.bpf, bpfCards[0].bpf)) {
        out.push(ch('bandPassFreq', 'Tunable filter centre frequency', 'channel', bpDesc(c.bpf), 'readWrite',
          { visibleWhen: { property: 'filter', in: [FILTERS[FILTER.BAND_PASS]] }, channelIndex: c.slot + 1 }));
      }
    }
    // what the selected filter passes: for the tunable one, the band around its centre frequency
    out.push(ch('band', 'Pass band', 'channel', text, 'readOnly', onTx));
    out.push(
      ch('extFilterAtt', 'External filter attenuation', 'channel', num('dB', { ...EXT_FILTER_ATT }), 'readWrite', onTx),
      ch('pawPower', 'PAW amplifier output at this gain', 'status', num('mW'), 'readOnly', onRx),
      ch('temperature', 'Card temperature', 'status', num('°C'), 'readOnly', onCard),
      ch('wavelength', 'Wavelength', 'status', num('nm'), 'readOnly', onCard),
      ch('gainRange', 'Gain range', 'status', text, 'readOnly', onCard),
      ch('boosterAvailable', 'Booster available', 'status', bool, 'readOnly', onCard),
      ch('boosterVoltage', 'Booster voltage', 'status', num('V'), 'readOnly', onCard),
      ch('boosterCurrent', 'Booster current', 'status', num('mA'), 'readOnly', onCard),
    );
    if (this.variant === 'mflc') out.push(ch('laserCurrent', 'Laser current', 'status', num('mA'), 'readOnly', onTx));
    const rxAlarms = ['opticalPowerLost', 'opticalPowerLow', 'opticalPowerHigh'];
    const txAlarms = this.variant === 'mfl' ? ['gainOutOfNominal', 'gainOutOfReal'] : ['laserCurrentAlarm'];
    for (const k of ['failsafeAlarm', 'boosterAlarm', ...(this.variant === 'mflc' ? ['gainOutOfNominal', 'gainOutOfReal'] : [])]) {
      out.push(ch(k, ALARM_LABELS[k], 'alarms', bool, 'readOnly', onCard));
    }
    for (const k of rxAlarms) out.push(ch(k, ALARM_LABELS[k], 'alarms', bool, 'readOnly', onRx));
    for (const k of txAlarms) out.push(ch(k, ALARM_LABELS[k], 'alarms', bool, 'readOnly', onTx));
    out.push(ch('errors', 'Errors', 'alarms', { type: 'string', maxLength: 1024 }, 'readOnly', onCard));

    // device
    out.push(
      dev('remoteLock', 'Front panel lock', 'unit', bool, 'readWrite'),
      ...(this.hasHighOpticalAlarm ? [dev('highOpticalPowerAlarm', 'Optical power high alarm', 'unit', bool, 'readWrite')] : []),
      dev('autoStatus', 'Automatic status', 'unit', text),
      dev('errors', 'Errors', 'unit', { type: 'string', maxLength: 1024 }),
      dev('temperature', 'Temperature', 'unit', num('°C')),
    );
    for (let i = 0; i < SLOTS; i++) out.push(dev(`slot${i + 1}`, `Slot ${i + 1}`, 'unit', { type: 'enum', options: ['RX', 'TX', 'Empty'] }));
    for (const [k, label] of this.v.voltages) out.push(dev(`voltage_${k}`, label, 'supply', num('V')));
    for (const [k, label] of this.#statusFlags()) out.push(dev(`status_${k}`, label, 'status', bool));
    if (this.variant === 'mflc') {
      out.push(
        dev('fanModuleConnected', 'Fan module fitted', 'fan', bool),
        dev('fanTempIn', 'Intake temperature', 'fan', num('°C')),
        dev('fanTempOut', 'Exhaust temperature', 'fan', num('°C')),
      );
      FAN_NAMES.forEach((n, i) => out.push(dev(`fan${i + 1}`, `Fan ${n.toLowerCase()}`, 'fan', text)));
      for (const [k, label] of [['overTempAlarm', 'Over temperature'], ['deltaTempAlarm', 'Temperature rise alarm'], ['tempSensorInAlarm', 'Intake sensor alarm'], ['tempSensorOutAlarm', 'Exhaust sensor alarm'], ['extSupplyTempAlarm', 'External supply temperature alarm']]) {
        out.push(dev(`fan_${k}`, label, 'fan', bool));
      }
      out.push(
        dev('powerModuleEnabled', 'Power module enabled', 'power', bool),
        dev('powerSupplyShared', 'Supplies shared', 'power', bool),
        dev('powerTemperature', 'Power module temperature', 'power', num('°C')),
        dev('powerCharging', 'Battery charging', 'power', bool),
        dev('powerFanOn', 'Power module fan on', 'power', bool),
        dev('powerFanAlarm', 'Power module fan alarm', 'power', bool),
        dev('powerOverTemp', 'Power module over temperature', 'power', bool),
      );
      for (const [k, label] of POWER_SUPPLIES) out.push(dev(`supply_${k}`, label, 'power', num('V')));
      for (const [k, label] of POWER_CURRENTS) out.push(dev(`current_${k}`, `${label} current`, 'power', num('mA')));
      for (const [k, label] of [['ext', 'External input fitted'], ['lead', 'Lead-acid input fitted'], ['lithium1', 'Lithium 1 fitted'], ['lithium2', 'Lithium 2 fitted'], ['v48', '48 V input fitted']]) {
        out.push(dev(`fitted_${k}`, label, 'power', bool));
      }
      out.push(
        dev('extOutSel', 'External input feeds', 'power', { type: 'enum', options: POWER_OUTPUTS }),
        dev('leadOutSel', 'Lead-acid input feeds', 'power', { type: 'enum', options: POWER_OUTPUTS }),
        dev('shareLithium', 'Share lithium batteries', 'power', bool),
      );
    }
    return out;
  }

  propertyGroups() {
    const g = [
      { id: 'channel', label: 'Card' },
      { id: 'status', label: 'Card status', collapsed: true },
      { id: 'alarms', label: 'Card alarms', collapsed: true },
      { id: 'unit', label: 'Unit' },
      { id: 'supply', label: 'Supply rails', collapsed: true },
    ];
    if (this.variant === 'mflc') g.push({ id: 'fan', label: 'Fan module', collapsed: true }, { id: 'power', label: 'Power module', collapsed: true });
    return g;
  }

  // ------------------------------------------------------------ writing

  #card(channelIndex) {
    const c = this.cards[(channelIndex ?? 0) - 1];
    if (!c) throw bad(`no channel ${channelIndex}`);
    if (!c.present) throw bad(`slot ${channelIndex} holds no card`);
    return c;
  }

  #reportCard(c) {
    const s = this.#cardSettings(c, this.chassis?.temps);
    this.settings[c.slot + 1] = s;
    this.report(SETTINGS_KEY, { channels: { [c.slot + 1]: s } });
  }

  async #write(fn) {
    try {
      await fn();
    } catch (err) {
      if (err.code !== undefined) throw Object.assign(new Error(`the unit refused the change (${err.message})`), { status: 400 });
      throw err;
    }
  }

  /** Arms the save that follows a write; a further write within the delay pushes it back. */
  #scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.#save(); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /** Tells the chassis and every card to keep their current settings through a power cycle. */
  async #save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.#try(() => this.#cmd(0, CMD.SAVE_PARAM));
    for (const c of this.presentCards) await this.#try(() => this.#cmd(cardAddress(c.slot), CMD.SAVE_PARAM));
  }

  async #setLinkFlag(c, sub, value) {
    await this.#write(() => this.#link(c.slot, sub, [toBool(value) ? 1 : 0]));
  }

  async #setEnum(c, sub, options, value) {
    let i = options.indexOf(value);
    if (i < 0 && Number.isInteger(Number(value))) i = clamp(Number(value), 0, options.length - 1);
    if (i < 0) throw bad(`unknown value ${value}`);
    await this.#write(() => this.#link(c.slot, sub, [i]));
  }

  #i16(v) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(v);
    return [...b];
  }

  /** Applies a property change, reads it back and reports the unit's value. */
  async set({ propertyId, channelIndex, value }) {
    const desc = this.properties().find((p) => p.id === propertyId);
    if (!desc) throw bad(`unknown property ${propertyId}`);
    if (desc.access === 'readOnly') throw bad(`${propertyId} is read-only`);
    switch (propertyId) {
      case 'deviceName': {
        await this.#write(() => this.#cmd(0, CMD.NAME, encodeName(value)));
        this.#scheduleSave();
        const back = await this.#try(async () => parseName(await this.#cmd(0, CMD.NAME)));
        if (back !== null) this.report('deviceName', back);
        return;
      }
      case 'remoteLock': {
        await this.#write(() => this.#cmd(0, CMD.LOCK, [toBool(value) ? 1 : 0]));
        this.#scheduleSave();
        const p = await this.#try(() => this.#cmd(0, CMD.LOCK));
        this.unit.remoteLock = p && p.length ? p[0] !== 0 : null;
        this.report(UNIT_KEY, { remoteLock: this.unit.remoteLock });
        return;
      }
      case 'highOpticalPowerAlarm': {
        await this.#write(() => this.#cmd(0, CMD.ALARM, [0x00, HIGH_OPTICAL_POWER_ALARM, toBool(value) ? 1 : 0]));
        this.#scheduleSave();
        const p = await this.#try(() => this.#cmd(0, CMD.ALARM, [0x00, HIGH_OPTICAL_POWER_ALARM]));
        this.unit.highOpticalPowerAlarm = p && p.length >= 3 ? p[2] !== 0 : null;
        this.report(UNIT_KEY, { highOpticalPowerAlarm: this.unit.highOpticalPowerAlarm });
        return;
      }
      default: break;
    }

    const c = this.#card(channelIndex);
    const w = c.values ?? {};
    const slotName = `the card in slot ${c.slot + 1}`;
    const onlyOn = (type) => { if (c.type !== type) throw bad(`${propertyId} applies to ${type} cards only`); };
    // a card takes nothing but on / off and its name while it is off
    const whileOn = () => { if (w.on !== true) throw bad(`${slotName} is off: switch it on to change ${propertyId}`); };
    const inAnt = () => { if (w.mode !== MODE_ANT) throw bad(`${propertyId} can be changed in ANT mode only`); };
    switch (propertyId) {
      case 'channelName': {
        await this.#write(() => this.#cmd(cardAddress(c.slot), CMD.NAME, encodeName(value)));
        this.#scheduleSave();
        const back = await this.#try(async () => parseName(await this.#cmd(cardAddress(c.slot), CMD.NAME)));
        if (c.values) c.values.name = back;
        this.report('channelName', { channels: { [c.slot + 1]: back } });
        return;
      }
      case 'on': await this.#setLinkFlag(c, LINK.ON, value); break;
      case 'failsafe': onlyOn('TX'); whileOn(); await this.#setLinkFlag(c, LINK.FAILSAFE, value); break;
      case 'booster': {
        whileOn();
        if (!this.#hasBooster(c)) throw bad(`${slotName} has no booster on this main board`);
        if (!this.#boosterAvailable(c)) {
          throw bad(c.type === 'TX' ? 'the booster can be switched in ANT mode only' : 'the booster can be switched in the IFB modes only');
        }
        await this.#setLinkFlag(c, LINK.BOOSTER, value);
        break;
      }
      case 'optPwrCorr': onlyOn('RX'); whileOn(); await this.#setLinkFlag(c, LINK.OPT_PWR_CORR, value); break;
      case 'mode': whileOn(); await this.#setEnum(c, LINK.MODE, this.modes, value); break;
      case 'gainMode': whileOn(); inAnt(); await this.#setEnum(c, LINK.GAIN_MODE, this.v.gainModes, value); break;
      case 'filter': {
        onlyOn('TX'); whileOn(); inAnt();
        const options = this.#filterOptions(c);
        const o = options.find((x) => x.label === value) ?? options.find((x) => String(x.code) === String(value));
        if (!o) throw bad(`${slotName} has no filter ${value}`);
        await this.#write(() => this.#link(c.slot, LINK.FILTER, [o.code]));
        break;
      }
      case 'gain': {
        whileOn();
        if (w.gainMode !== GAIN_MODE_MANUAL) throw bad('the gain can be set in Manual gain mode only');
        const n = Number(value);
        if (!Number.isFinite(n)) throw bad('gain must be a number');
        // the gain is limited to the card's nominal range
        const r = c.gainRange;
        if (!r) throw bad(`the gain range of ${slotName} has not been read`);
        const g = clamp(snap(n, GAIN_STEP), r.nominalMin, r.nominalMax);
        await this.#write(() => this.#link(c.slot, LINK.GAIN, this.#i16(Math.round(g * GAIN_RESOLUTION))));
        break;
      }
      case 'extFilterAtt': {
        onlyOn('TX'); whileOn();
        const n = Number(value);
        if (!Number.isFinite(n)) throw bad('attenuation must be a number');
        const a = clamp(snap(n, EXT_FILTER_ATT.step), EXT_FILTER_ATT.min, EXT_FILTER_ATT.max);
        await this.#write(() => this.#link(c.slot, LINK.EXT_FILTER_ATT, this.#i16(Math.round(a * GAIN_RESOLUTION))));
        break;
      }
      case 'bandPassFreq': {
        onlyOn('TX'); whileOn();
        if (!c.bandPass || !c.bpf?.tunable) throw bad(`${slotName} has no usable band-pass filter`);
        if (w.filter !== FILTER.BAND_PASS) throw bad('select the band-pass filter to tune it');
        const n = Number(value);
        if (!Number.isFinite(n)) throw bad('frequency must be a number');
        const f = Math.round(n);
        if (f < c.bpf.minFreq || f > c.bpf.maxFreq) throw bad(`the band-pass filter tunes from ${c.bpf.minFreq} to ${c.bpf.maxFreq} MHz`);
        await this.#write(() => this.#link(c.slot, LINK.BAND_PASS_FREQ, this.#i16(f)));
        break;
      }
      default:
        throw bad(`${propertyId} is not a writable property`);
    }
    this.#scheduleSave();
    await this.#readCard(c);
    this.#reportCard(c);
  }
}
