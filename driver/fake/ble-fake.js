// Drives the stand-in Bluetooth library (ble-lib-fake.cjs) from a test: says which units are in range, and
// collects what the Bluetooth worker does to the library.
//
//   const fake = await startBleFake({ units: [{ id: 'p1', model: 'bflt1', name: 'FIBER TX', serial: { year: 24, week: 15, number: 1 },
//                                               passcode: 0x1234, token: 0x0042 }] });
//   fake.env             // WISYCOM_BLE_LIB and WISYCOM_BLE_FAKE_PORT, for the worker's environment
//   fake.log             // [{ what: 'scan' | 'connect' | 'write' | ..., ... }], in order
//   fake.send({ cmd: 'approve', id: 'p1' })
//   await fake.close()
//
// A unit: id (the name the computer's radio gives it), model, name, serial { year, week, number }, firmware,
// passcode, token, pairingEnabled, rssi, approve ('auto' | 'manual'), advEveryMs, and for odd cases noService,
// neverConnects, signs (the passcode its advertisements are signed with, when not its own).

import net from 'node:net';
import { fileURLToPath } from 'node:url';

const LIB = fileURLToPath(new URL('./ble-lib-fake.cjs', import.meta.url));

export async function startBleFake(config = {}) {
  const log = [];
  const sockets = new Set();
  let current = null;
  let workers = 0;
  const server = net.createServer((sock) => {
    sockets.add(sock);
    current = sock;
    workers++;
    let buffered = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buffered += chunk;
      let at;
      while ((at = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        try { const m = JSON.parse(line); if (m.log) log.push(m.log); } catch { /* not a line of ours */ }
      }
    });
    sock.on('close', () => { sockets.delete(sock); if (current === sock) current = null; });
    sock.on('error', () => {});
    sock.write(JSON.stringify({ config }) + '\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    env: { WISYCOM_BLE_LIB: LIB, WISYCOM_BLE_FAKE_PORT: String(server.address().port) },
    log,
    config,
    /** How many worker processes have loaded the library so far. */
    get workers() { return workers; },
    get connected() { return current !== null; },
    send: (m) => { current?.write(JSON.stringify(m) + '\n'); },
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}
