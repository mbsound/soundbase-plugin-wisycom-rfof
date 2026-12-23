// A unit run entirely from its parameter table: every user parameter becomes a
// SoundBase property, the table keys named in the model's `channels` feed the
// channel name and frequency, and a slow refresh keeps the picture current.

import { DataListClient, encodeValue, clampValue, loadTable, supportedBy } from './datalist.js';
import { decodeStatusExt } from '../status.js';
import { GROUP, SYSTEM } from '../wire/netv21.js';
import { decodeTuningConfig } from './tuning.js';
import { sectionFor, sectionsOf, labelFor } from './sections.js';

/** Quiet time after the last write before the unit is told to store its settings. */
export const SAVE_DELAY_MS = 700;
/** Arrays longer than this (presets, clone slots) show only their first SHOWN_OF_BIG_ARRAY elements. */
const BIG_ARRAY = 8;
const SHOWN_OF_BIG_ARRAY = 4;

/** Channel memory of the receivers that tune from it: ordinary groups are 0..39, group 100 is the sync group. */
const ORDINARY_GROUPS = 40;
const SYNC_GROUP = 100;
const MEMORY_STEP_HZ = 250;
const SLOT_CMD = 0;
const SELECT_SLOT_CMD = 8;
/** Settling time after a slot is stored and after it is selected. */
export const RETUNE_SETTLE_MS = 100;
export const RETUNE_PROPERTY = 'allowMemoryRetune';

export const UNIT_KEY = 'x.wisycom-rfof.unit';
export const SETTINGS_KEY = 'x.wisycom-rfof.settings';

const propId = (key, i) => key.replace(/[^A-Za-z0-9]+/g, '_') + (i === undefined ? '' : `_${i + 1}`);
const ref = (p) => `${p.d}:${p.id}`;

/** How a parameter's value is shown: enum labels, booleans and numbers as they are. */
function toDisplay(p, v) {
  if (v === null || v === undefined) return null;
  if (p.enum) return p.enum.find((e) => e[0] === v)?.[1] ?? String(v);
  return v;
}

function fromDisplay(p, v) {
  if (p.enum) {
    const hit = p.enum.find((e) => e[1] === v || e[0] === v || String(e[0]) === String(v));
    return hit ? hit[0] : clampValue(p, v);
  }
  return clampValue(p, v);
}

function valueDescriptor(p) {
  if (p.enum) return { type: 'enum', options: p.enum.map((e) => e[1]) };
  if (p.bool) return { type: 'boolean' };
  if (p.t === 'str') return { type: 'string', maxLength: p.len ?? 32 };
  const d = { type: 'number' };
  if (p.min !== undefined) d.min = p.min;
  if (p.max !== undefined) d.max = p.max;
  if (p.step || p.res) d.step = p.step ?? p.res;
  if (p.u && p.u !== 'bool') d.unit = p.u;
  return d;
}

const groupOf = (p) => sectionFor(p).id;

export class TableDevice {
  /**
   * @param {object} o
   * @param {import('../link.js').Link} o.link
   * @param {object} o.model   entry from driver/models.js
   * @param {(key: string, value: any) => void} o.report
   * @param {number} [o.dst]   bus address of the unit's main processor
   * @param {{ major: number, minor: number, patch?: number, rc?: number } | null} [o.firmware]  the unit's application version
   * @param {number} [o.saveDelayMs]  quiet time after the last write before the unit stores its settings
   * @param {{ min: number, max: number }[]} [o.tuneRanges]  the receivers' tuning ranges in Hz (default: read from the unit's configuration)
   * @param {number} [o.settleMs]  wait after a channel-memory store and after a slot selection
   */
  constructor({ link, model, report, dst = 0, firmware = null, saveDelayMs = SAVE_DELAY_MS, tuneRanges = null, settleMs = RETUNE_SETTLE_MS }) {
    this.link = link;
    this.model = model;
    this.report = report;
    this.firmware = firmware;
    this.saveDelayMs = Math.max(500, saveDelayMs);
    this.table = loadTable(model.table);
    this.client = new DataListClient(link, { dst, littleEndian: true });
    this.channelCount = model.channels.length;
    this.values = new Map(); // `${domain}:${id}#${index}` -> engineering value
    this.saveTimer = null;
    this.tuneRanges = tuneRanges ?? null;
    this.tuneGiven = tuneRanges !== null;
    this.pllStepHz = null; // the units' tuning grid, from the configuration reply
    this.settleMs = settleMs;
    this.allowRetune = false; // runtime only: never kept, false whenever the device is opened
    this.targets = new Map(); // channel number -> what the receiver's selected channel-memory slot is
    this.retuneChain = Promise.resolve();
    this.#plan();
    this.memoryTuned = this.#usesChannelMemory(this.byKey.get(model.channels[0]?.frequency));
  }

  /** A new session starts with retuning off. */
  open() {
    this.allowRetune = false;
  }

  /** Reads the tuning ranges and PLL step from the unit's configuration, once; a failed read is tried again on the next refresh. */
  async #readTuning() {
    if (this.tuneGiven || !this.memoryTuned || !this.model.tuningConfig || this.tuningRead) return;
    try {
      const reply = await this.link.netv21(this.client.dst, GROUP.SYSTEM, SYSTEM.CONFIG, null, { tries: 1, timeoutMs: 800 });
      const cfg = decodeTuningConfig(reply, this.model.tuningConfig);
      if (cfg) {
        this.tuneRanges = cfg.ranges;
        this.pllStepHz = cfg.pllStepHz > 0 ? cfg.pllStepHz : null;
        this.tuningRead = true;
      }
    } catch {
      // unknown ranges: retuning stays refused until a later refresh reads them
    }
  }

  /** Sorts the table into channel-scoped, device-scoped and core-mapped entries. */
  #plan() {
    const coreKeys = new Set(this.model.channels.flatMap((c) => [c.name, c.frequency]));
    const n = this.channelCount;
    // property ids: the key made safe, kept as it always was; a parameter whose id is taken
    // (two keys that differ only in punctuation, one key in two domains) gets its address added
    const used = new Set(['channelName', 'frequency', 'retuneTarget', RETUNE_PROPERTY]);
    const unique = (base, p) => {
      let id = base;
      if (used.has(id)) id = `${base}_${p.d}_${p.id}`;
      for (let k = 2; used.has(id); k++) id = `${base}_${p.d}_${p.id}_${k}`;
      used.add(id);
      return id;
    };
    this.channelEntries = []; // { p, id }
    this.deviceEntries = []; // { p, index, id }
    for (const p of this.table.params) {
      if (!supportedBy(p, this.firmware)) continue;
      if (p.t === 'bin' || p.t === 'u64' || p.t === 'i64') continue;
      if (coreKeys.has(p.k)) continue;
      const count = Math.max(1, p.n ?? 1);
      if (n > 1 && count === n) this.channelEntries.push({ p, id: unique(propId(p.k), p) });
      else if (count > 1) {
        const shown = count > BIG_ARRAY ? SHOWN_OF_BIG_ARRAY : Math.min(count, 32);
        for (let i = 0; i < shown; i++) this.deviceEntries.push({ p, index: i, id: unique(propId(p.k, i), p) });
      } else this.deviceEntries.push({ p, index: 0, id: unique(propId(p.k), p) });
    }
    if (n === 1) {
      // a one-channel unit keeps its per-channel settings on the channel tab
      this.channelEntries = this.deviceEntries.filter((e) => e.index === 0 && (e.p.n ?? 1) === 1).map(({ p, id }) => ({ p, id }));
      this.deviceEntries = this.deviceEntries.filter((e) => (e.p.n ?? 1) > 1);
    }
    this.byKey = new Map();
    for (const p of this.table.params) if (!this.byKey.has(p.k)) this.byKey.set(p.k, p);
    this.propsById = new Map();
    for (const e of this.deviceEntries) this.propsById.set(e.id, { p: e.p, index: e.index, scope: 'device' });
    for (const e of this.channelEntries) this.propsById.set(e.id, { p: e.p, scope: 'channel' });
  }

  properties() {
    const out = [];
    const nameP = this.model.channels[0] && this.byKey.get(this.model.channels[0].name);
    if (this.channelCount) {
      out.push({
        id: 'channelName', label: 'Name', group: 'channel', scope: 'channel',
        access: nameP && nameP.a !== 'r' ? 'readWrite' : 'readOnly',
        stateBinding: { key: 'channelName' },
        value: { type: 'string', maxLength: nameP?.len ?? 12 },
      });
      const fP = this.byKey.get(this.model.channels[0].frequency);
      if (this.model.channels[0].frequency) out.push({
        id: 'frequency', label: 'Frequency', group: 'channel', scope: 'channel',
        access: fP && fP.a !== 'r' ? 'readWrite' : 'readOnly',
        stateBinding: { key: 'frequency' },
        value: this.#frequencyDescriptor(fP),
      });
      if (this.memoryTuned) out.push({
        id: 'retuneTarget', label: 'Retuning stores in', group: 'channel', scope: 'channel', access: 'readOnly',
        stateBinding: { key: SETTINGS_KEY, path: ['retuneTarget'] },
        value: { type: 'string', maxLength: 80 },
      });
    }
    for (const { p, id } of this.channelEntries) {
      out.push({
        id, label: p.label ?? labelFor(p), group: groupOf(p), scope: 'channel',
        access: p.a === 'r' ? 'readOnly' : 'readWrite',
        stateBinding: { key: SETTINGS_KEY, path: [id] },
        value: valueDescriptor(p),
      });
    }
    if (this.memoryTuned) out.push({
      id: RETUNE_PROPERTY, label: "Allow retuning (overwrites the receiver's selected channel)", group: 'channel', scope: 'device', access: 'readWrite',
      stateBinding: { key: UNIT_KEY, path: [RETUNE_PROPERTY] },
      value: { type: 'boolean' },
    });
    for (const e of this.deviceEntries) {
      // an entry with several values may name each of them; otherwise they are numbered
      const label = e.p.labels?.[e.index] ?? (e.p.label ?? labelFor(e.p)) + ((e.p.n ?? 1) > 1 ? ` ${e.index + 1}` : '');
      out.push({
        id: e.id, label, group: groupOf(e.p), scope: 'device',
        access: e.p.a === 'r' ? 'readOnly' : 'readWrite',
        stateBinding: { key: UNIT_KEY, path: [e.id] },
        value: valueDescriptor(e.p),
      });
    }
    // settings are listed section by section, in the order the sections appear, so each section's rows sit together
    const order = new Map(this.propertyGroups().map((g, i) => [g.id, i]));
    return out.map((x, i) => [x, i]).sort((a, b) => (order.get(a[0].group) ?? 99) - (order.get(b[0].group) ?? 99) || a[1] - b[1]).map(([x]) => x);
  }

  #frequencyDescriptor(fP) {
    const ranges = this.#ranges();
    if (this.memoryTuned && ranges.length) {
      return { type: 'number', min: Math.min(...ranges.map((r) => r.min)) / 1e6, max: Math.max(...ranges.map((r) => r.max)) / 1e6, step: (this.pllStepHz ?? 5000) / 1e6, unit: 'MHz' };
    }
    return { type: 'number', min: fP?.min ? fP.min / 1e6 : 0, max: fP?.max ? Math.min(fP.max / 1e6, 2000) : 2000, step: 0.005, unit: 'MHz' };
  }

  #ranges() {
    return (this.tuneRanges ?? []).filter((r) => Number.isFinite(r?.min) && Number.isFinite(r?.max) && r.max >= r.min);
  }

  propertyGroups() {
    // only the settings that are listed: some table entries (blobs, 64-bit values, the channel's name and frequency) never are
    const listed = [...this.channelEntries.map((e) => e.p), ...this.deviceEntries.map((e) => e.p)];
    return [{ id: 'channel', label: 'Channel' }, ...sectionsOf(listed)];
  }

  /** Where a parameter lives on the bus: a receiver's own settings at its own address, the rest at the main one. */
  #dstFor(p, index, channelScoped) {
    if (p.wdst !== undefined) return p.wdst;
    return channelScoped && p.rx ? 1 + index : this.client.dst;
  }

  /** Parameters the unit does not hold, or that are only ever written, are never read. */
  #readable(p) {
    return p.a !== 'w' && supportedBy(p, this.firmware);
  }

  async #readOne(p, index, channelScoped = false) {
    const key = `${ref(p)}#${index}`;
    if (!this.#readable(p)) return null;
    try {
      const v = await this.client.read(p, index, { dst: this.#dstFor(p, index, channelScoped) });
      this.values.set(key, v);
      return v;
    } catch {
      return null;
    }
  }

  async #writeOne(p, value, index, channelScoped = false) {
    await this.client.write(p, value, index, { dst: this.#dstFor(p, index, channelScoped) });
    if (p.a === 'w') {
      this.#scheduleSave();
      return null;
    }
    const back = await this.client.read(p, index, { dst: this.#dstFor(p, index, channelScoped) });
    this.values.set(`${ref(p)}#${index}`, back);
    if (!encodeValue(p, back).equals(encodeValue(p, value))) throw new Error(`unit did not retain ${p.k}: read back ${back}`);
    this.#scheduleSave();
    return back;
  }

  /** The settings are stored once the writes have stopped for a while. */
  #scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.client.saveAll().catch(() => {}); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /** Stores any settings still waiting for their save. */
  async close() {
    this.allowRetune = false;
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await Promise.race([this.client.saveAll().catch(() => {}), new Promise((r) => setTimeout(r, 1000).unref?.())]);
  }

  /** Reads everything and reports it. */
  async refresh() {
    await this.#readTuning();
    const names = {}, freqs = {};
    this.model.channels.forEach((c, i) => { names[i + 1] = null; freqs[i + 1] = null; });
    for (let i = 0; i < this.model.channels.length; i++) {
      const c = this.model.channels[i];
      const np = this.byKey.get(c.name), fp = this.byKey.get(c.frequency);
      if (np) names[i + 1] = await this.#readOne(np, c.index, true);
      if (fp) {
        const hz = await this.#readOne(fp, c.index, true);
        freqs[i + 1] = typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null;
      }
    }
    if (this.channelCount) {
      this.report('channelName', { channels: names });
      if (this.model.channels[0]?.frequency) this.report('frequency', { channels: freqs });
    }
    const perChannel = {};
    for (let i = 0; i < this.channelCount; i++) {
      perChannel[i + 1] = {};
      const role = this.model.traits?.channelRoles?.[i];
      if (role) perChannel[i + 1].role = role;
    }
    for (const { p, id } of this.channelEntries) {
      for (let i = 0; i < this.channelCount; i++) {
        const index = this.channelCount > 1 ? this.model.channels[i].index : 0;
        perChannel[i + 1][id] = toDisplay(p, await this.#readOne(p, index, true));
      }
    }
    if (this.memoryTuned) {
      await this.#readTargets({ cached: true });
      for (let i = 0; i < this.channelCount; i++) perChannel[i + 1].retuneTarget = this.#targetText(i + 1);
    }
    if (this.channelCount) this.report(SETTINGS_KEY, { channels: perChannel });
    const unit = {};
    for (const e of this.deviceEntries) unit[e.id] = toDisplay(e.p, await this.#readOne(e.p, e.index));
    if (this.memoryTuned) unit[RETUNE_PROPERTY] = this.allowRetune;
    this.report(UNIT_KEY, unit);
  }

  /** Reads the unit's live status and reports meters (and transmitter battery). */
  async pollStatus() {
    if (!this.model.status) return false;
    const payload = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.STATUS_EXT, null, { priority: true, tries: 1, timeoutMs: 700 });
    const { meters, battery } = decodeStatusExt(this.model.status, payload, this.channelCount, { model: this.model.id });
    if (Object.keys(meters).length) this.report('meters', { timestamp: Date.now(), channels: meters });
    if (Object.keys(battery).length) this.report('battery', { timestamp: Date.now(), channels: battery });
    return true;
  }

  /** Receivers that tune from their channel memory: a frequency is kept by storing it in the receiver's slot. */
  #usesChannelMemory(freqP) {
    return !!(freqP?.rx && this.byKey.get('Group')?.rx && this.byKey.get('Channel')?.rx);
  }

  // ---- channel memory --------------------------------------------------------------------------------

  /** Reads the group and channel a receiver has selected; null when either cannot be read. */
  async #readSelection(ch, cached = false) {
    const g = this.byKey.get('Group'), c = this.byKey.get('Channel');
    if (cached) {
      const group = this.values.get(`${ref(g)}#${ch.index}`), channel = this.values.get(`${ref(c)}#${ch.index}`);
      return Number.isInteger(group) && Number.isInteger(channel) ? { group, channel } : null;
    }
    try {
      const group = await this.client.read(g, ch.index, { dst: this.#dstFor(g, ch.index, true) });
      const channel = await this.client.read(c, ch.index, { dst: this.#dstFor(c, ch.index, true) });
      this.values.set(`${ref(g)}#${ch.index}`, group);
      this.values.set(`${ref(c)}#${ch.index}`, channel);
      return Number.isInteger(group) && Number.isInteger(channel) ? { group, channel } : null;
    } catch {
      return null;
    }
  }

  /** Reads a slot of the channel memory: { flags, hz }; null when the unit does not answer as expected. */
  async #readSlot(group, channel) {
    try {
      const r = await this.link.netv21(this.client.dst, GROUP.CHANNEL_MEMORY, SLOT_CMD, Buffer.from([group, channel]));
      if (r.length !== 6 || r[0] !== group || r[1] !== channel) return null;
      return { flags: r[2] & 3, hz: (r[3] | (r[4] << 8) | (r[5] << 16)) * MEMORY_STEP_HZ };
    } catch {
      return null;
    }
  }

  /** What each receiver's selected slot is, from fresh reads (one slot request per receiver with an ordinary group). */
  async #readTargets({ cached = false } = {}) {
    const sel = [];
    for (let i = 0; i < this.channelCount; i++) sel.push(await this.#readSelection(this.model.channels[i], cached));
    for (let i = 0; i < this.channelCount; i++) {
      const t = { ...(sel[i] ?? {}), ok: false, reason: null, flags: 0, hz: 0 };
      if (!sel[i]) t.reason = 'selection not readable';
      else if (t.group === SYNC_GROUP) t.reason = 'sync group';
      else if (t.group >= ORDINARY_GROUPS) t.reason = 'not an ordinary group';
      else {
        const slot = await this.#readSlot(t.group, t.channel);
        if (!slot) t.reason = 'slot not readable';
        else {
          Object.assign(t, slot);
          if (!(slot.flags & 1)) t.reason = 'hidden';
          else if (!(slot.flags & 2)) t.locked = true;
          t.ok = true;
        }
      }
      this.targets.set(i + 1, t);
    }
  }

  /** The number of another receiver that has the same ordinary slot selected, or 0. */
  #sharedWith(n) {
    const t = this.targets.get(n);
    if (!t || t.group === undefined || t.group >= ORDINARY_GROUPS) return 0;
    for (const [m, o] of this.targets) if (m !== n && o.group === t.group && o.channel === t.channel) return m;
    return 0;
  }

  #mhz(hz) {
    return `${+(hz / 1e6).toFixed(4)} MHz`;
  }

  /** The destination of a retune, in words: the slot, and what it holds or why it cannot be used. */
  #targetText(n) {
    const t = this.targets.get(n);
    if (!t || t.group === undefined) return t?.reason ?? 'unknown';
    const where = t.group === SYNC_GROUP ? `Group ${t.group}` : `Group ${t.group}, Channel ${t.channel}`;
    const shared = t.ok && !t.reason ? this.#sharedWith(n) : 0;
    if (t.reason) return `${where}: ${t.reason}`;
    if (shared) return `${where}: shared with receiver ${shared}`;
    return `${where} (${t.locked ? 'locked, ' : ''}${this.#mhz(t.hz)})`;
  }

  #reportTargets() {
    const channels = {};
    for (let i = 1; i <= this.channelCount; i++) channels[i] = { retuneTarget: this.#targetText(i) };
    this.report(SETTINGS_KEY, { channels });
  }

  async #reportSelections() {
    const g = this.byKey.get('Group'), c = this.byKey.get('Channel');
    const ids = new Map(this.channelEntries.map((e) => [e.p, e.id]));
    const channels = {};
    for (let i = 0; i < this.channelCount; i++) {
      const ch = this.model.channels[i];
      channels[i + 1] = {};
      for (const p of [g, c]) {
        const id = ids.get(p);
        if (id) channels[i + 1][id] = toDisplay(p, await this.#readOne(p, ch.index, true));
      }
    }
    this.report(SETTINGS_KEY, { channels });
  }

  async #reportFrequencies() {
    const fp = this.byKey.get(this.model.channels[0].frequency);
    const channels = {};
    for (let i = 0; i < this.channelCount; i++) {
      const hz = await this.#readOne(fp, this.model.channels[i].index, true);
      channels[i + 1] = typeof hz === 'number' && hz > 0 ? Math.round(hz / 1000) / 1000 : null;
    }
    this.report('frequency', { channels });
    return channels;
  }

  #refuse(message) {
    return Object.assign(new Error(message), { status: 400 });
  }

  #sleep() {
    return new Promise((r) => { const t = setTimeout(r, this.settleMs); t.unref?.(); });
  }

  /** Retunes a receiver the way its own software does: store the frequency in the selected slot, then select the slot. */
  #retune(channelIndex, ch, value) {
    const run = () => this.#retuneNow(channelIndex, ch, value);
    const next = this.retuneChain.then(run, run);
    this.retuneChain = next.catch(() => {});
    return next;
  }

  async #retuneNow(channelIndex, ch, value) {
    const n = channelIndex ?? 1;
    await this.#readTargets();
    const t = this.targets.get(n);
    const dest = this.#targetText(n);
    const f = Number(value);
    if (!Number.isFinite(f)) throw this.#refuse(`${value} is not a frequency. Destination: ${dest}`);
    const units = Math.round(f * 1e6 / MEMORY_STEP_HZ);
    const hz = units * MEMORY_STEP_HZ;
    // 0. the opt-in names the destination
    if (!this.allowRetune) {
      const now = t.ok && !t.reason ? `, now ${this.#mhz(t.hz)}` : t.group !== undefined && t.group < ORDINARY_GROUPS ? ` (${t.reason ?? 'not readable'})` : '';
      const where = t.group === undefined ? 'the selected channel' : `Group ${t.group}, Channel ${t.channel}`;
      throw this.#refuse(`Retuning stores the frequency in ${where}${now}. Turn on "Allow retuning" for this unit first.`);
    }
    // 1. inside the receiver's tuning range (no clamping: that would store a different frequency)
    const ranges = this.#ranges();
    if (!ranges.length) throw this.#refuse(`The tuning range of this receiver is not known, so a frequency cannot be checked. Destination: ${dest}`);
    if (!ranges.some((r) => hz >= r.min && hz <= r.max)) {
      const span = ranges.map((r) => `${this.#mhz(r.min)} to ${this.#mhz(r.max)}`).join(', ');
      throw this.#refuse(`${this.#mhz(hz)} is outside the receiver's tuning range (${span}). Destination: ${dest}`);
    }
    if (this.pllStepHz && hz % this.pllStepHz !== 0) {
      throw this.#refuse(`${this.#mhz(hz)} is not a multiple of the receiver's tuning step (${this.pllStepHz / 1000} kHz). Destination: ${dest}`);
    }
    if (units >= 1 << 24) throw this.#refuse(`${this.#mhz(hz)} cannot be stored. Destination: ${dest}`);
    // 2-4. the selected slot must be readable, visible, editable and an ordinary one
    if (t.group === undefined) throw this.#refuse(`The receiver's selected channel could not be read, so nothing was stored.`);
    if (t.reason) throw this.#refuse(`${t.reason === 'hidden' ? 'The selected channel is hidden' : `Cannot store in the selected channel (${t.reason})`}; nothing was stored. Destination: ${dest}`);
    if (t.locked && t.hz !== hz) throw this.#refuse(`The selected channel is locked; nothing was stored. Destination: ${dest}`);
    // 4b. a slot two receivers have selected would retune both
    const other = this.#sharedWith(n);
    if (other) throw this.#refuse(`Receiver ${other} has the same channel selected; storing would retune both. Nothing was stored. Destination: ${dest}`);
    // 5. already holding that frequency
    if (t.hz === hz) {
      await this.#reportFrequencies();
      this.#reportTargets();
      return;
    }
    // 6. store with the flags just read, then read the slot back
    const payload = Buffer.from([t.group, t.channel, t.flags & 3, units & 0xff, (units >> 8) & 0xff, (units >> 16) & 0xff]);
    try {
      await this.link.netv21(this.client.dst, GROUP.CHANNEL_MEMORY, SLOT_CMD, payload);
    } catch (e) {
      throw Object.assign(new Error(`The unit did not accept the frequency for ${dest}: ${e.message}`), { status: 502 });
    }
    await this.#sleep();
    const back = await this.#readSlot(t.group, t.channel);
    if (!back || back.hz !== hz || back.flags !== (t.flags & 3)) {
      this.#reportTargets();
      throw Object.assign(new Error(`The unit did not keep ${this.#mhz(hz)} in Group ${t.group}, Channel ${t.channel} (it shows ${back ? this.#mhz(back.hz) : 'nothing readable'}). The channel was not selected.`), { status: 502 });
    }
    // 7. select the slot, then read every receiver's tuned frequency
    try {
      await this.link.netv21(1 + ch.index, GROUP.CONTROL, SELECT_SLOT_CMD, Buffer.from([t.group, t.channel]));
    } catch (e) {
      throw Object.assign(new Error(`${this.#mhz(hz)} is stored in Group ${t.group}, Channel ${t.channel}, but the receiver did not select it: ${e.message}`), { status: 502 });
    }
    await this.#sleep();
    const freqs = await this.#reportFrequencies();
    await this.#reportSelections();
    await this.#readTargets();
    this.#reportTargets();
    // 8. the receiver must show the requested frequency
    const shown = freqs[n];
    if (shown === null || Math.abs(shown * 1e6 - hz) > MEMORY_STEP_HZ) {
      throw Object.assign(new Error(`The receiver did not retune to ${this.#mhz(hz)}; it shows ${shown === null ? 'nothing readable' : this.#mhz(shown * 1e6)}.`), { status: 502 });
    }
  }

  /** Applies a property change, reads it back and reports the unit's value. */
  async set({ propertyId, channelIndex, value }) {
    const ch = this.model.channels[(channelIndex ?? 1) - 1];
    if (propertyId === 'channelName' || propertyId === 'frequency') {
      if (!ch) throw Object.assign(new Error(`no channel ${channelIndex}`), { status: 400 });
      const key = propertyId === 'channelName' ? ch.name : ch.frequency;
      const p = key ? this.byKey.get(key) : undefined;
      if (!p) throw Object.assign(new Error(`${this.model.name} has no ${propertyId === 'channelName' ? 'channel name' : 'channel frequency'} to set`), { status: 400 });
      if (p.a === 'r') throw Object.assign(new Error(`${propertyId} is read-only`), { status: 400 });
      if (propertyId === 'frequency' && this.memoryTuned) return this.#retune(channelIndex, ch, value);
      const v = propertyId === 'frequency' ? clampValue(p, Math.round(Number(value) * 1e6)) : clampValue(p, value);
      const back = await this.#writeOne(p, v, ch.index, true);
      if (propertyId === 'channelName') this.report('channelName', { channels: { [channelIndex]: back } });
      else this.report('frequency', { channels: { [channelIndex]: typeof back === 'number' ? Math.round(back / 1000) / 1000 : null } });
      return;
    }
    if (propertyId === RETUNE_PROPERTY && this.memoryTuned) {
      this.allowRetune = value === true || value === 'true' || value === 1;
      this.report(UNIT_KEY, { [RETUNE_PROPERTY]: this.allowRetune });
      return;
    }
    const entry = this.propsById.get(propertyId);
    if (!entry) throw Object.assign(new Error(`unknown property ${propertyId}`), { status: 400 });
    const { p } = entry;
    if (p.a === 'r') throw Object.assign(new Error(`${propertyId} is read-only`), { status: 400 });
    const raw = fromDisplay(p, value);
    if (entry.scope === 'channel') {
      if (this.channelCount > 1 && !ch) throw Object.assign(new Error(`no channel ${channelIndex}`), { status: 400 });
      const index = this.channelCount > 1 ? ch.index : 0;
      const back = await this.#writeOne(p, raw, index, true);
      this.report(SETTINGS_KEY, { channels: { [channelIndex ?? 1]: { [propertyId]: toDisplay(p, back) } } });
    } else {
      const back = await this.#writeOne(p, raw, entry.index);
      this.report(UNIT_KEY, { [propertyId]: toDisplay(p, back) });
    }
  }
}
