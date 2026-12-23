'use strict';
// The Bluetooth part of the plugin, in a process of its own so that a crash or a hang in the Bluetooth
// library never takes the plugin with it. One JSON object per line on stdin and stdout; nothing else is
// ever written to stdout.
//
//   request   { id, op, ... }            answer  { id, ok: true, ... }  or  { id, ok: false, error }
//   ops       scan                       start scanning (starts by itself once Bluetooth is on)
//             stopScan
//             connect { peripheral }     connect, find the stream service and its characteristics, switch the
//                                        unit to stream mode, subscribe to what it sends
//             write { peripheral, hex }  one write without response to the unit, in the order asked
//             keepAlive { peripheral }   repeat the stream mode write every two seconds while connected
//             disconnect { peripheral }
//             ping
//   events    { event: 'state', state }                   the Bluetooth adapter's state
//             { event: 'adv', peripheral, rssi, manufacturerData, serviceUuids, localName }
//             { event: 'data', peripheral, hex }          bytes the unit sent, as they come
//             { event: 'disconnected', peripheral }
//             { event: 'error', message }
//
// The library is loaded from WISYCOM_BLE_LIB when that is set (tests give a stand-in there).

const out = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); };
// a library that prints must not break the line protocol
for (const k of ['log', 'info', 'debug', 'warn']) console[k] = (...a) => { process.stderr.write(a.map(String).join(' ') + '\n'); };

const STREAM_SERVICE = '331a36f5245945ea9d956142f0c4b307';
const MODE_CHARACTERISTIC = '75a9f022af034e41b4bc9de90a47d50b';
const TO_UNIT_CHARACTERISTIC = 'a9da60400823499594ec9ce41ca28833';
const FROM_UNIT_CHARACTERISTIC = 'a73e9a10628f4494a09912efaf72258f';
const STREAM_MODE = Buffer.from([0x01]);
// the two 128-bit service entries a unit of this maker advertises, as the library names them: the stream
// service's identifier with its bytes in the order they are sent, in either of two arrangements
const ADVERTISED_SERVICES = ['07b3c4f04261959d45ea2459331a36f5', '07b3c4f04261959dea455924f5361a33'];
const COMPANY = [0x38, 0x0b];
const KEEP_ALIVE_MS = 2000;
const CONNECT_MS = 10000;
// an unchanged advertisement is passed on at most this often
const SAME_ADVERT_MS = 1000;

const plain = (uuid) => String(uuid || '').replace(/-/g, '').toLowerCase();

let noble;
try {
  noble = require(process.env.WISYCOM_BLE_LIB || '@stoprocent/noble');
} catch (err) {
  // written at once, so the line has gone out before the process leaves
  try {
    require('node:fs').writeSync(1, JSON.stringify({ event: 'error', message: `the Bluetooth library could not be loaded (${String(err.message).split('\n')[0]})` }) + '\n');
  } catch { /* nobody is listening */ }
  process.exit(2);
}

const peripherals = new Map(); // id -> peripheral, as last seen
const lastAdvert = new Map(); // id -> { hex, at }
const connections = new Map(); // id -> { p, mode, rx, tx, queue, timer }
let scanWanted = false;
let scanning = false;

/** One of this maker's units: one of the two service entries among its advertised services, or manufacturer data starting 38 0B. */
function ours(advertisement) {
  const uuids = (advertisement && advertisement.serviceUuids) || [];
  if (uuids.some((u) => ADVERTISED_SERVICES.includes(plain(u)))) return true;
  const md = advertisement && advertisement.manufacturerData;
  return !!md && md.length >= 2 && md[0] === COMPANY[0] && md[1] === COMPANY[1];
}

async function startScan() {
  if (scanning || !scanWanted || noble.state !== 'poweredOn') return;
  scanning = true;
  try {
    // no service filter, and every advertisement reported: a unit's advertisements differ from one to the next
    await noble.startScanningAsync([], true);
  } catch (err) {
    scanning = false;
    throw err;
  }
}

async function stopScan() {
  if (!scanning) return;
  scanning = false;
  await noble.stopScanningAsync();
}

noble.on('stateChange', (state) => {
  out({ event: 'state', state });
  if (state === 'poweredOn') startScan().catch((err) => out({ event: 'error', message: `scanning could not start (${err.message})` }));
  else scanning = false;
});

noble.on('discover', (p) => {
  const adv = p.advertisement;
  if (!ours(adv)) return;
  peripherals.set(p.id, p);
  const hex = adv.manufacturerData ? Buffer.from(adv.manufacturerData).toString('hex') : '';
  const last = lastAdvert.get(p.id);
  const now = Date.now();
  if (last && last.hex === hex && now - last.at < SAME_ADVERT_MS) return;
  lastAdvert.set(p.id, { hex, at: now });
  out({ event: 'adv', peripheral: p.id, rssi: p.rssi, manufacturerData: hex, serviceUuids: (adv.serviceUuids || []).map(plain), localName: adv.localName || '' });
});

function forget(id) {
  const c = connections.get(id);
  if (!c) return false;
  clearInterval(c.timer);
  connections.delete(id);
  return true;
}

const within = (promise, ms, what) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
  promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

async function connect(id) {
  const p = peripherals.get(id);
  if (!p) throw new Error('this unit has not been seen');
  if (connections.has(id)) throw new Error('already connected to this unit');
  // scanning stops for the connection; it is started again when asked
  scanWanted = false;
  await stopScan();
  const onDisconnect = () => { if (forget(id)) out({ event: 'disconnected', peripheral: id }); };
  try {
    await within((async () => {
      await p.connectAsync();
      p.once('disconnect', onDisconnect);
      const services = await p.discoverServicesAsync();
      const service = services.find((s) => plain(s.uuid) === STREAM_SERVICE);
      if (!service) throw new Error('the unit has no stream service');
      const found = await service.discoverCharacteristicsAsync();
      const pick = (uuid) => found.find((c) => plain(c.uuid) === uuid);
      const mode = pick(MODE_CHARACTERISTIC), rx = pick(TO_UNIT_CHARACTERISTIC), tx = pick(FROM_UNIT_CHARACTERISTIC);
      if (!mode || !rx || !tx) throw new Error('the unit\'s stream service lacks a characteristic');
      tx.on('data', (d) => out({ event: 'data', peripheral: id, hex: Buffer.from(d).toString('hex') }));
      // stream mode is written with response; everything sent to the unit afterwards without
      await mode.writeAsync(STREAM_MODE, false);
      await tx.subscribeAsync();
      connections.set(id, { p, mode, rx, tx, queue: Promise.resolve(), timer: null });
    })(), CONNECT_MS, 'connecting');
  } catch (err) {
    p.removeListener('disconnect', onDisconnect);
    forget(id);
    try { if (p.state === 'connecting') p.cancelConnect(); else p.disconnect(); } catch { /* already gone */ }
    throw err;
  }
  return { mtu: p.mtu === undefined ? null : p.mtu };
}

/** Everything written to one unit goes out in the order it was asked for, one write at a time. */
function queued(c, work) {
  const run = c.queue.then(work);
  c.queue = run.catch(() => {});
  return run;
}

const ops = {
  async scan() {
    scanWanted = true;
    await startScan();
    return { scanning, state: noble.state };
  },
  async stopScan() {
    scanWanted = false;
    await stopScan();
    return {};
  },
  connect: (m) => connect(m.peripheral),
  async write(m) {
    const c = connections.get(m.peripheral);
    if (!c) throw new Error('not connected to this unit');
    const bytes = Buffer.from(String(m.hex || ''), 'hex');
    await queued(c, () => c.rx.writeAsync(bytes, true));
    return {};
  },
  async keepAlive(m) {
    const c = connections.get(m.peripheral);
    if (!c) throw new Error('not connected to this unit');
    clearInterval(c.timer);
    const every = Number.isFinite(m.everyMs) && m.everyMs > 0 ? m.everyMs : KEEP_ALIVE_MS;
    c.timer = setInterval(() => { queued(c, () => c.mode.writeAsync(STREAM_MODE, false)).catch(() => {}); }, every);
    return {};
  },
  async disconnect(m) {
    const c = connections.get(m.peripheral);
    if (!c) return {};
    forget(m.peripheral);
    await c.p.disconnectAsync();
    out({ event: 'disconnected', peripheral: m.peripheral });
    return {};
  },
  async ping() {
    return { state: noble.state, scanning };
  },
};

let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let at;
  while ((at = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, at).trim();
    buffered = buffered.slice(at + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    const op = ops[m.op];
    if (!op) { out({ id: m.id, ok: false, error: `unknown operation ${m.op}` }); continue; }
    Promise.resolve().then(() => op(m)).then(
      (r) => out({ id: m.id, ok: true, ...r }),
      (err) => out({ id: m.id, ok: false, error: String((err && err.message) || err) }),
    );
  }
});
// the plugin has gone: let go of every unit and stop
process.stdin.on('end', () => {
  for (const c of connections.values()) { try { c.p.disconnect(); } catch { /* already gone */ } }
  process.exit(0);
});

out({ event: 'state', state: noble.state || 'unknown' });
