// Asking a unit what it is, and for a rack, what is in its slots.
//
// A rack's slot modules (MRK16: MCR54 or MCR54-D) are separate units reached on
// the rack's data port + slot number (2102..2105 when the rack is on 2101). The
// rack lists what each slot holds in a read-only table entry, so the modules are
// found without opening their ports.

import { Link } from './link.js';
import { identify } from './identify.js';
import { DataListClient, loadTable } from './datalist/datalist.js';
import { modelFromIdName, modelById, productId } from './models.js';
import { listHostAntennas } from './powerline/index.js';

async function closeProbe(link) {
  const socket = link.socket;
  const closed = socket && (!socket.destroyed || socket.closed === false)
    ? new Promise((resolve) => socket.once('close', resolve)) : Promise.resolve();
  link.close();
  await closed;
}

/**
 * Connects briefly to one unit and closes again.
 * @returns {Promise<Array<{ port: number, model: object, product: string, slot?: number }>>}
 *   the unit itself first, then any slot modules; [] when nothing answers
 */
export async function probeUnit(ip, port, { timeoutMs = 700, connectTimeoutMs = 1500, path = null } = {}) {
  const link = new Link(path ? { path, timeoutMs, tries: 1 } : { host: ip, port, timeoutMs, tries: 1, connectTimeoutMs });
  try {
    await link.connect();
    const id = await identify(link, { timeoutMs });
    const model = id && modelFromIdName(id.name);
    if (!model) return [];
    const found = [{ port, model, product: productId(model) }];
    // powered antennas on the unit's inputs, reached through this same connection
    for (const a of await listHostAntennas(link, model, modelById, productId, id.name)) found.push({ port, ...a });
    return found;
  } catch {
    return [];
  } finally {
    await closeProbe(link);
  }
}
