// Powered antennas (BFA, LFA, ADFA) reached through the unit they are connected
// to: the host's device list, the message tunnel, the antenna device, discovery,
// and an antenna opened through the real shell from its id alone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { Link } from '../driver/link.js';
import { modelById } from '../driver/models.js';
import { probeUnit } from '../driver/discover.js';
import { UNIT_KEY } from '../driver/datalist/table-device.js';
import { startFakeUnit } from '../driver/fake/fake-unit.js';
import { fakeAntenna, netv21AntennaHandler } from '../driver/fake/xfa-fake.js';
import { GROUP, SYSTEM } from '../driver/wire/netv21.js';
import {
  PowerLineHost, XfaDevice, busIdHex, decodeFiltersInfo, decodeGainInfo, decodeTunableInfo, decodeFilterTypeNames, decodeStatus,
  encodeName, decodeSerial, cleanName, nameProblem, replyTimeoutFor, listHostAntennas, describePlCode, hostInputName, isAntennaType,
} from '../driver/powerline/index.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until cond() holds, or fails after ms. */
async function until(cond, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(20);
  }
}

async function withHost(antennas, fn, { model = 'matf', name = 'MATF', ...hostOptions } = {}) {
  // the simulated MATF passes antenna messages on only between begin and end
  const handler = netv21AntennaHandler(antennas, { beginEnd: name === 'MATF', ...hostOptions });
  const unit = await startFakeUnit({ model, name, extra: handler });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 600 });
  try {
    await link.connect();
    await fn(unit, link, handler.state);
  } finally {
    link.close();
    await unit.close();
  }
}

const lastUnit = (states) => Object.assign({}, ...states.filter(([k]) => k === UNIT_KEY).map(([, v]) => v));

test('info blobs decode: gain, tuning and filter ranges, status', () => {
  assert.deepEqual(decodeGainInfo(Buffer.from([12, 0, 24])), { value: 12, min: 0, max: 24 });
  assert.deepEqual(decodeGainInfo(Buffer.from([0xfd, 0xf4, 12])), { value: -3, min: -12, max: 12 }, 'gain info is signed');
  const names = Buffer.alloc(30); names.write('TUN', 0); names.write('SAW', 10); names.write('WIDE', 20);
  assert.deepEqual(decodeFilterTypeNames(names), ['TUN', 'SAW', 'WIDE']);
  assert.deepEqual(decodeFilterTypeNames(Buffer.alloc(30)), ['Tunable', 'NB', 'WB'], 'a blank name keeps its standard one');
  const some = Buffer.alloc(30); some.write('TUN', 0); some.write('WIDE', 20);
  assert.deepEqual(decodeFilterTypeNames(some), ['TUN', 'WIDE', 'WB'], 'names are read one after the other; one missing at the end keeps its standard name');
  assert.equal(decodeFilterTypeNames(Buffer.alloc(29)), null);
  assert.equal(decodeSerial(Buffer.from('AB\0CD     ', 'latin1')), 'ABCD');
  assert.equal(decodeSerial(Buffer.from('ABCDEFGHI', 'latin1')), null, 'fewer than ten bytes is no serial');
  assert.equal(cleanName('a-b_c 9!?é.'), 'a-b_c 9');
  assert.equal(nameProblem('a-b_c 9'), null);
  assert.equal(nameProblem(' ROOF 1 '), null, 'blanks are legal anywhere');
  assert.match(nameProblem('ROOF-LEFT'), /at most 8/);
  assert.match(nameProblem('ab#c'), /letters, digits/);
  assert.match(nameProblem('é'), /letters, digits/);
  assert.deepEqual([1, 2, 3, 4].map((i) => hostInputName('SPL2208', i)), ['1A', '1B', '2A', '2B']);
  assert.deepEqual([1, 2, 3].map((i) => hostInputName('bflx2', i)), ['A', 'B', null]);
  assert.equal(hostInputName('MATF', 3), 3);
  assert.deepEqual([0, 1, 2, 3, 4].map(isAntennaType), [false, true, true, true, false]);
  assert.deepEqual([...encodeName('ROOF-LEFT-1')], [...Buffer.from('ROOF-LEF\0', 'latin1')], 'a name is eight characters and a terminator');
  assert.equal(encodeName('A').length, 9);
  assert.equal(replyTimeoutFor(300), 1500);
  assert.equal(replyTimeoutFor(500), 1950);
  const t = Buffer.alloc(6); t.writeInt16LE(600, 0); t.writeInt16LE(470, 2); t.writeInt16LE(790, 4);
  assert.deepEqual(decodeTunableInfo(t), { value: 600, min: 470, max: 790 });
  const f = Buffer.alloc(44);
  f.writeInt16LE(470, 0); f.writeInt16LE(790, 2); f.writeInt16LE(606, 4); f.writeInt16LE(614, 6); f.writeInt16LE(550, 8); f.writeInt16LE(630, 10);
  const fi = decodeFiltersInfo(f);
  assert.deepEqual(fi.saw, { min: 606, max: 614 });
  assert.deepEqual(fi.fixed[0], { min: 550, max: 630 });
  assert.equal(fi.fixed.length, 9);
  assert.equal(decodeFiltersInfo(Buffer.alloc(10)), null);
  assert.deepEqual(decodeStatus(Buffer.from([0x60 | 0x04])), { alarmDcIn: true, alarmDcOut: false, blinking: false, led: 'Blue' });
  assert.equal(busIdHex(0xabc), '00000abc');
});

test('a NETv21 host lists its antennas by input, side and bus id', async () => {
  const bfa = fakeAntenna({ model: 'bfa', busId: 0x11223344, input: 2, side: 'B' });
  const lfa = fakeAntenna({ model: 'lfa', busId: 0x55667788, input: 1 });
  await withHost([bfa, lfa], async (_unit, link) => {
    const host = new PowerLineHost(link);
    const list = await host.list();
    assert.deepEqual(list.map((d) => [d.input, d.index, d.side, d.busId]), [
      [1, 0, 'A', 0x55667788],
      [2, 0, 'B', 0x11223344],
    ]);
    assert.ok(list.every((d) => !('model' in d)), 'the list does not say which model an antenna is');
    assert.equal((await host.find(0x11223344)).input, 2);
    assert.equal(await host.find(0x99), null);
  });
});

test('the antenna device reads its settings and ranges, and writes, clamps and saves', async () => {
  const bfa = fakeAntenna({ model: 'bfa', busId: 0x0a0b0c0d, input: 3, side: 'A', gain: { value: 10, min: 0, max: 20 } });
  await withHost([bfa], async (_unit, link) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0x0a0b0c0d, statusEveryMs: 0 });
    await dev.open();
    const props = new Map(dev.properties().map((p) => [p.id, p]));
    assert.deepEqual(props.get('Gain').value, { type: 'number', unit: 'dB', step: 1, min: 0, max: 20 });
    assert.deepEqual(props.get('GainMode').value.options, ['OFF', 'Bypass', 'Normal']);
    assert.deepEqual(props.get('FilterType').value.options, ['Tunable', 'NB', 'WB']);
    assert.deepEqual(props.get('TunableFilterFreq').value, { type: 'number', unit: 'MHz', step: 1, min: 470, max: 790 });
    assert.deepEqual(props.get('FixedFilter').value.options, ['470-550 MHz', '550-630 MHz', '630-710 MHz']);
    assert.equal(props.get('DcIn').access, 'readOnly');
    assert.ok(props.has('Boost') && props.has('DcOut'));
    assert.equal(dev.channelCount, 1);
    assert.deepEqual(dev.identity(), { model: 'BFA', firmware: '1.7.0', serial: 'WA0012345' });

    await dev.refresh();
    let u = lastUnit(states);
    assert.equal(u.Name, 'BFA');
    assert.equal(u.GainMode, 'Normal');
    assert.equal(u.Gain, 10);
    assert.equal(u.FilterType, 'Tunable');
    assert.equal(u.FixedFilter, '470-550 MHz');
    assert.equal(u.NarrowBandFilter, '606-614 MHz');
    assert.equal(u.TunableBand, '580-620 MHz', 'the band the tunable filter passes now');
    assert.equal(u.DisplayColorMode, 'Black');
    assert.equal(u.DisplayRotate, '0°');
    assert.equal(u.DcIn, 12, 'the supply is shown in whole volts');
    assert.equal(u.DcOut, 12);
    assert.equal(u.HostInput, 3);
    assert.equal(u.HostSide, 'A');
    assert.equal(u.StatusLed, 'Orange');
    // the antenna's card: its name and a channel view of its readings
    const lastOf = (key) => states.filter(([k]) => k === key).at(-1)[1];
    assert.deepEqual(lastOf('channelName').channels, { 1: 'BFA' });
    assert.deepEqual(lastOf('x.wisycom-rfof.settings').channels[1], {
      gain: '+10 dB', filter: '580-620 MHz', supply: 12, statusLed: 'Orange', alarmDcIn: false, alarmDcOut: false, boost: false,
    });
    assert.ok(!states.some(([k]) => k === 'frequency'), 'an antenna reports no carrier frequency');

    // gain is clamped to the antenna's range, and each change is saved on the antenna
    await dev.set({ propertyId: 'Gain', value: 35 });
    assert.equal(bfa.get('Gain'), 20);
    assert.equal(lastUnit(states).Gain, 20);
    assert.equal(bfa.state.saves, 1);

    // a wide-band filter is chosen by its range; the index is written
    await dev.set({ propertyId: 'FilterType', value: 'WB' });
    await dev.set({ propertyId: 'FixedFilter', value: '630-710 MHz' });
    assert.equal(bfa.get('FilterType'), 2);
    assert.equal(bfa.get('FixedFilterFreq'), 3);
    assert.equal(lastUnit(states).FixedFilter, '630-710 MHz');

    // each frequency choice is refused unless its filter type is the one in use
    await assert.rejects(dev.set({ propertyId: 'TunableFilterFreq', value: 700 }), (e) => e.status === 400 && /Tunable/.test(e.message));
    assert.equal(bfa.get('TunableFilterFreq'), 600);
    await dev.set({ propertyId: 'FilterType', value: 'NB' });
    await assert.rejects(dev.set({ propertyId: 'FixedFilter', value: '630-710 MHz' }), (e) => e.status === 400 && /WB/.test(e.message));
    await dev.set({ propertyId: 'FilterType', value: 'Tunable' });
    // the tunable filter moves anywhere in its range, not only inside the band it passes now
    await dev.set({ propertyId: 'TunableFilterFreq', value: 700 });
    assert.equal(bfa.get('TunableFilterFreq'), 700);
    assert.equal(lastUnit(states).TunableBand, '680-720 MHz', 'the band is read again after the frequency changes');
    await dev.set({ propertyId: 'TunableFilterFreq', value: 1000 });
    assert.equal(bfa.get('TunableFilterFreq'), 790);
    await dev.set({ propertyId: 'DisplayColorMode', value: 'White' });
    assert.equal(bfa.get('DisplayColorMode'), 1);
    assert.equal(lastUnit(states).DisplayColorMode, 'White');
    assert.deepEqual(props.get('Name').value, { type: 'string', maxLength: 8, pattern: '^[A-Za-z0-9_ -]*$' });
    await dev.set({ propertyId: 'Name', value: 'ROOF-LEF' });
    assert.equal(bfa.get('Name'), 'ROOF-LEF');
    // a name that is too long, or has characters the antenna does not take, is refused: nothing is written or saved
    const nameWrites = () => bfa.log.filter((l) => l.cmd === 27 && l.payload.length > 5 && l.payload.readUInt32LE(1) === 0);
    const nameWrite = () => nameWrites().at(-1).payload.subarray(5);
    const [writes, saved] = [nameWrites().length, bfa.state.saves];
    await assert.rejects(dev.set({ propertyId: 'Name', value: 'ROOF-LEFT-1' }), (e) => e.status === 400 && /at most 8/.test(e.message));
    await assert.rejects(dev.set({ propertyId: 'Name', value: 'ab#c é!' }), (e) => e.status === 400 && /letters, digits/.test(e.message));
    await assert.rejects(dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'MAST/2' }), (e) => e.status === 400);
    assert.deepEqual([nameWrites().length, bfa.state.saves, bfa.get('Name')], [writes, saved, 'ROOF-LEF']);
    // blanks are legal and do not fail the read-back
    const saves = bfa.state.saves;
    await dev.set({ propertyId: 'Name', value: 'abc ' });
    assert.deepEqual([...nameWrite()], [...Buffer.from('abc \0\0\0\0\0', 'latin1')]);
    assert.equal(lastUnit(states).Name, 'abc');
    assert.equal(bfa.state.saves, saves + 1, 'a name with a trailing blank is still saved');
    await dev.set({ propertyId: 'Name', value: '  X ' });
    assert.deepEqual([...nameWrite()], [...Buffer.from('  X \0\0\0\0\0', 'latin1')]);
    assert.equal(lastUnit(states).Name, 'X');
    assert.equal(bfa.log.filter((l) => l.cmd === 27 && l.payload.length > 5 && l.payload.readUInt32LE(1) === 0).at(-1).payload.length, 5 + 9,
      'a name write carries nine bytes');
    await dev.set({ propertyId: 'channelName', channelIndex: 1, value: 'MAST' });
    assert.equal(bfa.get('Name'), 'MAST');
    assert.equal(lastOf('channelName').channels[1], 'MAST');
    await dev.set({ propertyId: 'Boost', value: true });
    assert.equal(bfa.get('Boost'), true);

    // gain only applies while Gain mode is Normal
    await dev.set({ propertyId: 'GainMode', value: 'Bypass' });
    assert.equal(lastOf('x.wisycom-rfof.settings').channels[1].gain, 'Bypass', 'the card shows the mode when gain does not apply');
    await assert.rejects(dev.set({ propertyId: 'Gain', value: 5 }), (e) => e.status === 400 && /Normal/.test(e.message));
    for (const id of ['DcIn', 'StatusLed', 'HostInput', 'TunableBand']) {
      await assert.rejects(dev.set({ propertyId: id, value: 1 }), (e) => e.status === 400 && /read-only/.test(e.message), id);
    }
    await assert.rejects(dev.set({ propertyId: 'Nope', value: 1 }), (e) => e.status === 400);

    // identify blinks the antenna and shows in its status
    await dev.set({ propertyId: 'Identify', value: true });
    assert.equal(bfa.state.blink, 30);
    assert.equal(lastUnit(states).Identify, true);
    bfa.state.status = 0x20 | 0x08; // red, DC out alarm
    await dev.pollStatus();
    u = lastUnit(states);
    assert.equal(u.StatusLed, 'Orange', 'the LED colour is not updated while the display blinks');
    assert.equal(u.AlarmDcOut, true);
    await dev.set({ propertyId: 'Identify', value: false });
    await dev.pollStatus();
    assert.equal(lastUnit(states).StatusLed, 'Red');
  });
});

test('gain limits are signed and follow the filter in use', async () => {
  const lfa = fakeAntenna({ model: 'lfa', busId: 0x51, gain: { value: -3, min: -12, max: 12 } });
  await withHost([lfa], async (_unit, link) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('lfa'), report: (k, v) => states.push([k, v]), busId: 0x51, statusEveryMs: 0 });
    await dev.open();
    const props = new Map(dev.properties().map((p) => [p.id, p]));
    assert.deepEqual(props.get('Gain').value, { type: 'number', unit: 'dB', step: 1, min: -12, max: 12 });
    assert.ok(!props.has('AlarmDcOut'), 'only the BFA has a DC output to alarm on');
    await dev.refresh();
    assert.equal(lastUnit(states).Gain, -3);
    await dev.set({ propertyId: 'Gain', value: -40 });
    assert.equal(lfa.get('Gain'), -12);
    // another filter path has another gain range: it is read again after the filter type changes
    lfa.state.gain = { value: -12, min: -6, max: 6 };
    await dev.set({ propertyId: 'FilterType', value: 'NB' });
    await dev.set({ propertyId: 'Gain', value: 40 });
    assert.equal(lfa.get('Gain'), 6);
  });
});

test('the firmware is read in the unit\'s byte order and gates what older antennas lack', async () => {
  const old = fakeAntenna({ model: 'adfa', busId: 0x61, firmware: [2, 3, 1] }); // 1.3-rc2
  const cur = fakeAntenna({ model: 'adfa', busId: 0x62, input: 2, firmware: [0xff, 4, 1], filterNames: ['TUN', 'SAW', 'WIDE'] });
  await withHost([old, cur], async (_unit, link) => {
    const a = new XfaDevice({ link, model: modelById('adfa'), report: () => {}, busId: 0x61, statusEveryMs: 0 });
    await a.open();
    assert.equal(a.identity().firmware, '1.3.0-rc2');
    assert.ok(!a.properties().some((p) => p.id === 'DisplayRotate'), 'no display rotation before 1.3-rc4');
    await a.refresh();
    assert.ok(!old.log.some((l) => l.cmd === 27 && [18, 19].includes(l.payload.readUInt32LE(1) >>> 16)), 'entries the firmware lacks are not read');
    await assert.rejects(a.set({ propertyId: 'DisplayRotate', value: '180°' }), (e) => e.status === 400);
    await a.close();

    const states = [];
    const b = new XfaDevice({ link, model: modelById('adfa'), report: (k, v) => states.push([k, v]), busId: 0x62, statusEveryMs: 0 });
    await b.open();
    assert.equal(b.identity().firmware, '1.4.0');
    const props = new Map(b.properties().map((p) => [p.id, p]));
    assert.deepEqual(props.get('FilterType').value.options, ['TUN', 'SAW', 'WIDE'], 'the antenna names its own filter types');
    assert.ok(props.has('DisplayRotate'));
    await b.refresh();
    assert.equal(lastUnit(states).FilterType, 'TUN');
    await b.set({ propertyId: 'FilterType', value: 'WIDE' });
    assert.equal(cur.get('FilterType'), 2);
    await assert.rejects(b.set({ propertyId: 'FilterType', value: 'NB' }), (e) => e.status === 400, 'the standard names are replaced by the antenna\'s');
    await b.set({ propertyId: 'FilterType', value: 'SAW' });
    assert.equal(cur.get('FilterType'), 1);
    await b.set({ propertyId: 'DisplayRotate', value: '180°' });
    assert.equal(cur.get('DisplayRotate'), 1);
  });
});

// The simulated MATF answers for an antenna only between begin and end; that gate is the simulator's own.
// What is checked here is what is sent, and in which order.
test('a host is opened once; a MATF is not asked for a power-line timeout, and each antenna is bracketed', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0x71, input: 2 });
  await withHost([a], async (unit, link, host) => {
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0x71, statusEveryMs: 0 });
    await dev.open();
    const sys = unit.log.filter((l) => l.group === GROUP.SYSTEM && l.cmd === SYSTEM.OPEN);
    assert.equal(sys.length, 1, 'the host gets its own OPEN once');
    const first = unit.log.findIndex((l) => l.group === GROUP.POWER_LINE);
    assert.ok(unit.log.findIndex((l) => l.group === GROUP.SYSTEM && l.cmd === SYSTEM.OPEN) < first, 'before the first power-line command');
    assert.equal(host.log.filter((l) => l.cmd === 0).length, 0, 'a MATF is neither asked for its power-line timeout nor set to one');
    assert.equal(dev.host.timeoutMs, 1500);
    // the antenna is asked what it is before anything is read from it
    const plCmds = a.log.map((l) => l.cmd);
    assert.ok(plCmds.indexOf(2) >= 0 && plCmds.indexOf(2) < plCmds.indexOf(27), 'ID before the first parameter read');
    // begin [input - 1, index] comes before the antenna's OPEN
    const begin = host.log.findIndex((l) => l.cmd === 8);
    assert.deepEqual([...host.log[begin].payload], [1, 0]);
    assert.ok(begin < host.log.findIndex((l) => l.cmd === 1 && l.payload[2] === 0));
    assert.equal(a.state.open, true);
    await dev.refresh();
    await dev.close();
    assert.equal(a.state.open, false);
    assert.deepEqual([...host.log.at(-1).payload], [1, 0]);
    assert.equal(host.log.at(-1).cmd, 9, 'end follows the antenna\'s CLOSE');
    assert.ok(!unit.log.some((l) => l.group === GROUP.SYSTEM && l.cmd === SYSTEM.CLOSE), 'the host itself is not closed');
  });
});

// How a real host answers for an antenna during a scan is not known; the driver does not wait for such an answer:
// it asks the host whether it is scanning and stays away meanwhile.
test('an antenna is left alone while its host scans, and found again afterwards', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0x91, input: 1 });
  const antennas = [a];
  await withHost(antennas, async (_unit, link, host) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0x91, statusEveryMs: 0 });
    await dev.open();
    await dev.refresh();
    host.scanning = true;
    await delay(1100); // the scan state is asked again after a second
    const before = a.log.length;
    await dev.refresh();
    await dev.pollStatus();
    await assert.rejects(dev.set({ propertyId: 'Gain', value: 3 }), (e) => e.status === 400 && /scanning/.test(e.message));
    assert.equal(a.log.length, before, 'nothing reaches the antenna during a scan');
    // the scan put another antenna ahead of it
    antennas.unshift(fakeAntenna({ model: 'lfa', busId: 0x92, input: 1 }));
    host.scanning = false;
    await delay(1100);
    await dev.refresh();
    assert.equal(dev.where.index, 1);
    assert.equal(lastUnit(states).Name, 'BFA');
  });
});

test('two entries with one bus id are told apart by input', async () => {
  const one = fakeAntenna({ model: 'bfa', busId: 0xb1, input: 1, seed: { Name: 'ONE' } });
  const two = fakeAntenna({ model: 'bfa', busId: 0xb1, input: 3, seed: { Name: 'TWO' } });
  await withHost([one, two], async (_unit, link) => {
    const host = new PowerLineHost(link);
    assert.equal((await host.find(0xb1, 3)).input, 3);
    assert.equal(await host.find(0xb1), null, 'an ambiguous bus id requires an input');
    assert.equal(await host.find(0xb1, 2), null, 'not guessed when the bus id is listed twice');
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0xb1, input: 3, statusEveryMs: 0 });
    await dev.open();
    await dev.refresh();
    assert.equal(lastUnit(states).Name, 'TWO');
  });
});

// The place of an antenna is checked against the host's list before each refresh and change, by bus id.
test('an antenna is found again by bus id after its host renumbers the input', async () => {
  const target = fakeAntenna({ model: 'adfa', busId: 0xfeed0001, input: 2 });
  const antennas = [target];
  await withHost(antennas, async (_unit, link) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('adfa'), report: (k, v) => states.push([k, v]), busId: 0xfeed0001, statusEveryMs: 0 });
    await dev.open();
    assert.equal(dev.where.index, 0);
    // a rescan finds another antenna ahead of it on the same input
    antennas.unshift(fakeAntenna({ model: 'lfa', busId: 0xfeed0002, input: 2, seed: { Name: 'OTHER' } }));
    await dev.refresh();
    assert.equal(dev.where.index, 1);
    assert.equal(lastUnit(states).Name, 'ADFA');
    await dev.set({ propertyId: 'DisplayBrightness', value: 99 });
    assert.equal(target.get('DisplayBrightness'), 10);
    assert.equal(antennas[0].get('DisplayBrightness'), 5);
  });
});

test('an antenna that is no longer listed fails to open with a clear reason', async () => {
  await withHost([], async (_unit, link) => {
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0x1 });
    await assert.rejects(dev.open(), /not listed by its host/);
  });
});

test('discovery lists a host and then each antenna on its inputs', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0x00000042, input: 4, side: 'B' });
  const unit = await startFakeUnit({ model: 'matf', name: 'MATF', extra: netv21AntennaHandler([a], { beginEnd: true }) });
  try {
    const found = await probeUnit('127.0.0.1', unit.port);
    assert.deepEqual(found.map((f) => [f.model.id, f.busId, f.input, f.side]), [['matf', undefined, undefined, undefined], ['bfa', 0x42, 4, 'B']]);
    assert.equal(found[1].product, 'plugin:wisycom-rfof/bfa');
  } finally {
    await unit.close();
  }
});

test('an antenna opens through the shell from its id alone and shares the host connection', async () => {
  const handle = await (await import('../main.js')).default;
  const a = fakeAntenna({ model: 'bfa', busId: 0x00c0ffee, input: 1, seed: { Name: 'MAST' } });
  const unit = await startFakeUnit({ model: 'matf', name: 'MATF', extra: netv21AntennaHandler([a], { beginEnd: true }) });
  const id = `net:127.0.0.1:${unit.port}~00c0ffee`;
  const path = `/devices/${encodeURIComponent(id)}`;
  const req = async (method, p, body) => {
    const res = await fetch(`${handle.url}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const controller = new AbortController();
  const records = [];
  (async () => {
    try {
      const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (event && data) records.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {}
  })();
  const unitState = () => Object.assign({}, ...records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches).filter((p) => p.key === UNIT_KEY).map((p) => p.value));
  try {
    const added = await req('POST', '/devices', { id, product: 'plugin:wisycom-rfof/bfa', config: {} });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const deadline = Date.now() + 15_000;
    let row;
    while (Date.now() < deadline) {
      row = (await req('GET', '/devices')).body.devices.find((x) => x.id === id);
      if (row?.status.status === 'ok') break;
      await delay(50);
    }
    assert.equal(row?.status.status, 'ok', JSON.stringify(row?.status));
    while (Date.now() < deadline && unitState().Name !== 'MAST') await delay(25);
    assert.equal(unitState().Name, 'MAST');
    assert.equal(unit.connections(), 1);
    const set = await req('POST', `${path}/commands`, { requestId: 't-gain', propertyId: 'Gain', value: 15 });
    assert.ok([200, 202, 204].includes(set.status), JSON.stringify(set.body));
    while (Date.now() < deadline && a.get('Gain') !== 15) await delay(25);
    assert.equal(a.get('Gain'), 15);
  } finally {
    await req('DELETE', path);
    controller.abort();
    await unit.close();
    await handle.close();
  }
});

test('a scan is started on all inputs, on the booster-powered ones, or on one input, and stopped', async () => {
  const { PowerLineHost } = await import('../driver/powerline/host.js');
  await withHost([], async (_unit, link, host) => {
    const h = new PowerLineHost(link, { protocol: 'netv21', name: 'matf' });
    await h.startScan();
    assert.deepEqual(host.scans.at(-1), { input: 255, mode: 1 }, 'all inputs');
    await h.startScan({ boostedOnly: true });
    assert.deepEqual(host.scans.at(-1), { input: 255, mode: 0 }, 'booster-powered inputs');
    await h.startScan({ input: 2 });
    assert.deepEqual(host.scans.at(-1), { input: 2, mode: 1 }, 'one input, by its 0-based index');
    assert.equal(host.scanning, true);
    await h.stopScan();
    assert.equal(host.scanning, false);
  });
});

test('after a scan, the antennas it found are listed for discovery, read over the connection already held', async () => {
  const { relistAntennas, discoveryEntry } = await import('../adapter.js');
  const { PowerLineHost } = await import('../driver/powerline/host.js');
  const bfa = fakeAntenna({ model: 'bfa', busId: 0x01020304, input: 1, side: 'A' });
  const adfa = fakeAntenna({ model: 'adfa', busId: 0x05060708, input: 2, side: 'B' });
  await withHost([bfa], async (_unit, link, host) => {
    const host0 = modelById('matf');
    host.toFind.push(adfa);
    assert.deepEqual((await relistAntennas('192.0.2.40', 2101, link, host0)).map((a) => a.model.id), ['bfa']);
    await new PowerLineHost(link, { protocol: 'netv21', name: 'matf' }).startScan({ input: 1 });
    await new Promise((r) => setTimeout(r, 800));
    const found = await relistAntennas('192.0.2.40', 2101, link, host0);
    assert.deepEqual(found.map((a) => [a.model.id, a.input, a.side]), [['bfa', 1, 'A'], ['adfa', 2, 'B']]);
    const e = discoveryEntry('192.0.2.40', found[1], 2101, 'MATF');
    assert.equal(e.id, 'net:192.0.2.40~05060708');
    assert.equal(e.name, 'ADFA on MATF input 2B');
  });
});

test('display rotation is offered when the antenna gives no firmware version', async () => {
  const a = fakeAntenna({ model: 'lfa', busId: 0x84, firmware: null });
  await withHost([a], async (_unit, link) => {
    const dev = new XfaDevice({ link, model: modelById('lfa'), report: () => {}, busId: 0x84, statusEveryMs: 0 });
    await dev.open();
    assert.equal(dev.identity().firmware, undefined);
    assert.ok(dev.properties().some((p) => p.id === 'DisplayRotate'));
  });
});

test('the tables name the filter type, gain mode, rotation and supply entries as the antenna defines them', async () => {
  const { loadTable } = await import('../driver/datalist/datalist.js');
  for (const id of ['bfa', 'lfa', 'adfa']) {
    const by = Object.fromEntries(loadTable(id).params.map((p) => [p.k, p]));
    assert.deepEqual(by.FilterType.enum.map((e) => e[1]), ['Tunable', 'NB', 'WB'], id);
    assert.deepEqual(by.GainMode.enum.map((e) => e[1]), ['OFF', 'Bypass', 'Normal'], id);
    assert.deepEqual(by.DisplayRotate.enum.map((e) => e[1]), ['0°', '180°'], id);
    assert.equal(by.FixedFilterFreq.enum, undefined, id);
    assert.equal(by.DcIn.label, 'Supply');
    if (by.DcOut) assert.equal(by.DcOut.label, 'DC out');
  }
});

test('the antenna settings are named plainly: pass-through, filters by name, and the hardware', async () => {
  const bfa = fakeAntenna({ model: 'bfa', busId: 0x0a0b0c11, input: 1, side: 'A', saw: { min: 940, max: 960 }, tunable: { value: 600, min: 450, max: 710 } });
  const named = fakeAntenna({ model: 'lfa', busId: 0x0a0b0c12, input: 2, side: 'A', filterNames: ['Tunable', 'Fix-1', '4G-STOP'] });
  await withHost([bfa, named], async (_unit, link) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0x0a0b0c11, statusEveryMs: 0 });
    await dev.open();
    const props = new Map(dev.properties().map((p) => [p.id, p]));
    assert.deepEqual([props.get('Boost').label, props.get('Boost').group], ['DC pass-through (Boost)', 'pass']);
    assert.deepEqual([props.get('Remote').label, props.get('Remote').group], ['Data pass-through', 'pass']);
    assert.ok(dev.propertyGroups().some((g) => g.id === 'pass'));
    assert.equal(props.get('FixedFilter').label, 'Wide-band filter (WB)');
    assert.equal(props.get('NarrowBandFilter').label, 'Narrow-band filter (NB)');
    assert.equal(props.get('DisplayColorMode').label, 'Display colour');
    await dev.refresh();
    assert.deepEqual([lastUnit(states).HwOption, lastUnit(states).MainRev, lastUnit(states).FilterRev], ['B', '01.01', 1]);
    await dev.close();

    // an antenna that names its filter types, and has no pass-through
    const other = new XfaDevice({ link, model: modelById('lfa'), report: () => {}, busId: 0x0a0b0c12, statusEveryMs: 0 });
    await other.open();
    const p2 = new Map(other.properties().map((p) => [p.id, p]));
    assert.equal(p2.get('FixedFilter').label, '4G-STOP filter');
    assert.equal(p2.get('NarrowBandFilter').label, 'Fix-1 filter');
    assert.ok(!p2.has('Boost') && !p2.has('Remote') && !other.propertyGroups().some((g) => g.id === 'pass'));
    await other.close();
  });
});

test('the antenna card shows gain with its sign, and the band of the tunable filter in use', async () => {
  const bfa = fakeAntenna({ model: 'bfa', busId: 0x0a0b0c21, input: 1, side: 'A', gain: { value: 10, min: -12, max: 27 } });
  await withHost([bfa], async (_unit, link) => {
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0x0a0b0c21, statusEveryMs: 0 });
    await dev.open();
    await dev.refresh();
    const card = () => states.filter(([k]) => k === 'x.wisycom-rfof.settings').at(-1)[1].channels[1];
    assert.equal(card().gain, '+10 dB', 'amplifying');
    assert.equal(card().filter, '580-620 MHz', 'the band the antenna reports for its tunable filter');
    await dev.set({ propertyId: 'Gain', value: -6 });
    assert.equal(card().gain, '-6 dB', 'attenuating');
    await dev.set({ propertyId: 'Gain', value: 0 });
    assert.equal(card().gain, '0 dB');
    await dev.set({ propertyId: 'TunableFilterFreq', value: 610 });
    assert.equal(card().filter, '590-630 MHz', 'the band follows the tuning');
    await dev.close();
  });
});

// ---- model, session and reachability rules ----

test('the model of a listed antenna comes from its own ID reply, not from the type byte of the list', async () => {
  // type bytes that follow no model order, and two entries that are not powered antennas
  const bfa = fakeAntenna({ model: 'bfa', busId: 0xa1, input: 1, type: 3 });
  const lfa = fakeAntenna({ model: 'lfa', busId: 0xa2, input: 2, type: 3 });
  const adfa = fakeAntenna({ model: 'adfa', busId: 0xa3, input: 3, type: 1 });
  const other = fakeAntenna({ model: 'bfa', busId: 0xa4, input: 4, type: 4 });
  const none = fakeAntenna({ model: 'bfa', busId: 0xa5, input: 4, type: 0 });
  await withHost([bfa, lfa, adfa, other, none], async (_unit, link) => {
    const host = new PowerLineHost(link, { name: 'MATF' });
    assert.deepEqual((await host.list()).map((d) => d.busId), [0xa1, 0xa2, 0xa3], 'only entries of type 1, 2 or 3 are powered antennas');
    assert.equal((await host.identify(2, 0)).name, 'LFA');
    const found = await listHostAntennas(link, modelById('matf') ?? { id: 'matf' }, modelById, (m) => m.id);
    assert.deepEqual(found.map((f) => [f.model.id, f.busId]), [['bfa', 0xa1], ['lfa', 0xa2], ['adfa', 0xa3]]);
  });
});

test('an antenna that names another model, or none, is not opened and not offered', async () => {
  const wrong = fakeAntenna({ model: 'bfa', busId: 0xa6, input: 1, idName: 'LFA' });
  const mute = fakeAntenna({ model: 'bfa', busId: 0xa7, input: 2, idName: null });
  const strange = fakeAntenna({ model: 'bfa', busId: 0xa8, input: 3, idName: 'XYZ' });
  await withHost([wrong, mute, strange], async (_unit, link, host) => {
    const a = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xa6, statusEveryMs: 0 });
    await assert.rejects(a.open(), /expected BFA, the antenna identifies as LFA/);
    await a.close();
    assert.equal(wrong.state.open, false, 'it is closed again');
    assert.equal(host.begun.size, 0, 'and its bracket on the host is ended');
    const b = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xa7, statusEveryMs: 0 });
    await assert.rejects(b.open(), /did not say what it is/);
    await b.close();
    assert.ok(!wrong.log.some((l) => l.cmd === 27) && !mute.log.some((l) => l.cmd === 27), 'no setting is read from or written to either');
    // discovery offers the first as what it says it is, and leaves the other two out
    const found = await listHostAntennas(link, modelById('matf') ?? { id: 'matf' }, modelById, (m) => m.id);
    assert.deepEqual(found.map((f) => [f.model.id, f.busId]), [['lfa', 0xa6]]);
  });
});

test('listing the antennas of a host leaves the bracket of an open antenna alone', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xa9, input: 1 });
  const b = fakeAntenna({ model: 'lfa', busId: 0xaa, input: 2 });
  await withHost([a, b], async (_unit, link, host) => {
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xa9, statusEveryMs: 0 });
    await dev.open();
    const found = await listHostAntennas(link, modelById('matf') ?? { id: 'matf' }, modelById, (m) => m.id);
    assert.deepEqual(found.map((f) => f.model.id), ['bfa', 'lfa']);
    assert.deepEqual([...host.begun], ['0.0'], 'the open antenna is still between begin and end; the other is not');
    assert.ok(!host.log.some((l) => l.cmd === 9 && l.payload[0] === 0), 'no end was sent for the open antenna');
    await dev.refresh();
    await dev.close();
    assert.equal(host.begun.size, 0);
  });
});

test('nothing is asked of the antennas for discovery while the host scans', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xab, input: 1 });
  await withHost([a], async (_unit, link, host) => {
    host.scanning = true;
    assert.deepEqual(await listHostAntennas(link, modelById('matf') ?? { id: 'matf' }, modelById, (m) => m.id), []);
    assert.equal(a.log.length, 0);
  });
});

test('a unit that is taken up as a host model but does not carry antenna messages is not asked for antennas', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xac, input: 1 });
  await withHost([a], async (unit, link, host) => {
    const before = unit.log.length;
    assert.deepEqual(await listHostAntennas(link, { id: 'bflx2' }, modelById, (m) => m.id, 'PFL-T'), []);
    assert.equal(unit.log.length, before, 'nothing was sent to it');
    assert.equal(host.log.length, 0);
  }, { name: 'PFL-T' });
});

test('a host whose session does not open says so, and is tried again by the next command', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xad, input: 1 });
  const pl = netv21AntennaHandler([a], { beginEnd: false, timeoutMs: 900 });
  let refuse = true;
  const sent = [];
  const extra = (req) => {
    if (req.group === GROUP.SYSTEM && req.cmd === SYSTEM.OPEN) { sent.push(req.payload.toString('latin1')); return Buffer.from([refuse ? 1 : 0]); }
    return pl(req);
  };
  const unit = await startFakeUnit({ model: modelById('spl2208') ? 'spl22xx' : 'matf', name: 'SPL2208', extra });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 600 });
  try {
    await link.connect();
    const host = new PowerLineHost(link, { name: 'SPL2208', password: 'TESTPW' });
    await assert.rejects(host.prepare(), /did not open a session/);
    await assert.rejects(host.list(), /did not open a session/);
    await assert.rejects(host.send(1, 0, 7), /did not open a session/);
    assert.equal(pl.state.log.length, 0, 'no power-line command reaches a host that is not open');
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xad, password: 'TESTPW', statusEveryMs: 0 });
    await assert.rejects(dev.open(), /did not open a session/);
    assert.ok(sent.length >= 4 && sent.every((w) => w === 'TESTPW'), 'each attempt opens with the unit password');
    // once the host opens, the next command prepares it: its timeout is read and set
    refuse = false;
    assert.equal(await host.prepare(), true);
    assert.equal(pl.state.timeoutMs, 500);
    assert.equal(host.timeoutMs, 1950);
    const opensNow = sent.length;
    assert.equal((await host.list()).length, 1);
    assert.equal(sent.length, opensNow, 'an open host is not opened again');
  } finally {
    link.close();
    await unit.close();
  }
});

test('a host is opened and prepared again after its connection was replaced', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xae, input: 1 });
  await withHost([a], async (unit, link, host) => {
    const opens = () => unit.log.filter((l) => l.group === GROUP.SYSTEM && l.cmd === SYSTEM.OPEN).length;
    const writes = () => host.log.filter((l) => l.cmd === 0 && l.payload.length === 2).length;
    await new PowerLineHost(link, { name: 'SPL2208' }).prepare();
    assert.deepEqual([opens(), writes()], [1, 1]);
    unit.dropConnections();
    await until(() => !link.connected, 'the connection to drop');
    host.timeoutMs = 900; // the unit restarted: its own timeout is back at another value
    await link.connect();
    const again = new PowerLineHost(link, { name: 'SPL2208' });
    assert.equal(await again.prepare(), true);
    assert.deepEqual([opens(), writes()], [2, 2], 'opened and set up over the new connection');
    assert.equal(host.timeoutMs, 500);
  }, { name: 'SPL2208', beginEnd: false, timeoutMs: 900 });
});

test('a host object made for a unit whose session is open already does not open it again', async () => {
  await withHost([], async (unit, link) => {
    const opens = () => unit.log.filter((l) => l.group === GROUP.SYSTEM && l.cmd === SYSTEM.OPEN).length;
    const host = new PowerLineHost(link, { name: 'spl2208', sessionOpen: true });
    assert.equal(await host.scanning({ fresh: true }), false);
    // an antenna behind the same connection shares what is known about the host
    await new PowerLineHost(link, { name: 'SPL2208' }).prepare();
    assert.equal(opens(), 0);
  }, { name: 'SPL2208', beginEnd: false });
});

test('a fiber link is asked how it is set up each time until it answers; only a transmitting one powers antennas', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xaf, input: 2 });
  const pl = netv21AntennaHandler([a], { beginEnd: false });
  let config = null; // no answer yet
  const extra = (req) => (req.group === GROUP.SYSTEM && req.cmd === SYSTEM.CONFIG ? (config ? Buffer.from(config) : { code: 6 }) : pl(req));
  const unit = await startFakeUnit({ model: modelById('spl2208') ? 'spl22xx' : 'matf', name: 'BFLT2', extra });
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 600 });
  try {
    await link.connect();
    const host = new PowerLineHost(link, { name: 'BFLT2' });
    await assert.rejects(host.prepare(), /did not report its configuration/);
    assert.equal(pl.state.log.length, 0, 'no power-line command is sent to a link whose kind is not known');
    config = [1, 2, 1, 2]; // transmitting
    assert.equal(await host.prepare(), true, 'a missed answer is not held against the link');
    assert.equal(pl.state.log.filter((l) => l.cmd === 0 && l.payload.length === 0).length, 1, 'its power-line timeout is read');
    assert.equal(pl.state.log.filter((l) => l.cmd === 0 && l.payload.length === 2).length, 0, 'and not set');
    const states = [];
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: (k, v) => states.push([k, v]), busId: 0xaf, statusEveryMs: 0 });
    await dev.open();
    await dev.refresh();
    assert.equal(lastUnit(states).HostInput, 'B', 'a fiber link names its inputs A and B');
    assert.equal(dev.properties().find((p) => p.id === 'HostInput').value.type, 'string');
    await dev.close();
  } finally {
    link.close();
    await unit.close();
  }
  // a receiving link
  const rx = await startFakeUnit({ model: modelById('spl2208') ? 'spl22xx' : 'matf', name: 'BFLR2', extra: netv21AntennaHandler([a], { beginEnd: false, config: [1, 2, 2, 2] }) });
  const link2 = new Link({ host: '127.0.0.1', port: rx.port, timeoutMs: 600 });
  try {
    await link2.connect();
    const host = new PowerLineHost(link2, { name: 'BFLR2' });
    assert.equal(await host.prepare(), false);
    assert.deepEqual(await host.list(), []);
  } finally {
    link2.close();
    await rx.close();
  }
});

test('an antenna that leaves its host\'s list, or stops answering, is reported as not connected until it is back', async () => {
  const a = fakeAntenna({ model: 'lfa', busId: 0xb5, input: 1, seed: { Name: 'MAST' } });
  const antennas = [a];
  await withHost(antennas, async (_unit, link) => {
    const states = [];
    const connection = () => states.filter(([k]) => k === 'connection').at(-1)?.[1];
    const dev = new XfaDevice({ link, model: modelById('lfa'), report: (k, v) => states.push([k, v]), busId: 0xb5, statusEveryMs: 0 });
    await dev.open();
    await dev.refresh();
    assert.deepEqual(connection(), { connected: true });
    // unplugged, and the host has dropped it from its list
    antennas.length = 0;
    await assert.rejects(dev.refresh(), /not listed by its host/);
    assert.deepEqual(connection(), { connected: false });
    await assert.rejects(dev.set({ propertyId: 'Gain', value: 3 }), /not listed by its host/);
    antennas.push(a);
    await dev.refresh();
    assert.deepEqual(connection(), { connected: true });
    // still listed, but it gives no status
    const handle = a.handle;
    a.handle = (cmd, payload) => (cmd === 7 ? { code: 13 } : handle(cmd, payload));
    await dev.pollStatus();
    assert.deepEqual(connection(), { connected: false });
    a.handle = handle;
    await dev.pollStatus();
    assert.deepEqual(connection(), { connected: true });
    await dev.close();
  }, { name: 'SPL2208', beginEnd: false });
});

test('a value that is no number is refused, not written as the lowest', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xb6, input: 1 });
  await withHost([a], async (_unit, link) => {
    const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xb6, statusEveryMs: 0 });
    await dev.open();
    for (const id of ['DisplayBrightness', 'DisplayTimeout', 'Gain', 'TunableFilterFreq']) {
      for (const value of ['abc', '', null, undefined, {}]) {
        await assert.rejects(dev.set({ propertyId: id, value }), (e) => e.status === 400, `${id} ${JSON.stringify(value)}`);
      }
    }
    assert.deepEqual([a.get('DisplayBrightness'), a.get('DisplayTimeout'), a.get('Gain'), a.get('TunableFilterFreq')], [5, 30, 10, 600]);
    assert.equal(a.state.saves, 0);
    await dev.set({ propertyId: 'DisplayBrightness', value: '7' });
    assert.equal(a.get('DisplayBrightness'), 7);
    await dev.close();
  }, { name: 'SPL2208', beginEnd: false });
});

test('an antenna\'s answer codes are described in the antenna\'s own terms', async () => {
  const a = fakeAntenna({ model: 'bfa', busId: 0xb7, input: 1 });
  await withHost([a], async (_unit, link) => {
    const host = new PowerLineHost(link, { name: 'SPL2208' });
    const handle = a.handle;
    a.handle = () => ({ code: 15 });
    await assert.rejects(host.send(1, 0, 7), (e) => e.code === 15 && /communication closed/.test(e.message));
    a.handle = handle;
  }, { name: 'SPL2208', beginEnd: false });
  assert.equal(describePlCode(3), 'invalid message size');
  assert.equal(describePlCode(9), 'communication closed');
  assert.equal(describePlCode(12), 'device not present (address error)');
  assert.equal(describePlCode(13), 'communication timeout');
  assert.equal(describePlCode(16), 'parameter locked');
  assert.equal(describePlCode(40), 'unknown error');
});

test('the antenna products declare the name rule the antenna has', async () => {
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  for (const id of ['bfa', 'lfa', 'adfa']) {
    assert.deepEqual(modelById(id).channelName, { maxLength: 8, allowsSpaces: true, allowedChars: '^[0-9A-Za-z_ -]*$' }, id);
    const product = manifest.products.find((p) => p.model.id === id);
    assert.deepEqual(product.channelName, modelById(id).channelName, `${id} in the manifest`);
  }
});

test('an antenna opens its MATF with the unit password when one is set, else with the MATF\'s own', async () => {
  const { DEFAULT_SESSION_PASSWORD } = await import('../driver/identify.js');
  const a = fakeAntenna({ model: 'bfa', busId: 0xb8, input: 1 });
  for (const password of ['', 'TESTPW']) {
    await withHost([a], async (unit, link) => {
      const dev = new XfaDevice({ link, model: modelById('bfa'), report: () => {}, busId: 0xb8, password, statusEveryMs: 0 });
      await dev.open();
      await dev.close();
      assert.deepEqual(unit.log.filter((l) => 'open' in l).map((l) => l.open), [password || DEFAULT_SESSION_PASSWORD.matf]);
    });
  }
});
