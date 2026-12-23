// The MFL / MFLC as five channels: the first is an overview of the unit, with the RF level of each of its
// four card slots side by side; the other four are the cards themselves, one each.
//
// This wraps the card driver: what it reports for card n goes out as channel n + 1, and the overview is
// built from the same values (each card's RF level, what each slot holds, whether any error is held).

import { MflDevice, UNIT_KEY, SETTINGS_KEY } from './mfl-device.js';
import { SLOTS } from './protocol.js';

/** Channels of the product: the overview, then one per card slot. */
export const MFL_CHANNELS = SLOTS + 1;

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const shift = (channels) => Object.fromEntries(Object.entries(channels ?? {}).map(([n, v]) => [Number(n) + 1, v]));

export class MflOverview {
  constructor(opts) {
    this.out = opts.report;
    this.model = opts.model;
    this.channelCount = MFL_CHANNELS;
    this.levels = {}; // slot -> RF level as the card's own bar shows it
    this.slots = {}; // slot -> 'RX' | 'TX' | 'Empty'
    this.cardErrors = {}; // slot -> whether the card holds errors
    this.unitErrors = false;
    this.optical = {}; // slot -> the optical power a receive card reports (transmit cards report none)
    this.optTexts = {}; // slot -> the text last sent for the card's own optical power cell
    this.dev = new MflDevice({ ...opts, report: (key, value) => this.take(key, value) });
    // everything this class does not define is the card driver's
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const v = target.dev[prop];
        return typeof v === 'function' ? v.bind(target.dev) : v;
      },
    });
  }

  /** The overview channel's settings: which card it is, what each slot holds, and whether anything is in error. */
  overview() {
    const o = { card: 'overview', bars: 'overview', cardType: null, alarmRed: null, boosterAvailable: null, pawShown: null, bandShown: null };
    const letter = { RX: 'R', TX: 'T', Empty: '-' };
    // the unit's make-up in a word, one letter per slot: R receive, T transmit, - empty
    o.config = Array.from({ length: SLOTS }, (_, i) => letter[this.slots[i + 1]] ?? '?').join('');
    for (let n = 1; n <= SLOTS; n++) {
      o[`slot${n}`] = this.slots[n] ?? null;
      // each slot's line: the optical power a receive card reports; a transmit card reports none
      const kind = this.slots[n];
      o[`opt${n}`] = kind === 'RX' ? `${n}: ${typeof this.optical[n] === 'number' ? this.optical[n] : '-'}`
        : kind === 'TX' ? `${n}: TX` : kind === 'Empty' ? `${n}: -` : null;
    }
    o.anyErrors = this.unitErrors || Object.values(this.cardErrors).some(Boolean);
    return o;
  }

  take(key, value) {
    if (key === UNIT_KEY) {
      for (let n = 1; n <= SLOTS; n++) if (`slot${n}` in value) this.slots[n] = value[`slot${n}`];
      if ('errors' in value) this.unitErrors = typeof value.errors === 'string' && value.errors.length > 0;
      this.out(key, value);
      this.out(SETTINGS_KEY, { channels: { 1: this.overview() } });
      return;
    }
    if (key === SETTINGS_KEY && value?.channels) {
      const channels = {};
      for (const [n, s] of Object.entries(value.channels)) {
        if (s && typeof s === 'object' && 'hasErrors' in s) this.cardErrors[n] = s.hasErrors === true;
        // a slot that no longer holds a receive card has no optical reading, and an empty one no level either
        if (s && typeof s === 'object' && 'cardType' in s && s.cardType !== 'RX') {
          delete this.optical[n];
          delete this.optTexts[n];
          if (s.cardType === 'Empty') delete this.levels[n];
        }
        // each card's channel says that it is a card, so the overview's bars and cells stay off it
        channels[Number(n) + 1] = s && typeof s === 'object' ? { optText: this.optTexts[n] ?? null, ...s, card: 'module', bars: 'module' } : s;
      }
      channels[1] = this.overview();
      this.out(key, { ...value, channels });
      return;
    }
    if (key === 'meters' && value?.channels) {
      const texts = {};
      for (const [n, m] of Object.entries(value.channels)) {
        this.levels[n] = m?.af ?? null;
        if (m && 'opticalPower' in m) {
          this.optical[n] = m.opticalPower;
          // the card's own cell names the reading, since a cell shows its value only
          const text = `Opt ${m.opticalPower}`;
          if (this.optTexts[n] !== text) { this.optTexts[n] = text; texts[Number(n) + 1] = { optText: text, card: 'module', bars: 'module' }; }
        }
      }
      const first = {};
      for (let n = 1; n <= SLOTS; n++) if (typeof this.levels[n] === 'number') first[`slot${n}`] = this.levels[n];
      this.out(key, { ...value, channels: { 1: first, ...shift(value.channels) } });
      this.out(SETTINGS_KEY, { channels: { 1: this.overview(), ...texts } });
      return;
    }
    if (key === 'channelName' && value?.channels) {
      this.out(key, { ...value, channels: { 1: `${this.model.name} RF`, ...shift(value.channels) } });
      return;
    }
    this.out(key, value?.channels ? { ...value, channels: shift(value.channels) } : value);
  }

  /**
   * The card driver's settings, each on its card's channel; a setting every card has is listed once per card.
   * Where a card has its own form of a setting (its own gain limits, its own list of filters), that form is
   * the only one listed for its channel.
   */
  properties() {
    const all = this.dev.properties();
    const own = new Set(all.filter((p) => p.scope === 'channel' && p.channelIndex !== undefined).map((p) => `${p.id}/${p.channelIndex}`));
    const out = [];
    for (const p of all) {
      if (p.scope !== 'channel') { out.push(p); continue; }
      if (p.channelIndex !== undefined) { out.push({ ...p, channelIndex: p.channelIndex + 1 }); continue; }
      for (let n = 1; n <= SLOTS; n++) if (!own.has(`${p.id}/${n}`)) out.push({ ...p, channelIndex: n + 1 });
    }
    return out;
  }

  async set(command) {
    if (command.channelIndex === undefined || command.channelIndex === null) return this.dev.set(command);
    if (command.channelIndex === 1) throw bad('The overview card has no settings of its own: change them on the card\'s own channel');
    return this.dev.set({ ...command, channelIndex: command.channelIndex - 1 });
  }
}
