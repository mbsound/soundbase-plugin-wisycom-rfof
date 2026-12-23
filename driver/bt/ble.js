// The plugin's side of Bluetooth: it runs the Bluetooth worker (driver/bt/worker/ble-worker.cjs) as a
// process of its own, and keeps the plugin running whatever happens to that process.
//
//   startScan()        starts the worker if it is not running and asks it to scan; false when Bluetooth
//                      cannot be used (the reason is in `problem`)
//   'adv' events       every advertisement the worker passes on: { peripheral, rssi, manufacturerData, at }
//   connect(id)        a stream to one unit, with what a Link needs: write(buf), destroy(), destroyed,
//                      readyState, 'data' and 'close' events
//
// The worker is started only when it is first needed. A call that is not answered in time means the worker is
// stuck: it is killed, every open stream closes, and the next use starts a fresh one. The one exception is a
// call about a single unit (a write, the keep-alive, a disconnect) while other units are connected: that call
// alone fails, so only that unit's stream closes and the others stay; a worker that has stopped answering
// altogether is still found by the regular check and killed. A worker that keeps dying straight after it starts
// (Bluetooth not permitted, or no Bluetooth library for this computer) is left alone for a growing while before
// it is tried again.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./worker/ble-worker.cjs', import.meta.url));

/** The calls that concern one unit only. */
const UNIT_CALLS = new Set(['write', 'keepAlive', 'disconnect']);

/** How the adapter states read in a message. */
const STATE_TEXT = {
  poweredOff: 'Bluetooth is switched off on this computer',
  unauthorized: 'SoundBase is not allowed to use Bluetooth on this computer',
  unsupported: 'this computer has no Bluetooth that can be used',
  resetting: 'Bluetooth is restarting',
  unknown: 'Bluetooth is not ready',
};

class BleStream extends EventEmitter {
  constructor(manager, peripheral, mtu) {
    super();
    this.manager = manager;
    this.peripheral = peripheral;
    this.mtu = mtu;
    this.destroyed = false;
    this.readyState = 'open';
  }

  /** One call is one write to the unit: a frame is never split or joined with another. */
  write(buf) {
    if (this.destroyed) return false;
    this.manager.call('write', { peripheral: this.peripheral, hex: Buffer.from(buf).toString('hex') }).catch(() => this.destroy());
    return true;
  }

  /** Starts the repeated stream mode write that keeps the unit's stream open. */
  keepAlive(everyMs) {
    if (this.destroyed) return Promise.resolve();
    return this.manager.call('keepAlive', { peripheral: this.peripheral, ...(everyMs ? { everyMs } : {}) });
  }

  destroy() {
    if (this.destroyed) return;
    this.manager.release(this);
  }

  /** Marks the stream closed and says so; the worker's side is dealt with by the manager. */
  closed() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.readyState = 'closed';
    this.emit('close');
  }
}

export class BleManager extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {string} [o.workerPath]       the worker script
   * @param {number} [o.callTimeoutMs]    how long the worker has to answer a call before it is killed
   * @param {number} [o.connectTimeoutMs] the same for a connect, which takes longer
   * @param {number} [o.pingEveryMs]      how often an idle worker is checked
   * @param {number} [o.retryMs]          the first wait before a worker that died at once is started again
   * @param {number} [o.retryMaxMs]       the longest such wait
   * @param {number} [o.quickDeathMs]     a worker that lives less than this died "at once"
   */
  constructor({ workerPath = WORKER, callTimeoutMs = 8000, connectTimeoutMs = 15000, pingEveryMs = 5000,
    retryMs = 2000, retryMaxMs = 60000, quickDeathMs = 5000, env = null } = {}) {
    super();
    this.workerPath = workerPath;
    this.callTimeoutMs = callTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.pingEveryMs = pingEveryMs;
    this.retryMs = retryMs;
    this.retryMaxMs = retryMaxMs;
    this.quickDeathMs = quickDeathMs;
    this.env = env;
    this.child = null;
    this.pending = new Map();
    this.streams = new Map();
    this.nextId = 1;
    this.state = 'unknown';
    this.scanning = false;
    /** Why Bluetooth cannot be used right now, or null. */
    this.problem = null;
    this.failures = 0;
    this.notBefore = 0;
    this.starts = 0;
    this.pingTimer = null;
    this.connecting = 0;
    this.workerProblem = null;
  }

  get running() { return this.child !== null; }

  // ---------------------------------------------------------------- the worker

  #start() {
    if (this.child) return;
    if (Date.now() < this.notBefore) throw new Error(this.problem ?? 'Bluetooth is not available');
    let child;
    try {
      // pipes of its own: the plugin's stdin belongs to the host
      child = spawn(process.execPath, [this.workerPath], { stdio: ['pipe', 'pipe', 'pipe'], env: this.env ?? process.env, windowsHide: true });
    } catch (err) {
      this.#failed(`the Bluetooth helper could not be started (${err.message})`);
      throw new Error(this.problem);
    }
    this.child = child;
    this.starts++;
    const startedAt = Date.now();
    let said = '';
    let lines = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      lines += chunk;
      let at;
      while ((at = lines.indexOf('\n')) >= 0) {
        const line = lines.slice(0, at);
        lines = lines.slice(at + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (this.child === child) this.#message(m);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { said = (said + chunk).slice(-400); });
    child.stdin.on('error', () => {});
    child.on('error', () => {});
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      clearInterval(this.pingTimer);
      this.pingTimer = null;
      this.state = 'unknown';
      this.scanning = false;
      const how = signal ? `stopped by ${signal}` : `ended with code ${code}`;
      const died = new Error(`the Bluetooth helper ${how}`);
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(died); }
      this.pending.clear();
      for (const s of [...this.streams.values()]) { this.streams.delete(s.peripheral); s.closed(); }
      if (!child.wanted && Date.now() - startedAt < this.quickDeathMs) {
        this.#failed(this.workerProblem ?? `Bluetooth cannot be used on this computer (the Bluetooth helper ${how})`);
      } else if (!child.wanted) {
        this.failures = 0;
      }
      this.workerProblem = null;
      this.emit('down');
    });
    this.pingTimer = setInterval(() => { this.call('ping').catch(() => {}); }, this.pingEveryMs);
    this.pingTimer.unref?.();
  }

  /** Notes a failed start and when the next one may be tried. */
  #failed(problem) {
    this.problem = problem;
    this.failures++;
    this.notBefore = Date.now() + Math.min(this.retryMaxMs, this.retryMs * 2 ** (this.failures - 1));
  }

  #message(m) {
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m);
      else p.reject(new Error(m.error || 'the Bluetooth helper refused the request'));
      return;
    }
    switch (m.event) {
      case 'state':
        this.state = m.state;
        if (m.state === 'poweredOn') { this.problem = null; this.failures = 0; }
        else this.scanning = false;
        this.emit('state', m.state);
        break;
      case 'adv':
        if (typeof m.peripheral !== 'string') break;
        this.emit('adv', {
          peripheral: m.peripheral, rssi: Number.isFinite(m.rssi) ? m.rssi : null,
          manufacturerData: Buffer.from(String(m.manufacturerData ?? ''), 'hex'), at: Date.now(),
        });
        break;
      case 'data':
        this.streams.get(m.peripheral)?.emit('data', Buffer.from(String(m.hex ?? ''), 'hex'));
        break;
      case 'disconnected': {
        const s = this.streams.get(m.peripheral);
        if (s) { this.streams.delete(m.peripheral); s.closed(); }
        break;
      }
      case 'error':
        this.workerProblem = `Bluetooth cannot be used: ${m.message}`;
        break;
      default:
    }
  }

  /**
   * One request to the worker. A worker that does not answer in time is killed, unless the call is about one
   * unit and other units are connected: then this call fails by itself.
   */
  call(op, args = {}, timeoutMs = this.callTimeoutMs) {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child) { reject(new Error(this.problem ?? 'the Bluetooth helper is not running')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.child !== child) return;
        if (UNIT_CALLS.has(op) && [...this.streams.keys()].some((p) => p !== args.peripheral)) {
          // the other units are left alone: only this call fails
          if (this.pending.delete(id)) reject(new Error('the Bluetooth helper did not answer for this unit'));
          return;
        }
        // stuck: the exit that follows fails this call and every other
        child.kill('SIGKILL');
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n', (err) => {
        if (!err || !this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('the Bluetooth helper is not running'));
      });
    });
  }

  /** Why Bluetooth cannot be used, in a sentence. */
  why() {
    return this.problem ?? (this.state !== 'poweredOn' ? STATE_TEXT[this.state] ?? `Bluetooth is ${this.state}` : 'Bluetooth is not available');
  }

  // ---------------------------------------------------------------- scanning

  /** True when the worker is scanning or will be as soon as Bluetooth is on. Never throws. */
  async startScan() {
    // nothing scans while a connection is being made; scanning is asked for again afterwards
    if (this.connecting > 0) return true;
    try {
      this.#start();
      const r = await this.call('scan');
      this.scanning = r.scanning === true;
      if (r.state) this.state = r.state;
      return true;
    } catch (err) {
      this.problem ??= `Bluetooth cannot be used (${err.message})`;
      return false;
    }
  }

  async stopScan() {
    if (!this.child) return;
    this.scanning = false;
    try { await this.call('stopScan'); } catch { /* the worker is gone: nothing is scanning */ }
  }

  // ---------------------------------------------------------------- connections

  /** Connects to a unit the worker has seen and resolves with its stream. */
  async connect(peripheral) {
    if (this.streams.has(peripheral)) throw new Error('this unit is already connected');
    this.#start();
    // the worker stops scanning for a connection
    this.scanning = false;
    this.connecting++;
    let r;
    try {
      r = await this.call('connect', { peripheral }, this.connectTimeoutMs);
    } finally {
      this.connecting--;
    }
    const stream = new BleStream(this, peripheral, r.mtu ?? null);
    this.streams.set(peripheral, stream);
    return stream;
  }

  /** Closes a stream from this side. */
  release(stream) {
    if (this.streams.get(stream.peripheral) === stream) {
      this.streams.delete(stream.peripheral);
      if (this.child) this.call('disconnect', { peripheral: stream.peripheral }).catch(() => {});
    }
    stream.closed();
  }

  /** Stops the worker. Open streams close. */
  async shutdown() {
    const child = this.child;
    if (!child) return;
    child.wanted = true;
    await new Promise((resolve) => {
      const t = setTimeout(() => child.kill('SIGKILL'), 1000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      // the worker lets go of every unit and leaves when its input ends
      child.stdin.end();
    });
  }
}
