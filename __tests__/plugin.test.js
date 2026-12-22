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
