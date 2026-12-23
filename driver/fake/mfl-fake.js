// A stand-in MFL / MFLC over TCP: a chassis processor on bus address 0, optical
// link cards on 1..4, and on the MFLC a fan module on 9 and a power module on 10,
// all answering NETv2 (big-endian) the way the units do.
//
//   const unit = await startMflFake({ variant: 'mfl', slots: ['TX', 'RX', null, 'RX'] });
//   unit.port                    TCP data port
//   unit.card(1).rfLevel = 3.5   live values per slot (0-based)
//   unit.card(1).events.push(5)  events the card holds until they are read
//   unit.card(1).errors = [0x0c]  error codes the card lists (its status says errors are pending while there are any)
//   unit.state.errors / unit.state.events  the same for the chassis
//   unit.card(0).bpfModel = 'TBF04'  the model its band-pass board names (default: TBF04 with fixed filters, else TBF02)
//   unit.card(0).tunBandwidth = 24   what a TBF04 board says its tunable filter's bandwidth is where it is tuned
//   unit.log                     every request: { dst, cmd, payload }
//   unit.saves                   bus addresses told to save, in order
//
// Options: `firmware` { major, minor, rc } (rc 255 = release) decides which
// commands the unit knows and how long a receiver's status block is (`rxStatusExt`
// forces the long or short form whatever the firmware); `boosterOnRx` is the main board option that gives
// receiver cards a booster (MFL); `fans` 6 or 7; `fanDataValid` /
// `powerDataValid` say whether the chassis is in touch with its modules (a
// module out of touch does not answer); `password` is the word the unit wants with the Open
// (default: none, any Open is accepted); `answersVersion: false` is a unit that says nothing when asked
// for its firmware version.
//
// What this stand-in does on its own account, which no description of the units settles: which code it refuses
// a request with; that its status says errors / events are pending exactly while it holds some; that a read
// empties the events but not the errors; and that a wrong password is refused at the Open.
//   await unit.close()

import net from 'node:net';
import * as slip from '../wire/slip.js';
import * as netv2 from '../wire/netv2.js';
import { CMD, LINK, VARIANTS, HIGH_OPTICAL_POWER_ALARM, NAME_SIZE, bandPassAddress, versionAtLeast } from '../netv2/mfl/protocol.js';

const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16BE(Math.round(v)); return b; };
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(Math.round(v)); return b; };

function newCard(type, slot, o = {}) {
  return {
    type,
    name: `${type}${slot + 1}`,
    on: true, mode: 0, gain: 0, gainMode: 0, failsafe: false, booster: false,
    optPwrCorr: false, filter: 0, extFilterAtt: 0, bandPass: type === 'TX',
    bandPassFreq: 600, bpfMin: 430, bpfMax: 730, bandwidth: 40, tunBandwidth: 24,
    gainRange: { nominalMin: -10, nominalMax: 20, realMin: -15, realMax: 25 },
    wavelength: 1310,
    fixedFilters: [], events: [], errors: [],
    rfLevel: -12.5, opticalPower: 0.85, alarms: 0, boosterVoltage: 12, boosterCurrent: 85, laserCurrent: 30,
    ...o,
  };
}

export async function startMflFake({
  variant = 'mfl', name = variant.toUpperCase(), slots = ['TX', 'RX', null, null], host = '127.0.0.1', port = 0,
  rxStatusExt, statusExtOmitsCards = false, refuse = {},
  firmware = { major: 1, minor: 20, rc: 255 }, boosterOnRx = false, fans = 7,
  fanDataValid = true, powerDataValid = true, password = '', answersVersion = true,
} = {}) {
  const v = VARIANTS[variant];
  const cards = slots.map((t, i) => (t ? newCard(t, i) : null));
  const state = {
    name, lock: false, errors: [], events: [], alarmRed: false, autostatus: { enabled: false, period: 1000 }, highOptAlarm: true,
    temps: [31, 34, 35, -128, -128, 28, 33],
    voltages: variant === 'mfl' ? [24.1, 12.2, 5.01, 4.98, -5.02] : [24.1, 23.9, 12.2, 5.01, 4.98, -5.02],
    fanConnected: true, powerModuleEnabled: true, supplyShared: false,
    fanDataValid, powerDataValid, fanTemps: [27, 39],
    // per fan: 0 stopped, 1 running, 2 raising duty, 3 alarm
    fanStates: [1, 0, 2, 3, 1, 1, 2].slice(0, fans),
    power: { flags: 0x08 | 0x40, temperature: 36, voltages: [24.2, 0, 12.6, 0, 16.4, 16.3, 24.1, 16.4], currents: [850, 120, 0] },
    powerConfig: 0x01 | 0x02 | 0x04 | 0x08,
    powerUser: [0, 1, 1],
  };
  const sockets = new Set();
  const log = [];
  const saves = [];
  const extraModes = versionAtLeast(firmware, v.extraModesFrom);
  // a receiver's status block is the long form from the firmware that has it
  const rxLong = rxStatusExt ?? versionAtLeast(firmware, v.rxStatusExtFrom);

  const cardStatus = (c) => {
    const flags = (c.on ? 1 : 0) | (c.failsafe ? 2 : 0) | (c.errors.length ? 4 : 0) | (c.events.length ? 8 : 0);
    if (variant === 'mfl') {
      const head = Buffer.concat([Buffer.from([flags, c.on ? 1 : 0]), i16(c.rfLevel * 100)]);
      if (c.type === 'RX') {
        const base = Buffer.concat([head, Buffer.from([c.alarms]), i16(c.opticalPower * 100)]);
        return rxLong ? Buffer.concat([base, i16(c.boosterVoltage * 100), i16(c.boosterCurrent)]) : base;
      }
      return Buffer.concat([head, Buffer.from([c.alarms]), i16(c.boosterVoltage * 100), i16(c.boosterCurrent)]);
    }
    const head = Buffer.concat([Buffer.from([flags]), i16(c.rfLevel * 100)]);
    if (c.type === 'RX') {
      const base = Buffer.concat([head, Buffer.from([c.alarms]), i16(c.opticalPower * 100)]);
      return rxLong ? Buffer.concat([base, i16(c.boosterVoltage * 100), i16(c.boosterCurrent)]) : base;
    }
    return Buffer.concat([head, Buffer.from([c.alarms]), i16(c.boosterVoltage * 100), i16(c.boosterCurrent), i16(c.laserCurrent * 10)]);
  };

  const mainStatus = () => {
    const a = (state.lock ? 0x02 : 0) | (state.errors.length ? 0x04 : 0) | (state.events.length ? 0x08 : 0);
    if (variant === 'mfl') return Buffer.from([a, 0x04 | 0x01 | (state.alarmRed ? 0x10 : 0)]);
    return Buffer.from([a | (state.fanDataValid ? 0x10 : 0) | 0x40, state.powerDataValid ? 0x08 : 0, state.alarmRed ? 0x01 : 0x00]);
  };

  const statusExt = () => {
    const parts = [mainStatus()];
    if (!statusExtOmitsCards) for (const c of cards) if (c) parts.push(cardStatus(c));
    return Buffer.concat(parts);
  };

  const config = () => {
    const p = Buffer.alloc(16 + 8);
    cards.forEach((c, i) => {
      p[i] = c ? (c.type === 'TX' ? 1 : 0) : 0;
      p[4 + i] = c ? 1 : 0;
      p[8 + i] = c && c.type === 'TX' && c.bandPass ? 1 : 0;
    });
    p[12] = 1; p.writeUInt16BE(boosterOnRx ? 1 : 0, 13); p[15] = 0;
    p.writeUInt16BE(470, 16); p.writeUInt16BE(694, 18); p.writeUInt16BE(694, 20); p.writeUInt16BE(1000, 22);
    return p;
  };

  function reply(sock, req, payload = Buffer.alloc(0), code = 0) {
    const m = netv2.build({ src: req.dst, dst: req.src, token: req.token, status: 0x40 | code, cmd: req.cmd, payload });
    sock.write(slip.encode(m));
  }

  function idReply(n) {
    const p = Buffer.alloc(10);
    Buffer.from(n.slice(0, 7), 'latin1').copy(p);
    p[7] = 0; p[8] = 1; p[9] = 1;
    return p;
  }

  function chassis(sock, req) {
    const p = req.payload;
    switch (req.cmd) {
      case CMD.OPEN:
        // the Open carries the password as its characters; a unit with one set refuses another word
        if (password && p.toString('latin1') !== password) return reply(sock, req, Buffer.alloc(0), 7);
        return reply(sock, req);
      case CMD.CLOSE: return reply(sock, req);
      case CMD.ID: return reply(sock, req, idReply(name));
      case CMD.APP_VERSION: {
        if (!answersVersion) return undefined;
        const ver = [firmware.rc, firmware.minor, firmware.major, 0];
        return reply(sock, req, Buffer.from([...ver, ...ver]));
      }
      case CMD.SAVE_PARAM: saves.push(req.dst); return reply(sock, req);
      case CMD.NAME:
        if (p.length) state.name = p.toString('latin1').slice(0, NAME_SIZE);
        return reply(sock, req, Buffer.from(state.name.padEnd(NAME_SIZE, '\0'), 'latin1'));
      case CMD.ERRORS: return reply(sock, req, Buffer.from(state.errors));
      case CMD.EVENTS: return reply(sock, req, Buffer.from(state.events.splice(0)));
      case CMD.CONFIG: return reply(sock, req, config());
      case CMD.STATUS_EXT: return reply(sock, req, statusExt());
      case CMD.TEMPERATURE: return reply(sock, req, Buffer.from(state.temps.slice(0, v.temperatureSize).map((t) => t & 0xff)));
      case CMD.VOLTAGES: return reply(sock, req, Buffer.concat(state.voltages.map((x) => i16(x * 1000))));
      case CMD.LOCK:
        if (p.length) state.lock = p[0] !== 0;
        return reply(sock, req, Buffer.from([state.lock ? 1 : 0]));
      case CMD.AUTOSTATUS:
        if (p.length >= 3) state.autostatus = { enabled: p[0] !== 0, period: p.readUInt16BE(1) };
        return reply(sock, req, Buffer.concat([Buffer.from([state.autostatus.enabled ? 1 : 0]), u16(state.autostatus.period)]));
      case CMD.ALARM:
        if (!versionAtLeast(firmware, v.highOpticalAlarmFrom)) return reply(sock, req, Buffer.alloc(0), 6);
        if (p[0] !== 0 || p[1] !== HIGH_OPTICAL_POWER_ALARM) return reply(sock, req, Buffer.alloc(0), 8);
        if (p.length >= 3) state.highOptAlarm = p[2] !== 0;
        return reply(sock, req, Buffer.from([0, HIGH_OPTICAL_POWER_ALARM, state.highOptAlarm ? 1 : 0]));
      default: break;
    }
    if (variant === 'mflc') {
      if (req.cmd === CMD.FAN_MODULE && p[0] === 0) return reply(sock, req, Buffer.from([0, state.fanConnected ? 1 : 0]));
      if (req.cmd === CMD.POWER_MODULE && p[0] === 0 && versionAtLeast(firmware, v.powerModuleFrom)) return reply(sock, req, Buffer.from([0, state.powerModuleEnabled ? 1 : 0]));
      if (req.cmd === CMD.POWER_SUPPLY && p[0] === 2) return reply(sock, req, Buffer.from([2, state.supplyShared ? 1 : 0]));
    }
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  function card(sock, req, c) {
    const p = req.payload;
    if (req.cmd === CMD.ID) return reply(sock, req, idReply(c.type === 'TX' ? 'OPTTX' : 'OPTRX'));
    if (req.cmd === CMD.NAME) {
      if (p.length) c.name = p.toString('latin1').slice(0, NAME_SIZE);
      return reply(sock, req, Buffer.from(c.name.padEnd(NAME_SIZE, '\0'), 'latin1'));
    }
    if (req.cmd === CMD.STATUS) return reply(sock, req, cardStatus(c));
    if (req.cmd === CMD.SAVE_PARAM) { saves.push(req.dst); return reply(sock, req); }
    if (req.cmd === CMD.EVENTS) return reply(sock, req, Buffer.from(c.events.splice(0)));
    if (req.cmd === CMD.ERRORS) return reply(sock, req, Buffer.from(c.errors));
    if (req.cmd !== CMD.LINK || !p.length) return reply(sock, req, Buffer.alloc(0), 6);
    const sub = p[0], w = p.length > 1;
    if (w && refuse[sub]) return reply(sock, req, Buffer.alloc(0), refuse[sub]);
    const flag = (k) => { if (w) c[k] = p[1] !== 0; return reply(sock, req, Buffer.from([sub, c[k] ? 1 : 0])); };
    const byte = (k, max) => { if (w) { if (p[1] > max) return reply(sock, req, Buffer.alloc(0), 8); c[k] = p[1]; } return reply(sock, req, Buffer.from([sub, c[k]])); };
    const rxOnly = c.type === 'RX', txOnly = c.type === 'TX';
    switch (sub) {
      case LINK.ON: return flag('on');
      case LINK.FAILSAFE: return flag('failsafe');
      case LINK.BOOSTER:
        // an MFL receiver card has a booster only on a main board with that option
        if (variant === 'mfl' && rxOnly && !boosterOnRx) return reply(sock, req, Buffer.alloc(0), 7);
        return flag('booster');
      case LINK.MODE: return byte('mode', v.modes.length + (extraModes ? v.extraModes.length : 0) - 1);
      case LINK.GAIN_MODE: return byte('gainMode', 3);
      case LINK.GAIN:
        if (w) {
          const g = p.readInt16BE(1) / 10;
          if (g < c.gainRange.realMin || g > c.gainRange.realMax) return reply(sock, req, Buffer.alloc(0), 8);
          c.gain = g;
        }
        return reply(sock, req, Buffer.concat([Buffer.from([sub]), i16(c.gain * 10)]));
      case LINK.GAIN_RANGE: {
        const r = c.gainRange;
        return reply(sock, req, Buffer.concat([Buffer.from([sub]), i16(r.nominalMin * 10), i16(r.nominalMax * 10), i16(r.realMin * 10), i16(r.realMax * 10)]));
      }
      case LINK.MAIN_WAVELENGTH: return reply(sock, req, Buffer.concat([Buffer.from([sub]), u16(c.wavelength)]));
      case LINK.OPT_PWR_CORR: return rxOnly ? flag('optPwrCorr') : reply(sock, req, Buffer.alloc(0), 7);
      case LINK.FILTER:
        if (!txOnly) return reply(sock, req, Buffer.alloc(0), 7);
        if (w && p[1] > 3 && !c.fixedFilters.some((f) => f.code === p[1])) return reply(sock, req, Buffer.alloc(0), 8);
        return byte('filter', 255);
      case LINK.EXT_FILTER_ATT:
        if (!txOnly) return reply(sock, req, Buffer.alloc(0), 7);
        if (w) c.extFilterAtt = p.readInt16BE(1) / 10;
        return reply(sock, req, Buffer.concat([Buffer.from([sub]), i16(c.extFilterAtt * 10)]));
      case LINK.BPF_INFO:
        if (!txOnly || !c.bandPass) return reply(sock, req, Buffer.alloc(0), 7);
        // a TBF04 board answers long: its count of fixed filters and its name (ten characters) follow the tuning range
        return reply(sock, req, Buffer.concat([
          Buffer.from([sub, c.bpfValidated === false ? 0 : 1, 0x02]), u16(c.bandwidth), u16(c.bpfMin), u16(c.bpfMax),
          ...(bpfModel(c) === 'TBF04' ? [Buffer.from([c.fixedFilters.length]), Buffer.from('TBF04'.padEnd(10, ' '), 'latin1')] : []),
        ]));
      case LINK.TUN_FILTER_BANDWIDTH:
        // only a board with fixed filters as well is asked how wide its tunable filter is
        if (!txOnly || !c.bandPass || bpfModel(c) !== 'TBF04') return reply(sock, req, Buffer.alloc(0), 7);
        return reply(sock, req, Buffer.concat([Buffer.from([sub]), u16(c.tunBandwidth)]));
      case LINK.FIXED_FILTER_INFO: {
        const f = txOnly && c.bandPass ? c.fixedFilters[p[1]] : null;
        if (!f) return reply(sock, req, Buffer.alloc(0), 8);
        return reply(sock, req, Buffer.concat([Buffer.from([sub, p[1], f.code]), u16(f.min), u16(f.max), Buffer.from([Math.round((f.attenuation ?? 0) * 10)])]));
      }
      case LINK.BAND_PASS_FREQ:
        if (!txOnly || !c.bandPass) return reply(sock, req, Buffer.alloc(0), 7);
        if (w) {
          const f = p.readInt16BE(1);
          if (f < c.bpfMin || f > c.bpfMax) return reply(sock, req, Buffer.alloc(0), 8);
          c.bandPassFreq = f;
        }
        return reply(sock, req, Buffer.concat([Buffer.from([sub]), u16(c.bandPassFreq), Buffer.from([15])]));
      default: return reply(sock, req, Buffer.alloc(0), 6);
    }
  }

  const bpfModel = (c) => c.bpfModel ?? (c.fixedFilters.length ? 'TBF04' : 'TBF02');

  /** The band-pass filter board of a transmitter card: it answers its ID. */
  function bandPassBoard(sock, req, c) {
    if (req.cmd === CMD.ID) return reply(sock, req, idReply(bpfModel(c)));
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  function fanModule(sock, req) {
    if (!state.fanDataValid) return undefined;
    if (req.cmd === CMD.ID) return reply(sock, req, idReply(fans === 6 ? 'FRK' : 'FRKv6'));
    if (req.cmd === CMD.STATUS) {
      // 12 bytes from a six-fan module, 13 from a seven-fan one; the state word goes low byte first
      const p = Buffer.alloc(6 + fans);
      p.writeInt8(state.fanTemps[0], 1); p.writeInt8(state.fanTemps[1], 2);
      p.writeUInt16LE(state.fanStates.reduce((word, st, i) => word | (st << (i * 2)), 0), 3);
      p[5] = 0;
      for (let i = 0; i < fans; i++) p[6 + i] = 40 + i;
      return reply(sock, req, p);
    }
    if (req.cmd === CMD.CONFIG) return reply(sock, req, Buffer.from([1, 2, 0, 0]));
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  function powerModule(sock, req) {
    const p = req.payload;
    if (!state.powerDataValid) return undefined;
    if (req.cmd === CMD.SAVE_PARAM) { saves.push(req.dst); return reply(sock, req); }
    if (req.cmd === CMD.ID) return reply(sock, req, idReply('BBOX3'));
    if (req.cmd === CMD.STATUS) {
      const s = state.power;
      const out = Buffer.alloc(30);
      out.writeUInt16BE(s.flags, 0);
      out.writeInt8(s.temperature, 2);
      s.voltages.forEach((x, i) => out.writeUInt16BE(Math.round(x * 1000), 8 + i * 2));
      s.currents.forEach((x, i) => out.writeInt16BE(x, 24 + i * 2));
      return reply(sock, req, out);
    }
    if (req.cmd === CMD.CONFIG) return reply(sock, req, Buffer.from([state.powerConfig]));
    if (req.cmd === CMD.POWER_MODULE && p[0] === 1 && p.length >= 2) {
      if (p.length >= 3) state.powerUser[p[1]] = p[2];
      return reply(sock, req, Buffer.from([1, p[1], state.powerUser[p[1]] ?? 0]));
    }
    return reply(sock, req, Buffer.alloc(0), 6);
  }

  function handle(sock, raw) {
    const req = netv2.parse(raw);
    if (!req) return;
    log.push({ dst: req.dst, cmd: req.cmd, payload: Buffer.from(req.payload) });
    if (req.dst === 0) return chassis(sock, req);
    if (req.dst >= 1 && req.dst <= 4) {
      const c = cards[req.dst - 1];
      return c ? card(sock, req, c) : reply(sock, req, Buffer.alloc(0), 12);
    }
    for (let i = 0; i < 4; i++) {
      const c = cards[i];
      if (req.dst === bandPassAddress(i)) return c && c.type === 'TX' && c.bandPass ? bandPassBoard(sock, req, c) : reply(sock, req, Buffer.alloc(0), 12);
    }
    if (variant === 'mflc' && req.dst === 9) return fanModule(sock, req);
    if (variant === 'mflc' && req.dst === 10) return powerModule(sock, req);
    return reply(sock, req, Buffer.alloc(0), 12);
  }

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const dec = new slip.Decoder((m) => handle(sock, m));
    sock.on('data', (d) => dec.push(d));
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(port, host, r); });

  return {
    port: server.address().port,
    host,
    log,
    saves,
    state,
    card: (slot) => cards[slot],
    /** Fits a card ('RX' / 'TX') into a slot, or empties it (null). */
    setSlot(slot, type) { cards[slot] = type ? newCard(type, slot) : null; },
    /** Sends the extended status as an unsolicited event, the way autostatus does. */
    pushStatus() {
      const m = netv2.build({ src: 0, dst: 0xfe, token: 0, status: 0x80, cmd: CMD.STATUS_EXT, payload: statusExt() });
      for (const s of sockets) s.write(slip.encode(m));
    },
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    }),
  };
}
