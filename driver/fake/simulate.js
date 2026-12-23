// Simulated units for every product, so a plugin install can be looked at, set up and
// poked at with nothing attached. One simulated unit per product listens on a loopback
// port; the three powered antennas sit on a simulated MATF the way they would on a real one.
//
//   const sims = await startSimulators();
//   sims.get('mat288')   // { model, label, port, busId? }  label is the address shown for it
//   await sims.stop();

import { MODELS } from '../models.js';
import { startFakeUnit } from './fake-unit.js';
import { startMflFake } from './mfl-fake.js';
import { bflx2Unit } from './bflx2-fake.js';
import { startBfl1Fake } from './bfl1-fake.js';
import { fakeAntenna, netv21AntennaHandler } from './xfa-fake.js';

const ANTENNAS = [
  { model: 'bfa', busId: 0x51000001, input: 1, side: 'A' },
  { model: 'lfa', busId: 0x51000002, input: 2, side: 'A' },
  { model: 'adfa', busId: 0x51000003, input: 3, side: 'B' },
];

/** A slowly moving value in [-1, 1], different for each k. */
const wobble = (k, speed = 0.9) => Math.sin(Date.now() / 1000 * speed + k * 1.7);

/** Names and frequencies for the channels of a table product, so cards show something. */
function demoSeed(m) {
  const seed = {};
  m.channels.forEach?.((c, i) => {
    if (c.name) seed[`${c.name}#${c.index}`] = `SIM ${i + 1}`;
    if (c.frequency) seed[`${c.frequency}#${c.index}`] = 606_125_000 + i * 1_000_000;
  });
  return seed;
}

/**
 * A MATF in the standard MATFCCFFCCFF configuration (coaxial input boards in slots 1, 2, 5 and 6, optical input
 * boards in 3, 4, 7 and 8), its configuration, and an
 * extended status with moving output levels and optical power. The three powered antennas sit on it.
 */
export async function matfUnit({ configured, detected, wavelengths = [1310, 1310, 1310, 1310], opticalMw = null, seed: extraSeed = {}, ledColours = null, alarms = [], pending = [] } = {}) {
  const antennas = ANTENNAS.map((a) => fakeAntenna({ ...a, seed: { Name: a.model.toUpperCase() } }));
  const types = configured ?? [0, 0, 1, 1, 0, 0, 1, 1]; // MATFCCFFCCFF: coaxial boards in 1, 2, 5, 6; optical in 3, 4, 7, 8
  const found = detected ?? types;
  const isOpt = (t) => t === 1 || t === 3;
  const seed = { 'CONFIG.CONFIG': 0, 'CONFIG.CONFIG_STR': 'MATFCCFFCCFF' };
  types.forEach((t, n) => {
    if (t !== 0 && !isOpt(t)) return;
    const b = t === 0 ? 'IB1XX' : 'IB2XX';
    Object.assign(seed, {
      [`${b}_${n}.NAME`]: isOpt(t) ? `FIBER ${types.slice(0, n + 1).filter(isOpt).length}` : `ANT ${n + 1}`, [`${b}_${n}.ON`]: 1, [`${b}_${n}.RF`]: n === 5 ? 1 : 0,
      [`${b}_${n}.GAIN_A`]: n === 2 ? -3 : 0, [`${b}_${n}.GAIN_B`]: n === 2 ? -2 : 0, [`${b}_${n}.TEMPERATURE`]: 36 + n,
    });
  });
  Object.assign(seed, extraSeed);
  const config = () => {
    const common = Buffer.alloc(25);
    types.forEach((t, i) => { common.writeInt8(t, i); common.writeInt8(found[i], 11 + i); });
    const optical = found.filter(isOpt).length;
    // power limits: two for the unit, then four for each optical board
    const limits = Buffer.alloc(4 + 8 * optical);
    limits.writeUInt16LE(10000, 0); limits.writeUInt16LE(30, 2);
    for (let o = 4; o < limits.length; o += 8) { limits.writeUInt16LE(30, o); limits.writeUInt16LE(10000, o + 2); limits.writeUInt16LE(30, o + 4); limits.writeUInt16LE(10000, o + 6); }
    // wavelengths: two for each side of each optical board
    const wl = Buffer.alloc(8 * optical);
    for (let o = 0; o < wl.length; o += 8) wavelengths.forEach((w, k) => wl.writeInt16LE(w, o + 2 * k));
    return Buffer.concat([Buffer.from([1, common.length]), common, Buffer.from([3, limits.length]), limits, Buffer.from([4, wl.length]), wl]);
  };
  const status = () => {
    // the supply lights and the eight input lights, as colour bytes
    const main = Buffer.alloc(12); main[2] = 2; main[3] = 2; for (let i = 0; i < 8; i++) main[4 + i] = i === 6 ? 4 : i === 7 ? 1 : 2;
    ledColours?.forEach((c, i) => { main[2 + i] = c; });
    if (pending.includes(0)) main.writeUInt16LE(4, 0);
    const level = (k) => Math.max(0, Math.min(3, Math.round(2 + wobble(k))));
    const cb = Buffer.alloc(14); cb[10] = level(0); cb[11] = level(1); cb[12] = level(2); cb[13] = level(3);
    const parts = [Buffer.from([0, 12]), main, Buffer.from([1, 14]), cb];
    found.forEach((t, i) => {
      const c = Buffer.alloc(12);
      if (pending.includes(2 + i)) c.writeUInt16LE(2, 0);
      if (isOpt(t)) {
        c.writeFloatLE(opticalMw?.[0] ?? 0.8 + wobble(i) * 0.2, 2); c[6] = 3;
        c.writeFloatLE(opticalMw?.[1] ?? 0.6 + wobble(i + 2) * 0.2, 7); c[11] = 3;
      }
      parts.push(Buffer.from([2 + i, 12]), c);
    });
    return Buffer.concat(parts);
  };
  const plHost = netv21AntennaHandler(antennas, { beginEnd: true });
  // alarms: { addr, type, code, index, active, count }, each answered with a state byte and a four-byte time
  const record = (a, withType) => Buffer.from([...(withType ? [a.type] : []), a.code, a.index, 1 | (a.active ? 2 : 0) | ((a.count ?? 0) << 2), 0, 0, 0, 0]);
  const alarm = (req) => {
    const mine = alarms.filter((a) => a.addr === req.dst);
    if (req.cmd === 0) return Buffer.from([1]);
    if (req.cmd === 2) return Buffer.concat([Buffer.from([req.payload[0]]), ...mine.filter((a) => a.type === req.payload[0]).map((a) => record(a, false))]);
    if (req.cmd === 3) return Buffer.concat(mine.map((a) => record(a, true)));
    if (req.cmd === 6) {
      const [type, code, index] = req.payload;
      const i = alarms.findIndex((a) => a.addr === req.dst && a.type === type && a.code === code && a.index === index);
      // this stand-in's own reaction, so the reset can be tried: an alarm that is no longer active leaves its
      // list, an active one has its count cleared. What a real unit does with a reset is not known.
      if (i >= 0 && !alarms[i].active) alarms.splice(i, 1);
      else if (i >= 0) alarms[i].count = 0;
      return Buffer.alloc(0);
    }
    return undefined;
  };
  const unit = await startFakeUnit({
    model: 'matf', name: 'MATF', seed,
    extra: (req) => (req.group === 0x43 ? alarm(req) : req.group === 0 && req.cmd === 15 ? config() : req.group === 0 && req.cmd === 11 ? status() : plHost(req)),
  });
  unit.alarms = alarms;
  unit.pending = pending;
  return unit;
}

/** A BFLx2 whose readings move, so its cards have something to show: a transmitting unit's RF level, a receiving one's optical power. */
async function bflx2Simulator(m, kind = 1) {
  // the transmitting unit in ANT mode with a booster on; the receiving one in IFB mode feeding a PAW amplifier
  const own = kind === 1
    ? { 'TR.MODE#0': 1, 'TR.MODE#1': 1, 'TR.BOOST_DC#0': 1 }
    : { 'TR.MODE#0': 0, 'TR.MODE#1': 0, 'TR.BOOST_DC#0': 1, 'RX.IFB_AMPL_SEL#0': 3, 'RX.IFB_AMPL_POWER#0': 20, 'RX.IFB_AMPL_POWER#1': 0 };
  const unit = await bflx2Unit({ kind, name: m.ids[0], seed: { ...demoSeed(m), ...own } });
  const timer = setInterval(() => {
    if (kind === 1) {
      unit.state.rf = [-4 + 3 * wobble(1), -6 + 3 * wobble(2)];
      unit.state.overload = [false, false];
    } else {
      unit.state.mw = [0.8 + 0.2 * wobble(1), 0.6 + 0.2 * wobble(2)];
      unit.state.opt = [3, 3];
    }
  }, 500);
  timer.unref?.();
  const close = unit.close;
  unit.close = () => { clearInterval(timer); return close(); };
  return unit;
}

/** A BFLT1 or BFLR1 whose supply and optical readings move. */
async function bfl1Simulator(m) {
  // a transmitter with the band-pass filters of the Europe, UK and USA version, and its tunable filter
  const bands = ['170-608', '170-698', '170-1160', '170-1260', '470-608', '470-698', '470-1160', '470-1260', '518-608', '518-698', '518-1160',
    '518-1260', '566-698', '566-1160', '566-1260', '960-1160', '960-1260', '820-832', '733-758', '940-960'];
  const filters = [...bands.map((b, i) => ({ flags: 3, name: `BP${i + 1}`, min: +b.split('-')[0], max: +b.split('-')[1] })), { flags: 7, name: 'TUNE', min: 580, max: 620 }];
  const unit = await startBfl1Fake({ model: m.id, statusEveryMs: 250, ...(m.id === 'bflt1' ? { filters, state: { filterId: filters.length - 1 } } : {}) });
  const timer = setInterval(() => {
    unit.state.supplyVolts = Math.round(12000 + 150 * wobble(3));
    unit.state.photodiode = Math.round(800 + 120 * wobble(4));
  }, 250);
  timer.unref?.();
  const close = unit.close;
  unit.close = () => { clearInterval(timer); return close(); };
  return unit;
}

function tableUnit(m) {
  return startFakeUnit({ model: m.table, name: m.ids[0], seed: demoSeed(m) });
}

/** Starts the simulated unit for one product (not the antennas, which share the MATF). */
async function startOne(m) {
  switch (m.driver) {
    case 'mfl': return startMflFake({ variant: m.id, slots: ['RX', 'TX', 'RX', 'TX'], boosterOnRx: true });
    case 'bfl1': return bfl1Simulator(m);
    default:
      // one alarm that is no longer active, so the list and its reset can be tried
      if (m.id === 'matf') return matfUnit({ alarms: [{ addr: 4, type: 5, code: 1, index: 0, active: false, count: 1 }] });
      if (m.id === 'bflx2') return bflx2Simulator(m);
      return tableUnit(m);
  }
}

/** A unit that keeps child ports next to its own (a charger's docked transmitters) can collide with another socket: try again. */
async function startWithRetry(m, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await startOne(m);
    } catch (err) {
      last = err;
      if (err?.code !== 'EADDRINUSE') throw err;
    }
  }
  throw last;
}

/**
 * Starts one simulated unit for every product (or the models given).
 * @returns {Promise<{ list: () => Array<{ model: object, key: string, name?: string, label: string, port: number, busId?: number }>,
 *   get: (id: string) => object | undefined, stop: () => Promise<void> }>}
 */
export async function startSimulators({ models = MODELS } = {}) {
  const started = new Map(); // product id -> { model, label, port, busId? }
  const closers = [];
  let matf = null;
  const wanted = [...models].sort((a, b) => (a.id === 'matf' ? -1 : 0) - (b.id === 'matf' ? -1 : 0));
  try {
    for (const m of wanted) {
      if (m.driver === 'xfa') {
        if (!matf) {
          const host = MODELS.find((x) => x.id === 'matf');
          const unit = await startWithRetry(host);
          closers.push(() => unit.close());
          matf = { port: unit.port };
        }
        const a = ANTENNAS.find((x) => x.model === m.id);
        started.set(m.id, { model: m, key: m.id, port: matf.port, busId: a.busId });
        continue;
      }
      const unit = await startWithRetry(m);
      closers.push(() => unit.close());
      started.set(m.id, { model: m, key: m.id, port: unit.port, ...(m.id === 'bflx2' ? { name: `${m.name} transmit` } : {}) });
      if (m.id === 'matf') matf = { port: unit.port };
      if (m.id === 'bflx2') {
        // the same product as a receiving unit, so both kinds of card can be looked at
        const rx = await bflx2Simulator(m, 2);
        closers.push(() => rx.close());
        started.set('bflx2-rx', { model: m, key: 'bflx2-rx', name: `${m.name} receive`, port: rx.port });
      }
    }
  } catch (err) {
    await Promise.allSettled(closers.map((c) => c()));
    throw err;
  }
  // each simulated unit is shown at its own address: the host refuses two devices with the same one
  const order = [...MODELS].flatMap((m) => [m.id, `${m.id}-rx`]).filter((id) => started.has(id));
  order.forEach((id, i) => { started.get(id).label = `127.0.10.${i + 1}`; });
  return {
    list: () => order.map((id) => started.get(id)),
    get: (id) => started.get(id),
    stop: async () => { await Promise.allSettled(closers.map((c) => c())); started.clear(); },
  };
}
