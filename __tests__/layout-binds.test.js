// Every item in a product's card layout must bind to something that product's
// driver actually reports. Each product with a layout is run against its fake
// unit, and every bind path (and every visibleWhen path) is resolved against
// the state reported for channel 1, the way the host resolves it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { MODELS, channelCountOf } from '../driver/models.js';
import { layoutFor } from '../driver/layouts.js';
import { deviceClassFor } from '../driver/families.js';
import { startFakeUnit, receiverStatusBlock } from '../driver/fake/fake-unit.js';
import { startMflFake } from '../driver/fake/mfl-fake.js';
import { fakeAntenna, netv21AntennaHandler } from '../driver/fake/xfa-fake.js';
import { matfUnit } from '../driver/fake/simulate.js';
import { startBfl1Fake } from '../driver/fake/bfl1-fake.js';

/** The host's bind resolution: longest key that exists first, so extension keys with dots match whole. */
function resolve(state, path) {
  let node = state, rest = path;
  while (rest) {
    if (node === null || typeof node !== 'object') return undefined;
    if (rest in node) return node[rest];
    let cut = -1;
    for (let i = rest.lastIndexOf('.'); i > 0; i = rest.lastIndexOf('.', i - 1)) {
      if (rest.slice(0, i) in node) { cut = i; break; }
    }
    if (cut === -1) return undefined;
    node = node[rest.slice(0, cut)];
    rest = rest.slice(cut + 1);
  }
  return node;
}

const rx14 = (n) => Buffer.concat([Buffer.alloc(2), ...Array.from({ length: n }, () => receiverStatusBlock({ battery: 80 }))]);

/** Starts the right fake for a model; resolves { port, close, extra? }. */
async function fakeFor(m) {
  switch (m.driver) {
    case 'mfl': return startMflFake({ variant: m.id, slots: ['RX', 'TX', 'RX', 'TX'] });
    case 'matf': return matfUnit();
    case 'bfl1': return startBfl1Fake({ model: m.id });
    case 'xfa': {
      const a = fakeAntenna({ model: m.id, busId: 0x77 });
      const unit = await startFakeUnit({ model: 'matf', name: 'MATF', extra: netv21AntennaHandler([a]) });
      return { ...unit, busId: 0x77 };
    }
    default: {
      const n = m.channels.length;
      const statusExt = m.status === 'rx14' ? (m.id === 'mrk980'
        ? Buffer.concat([rx14(n), ...Array.from({ length: n }, () => Buffer.from([0, 10, 20, 0, 0]))]) : rx14(n))
        : m.status === 'mpr' ? Buffer.concat([Buffer.alloc(2), Buffer.concat([receiverStatusBlock({}), Buffer.alloc(2)])])
        : m.status === 'rpu' ? Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])
        : m.status ? Buffer.from([0, 0, 0, 0, 0x0c, 0, 0, 0]) : null;
      return startFakeUnit({ model: m.table, name: m.ids[0], statusExt });
    }
  }
}

const withLayout = MODELS.filter((m) => layoutFor(m));

// products whose unit reports no live status at all: their card has nothing to bind meters to
const NO_LIVE_STATUS = new Set(['mpr30iem', 'mpr30ifb']);

for (const m of withLayout) {
  test(`${m.id}: every layout item binds to a reported field`, async () => {
    const unit = await fakeFor(m);
    const host = unit.host ?? '127.0.0.1';
    const link = new Link({ host, port: unit.port, timeoutMs: 400, tries: 1 });
    const state = {}; // key -> merged value
    const report = (key, value) => {
      const ch = value?.channels;
      if (ch) state[key] = { ...(state[key] ?? {}), ...Object.fromEntries(Object.entries(ch).map(([k, v]) =>
        [k, v !== null && typeof v === 'object' && !Array.isArray(v) ? { ...(state[key]?.[k] ?? {}), ...v } : v])) };
    };
    let dev;
    try {
      await link.connect();
      const Device = deviceClassFor(m);
      dev = new Device({
        link, model: m, report, base: m.base, busId: unit.busId, statusEveryMs: 0, slotBatteryEveryMs: 0,
        openSlot: (n) => new Link({ host, port: unit.port + n, timeoutMs: 400, tries: 1 }),
        releaseSlot: (l) => l.close(),
      });
      await dev.open?.();
      await dev.refresh();
      await dev.pollStatus?.();
      for (const channelIndex of Array.from({ length: channelCountOf(m) }, (_, i) => i + 1)) {
      const channel = {};
      for (const [key, v] of Object.entries(state)) channel[key] = v[channelIndex];
      const binds = [];
      let cells = 0; // the status cells this card shows with the state reported for it
      const shown = (w) => {
        if (!w) return true;
        const v = resolve(channel, w.bind);
        if ('equals' in w) return v === w.equals;
        if ('notEquals' in w) return v !== w.notEquals;
        if (Array.isArray(w.in)) return w.in.includes(v);
        return true;
      };
      const walk = (nodes) => {
        for (const n of nodes ?? []) {
          // a light shown by the colour of its own reading is on one card only: the reading is absent on the others
          if (n.visibleWhen?.bind && n.visibleWhen.bind !== n.bind) binds.push(n.visibleWhen.bind);
          if (!shown(n.visibleWhen)) continue;
          if (n.bind) binds.push(n.bind);
          if (['indicator', 'value', 'text'].includes(n.type) && !['detail', 'footer', 'primary'].includes(n.region)
            && !['channelName', 'frequency'].includes(n.bind)) cells += 1;
          if (n.children) walk(n.children);
        }
      };
      walk(layoutFor(m).channel);
      assert.ok(binds.length > 0);
      assert.ok(cells <= 8, `${m.id} card ${channelIndex} shows ${cells} status cells, at most 8`);
      const missing = binds.filter((b) => resolve(channel, b) === undefined);
      if (NO_LIVE_STATUS.has(m.id)) {
        assert.ok(missing.every((b) => b.startsWith('meters.') || b === 'battery'), `${m.id}: ${missing}`);
        return;
      }
      // a battery only exists while a transmitter reports one
      const allowed = new Set(['battery']);
      assert.deepEqual(missing.filter((b) => !allowed.has(b)), [], `${m.id}: not reported for channel ${channelIndex}: ${missing.join(', ')} (reported: ${
        Object.entries(channel).map(([k, v]) => (v && typeof v === 'object' ? `${k}{${Object.keys(v).join(',')}}` : k)).join(' ')})`);
      }
    } finally {
      try { await dev?.close?.(); } catch {}
      link.close();
      await unit.close();
    }
  });
}
