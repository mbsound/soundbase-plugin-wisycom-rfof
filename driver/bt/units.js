// The BFLT1 and BFLR1 units in Bluetooth range: which are there, and how one is connected.
//
//   seen()           the units whose model and serial number are known, for discovery
//   openStream()     waits until the unit is heard, checks it can be connected to, connects
//   establish()      pairs when needed and opens the Bluetooth connection on a Link over that stream
//   remember()       keeps the pairing once the unit has been opened
//
// A unit is known by the serial number it advertises, not by the name this computer gives its radio, so the
// same unit has the same id on every computer.

import { BleManager } from './ble.js';
import { decodeAdvert, firmwareSupported, MIN_FIRMWARE } from './advert.js';
import { PairingStore, establish as establishConnection, signatureValid } from './pairing.js';
import { modelById } from '../models.js';

/** A unit that has not advertised for this long is not connected to. */
export const FRESH_MS = 5000;
/** A unit that is not paired is connected to only when it is heard at least this strongly. */
export const NEAR_RSSI = -75;

/** How a Link talks over the Bluetooth stream. */
export const LINK_RULES = Object.freeze({
  // a request is sent up to five times, a second and a half apart
  timeoutMs: 1500, tries: 5,
  // the next acknowledgement ends the request under way, whatever its token; a "pending" answer is ignored
  anyAck: true, dropPending: true,
  // tokens count from 0 through 255
  byteTokens: true,
  // a request that is never answered ends the connection
  silentRequests: 1, silentMs: 0,
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export class BluetoothUnits {
  /**
   * @param {object} [o]
   * @param {number} [o.findMs]      how long opening a unit waits for it to be heard
   * @param {number} [o.approvalMs]  how long a first connection waits to be approved on the unit
   * @param {number} [o.listMs]      how long a unit stays listed after it was last heard
   * @param {number} [o.idleMs]      scanning stops when nothing has asked for units for this long
   */
  constructor({ manager = new BleManager(), store = new PairingStore(), findMs = 15000, approvalMs = 60000, listMs = 30000, idleMs = 15000,
    freshMs = FRESH_MS, keepAliveMs = undefined } = {}) {
    this.manager = manager;
    this.store = store;
    this.findMs = findMs;
    this.approvalMs = approvalMs;
    this.listMs = listMs;
    this.idleMs = idleMs;
    this.freshMs = freshMs;
    this.keepAliveMs = keepAliveMs;
    /** peripheral -> what its advertisements have said */
    this.units = new Map();
    this.wantedAt = 0;
    this.finding = 0;
    this.idleTimer = null;
    manager.on('adv', (a) => this.#heard(a));
    // a new worker knows no unit until it has heard it itself
    manager.on('down', () => { for (const u of this.units.values()) u.live = false; });
  }

  // ---------------------------------------------------------------- advertisements

  #heard({ peripheral, rssi, manufacturerData, at }) {
    const adv = decodeAdvert(manufacturerData);
    if (!adv) return;
    let u = this.units.get(peripheral);
    // a radio that now advertises another model is another unit
    if (!u || u.model !== adv.model) {
      u = { peripheral, model: adv.model, serial: null, name: null, firmware: null, token: null, connectable: false, at: 0, rssi: null, live: false };
      this.units.set(peripheral, u);
    }
    const serial = adv.payload === 0 ? adv.serial : u.serial;
    const pairing = serial ? this.store.get(serial) : null;
    if (pairing) {
      // a paired unit signs what it advertises: an advertisement that is not signed with its passcode is not
      // taken up, and the unit is no longer paired
      if (!signatureValid(pairing.pc, adv.signature)) {
        this.store.delete(serial);
        return;
      }
      u.connectable = true;
    } else {
      u.connectable = adv.pairingEnabled;
    }
    u.at = at;
    // heard by the worker that is running now, so that worker can connect to it
    u.live = true;
    u.rssi = rssi;
    u.token = adv.token;
    if (adv.payload === 0) {
      u.serial = adv.serial;
      u.name = adv.name;
      u.firmware = adv.firmware;
    }
  }

  #bySerial(serial) {
    let best = null;
    for (const u of this.units.values()) if (u.serial === serial && (!best || u.at > best.at)) best = u;
    return best;
  }

  // ---------------------------------------------------------------- discovery

  /**
   * Keeps scanning going and lists the units heard lately (or connected now) whose model and serial are known.
   * Never throws: with no Bluetooth the list is empty.
   */
  async seen() {
    this.wantedAt = Date.now();
    if (!this.manager.scanning) await this.manager.startScan();
    this.#watchIdle();
    const now = Date.now();
    const out = new Map();
    for (const u of this.units.values()) {
      if (!u.serial) continue;
      if (now - u.at > this.listMs && !this.manager.streams.has(u.peripheral)) continue;
      const known = out.get(u.serial);
      if (!known || u.at > known.at) out.set(u.serial, u);
    }
    return [...out.values()].map((u) => ({ serial: u.serial, model: u.model, name: u.name.trim() }));
  }

  /** Scanning stops by itself once nothing has asked for units for a while. */
  #watchIdle() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      if (this.finding > 0 || Date.now() - this.wantedAt < this.idleMs) return;
      clearInterval(this.idleTimer);
      this.idleTimer = null;
      this.rest();
    }, 1000);
    this.idleTimer.unref?.();
  }

  /** Stops scanning; with no unit connected the worker is stopped as well. */
  async rest() {
    clearInterval(this.idleTimer);
    this.idleTimer = null;
    if (!this.manager.running) return;
    if (this.manager.streams.size === 0) await this.manager.shutdown();
    else await this.manager.stopScan();
  }

  // ---------------------------------------------------------------- connecting

  /**
   * Resolves with a stream to the unit with this serial number. The unit has to be heard (within `findMs`),
   * be the model it was added as, run firmware that is supported, and accept a connection: a unit that is not
   * paired with this computer must have pairing switched on and be close by.
   */
  async openStream(serial, model) {
    const paired = this.store.has(serial);
    this.finding++;
    let u = null;
    let far = false;
    try {
      const until = Date.now() + this.findMs;
      for (;;) {
        if (!this.manager.scanning && !(await this.manager.startScan())) throw new Error(`${this.manager.why()}.`);
        u = this.#bySerial(serial);
        const fresh = u && u.live && Date.now() - u.at <= this.freshMs;
        far = !!fresh && !this.store.has(serial) && u.rssi !== null && u.rssi < NEAR_RSSI;
        if (fresh && !far) break;
        if (Date.now() >= until) {
          if (fresh && far) throw new Error(`${model.name} ${serial} is too far away to pair. Bring this computer closer to the unit, then try again.`);
          if (this.manager.state !== 'poweredOn') throw new Error(`${this.manager.why()}.`);
          throw new Error(`${model.name} ${serial} was not found over Bluetooth. Is it switched on and in range?`);
        }
        await delay(50);
      }
      if (u.model !== model.id) {
        throw new Error(`The unit with serial number ${serial} is a ${modelById(u.model)?.name ?? u.model}, not a ${model.name}.`);
      }
      if (!firmwareSupported(u.firmware)) {
        throw new Error(`${model.name} firmware ${u.firmware.text} is not supported over Bluetooth: ${MIN_FIRMWARE.major}.${MIN_FIRMWARE.minor}.${MIN_FIRMWARE.revision}-rc${MIN_FIRMWARE.rc} or later is needed.`);
      }
      if (!u.connectable) {
        throw new Error(paired
          ? `${model.name} ${serial} no longer accepts this computer. Switch pairing on at the unit, then connect again and approve the connection there.`
          : `Pairing is switched off on ${model.name} ${serial}. Switch it on at the unit, then try again.`);
      }
      let stream;
      try {
        stream = await this.manager.connect(u.peripheral);
      } catch (err) {
        throw new Error(`Could not connect to ${model.name} ${serial} over Bluetooth (${err.message}).`);
      }
      stream.serial = serial;
      // the token the unit advertised last before the connection
      stream.token = u.token;
      return stream;
    } finally {
      this.finding--;
      this.wantedAt = Date.now();
      this.#watchIdle();
    }
  }

  /**
   * Opens the Bluetooth connection on a Link whose stream came from openStream(): pairs when this computer is
   * not paired with the unit, sends the pairing value, then starts the stream's keep-alive. Done once per stream.
   */
  async establish(link, model) {
    const stream = link.socket;
    if (!stream || stream.destroyed) throw new Error(`not connected to ${link.host}`);
    if (stream.established) return;
    const serial = stream.serial;
    const name = `the ${model.name}`;
    let result;
    try {
      result = await establishConnection(link, { pairing: this.store.get(serial), token: stream.token, name, approvalMs: this.approvalMs });
    } catch (err) {
      if (err.forget) this.store.delete(serial);
      throw err;
    }
    stream.pairing = result.pairing;
    stream.established = true;
    await stream.keepAlive(this.keepAliveMs);
  }

  /**
   * Keeps the pairing of the unit behind this Link, once the unit has been opened. True when it is kept for
   * later runs as well: false with no folder to keep it in, or when it could not be written there.
   */
  remember(link) {
    const stream = link.socket;
    if (stream?.serial && stream.pairing) return this.store.set(stream.serial, stream.pairing);
    return this.store.persistent;
  }
}
