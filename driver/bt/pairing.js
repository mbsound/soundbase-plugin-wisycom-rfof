// Pairing with a BFLT1 or BFLR1 over its Bluetooth stream, and what is kept about a paired unit.
//
//   first connection   the controller asks for confirmation (group 6, command 0, no payload) and waits for the
//                      unit's answer, which arrives once the connection is approved on the unit: ten bytes and a
//                      four-byte passcode (little-endian). The pairing value is the hash of the ten bytes under
//                      the passcode.
//   every connection   the controller sends the pairing value (group 6, command 1, four bytes little-endian),
//                      combined with the token the unit last advertised when there is one, and the unit
//                      acknowledges it. Only then is the session opened.
//
// The passcode and the pairing value of each unit are kept in one small file in the plugin's private folder.
// They are never reported, logged or put into an error message.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { ResponseError } from '../link.js';
import { describeCode } from '../wire/frame.js';
import { SIGNATURE_CHECK } from './advert.js';

export const GROUP_BLUETOOTH = 6;
export const BLUETOOTH = Object.freeze({ CONFIRM: 0, CONNECTION: 1 });
const CODE_CLOSED = 9;
const CONFIRM_SIZE = 14;

/**
 * The hash of a run of input bits under a 32-bit passcode. Input bit i is combined (exclusive or) with passcode
 * bit ((start + i) mod 32) and the result is set in output bit (i mod hashSize); bits that land on the same
 * output bit are OR-ed together. `bit(i)` gives input bit i.
 */
function hash(pc, bit, start, inputSize, hashSize) {
  let result = 0;
  let k = start % 32;
  let j = 0;
  for (let i = 0; i < inputSize; i++) {
    const b = bit(i) ^ ((pc >>> k) & 1);
    result |= b << (j & 31);
    if (++j === hashSize) j = 0;
    if (++k === 32) k = 0;
  }
  return result >>> 0;
}

/** The hash of a byte string: bytes in order, each from its least significant bit, into 32 bits. */
export function hashBytes(pc, bytes) {
  return hash(pc >>> 0, (i) => (bytes[i >> 3] >> (i & 7)) & 1, 0, bytes.length * 8, 32);
}

/** The hash of a 16-bit token, taken as a 32-bit number. */
export function hashToken(pc, token) {
  const data = token & 0xffff;
  return hash(pc >>> 0, (i) => (data >>> i) & 1, 0, 32, 32);
}

/** True when an advertisement's signature byte is the one a unit with this passcode sends. */
export function signatureValid(pc, signature) {
  return hash(pc >>> 0, (i) => (signature >> i) & 1, 0, 8, 8) === SIGNATURE_CHECK;
}

/** The pairing answer: ten bytes, then the passcode. Returns the passcode and the pairing value, or null. */
export function decodeConfirm(p) {
  if (!p || p.length < CONFIRM_SIZE) return null;
  const pc = p.readUInt32LE(10);
  return { pc, hash: hashBytes(pc, p.subarray(0, 10)) };
}

/** The value sent to open a connection to a paired unit. */
export const connectionValue = (pairing, token) => (token === null || token === undefined ? pairing.hash >>> 0 : hashToken(pairing.hash, token));

// ---------------------------------------------------------------- what is kept

const FILE = 'bluetooth-units.json';

/**
 * The paired units, by serial number: { pc, hash }. With a folder they are kept in a file there; without one
 * they last only as long as the plugin runs.
 */
export class PairingStore {
  constructor(dir = process.env.SB_PLUGIN_DATA_DIR) {
    this.dir = typeof dir === 'string' && dir ? dir : null;
    this.units = new Map();
    this.loaded = false;
  }

  get persistent() { return this.dir !== null; }

  #load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.dir) return;
    try {
      const saved = JSON.parse(readFileSync(join(this.dir, FILE), 'utf8'));
      for (const [serial, u] of Object.entries(saved?.units ?? {})) {
        if (Number.isInteger(u?.pc) && Number.isInteger(u?.hash)) this.units.set(serial, { pc: u.pc >>> 0, hash: u.hash >>> 0 });
      }
    } catch {
      // no file yet, or one that cannot be read: nothing is paired
    }
  }

  /** Writes the file. True when it was written; false with no folder, or when the folder cannot be written to. */
  #save() {
    if (!this.dir) return false;
    try {
      mkdirSync(this.dir, { recursive: true });
      const path = join(this.dir, FILE);
      writeFileSync(`${path}.tmp`, JSON.stringify({ version: 1, units: Object.fromEntries(this.units) }, null, 2) + '\n', { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
      return true;
    } catch {
      // the pairing still holds for this run
      return false;
    }
  }

  get(serial) { this.#load(); return this.units.get(serial) ?? null; }
  has(serial) { return this.get(serial) !== null; }

  /** Keeps a unit's pairing. True when it was written to the file, false when it lasts for this run only. */
  set(serial, { pc, hash: value }) {
    this.#load();
    this.units.set(serial, { pc: pc >>> 0, hash: value >>> 0 });
    return this.#save();
  }

  delete(serial) {
    this.#load();
    if (this.units.delete(serial)) this.#save();
  }
}

// ---------------------------------------------------------------- the exchange

/**
 * Waits for the first message of this group and command without an error code (with `refusals`, also for an
 * acknowledgement that carries one). `answer` resolves with it, with null after `ms`, or with undefined when the
 * connection is lost or closed; `cancel()` stops waiting.
 */
function waitFor(link, cmd, ms, refusals = false) {
  let done;
  const stream = link.socket;
  const answer = new Promise((resolve) => {
    done = (m) => {
      clearTimeout(timer);
      link.off('unsolicited', seen);
      link.off('event', seen);
      link.off('lost', lost);
      stream?.off?.('close', lost);
      resolve(m);
    };
    const seen = (m) => {
      if (m.protocol === 'netv21' && m.group === GROUP_BLUETOOTH && m.cmd === cmd && (m.code === 0 || (refusals && m.isAck))) done(m);
    };
    const lost = () => done(undefined);
    const timer = setTimeout(() => done(null), ms);
    link.on('unsolicited', seen);
    link.on('event', seen);
    link.on('lost', lost);
    // a connection closed from this side is not reported as lost: the stream itself says when it has gone
    stream?.on?.('close', lost);
  });
  return { answer, cancel: () => done(null) };
}

/**
 * Makes the connection usable: pairs first when the unit is not paired (`pairing` null), then sends the pairing
 * value. Resolves with { pairing, first } once the unit has acknowledged it. `name` is what the unit is called
 * in messages; `token` is the token it last advertised (null: none).
 *
 * Errors carry `forget: true` when the unit refused a pairing it was given before.
 */
export async function establish(link, { pairing = null, token = null, name = 'the unit', approvalMs = 60000, acceptMs = 7500 } = {}) {
  const first = !pairing;
  if (first) {
    const waiting = waitFor(link, BLUETOOTH.CONFIRM, approvalMs);
    try {
      link.post(0, GROUP_BLUETOOTH, BLUETOOTH.CONFIRM, null);
    } catch (err) {
      waiting.cancel();
      throw err;
    }
    const m = await waiting.answer;
    if (m === undefined) throw new Error(`The Bluetooth connection to ${name} was lost while waiting for approval`);
    if (!m) throw new Error(`Approve the connection on ${name}, then try again`);
    pairing = decodeConfirm(m.payload);
    if (!pairing) throw new Error(`${name} answered the pairing request with too few bytes`);
  }
  const value = Buffer.alloc(4);
  value.writeUInt32LE(connectionValue(pairing, token));
  const accepted = waitFor(link, BLUETOOTH.CONNECTION, acceptMs, true);
  let answered;
  let refusal = null;
  try {
    answered = await link.netv21(0, GROUP_BLUETOOTH, BLUETOOTH.CONNECTION, value);
  } catch (err) {
    accepted.cancel();
    if (!(err instanceof ResponseError)) throw new Error(`${name} did not answer the Bluetooth connection request`);
    refusal = err.code;
  }
  if (refusal === null && answered === null) {
    // the request was ended by an acknowledgement to something else: the unit's own answer is still awaited,
    // and counts the same whether it accepts or refuses
    const m = await accepted.answer;
    if (!m) throw new Error(`${name} did not accept the Bluetooth connection`);
    if (m.code !== 0) refusal = m.code;
  } else accepted.cancel();
  if (refusal !== null) {
    if (refusal === CODE_CLOSED && !first) {
      throw Object.assign(new Error(`${name} no longer accepts this computer. Connect again and approve the connection on the unit`), { forget: true });
    }
    throw new Error(`${name} refused the Bluetooth connection (${describeCode(refusal)})`);
  }
  return { pairing, first };
}
