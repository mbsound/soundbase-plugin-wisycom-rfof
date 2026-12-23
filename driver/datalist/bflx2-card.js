// The BFLx2 fiber link (BFLx2, BFLT2, BFLR2) as two channels. A unit either transmits (kind 1) or receives
// (kind 2); which one, and how many channels it has, is in its configuration reply, so this wraps the table
// driver and
//
//   - lists, reads and writes only the settings of the unit's own kind,
//   - reads a channel's settings at the channel's own bus address (1 + channel) and writes them at the main one,
//   - refuses a write that the unit's present mode does not allow,
//   - builds each channel's own filter and link power choices from the configuration,
//   - polls the extended status for the card's RF level, overload, optical power and peak light.
//
// SoundBase fixes a device's channel count when it is added, so a channel the unit does not have is a card that
// says so.

import { TableDevice } from './table-device.js';
import { DataListClient } from './datalist.js';
import { GROUP, SYSTEM } from '../wire/netv21.js';
import { ResponseError } from '../link.js';

const UNIT_KEY = 'x.wisycom-rfof.unit';
const SETTINGS_KEY = 'x.wisycom-rfof.settings';
export const BFLX2_CHANNELS = 2;
export const KIND = Object.freeze({ TX: 1, RX: 2 });
export const MODE = Object.freeze({ IFB: 0, ANT: 1 });
/** The optical power state that lights the peak light. */
export const OPTICAL_STATE_PEAK = 5;
/** A receive power reading at or below zero is shown as this. */
export const OPTICAL_MW_FLOOR = 0.03;
/** The receive bar is ten times log10 of the mW, kept inside these ends. */
export const OPTICAL_BAR_MIN = -15.2288;
export const OPTICAL_BAR_MAX = 10;
/** The settings whose choices come from a channel's own part of the configuration. */
const OWN_CHOICES = ['TX.FILTER_IDX', 'TX.LINK_PWR'];
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * The configuration reply: [layout 1, size, kind, channel count, ...unit part], then one block per channel at
 * 2 + size. A channel block is [layout 2, size, 2 x wavelength u16, 2 x optical power uW u16, ...]; a transmit
 * block goes on with the filter count, that many [flags, min u16, max u16], one byte, and the IFB filter.
 * Returns null for a reply that is not that layout.
 */
export function decodeBflxConfig(p) {
  if (!p || p.length < 4 || p[0] !== 1) return null;
  const kind = p[2];
  const count = kind === KIND.TX || kind === KIND.RX ? p[3] : 0;
  const filter = (o, pos) => {
    const f = p[o];
    return { pos, valid: !!(f & 1), visible: !!(f & 2), tunable: !!(f & 4), saw: !!(f & 8), ifb: !!(f & 16), min: p.readUInt16LE(o + 1), max: p.readUInt16LE(o + 3) };
  };
  const channels = [];
  let o = 2 + p[1];
  for (let i = 0; i < count; i++) {
    if (o + 2 > p.length) break;
    const size = p[o + 1], end = o + 2 + size;
    if (end > p.length) break;
    const c = { wavelength: [null, null], powerUw: [null, null], powerMw: [null, null], filters: [], ifb: null };
    if (p[o] === 2 && size >= 8) {
      c.wavelength = [p.readUInt16LE(o + 2), p.readUInt16LE(o + 4)];
      c.powerUw = [p.readUInt16LE(o + 6), p.readUInt16LE(o + 8)];
      c.powerMw = c.powerUw.map((uw) => Math.round(uw / 100) / 10);
      if (kind === KIND.TX && size >= 9) {
        const n = p[o + 10];
        let q = o + 11;
        for (let k = 0; k < n && q + 5 <= end; k++, q += 5) c.filters.push(filter(q, k));
        q += 1;
        if (q + 5 <= end) c.ifb = filter(q, -1);
      }
    }
    channels.push(c);
    o = end;
  }
  return { kind, count, channels };
}

/**
 * The extended status reply: [layout, size, flags u16, ...], then one block per channel at 2 + size. The unit's own
 * flags (layout 1) are bit 0 boot failed, bit 1 events pending, bit 2 errors pending, bit 3 start-up done. A channel
 * block is [layout 2, size, flags u16, float, byte, ...]: for a transmitting channel the float is the RF detector in
 * dB and the byte the overload flag, for a receiving one the float is the optical power in mW and the byte its state.
 */
export function decodeBflxStatus(p) {
  if (!p || p.length < 2) return null;
  let unit = null;
  if (p[0] === 1 && p.length >= 4) {
    const flags = p.readUInt16LE(2);
    unit = { bootFailed: !!(flags & 1), eventsPending: !!(flags & 2), errorsPending: !!(flags & 4), initDone: !!(flags & 8) };
  }
  const channels = [];
  let o = 2 + p[1];
  while (channels.length < BFLX2_CHANNELS && o + 2 <= p.length) {
    const size = p[o + 1], end = o + 2 + size;
    if (end > p.length) break;
    if (p[o] === 2 && size >= 7) {
      const flags = p.readUInt16LE(o + 2);
      channels.push({
        eventsPending: !!(flags & 1), errorsPending: !!(flags & 2), linkOn: !!(flags & 4), boosterOn: !!(flags & 8),
        float: p.readFloatLE(o + 4), byte: p[o + 8],
      });
    } else channels.push(null);
    o = end;
  }
  return { layout: p[0], unit, channels };
}

const key = (p, index) => `${p.d}:${p.id}#${index}`;
const round3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

/** Channel parameters are those with one value for each channel. */
const isChannelParam = (p) => (p.n ?? 1) === BFLX2_CHANNELS;
const isTxParam = (p) => /^(TX|DIAGNOSTIC_TX)\./.test(p.k);
const isRxParam = (p) => /^(RX|DIAGNOSTIC_RX)\./.test(p.k);

/** Reads a channel's parameters at the channel's address (1 + channel), writes at the unit's main address. */
class BflxClient extends DataListClient {
  constructor(link, opts, card) {
    super(link, opts);
    this.card = card;
  }

  async read(p, index = 0, o = {}) {
    if (!isChannelParam(p)) return super.read(p, index, o);
    if (!this.card.hasChannel(index)) throw new Error(`channel ${index + 1} is not present`);
    return super.read(p, index, { dst: 1 + index });
  }

  async write(p, value, index = 0) {
    return super.write(p, value, index, { dst: this.dst });
  }
}

export class Bflx2Card {
  constructor(opts) {
    this.model = opts.model;
    this.link = opts.link;
    this.out = opts.report;
    this.channelCount = BFLX2_CHANNELS;
    this.statusEveryMs = opts.statusEveryMs ?? 500;
    this.config = null;
    this.status = null;
    this.lastStatus = 0;
    this.dev = new TableDevice({ ...opts, report: (k, v) => this.out(k, this.#ownLabels(k, v)) });
    this.dev.client = new BflxClient(opts.link, { dst: opts.dst ?? 0, littleEndian: true }, this);
    this.allChannel = [...this.dev.channelEntries];
    this.allDevice = [...this.dev.deviceEntries];
    this.listed = new Set();
    this.#sync();
  }

  /**
   * The settings a unit has are fixed from its configuration when it is opened, so a unit that does not answer
   * the configuration request is not opened: it would be shown without its channel settings until opened again.
   */
  async open() {
    await this.dev.open?.();
    const answered = await this.#readConfig({ tries: 3 });
    if (!answered) throw new Error(`${this.model.name} did not answer with its configuration`);
  }

  close() { return this.dev.close(); }

  async refresh() {
    this.#sync();
    const r = await this.dev.refresh();
    if (!this.config) await this.#readConfig();
    this.#publish();
    return r;
  }

  identity() { return this.dev.identity?.(); }
  get versions() { return this.dev.versions; }
  get id() { return this.dev.id; }

  properties() {
    this.#sync();
    return this.dev.properties().flatMap((x) => {
      // the filter and the link power: each channel is given the choices of its own part of the configuration
      const k = x.scope === 'channel' ? this.dev.propsById.get(x.id)?.p.k : undefined;
      if (OWN_CHOICES.includes(k)) {
        const out = [];
        for (let i = 0; i < this.#count(); i++) {
          const options = this.#offered(k, i).map((e) => e[1]);
          if (options.length) out.push({ ...x, channelIndex: i + 1, value: { ...x.value, options } });
        }
        return out;
      }
      if (x.value?.type === 'enum') return [{ ...x, value: { ...x.value, options: [...new Set(x.value.options)] } }];
      // under the tuning: the band the channel passes, as the card shows it
      if (x.id === 'TX_TUNE_FREQ') {
        return [x, { id: 'band', label: 'Pass band', group: x.group, scope: 'channel', access: 'readOnly', stateBinding: { key: SETTINGS_KEY, path: ['band'] }, value: { type: 'string' } }];
      }
      return [x];
    });
  }

  propertyGroups() { this.#sync(); return this.dev.propertyGroups(); }

  /** Reads the configuration; false when the unit did not answer the request (a refusal is an answer). */
  async #readConfig({ tries = 2 } = {}) {
    let answered = true;
    try {
      this.config = decodeBflxConfig(await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.CONFIG, null, { tries, timeoutMs: 800 }));
    } catch (err) {
      this.config = this.config ?? null;
      answered = err instanceof ResponseError;
    }
    this.#sync();
    return answered;
  }

  /** How many of the two channels the unit has: what its configuration says, none when that is not known. */
  #count() {
    const c = this.config;
    return c && (c.kind === KIND.TX || c.kind === KIND.RX) ? Math.min(c.count, BFLX2_CHANNELS) : 0;
  }

  hasChannel(index) { return index >= 0 && index < this.#count(); }

  #value(k, index = 0) {
    const p = this.dev.byKey.get(k);
    return p ? this.dev.values.get(key(p, index)) : undefined;
  }

  /** The filters a transmitting channel offers, as [position, label]: valid, visible, fixed ones by range, then TUNABLE. */
  #filterChoices(index) {
    const filters = this.config?.channels?.[index]?.filters ?? [];
    const out = filters.filter((f) => !f.ifb && f.valid && f.visible && !f.tunable).map((f) => [f.pos, `${f.min} - ${f.max} MHz`]);
    // the first tunable filter is the one offered; any other tunable one the unit reports is named the same
    for (const f of filters.filter((x) => x.tunable)) out.push([f.pos, 'TUNABLE']);
    return out;
  }

  #powerChoices(index) {
    const mw = this.config?.channels?.[index]?.powerMw ?? [];
    return mw.every((x) => x !== null) && mw.length === 2 ? mw.map((x, i) => [i, `${x} mW`]) : [];
  }

  /** Every [code, label] one of the two settings can show on a channel. */
  #choices(k, index) {
    return k === 'TX.FILTER_IDX' ? this.#filterChoices(index) : this.#powerChoices(index);
  }

  /** The choices a channel offers for one of the two settings: each label once, so TUNABLE is the first tunable filter. */
  #offered(k, index) {
    const seen = new Set();
    return this.#choices(k, index).filter((e) => !seen.has(e[1]) && seen.add(e[1]));
  }

  /** The [code, label] a channel offers for a value given as its label or its code; undefined when it offers none. */
  #pick(k, index, value) {
    const offered = this.#offered(k, index);
    return offered.find((e) => e[1] === value) ?? offered.find((e) => e[0] === value);
  }

  /** What one of the two settings shows on a channel: the label of the channel's own choice. */
  #ownLabel(k, index) {
    const v = this.#value(k, index);
    if (v === null || v === undefined) return null;
    return this.#choices(k, index).find((e) => e[0] === v)?.[1] ?? String(v);
  }

  /** In what the table driver reports for the channels, the two settings are given each channel's own label. */
  #ownLabels(reportKey, value) {
    if (reportKey !== SETTINGS_KEY || !value?.channels) return value;
    const ids = OWN_CHOICES.map((k) => [k, this.allChannel?.find((e) => e.p.k === k)?.id]).filter(([, id]) => id);
    const channels = {};
    for (const [n, s] of Object.entries(value.channels)) {
      channels[n] = s && typeof s === 'object' ? { ...s } : s;
      for (const [k, id] of ids) if (s && typeof s === 'object' && id in s) channels[n][id] = this.#ownLabel(k, Number(n) - 1);
    }
    return { ...value, channels };
  }

  /** The settings that belong to this unit, with the choices its configuration gives. */
  #sync() {
    const kind = this.#count() ? this.config.kind : null;
    const mine = (p) => (isTxParam(p) ? kind === KIND.TX : isRxParam(p) ? kind === KIND.RX : true);
    const tailor = (e) => {
      if (!OWN_CHOICES.includes(e.p.k)) return e;
      // the table driver is given the choices of every channel, so that it writes the code it is handed;
      // properties() lists each channel's own, and a write is checked against the channel's own
      const all = [];
      for (let i = 0; i < this.#count(); i++) {
        for (const c of this.#choices(e.p.k, i)) if (!all.some((x) => x[0] === c[0] && x[1] === c[1])) all.push(c);
      }
      return all.length ? { ...e, p: { ...e.p, enum: all } } : null;
    };
    this.dev.channelEntries = kind ? this.allChannel.filter((e) => mine(e.p)).map(tailor).filter(Boolean) : [];
    this.dev.deviceEntries = this.allDevice.filter((e) => mine(e.p));
    this.listed = new Set([...this.dev.channelEntries, ...this.dev.deviceEntries].map((e) => e.id));
    for (const e of this.dev.channelEntries) this.dev.propsById.set(e.id, { p: e.p, scope: 'channel' });
  }

  /** Reads a channel parameter now, or falls back on the last value read. */
  async #fresh(k, index) {
    const p = this.dev.byKey.get(k);
    try {
      const v = await this.dev.client.read(p, index);
      this.dev.values.set(key(p, index), v);
      return v;
    } catch {
      return this.dev.values.get(key(p, index));
    }
  }

  /**
   * Refuses a write that the unit's kind, its channels or its present mode do not allow. Returns the command to
   * hand on: a filter or link power choice becomes the code the channel's own configuration gives it.
   */
  async #guard(command) {
    const id = command.propertyId;
    const n = command.channelIndex ?? 1;
    const scope = id === 'channelName' ? 'channel' : this.dev.propsById.get(id)?.scope;
    if (id !== 'channelName' && !this.listed.has(id)) throw bad(`${id} is not available on this unit`);
    if (scope !== 'channel') return command;
    if (!this.hasChannel(n - 1)) throw bad(`Channel ${n} is not present on this unit`);
    if (id === 'channelName') return command;
    const k = this.dev.propsById.get(id).p.k;
    const i = n - 1;
    const kind = this.config.kind;
    const mode = await this.#fresh('TR.MODE', i);
    const need = (ok, what) => { if (!ok) throw bad(what); };
    switch (k) {
      case 'TR.GAIN':
        need(mode === MODE.ANT, 'Gain can only be set in ANT mode');
        break;
      case 'TR.BOOST_DC':
        // a receiving channel offers it outside ANT mode, a transmitting one only in ANT mode
        need(kind === KIND.RX ? mode !== MODE.ANT : mode === MODE.ANT, `The booster can only be set ${kind === KIND.RX ? 'outside ANT mode' : 'in ANT mode'}`);
        break;
      case 'TX.FILTER_IDX': {
        need(mode === MODE.ANT, 'The filter can only be chosen in ANT mode');
        // the choice must be one this channel offers: what is written is the position its own configuration gives it
        const hit = this.#pick(k, i, command.value);
        need(hit, `${command.value} is not a filter channel ${n} offers`);
        return { ...command, value: hit[0] };
      }
      case 'TX.TUNE_FREQ': {
        need(mode === MODE.ANT, 'The tuned frequency can only be set in ANT mode');
        const sel = await this.#fresh('TX.FILTER_IDX', i);
        need(this.config.channels[i].filters.find((f) => f.pos === sel)?.tunable, 'The tuned frequency can only be set while the selected filter is tunable');
        break;
      }
      case 'TX.LINK_PWR': {
        const hit = this.#pick(k, i, command.value);
        need(hit, `${command.value} is not a link power channel ${n} offers`);
        return { ...command, value: hit[0] };
      }
      case 'TX.AGC_ENABLE':
        // the automatic gain control is a choice of a transmitting channel in ANT mode
        need(mode === MODE.ANT, 'AGC can only be switched in ANT mode');
        break;
      case 'RX.IFB_AMPL_SEL':
      case 'RX.IFB_GAIN':
        need(mode === MODE.IFB, 'This setting can only be changed in IFB mode');
        break;
      case 'RX.IFB_AMPL_CUSTOM_GAIN':
        need(mode === MODE.IFB, 'This setting can only be changed in IFB mode');
        need(await this.#fresh('RX.IFB_AMPL_SEL', i) === 1, 'The custom gain can only be set while the IFB amplifier is Custom');
        break;
      default:
        break;
    }
    return command;
  }

  /** Reads channel settings again and reports them: the ones the unit works out from a setting just changed. */
  async #reread(keys, i) {
    const shown = {};
    for (const k of keys) {
      const p = this.dev.byKey.get(k);
      const id = this.allChannel.find((e) => e.p === p)?.id;
      if (!p || !id || !this.listed.has(id)) continue;
      const v = await this.#fresh(k, i);
      shown[id] = v === undefined ? null : v;
    }
    if (Object.keys(shown).length) this.out(SETTINGS_KEY, { channels: { [i + 1]: shown } });
  }

  async set(command) {
    const checked = await this.#guard(command);
    await this.dev.set(checked);
    const i = (command.channelIndex ?? 1) - 1;
    const entry = this.dev.propsById.get(command.propertyId);
    if (entry?.scope === 'channel' && this.hasChannel(i)) {
      const k = entry.p.k;
      // the width of the tunable filter's band follows the tuned frequency
      if (k === 'TX.TUNE_FREQ') await this.#reread(['TX.TUNE_BAND'], i);
      // a receiving channel works out its amplifier's output and gain from its amplifier settings
      else if (['RX.IFB_AMPL_SEL', 'RX.IFB_AMPL_CUSTOM_GAIN', 'RX.IFB_GAIN'].includes(k)) await this.#reread(['RX.IFB_AMPL_POWER', 'RX.IFB_AMPL_GAIN', 'RX.IFB_AMPL_CUSTOM_GAIN'], i);
      // and any other change of a receiving channel may move its amplifier output
      else if (this.config?.kind === KIND.RX) await this.#reread(['RX.IFB_AMPL_POWER'], i);
    }
    this.#publish();
  }

  /** The extended status, polled for the card. */
  async pollStatus() {
    if (this.statusEveryMs && Date.now() - this.lastStatus < this.statusEveryMs) return true;
    try {
      const p = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.STATUS_EXT, null, { priority: true, tries: 1, timeoutMs: 700 });
      this.lastStatus = Date.now();
      this.status = decodeBflxStatus(p);
    } catch {
      // a unit that does not answer shows no readings
      this.status = null;
    }
    this.#publish();
    return true;
  }

  /** The band of a transmitting channel: the IFB filter's in IFB mode, else the selected filter's, or around the tuned frequency. */
  #band(i) {
    const cfg = this.config?.channels?.[i];
    const mode = this.#value('TR.MODE', i);
    if (mode === MODE.IFB) return cfg?.ifb ? `${cfg.ifb.min}-${cfg.ifb.max}` : null;
    const f = cfg?.filters.find((x) => x.pos === this.#value('TX.FILTER_IDX', i));
    if (!f) return null;
    if (f.tunable) {
      const freq = this.#value('TX.TUNE_FREQ', i), band = this.#value('TX.TUNE_BAND', i);
      if (typeof freq !== 'number' || typeof band !== 'number') return null;
      return `${freq - Math.trunc(band / 2)}-${freq + Math.trunc(band / 2)}`;
    }
    return `${f.min}-${f.max}`;
  }

  /**
   * What a receiving channel feeds an IFB amplifier, in IFB mode: with no amplifier selected its level in dBm, with
   * one selected the amplifier's name and its output in mW (one decimal under 100 mW). Nothing in ANT mode.
   */
  #amp(i, mode) {
    const power = this.#value('RX.IFB_AMPL_POWER', i), sel = this.#value('RX.IFB_AMPL_SEL', i);
    if (mode !== MODE.IFB || typeof power !== 'number' || typeof sel !== 'number') return { amp: null, ampShown: false };
    if (sel === 0) return { amp: `${power.toFixed(1)} dBm`, ampShown: true };
    const name = this.dev.byKey.get('RX.IFB_AMPL_SEL')?.enum?.find((e) => e[0] === sel)?.[1] ?? '';
    const mw = 10 ** (power / 10);
    return { amp: `${name} ${mw < 100 ? mw.toFixed(1) : mw.toFixed(0)} mW`.trim(), ampShown: true };
  }

  #publish() {
    const channels = {};
    const meters = {};
    const kind = this.config?.kind;
    for (let i = 0; i < BFLX2_CHANNELS; i++) {
      const empty = { gain: null, opt: null, band: null, rf: null, over: null, peak: null, bars: null, err: null, boost: null, boostShown: false, amp: null, ampShown: false };
      if (!this.hasChannel(i)) {
        channels[i + 1] = { ...empty, card: 'none', state: this.config ? 'Not present' : 'Unknown' };
        continue;
      }
      const st = this.status?.channels?.[i];
      const err = st ? st.errorsPending : null;
      const mode = this.#value('TR.MODE', i);
      const g = this.#value('TR.GAIN', i);
      const gain = typeof g === 'number' ? `${g.toFixed(1)} dB` : '?';
      // the booster is a choice outside ANT mode on a receiving channel, in ANT mode on a transmitting one
      const boostShown = typeof mode === 'number' && (kind === KIND.RX ? mode !== MODE.ANT : mode === MODE.ANT);
      const dc = this.#value('TR.BOOST_DC', i);
      const boost = dc === undefined || dc === null ? null : dc === true || dc === 1;
      if (kind === KIND.TX) {
        const link = this.#value('TX.LINK_PWR', i);
        const mw = this.config.channels[i]?.powerMw?.[link];
        channels[i + 1] = {
          ...empty, card: 'tx', bars: 'tx', err, boost, boostShown, state: '',
          gain: mode === MODE.ANT ? gain : '-',
          opt: typeof mw === 'number' ? `${mw} mW` : null,
          band: this.#band(i) === null ? null : `${this.#band(i)} MHz`,
          rf: st ? round3(st.float) : null,
          over: st ? st.byte !== 0 : null,
        };
        // the bar: the RF detector, dB
        if (st && Number.isFinite(st.float)) meters[i + 1] = { level: round3(st.float) };
      } else {
        const mw = st ? (st.float > 0 || Number.isNaN(st.float) ? st.float : OPTICAL_MW_FLOOR) : null;
        channels[i + 1] = {
          ...empty, card: 'rx', bars: 'rx', err, boost, boostShown, ...this.#amp(i, mode), state: '', gain,
          opt: mw === null ? null : Number.isFinite(mw) ? `${mw.toFixed(1)} mW` : '-',
          peak: st ? st.byte === OPTICAL_STATE_PEAK : null,
        };
        // the bar: the optical power on a logarithmic scale, ten times log10 of the mW, kept inside the bar's ends
        if (typeof mw === 'number' && !Number.isNaN(mw)) {
          const inside = (v) => Math.min(OPTICAL_BAR_MAX, Math.max(OPTICAL_BAR_MIN, v));
          meters[i + 1] = { level: inside(round3(inside(10 * Math.log10(mw)))) };
        }
      }
    }
    this.out(SETTINGS_KEY, { channels });
    if (Object.keys(meters).length) this.out('meters', { timestamp: Date.now(), channels: meters });
  }
}

export { UNIT_KEY, SETTINGS_KEY };
