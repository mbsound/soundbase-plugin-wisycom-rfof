// The adapter through the real shell over HTTP, against a fake unit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS, normalizeWarnings } from '@soundbase/plugin-contract';
import { MODELS, productId, createMonitoringAdapter } from '../adapter.js';
import { startFakeUnit, receiverStatusBlock } from '../driver/fake/fake-unit.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {}
  })();
  return { records, close: () => controller.abort() };
}

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const stateFor = (records, id, key) =>
  records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key);
const latest = (s, id, key) => stateFor(s.records, id, key).at(-1)?.value;

test.after(() => handle.close());

test('every product in the catalog is declared in the manifest, and nothing else', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId).sort();
  assert.deepEqual(declared, MODELS.map(productId).sort());
  for (const p of manifest.products) assert.equal(p.manufacturer.id, 'wisycom');
});

test('every channel meter, light and reading in a layout is labelled', async () => {
  const withLayout = manifest.products.filter((p) => p.layout);
  assert.equal(withLayout.length, manifest.products.length, 'every antenna device has a card');
  for (const p of withLayout) {
    for (const n of p.layout.channel) {
      if (['meter', 'indicator', 'value'].includes(n.type)) assert.ok(n.label && n.label.trim(), `${p.deviceTypeId} ${n.bind} has a label`);
    }
  }
  const byId = (id) => manifest.products.find((p) => p.deviceTypeId === `plugin:wisycom-rfof/${id}`).layout.channel;
  assert.deepEqual(byId('bfa').slice(0, 2).map((n) => n.label), ['Gain', 'Filter']);
});

test('units behind another unit leave host out of transport, so the host does not refuse a second device at one IP', async () => {
  const { discoveryEntry } = await import('../adapter.js');
  const { modelById } = await import('../driver/models.js');
  const m = (id) => ({ model: modelById(id), product: `plugin:wisycom-rfof/${id}` });
  const host = discoveryEntry('192.0.2.12', { port: 2101, ...m('matf') }, 2101, 'MATF');
  assert.equal(host.id, 'net:192.0.2.12');
  assert.equal(host.transport.host, '192.0.2.12');
  const ant = discoveryEntry('192.0.2.12', { port: 2101, busId: 0x42, input: 3, side: 'B', ...m('bfa') }, 2101, 'MATF');
  assert.equal(ant.id, 'net:192.0.2.12~00000042');
  assert.equal(ant.name, 'BFA on MATF input 3B');
  assert.equal(ant.transport.host, undefined);
  // every address field is offered only when adding by hand, so a discovered unit connects without a prompt
  for (const f of manifest.deviceConfigFields) assert.equal(f.manualOnly, true, f.id);
});

test('the same antenna bus id on two inputs gives two distinct ids, each carrying its input', async () => {
  const { discoveryEntry } = await import('../adapter.js');
  const { modelById } = await import('../driver/models.js');
  const a = { port: 2101, busId: 0x42, model: modelById('bfa'), product: 'plugin:wisycom-rfof/bfa' };
  const one = discoveryEntry('192.0.2.30', { ...a, input: 1, side: 'A' }, 2101, 'MATF', { ambiguous: true });
  const two = discoveryEntry('192.0.2.30', { ...a, input: 3, side: 'B' }, 2101, 'MATF', { ambiguous: true });
  assert.equal(one.id, 'net:192.0.2.30~00000042@1');
  assert.equal(two.id, 'net:192.0.2.30~00000042@3');
  assert.equal(two.transport.input, 3);
  // an unambiguous antenna keeps the shorter id
  assert.equal(discoveryEntry('192.0.2.30', { ...a, input: 1, side: 'A' }, 2101, 'MATF').id, 'net:192.0.2.30~00000042');
});

test('a unit is taken up only when its network module names one of this plugin\'s products', async () => {
  const { netModelFor } = await import('../driver/models.js');
  for (const [product, id] of [['MFL', 'mfl'], ['MFLC', 'mflc'], ['MATF', 'matf'], ['BFLx2', 'bflx2'], ['BFLT2', 'bflx2'], ['BFLR2', 'bflx2']]) assert.equal(netModelFor(product)?.id, id, product);
  for (const product of ['MAT288', 'SPL2208', 'MRK980', 'BFLT1', '', undefined]) assert.equal(netModelFor(product), null, String(product));
});

test('a unit found on another data port carries that port in its id, and is opened on it', async () => {
  const { discoveryEntry, createMonitoringAdapter } = await import('../adapter.js');
  const { modelById } = await import('../driver/models.js');
  const u = { model: modelById('matf'), product: 'plugin:wisycom-rfof/matf' };
  // the module announced port 3000 and the unit answered there
  const e = discoveryEntry('192.0.2.13', { port: 3000, ...u }, 3000, 'MATF');
  assert.equal(e.id, 'net:192.0.2.13:3000');
  assert.equal(e.transport.port, 3000);
  // the adapter is given the id, the product and the device settings only
  const found = createMonitoringAdapter({ id: e.id, product: e.product, config: {} }, {});
  assert.equal(found.host, '192.0.2.13');
  assert.equal(found.port, 3000);
  // a Data port setting filled with the usual port does not replace the port the unit was found on
  assert.equal(createMonitoringAdapter({ id: e.id, product: e.product, config: { port: 2101 } }, {}).port, 3000);
  // the usual port stays out of the id; a unit added by hand uses its Data port setting
  const usual = discoveryEntry('192.0.2.13', { port: 2101, ...u }, 2101, 'MATF');
  assert.equal(usual.id, 'net:192.0.2.13');
  assert.equal(createMonitoringAdapter({ id: usual.id, product: usual.product, config: {} }, {}).port, 2101);
  assert.equal(createMonitoringAdapter({ id: 'dev:1', product: e.product, config: { host: '192.0.2.14', port: 4000 } }, {}).port, 4000);
});

test('the unit\'s session is closed by whichever device lets go of the connection last, an antenna included', async () => {
  const { startFakeUnit } = await import('../driver/fake/fake-unit.js');
  const { fakeAntenna, netv21AntennaHandler } = await import('../driver/fake/xfa-fake.js');
  const { createMonitoringAdapter } = await import('../adapter.js');
  const antenna = fakeAntenna({ model: 'bfa', busId: 0x42, input: 1, side: 'A' });
  const unit = await startFakeUnit({ model: 'matf', name: 'MATF', extra: netv21AntennaHandler([antenna], { beginEnd: true }) });
  const quiet = { refreshIntervalMs: 60_000, meterIntervalMs: 60_000 };
  const host = createMonitoringAdapter({ id: `net:127.0.0.1:${unit.port}`, product: 'plugin:wisycom-rfof/matf', config: {} }, quiet);
  const behind = createMonitoringAdapter({ id: `net:127.0.0.1:${unit.port}~00000042`, product: 'plugin:wisycom-rfof/bfa', config: {} }, quiet);
  const closes = () => unit.log.filter((l) => l.dst === 0 && l.group === 0 && l.cmd === 1).length;
  try {
    await host.open();
    await behind.open();
    assert.equal(unit.connections(), 1, 'one connection for both');
    // the unit itself goes first: the antenna still works through the session, so it stays open
    await host.close();
    assert.equal(closes(), 0);
    assert.equal(unit.connections(), 1);
    // the antenna is the last one out: it closes the session before the connection goes
    await behind.close();
    assert.equal(closes(), 1);
  } finally {
    await host.close().catch(() => {});
    await behind.close().catch(() => {});
    await unit.close();
  }
});

test('a refresh cut short by closing the device is not reported as a lost unit', async () => {
  const { startFakeUnit } = await import('../driver/fake/fake-unit.js');
  const { createMonitoringAdapter } = await import('../adapter.js');
  const unit = await startFakeUnit({ model: 'matf', name: 'MATF' });
  const adapter = createMonitoringAdapter({ id: `net:127.0.0.1:${unit.port}`, product: 'plugin:wisycom-rfof/matf', config: {} }, { refreshIntervalMs: 1000, meterIntervalMs: 60_000 });
  const fatal = [];
  adapter.onFatal = (err) => fatal.push(err.message);
  const until = async (check, what) => {
    for (const deadline = Date.now() + 10_000; !check();) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  try {
    await adapter.open();
    // the next refresh hangs until it is told to fail, as one does whose connection is closed under it
    let fail = null;
    adapter.unit.refresh = () => new Promise((_, reject) => { fail = reject; });
    await until(() => fail, 'the next refresh to start');
    await adapter.close();
    fail(new Error('link closed'));
    await until(() => adapter.refreshing === false, 'the refresh to end');
    assert.deepEqual(fatal, []);
  } finally {
    await adapter.close().catch(() => {});
    await unit.close();
  }
});

test('a unit is known by the exact name of one of this plugin\'s products; any other name starting MFL is an MFL', async () => {
  const { modelFromIdName, netModelFor } = await import('../driver/models.js');
  for (const [name, id] of [['MATF', 'matf'], ['BFLx2', 'bflx2'], ['BFLR2', 'bflx2'], ['BFLT2', 'bflx2'], ['PFL-x', 'bflx2'], ['PFL-T', 'bflx2'], ['PFL-R', 'bflx2'],
    ['MFL', 'mfl'], ['MFLC', 'mflc'], ['MFL-2', 'mfl'], ['MFLX', 'mfl']]) assert.equal(modelFromIdName(name)?.id, id, name);
  for (const name of ['matf', 'BFLX2', 'PFL-X', 'MATF2', ' MATF', 'mfl', 'MF', 'MAT288', '', undefined]) assert.equal(modelFromIdName(name), null, String(name));
  // the product a network module announces is compared whole, letter case included
  for (const product of ['BFLX2', 'PFL-X', 'matf', 'MFL-2', ' MFL']) assert.equal(netModelFor(product), null, product);
});
