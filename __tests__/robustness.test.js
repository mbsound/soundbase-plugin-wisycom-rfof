// What every product does when the unit at its address does not behave:
//   - accepts the connection but never answers (wrong device, hung unit)
//   - answers with noise
// Opening must fail with a reason, in bounded time, and must let go of the
// connection so the unit is free for another controller.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { MODELS, productId, createMonitoringAdapter } from '../adapter.js';

async function startServer(onData) {
  const sockets = new Set();
  let everConnected = 0;
  const server = net.createServer((s) => {
    everConnected++;
    sockets.add(s);
    s.on('data', (d) => onData?.(s, d));
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    open: () => sockets.size,
    connections: () => everConnected,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// units reached through another unit need that unit to answer first; they are covered by their own tests
const direct = MODELS.filter((m) => m.driver !== 'xfa');

for (const [what, onData] of [
  ['never answers', null],
  ['answers with noise', (s) => { try { s.write(Buffer.from([0x55, 0xaa, 0x00, 0xff, 0x13, 0x37, 0xc1, 0xc0, 0x01])); } catch {} }],
]) {
  for (const m of direct) {
    test(`${m.id}: a unit that ${what} fails to open and the connection is released`, async () => {
      const server = await startServer(onData);
      const adapter = createMonitoringAdapter(
        { id: `net:127.0.0.1:${server.port}`, product: productId(m), config: {} },
        { refreshIntervalMs: 1000, meterIntervalMs: 100 },
      );
      const states = [];
      adapter.onState = (k, v) => states.push([k, v]);
      adapter.onFatal = () => {};
      adapter.onWarnings = () => {};
      const started = Date.now();
      let opened = false, error = null;
      try {
        await adapter.open();
        opened = true;
      } catch (err) {
        error = err;
      }
      const took = Date.now() - started;
      try {
        assert.equal(opened, false, `${m.id} opened against a unit that ${what}`);
        assert.ok(error?.message, 'a reason is given');
        assert.ok(took < 20_000, `gave up after ${took} ms`);
        assert.ok(!states.some(([k, v]) => k === 'connection' && v?.connected), 'never reported as connected');
        await adapter.close().catch(() => {});
        await delay(100);
        assert.equal(server.open(), 0, 'the connection is closed');
      } finally {
        await adapter.close().catch(() => {});
        await server.close();
      }
    });
  }
}
