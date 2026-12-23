// The BFLx2 fiber link: its card, settings, addressing and the checks on what may be written.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, modelById, productId } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { TableDevice } from '../driver/datalist/table-device.js';
import { Bflx2Card, decodeBflxConfig, decodeBflxStatus, OPTICAL_BAR_MIN, OPTICAL_BAR_MAX } from '../driver/datalist/bflx2-card.js';
import { Bflx2Overview } from '../driver/datalist/bflx2-overview.js';
import { deviceClassFor } from '../driver/families.js';
import { layoutFor } from '../driver/layouts.js';
import { loadTable } from '../driver/datalist/datalist.js';
import { decodeVersion, firmwareVersionOf } from '../driver/identify.js';
import { bflx2Unit, bflx2Config, bflx2Status } from '../driver/fake/bflx2-fake.js';
import { fakeAntenna, netv21AntennaHandler } from '../driver/fake/xfa-fake.js';
import { listHostAntennas } from '../driver/powerline/index.js';
import { startFakeUnit } from '../driver/fake/fake-unit.js';

const model = MODELS.find((m) => m.id === 'bflx2');
const FW = { major: 2, minor: 1, patch: 1, rc: 255 };
const SETTINGS = 'x.wisycom-rfof.settings';

/** A card on a fake unit; the state it reports is merged the way the host does. */
async function withCard(unitOpts, fn, cardOpts = {}) {
  const unit = await bflx2Unit(unitOpts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = {};
  const report = (k, v) => {
    for (const [c, vals] of Object.entries(v?.channels ?? {})) state[k] = { ...state[k], [c]: { ...state[k]?.[c], ...(vals !== null && typeof vals === 'object' ? vals : {}) } };
  };
  const card = new Bflx2Card({ link, model, report, firmware: FW, statusEveryMs: 0, saveDelayMs: 500, ...cardOpts });
  try {
    await link.connect();
    await card.open();
    await card.refresh();
    await card.pollStatus();
    await fn({ unit, card, state, ch: (n) => state[SETTINGS]?.[n] ?? {} });
  } finally {
    await card.close();
    link.close();
    await unit.close();
  }
}

const refused = (p, re) => assert.rejects(p, (e) => e.status === 400 && (!re || re.test(e.message)));

test('bflx2: the model names its own driver and the card class is registered', () => {
  assert.equal(model.driver, 'bflx2');
  assert.equal(deviceClassFor(model), Bflx2Overview);
});

test('bflx2: frequency or name on a channel without that key is a 400, not a TypeError', async () => {
  const unit = await startFakeUnit({ model: model.table, name: model.ids[0] });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const dev = new TableDevice({ link, model, report() {} });
  try {
    await link.connect();
    await assert.rejects(dev.set({ propertyId: 'frequency', channelIndex: 1, value: 600 }), (e) => e.status === 400);
    await assert.rejects(dev.set({ propertyId: 'channelName', channelIndex: 9, value: 'x' }), (e) => e.status === 400);
  } finally {
    await dev.close();
    link.close();
    await unit.close();
  }
});

test('bflx2: a five-byte version reply is [rc, patch, minor, major, flags]', async () => {
  const reply = Buffer.from([0xff, 3, 2, 1, 0]);
  assert.deepEqual(decodeVersion(reply, 0, { fiveByte: true }), { major: 1, minor: 2, patch: 3, rc: 255, text: '1.2.3' });
  const unit = await bflx2Unit({ firmware: [0xff, 3, 2, 1] });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  try {
    await link.connect();
    const v = await firmwareVersionOf(link, 'netv21', 0, { fiveByte: true });
    assert.equal(v.text, '1.2.3');
  } finally {
    link.close();
    await unit.close();
  }
});

test('bflx2: the table keeps only what the unit is controlled by', () => {
  const t = loadTable('bflx2');
  assert.ok(t.params.every((p) => p.d === 0), 'no parameters of the other domains');
  assert.ok(!t.params.some((p) => /^LORA_/.test(p.k)), 'no LoRa settings');
  assert.ok(!t.params.some((p) => ['MISC.DPY_DIR', 'MISC.PANEL_LOCKED'].includes(p.k)));
  const writable = t.params.filter((p) => p.a !== 'r').map((p) => p.k).sort();
  assert.deepEqual(writable, [
    'BT.ENABLE', 'MISC.DPY_BRIGHTNESS', 'MISC.DPY_LOCK_TIMEOUT', 'MISC.DPY_LOW_TIMEOUT', 'MISC.DPY_OFF_TIMEOUT', 'MISC.LED_BRIGHTNESS', 'MISC.LED_STYLE',
    'MISC.SFP_ENABLE', 'MISC.SFP_USER_MODEL', 'MISC.SFP_USER_TYPE', 'MISC.SFP_USER_WAVELENGTH', 'MISC.VIN_USER_ALARM_EN', 'MISC.VIN_USER_THRESHOLD_LOW',
    'RX.IFB_AMPL_CUSTOM_GAIN', 'RX.IFB_AMPL_SEL', 'RX.IFB_GAIN', 'TR.BOOST_DC', 'TR.GAIN', 'TR.MODE', 'TR.NAME',
    'TX.AGC_ENABLE', 'TX.FILTER_IDX', 'TX.LINK_ENABLE', 'TX.LINK_PWR', 'TX.TUNE_FREQ',
  ]);
  // the automatic gain control is a setting of units from firmware 1.4.0-rc2 on
  const agc = t.params.find((p) => p.k === 'TX.AGC_ENABLE');
  assert.deepEqual([agc.a, agc.ver, agc.bool], ['rw', 'v1.4.0-rc2', true]);
});

test('bflx2: the configuration and status replies decode', () => {
  const c = decodeBflxConfig(bflx2Config({ kind: 1 }));
  assert.equal(c.kind, 1);
  assert.equal(c.count, 2);
  assert.equal(c.channels[0].filters.length, 5);
  assert.deepEqual(c.channels[0].powerMw, [2, 4]);
  assert.deepEqual([c.channels[0].ifb.min, c.channels[0].ifb.max, c.channels[0].ifb.ifb], [606, 614, true]);
  assert.equal(decodeBflxConfig(Buffer.from([2, 2, 1, 2])), null);
  const s = decodeBflxStatus(bflx2Status({ kind: 1, rf: [-3.5, 2], overload: [false, true] }));
  assert.equal(s.channels[0].float, -3.5);
  assert.equal(s.channels[1].byte, 1);
  assert.equal(s.channels[0].linkOn, true);
  // the unit's own flags: errors pending is bit 2, events pending bit 1
  assert.deepEqual(s.unit, { bootFailed: false, eventsPending: false, errorsPending: false, initDone: true });
  assert.deepEqual(decodeBflxStatus(bflx2Status({ kind: 1, unitFlags: 4 | 2 })).unit, { bootFailed: false, eventsPending: true, errorsPending: true, initDone: false });
  // a unit part of another layout is not read as flags; the channels after it still are
  const other = bflx2Status({ kind: 1, rf: [1, 2], unitFlags: 4 });
  other[0] = 9;
  assert.equal(decodeBflxStatus(other).unit, null);
  assert.equal(decodeBflxStatus(other).channels.length, 2);
});

test('bflx2: a transmitter lists TX settings only, and a receiver RX settings only', async () => {
  await withCard({ kind: 1 }, ({ card }) => {
    const ids = card.properties().map((p) => p.id);
    for (const id of ['TX_FILTER_IDX', 'TX_LINK_PWR', 'TX_TUNE_FREQ', 'TX_LINK_ENABLE', 'DIAGNOSTIC_TX_TEMP', 'TR_MODE', 'band']) assert.ok(ids.includes(id), id);
    assert.ok(!ids.some((i) => /^(RX_|DIAGNOSTIC_RX)/.test(i)), 'no receive settings');
    assert.ok(ids.includes('TX_AGC_ENABLE'));
    assert.equal(card.properties().find((p) => p.id === 'TX_AGC_ENABLE').access, 'readWrite');
    assert.equal(card.properties().find((p) => p.id === 'TX_TUNE_BAND').access, 'readOnly');
  });
  await withCard({ kind: 2 }, ({ card }) => {
    const ids = card.properties().map((p) => p.id);
    for (const id of ['RX_IFB_AMPL_SEL', 'RX_IFB_GAIN', 'RX_IFB_AMPL_CUSTOM_GAIN', 'DIAGNOSTIC_RX_PD_MON_W', 'TR_GAIN']) assert.ok(ids.includes(id), id);
    assert.ok(!ids.some((i) => /^(TX_|DIAGNOSTIC_TX)/.test(i)), 'no transmit settings');
  });
});

test('bflx2: the transmit card shows RF, overload, link power, the band and the gain only in ANT mode', async () => {
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1, 'TR.MODE#1': 0, 'TR.GAIN#0': 3.5, 'TR.GAIN#1': 2, 'TX.FILTER_IDX#0': 1, 'TX.FILTER_IDX#1': 3, 'TX.TUNE_FREQ#1': 600, 'TX.TUNE_BAND#1': 41, 'TX.LINK_PWR#0': 1 } }, ({ ch }) => {
    const a = ch(1), b = ch(2);
    assert.equal(a.card, 'tx');
    assert.equal(a.rf, -4.5);
    assert.equal(a.over, false);
    assert.equal(b.over, true);
    assert.equal(a.gain, '3.5 dB');
    assert.equal(b.gain, '-', 'IFB mode shows a dash');
    assert.equal(a.opt, '4 mW');
    assert.equal(a.band, '550-630 MHz', 'the selected filter\'s own range');
    assert.equal(b.band, '606-614 MHz', 'IFB mode shows the IFB filter');
  });
  // the tunable filter in ANT mode: the tuned frequency either side of half the band
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1, 'TX.FILTER_IDX#0': 3, 'TX.TUNE_FREQ#0': 600, 'TX.TUNE_BAND#0': 41 } }, ({ ch }) => {
    assert.equal(ch(1).band, '580-620 MHz');
  });
});

test('bflx2: the receive card shows optical power to one decimal with a floor, and a red peak light for state 5', async () => {
  await withCard({ kind: 2 }, ({ ch, unit }) => {
    assert.equal(ch(1).card, 'rx');
    assert.equal(ch(1).opt, '0.8 mW');
    assert.equal(ch(1).peak, false);
    assert.equal(ch(2).opt, '0.0 mW', 'a reading of zero is shown as 0.03, to one decimal');
    assert.equal(ch(2).peak, true);
    assert.equal(ch(1).over, null);
    assert.equal(unit.state.opt[1], 5);
  });
});

test('bflx2: a channel the unit does not have is a card that says so, and is not read or written', async () => {
  await withCard({ kind: 1, channels: 1 }, async ({ ch, card, unit }) => {
    assert.equal(ch(1).card, 'tx');
    assert.equal(ch(2).card, 'none');
    assert.equal(ch(2).state, 'Not present');
    assert.ok(!unit.log.some((r) => r.dst === 2), 'nothing was sent to the second channel');
    await refused(card.set({ propertyId: 'TR_GAIN', channelIndex: 2, value: 1 }), /not present/);
    await refused(card.set({ propertyId: 'channelName', channelIndex: 2, value: 'x' }), /not present/);
  });
  await withCard({ kind: 1, configured: false }, async ({ ch, card }) => {
    assert.equal(ch(1).card, 'none');
    assert.equal(ch(1).state, 'Unknown');
    assert.ok(!card.properties().some((p) => p.id === 'TX_FILTER_IDX'));
  }, {});
});

test('bflx2: a channel\'s settings are read at its own address and written at the main one', async () => {
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1 } }, async ({ unit, card }) => {
    const data = (r) => r.group === 0x40;
    const addrOf = (r) => r.payload.readUInt32LE(0);
    const reads = unit.log.filter((r) => data(r) && r.payload.length === 4);
    const perChannel = new Set(loadTable('bflx2').params.filter((p) => p.n === 2).map((p) => p.id));
    const chan = (r) => perChannel.has((addrOf(r) >>> 16) & 0xfff);
    assert.ok(reads.some(chan));
    for (const r of reads.filter(chan)) assert.equal(r.dst, 1 + (addrOf(r) & 0xffff), 'channel read goes to channel address');
    for (const r of reads.filter((x) => !chan(x))) assert.equal(r.dst, 0);
    unit.log.length = 0;
    await card.set({ propertyId: 'TR_GAIN', channelIndex: 2, value: 2 }).catch(() => {});
    await card.set({ propertyId: 'TR_BOOST_DC', channelIndex: 1, value: true });
    const writes = unit.log.filter((r) => data(r) && r.payload.length > 4);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].dst, 0);
    assert.equal(unit.get('TR.BOOST_DC', 0), true);
  });
});

test('bflx2: a write the mode does not allow is refused with a 400, one it allows goes through', async () => {
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1, 'TX.FILTER_IDX#1': 0 } }, async ({ card, unit }) => {
    await refused(card.set({ propertyId: 'TR_GAIN', channelIndex: 1, value: 2 }), /ANT mode/);
    await refused(card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 1, value: '470 - 550 MHz' }), /ANT mode/);
    await refused(card.set({ propertyId: 'TR_BOOST_DC', channelIndex: 1, value: true }), /ANT mode/);
    await refused(card.set({ propertyId: 'TX_TUNE_FREQ', channelIndex: 2, value: 600 }), /tunable/);
    await card.set({ propertyId: 'TR_GAIN', channelIndex: 2, value: 2.5 });
    assert.equal(unit.get('TR.GAIN', 1), 2.5);
    await card.set({ propertyId: 'TR_BOOST_DC', channelIndex: 2, value: true });
    await card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 2, value: 'TUNABLE' });
    assert.equal(unit.get('TX.FILTER_IDX', 1), 3, 'TUNABLE is the first tunable filter');
    await card.set({ propertyId: 'TX_TUNE_FREQ', channelIndex: 2, value: 600 });
    assert.equal(unit.get('TX.TUNE_FREQ', 1), 600);
  });
  await withCard({ kind: 2, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1 } }, async ({ card, unit }) => {
    await refused(card.set({ propertyId: 'TR_BOOST_DC', channelIndex: 2, value: true }), /outside ANT/);
    await card.set({ propertyId: 'TR_BOOST_DC', channelIndex: 1, value: true });
    await refused(card.set({ propertyId: 'RX_IFB_GAIN', channelIndex: 2, value: 1 }), /IFB mode/);
    await refused(card.set({ propertyId: 'RX_IFB_AMPL_SEL', channelIndex: 2, value: 'Custom' }), /IFB mode/);
    await refused(card.set({ propertyId: 'RX_IFB_AMPL_CUSTOM_GAIN', channelIndex: 1, value: 10 }), /Custom/);
    await card.set({ propertyId: 'RX_IFB_AMPL_SEL', channelIndex: 1, value: 'Custom' });
    await card.set({ propertyId: 'RX_IFB_AMPL_CUSTOM_GAIN', channelIndex: 1, value: 10 });
    await card.set({ propertyId: 'RX_IFB_GAIN', channelIndex: 1, value: -2 });
    assert.equal(unit.get('RX.IFB_AMPL_CUSTOM_GAIN', 0), 10);
  });
});

test('bflx2: settings of the other kind and read-only settings cannot be written', async () => {
  await withCard({ kind: 1 }, async ({ card }) => {
    await refused(card.set({ propertyId: 'RX_IFB_GAIN', channelIndex: 1, value: 1 }), /not available/);
    await refused(card.set({ propertyId: 'TX_TUNE_BAND', channelIndex: 1, value: 20 }), /read-only/);
    await refused(card.set({ propertyId: 'LORA_MGR_ENABLE', value: true }), /not available/);
  });
});

test('bflx2: AGC is switched on a transmitting channel in ANT mode, written at the main address, and refused in IFB mode', async () => {
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1 } }, async ({ card, unit, ch }) => {
    await refused(card.set({ propertyId: 'TX_AGC_ENABLE', channelIndex: 1, value: true }), /ANT mode/);
    assert.equal(unit.get('TX.AGC_ENABLE', 0), false, 'nothing was written');
    unit.log.length = 0;
    await card.set({ propertyId: 'TX_AGC_ENABLE', channelIndex: 2, value: true });
    assert.equal(unit.get('TX.AGC_ENABLE', 1), true);
    assert.equal(ch(2).TX_AGC_ENABLE, true);
    const writes = unit.log.filter((r) => r.group === 0x40 && r.payload?.length > 4);
    assert.deepEqual(writes.map((r) => [r.dst, r.payload.readUInt32LE(0), r.payload[4]]), [[0, (304 << 16) | 1, 1]]);
  });
  // a mode that cannot be read is not taken to be ANT
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1 } }, async ({ card, unit }) => {
    const mode = card.dev.byKey.get('TR.MODE');
    card.dev.values.delete(`${mode.d}:${mode.id}#0`);
    const read = card.dev.client.read.bind(card.dev.client);
    card.dev.client.read = (p, ...rest) => (p.k === 'TR.MODE' ? Promise.reject(new Error('no answer')) : read(p, ...rest));
    await refused(card.set({ propertyId: 'TX_AGC_ENABLE', channelIndex: 1, value: true }), /ANT mode/);
    assert.equal(unit.get('TX.AGC_ENABLE', 0), false);
  });
  // a unit older than the firmware that has it does not list it
  await withCard({ kind: 1 }, ({ card }) => {
    assert.ok(!card.properties().some((p) => p.id === 'TX_AGC_ENABLE'));
  }, { firmware: { major: 1, minor: 3, patch: 9, rc: 255 } });
});

test('bflx2: the filter and link power choices come from the configuration', async () => {
  await withCard({ kind: 1 }, ({ card }) => {
    const ps = card.properties();
    assert.deepEqual(ps.find((p) => p.id === 'TX_FILTER_IDX').value.options, ['470 - 550 MHz', '550 - 630 MHz', 'TUNABLE']);
    assert.deepEqual(ps.find((p) => p.id === 'TX_LINK_PWR').value.options, ['2 mW', '4 mW']);
  });
});

test('bflx2: each channel is offered, shown and written the choices of its own part of the configuration', async () => {
  const second = {
    filters: [{ flags: 3, min: 470, max: 550 }, { flags: 3, min: 630, max: 710 }, { flags: 7, min: 600, max: 700 }],
    powersUw: [1000, 8000],
  };
  const seed = { 'TR.MODE#0': 1, 'TR.MODE#1': 1, 'TX.FILTER_IDX#0': 1, 'TX.FILTER_IDX#1': 1, 'TX.LINK_PWR#0': 1, 'TX.LINK_PWR#1': 1 };
  await withCard({ kind: 1, seed, config: { perChannel: [undefined, second] } }, async ({ card, unit, ch }) => {
    const of = (id, n) => card.properties().find((p) => p.id === id && p.channelIndex === n).value.options;
    assert.deepEqual(of('TX_FILTER_IDX', 1), ['470 - 550 MHz', '550 - 630 MHz', 'TUNABLE']);
    assert.deepEqual(of('TX_FILTER_IDX', 2), ['470 - 550 MHz', '630 - 710 MHz', 'TUNABLE']);
    assert.deepEqual(of('TX_LINK_PWR', 1), ['2 mW', '4 mW']);
    assert.deepEqual(of('TX_LINK_PWR', 2), ['1 mW', '8 mW']);
    // what is shown is the channel's own reading of the same code
    assert.deepEqual([ch(1).TX_FILTER_IDX, ch(2).TX_FILTER_IDX], ['550 - 630 MHz', '630 - 710 MHz']);
    assert.deepEqual([ch(1).TX_LINK_PWR, ch(2).TX_LINK_PWR], ['4 mW', '8 mW']);
    assert.deepEqual([ch(1).opt, ch(2).opt], ['4 mW', '8 mW']);
    // a choice of the other channel is refused and nothing is written
    await refused(card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 2, value: '550 - 630 MHz' }), /not a filter channel 2 offers/);
    await refused(card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 1, value: '630 - 710 MHz' }), /not a filter channel 1 offers/);
    await refused(card.set({ propertyId: 'TX_LINK_PWR', channelIndex: 2, value: '2 mW' }), /not a link power channel 2 offers/);
    assert.deepEqual([unit.get('TX.FILTER_IDX', 0), unit.get('TX.FILTER_IDX', 1), unit.get('TX.LINK_PWR', 1)], [1, 1, 1]);
    // its own choices are written as the position its own configuration gives them
    await card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 2, value: 'TUNABLE' });
    assert.equal(unit.get('TX.FILTER_IDX', 1), 2, 'the tunable filter of channel 2 is its third');
    assert.equal(ch(2).TX_FILTER_IDX, 'TUNABLE');
    await card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 1, value: 'TUNABLE' });
    assert.equal(unit.get('TX.FILTER_IDX', 0), 3, 'the tunable filter of channel 1 is its fourth');
    await card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 2, value: '630 - 710 MHz' });
    assert.equal(unit.get('TX.FILTER_IDX', 1), 1);
    assert.equal(ch(2).TX_FILTER_IDX, '630 - 710 MHz');
    await card.set({ propertyId: 'TX_LINK_PWR', channelIndex: 2, value: '1 mW' });
    assert.equal(unit.get('TX.LINK_PWR', 1), 0);
    assert.deepEqual([ch(2).TX_LINK_PWR, ch(2).opt], ['1 mW', '1 mW']);
    // a second tunable filter is shown as TUNABLE but is not one of the choices
    await refused(card.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 1, value: 4 }), /not a filter channel 1 offers/);
    // a refresh keeps each channel's own reading
    await card.refresh();
    assert.deepEqual([ch(1).TX_FILTER_IDX, ch(2).TX_FILTER_IDX, ch(2).TX_LINK_PWR], ['TUNABLE', '630 - 710 MHz', '1 mW']);
  });
});

test('bflx2: the three-card unit lists each channel\'s own choices on its own card', async () => {
  const second = { filters: [{ flags: 3, min: 630, max: 710 }], powersUw: [1000, 8000] };
  await withOverview({ kind: 1, seed: { 'TR.MODE#1': 1 }, config: { perChannel: [undefined, second] } }, async ({ dev, unit }) => {
    const of = (id, n) => dev.properties().filter((p) => p.id === id && p.channelIndex === n).map((p) => p.value.options);
    assert.deepEqual(of('TX_FILTER_IDX', 2), [['470 - 550 MHz', '550 - 630 MHz', 'TUNABLE']]);
    assert.deepEqual(of('TX_FILTER_IDX', 3), [['630 - 710 MHz']]);
    assert.deepEqual(of('TX_LINK_PWR', 3), [['1 mW', '8 mW']]);
    assert.deepEqual(of('TX_FILTER_IDX', 1), [], 'none on the overview');
    await dev.set({ propertyId: 'TX_FILTER_IDX', channelIndex: 3, value: '630 - 710 MHz' });
    assert.equal(unit.get('TX.FILTER_IDX', 1), 0);
  });
  // a unit with one channel lists them for that channel only
  await withOverview({ kind: 1, channels: 1 }, async ({ dev }) => {
    assert.deepEqual(dev.properties().filter((p) => p.id === 'TX_FILTER_IDX').map((p) => p.channelIndex), [2]);
  });
});

test('bflx2: what the unit works out from a setting is read again when that setting is written', async () => {
  // the band of the tunable filter after the tuned frequency
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1, 'TX.FILTER_IDX#0': 3, 'TX.TUNE_FREQ#0': 600, 'TX.TUNE_BAND#0': 40 } }, async ({ card, unit, ch }) => {
    assert.equal(ch(1).band, '580-620 MHz');
    unit.set('TX.TUNE_BAND', 20, 0); // what the unit makes of the new frequency
    unit.log.length = 0;
    await card.set({ propertyId: 'TX_TUNE_FREQ', channelIndex: 1, value: 650 });
    assert.equal(ch(1).band, '640-660 MHz', 'the band shown uses the width read after the write');
    assert.equal(ch(1).TX_TUNE_BAND, 20);
    const reads = unit.log.filter((r) => r.group === 0x40 && r.payload?.length === 4).map((r) => [r.dst, r.payload.readUInt32LE(0) >>> 16]);
    assert.ok(reads.some(([dst, id]) => dst === 1 && id === 303), 'the band width is read at the channel\'s address');
  });
  // a receiving channel's amplifier output, gain and custom gain after an amplifier setting
  await withCard({ kind: 2, seed: { 'TR.MODE#0': 0, 'RX.IFB_AMPL_SEL#0': 1, 'RX.IFB_AMPL_GAIN#0': 20, 'RX.IFB_AMPL_POWER#0': 3 } }, async ({ card, unit, ch }) => {
    assert.equal(ch(1).RX_IFB_AMPL_GAIN, 20);
    for (const [id, value] of [['RX_IFB_AMPL_SEL', 'MPA4'], ['RX_IFB_GAIN', -2]]) {
      unit.set('RX.IFB_AMPL_GAIN', unit.get('RX.IFB_AMPL_GAIN', 0) + 5, 0);
      unit.set('RX.IFB_AMPL_POWER', unit.get('RX.IFB_AMPL_POWER', 0) + 1, 0);
      unit.log.length = 0;
      await card.set({ propertyId: id, channelIndex: 1, value });
      assert.equal(ch(1).RX_IFB_AMPL_GAIN, unit.get('RX.IFB_AMPL_GAIN', 0), `${id}: the amplifier gain`);
      assert.equal(ch(1).RX_IFB_AMPL_POWER, unit.get('RX.IFB_AMPL_POWER', 0), `${id}: the amplifier output`);
      const read = new Set(unit.log.filter((r) => r.group === 0x40 && r.payload?.length === 4 && r.dst === 1).map((r) => r.payload.readUInt32LE(0) >>> 16));
      for (const want of [401, 402, 403]) assert.ok(read.has(want), `${id}: ${want} is read again`);
    }
  });
});

test('bflx2: a unit that does not answer the configuration request is not opened; one that refuses it is, with no channel settings', async () => {
  // no answer at all: the settings could not be listed, so the open fails and says why
  const silent = { netv21: async () => { throw new Error('did not answer'); } };
  const card = new Bflx2Card({ link: silent, model, report() {}, firmware: FW });
  await assert.rejects(card.open(), /did not answer with its configuration/);
  await card.close();
  // a refusal is an answer: the unit opens as cards that say the channels are not known
  await withCard({ kind: 1, configured: false }, async ({ ch, card: c }) => {
    assert.equal(ch(1).state, 'Unknown');
    assert.ok(!c.properties().some((p) => p.scope === 'channel' && p.id !== 'channelName'));
  });
});

test('bflx2: lock timeout is OFF, 15, 30 or 60 s and the low-voltage threshold is in volts', async () => {
  await withCard({ kind: 1 }, async ({ card, unit }) => {
    const ps = card.properties();
    assert.deepEqual(ps.find((p) => p.id === 'MISC_DPY_LOCK_TIMEOUT').value.options, ['OFF', '15s', '30s', '60s']);
    const v = ps.find((p) => p.id === 'MISC_VIN_USER_THRESHOLD_LOW').value;
    assert.deepEqual([v.min, v.max, v.step, v.unit], [9, 18, 0.1, 'V']);
    await card.set({ propertyId: 'MISC_VIN_USER_THRESHOLD_LOW', value: 10.5 });
    assert.equal(unit.get('MISC.VIN_USER_THRESHOLD_LOW'), 10.5);
    await card.set({ propertyId: 'MISC_DPY_LOCK_TIMEOUT', value: '30s' });
    assert.equal(unit.get('MISC.DPY_LOCK_TIMEOUT'), 30);
  });
});

test('bflx2: the card layout draws each kind and the absent channel', () => {
  const nodes = layoutFor(model).channel;
  const labels = (card) => nodes.filter((n) => !n.visibleWhen || n.visibleWhen.equals === card || n.visibleWhen.in?.includes(card)).map((n) => n.label);
  assert.deepEqual(labels('tx'), ['RF', 'Mode', 'Gain', 'Over', 'Opt', 'Band', 'Err', 'RF']);
  assert.deepEqual(labels('rx'), ['Opt', 'Mode', 'Gain', 'Opt', 'Peak', 'Err']);
  assert.deepEqual(labels('overview'), ['Unit', '1', '2', 'Err']);
  assert.deepEqual(labels('all-tx'), ['1', '2']);
  assert.deepEqual(labels('all-rx'), ['1', '2']);
  assert.deepEqual(labels('none'), ['Channel']);
});

test('bflx2: an antenna on a fiber link host is on input A or B', async () => {
  const ant = fakeAntenna({ model: 'bfa', busId: 0x1234abcd, input: 2, side: 'A' });
  const unit = await bflx2Unit({ kind: 1, extra: netv21AntennaHandler([ant]) });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 800, tries: 1 });
  try {
    await link.connect();
    const found = await listHostAntennas(link, model, modelById, productId);
    assert.equal(found.length, 1);
    assert.equal(found[0].input, 2);
    assert.equal(found[0].where, 'B');
  } finally {
    link.close();
    await unit.close();
  }
});

test('bflx2: a PFL portable box is taken up as a BFLx2, by its network name and by the name it identifies with', async () => {
  const { netModelFor, modelFromIdName } = await import('../driver/models.js');
  for (const name of ['PFL-x', 'PFL-T', 'PFL-R']) {
    assert.equal(netModelFor(name)?.id, 'bflx2', `discovery name ${name}`);
    assert.equal(modelFromIdName(name)?.id, 'bflx2', `identity name ${name}`);
  }
});

/** The three-card unit on a fake; the state it reports is merged the way the host does. */
async function withOverview(unitOpts, fn) {
  const unit = await bflx2Unit(unitOpts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = {};
  const report = (k, v) => {
    for (const [c, vals] of Object.entries(v?.channels ?? {})) {
      state[k] = { ...state[k], [c]: vals !== null && typeof vals === 'object' ? { ...state[k]?.[c], ...vals } : vals };
    }
  };
  const dev = new Bflx2Overview({ link, model, report, firmware: FW, statusEveryMs: 0, saveDelayMs: 500 });
  try {
    await link.connect();
    await dev.open();
    await dev.refresh();
    await dev.pollStatus();
    await fn({ unit, dev, state });
  } finally {
    await dev.close();
    link.close();
    await unit.close();
  }
}

test('bflx2: three cards, the first an overview with a bar for each channel of a transmitting unit', async () => {
  await withOverview({ kind: 1 }, async ({ unit, dev, state }) => {
    assert.equal(dev.channelCount, 3);
    assert.equal(model.traits.channelCount, 3);
    const first = state[SETTINGS][1];
    assert.deepEqual([first.card, first.bars, first.kindText], ['overview', 'all-tx', 'TX']);
    assert.match(first.line1, /^1: /);
    assert.match(first.line2, /^2: /);
    assert.deepEqual([state[SETTINGS][2].card, state[SETTINGS][2].bars], ['tx', 'tx']);
    // each channel's bar is its RF level; the overview carries both
    assert.equal(state.meters[2].level, unit.state.rf[0]);
    assert.equal(state.meters[3].level, unit.state.rf[1]);
    assert.deepEqual([state.meters[1].level1, state.meters[1].level2], unit.state.rf);
    assert.equal(state.channelName[1], `${model.name} RF`);
    // a channel's settings are on its own card; the overview has none
    assert.ok(dev.properties().filter((p) => p.scope === 'channel').every((p) => p.channelIndex === 2 || p.channelIndex === 3));
    await assert.rejects(dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'X' }), (e) => e.status === 400);
  });
});

test('bflx2: a receiving unit shows optical power on its bars, ten times log10 of the mW, kept inside the bar', async () => {
  await withOverview({ kind: 2 }, async ({ unit, dev, state }) => {
    const first = state[SETTINGS][1];
    assert.deepEqual([first.bars, first.kindText], ['all-rx', 'RX']);
    assert.deepEqual([state[SETTINGS][2].card, state[SETTINGS][2].bars], ['rx', 'rx']);
    // 0.8 mW is 10 x log10(0.8) = -0.969; a reading of zero is taken as 0.03 mW, which is the bottom of the bar
    assert.deepEqual([unit.state.mw[0], unit.state.mw[1]], [0.8, 0]);
    assert.equal(state.meters[2].level, -0.969);
    assert.equal(state.meters[3].level, OPTICAL_BAR_MIN);
    assert.equal(state.meters[1].level1, -0.969);
    assert.equal(state.channelName[1], 'Optical');
    // readings outside the bar stop at its ends: 0.001 mW would be -30 and 50 mW 16.99
    unit.state.mw = [0.001, 50];
    await dev.pollStatus();
    assert.deepEqual([state.meters[2].level, state.meters[3].level], [OPTICAL_BAR_MIN, OPTICAL_BAR_MAX]);
    assert.deepEqual([state.meters[1].level1, state.meters[1].level2], [OPTICAL_BAR_MIN, OPTICAL_BAR_MAX]);
    assert.deepEqual([OPTICAL_BAR_MIN, OPTICAL_BAR_MAX], [-15.2288, 10]);
    // the bar is drawn on the same ends
    const bar = layoutFor(model).channel.find((n) => n.type === 'meter' && n.label === 'Opt');
    assert.deepEqual([bar.scale.min, bar.scale.max], [OPTICAL_BAR_MIN, OPTICAL_BAR_MAX]);
  });
});

test('bflx2: the overview\'s error light is lit by an error held by a channel or by the unit itself', async () => {
  await withOverview({ kind: 1 }, async ({ unit, dev, state }) => {
    assert.equal(state[SETTINGS][1].anyErrors, false);
    unit.state.unitFlags = 8 | 4; // errors pending on the unit, none on its channels
    await dev.pollStatus();
    assert.equal(state[SETTINGS][1].anyErrors, true);
    assert.deepEqual([state[SETTINGS][2].err, state[SETTINGS][3].err], [false, false]);
    unit.state.unitFlags = 8 | 2; // events pending is not an error
    await dev.pollStatus();
    assert.equal(state[SETTINGS][1].anyErrors, false);
  });
});

test('bflx2: the overview has a booster row for each channel that can switch it in its present mode', async () => {
  // a receiving unit split IFB / ANT: only the IFB channel has a booster to show
  await withOverview({ kind: 2, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1, 'TR.BOOST_DC#0': 1 } }, async ({ state }) => {
    const first = state[SETTINGS][1];
    assert.deepEqual([first.boostShown1, first.boost1, first.boostShown2], [true, true, false]);
    assert.deepEqual([state[SETTINGS][2].boostShown1, state[SETTINGS][2].boostShown2], [false, false], 'not on a channel\'s own card');
  });
  // a transmitting unit with both channels in ANT mode: both rows, lit by each channel's booster
  await withOverview({ kind: 1, seed: { 'TR.MODE#0': 1, 'TR.MODE#1': 1, 'TR.BOOST_DC#0': 0, 'TR.BOOST_DC#1': 1 } }, async ({ state }) => {
    const first = state[SETTINGS][1];
    assert.deepEqual([first.boostShown1, first.boost1, first.boostShown2, first.boost2], [true, false, true, true]);
  });
});

test('bflx2: the booster shows where it can be switched: a transmitting channel in ANT mode, a receiving one outside it', async () => {
  await withCard({ kind: 1, seed: { 'TR.MODE#0': 1, 'TR.MODE#1': 0, 'TR.BOOST_DC#0': 1, 'TR.BOOST_DC#1': 1 } }, ({ ch }) => {
    assert.deepEqual([ch(1).boostShown, ch(1).boost], [true, true]);
    assert.equal(ch(2).boostShown, false, 'a transmitting channel in IFB mode has no booster to switch');
    assert.equal(ch(1).ampShown, false);
  });
  await withCard({ kind: 2, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1, 'TR.BOOST_DC#0': 0 } }, ({ ch }) => {
    assert.deepEqual([ch(1).boostShown, ch(1).boost], [true, false]);
    assert.equal(ch(2).boostShown, false, 'a receiving channel in ANT mode has no booster to switch');
  });
});

test('bflx2: a receiving channel in IFB mode shows its level in dBm, or its amplifier\'s output in mW', async () => {
  const seed = { 'TR.MODE#0': 0, 'TR.MODE#1': 0, 'RX.IFB_AMPL_SEL#0': 0, 'RX.IFB_AMPL_POWER#0': -3, 'RX.IFB_AMPL_SEL#1': 3, 'RX.IFB_AMPL_POWER#1': 20 };
  await withCard({ kind: 2, seed }, ({ ch }) => {
    assert.deepEqual([ch(1).ampShown, ch(1).amp], [true, '-3.0 dBm']);
    assert.deepEqual([ch(2).ampShown, ch(2).amp], [true, 'PAW 100 mW']);
  });
  // under 100 mW one decimal is kept; in ANT mode nothing is shown
  await withCard({ kind: 2, seed: { 'TR.MODE#0': 0, 'TR.MODE#1': 1, 'RX.IFB_AMPL_SEL#0': 2, 'RX.IFB_AMPL_POWER#0': 17, 'RX.IFB_AMPL_SEL#1': 3, 'RX.IFB_AMPL_POWER#1': 20 } }, ({ ch }) => {
    assert.equal(ch(1).amp, 'MPA4 50.1 mW');
    assert.deepEqual([ch(2).ampShown, ch(2).amp], [false, null]);
  });
  const nodes = layoutFor(model).channel;
  const footer = nodes.filter((n) => n.region === 'footer').map((n) => [n.label, n.visibleWhen.bind.split('.').pop()]);
  assert.deepEqual(footer, [['Band', 'card'], ['IFB', 'ampShown']]);
  assert.ok(nodes.some((n) => n.label === 'Boost' && n.visibleWhen.bind.endsWith('.boostShown')));
});
