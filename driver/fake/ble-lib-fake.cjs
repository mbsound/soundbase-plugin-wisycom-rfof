'use strict';
// A stand-in for the Bluetooth library, for tests: it has the part of the library's surface the Bluetooth
// worker uses, and behind it stand-in BFLT1 / BFLR1 units that advertise and answer like a unit.
//
// The worker loads it when WISYCOM_BLE_LIB names this file. It is told what to be, and reports what is done
// to it, over a TCP connection to 127.0.0.1:WISYCOM_BLE_FAKE_PORT (see ble-fake.js), one JSON object per line:
//
//   in   { config: { state, notifyChunk, units: [...], others: [...] } }     once, first
//        { cmd: 'approve' | 'drop' | 'set' | 'state' | 'hang' | 'exit' | 'abort' | 'silence', ... }
//   out  { log: { what, ... } }    every call the worker makes: scan, stopScan, connect, services,
//                                  characteristics, write, subscribe, disconnect

const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');

const SERVICE = '331a36f5245945ea9d956142f0c4b307';
const MODE = '75a9f022af034e41b4bc9de90a47d50b';
const TO_UNIT = 'a9da60400823499594ec9ce41ca28833';
const FROM_UNIT = 'a73e9a10628f4494a09912efaf72258f';

const lib = new EventEmitter();
lib.state = 'unknown';
module.exports = lib;

const control = net.createConnection({ host: '127.0.0.1', port: Number(process.env.WISYCOM_BLE_FAKE_PORT) });
control.on('error', () => process.exit(4));
control.on('close', () => process.exit(0));
const log = (what, more = {}) => { control.write(JSON.stringify({ log: { what, ...more } }) + '\n'); };

const units = new Map(); // id -> stand-in
let others = [];
let scanning = false;
let silent = false;
let notifyChunk = 20;

class Characteristic extends EventEmitter {
  constructor(uuid, owner) { super(); this.uuid = uuid; this.owner = owner; }
  async writeAsync(data, withoutResponse) {
    if (silent) return new Promise(() => {});
    log('write', { id: this.owner.id, characteristic: this.uuid, hex: Buffer.from(data).toString('hex'), withoutResponse });
    if (this.uuid === TO_UNIT) this.owner.toUnit(Buffer.from(data));
  }
  async subscribeAsync() { log('subscribe', { id: this.owner.id, characteristic: this.uuid }); this.owner.subscribed = true; }
}

class Peripheral extends EventEmitter {
  constructor(u, make) {
    super();
    this.u = u;
    this.id = u.id;
    this.state = 'disconnected';
    this.mtu = null;
    this.rssi = u.rssi ?? -50;
    this.subscribed = false;
    this.advertisement = { localName: '', serviceUuids: u.serviceUuids ?? [], manufacturerData: Buffer.alloc(0) };
    this.next = 0;
    this.make = make;
    this.sock = null;
    this.characteristics = [new Characteristic(MODE, this), new Characteristic(TO_UNIT, this), new Characteristic(FROM_UNIT, this)];
  }

  /** The next advertisement: identity and status in turn. */
  advertise() {
    const u = this.u;
    const payload = u.payloads ? u.payloads[this.next++ % u.payloads.length] : this.next++ % 2;
    this.rssi = u.rssi ?? -50;
    this.advertisement.manufacturerData = this.make.encodeAdvert({
      model: u.model, payload, name: u.name, firmware: u.firmware, serial: u.serial, token: u.token ?? 0,
      pairingEnabled: u.pairingEnabled !== false, signature: this.make.signatureFor(u.signs ?? u.passcode ?? 0),
      linkOn: true, rfMode: 1, supplyVolts: 12, opticalPower: 4, counter: this.next & 31,
    });
    lib.emit('discover', this);
  }

  async connectAsync() {
    log('connect', { id: this.id });
    if (this.u.neverConnects) return new Promise(() => {});
    this.state = 'connected';
    this.subscribed = false;
    const tx = this.characteristics[2];
    // what the unit sends arrives in pieces, as notifications do
    const sock = { write: (bytes) => {
      if (!this.subscribed || this.state !== 'connected') return;
      for (let at = 0; at < bytes.length; at += notifyChunk) {
        const piece = Buffer.from(bytes.subarray(at, at + notifyChunk));
        setImmediate(() => tx.emit('data', piece, true));
      }
    } };
    this.sock = sock;
    this.detach = this.unit.attach(sock);
  }

  toUnit(bytes) { if (this.sock) this.unit.receive(this.sock, bytes); }

  async discoverServicesAsync() {
    log('services', { id: this.id });
    const owner = this;
    const stream = { uuid: this.u.noService ? '1800' : SERVICE, async discoverCharacteristicsAsync() { log('characteristics', { id: owner.id }); return owner.characteristics; } };
    return [{ uuid: '180a', async discoverCharacteristicsAsync() { return []; } }, stream];
  }

  #gone() {
    if (this.state === 'disconnected') return;
    this.state = 'disconnected';
    this.detach?.();
    this.sock = null;
    for (const c of this.characteristics) c.removeAllListeners('data');
    this.emit('disconnect', 'gone');
  }

  async disconnectAsync() { log('disconnect', { id: this.id }); this.#gone(); }
  disconnect() { log('disconnect', { id: this.id }); this.#gone(); }
  cancelConnect() { log('cancelConnect', { id: this.id }); }
  /** The unit goes away by itself. */
  drop() { this.#gone(); }
}

let timers = [];
function schedule() {
  for (const t of timers) clearInterval(t);
  timers = [];
  if (!scanning) return;
  for (const p of units.values()) {
    if (p.u.advertises === false) continue;
    timers.push(setInterval(() => { if (p.state === 'disconnected' || p.u.advertisesConnected) p.advertise(); }, p.u.advEveryMs ?? 30));
  }
  for (const o of others) {
    const p = { id: o.id, rssi: -40, state: 'disconnected', advertisement: { localName: o.localName ?? '', serviceUuids: o.serviceUuids ?? [], manufacturerData: o.manufacturerData ? Buffer.from(o.manufacturerData, 'hex') : undefined } };
    timers.push(setInterval(() => lib.emit('discover', p), o.advEveryMs ?? 30));
  }
}

lib.startScanningAsync = async (serviceUuids, allowDuplicates) => {
  log('scan', { serviceUuids, allowDuplicates });
  scanning = true;
  schedule();
};
lib.stopScanningAsync = async () => {
  log('stopScan');
  scanning = false;
  schedule();
};

async function configure(config) {
  const here = (f) => pathToFileURL(path.join(__dirname, f)).href;
  const make = await import(here('bfl1-advert.js'));
  const { createBfl1Unit } = await import(here('bfl1-fake.js'));
  notifyChunk = config.notifyChunk ?? 20;
  others = config.others ?? [];
  for (const u of config.units ?? []) {
    const p = new Peripheral(u, make);
    p.unit = createBfl1Unit({
      model: u.model, statusEveryMs: u.statusEveryMs ?? 50, echoToken: false, state: u.state ?? {},
      pairing: { serial: Buffer.from(u.pairingBytes ?? '00112233445566778899', 'hex'), get passcode() { return u.passcode ?? 0; }, approve: u.approve ?? 'auto', token: () => u.token ?? null },
    });
    units.set(u.id, p);
  }
  lib.state = config.state ?? 'poweredOn';
  lib.emit('stateChange', lib.state);
}

const commands = {
  approve: (m) => units.get(m.id)?.unit.approve(),
  drop: (m) => units.get(m.id)?.drop(),
  set: (m) => { const p = units.get(m.id); if (p) Object.assign(p.u, m.values); schedule(); },
  state: (m) => { lib.state = m.state; lib.emit('stateChange', m.state); },
  // a library call that never returns: the process stops answering
  hang: () => { for (;;) { /* stuck */ } },
  // library calls that never finish, with the process still alive
  silence: () => { silent = true; },
  exit: (m) => process.exit(m.code ?? 1),
  abort: () => process.abort(),
};

let buffered = '';
control.setEncoding('utf8');
control.on('data', (chunk) => {
  buffered += chunk;
  let at;
  while ((at = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.config) configure(m.config).catch((err) => { log('error', { message: String(err.message) }); });
    else if (m.cmd) { commands[m.cmd]?.(m); log('did', { cmd: m.cmd }); }
  }
});
