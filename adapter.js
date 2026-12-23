// Wisycom units as SoundBase monitored devices.
//
//   discoverDevices          echo on the Ethernet modules' command port, plus any
//                            addresses the plugin config lists; a unit whose data
//                            connection is free is asked what it is, a unit held
//                            by another controller is left alone; with "Bluetooth
//                            discovery" on, the BFLT1 and BFLR1 units in Bluetooth range
//   createMonitoringAdapter  open -> connect, identify, read every parameter,
//                            report; a slow refresh keeps it current.
//                            setProperty -> write, read back, report.
//
// The wire lives in driver/. Each unit's Ethernet module takes one controller
// at a time, so every device that lives behind one address shares one Link.

import { startDiagnostics } from './driver/diagnostics.js';
import { HttpError } from '@soundbase/plugin-shell';
import { LinkPool, DEFAULT_PORT } from './driver/link.js';
import * as tibbo from './driver/tibbo.js';
import { identify, firmwareVersionOf, sessionOpened, DEFAULT_SESSION_PASSWORD } from './driver/identify.js';
import { probeUnit } from './driver/discover.js';
import { MODELS, modelByProduct, modelFromIdName, modelById, productId, netModelFor } from './driver/models.js';
import { busIdHex, listHostAntennas } from './driver/powerline/index.js';
import { deviceClassFor, linkClassFor } from './driver/families.js';
import { GROUP, SYSTEM } from './driver/wire/netv21.js';
import { arrangeSettings } from './driver/arrange.js';
import { BluetoothUnits, LINK_RULES as BLUETOOTH_LINK_RULES } from './driver/bt/units.js';

export { MODELS, productId };

// the models whose wire protocol is NETv21 (those with a table of settings, and the chargers)
const speaksNetv21 = (m) => !m.driver || ['table', 'matf', 'bflx2', 'bfl1'].includes(m.driver);
// the models whose driver opens the session and asks the unit what it is itself
const opensOwnSession = (m) => m.driver === 'bfl1';

const pool = new LinkPool();
const MRK920_PORT = 2101; // Digi modules: fixed data port

const splitList = (s) => String(s ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);

// ---------------------------------------------------------------- simulated units

// With "Simulated units" on, one simulated unit per product runs inside the plugin so every
// card and settings dialog can be looked at with nothing attached. Their ids are sim:<product> (sim:<product>-rx for a second unit of a product).
let sims = null;
let simsStarting = null;

async function startSimulation() {
  if (sims) return sims;
  simsStarting ??= import('./driver/fake/simulate.js')
    .then((m) => m.startSimulators())
    .then((started) => { sims = started; return started; })
    .finally(() => { simsStarting = null; });
  return simsStarting;
}

async function stopSimulation() {
  const running = sims ?? (await simsStarting?.catch(() => null));
  sims = null;
  await running?.stop();
}

const simulatedEntries = () => (sims?.list() ?? []).map((u) => ({
  id: `sim:${u.key}`,
  name: `${u.name ?? u.model.name} (simulated)`,
  product: productId(u.model),
  // shown at its own address; the plugin connects to the simulator itself
  transport: { kind: 'tcp', host: u.label, port: DEFAULT_PORT },
}));

// ---------------------------------------------------------------- Bluetooth units

// The BFLT1 and BFLR1 are reached over Bluetooth. Nothing here touches Bluetooth until "Bluetooth discovery" is
// switched on in the plugin settings. A unit's id is bt:<the serial number it advertises>.
let bluetoothUnits = null;
const bluetooth = () => (bluetoothUnits ??= new BluetoothUnits());
const BLUETOOTH_OFF = 'Bluetooth is off: turn on "Bluetooth discovery" in the plugin settings.';

/** Replaces the Bluetooth side (tests give one with their own timings); the one in use is stopped first. */
export async function useBluetoothUnits(units) {
  await bluetoothUnits?.rest().catch(() => {});
  bluetoothUnits = units;
}

async function bluetoothEntries(pluginConfig) {
  if (pluginConfig.bluetooth !== true) {
    // switched off: stop scanning, and leave only the units that are still open
    await bluetoothUnits?.rest().catch(() => {});
    return [];
  }
  const out = [];
  for (const u of await bluetooth().seen().catch(() => [])) {
    const model = modelById(u.model);
    if (!model) continue;
    out.push({
      id: `bt:${u.serial}`,
      name: `${model.name} ${u.name || u.serial}`,
      product: productId(model),
      transport: { kind: 'bluetooth', serial: u.serial },
    });
  }
  return out;
}

// ---------------------------------------------------------------- discovery

const known = new Map(); // ip -> { at, units: [{ port, model, product, slot? }] }
const probing = new Set();
const PROBE_TTL_MS = 10 * 60 * 1000;

async function probe(ip, port, { digi = false } = {}) {
  // a unit this plugin is already connected to is not asked again: a second connection would replace the first
  if (probing.has(ip) || pool.has(ip, port)) return;
  probing.add(ip);
  try {
    const pending = pool.startProbe(ip, port, () => probeUnit(ip, port));
    if (!pending) return;
    const units = await pending;
    if (units.length) known.set(ip, { at: Date.now(), units });
  } finally {
    probing.delete(ip);
  }
}

/**
 * Replaces the antennas listed for the host at ip:port with what the host lists now, read over a
 * connection this plugin already holds. The host itself and anything else found there are kept.
 * Exported for tests.
 */
export async function relistAntennas(ip, port, link, hostModel) {
  const antennas = (await listHostAntennas(link, hostModel, modelById, productId)).map((a) => ({ port, ...a }));
  const k = known.get(ip);
  const rest = k ? k.units.filter((u) => u.port !== port || u.busId === undefined)
    : [{ port, model: hostModel, product: productId(hostModel) }];
  known.set(ip, { at: Date.now(), units: [...rest, ...antennas] });
  return antennas;
}

/** True for a unit found behind another one at the same IP. */
const behind = (u, base) => u.port !== base || u.busId !== undefined || (u.chainIndex ?? 1) > 1 || !!u.slot;

// the data port is part of the id whenever it is not the usual one, so the unit is opened on the port it was found on
const deviceId = (ip, port, address, busId, input) =>
  (port === DEFAULT_PORT ? `net:${ip}` : `net:${ip}:${port}`) + (address && address !== 1 ? `@${address}` : '')
  + (busId !== undefined ? `~${busIdHex(busId)}` : '')
  // the input is part of the id only when the same bus id is listed on more than one input
  + (busId !== undefined && input !== undefined ? `@${input}` : '');

// USB: only devices with Wisycom's USB vendor id are ever opened, each once, and
// never while this plugin has it open for a device.
const usbKnown = new Map(); // path -> { at, unit } (unit null: nothing recognised there)
const USB_PROGRAMMER = 0x1003;
const USB_RETRY_MS = 60_000;
const usbProbing = new Set();


/** The discovery entry for one unit found at ip (exported for tests). */
export function discoveryEntry(ip, u, base, label, { ambiguous = false } = {}) {
  const input = ambiguous && u.busId !== undefined ? u.input : undefined;
  return {
    id: deviceId(ip, u.port, u.address, u.busId, input),
    name: u.busId !== undefined ? `${u.model.name} on ${label} input ${u.where ?? `${u.input}${u.side}`}`
      : u.slot ? `${u.model.name} ${label} slot ${u.slot}`
      : u.chainIndex > 1 ? `${u.model.name} ${label} #${u.chainIndex}` : `${u.model.name} ${label}`,
    product: u.product,
    // a unit reached through another (rack slot, docked transmitter, chained receiver,
    // antenna) shares that unit's IP; its address travels in its id instead, so the
    // host does not refuse it as a second device at the same IP
    transport: behind(u, base)
      ? { kind: 'tcp', port: u.port, ...(u.address ? { address: u.address } : {}), ...(u.busId !== undefined ? { busId: u.busId } : {}), ...(input !== undefined ? { input } : {}) }
      : { kind: 'tcp', host: ip, port: u.port, ...(u.address ? { address: u.address } : {}) },
  };
}

export async function discoverDevices(pluginConfig = {}) {
  if (pluginConfig.simulate === true) await startSimulation().catch(() => {});
  else if (sims || simsStarting) await stopSimulation();
  const usb = Promise.resolve([]); // the antenna devices have no USB port
  const port = num(pluginConfig.port, DEFAULT_PORT);
  const targets = splitList(pluginConfig.addresses);
  const broadcast = pluginConfig.broadcastDiscovery !== false;
  const iface = pluginConfig.networkInterface || '';
  let replies = [];
  try {
    replies = await tibbo.echo({ targets, broadcast, iface, timeoutMs: 500 });
  } catch {}
  const out = await usb;
  for (const r of replies) {
    // a unit's network module names its product: units that are not this plugin's products are left alone
    if (!r.digi && !netModelFor(r.device)) continue;
    const base = r.dataPort || port;
    const k = known.get(r.ip);
    if (!k || Date.now() - k.at > PROBE_TTL_MS) {
      // only a unit nobody is connected to is asked what it is
      if (r.connection === 'closed') probe(r.ip, base, { digi: r.digi === true });
      if (!k) continue;
    }
    const label = r.device && r.device.trim() ? r.device.trim() : r.ip;
    const seen = new Map();
    for (const u of k.units) if (u.busId !== undefined) seen.set(u.busId, (seen.get(u.busId) ?? 0) + 1);
    for (const u of k.units) out.push(discoveryEntry(r.ip, u, base, label, { ambiguous: seen.get(u.busId) > 1 }));
  }
  out.push(...await bluetoothEntries(pluginConfig));
  out.push(...simulatedEntries());
  return out;
}

// ---------------------------------------------------------------- monitoring

class WisycomMonitoringAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.model = modelByProduct(device.product);
    const cfg = device.config ?? {};
    const fromId = /^net:([^:@~]+)(?::(\d+))?(?:@(\d+))?(?:~([0-9a-f]{8})(?:@(\d+))?)?$/.exec(String(device.id ?? '')) ?? [];
    this.address = num(cfg.address, device.transport?.address ?? num(fromId[3], undefined));
    this.busId = device.transport?.busId ?? (fromId[4] ? parseInt(fromId[4], 16) : undefined);
    this.input = device.transport?.input ?? (fromId[5] ? Number(fromId[5]) : undefined);
    const usbId = /^usb:(.+)$/.exec(String(device.id ?? ''));
    this.serialPath = cfg.serialPath || device.transport?.path || usbId?.[1] || null;
    this.password = typeof cfg.password === 'string' ? cfg.password : '';
    this.host = cfg.host || device.transport?.host || fromId[1] || '';
    // a port carried in the id is the one the unit was found on; otherwise the Data port setting, else the usual port
    this.port = fromId[2] ? Number(fromId[2]) : num(cfg.port, device.transport?.port ?? DEFAULT_PORT);
    // a simulated unit: connect to the simulator itself, whatever address it is shown at
    this.simKey = /^sim:(.+)$/.exec(String(device.id ?? ''))?.[1] ?? null;
    this.simulated = this.simKey !== null;
    // a Bluetooth unit: known by its serial number
    this.bluetooth = /^bt:(.+)$/.exec(String(device.id ?? ''))?.[1] ?? null;
    if (this.bluetooth) { this.host = `bt:${this.bluetooth}`; this.port = 0; this.serialPath = null; }
    this.refreshMs = Math.max(1000, num(this.pluginConfig.refreshIntervalMs, 5000));
    this.meterMs = Math.max(100, num(this.pluginConfig.meterIntervalMs, 250));
    this.meterTimer = null;
    this.metering = false;
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
    this.timer = null;
    this.link = null;
    this.unit = null;
    this.refreshing = false;
  }

  #report = (key, value) => this.onState?.(key, value);

  #run(action, fn, command) {
    return this.diagnostics ? this.diagnostics.run(action, fn, command) : fn();
  }

  async open() {
    if (!this.model) throw new Error(`unknown product ${this.device.product}`);
    if (this.simulated) {
      if (this.pluginConfig.simulate !== true) throw new Error('Simulated units are off: turn on "Simulated units" in the plugin settings.');
      const running = await startSimulation();
      const unit = running.get(this.simKey) ?? running.get(this.model.id);
      if (!unit) throw new Error(`no simulated ${this.model.name}`);
      this.host = '127.0.0.1';
      this.port = unit.port;
      this.busId = unit.busId;
    }
    if (!this.host && !this.serialPath) throw new Error('no address or USB port for this unit');
    const LinkClass = linkClassFor(this.model);
    if (LinkClass && this.serialPath) throw new Error(`${this.model.name} connects over Ethernet only`);
    if (this.bluetooth) {
      if (this.pluginConfig.bluetooth !== true) throw new Error(BLUETOOTH_OFF);
      if (this.model.driver !== 'bfl1') throw new Error(`${this.model.name} does not connect over Bluetooth`);
      const serial = this.bluetooth, model = this.model;
      this.link = pool.acquire(this.host, this.port, { ...BLUETOOTH_LINK_RULES, open: () => bluetooth().openStream(serial, model) });
    } else {
      this.link = this.serialPath ? pool.acquire({ path: this.serialPath }) : pool.acquire(this.host, this.port, LinkClass ? { LinkClass } : undefined);
    }
    try {
      await this.link.connect();
    } catch (err) {
      this.#release();
      throw new Error(await this.#whyNoConnection(err));
    }
    try {
      if (this.pluginConfig.diagnosticLogging === true) {
        this.diagnostics = await startDiagnostics(this.model.id, this.simulated).catch(() => {
          console.error('[wisycom] Could not open the diagnostic file');
          return null;
        });
      }
      const info = await this.#run('initialize', () => this.#start());
      this.diagnostics?.record('identity', { firmware: info.identity?.firmware });
      return info;
    } catch (err) {
      // a failed open leaves nothing behind: the unit is free for another controller
      await this.close();
      throw err;
    }
  }

  async #start() {
    this.onLost = () => this.onFatal?.(new Error(`lost the connection to ${this.host || this.serialPath}`));
    this.link.on('lost', this.onLost);
    const netv21 = speaksNetv21(this.model) && !opensOwnSession(this.model);
    let id = null, firmware = null;
    if (netv21) {
      // the session is opened with the unit password when one is set, else with the model's default if it has one
      const word = this.password || DEFAULT_SESSION_PASSWORD[this.model.id] || '';
      const psw = word ? Buffer.from(word, 'latin1') : null;
      let opened = null;
      try {
        opened = await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.OPEN, psw, { tries: 1, timeoutMs: 800 });
      } catch {}
      id = await identify(this.link, { protocols: ['netv21'] });
      // nothing that speaks this unit's protocol is there: do not show a dead device as connected
      if (!id) throw new Error(`${this.host || this.serialPath} does not answer as a Wisycom unit`);
      // the unit says whether the session is open: one byte with bit 0 clear
      if (!sessionOpened(opened)) {
        throw new Error(`${this.host || this.serialPath} did not open a session${word ? ' (check the Unit password device setting)' : ''}`);
      }
      // the MATF and the BFLx2 answer with the five-byte version layout
      firmware = await firmwareVersionOf(this.link, 'netv21', 0, { fiveByte: this.model.id === 'matf' || this.model.id === 'bflx2' });
    }
    const netv2 = this.model.driver === 'mfl';
    if (netv2) id = await identify(this.link, { protocols: ['netv2'] });
    if ((netv21 || netv2) && modelFromIdName(id?.name)?.id !== this.model.id) {
      throw new Error(`expected ${this.model.name} at ${this.host}, received ${id?.name || 'no model ID'}`);
    }
    // a Bluetooth unit is paired with, and its connection opened, before anything else is asked of it
    if (this.bluetooth) await bluetooth().establish(this.link, this.model);
    const Device = deviceClassFor(this.model);
    this.unit = new Device({
      link: this.link, model: this.model, report: this.#report, base: this.address ?? this.model.base, busId: this.busId, input: this.input,
      password: this.password, firmware,
      // chargers reach each docked transmitter on its own port, shared with that transmitter's device
      openSlot: this.host ? (slot) => pool.acquire(this.host, this.port + slot) : null,
      releaseSlot: (l) => pool.release(l),
    });
    const answeredBefore = this.link.answered ?? 0;
    await this.unit.open?.();
    // a driver that reads the unit's ID itself: say so when it is another model than the one added
    const said = this.unit.id?.name ? modelFromIdName(this.unit.id.name) : null;
    const warnings = [];
    if (said && said.id !== this.model.id) {
      warnings.push({ id: 'model-mismatch', severity: 'warning', message: `${this.host || this.serialPath} reports ${this.unit.id.name}, added as ${this.model.name}` });
    }
    // the unit has opened: its pairing is kept for the next connection
    if (this.bluetooth && !bluetooth().remember(this.link)) {
      warnings.push({ id: 'bluetooth-pairing-not-kept', severity: 'warning', message: 'The pairing could not be kept in this plugin\'s folder: the connection will have to be approved on the unit again after SoundBase restarts.' });
    }
    if (warnings.length) this.onWarnings?.(warnings);
    await this.unit.refresh();
    // drivers read what they can and carry on when a read fails: a unit that has not answered a single request
    // is not there (or not this model), and is not shown as connected
    if ((this.link.answered ?? 1) === answeredBefore && !netv21) {
      throw new Error(`${this.host || this.serialPath} did not answer as a ${this.model.name}`);
    }
    this.#report('connection', { connected: true });
    this.timer = setInterval(() => this.#tick(), this.refreshMs);
    if (this.model.status || this.model.driver) this.meterTimer = setInterval(() => this.#meters(), this.meterMs);
    const settings = arrangeSettings(this.unit.properties(), this.unit.propertyGroups());
    return {
      channelCount: this.unit.channelCount ?? this.model.traits?.channelCount ?? 0,
      properties: settings.properties,
      propertyGroups: settings.propertyGroups,
      identity: this.unit.identity?.() ?? { model: id?.name || this.model.name, firmware: this.unit.versions?.app ?? firmware?.text ?? undefined },
    };
  }

  #release() {
    if (!this.link) return;
    if (this.onLost) this.link.off('lost', this.onLost);
    this.onLost = null;
    pool.release(this.link);
    this.link = null;
  }

  async #whyNoConnection(err) {
    if (this.bluetooth) return err.message;
    if (this.serialPath) {
      return /EBUSY|EACCES|resource busy|access denied/i.test(err.message)
        ? `${this.serialPath} is in use by another application (one controller at a time).`
        : `cannot open ${this.serialPath} (${err.message}). Is the unit plugged in?`;
    }
    // the unit's network module says whether its data connection is taken, and names the address that holds it
    const seen = await tibbo.echo({ targets: [this.host], broadcast: false, timeoutMs: 400 }).catch(() => []);
    if (seen.find((r) => r.ip === this.host)?.connection === 'tcp') {
      const st = await tibbo.status(this.host).catch(() => null);
      return `${this.host} is controlled by another application${st?.peerIp ? ` at ${st.peerIp}` : ''}. ` +
        'Close it there, or add the unit only once (one controller at a time).';
    }
    return `cannot connect to ${this.host}:${this.port} (${err.message})`;
  }

  async #tick() {
    if (this.refreshing || !this.unit) return;
    this.refreshing = true;
    try {
      await this.#run('refresh', () => this.unit.refresh());
      // a finished antenna scan changes the host's antenna list: read it again over this connection,
      // since discovery does not open a unit this plugin is already connected to
      if (this.unit?.takeScanFinished?.() && this.host) await relistAntennas(this.host, this.port, this.link, this.model);
    } catch (err) {
      // a refresh cut short by close() is not a lost unit: nothing is reported once this device has been closed
      if (this.unit && !this.link?.connected) this.onFatal?.(err);
    } finally {
      this.refreshing = false;
    }
  }

  async #meters() {
    if (this.metering || !this.unit) return;
    this.metering = true;
    try {
      await this.#run('status', () => this.unit.pollStatus());
    } catch {
      // a missed reading; the next one follows
    } finally {
      this.metering = false;
    }
  }

  async setProperty(command) {
    if (!this.unit) throw new HttpError(503, 'device_unavailable', 'not open');
    try {
      const property = this.unit.properties().find(p => p.id === command.propertyId);
      const trace = { ...command, propertyId: property?.id ?? (command.propertyId === 'channelName' ? 'channelName' : 'unknown') };
      await this.#run('set', () => this.unit.set(command), trace);
    } catch (err) {
      if (err.status === 400) throw new HttpError(400, 'bad_request', err.message);
      throw err;
    }
  }

  async close() {
    clearInterval(this.timer);
    clearInterval(this.meterTimer);
    this.timer = null;
    this.meterTimer = null;
    if (this.link) {
      try { await this.unit?.close?.(); } catch {}
      // the unit's session is closed only by its last user: other devices may still be working through it
      // (a device reached through a unit that speaks this command set closes that unit's session when it is the last)
      const netv21 = speaksNetv21(this.model) || this.link.protocol === 'netv21';
      if (netv21 && pool.users(this.link) <= 1 && this.link.connected) {
        try { await this.link.netv21(0, GROUP.SYSTEM, SYSTEM.CLOSE, null, { tries: 1, timeoutMs: 300 }); } catch {}
      }
    }
    this.#release();
    this.unit = null;
    await this.diagnostics?.close();
  }
}

export function createMonitoringAdapter(device, pluginConfig) {
  return new WisycomMonitoringAdapter(device, pluginConfig);
}
