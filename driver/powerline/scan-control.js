// The powered-antenna scan of a NETv21 host (the SPLs and the MATF): start it on all inputs, on the inputs whose
// booster is powered, or on one input (the SPL's 1A, 1B, 2A, 2B; the MATF's coaxial input slots), see whether it is running, stop it. The host powers all its inputs off while it scans.
// Settings: antennaScanStart (a choice that starts a scan and goes back to None), antennaScanRunning (on while the
// host scans; switching it off stops the scan).

import { PowerLineHost } from './host.js';

export const SCAN_NONE = 'None';
export const SCAN_ALL = 'All inputs';
export const SCAN_BOOSTED = 'Inputs with booster power';
export const SCAN_GROUP = { id: 'antennaScan', label: 'Powered antenna scan', collapsed: true };

export class ScanControl {
  /**
   * @param {() => Array<{ label: string, index: number }>} [o.inputs]  the inputs that can be scanned one at a time
   */
  constructor({ link, report, unitKey, name = '', inputs = () => [] }) {
    this.inputs = inputs;
    // the unit this control belongs to has had its session opened over this connection already
    this.host = new PowerLineHost(link, { protocol: 'netv21', name, sessionOpen: true });
    this.report = report;
    this.unitKey = unitKey;
    this.running = null;
    this.finished = false;
  }

  properties() {
    const dev = (id, label, access, value) => ({ id, label, group: SCAN_GROUP.id, scope: 'device', access, stateBinding: { key: this.unitKey, path: [id] }, value });
    return [
      dev('antennaScanStart', 'Start antenna scan (all inputs are powered off during the scan)', 'readWrite', {
        type: 'enum', options: [SCAN_NONE, SCAN_ALL, SCAN_BOOSTED, ...this.inputs().map((i) => `Input ${i.label}`)],
      }),
      dev('antennaScanRunning', 'Scan running', 'readWrite', { type: 'boolean' }),
    ];
  }

  handles(propertyId) {
    return propertyId === 'antennaScanStart' || propertyId === 'antennaScanRunning';
  }

  async set({ propertyId, value }) {
    if (propertyId === 'antennaScanStart') {
      const one = this.inputs().find((i) => value === `Input ${i.label}`);
      if (one) await this.host.startScan({ input: one.index });
      else if (value === SCAN_ALL || value === SCAN_BOOSTED) await this.host.startScan({ boostedOnly: value === SCAN_BOOSTED });
    } else if (propertyId === 'antennaScanRunning' && (value === false || value === 'false')) {
      await this.host.stopScan();
    }
    await this.refresh();
  }

  /** Whether the host is scanning, reported with the start choice back at None. */
  async refresh() {
    const now = await this.host.scanning({ fresh: true });
    if (this.running === true && now === false) this.finished = true;
    this.running = now;
    this.report(this.unitKey, { antennaScanStart: SCAN_NONE, antennaScanRunning: now });
  }

  /** True once after a scan has ended: the host's antenna list has changed and should be read again. */
  takeFinished() {
    const f = this.finished;
    this.finished = false;
    return f;
  }
}
