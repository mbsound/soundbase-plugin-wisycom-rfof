// The MATF's alarms: the unit and each of its boards keep a list of alarms, each known by a type, a code and an
// index. This reads them (every type's state when the unit is opened, the queue of a board whose status says
// errors are pending), lists them in words, and resets them on request.
//
// A state byte is [bit 0 enabled, bit 1 active, the rest a count]; a time stamp of four bytes follows it.
// The state reply of one type is [type] then [code, index, state, time] for each alarm; a queue reply is
// [type, code, index, state, time] for each.

import { createRequire } from 'node:module';
import { GROUP } from '../wire/netv21.js';

const TABLE = createRequire(import.meta.url)('./tables/matf-alarms.json');

export const ALARM = Object.freeze({ VERSION: 0, STATE: 2, QUEUE: 3, RESET: 6 });
export const ALARM_GROUP = { id: 'alarms', label: 'Alarms', collapsed: true };
/** The addresses alarms are kept at: the unit, its connection board, the eight input boards, the two outputs. */
export const ALARM_ADDRESS = Object.freeze({ MAIN: 0, CONNECTION: 1, INPUT_1: 2, OUTPUT_A: 10, OUTPUT_B: 11 });

const NONE = 'None';
const STAMP = TABLE.timeStamp ? 4 : 0;
const known = new Map(TABLE.alarms.map((a) => [`${a.t}:${a.c}`, a]));

/** Where an alarm's address is, in words. */
export function alarmPlace(addr) {
  if (addr === ALARM_ADDRESS.MAIN) return 'Main';
  if (addr === ALARM_ADDRESS.CONNECTION) return 'Connection board';
  if (addr >= ALARM_ADDRESS.INPUT_1 && addr < ALARM_ADDRESS.OUTPUT_A) return `Input ${addr - ALARM_ADDRESS.INPUT_1 + 1}`;
  if (addr === ALARM_ADDRESS.OUTPUT_A) return 'Output A';
  if (addr === ALARM_ADDRESS.OUTPUT_B) return 'Output B';
  return `Board ${addr}`;
}

const stateOf = (b) => ({ enabled: (b & 1) === 1, active: (b & 2) === 2, count: b >> 2 });

/** The alarms in a reply: `withType` for a queue reply, where each alarm carries its own type. */
export function decodeAlarms(p, withType) {
  const out = [];
  if (!p || !p.length) return out;
  let o = 0, type = null;
  if (!withType) type = p[o++];
  const size = (withType ? 1 : 0) + 3 + STAMP;
  while (p.length - o >= size) {
    if (withType) type = p[o++];
    const code = p[o++], index = p[o++], state = stateOf(p[o++]);
    o += STAMP;
    out.push({ type, code, index, ...state });
  }
  return out;
}

/** An alarm in words: where it is, what it is, and whether it is still active. */
export function alarmText(a) {
  const d = known.get(`${a.type}:${a.code}`);
  const what = d ? d.text : `Alarm ${a.type}.${a.code}`;
  const which = d?.index?.[a.index];
  return `${alarmPlace(a.addr)}: ${what}${which ? ` (${which})` : ''}${a.active ? '' : ' - no longer active'}`;
}

export class MatfAlarms {
  /**
   * @param {object} o
   * @param {object} o.link
   * @param {(key: string, value: object) => void} o.report
   * @param {string} o.unitKey
   * @param {() => number[]} o.addresses  the addresses that have alarms to read: the unit and the boards fitted
   */
  constructor({ link, report, unitKey, addresses, queueEveryMs = 2000 }) {
    this.link = link;
    this.out = report;
    this.unitKey = unitKey;
    this.addresses = addresses;
    this.queueEveryMs = queueEveryMs;
    this.entries = new Map(); // "addr:type:code:index" -> alarm
    this.lastQueue = new Map(); // addr -> when its queue was last read
  }

  properties() {
    const dev = (id, label, access, value) => ({ id, label, group: ALARM_GROUP.id, scope: 'device', access, stateBinding: { key: this.unitKey, path: [id] }, value });
    return [
      dev('alarmList', 'Alarms', 'readOnly', { type: 'string' }),
      dev('alarmCount', 'Alarms listed', 'readOnly', { type: 'number' }),
      dev('alarmReset', 'Reset alarms', 'readWrite', { type: 'boolean' }),
    ];
  }

  handles(propertyId) { return propertyId === 'alarmReset'; }

  list() { return [...this.entries.values()]; }

  #cmd(addr, cmd, payload = null) {
    return this.link.netv21(addr, GROUP.ALARM, cmd, payload, { tries: 1, timeoutMs: 500 });
  }

  #keep(addr, a) {
    const key = `${addr}:${a.type}:${a.code}:${a.index}`;
    // an alarm is listed while it is active, or has been counted
    if (a.active || a.count > 0) this.entries.set(key, { addr, ...a });
    else this.entries.delete(key);
  }

  #publish() {
    const all = this.list().sort((a, b) => a.addr - b.addr || a.type - b.type || a.code - b.code || a.index - b.index);
    this.out(this.unitKey, { alarmList: all.length ? all.map(alarmText).join('; ') : NONE, alarmCount: all.length, alarmReset: false });
  }

  /** One type's alarms at one address: what was listed for them before is replaced by the reply. */
  async #readState(addr, type) {
    const found = decodeAlarms(await this.#cmd(addr, ALARM.STATE, Buffer.from([type])), false);
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${addr}:${type}:`)) this.entries.delete(key);
    for (const a of found) this.#keep(addr, { ...a, type });
  }

  /** Every type's alarms of the unit and of each board fitted. A board that does not answer is left as it was. */
  async refresh() {
    await this.#cmd(ALARM_ADDRESS.MAIN, ALARM.VERSION).catch(() => {});
    for (const addr of this.addresses()) {
      try {
        for (const type of TABLE.types) await this.#readState(addr, type);
      } catch {
        // no answer from this board: the next refresh asks again
      }
    }
    this.#publish();
  }

  /** The alarm queue of each address whose status says errors are pending. */
  async readPending(addresses) {
    let changed = false;
    for (const addr of addresses) {
      if (Date.now() - (this.lastQueue.get(addr) ?? 0) < this.queueEveryMs) continue;
      this.lastQueue.set(addr, Date.now());
      try {
        for (const a of decodeAlarms(await this.#cmd(addr, ALARM.QUEUE), true)) { this.#keep(addr, a); changed = true; }
      } catch {
        // a missed read; the status asks again
      }
    }
    if (changed) this.#publish();
  }

  /** Resets every alarm listed, each at its own address, then reads again what was reset. */
  async set({ value }) {
    if (value !== true) { this.#publish(); return; }
    const again = new Map(); // "addr:type" -> [addr, type]
    for (const a of this.list()) {
      await this.#cmd(a.addr, ALARM.RESET, Buffer.from([a.type, a.code, a.index]));
      again.set(`${a.addr}:${a.type}`, [a.addr, a.type]);
    }
    for (const [addr, type] of again.values()) await this.#readState(addr, type).catch(() => {});
    this.#publish();
  }
}
