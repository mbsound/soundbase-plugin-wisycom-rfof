import test from 'node:test';
import assert from 'node:assert/strict';
import { TableDevice, UNIT_KEY } from '../driver/datalist/table-device.js';
import { loadTable, encodeValue, decodeValue } from '../driver/datalist/datalist.js';
import { modelById } from '../driver/models.js';
import { MatfCard } from '../driver/datalist/matf-card.js';

test('all 32 MATF input gains use signed half-dB counts at the slot addresses of the unit', () => {
  const params = loadTable('matf').params;
  for (const [board, first] of [['IB1XX', 404], ['IB2XX', 1203]]) {
    for (let slot = 0; slot < 8; slot++) {
      for (const [side, offset] of [['A', 0], ['B', 1]]) {
        const p = params.find(p => p.k === `${board}_${slot}.GAIN_${side}`);
        assert.equal(p.id, first + slot * 100 + offset);
        assert.equal(p.d, 0);
        assert.equal(encodeValue(p, -6.5).toString('hex'), 'f3');
        assert.equal(decodeValue(p, Buffer.from([0xf3])), -6.5);
      }
    }
  }
});

test('MATF setting requires its own live read-back before scheduling a save', async () => {
  const requested = Buffer.from('00009401f3', 'hex'); // board 1, gain A
  for (const outcome of ['wrong address', 'timeout', 'different value', 'confirmed']) {
    const sent = [], reports = [];
    const link = { async netv21(dst, group, cmd, body) {
      if (!body) return Buffer.alloc(0);
      assert.deepEqual([dst, group, cmd], [0, 64, 1]);
      sent.push(Buffer.from(body));
      if (body.length === 5) return body;
      if (outcome === 'timeout') throw new Error('timeout');
      return Buffer.from(outcome === 'wrong address' ? '00009501f3' : outcome === 'different value' ? '0000940100' : '00009401f3', 'hex');
    } };
    const d = new TableDevice({ link, model: { ...modelById('matf'), channels: [] }, report: (...r) => reports.push(r) });
    try {
      const write = d.set({ propertyId: 'IB1XX_0_GAIN_A', value: -6.5 });
      if (outcome === 'confirmed') {
        await write;
        assert.deepEqual(reports, [[UNIT_KEY, { IB1XX_0_GAIN_A: -6.5 }]]);
      } else {
        await assert.rejects(write);
        assert.equal(d.saveTimer, null);
        assert.ok(!reports.some(([, patch]) => patch.IB1XX_0_GAIN_A === -6.5));
      }
      assert.deepEqual(sent, [requested, requested.subarray(0, 4)]);
    } finally { await d.close(); }
  }
});

test('missing MATF configuration cannot imply an installed or empty board', async () => {
  let state;
  const dev = new MatfCard({ model: modelById('matf'), link: { async netv21() { throw new Error('offline'); } },
    report(k, v) { if (k.endsWith('.settings')) state = v.channels; } });
  // a unit that does not answer the configuration request is not opened; what the card would show stays unknown
  await assert.rejects(dev.open(), /did not answer with its configuration/);
  await dev.refresh();
  assert.equal(state[1].acLed, 'unknown');
  assert.equal(state[1].bars, 'none');
  assert.equal(state[3].slot, 'Unknown board');
  assert.equal(state[2].in1Led, 'unknown');
});
