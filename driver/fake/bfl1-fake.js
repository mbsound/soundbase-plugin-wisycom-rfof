// A stand-in BFLT1 or BFLR1 fiber link for tests and the simulator. It answers the session, identity and
// configuration requests and the settings, sends status reports by itself while they are switched on, and
// keeps a list of waiting events.
//
//   const unit = await startBfl1Fake({ model: 'bflt1' });
//   unit.port            // TCP port to connect to
//   unit.state           // name, mode, gain, boostOn, linkOn, filters, filterId, laserPower, the readings, the light colours
//   unit.raise(1)        // an event waits; the next status report says so
//   unit.sendStatus()    // one status report now
//   refuse: [201]        // settings whose write is answered with an error
//   saveCode: 10         // the response code a save of one setting is answered with (saveAllCode: of everything)
//   plainWrites: true    // a write is acknowledged with nothing in the answer, and raises no event
//   unit.log             // every request: { dst, group, cmd, payload }
//   await unit.close()
//
// The same unit without a TCP port, for a connection of another kind (a Bluetooth stream):
//
//   const unit = createBfl1Unit({ model: 'bflt1', pairing: { serial: Buffer.alloc(10, 7), passcode: 0x1234 } });
//   const detach = unit.attach({ write(bytes) { ... } });   // what the unit sends goes to write()
//   unit.receive(sock, bytes)                               // bytes sent to the unit
//
// What a real unit puts in the answer to a write, which events it raises after one, and how a tunable filter's
// range follows its frequency are this stand-in's own: by default it answers a write with the value as stored and
// raises an event for a changed name, gain, mode, filter or frequency. `plainWrites` is the other way round.
//
// With `pairing`, the unit answers the Bluetooth pairing commands (group 6) and, as this stand-in is made,
// refuses everything else as "closed" until a connection has been accepted (what a real unit checks in the
// connection command is its own business; this one takes the pairing value combined with its token):
//   pairing.approve      'auto' (default) answers a pairing request at once; 'manual' waits for unit.approve()
//   pairing.token        () => the token the unit is advertising now (null: none)
//   echoToken: false     answers carry token 0 instead of the request's

import net from 'node:net';
import * as slip from '../wire/slip.js';
import * as netv21 from '../wire/netv21.js';

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };

const FILTERS = [
  // flags: 1 valid, 2 visible, 4 tunable, 8 SAW
  { flags: 3, name: 'F1', min: 470, max: 550 },
  { flags: 3, name: 'F2', min: 550, max: 630 },
  { flags: 1, name: 'F3', min: 630, max: 710 }, // valid but not visible
  { flags: 7, name: 'TUNE', min: 580, max: 620 },
];

/** The configuration reply: RF ranges in Hz, then optical ranges in nm. */
export function bfl1Config({ ranges = [[470_000_000, 800_000_000]], optical = [[1310, 1310]] } = {}) {
  return Buffer.concat([
    Buffer.alloc(6), Buffer.from([ranges.length]), ...ranges.flatMap(([a, b]) => [u32(a), u32(b)]),
    Buffer.from([optical.length]), ...optical.flatMap(([a, b]) => [u16(a), u16(b)]),
  ]);
}

/** A filter record as answered to a read at the filter's index. */
export function bfl1FilterRecord(index, f) {
  const name = Buffer.alloc(10);
  Buffer.from(String(f.name ?? '').slice(0, 10), 'latin1').copy(name);
  return Buffer.concat([u16(index), u16(305), Buffer.from([f.flags]), name, u16(f.min), u16(f.max)]);
}

/** A status report: 26 bytes from a transmitter, 22 from a receiver. */
export function bfl1Status({ transmitter = true, panelLocked = false, events = false, leftLed = 0, rightLed = 0, linkOn = false, boostOn = false,
  antennaVolts = 0, laserCurrent = 0, rfDetector = 0, antennaCurrent = 0, supplyVolts = 0, photodiode = 0 } = {}) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE((panelLocked ? 2 : 0) | (events ? 4 : 0), 0);
  head[2] = (rightLed & 7) | ((leftLed & 7) << 3);
  head.writeUInt16LE((linkOn ? 1 : 0) | (boostOn ? 2 : 0), 4);
  const readings = transmitter ? [antennaVolts, laserCurrent, rfDetector, antennaCurrent, supplyVolts] : [antennaVolts, photodiode, supplyVolts, antennaCurrent];
  return Buffer.concat([head, ...readings.map(u32)]);
}

/** Thirty-two bits: bit i of the result is input bit i, or-ed over the input, each combined with passcode bit (i mod 32). */
function mix(passcode, bit, count) {
  let out = 0;
  for (let i = 0; i < count; i++) out |= (bit(i) ^ ((passcode >>> (i % 32)) & 1)) << (i % 32);
  return out >>> 0;
}

export function createBfl1Unit({ model = 'bflt1', name = null, statusEveryMs = 100, statusFlags = 0,
  filters = FILTERS, config = {}, openCode = 0, refuse = [], saveCode = 0, saveAllCode = 0, plainWrites = false,
  state: initial = {}, pairing = null, echoToken = true } = {}) {
  const transmitter = model === 'bflt1';
  const state = {
    name: transmitter ? 'FIBER TX' : 'FIBER RX', mode: 1, gain: 0, boostOn: false, linkOn: true,
    filters: transmitter ? filters.map((f) => ({ ...f })) : [], filterId: 0, tuneFreq: 600, laserPower: 40,
    leftLed: null, rightLed: null, panelLocked: false,
    antennaVolts: 0, laserCurrent: 300, rfDetector: 1200, antennaCurrent: 0, supplyVolts: 12000, photodiode: 800,
    statusOn: false, statusPeriod: null, saved: [], savedAll: 0,
    ...initial,
  };
  const idName = name ?? (transmitter ? 'BFLT1' : 'BFLR1');
  const sockets = new Set();
  const log = [];
  const waiting = [];
  let timer = null;
  // pairing: who waits for approval, and which connections have been accepted
  const asking = [];
  const accepted = new WeakSet();
  const pairingValue = () => mix(pairing.passcode, (i) => (pairing.serial[i >> 3] >> (i & 7)) & 1, 80);

  const status = () => bfl1Status({
    transmitter, ...state, events: waiting.length > 0,
    // a light follows its function unless a colour is set for it
    leftLed: state.leftLed ?? (state.linkOn ? 2 : 0), rightLed: state.rightLed ?? (state.boostOn ? 2 : 0),
  });

  function sendStatus() {
    const m = netv21.build({ src: 0, dst: netv21.PC_ADDRESS, token: 0, status: statusFlags, group: netv21.GROUP.SYSTEM, cmd: netv21.SYSTEM.STATUS_EXT, payload: status() });
    for (const s of sockets) s.write(slip.encode(m));
  }

  function setStatus(on) {
    clearInterval(timer);
    timer = null;
    state.statusOn = on;
    if (on && statusEveryMs) {
      timer = setInterval(sendStatus, statusEveryMs);
      timer.unref?.();
    }
  }

  /** The value bytes of a setting, or null for one this unit does not have. */
  function valueOf(id, index) {
    switch (id) {
      case 0: return Buffer.from(state.name, 'latin1');
      case 200: return Buffer.from([state.boostOn ? 1 : 0]);
      case 201: { const b = Buffer.alloc(1); b.writeInt8(state.gain); return b; }
      case 202: return Buffer.from([state.mode]);
      default: break;
    }
    if (!transmitter) return null;
    switch (id) {
      case 300: return Buffer.from([state.filterId]);
      case 302: return u16(state.tuneFreq);
      case 303: return Buffer.from([state.linkOn ? 1 : 0]);
      case 304: return Buffer.from([state.filters.length]);
      case 305: return state.filters[index] ? bfl1FilterRecord(index, state.filters[index]).subarray(4) : null;
      case 306: return u16(state.laserPower);
      default: return null;
    }
  }

  /** Stores a written value; returns a response code. */
  function store(id, v) {
    const raise = (code) => { if (!plainWrites && !waiting.includes(code)) waiting.push(code); };
    switch (id) {
      case 0: {
        const end = v.indexOf(0);
        state.name = v.subarray(0, end < 0 ? v.length : end).toString('latin1');
        raise(1);
        return 0;
      }
      case 200: state.boostOn = v[0] > 0; return 0;
      case 201: state.gain = v.readInt8(0); raise(1); return 0;
      case 202: state.mode = v[0]; raise(1); return 0;
      default: break;
    }
    if (!transmitter) return 8;
    switch (id) {
      case 300: state.filterId = v[0]; raise(2); return 0;
      case 302: {
        state.tuneFreq = v.readUInt16LE(0);
        // the tunable filter moves to 20 MHz either side of the frequency
        const f = state.filters.find((x) => x.flags & 4);
        if (f) { f.min = state.tuneFreq - 20; f.max = state.tuneFreq + 20; }
        raise(2);
        return 0;
      }
      case 303: state.linkOn = v[0] > 0; return 0;
      case 304: case 305: case 306: return 14;
      default: return 8;
    }
  }

  function reply(sock, req, payload = Buffer.alloc(0), code = 0) {
    const m = netv21.build({ src: req.dst, dst: req.src, token: echoToken ? req.token : 0, status: 0x40 | code, group: req.group, cmd: req.cmd, payload });
    sock.write(slip.encode(m));
  }

  /** Answers every waiting pairing request: ten bytes of the unit's own, then its passcode. */
  function approve() {
    const p = Buffer.alloc(14);
    Buffer.from(pairing.serial).copy(p, 0, 0, 10);
    p.writeUInt32LE(pairing.passcode >>> 0, 10);
    for (const { sock, req } of asking.splice(0)) reply(sock, req, p);
  }

  function handle(sock, raw) {
    const req = netv21.parse(raw);
    if (!req) return;
    log.push({ dst: req.dst, group: req.group, cmd: req.cmd, payload: Buffer.from(req.payload) });
    const { GROUP, SYSTEM } = netv21;
    if (pairing) {
      if (req.group === 6 && req.cmd === 0) {
        asking.push({ sock, req });
        if ((pairing.approve ?? 'auto') === 'auto') approve();
        return undefined;
      }
      if (req.group === 6 && req.cmd === 1) {
        const token = pairing.token?.() ?? null;
        const want = token === null ? pairingValue() : (pairingValue() ^ (token & 0xffff)) >>> 0;
        if (req.payload.length === 4 && req.payload.readUInt32LE(0) === want) {
          accepted.add(sock);
          return reply(sock, req);
        }
        return reply(sock, req, Buffer.alloc(0), 9);
      }
      if (!accepted.has(sock)) return reply(sock, req, Buffer.alloc(0), 9);
    }
    if (req.group === GROUP.SYSTEM) {
      switch (req.cmd) {
        case SYSTEM.OPEN: return reply(sock, req, Buffer.alloc(0), openCode);
        case SYSTEM.CLOSE: setStatus(false); return reply(sock, req);
        case SYSTEM.ID: {
          const p = Buffer.alloc(12, 0);
          Buffer.from(idName.slice(0, 6), 'latin1').copy(p);
          p[7] = 0x41; p[8] = 1; p[9] = 2;
          Buffer.from('EU', 'latin1').copy(p, 10);
          return reply(sock, req, p);
        }
        case SYSTEM.SERIAL: return reply(sock, req, Buffer.from(transmitter ? '24150001' : '24150002', 'latin1'));
        case SYSTEM.PRODUCT_NAME: return reply(sock, req, Buffer.from(idName, 'latin1'));
        // [rc, revision, minor, major]; rc 255 = release
        case SYSTEM.APP_VERSION: return reply(sock, req, Buffer.from([0xff, 0, 2, 1]));
        case SYSTEM.BOOT_VERSION: return reply(sock, req, Buffer.from([0xff, 0, 0, 1]));
        case SYSTEM.CONFIG: return reply(sock, req, bfl1Config(config));
        case SYSTEM.EVENT: return reply(sock, req, Buffer.from(waiting.splice(0)));
        default: return reply(sock, req, Buffer.alloc(0), 6);
      }
    }
    if (req.group === GROUP.CONTROL) {
      if (req.cmd === 0 && req.payload.length >= 3) {
        state.statusPeriod = req.payload.readUInt16LE(1);
        setStatus(req.payload[0] !== 0);
        return reply(sock, req);
      }
      if (req.cmd === 2 && req.payload.length === 2) {
        if (saveCode) return reply(sock, req, Buffer.alloc(0), saveCode);
        state.saved.push(req.payload.readUInt16LE(0));
        return reply(sock, req);
      }
      if (req.cmd === 3) {
        if (saveAllCode) return reply(sock, req, Buffer.alloc(0), saveAllCode);
        state.savedAll += 1;
        return reply(sock, req);
      }
      return reply(sock, req, Buffer.alloc(0), 6);
    }
    if (req.group === GROUP.DATA_LIST && req.cmd === netv21.DATA_LIST.DATA && req.payload.length >= 4) {
      const index = req.payload.readUInt16LE(0), id = req.payload.readUInt16LE(2);
      if (req.payload.length > 4) {
        const code = refuse.includes(id) ? 16 : store(id, req.payload.subarray(4));
        if (code) return reply(sock, req, Buffer.alloc(0), code);
        if (plainWrites) return reply(sock, req);
      }
      const v = valueOf(id, index);
      if (!v) return reply(sock, req, Buffer.alloc(0), 8);
      return reply(sock, req, Buffer.concat([req.payload.subarray(0, 4), v]));
    }
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  /** Takes a connection: what the unit sends goes to sock.write(). Returns a function that lets it go. */
  function attach(sock) {
    sockets.add(sock);
    const dec = new slip.Decoder((m) => handle(sock, m));
    sock.receive = (bytes) => dec.push(bytes);
    return () => { sockets.delete(sock); };
  }

  return {
    log,
    state,
    attach,
    /** Bytes sent to the unit over an attached connection. */
    receive: (sock, bytes) => sock.receive?.(bytes),
    sendStatus,
    approve,
    /** The pairing requests waiting to be approved. */
    get asking() { return asking.length; },
    /** Stops the status reports without being asked to, as a unit that has gone quiet. */
    quiet: () => { clearInterval(timer); timer = null; },
    raise: (code) => { waiting.push(code); },
    stop: () => { clearInterval(timer); timer = null; },
  };
}

export async function startBfl1Fake({ host = '127.0.0.1', port = 0, ...options } = {}) {
  const unit = createBfl1Unit(options);
  const open = new Set();
  const server = net.createServer((sock) => {
    open.add(sock);
    const detach = unit.attach(sock);
    sock.on('data', (d) => unit.receive(sock, d));
    sock.on('close', () => { detach(); open.delete(sock); });
    sock.on('error', () => {});
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(port, host, r); });

  return {
    port: server.address().port,
    host,
    log: unit.log,
    state: unit.state,
    sendStatus: unit.sendStatus,
    quiet: unit.quiet,
    raise: unit.raise,
    close: () => new Promise((r) => {
      unit.stop();
      for (const s of open) s.destroy();
      server.close(() => r());
    }),
  };
}
