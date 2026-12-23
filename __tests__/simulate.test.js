// Simulated units: one for every product, started by the "Simulated units" setting, each
// opened through the real adapter exactly as SoundBase would open it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, productId, createMonitoringAdapter, discoverDevices } from '../adapter.js';
import { startSimulators } from '../driver/fake/simulate.js';

const quiet = { simulate: false, usbDiscovery: false, broadcastDiscovery: false };
const on = { ...quiet, simulate: true, refreshIntervalMs: 60_000, meterIntervalMs: 60_000 };
const deviceFor = (m) => ({ id: `sim:${m.id}`, product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.10.1', port: 2101 } });

test.after(async () => { await discoverDevices(quiet); });

test('every product has a simulated unit, each at its own address, and the antennas share the MATF', async () => {
  const sims = await startSimulators();
  try {
    const list = sims.list();
    // one for each product, and a second fiber link that receives
    assert.equal(list.length, MODELS.length + 1);
    assert.equal(new Set(list.map((u) => u.label)).size, list.length, 'no two units share an address');
    assert.deepEqual(list.filter((u) => u.model.id === 'bflx2').map((u) => u.key), ['bflx2', 'bflx2-rx']);
    assert.ok(list.every((u) => /^127\.0\.10\.\d+$/.test(u.label)));
    const matf = sims.get('matf');
    for (const id of ['bfa', 'lfa', 'adfa']) assert.equal(sims.get(id).port, matf.port, `${id} sits on the MATF`);
    assert.equal(new Set(['bfa', 'lfa', 'adfa'].map((id) => sims.get(id).busId)).size, 3);
  } finally {
    await sims.stop();
  }
});

test('discovery lists a simulated unit for every product when the setting is on, and none when it is off', async () => {
  const found = await discoverDevices(on);
  const simulated = found.filter((d) => d.id.startsWith('sim:'));
  assert.equal(simulated.length, MODELS.length + 1);
  assert.deepEqual([...new Set(simulated.map((d) => d.product))].sort(), MODELS.map(productId).sort());
  assert.equal(new Set(simulated.map((d) => d.transport.host)).size, simulated.length);
  assert.equal(new Set(simulated.map((d) => d.id)).size, simulated.length, 'each has its own id');
  assert.ok(simulated.every((d) => /\(simulated\)$/.test(d.name)));
  assert.equal((await discoverDevices(quiet)).filter((d) => d.id.startsWith('sim:')).length, 0);
});

test('a simulated unit will not open while the setting is off', async () => {
  const m = MODELS[0];
  const a = createMonitoringAdapter(deviceFor(m), quiet);
  await assert.rejects(a.open(), /Simulated units are off/);
});

for (const m of MODELS) {
  test(`${m.id}: the simulated unit opens and reports its settings`, async () => {
    const a = createMonitoringAdapter(deviceFor(m), on);
    const states = new Map();
    a.onState = (k, v) => states.set(k, v);
    a.onFatal = (e) => { throw e; };
    try {
      const info = await a.open();
      assert.equal(info.channelCount, m.traits?.channelCount ?? 0, 'channel count as declared');
      assert.ok(info.properties.length > 0, 'has settings');
      assert.ok(info.properties.every((p) => p.id && p.label && p.value?.type), 'every setting is complete');
      assert.equal(states.get('connection')?.connected, true);
      if (m.traits?.channelCount) {
        const names = states.get('channelName')?.channels;
        assert.ok(names && Object.keys(names).length >= 1, 'has channel names');
      }
    } finally {
      await a.close();
    }
  });
}

test('a simulated antenna is reached through the simulated MATF and can be changed', async () => {
  const m = MODELS.find((x) => x.id === 'bfa');
  const a = createMonitoringAdapter(deviceFor(m), on);
  const states = new Map();
  a.onState = (k, v) => states.set(k, v);
  try {
    const info = await a.open();
    assert.equal(info.identity.model, 'BFA');
    await a.setProperty({ propertyId: 'Gain', value: 12 });
    // the change is reported once the unit has been read back
    for (const deadline = Date.now() + 5000; states.get('x.wisycom-rfof.unit')?.Gain !== 12 && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 10));
    assert.equal(states.get('x.wisycom-rfof.unit').Gain, 12);
  } finally {
    await a.close();
  }
});
