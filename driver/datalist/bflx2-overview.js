// The BFLx2 as three channels: the first is an overview of the unit, with the level of each of its two fiber
// channels side by side (the RF level of a transmitting unit, the optical power of a receiving one); the
// other two are the channels themselves, one each.
//
// This wraps the channel driver: what it reports for channel n goes out as channel n + 1, and the overview is
// built from the same values.

import { Bflx2Card, BFLX2_CHANNELS, SETTINGS_KEY } from './bflx2-card.js';

/** Channels of the product: the overview, then one per fiber channel. */
export const BFLX2_CARDS = BFLX2_CHANNELS + 1;

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const shift = (channels) => Object.fromEntries(Object.entries(channels ?? {}).map(([n, v]) => [Number(n) + 1, v]));
// a channel's own fields, which the overview card does not have
const NOT_OVERVIEW = { gain: null, opt: null, band: null, rf: null, over: null, peak: null, state: '', boost: null, boostShown: false, amp: null, ampShown: false };

export class Bflx2Overview {
  constructor(opts) {
    this.out = opts.report;
    this.model = opts.model;
    this.channelCount = BFLX2_CARDS;
    this.cards = {}; // channel -> what the channel driver last reported for it
    this.levels = {}; // channel -> the level its own bar shows
    this.title = null;
    this.dev = new Bflx2Card({ ...opts, report: (key, value) => this.take(key, value) });
    // everything this class does not define is the channel driver's
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const v = target.dev[prop];
        return typeof v === 'function' ? v.bind(target.dev) : v;
      },
    });
  }

  /** What the unit does, from its channels: 'tx', 'rx', or null while that is not known. */
  kind() {
    const kinds = Object.values(this.cards).map((c) => c.card).filter((c) => c === 'tx' || c === 'rx');
    return kinds[0] ?? null;
  }

  /** The overview channel's settings: what the unit does, each channel's optical power line, any error held. */
  overview() {
    const kind = this.kind();
    const o = { ...NOT_OVERVIEW, card: 'overview', bars: kind ? `all-${kind}` : null, kindText: kind ? kind.toUpperCase() : '?' };
    for (let n = 1; n <= BFLX2_CHANNELS; n++) {
      const c = this.cards[n];
      // a channel's line: its optical power (the configured link power of a transmitting channel)
      o[`line${n}`] = !c ? null : c.card === 'none' ? `${n}: -` : `${n}: ${c.opt ?? '-'}`;
      // a channel's booster, where it can be switched in the channel's present mode
      o[`boostShown${n}`] = c?.boostShown === true;
      o[`boost${n}`] = c?.boost ?? null;
    }
    // an error held by a channel, or by the unit itself
    o.anyErrors = Object.values(this.cards).some((c) => c.err === true) || this.dev.status?.unit?.errorsPending === true;
    return o;
  }

  #name() {
    const kind = this.kind();
    // short enough for the card's title bar
    const title = kind === 'tx' ? `${this.model.name} RF` : kind === 'rx' ? 'Optical' : this.model.name;
    if (title === this.title) return;
    this.title = title;
    this.out('channelName', { channels: { 1: title } });
  }

  take(key, value) {
    if (key === SETTINGS_KEY && value?.channels) {
      for (const [n, s] of Object.entries(value.channels)) if (s && typeof s === 'object') this.cards[n] = { ...this.cards[n], ...s };
      // the channels' own cards carry none of the overview's booster rows
      const own = Object.fromEntries(Object.entries(shift(value.channels)).map(([n, v]) => [n, v && typeof v === 'object' ? { ...v, boostShown1: false, boostShown2: false } : v]));
      this.out(key, { ...value, channels: { 1: this.overview(), ...own } });
      this.#name();
      return;
    }
    if (key === 'meters' && value?.channels) {
      for (const [n, m] of Object.entries(value.channels)) this.levels[n] = m?.level ?? null;
      const first = {};
      for (let n = 1; n <= BFLX2_CHANNELS; n++) if (typeof this.levels[n] === 'number') first[`level${n}`] = this.levels[n];
      this.out(key, { ...value, channels: { 1: first, ...shift(value.channels) } });
      return;
    }
    if (key === 'channelName' && value?.channels) {
      this.out(key, { ...value, channels: shift(value.channels) });
      return;
    }
    this.out(key, value?.channels ? { ...value, channels: shift(value.channels) } : value);
  }

  /** The channel driver's settings, each on its channel's card; a setting both channels have is listed for each. */
  properties() {
    const out = [];
    for (const p of this.dev.properties()) {
      if (p.scope !== 'channel') { out.push(p); continue; }
      if (p.channelIndex !== undefined) { out.push({ ...p, channelIndex: p.channelIndex + 1 }); continue; }
      for (let n = 1; n <= BFLX2_CHANNELS; n++) out.push({ ...p, channelIndex: n + 1 });
    }
    return out;
  }

  async set(command) {
    if (command.channelIndex === undefined || command.channelIndex === null) return this.dev.set(command);
    if (command.channelIndex === 1) throw bad('The overview card has no settings of its own: change them on the channel\'s own card');
    return this.dev.set({ ...command, channelIndex: command.channelIndex - 1 });
  }
}
