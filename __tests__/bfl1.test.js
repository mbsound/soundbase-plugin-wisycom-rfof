// The BFLT1 and BFLR1 fiber links: the start-up exchange, every setting and the checks before a write, the
// status reports, the events, and what the card shows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, modelById, netModelFor, modelFromIdName } from '../driver/models.js';
import { Link } from '../driver/link.js';
import { deviceClassFor } from '../driver/families.js';
import { layoutFor } from '../driver/layouts.js';
import {
  Bfl1Device, PARAM, decodeId, decodeVersion, decodeConfig, decodeFilterRecord, decodeStatus, gainText, modeText, filterText,
} from '../driver/bt/bfl1-device.js';
import { startBfl1Fake, createBfl1Unit, bfl1Config, bfl1FilterRecord, bfl1Status } from '../driver/fake/bfl1-fake.js';
import { LINK_RULES } from '../driver/bt/units.js';
import { EventEmitter } from 'node:events';
import * as slip from '../driver/wire/slip.js';
import * as netv21 from '../driver/wire/netv21.js';
import { createMonitoringAdapter, productId } from '../adapter.js';

const UNIT = 'x.wisycom-rfof.unit';
const SETTINGS = 'x.wisycom-rfof.settings';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what = 'condition', ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await delay(10); }
  throw new Error(`timed out waiting for ${what}`);
};
/** The message inside one frame. */
const one = (frame) => { let got = null; new slip.Decoder((m) => { got = m; }).push(frame); return got; };
const refused = (p, re) => assert.rejects(p, (e) => e.status === 400 && (!re || re.test(e.message)));

/** A device on a fake unit; the state it reports is merged the way the host does. */
async function withUnit(id, unitOpts, fn, devOpts = {}) {
  const unit = await startBfl1Fake({ model: id, statusEveryMs: 20, ...unitOpts });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const state = { [UNIT]: {}, [SETTINGS]: {} };
  const report = (k, v) => {
    if (k === UNIT) Object.assign(state[UNIT], v);
    else if (k === SETTINGS) Object.assign(state[SETTINGS], v.channels[1]);
    else state[k] = v;
  };
  const dev = new Bfl1Device({ link, model: modelById(id), report, ...devOpts });
  try {
    await link.connect();
    await dev.open();
    await dev.refresh();
    await fn({ unit, dev, link, state, card: state[SETTINGS], settings: state[UNIT] });
  } finally {
    dev.close();
    link.close();
    await unit.close();
  }
}

/** The requests a fake unit has logged, as 'group/command' with a setting's 'index:number' for a setting. */
const sent = (unit, from = 0) => unit.log.slice(from).map((r) => (r.group === 64
  ? `64/1 ${r.payload.readUInt16LE(0)}:${r.payload.readUInt16LE(2)}${r.payload.length > 4 ? '=' + r.payload.subarray(4).toString('hex') : ''}`
  : `${r.group}/${r.cmd}${r.payload.length ? ' ' + r.payload.toString('hex') : ''}`));

// ---------------------------------------------------------------- catalog

test('bfl1: both models are in the catalog with one channel and their own driver', () => {
  for (const id of ['bflt1', 'bflr1']) {
    const m = modelById(id);
    assert.equal(m.driver, 'bfl1');
    assert.equal(m.family, 'bfl1');
    assert.equal(m.traits.channelCount, 1);
    assert.equal(deviceClassFor(m), Bfl1Device);
    assert.equal(modelFromIdName(m.name).id, id);
    assert.deepEqual(m.channelName, { maxLength: 12, allowsSpaces: true, allowedChars: '^[0-9A-Za-z_ -]*$' });
  }
  // neither is found on the network
  for (const name of ['BFLT1', 'BFLR1']) assert.equal(netModelFor(name), null);
  assert.equal(MODELS.filter((m) => m.driver === 'bfl1').length, 2);
});

// ---------------------------------------------------------------- layouts

test('bfl1: the identity, version, configuration and filter replies decode', () => {
  const id = Buffer.from('BFLT1\0\0A\x01\x02EU', 'latin1');
  assert.deepEqual(decodeId(id), { name: 'BFLT1', option: 'A', hwClass: 1, hwRev: 2, country: 'EU' });
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 3, 2, 1])), { major: 1, minor: 2, revision: 3, rc: 255, text: '1.2.3' });
  assert.equal(decodeVersion(Buffer.from([2, 0, 1, 1])).text, '1.1.0-rc2');
  assert.equal(decodeVersion(Buffer.from([0, 0, 1, 1])).text, '1.1.0');
  assert.equal(decodeVersion(Buffer.from([1, 2, 3])), null);

  const c = decodeConfig(bfl1Config({ ranges: [[470_000_000, 608_000_000], [614_000_000, 800_000_000]], optical: [[1270, 1330], [1530, 1570]] }));
  assert.deepEqual(c.ranges, [{ minHz: 470_000_000, maxHz: 608_000_000 }, { minHz: 614_000_000, maxHz: 800_000_000 }]);
  assert.deepEqual(c.optical, [{ minNm: 1270, maxNm: 1330 }, { minNm: 1530, maxNm: 1570 }]);
  // by hand: six bytes that are not read, one range, one optical range
  const raw = Buffer.from([9, 9, 9, 9, 9, 9, 1, 0x80, 0xb2, 0x03, 0x1c, 0x00, 0x08, 0xaf, 0x2f, 1, 0x1e, 0x05, 0x1e, 0x05]);
  assert.deepEqual(decodeConfig(raw), { ranges: [{ minHz: 470_004_352, maxHz: 800_000_000 }], optical: [{ minNm: 1310, maxNm: 1310 }] });

  const rec = Buffer.concat([Buffer.from([2, 0, 0x31, 0x01, 7]), Buffer.from('TUNE \0\0\0\0\0', 'latin1'), Buffer.from([0x44, 0x02, 0x6c, 0x02])]);
  assert.deepEqual(decodeFilterRecord(rec), { id: 2, flags: 7, name: 'TUNE', min: 580, max: 620 });
  assert.deepEqual(bfl1FilterRecord(2, { flags: 7, name: 'TUNE', min: 580, max: 620 }).subarray(15), Buffer.from([0x44, 0x02, 0x6c, 0x02]));
  assert.equal(decodeFilterRecord(rec.subarray(0, 18)), null);
});

test('bfl1: a status report decodes for each model, byte by byte', () => {
  const tx = Buffer.alloc(26);
  tx[0] = 0x06;            // panel locked (bit 1), events waiting (bit 2)
  tx[2] = (1 << 3) | 2;    // left light red, right light green
  tx[4] = 0x03;            // link on, boost on
  tx.writeUInt32LE(5000, 6); tx.writeUInt32LE(11, 10); tx.writeUInt32LE(22, 14); tx.writeUInt32LE(33, 18); tx.writeUInt32LE(12345, 22);
  assert.deepEqual(decodeStatus(tx, true), {
    panelLocked: true, eventsWaiting: true, rightLed: 2, leftLed: 1, linkOn: true, boostOn: true,
    antennaVolts: 5000, laserCurrent: 11, rfDetector: 22, antennaCurrent: 33, supplyVolts: 12345,
  });
  const rx = Buffer.alloc(22);
  rx[2] = 2 << 3; rx[4] = 0x01;
  rx.writeUInt32LE(1, 6); rx.writeUInt32LE(850, 10); rx.writeUInt32LE(11900, 14); rx.writeUInt32LE(4, 18);
  assert.deepEqual(decodeStatus(rx, false), {
    panelLocked: false, eventsWaiting: false, rightLed: 0, leftLed: 2, linkOn: true, boostOn: false,
    antennaVolts: 1, photodiode: 850, supplyVolts: 11900, antennaCurrent: 4,
  });
  assert.equal(decodeStatus(tx.subarray(0, 25), true), null);
  assert.equal(decodeStatus(rx.subarray(0, 21), false), null);
  assert.deepEqual(decodeStatus(bfl1Status({ transmitter: false, leftLed: 2, linkOn: true, antennaVolts: 1, photodiode: 850, supplyVolts: 11900, antennaCurrent: 4 }), false), decodeStatus(rx, false));
});

test('bfl1: gain, mode and filter are written out as the unit names them', () => {
  assert.deepEqual([-6, 0, 6].map(gainText), ['-6', '±0', '+6']);
  assert.deepEqual([0, 1, 255, 7].map(modeText), ['IFB', 'ANT', 'UNKWN', 'UNKWN']);
  assert.equal(filterText({ flags: 3, min: 470, max: 550 }), '470-550');
  assert.equal(filterText({ flags: 7, min: 580, max: 620 }), 'Tunable');
});

// ---------------------------------------------------------------- start-up

test('bflt1: the start-up exchange, in order', async () => {
  await withUnit('bflt1', {}, ({ unit, dev }) => {
    assert.deepEqual(sent(unit), [
      '0/0', '2/0 003200',
      '0/15', '0/2', '0/3', '0/4', '0/7', '0/8',
      '64/1 0:304', '64/1 0:305', '64/1 1:305', '64/1 2:305', '64/1 3:305',
      '64/1 0:0', '64/1 0:200', '64/1 0:201', '64/1 0:202', '64/1 0:300', '64/1 0:302', '64/1 0:303', '64/1 0:306',
      '2/0 013200',
    ]);
    assert.ok(unit.log.every((r) => r.dst === 0), 'every request goes to address 0');
    assert.deepEqual(dev.identity(), { model: 'BFLT1', firmware: '1.2.0', serial: '24150001' });
    assert.equal(dev.versions.boot, '1.0.0');
    assert.equal(dev.productName, 'BFLT1');
    assert.equal(dev.id.name, 'BFLT1');
    assert.equal(unit.state.statusOn, true);
    assert.equal(unit.state.statusPeriod, 50);
  });
});

test('bflr1: the start-up exchange reads no transmitter setting', async () => {
  await withUnit('bflr1', {}, ({ unit, dev }) => {
    assert.deepEqual(sent(unit), [
      '0/0', '2/0 003200', '0/15', '0/2', '0/3', '0/4', '0/7', '0/8',
      '64/1 0:0', '64/1 0:200', '64/1 0:201', '64/1 0:202', '2/0 013200',
    ]);
    assert.deepEqual(dev.identity(), { model: 'BFLR1', firmware: '1.2.0', serial: '24150002' });
  });
});

test('bfl1: a unit that refuses the session, or does not answer, does not open', async () => {
  const unit = await startBfl1Fake({ model: 'bflt1', openCode: 9 });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 300, tries: 1 });
  const dev = new Bfl1Device({ link, model: modelById('bflt1'), report() {} });
  try {
    await link.connect();
    await assert.rejects(dev.open(), /did not open a session/);
    assert.equal(unit.log.length, 1, 'nothing follows a refused session');
  } finally {
    dev.close();
    link.close();
    await unit.close();
  }
});

test('bfl1: the settings read at start-up are reported, with the name as the channel name', async () => {
  await withUnit('bflt1', { state: { name: 'STAGE LEFT', gain: 6, mode: 1, boostOn: true, linkOn: true, filterId: 1, laserPower: 42 } }, ({ state, settings, card }) => {
    assert.deepEqual(state.channelName, { channels: { 1: 'STAGE LEFT' } });
    assert.equal(settings.name, 'STAGE LEFT');
    assert.equal(settings.rfMode, 'ANT');
    assert.equal(settings.gain, '+6');
    assert.equal(settings.boost, true);
    assert.equal(settings.link, true);
    assert.equal(settings.filter, '550-630');
    assert.equal(settings.tunableFrequency, 600, 'the middle of the tunable filter');
    assert.equal(settings.opticalPower, 4.2, 'a tenth of the laser power setting');
    assert.equal(card.mode, 'ANT');
    assert.equal(card.gain, '+6');
    assert.equal(card.filter, '550-630');
    assert.equal(card.opt, 4.2);
    assert.equal(card.tuned, false);
    assert.equal(card.filterFreq, null);
  });
});

test('bfl1: the settings offered, for each model', async () => {
  await withUnit('bflt1', {}, ({ dev }) => {
    const p = Object.fromEntries(dev.properties().map((x) => [x.id, x]));
    assert.deepEqual(Object.keys(p), ['name', 'rfMode', 'gain', 'boost', 'link', 'filterType', 'filter', 'tunableFrequency', 'band', 'opticalPower', 'voltage']);
    assert.deepEqual(p.name.value, { type: 'string', maxLength: 12 });
    assert.deepEqual(p.rfMode.value.options, ['IFB', 'ANT']);
    assert.deepEqual(p.gain.value.options, ['-6', '±0', '+6']);
    // the kind of filter, then the band-pass filters that are valid and visible (the third is not visible)
    assert.deepEqual(p.filterType.value.options, ['Tunable', 'Bandpass']);
    assert.deepEqual(p.filter.value.options, ['470-550', '550-630']);
    assert.equal(p.filter.label, 'Bandpass (MHz)');
    // the band-pass list shows for Bandpass, the tuning centre for Tunable
    assert.deepEqual(p.filter.visibleWhen, { property: 'filterType', in: ['Bandpass'] });
    assert.deepEqual(p.tunableFrequency.visibleWhen, { property: 'filterType', in: ['Tunable'] });
    assert.deepEqual(p.tunableFrequency.value, { type: 'number', unit: 'MHz', min: 460, max: 740, step: 1 });
    assert.equal(p.opticalPower.access, 'readOnly');
    assert.equal(p.voltage.access, 'readOnly');
    assert.ok(dev.properties().every((x) => x.stateBinding.key === UNIT && x.stateBinding.path[0] === x.id));
    assert.deepEqual(dev.propertyGroups().map((g) => g.id), ['general', 'filter', 'status']);
  });
  await withUnit('bflr1', {}, ({ dev }) => {
    assert.deepEqual(dev.properties().map((x) => x.id), ['name', 'rfMode', 'gain', 'boost', 'opticalPower', 'voltage']);
    assert.deepEqual(dev.propertyGroups().map((g) => g.id), ['general', 'status']);
  });
  // a transmitter with no tunable filter offers no tunable frequency, and one with no visible filter no filter choice
  await withUnit('bflt1', { filters: [{ flags: 1, name: 'A', min: 470, max: 550 }, { flags: 5, name: 'T', min: 580, max: 620 }] }, ({ dev }) => {
    assert.deepEqual(dev.properties().map((x) => x.id), ['name', 'rfMode', 'gain', 'boost', 'link', 'opticalPower', 'voltage']);
  });
});

// ---------------------------------------------------------------- writes

test('bfl1: a write is followed by a save of that setting and a save of everything', async () => {
  await withUnit('bflt1', { state: { mode: 1, gain: 0 } }, async ({ unit, dev, settings }) => {
    const from = unit.log.length;
    await dev.set({ propertyId: 'gain', value: '+6' });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:201=06', '2/2 c900', '2/3']);
    assert.equal(unit.state.gain, 6);
    assert.equal(settings.gain, '+6', 'this stand-in answers a write with the value as stored');
    assert.deepEqual(unit.state.saved, [201]);
    assert.equal(unit.state.savedAll, 1);
    await dev.set({ propertyId: 'gain', value: '-6' });
    assert.equal(unit.log.find((r, i) => i > from + 2 && r.group === 64 && r.payload.length === 5).payload[4], 0xfa, 'a negative gain is one signed byte');
  });
});

test('bfl1: a name is written as fifteen bytes, and only a name the unit takes', async () => {
  await withUnit('bflr1', {}, async ({ unit, dev, state, settings }) => {
    const from = unit.log.length;
    await dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'Rx_1 -a' });
    const w = unit.log[from];
    assert.equal(w.payload.length, 17);
    assert.deepEqual(w.payload, Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('Rx_1 -a', 'latin1'), Buffer.alloc(6)]));
    assert.deepEqual(sent(unit, from).slice(1, 3), ['2/2 0000', '2/3']);
    assert.equal(unit.state.name, 'Rx_1 -a');
    assert.equal(settings.name, 'Rx_1 -a');
    assert.deepEqual(state.channelName, { channels: { 1: 'Rx_1 -a' } });
    await dev.set({ propertyId: 'name', value: 'TWELVE CHARS' });
    assert.equal(unit.state.name, 'TWELVE CHARS');

    const before = unit.log.length;
    await refused(dev.set({ propertyId: 'name', value: '' }), /blank/);
    await refused(dev.set({ propertyId: 'name', value: '   ' }), /blank/);
    await refused(dev.set({ propertyId: 'name', value: 'THIRTEEN CHAR' }), /12/);
    await refused(dev.set({ propertyId: 'name', value: 'no.dots' }), /letters/);
    await refused(dev.set({ propertyId: 'name', value: 'é' }), /letters/);
    assert.equal(unit.log.length, before, 'a refused name sends nothing');
  });
});

test('bfl1: the RF mode is written only when it changes', async () => {
  await withUnit('bflt1', { state: { mode: 1 } }, async ({ unit, dev, settings }) => {
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'rfMode', value: 'ANT' }), /unchanged/);
    await refused(dev.set({ propertyId: 'rfMode', value: 'LINE' }));
    assert.equal(unit.log.length, from);
    await dev.set({ propertyId: 'rfMode', value: 'IFB' });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:202=00', '2/2 ca00', '2/3']);
    assert.equal(settings.rfMode, 'IFB');
  });
});

test('bflt1: gain, boost, filter and filter frequency are refused in IFB mode', async () => {
  await withUnit('bflt1', { state: { mode: 0 } }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'gain', value: '+6' }), /IFB/);
    await refused(dev.set({ propertyId: 'boost', value: true }), /IFB/);
    await refused(dev.set({ propertyId: 'filter', value: '550-630' }), /IFB/);
    await refused(dev.set({ propertyId: 'tunableFrequency', value: 600 }), /IFB/);
    assert.equal(unit.log.length, from, 'nothing is sent');
    // the link is switched in either mode
    await dev.set({ propertyId: 'link', value: false });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:303=00', '2/2 2f01', '2/3']);
    assert.equal(unit.state.linkOn, false);
  });
});

test('bflt1: gain is one of three values and is written only when it changes', async () => {
  await withUnit('bflt1', { state: { mode: 1, gain: 6 } }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'gain', value: '+6' }), /unchanged/);
    await refused(dev.set({ propertyId: 'gain', value: '+3' }), /one of/);
    await refused(dev.set({ propertyId: 'gain', value: 3 }), /one of/);
    assert.equal(unit.log.length, from);
    await dev.set({ propertyId: 'gain', value: '±0' });
    assert.equal(unit.state.gain, 0);
  });
});

test('bflt1: boost and link are only ever switched to the other state', async () => {
  await withUnit('bflt1', { state: { mode: 1, boostOn: false, linkOn: true } }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await dev.set({ propertyId: 'boost', value: false });
    await dev.set({ propertyId: 'link', value: true });
    assert.equal(unit.log.length, from, 'the state it already has is not written');
    await refused(dev.set({ propertyId: 'boost', value: 'on' }));
    await dev.set({ propertyId: 'boost', value: true });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:200=01', '2/2 c800', '2/3']);
    assert.equal(unit.state.boostOn, true);
  });
});

test('bflt1: a filter is chosen from the valid, visible ones and written as its index', async () => {
  await withUnit('bflt1', { state: { mode: 1, filterId: 0 } }, async ({ unit, dev, settings, card }) => {
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'filter', value: '630-710' }), /not a band-pass filter/);
    await refused(dev.set({ propertyId: 'filter', value: 'Tunable' }), /not a band-pass filter/);
    assert.equal(unit.log.length, from);
    await dev.set({ propertyId: 'filter', value: '550-630' });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:300=01', '2/2 2c01', '2/3']);
    assert.equal(settings.filter, '550-630');
    assert.equal(card.filter, '550-630');
    // the same filter again is written again
    const again = unit.log.length;
    await dev.set({ propertyId: 'filter', value: '550-630' });
    assert.equal(sent(unit, again)[0], '64/1 0:300=01');

    // choosing the tunable filter reads its record again
    const tune = unit.log.length;
    assert.equal(settings.filterType, 'Bandpass');
    await dev.set({ propertyId: 'filterType', value: 'Tunable' });
    assert.deepEqual(sent(unit, tune).slice(0, 4), ['64/1 0:300=03', '64/1 3:305', '2/2 2c01', '2/3']);
    assert.equal(card.filter, 'Tunable');
    assert.deepEqual([settings.filterType, settings.filter], ['Tunable', null]);
    assert.equal(card.tuned, true);
    assert.equal(card.filterFreq, '580-620');
    assert.equal(card.band, '580-620 MHz', 'the strip shows the range as tuned');

    // back to Bandpass: the band-pass filter used last; the kind already in use writes nothing
    const back = unit.log.length;
    await dev.set({ propertyId: 'filterType', value: 'Bandpass' });
    assert.equal(sent(unit, back)[0], '64/1 0:300=01');
    assert.deepEqual([settings.filterType, settings.filter, card.band], ['Bandpass', '550-630', '550-630 MHz']);
    const same = unit.log.length;
    await dev.set({ propertyId: 'filterType', value: 'Bandpass' });
    assert.equal(unit.log.length, same);
    await refused(dev.set({ propertyId: 'filterType', value: 'Notch' }), /not a kind of filter/);
  });
});

test('bflt1: Bandpass chosen with no band-pass filter used before takes the first the unit lists', async () => {
  await withUnit('bflt1', { state: { mode: 1, filterId: 3 } }, async ({ unit, dev, settings }) => {
    assert.equal(settings.filterType, 'Tunable');
    const from = unit.log.length;
    await dev.set({ propertyId: 'filterType', value: 'Bandpass' });
    assert.equal(sent(unit, from)[0], '64/1 0:300=00');
    assert.deepEqual([settings.filterType, settings.filter], ['Bandpass', '470-550']);
  });
});

test('bflt1: the filter frequency is written as a whole number of MHz within 460 to 740', async () => {
  await withUnit('bflt1', { state: { mode: 1, filterId: 3 } }, async ({ unit, dev, settings, card }) => {
    assert.equal(card.filterFreq, '580-620');
    let from = unit.log.length;
    await dev.set({ propertyId: 'tunableFrequency', value: 650 });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:302=8a02', '2/2 2e01', '2/3']);
    // the unit says its frequency changed: the filter is read again, and the tunable filter's record with it
    await until(() => card.filterFreq === '630-670', 'the tuned range');
    assert.equal(settings.tunableFrequency, 650);
    // the two ends of the range are taken
    from = unit.log.length;
    await dev.set({ propertyId: 'tunableFrequency', value: 460 });
    assert.equal(sent(unit, from)[0], '64/1 0:302=cc01');
    from = unit.log.length;
    await dev.set({ propertyId: 'tunableFrequency', value: 740 });
    assert.equal(sent(unit, from)[0], '64/1 0:302=e402');
    // anything else is refused, and nothing is written
    from = unit.log.filter((r) => r.group === 64 && r.payload.length > 4).length;
    for (const value of [459, 741, 100, 9000.4, 600.5, 'x', '', null, true]) {
      await refused(dev.set({ propertyId: 'tunableFrequency', value }), /whole number of MHz from 460 to 740/);
    }
    assert.equal(unit.log.filter((r) => r.group === 64 && r.payload.length > 4).length, from, 'nothing is written');
  });
  await withUnit('bflt1', { state: { mode: 1 }, filters: [{ flags: 3, name: 'A', min: 470, max: 550 }] }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'tunableFrequency', value: 600 }), /no tunable filter/);
    assert.equal(unit.log.length, from);
  });
});

test('bflr1: gain needs the link on and ANT mode; boost is refused in ANT mode', async () => {
  await withUnit('bflr1', { state: { mode: 1, linkOn: false, gain: 0 } }, async ({ unit, dev, card }) => {
    await until(() => card.linkLed === 'off' && dev.linkOn === false, 'a status report');
    const from = unit.log.length;
    await refused(dev.set({ propertyId: 'gain', value: '+6' }), /link is off/);
    await refused(dev.set({ propertyId: 'boost', value: true }), /ANT/);
    assert.equal(unit.log.filter((r, i) => i >= from && r.group === 64).length, 0);
    unit.state.linkOn = true;
    await until(() => dev.linkOn === true, 'the link coming on');
    await dev.set({ propertyId: 'gain', value: '+6' });
    assert.equal(unit.state.gain, 6);
    await refused(dev.set({ propertyId: 'gain', value: '+6' }), /unchanged/);
  });
  await withUnit('bflr1', { state: { mode: 0, linkOn: true } }, async ({ unit, dev }) => {
    await until(() => dev.linkOn === true, 'a status report');
    await refused(dev.set({ propertyId: 'gain', value: '+6' }), /IFB/);
    await dev.set({ propertyId: 'boost', value: true });
    assert.equal(unit.state.boostOn, true);
  });
});

test('bflr1: there is no link, filter or filter frequency setting, and readings cannot be written', async () => {
  await withUnit('bflr1', {}, async ({ unit, dev }) => {
    const from = unit.log.filter((r) => r.group === 64).length;
    for (const propertyId of ['link', 'filterType', 'filter', 'tunableFrequency']) await refused(dev.set({ propertyId, value: true }), /no .* setting/);
    for (const propertyId of ['opticalPower', 'voltage']) await refused(dev.set({ propertyId, value: 1 }), /read-only/);
    await refused(dev.set({ propertyId: 'nothing', value: 1 }));
    assert.equal(unit.log.filter((r) => r.group === 64).length, from);
  });
});

test('bfl1: a write the unit refuses is still followed by the saves, and fails', async () => {
  await withUnit('bflt1', { state: { mode: 1, gain: 0 }, refuse: [201] }, async ({ unit, dev, settings }) => {
    const from = unit.log.length;
    await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /parameter locked/);
    assert.deepEqual(sent(unit, from), ['64/1 0:201=06', '2/2 c900', '2/3']);
    assert.equal(settings.gain, '±0');
  });
});

test('bfl1: a save the unit refuses fails the change, and both saves are still sent', async () => {
  await withUnit('bflt1', { state: { mode: 1, gain: 0 }, saveCode: 10 }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /was not saved in the unit \(execution error\)/);
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:201=06', '2/2 c900', '2/3']);
    assert.equal(unit.state.gain, 6, 'the write itself was taken');
    assert.deepEqual(unit.state.saved, []);
    assert.equal(unit.state.savedAll, 1);
  });
  await withUnit('bflr1', { state: { mode: 0 }, saveAllCode: 14 }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await assert.rejects(dev.set({ propertyId: 'boost', value: true }), /was not saved in the unit \(execution not allowed\)/);
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:200=01', '2/2 c800', '2/3']);
    assert.deepEqual(unit.state.saved, [200]);
  });
  // the write's own refusal is the one reported when both are refused
  await withUnit('bflt1', { state: { mode: 1, gain: 0 }, refuse: [201], saveCode: 10 }, async ({ dev }) => {
    await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /parameter locked/);
  });
});

test('bfl1: a unit that acknowledges a write with nothing and raises no event still takes the change', async () => {
  // what a unit puts in the answer to a write is not laid down: with nothing in it the write succeeds, and the
  // shown value follows the next thing the unit says about the setting
  await withUnit('bflt1', { state: { mode: 1, gain: 0 }, plainWrites: true }, async ({ unit, dev, settings }) => {
    const from = unit.log.length;
    await dev.set({ propertyId: 'gain', value: '+6' });
    assert.deepEqual(sent(unit, from).slice(0, 3), ['64/1 0:201=06', '2/2 c900', '2/3']);
    assert.equal(unit.state.gain, 6);
    assert.deepEqual(unit.state.saved, [201]);
    assert.equal(settings.gain, '±0', 'nothing the unit said named the new value yet');
    dev.onFrame({ protocol: 'netv21', code: 0, group: 64, cmd: 1, payload: Buffer.from([0, 0, 201, 0, 6]) });
    await until(() => settings.gain === '+6', 'the value once the unit names it');
  });
});

// ---------------------------------------------------------------- answers that arrive out of turn

/**
 * A device on a stand-in unit over a stream in this process, with the Bluetooth link rules. `deliver(bytes, emit)`
 * decides how each answer of the unit reaches the Link (default: as it is).
 */
async function overStream(id, { unitOpts = {}, deliver = (bytes, emit) => emit(bytes), answerMs = 300 } = {}, fn) {
  const unit = createBfl1Unit({ model: id, statusEveryMs: 0, ...unitOpts });
  const stream = new EventEmitter();
  stream.destroyed = false;
  stream.readyState = 'open';
  stream.destroy = () => { if (!stream.destroyed) { stream.destroyed = true; stream.readyState = 'closed'; stream.emit('close'); } };
  const emit = (bytes) => { if (!stream.destroyed) stream.emit('data', Buffer.from(bytes)); };
  const sock = { write: (bytes) => setImmediate(() => deliver(Buffer.from(bytes), emit)) };
  unit.attach(sock);
  stream.write = (buf) => { unit.receive(sock, Buffer.from(buf)); return true; };
  const link = new Link({ host: 'bt:test', port: 0, ...LINK_RULES, timeoutMs: 300, open: async () => stream });
  const state = { [UNIT]: {}, [SETTINGS]: {} };
  const report = (k, v) => {
    if (k === UNIT) Object.assign(state[UNIT], v);
    else if (k === SETTINGS) Object.assign(state[SETTINGS], v.channels[1]);
  };
  const dev = new Bfl1Device({ link, model: modelById(id), report, answerMs });
  try {
    await link.connect();
    await fn({ unit, dev, link, emit, settings: state[UNIT], card: state[SETTINGS] });
  } finally {
    dev.close();
    link.close();
    unit.stop();
  }
}

/** A status report as the unit sends it by itself, with this status byte. */
const pushed = (status) => slip.encode(netv21.build({ src: 0, dst: 0xfe, token: 0, status, group: 0, cmd: 11,
  payload: bfl1Status({ transmitter: true, linkOn: true, supplyVolts: 12000 }) }));

test('bfl1: a status report just before each answer changes nothing, whatever its status byte says', async () => {
  // which status byte a unit gives the reports it sends by itself is not laid down: with the acknowledgement
  // bit (0x40) a report ends the request under way, and the unit's own answer follows by itself
  for (const flags of [0x00, 0x80, 0x40, 0xc0]) {
    await overStream('bflt1', { unitOpts: { refuse: [201], state: { mode: 1, gain: 0 } }, deliver: (bytes, emit) => { emit(pushed(flags)); emit(bytes); } },
      async ({ unit, dev, settings }) => {
        await dev.open();
        const what = `status byte 0x${flags.toString(16)}`;
        assert.deepEqual(dev.identity(), { model: 'BFLT1', firmware: '1.2.0', serial: '24150001' }, what);
        assert.equal(dev.versions.boot, '1.0.0', what);
        assert.equal(dev.productName, 'BFLT1', what);
        assert.deepEqual(dev.ifbRange, { min: 470, max: 800 }, what);
        assert.equal(dev.filters.filter(Boolean).length, 4, what);
        assert.equal(dev.supplyVolts, 12000, what);
        // every request went out once, in order
        assert.deepEqual(sent(unit).slice(0, 8), ['0/0', '2/0 003200', '0/15', '0/2', '0/3', '0/4', '0/7', '0/8'], what);
        assert.equal(unit.log.length, 22, what);
        // a write the unit refuses fails, and the saves follow all the same
        let from = unit.log.length;
        await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /parameter locked/, what);
        assert.deepEqual(sent(unit, from), ['64/1 0:201=06', '2/2 c900', '2/3'], what);
        // one it takes succeeds
        from = unit.log.length;
        await dev.set({ propertyId: 'name', value: 'NEW' });
        assert.equal(settings.name, 'NEW', what);
        assert.deepEqual(unit.state.saved.slice(-1), [0], what);
      });
  }
});

test('bfl1: every answer arriving twice changes nothing', async () => {
  // a request sent again can be answered twice; the second answer lands on whatever is asked next
  // straight after the first, or just before the answer to the next request
  for (const late of [false, true]) {
    let last = null;
    const twice = (bytes, emit) => {
      if (!late) { emit(bytes); emit(bytes); return; }
      if (last) emit(last);
      emit(bytes);
      last = bytes;
    };
    await overStream('bflt1', { unitOpts: { refuse: [201], saveCode: 0, state: { mode: 1, gain: 0, name: 'ONE' } }, deliver: twice }, async ({ unit, dev, settings }) => {
      await dev.open();
      await dev.refresh();
      assert.deepEqual(dev.identity(), { model: 'BFLT1', firmware: '1.2.0', serial: '24150001' });
      assert.deepEqual([settings.name, settings.rfMode, settings.gain, settings.filter], ['ONE', 'ANT', '±0', '470-550']);
      assert.equal(unit.log.length, 22, 'every request went out once');
      await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /parameter locked/);
      await dev.set({ propertyId: 'rfMode', value: 'IFB' });
      assert.equal(unit.state.mode, 0);
      await until(() => settings.rfMode === 'IFB', 'the new mode');
    });
  }
});

test('bfl1: a write whose own answer never comes is not reported as done', async () => {
  // the write's answer is swallowed and an acknowledged status report comes in its place
  let swallow = false;
  const deliver = (bytes, emit) => {
    const m = netv21.parse(one(bytes));
    if (swallow && m.group === 64 && m.cmd === 1) { emit(pushed(0x40)); return; }
    emit(bytes);
  };
  await overStream('bflt1', { unitOpts: { state: { mode: 1, gain: 0 } }, deliver, answerMs: 80 }, async ({ unit, dev, settings }) => {
    await dev.open();
    await dev.refresh();
    swallow = true;
    const from = unit.log.length;
    await assert.rejects(dev.set({ propertyId: 'gain', value: '+6' }), /the unit did not answer/);
    assert.deepEqual(sent(unit, from), ['64/1 0:201=06', '2/2 c900', '2/3'], 'sent once, and the saves follow');
    assert.equal(settings.gain, '±0');
    // a read that is not answered by the unit itself is carried on from
    await dev.pollStatus();
    swallow = false;
  });
});

test('bfl1: what the unit says about itself is taken whenever it arrives', async () => {
  await withUnit('bflr1', { statusEveryMs: 0 }, async ({ dev }) => {
    const say = (cmd, payload) => dev.onFrame({ protocol: 'netv21', isAck: true, code: 0, group: 0, cmd, payload });
    say(2, Buffer.from('BFLR1\0\0B\x02\x03US', 'latin1'));
    say(3, Buffer.from('99990000', 'latin1'));
    say(4, Buffer.from('BFLR1-X', 'latin1'));
    say(7, Buffer.from([0xff, 1, 3, 2]));
    say(8, Buffer.from([0xff, 0, 1, 1]));
    assert.deepEqual(dev.id, { name: 'BFLR1', option: 'B', hwClass: 2, hwRev: 3, country: 'US' });
    assert.deepEqual(dev.identity(), { model: 'BFLR1', firmware: '2.3.1', serial: '99990000' });
    assert.deepEqual([dev.productName, dev.versions.boot], ['BFLR1-X', '1.1.0']);
    // with an error code nothing is taken
    dev.onFrame({ protocol: 'netv21', isAck: true, code: 10, group: 0, cmd: 3, payload: Buffer.from('X') });
    assert.equal(dev.serial, '99990000');
  });
});

// ---------------------------------------------------------------- status and events

test('bflt1: status reports arrive by themselves and drive the lights, the link and the supply voltage', async () => {
  await withUnit('bflt1', { state: { mode: 1, linkOn: true, boostOn: false, supplyVolts: 12340, antennaVolts: 5000 } }, async ({ unit, dev, card, settings }) => {
    await until(() => card.volts === 12.34, 'a status report');
    assert.equal(card.linkLed, 'green');
    assert.equal(card.boostLed, 'off');
    assert.equal(settings.voltage, 12.34);
    assert.equal(settings.link, true);
    // nothing was asked for
    assert.equal(unit.log.filter((r) => r.group === 0 && (r.cmd === 10 || r.cmd === 11)).length, 0);
    unit.state.boostOn = true;
    await until(() => card.boostLed === 'green', 'boost on');
    assert.equal(settings.boost, true);
    // a red light is a fault, whatever the function's state
    unit.state.leftLed = 1;
    await until(() => card.linkLed === 'red', 'the link fault');
    unit.state.leftLed = 4;
    unit.state.linkOn = false;
    await until(() => card.linkLed === 'off', 'the link off');
    assert.equal(dev.linkOn, false);
  });
});

test('bfl1: boost is not shown on in the mode that has none', async () => {
  await withUnit('bflt1', { state: { mode: 0, boostOn: true } }, async ({ dev, card }) => {
    await until(() => dev.lastStatusAt !== null && card.boostLed === 'off', 'a status report');
    assert.equal(dev.boostOn, false, 'a transmitter in IFB mode');
  });
  await withUnit('bflr1', { state: { mode: 1, boostOn: true } }, async ({ dev, card }) => {
    await until(() => dev.lastStatusAt !== null && card.boostLed === 'off', 'a status report');
    assert.equal(dev.boostOn, false, 'a receiver in ANT mode');
  });
  await withUnit('bflr1', { state: { mode: 0, boostOn: true } }, async ({ card }) => {
    await until(() => card.boostLed === 'green', 'boost on');
  });
});

test('bflr1: the optical power and supply voltage come from the status report, a thousandth each', async () => {
  await withUnit('bflr1', { state: { photodiode: 857, supplyVolts: 11900 } }, async ({ card, settings }) => {
    await until(() => card.opt === 0.857, 'a status report');
    assert.equal(card.volts, 11.9);
    assert.equal(settings.opticalPower, 0.857);
  });
});

test('bfl1: a report sent as an event, and a short report, are handled', async () => {
  await withUnit('bflr1', { statusFlags: 0x80, state: { photodiode: 500 } }, async ({ card }) => {
    await until(() => card.opt === 0.5, 'a status report with the event flag');
  });
  await withUnit('bflr1', { statusEveryMs: 0 }, async ({ dev, card }) => {
    dev.onFrame({ protocol: 'netv21', code: 0, group: 0, cmd: 11, payload: Buffer.alloc(10) });
    assert.equal(card.opt, null, 'a report shorter than its layout changes nothing');
    dev.onFrame({ protocol: 'netv21', code: 17, group: 0, cmd: 11, payload: bfl1Status({ transmitter: false, photodiode: 900 }) });
    dev.onFrame({ protocol: 'netv2', code: 0, group: 0, cmd: 11, payload: bfl1Status({ transmitter: false, photodiode: 900 }) });
    assert.equal(card.opt, null, 'a report with a response code, or in another protocol, is not taken');
  });
});

test('bfl1: waiting events are fetched, and each names what is read again', async () => {
  await withUnit('bflt1', { state: { mode: 1 } }, async ({ unit, dev, settings }) => {
    await until(() => dev.lastStatusAt !== null, 'a status report');
    let from = unit.log.length;
    unit.state.name = 'RENAMED';
    unit.state.gain = -6;
    unit.raise(1);
    await until(() => settings.name === 'RENAMED' && settings.gain === '-6', 'the changed settings');
    assert.deepEqual(sent(unit, from).slice(0, 4), ['0/13', '64/1 0:0', '64/1 0:201', '64/1 0:202']);

    from = unit.log.length;
    unit.state.filterId = 1;
    unit.raise(2);
    await until(() => settings.filter === '550-630', 'the changed filter');
    assert.deepEqual(sent(unit, from).slice(0, 2), ['0/13', '64/1 0:300']);

    // other events read nothing
    from = unit.log.length;
    for (const code of [0, 3, 4, 5, 11]) unit.raise(code);
    await until(() => unit.log.length > from, 'the events being fetched');
    await delay(60);
    assert.deepEqual([...new Set(sent(unit, from))], ['0/13']);
  });
  await withUnit('bflr1', { state: { mode: 0 } }, async ({ unit, dev, settings }) => {
    await until(() => dev.lastStatusAt !== null, 'a status report');
    const from = unit.log.length;
    unit.state.mode = 1;
    unit.raise(2);
    unit.raise(1);
    await until(() => settings.rfMode === 'ANT', 'the changed mode');
    assert.deepEqual(sent(unit, from).slice(0, 4), ['0/13', '64/1 0:0', '64/1 0:201', '64/1 0:202'], 'a receiver reads nothing for a changed frequency');
  });
});

test('bfl1: status reports that have stopped are switched on again, and nothing else is polled', async () => {
  await withUnit('bflr1', {}, async ({ unit, dev }) => {
    await until(() => dev.lastStatusAt !== null, 'a status report');
    const from = unit.log.length;
    await dev.pollStatus();
    await dev.refresh();
    assert.equal(unit.log.length, from, 'nothing is sent while reports arrive');
    unit.quiet();
    await delay(120);
    await dev.pollStatus();
    assert.deepEqual(sent(unit, from), ['2/0 013200']);
    await dev.pollStatus();
    assert.equal(unit.log.length, from + 1, 'asked once in the quiet time');
  }, { statusQuietMs: 60 });
  // a unit that has never reported is not asked again
  await withUnit('bflr1', { statusEveryMs: 0 }, async ({ unit, dev }) => {
    const from = unit.log.length;
    await delay(80);
    await dev.pollStatus();
    assert.equal(unit.log.length, from);
    // the short status report counts as a report as well: it starts the quiet clock, and shows nothing
    dev.onFrame({ protocol: 'netv21', code: 0, group: 0, cmd: 10, payload: Buffer.alloc(4) });
    assert.notEqual(dev.lastStatusAt, null);
    assert.equal(dev.supplyVolts, null);
    await until(() => Date.now() - dev.lastStatusAt > 20, 'the quiet time');
    await dev.pollStatus();
    assert.deepEqual(sent(unit, from), ['2/0 013200']);
  }, { statusQuietMs: 20 });
});

// ---------------------------------------------------------------- card

test('bfl1: the card shows gain in ANT mode only, and a transmitter in IFB mode its whole RF range', async () => {
  await withUnit('bflt1', { state: { mode: 0, gain: 6, filterId: 1 }, config: { ranges: [[470_000_000, 608_000_000], [470_000_000, 790_000_000]] } }, async ({ card, settings, dev }) => {
    assert.equal(card.mode, 'IFB');
    assert.equal(card.gain, '--');
    assert.equal(card.filter, '470-790', 'the last RF range of the configuration');
    assert.equal(card.tuned, false);
    assert.equal(settings.filter, '550-630');
    assert.equal(settings.gain, '+6');
    await dev.set({ propertyId: 'rfMode', value: 'ANT' });
    assert.equal(card.mode, 'ANT');
    assert.equal(card.gain, '+6');
    assert.equal(card.filter, '550-630');
  });
  await withUnit('bflr1', { state: { mode: 0, gain: -6 } }, async ({ card }) => {
    assert.equal(card.gain, '--');
    assert.ok(!('filter' in card) && !('filterFreq' in card));
  });
});

test('bfl1: each card layout shows the lights in three states, and only a transmitter the filter', () => {
  const t = layoutFor(modelById('bflt1')).channel;
  const r = layoutFor(modelById('bflr1')).channel;
  for (const nodes of [t, r]) {
    for (const [bind, label] of [['linkLed', 'Link'], ['boostLed', 'Boost']]) {
      const lights = nodes.filter((n) => n.type === 'indicator' && n.bind === `${SETTINGS}.${bind}`);
      assert.deepEqual(lights.map((n) => [n.label, n.tone, n.on, n.visibleWhen.equals]), [
        [label, 'destructive', 'red', 'red'], [label, 'success', 'green', 'green'], [label, 'neutral', 'never', 'off'],
      ]);
    }
  }
  const labels = (nodes) => nodes.filter((n) => n.type === 'value').map((n) => [n.label, n.unit ?? null, n.region ?? null]);
  assert.deepEqual(labels(t), [['Mode', null, null], ['Gain', 'dB', null], ['Band', null, 'footer'], ['Opt', 'mW', null], ['Voltage', 'V', 'detail']]);
  assert.deepEqual(labels(r), [['Mode', null, null], ['Gain', 'dB', null], ['Opt', 'mW', null], ['Voltage', 'V', 'detail']]);
  assert.ok(!r.some((n) => n.label === 'Band'), 'a receiver has no filter');
  assert.ok(![...t, ...r].some((n) => n.type === 'meter'));
});

// ---------------------------------------------------------------- through the adapter

test('bfl1: the adapter opens a unit, reports it connected, writes a setting and closes the session', async () => {
  for (const id of ['bflt1', 'bflr1']) {
    const unit = await startBfl1Fake({ model: id, statusEveryMs: 20, state: { mode: 0 } });
    const a = createMonitoringAdapter({ id: 'net:127.0.0.1', product: productId(modelById(id)), config: { host: '127.0.0.1', port: unit.port } }, { refreshIntervalMs: 60_000, meterIntervalMs: 60_000 });
    const states = new Map();
    const warnings = [];
    a.onState = (k, v) => states.set(k, k === UNIT ? { ...states.get(k), ...v } : v);
    a.onWarnings = (w) => warnings.push(...w);
    try {
      const info = await a.open();
      assert.equal(info.channelCount, 1);
      assert.deepEqual(info.identity, { model: id.toUpperCase(), firmware: '1.2.0', serial: id === 'bflt1' ? '24150001' : '24150002' });
      assert.equal(unit.log.filter((r) => r.group === 0 && r.cmd === 0).length, 1, 'the session is opened once');
      assert.equal(unit.log.filter((r) => r.group === 0 && r.cmd === 2).length, 1, 'the unit is asked what it is once');
      assert.equal(states.get('connection').connected, true);
      assert.deepEqual(warnings, []);
      await a.setProperty({ propertyId: 'rfMode', value: 'ANT' });
      assert.equal(states.get(UNIT).rfMode, 'ANT');
      await assert.rejects(a.setProperty({ propertyId: 'rfMode', value: 'ANT' }), (e) => e.status === 400);
    } finally {
      await a.close();
    }
    assert.deepEqual(sent(unit).at(-1), '0/1', 'the session is closed');
    await unit.close();
  }
});

test('bfl1: a unit that says it is another model opens with a warning', async () => {
  const unit = await startBfl1Fake({ model: 'bflt1', name: 'BFLR1' });
  const a = createMonitoringAdapter({ id: 'net:127.0.0.1', product: productId(modelById('bflt1')), config: { host: '127.0.0.1', port: unit.port } }, { refreshIntervalMs: 60_000, meterIntervalMs: 60_000 });
  const warnings = [];
  a.onState = () => {};
  a.onWarnings = (w) => warnings.push(...w);
  try {
    await a.open();
    assert.equal(warnings[0]?.id, 'model-mismatch');
  } finally {
    await a.close();
    await unit.close();
  }
});

test('bfl1: the settings read are the ones this file names', () => {
  assert.deepEqual(PARAM, { NAME: 0, BOOST: 200, GAIN: 201, RF_MODE: 202, FILTER_ID: 300, TUNE_FREQ: 302, LINK: 303, FILTER_COUNT: 304, FILTER_RECORD: 305, LASER_POWER: 306 });
});
