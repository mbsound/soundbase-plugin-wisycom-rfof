// MFL / MFLC driver against the fake units.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { identify } from '../driver/identify.js';
import { layoutFor } from '../driver/layouts.js';
import { MflDevice, MODELS, cardMeters } from '../driver/netv2/mfl/index.js';
import {
  CMD, LINK, parseStatusExt, parseCardStatus, parseConfig, parseFanStatus, versionAtLeast, bandPassModelType, parseBpfInfo,
  describeError, errorLines, ERROR_TEXT, parseName, parseTemperatures,
} from '../driver/netv2/mfl/protocol.js';
import { startMflFake } from '../driver/fake/mfl-fake.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until `cond()` is true, looking every few ms; fails when it is still false after `ms`. */
async function until(cond, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}
const SAVE_MS = 40;
const status400 = (p, re = /./) => assert.rejects(p, (e) => e.status === 400 && re.test(e.message));
const model = (id) => MODELS.find((m) => m.id === id);

async function boot(opts = {}, id = opts.variant ?? 'mfl') {
  const unit = await startMflFake(opts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 400, tries: 1 });
  await link.connect();
  const reports = [];
  const dev = new MflDevice({ link, model: model(id), report: (key, value) => reports.push({ key, value }), saveDelayMs: SAVE_MS });
  await dev.open();
  const last = (key) => reports.filter((r) => r.key === key).at(-1)?.value;
  const all = (key) => reports.filter((r) => r.key === key).map((r) => r.value);
  return { unit, link, dev, reports, last, all, done: async () => { await dev.close(); link.close(); await unit.close(); } };
}

test('models declare both chassis with five channels: an overview and four slots', () => {
  assert.deepEqual(MODELS.map((m) => m.id), ['mfl', 'mflc']);
  for (const m of MODELS) {
    assert.equal(m.driver, 'mfl');
    assert.equal(m.channels, 5);
    assert.equal(m.traits.channelCount, 5);
  }
  assert.deepEqual(model('mfl').ids, ['MFL']);
  assert.deepEqual(model('mflc').ids, ['MFLC']);
});

test('the unit identifies over NETv2', async () => {
  const t = await boot();
  try {
    const id = await identify(t.link, { timeoutMs: 200 });
    assert.equal(id.name, 'MFL');
    assert.equal(id.protocol, 'netv2');
  } finally { await t.done(); }
});

test('configuration decodes slot types and band-pass boards', () => {
  const p = Buffer.alloc(16);
  p[0] = 1; p[1] = 0; p[2] = 0; p[3] = 1;
  p[4] = 1; p[5] = 1; p[6] = 0; p[7] = 1;
  p[8] = 1;
  const c = parseConfig(p);
  assert.deepEqual(c.slots.map((s) => s.present ? s.type : null), ['TX', 'RX', null, 'TX']);
  assert.deepEqual(c.slots.map((s) => s.bandPass), [true, false, false, false]);
});

test('MFL refresh reports names, card settings and chassis state', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, 'RX'] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('deviceName'), 'MFL');
    assert.deepEqual(t.last('channelName').channels, { 1: 'TX1', 2: 'RX2', 3: null, 4: 'RX4' });
    const s = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(s[1].cardType, 'TX');
    assert.equal(s[1].filter, 'TUNABLE');
    assert.equal(s[1].bandPassFreq, 600);
    assert.equal(s[1].mode, 'ANT');
    assert.equal(s[1].gainMode, 'Manual');
    assert.equal(s[1].gainRange, '-10 to 20 dB');
    assert.equal(s[1].temperature, 34);
    assert.equal(s[1].wavelength, 1310);
    assert.equal(s[2].cardType, 'RX');
    assert.equal(s[2].optPwrCorr, false);
    assert.equal(s[2].filter, null, 'a receiver card has no filter');
    assert.equal(s[3].cardType, 'Empty');
    const u = t.last('x.wisycom-rfof.unit');
    assert.equal(u.temperature, 31);
    assert.equal(u.voltage_extDc, 24.1);
    assert.equal(u.voltage_neg5, -5.02);
    assert.equal(u.slot1, 'TX');
    assert.equal(u.slot3, 'Empty');
    assert.equal(u.remoteLock, false);
    assert.equal(u.highOpticalPowerAlarm, true);
    assert.equal(u.autoStatus, 'Off');
    assert.equal(u.status_ledAc, true);
  } finally { await t.done(); }
});

test('properties: per-card controls, type-only controls hidden on the other type', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    const props = t.dev.properties();
    const byId = (id) => props.filter((p) => p.id === id);
    assert.deepEqual(byId('channelName')[0].stateBinding, { key: 'channelName' });
    assert.deepEqual(byId('optPwrCorr')[0].visibleWhen, { property: 'cardType', in: ['RX'] });
    assert.deepEqual(byId('filter')[0].visibleWhen, { property: 'cardType', in: ['TX'] });
    const gain = byId('gain')[0];
    assert.equal(gain.value.min, -10);
    assert.equal(gain.value.max, 20);
    assert.equal(gain.value.step, 0.5);
    assert.equal(byId('bandPassFreq')[0].value.min, 430);
    assert.equal(byId('bandPassFreq')[0].value.max, 730);
    assert.equal(byId('temperature').find((p) => p.scope === 'channel').access, 'readOnly');
    assert.ok(!props.some((p) => p.group === 'fan'), 'no fan module on the MFL');
    const groups = t.dev.propertyGroups().map((g) => g.id);
    for (const p of props) assert.ok(!p.group || groups.includes(p.group), `${p.id} names a known group`);
  } finally { await t.done(); }
});

test('meters: one extended status reply carries every card', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, 'RX'] });
  try {
    await t.dev.refresh();
    t.unit.card(0).rfLevel = 10;
    t.unit.card(1).rfLevel = -23.45;
    t.unit.card(1).opticalPower = 1.0;
    t.unit.card(3).opticalPower = 0.5;
    t.unit.card(3).alarms = 0x04; // optical power low
    t.unit.log.length = 0;
    assert.equal(await t.dev.pollStatus(), true);
    assert.equal(t.unit.log.length, 1, 'one request');
    const m = t.last('meters').channels;
    assert.deepEqual(Object.keys(m), ['1', '2', '4']);
    assert.equal(m[1].rfLevel, 10);
    assert.equal(m[1].rfOverload, true);
    assert.equal(m[1].af, 0);
    assert.equal(m[1].afPeak, true);
    assert.equal(m[1].opticalPower, undefined);
    assert.equal(m[2].rfLevel, -23.45);
    assert.equal(m[2].af, -33.45);
    assert.equal(m[2].rfOverload, false);
    assert.equal(m[2].opticalPower, 1);
    assert.equal(m[4].opticalPower, 0.5);
    assert.equal(m[2].opticalPowerDbm, undefined, 'the unit\'s value is shown as it is, not converted');
    assert.equal(m[2].rfPowerOn, true);
    const alarms = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(alarms[4].opticalPowerLow, true);
    // unchanged alarms are not sent again
    const before = t.all('x.wisycom-rfof.settings').length;
    await t.dev.pollStatus();
    assert.equal(t.all('x.wisycom-rfof.settings').length, before);
  } finally { await t.done(); }
});

test('meters: short receiver status blocks from older firmware', async () => {
  const t = await boot({ slots: ['RX', 'TX', 'RX', null], firmware: { major: 1, minor: 6, rc: 255 } });
  try {
    await t.dev.refresh();
    t.unit.card(2).rfLevel = -5;
    await t.dev.pollStatus();
    const m = t.last('meters').channels;
    assert.equal(m[3].rfLevel, -5);
    assert.equal(m[1].opticalPower, 0.85);
  } finally { await t.done(); }
});

test('meters: cards read one by one when the extended status leaves them out', async () => {
  const t = await boot({ slots: ['TX', null, 'RX', null], statusExtOmitsCards: true });
  try {
    await t.dev.refresh();
    t.unit.card(2).rfLevel = 4;
    await t.dev.pollStatus();
    const m = t.last('meters').channels;
    assert.equal(m[3].rfLevel, 4);
    assert.equal(m[1].rfLevel, -12.5);
  } finally { await t.done(); }
});

test('meters: an unsolicited status event updates the meters', async () => {
  const t = await boot({ slots: ['RX', null, null, null] });
  try {
    await t.dev.refresh();
    t.unit.card(0).rfLevel = 7.25;
    t.unit.pushStatus();
    await delay(100);
    assert.equal(t.last('meters').channels[1].rfLevel, 7.25);
  } finally { await t.done(); }
});

test('status parsers: MFL and MFLC block layouts', () => {
  // MFL transmitter: on, RF +2.5 dB, gain outside real range, booster 12.5 V 90 mA
  const tx = Buffer.from([0x01, 0x01, 0x00, 0xfa, 0x04, 0x04, 0xe2, 0x00, 0x5a]);
  const s = parseCardStatus('mfl', 'TX', tx);
  assert.equal(s.rfLevel, 2.5);
  assert.equal(s.gainOutOfReal, true);
  assert.equal(s.boosterVoltage, 12.5);
  assert.equal(s.boosterCurrent, 90);
  // MFLC receiver: failsafe alarm, RF -1 dB, optical power lost, 0.12 mW
  const rx = Buffer.from([0x03, 0xff, 0x9c, 0x01, 0x00, 0x0c]);
  const r = parseCardStatus('mflc', 'RX', rx);
  assert.equal(r.failsafeAlarm, true);
  assert.equal(r.rfLevel, -1);
  assert.equal(r.opticalPowerLost, true);
  assert.equal(r.opticalPower, 0.12);
  // a whole MFLC extended status: main (3) + TX (10) + RX (6)
  const ext = Buffer.concat([Buffer.from([0x02, 0x04, 0x01]), Buffer.alloc(10), rx]);
  const e = parseStatusExt('mflc', [{ slot: 0, type: 'TX' }, { slot: 2, type: 'RX' }], ext);
  assert.equal(e.main.locked, true);
  assert.equal(e.main.overTemp, true);
  assert.equal(e.main.alarmRed, true);
  assert.equal(e.cards[2].opticalPower, 0.12);
  assert.deepEqual(cardMeters(e.cards[2]).rfOverload, false);
});

test('writes are clamped, read back and reported', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 99 });
    assert.equal(t.unit.card(0).gain, 20, 'limited to the nominal range');
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].gain, 20);
    await t.dev.set({ propertyId: 'gain', channelIndex: 2, value: 3.3 });
    assert.equal(t.unit.card(1).gain, 3.5);
    await t.dev.set({ propertyId: 'gain', channelIndex: 2, value: -3.2 });
    assert.equal(t.unit.card(1).gain, -3);
    await t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value: 700.4 });
    assert.equal(t.unit.card(0).bandPassFreq, 700);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].bandPassFreq, 700);
    await t.dev.set({ propertyId: 'extFilterAtt', channelIndex: 1, value: 7 });
    assert.equal(t.unit.card(0).extFilterAtt, 5);
    await t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'EXTERNAL' });
    assert.equal(t.unit.card(0).filter, 1);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].filter, 'EXTERNAL');
    await t.dev.set({ propertyId: 'gainMode', channelIndex: 2, value: 'High IP3' });
    assert.equal(t.unit.card(1).gainMode, 3);
    await t.dev.set({ propertyId: 'mode', channelIndex: 2, value: '2ifb' });
    assert.equal(t.unit.card(1).mode, 3);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].mode, '2ifb');
    await t.dev.set({ propertyId: 'optPwrCorr', channelIndex: 2, value: true });
    assert.equal(t.unit.card(1).optPwrCorr, true);
    await t.dev.set({ propertyId: 'on', channelIndex: 2, value: false });
    assert.equal(t.unit.card(1).on, false);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].on, false);
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true });
    assert.equal(t.unit.card(0).booster, true);
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 1, value: true });
    assert.equal(t.unit.card(0).failsafe, true);
    await t.dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'STAGE LEFT RX TOO LONG' });
    assert.equal(t.unit.card(1).name, 'STAGE LEFT R');
    assert.deepEqual(t.last('channelName').channels, { 2: 'STAGE LEFT R' });
    await t.dev.set({ propertyId: 'deviceName', value: 'TRUCK A' });
    assert.equal(t.last('deviceName'), 'TRUCK A');
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    assert.equal(t.unit.state.lock, true);
    assert.equal(t.last('x.wisycom-rfof.unit').remoteLock, true);
    await t.dev.set({ propertyId: 'highOpticalPowerAlarm', value: false });
    assert.equal(t.unit.state.highOptAlarm, false);
  } finally { await t.done(); }
});

test('writes that do not apply are refused with 400', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    await status400(t.dev.set({ propertyId: 'optPwrCorr', channelIndex: 1, value: true }));
    await status400(t.dev.set({ propertyId: 'filter', channelIndex: 2, value: 'EXTERNAL' }));
    await status400(t.dev.set({ propertyId: 'on', channelIndex: 3, value: true }));
    await status400(t.dev.set({ propertyId: 'temperature', channelIndex: 1, value: 3 }));
    await status400(t.dev.set({ propertyId: 'voltage_extDc', value: 3 }));
    await status400(t.dev.set({ propertyId: 'nonsense', value: 3 }));
  } finally { await t.done(); }
});

test('a write the unit refuses is reported as 400 and the unit value stands', async () => {
  const t = await boot({ slots: ['TX', null, null, null], refuse: { 0x01: 14 } });
  try {
    await t.dev.refresh();
    await assert.rejects(t.dev.set({ propertyId: 'on', channelIndex: 1, value: false }), (e) => e.status === 400 && /refused/.test(e.message));
    assert.equal(t.unit.card(0).on, true);
  } finally { await t.done(); }
});

test('MFLC: fan and power modules as device properties', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    const u = t.last('x.wisycom-rfof.unit');
    assert.equal(u.voltage_dcPri, 24.1);
    assert.equal(u.voltage_dcSec, 23.9);
    assert.equal(u.fanModuleConnected, true);
    assert.equal(u.fanTempIn, 27);
    assert.equal(u.fanTempOut, 39);
    // the fake's fans: running, stopped, raising duty, alarm, running, running, raising duty
    assert.equal(u.fan1, 'Running, 40 %');
    assert.equal(u.fan2, 'Stopped, 41 %');
    assert.equal(u.fan3, 'Raising duty, 42 %');
    assert.equal(u.fan4, 'Alarm, 43 %');
    assert.equal(u.fan5, 'Running, 44 %');
    assert.equal(u.fan7, 'Raising duty, 46 %');
    assert.equal(u.powerModuleEnabled, true);
    assert.equal(u.powerCharging, true);
    assert.equal(u.powerFanOn, true);
    assert.equal(u.powerTemperature, 36);
    assert.equal(u.supply_v24, 24.2);
    assert.equal(u.supply_lithium1, 16.4);
    assert.equal(u.current_primary, 850);
    assert.equal(u.fitted_lithium2, true);
    assert.equal(u.fitted_v48, false);
    assert.equal(u.extOutSel, 'Primary');
    assert.equal(u.leadOutSel, 'Secondary');
    assert.equal(u.shareLithium, true);
    assert.equal(u.status_primaryPresent, true);
    assert.equal(u.status_powerModuleDataValid, true);
    const s = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(s[2].laserCurrent, null); // status arrives with the meters
    const props = t.dev.properties();
    assert.ok(props.some((p) => p.id === 'fan1' && p.access === 'readOnly'));
    assert.ok(props.some((p) => p.id === 'laserCurrent'));
    assert.deepEqual(props.find((p) => p.id === 'mode').value.options, ['ANT', 'IFB']);
    // meters with the MFLC layout
    t.unit.card(0).rfLevel = -2;
    t.unit.card(1).rfLevel = 1.5;
    await t.dev.pollStatus();
    const m = t.last('meters').channels;
    assert.equal(m[1].rfLevel, -2);
    assert.equal(m[1].opticalPower, 0.85);
    assert.equal(m[2].rfLevel, 1.5);
    await t.dev.set({ propertyId: 'gain', channelIndex: 2, value: -20 });
    assert.equal(t.unit.card(1).gain, -10, 'limited to the nominal range on the MFLC too');
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(t.unit.card(0).mode, 1);
  } finally { await t.done(); }
});

test('a card fitted into a slot is picked up at the next refresh', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].cardType, 'Empty');
    t.unit.setSlot(1, 'RX');
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].cardType, 'RX');
    assert.equal(t.last('channelName').channels[2], 'RX2');
    await t.dev.pollStatus();
    assert.ok(t.last('meters').channels[2]);
  } finally { await t.done(); }
});

test('fan status: state word low byte first, signed temperatures, six-fan modules', async () => {
  const p = Buffer.from([0, 0xfb, 0x80, 0b11_10_00_01, 0b00_10_01_01, 0x03, 10, 11, 12, 13, 14, 15, 16]);
  const f = parseFanStatus(p);
  assert.deepEqual(f.fans.map((x) => x.state), ['Running', 'Stopped', 'Raising duty', 'Alarm', 'Running', 'Running', 'Raising duty']);
  assert.equal(f.tempIn, -5);
  assert.equal(f.tempOut, -128, 'the fan module\'s temperatures are shown as they come');
  assert.equal(f.overTempAlarm, true);
  assert.equal(f.deltaTempAlarm, true);
  assert.equal(f.tempSensorInAlarm, false);
  assert.equal(parseFanStatus(p.subarray(0, 12)).fans.length, 6);
  assert.equal(parseFanStatus(p.subarray(0, 11)), null);

  const t = await boot({ variant: 'mflc', slots: ['RX', null, null, null], fans: 6 });
  try {
    t.unit.state.fanTemps = [-3, -128];
    await t.dev.refresh();
    const u = t.last('x.wisycom-rfof.unit');
    assert.equal(u.fanTempIn, -3);
    assert.equal(u.fan4, 'Alarm, 43 %');
    assert.equal(u.fan6, 'Running, 45 %');
    assert.equal(u.fan7, null, 'no front panel fan on a six-fan module');
  } finally { await t.done(); }
});

test('a write is followed, once things are quiet, by a save on the chassis and every card', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, 'RX'] });
  try {
    await t.dev.refresh();
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 3 });
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 1, value: true });
    assert.deepEqual(t.unit.saves, [], 'nothing saved before the quiet time is over');
    await delay(SAVE_MS + 60);
    assert.deepEqual(t.unit.saves, [0, 1, 2, 4], 'one save round for both writes');
    const saves = t.unit.log.filter((r) => r.cmd === CMD.SAVE_PARAM);
    assert.ok(saves.every((r) => r.payload.length === 0));
    // a refused write saves nothing
    await status400(t.dev.set({ propertyId: 'gain', channelIndex: 3, value: 1 }));
    await delay(SAVE_MS + 60);
    assert.equal(t.unit.saves.length, 4);
    // a save still owed when the session ends is sent before it closes
    await t.dev.set({ propertyId: 'remoteLock', value: true });
    await t.dev.close();
    assert.deepEqual(t.unit.saves.slice(4), [0, 1, 2, 4]);
  } finally { await t.done(); }
});

test('gain: limited to the nominal range, range re-read on a card event', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    // between nominal (20) and real (25): the nominal limit applies
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 23 });
    assert.equal(t.unit.card(0).gain, 20);
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: -14 });
    assert.equal(t.unit.card(0).gain, -10);
    // the range is read at every card read
    t.unit.card(0).gainRange = { nominalMin: -6, nominalMax: 12, realMin: -8, realMax: 14 };
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].gainRange, '-6 to 12 dB');
    assert.equal(t.dev.properties().find((p) => p.id === 'gain' && !p.channelIndex).value.max, 12);
    // a card that reports a changed gain range is read again
    t.unit.card(1).gainRange = { nominalMin: 0, nominalMax: 6, realMin: -2, realMax: 8 };
    t.unit.card(1).gain = 4;
    t.unit.card(1).events.push(5);
    t.unit.log.length = 0;
    await t.dev.pollStatus();
    await delay(60);
    assert.ok(t.unit.log.some((r) => r.dst === 2 && r.cmd === CMD.EVENTS), 'the card is asked for its events');
    const s = t.last('x.wisycom-rfof.settings').channels[2];
    assert.equal(s.gainRange, '0 to 6 dB');
    assert.equal(s.gain, 4);
    // other events do not cause a read
    t.unit.card(1).events.push(8);
    t.unit.card(1).gain = 5;
    await delay(1000);
    await t.dev.pollStatus();
    await delay(60);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].gain, 4);
  } finally { await t.done(); }
});

test('state rules: what a card takes depends on whether it is on, its mode and its filter', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    // band-pass frequency: inside the range only, and only with the band-pass filter selected
    await status400(t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value: 1200 }), /430 to 730/);
    assert.equal(t.unit.card(0).bandPassFreq, 600);
    await t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'EXTERNAL' });
    await status400(t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value: 650 }), /band-pass filter/);
    // gain only in Manual gain mode
    await t.dev.set({ propertyId: 'gainMode', channelIndex: 1, value: 'Normal' });
    await status400(t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 2 }), /Manual/);
    // filter and gain mode only in ANT mode; the booster of a transmitter too
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    await status400(t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'TUNABLE' }), /ANT/);
    await status400(t.dev.set({ propertyId: 'gainMode', channelIndex: 1, value: 'Manual' }), /ANT/);
    await status400(t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true }), /ANT/);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].boosterAvailable, false);
    // off: nothing but on / off and the name
    await t.dev.set({ propertyId: 'on', channelIndex: 2, value: false });
    t.unit.log.length = 0;
    for (const [propertyId, value] of [['mode', 'IFB'], ['gain', 1], ['gainMode', 'Normal'], ['optPwrCorr', true]]) {
      await status400(t.dev.set({ propertyId, channelIndex: 2, value }), /is off/);
    }
    assert.equal(t.unit.log.length, 0, 'nothing is sent to a card that is off');
    await t.dev.set({ propertyId: 'channelName', channelIndex: 2, value: 'SPARE' });
    assert.equal(t.unit.card(1).name, 'SPARE');
    await t.dev.set({ propertyId: 'on', channelIndex: 2, value: true });
    await t.dev.set({ propertyId: 'optPwrCorr', channelIndex: 2, value: true });
    assert.equal(t.unit.card(1).optPwrCorr, true);
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 1, value: true });
    assert.equal(t.unit.card(0).failsafe, true);
  } finally { await t.done(); }
});

test('band-pass board that is not valid: no band-pass filter offered, no tuning', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    t.unit.card(0).bpfValidated = false;
    t.unit.card(0).filter = 2;
    await t.dev.refresh();
    const filter = t.dev.properties().find((p) => p.id === 'filter');
    assert.ok(!filter.value.options.includes('TUNABLE'));
    await status400(t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'TUNABLE' }));
    await status400(t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value: 600 }), /no usable band-pass/);
  } finally { await t.done(); }
});

test('booster: MFL receiver cards only on a main board that has it, and only in the IFB modes', async () => {
  let t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    assert.ok(!t.unit.log.some((r) => r.dst === 2 && r.cmd === CMD.LINK && r.payload[0] === LINK.BOOSTER), 'the receiver card is not asked');
    const s = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(s[1].boosterAvailable, true);
    assert.equal(s[2].boosterAvailable, false);
    assert.equal(s[2].booster, null);
    await status400(t.dev.set({ propertyId: 'booster', channelIndex: 2, value: true }), /no booster/);
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'booster').visibleWhen, { property: 'boosterAvailable', in: [true] });
  } finally { await t.done(); }
  t = await boot({ slots: ['TX', 'RX', null, null], boosterOnRx: true });
  try {
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].booster, false);
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].boosterAvailable, false, 'not in ANT mode');
    await status400(t.dev.set({ propertyId: 'booster', channelIndex: 2, value: true }), /IFB/);
    await t.dev.set({ propertyId: 'mode', channelIndex: 2, value: 'IFB' });
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].boosterAvailable, true);
    await t.dev.set({ propertyId: 'booster', channelIndex: 2, value: true });
    assert.equal(t.unit.card(1).booster, true);
  } finally { await t.done(); }
});

test('firmware gates: extra IFB modes, optical power alarm switch, power module', async () => {
  assert.equal(versionAtLeast({ major: 1, minor: 15, rc: 10 }, [1, 15, 10]), true);
  assert.equal(versionAtLeast({ major: 1, minor: 15, rc: 9 }, [1, 15, 10]), false);
  assert.equal(versionAtLeast({ major: 1, minor: 15, rc: 255 }, [1, 15, 10]), true);
  assert.equal(versionAtLeast({ major: 1, minor: 14, rc: 255 }, [1, 15, 0]), false);
  assert.equal(versionAtLeast({ major: 2, minor: 0, rc: 0 }, [1, 15, 10]), true);
  assert.equal(versionAtLeast(null, [1, 15, 10]), false);

  let t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.identity().firmware, '1.20.0');
    assert.equal(t.dev.identity().model, 'MFL');
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'mode').value.options, ['ANT', 'IFB', '1ifb', '2ifb', '3ifb', '4ifb']);
    assert.ok(t.dev.properties().some((p) => p.id === 'highOpticalPowerAlarm'));
  } finally { await t.done(); }

  t = await boot({ slots: ['TX', 'RX', null, null], firmware: { major: 1, minor: 14, rc: 255 } });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.identity().firmware, '1.14.0');
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'mode').value.options, ['ANT', 'IFB']);
    assert.ok(!t.dev.properties().some((p) => p.id === 'highOpticalPowerAlarm'));
    assert.ok(!t.unit.log.some((r) => r.cmd === CMD.ALARM), 'the alarm switch is not asked for');
    assert.equal(t.last('x.wisycom-rfof.unit').highOpticalPowerAlarm, null);
    await status400(t.dev.set({ propertyId: 'highOpticalPowerAlarm', value: true }));
    await status400(t.dev.set({ propertyId: 'mode', channelIndex: 2, value: '2ifb' }));
  } finally { await t.done(); }

  t = await boot({ slots: ['TX', 'RX', null, null], firmware: { major: 1, minor: 15, rc: 3 } });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.identity().firmware, '1.15.0-rc3');
    assert.ok(t.dev.properties().some((p) => p.id === 'highOpticalPowerAlarm'), 'from 1.15-rc0');
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'mode').value.options, ['ANT', 'IFB'], 'from 1.15-rc10');
  } finally { await t.done(); }

  t = await boot({ variant: 'mflc', slots: ['RX', null, null, null], firmware: { major: 1, minor: 8, rc: 3 } });
  try {
    await t.dev.refresh();
    assert.ok(!t.unit.log.some((r) => r.dst === 0 && r.cmd === CMD.POWER_MODULE), 'power module switch not asked before 1.8-rc4');
    assert.ok(t.unit.log.some((r) => r.cmd === CMD.ALARM), 'alarm switch from 1.7-rc0');
    assert.equal(t.last('x.wisycom-rfof.unit').powerModuleEnabled, null);
  } finally { await t.done(); }
});

test('MFLC: modules the chassis is not in touch with are left alone', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', null, null, null], fanDataValid: false, powerDataValid: false });
  try {
    await t.dev.refresh();
    assert.ok(!t.unit.log.some((r) => r.dst === 9 || r.dst === 10), 'no request to the fan or power module');
    const u = t.last('x.wisycom-rfof.unit');
    assert.equal(u.status_fanModuleDataValid, false);
    assert.equal(u.fan1, null);
    assert.equal(u.supply_v24, null);
    // and asked again once they are back
    t.unit.state.fanDataValid = true;
    t.unit.state.powerDataValid = true;
    await t.dev.refresh();
    assert.equal(t.last('x.wisycom-rfof.unit').fan1, 'Running, 40 %');
    assert.equal(t.last('x.wisycom-rfof.unit').supply_v24, 24.2);
  } finally { await t.done(); }
});

test('MFLC: gain modes named as on the MFL; a receiver card has a booster in every mode, a transmitter in ANT', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'gainMode').value.options, ['Manual', 'Low noise', 'Normal', 'High IP3']);
    const s = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(s[1].boosterAvailable, true, 'a receiver card\'s booster can be switched');
    assert.equal(s[1].booster, false, 'and its state is read');
    assert.equal(s[2].boosterAvailable, true);
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true });
    assert.equal(t.unit.card(0).booster, true, 'the receiver card is written');
    await t.dev.set({ propertyId: 'booster', channelIndex: 2, value: true });
    assert.equal(t.unit.card(1).booster, true);
    // a receiver keeps its booster whatever its mode; a transmitter only in ANT
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(t.last('x.wisycom-rfof.settings').channels[1].boosterAvailable, true);
    await t.dev.set({ propertyId: 'mode', channelIndex: 2, value: 'IFB' });
    assert.equal(t.last('x.wisycom-rfof.settings').channels[2].boosterAvailable, false);
  } finally { await t.done(); }
});

test('filter list per card: internal pass bands, band-pass, fixed filters of the board', async () => {
  const t = await boot({ slots: ['TX', 'TX', null, null] });
  try {
    t.unit.card(1).fixedFilters = [{ code: 4, min: 470, max: 530, attenuation: 1.5 }, { code: 5, min: 530, max: 606 }];
    t.unit.card(1).filter = 5;
    await t.dev.refresh();
    const filters = t.dev.properties().filter((p) => p.id === 'filter');
    assert.deepEqual(filters[0].value.options, ['470 - 694 MHz', '694 - 1000 MHz', 'TUNABLE', 'EXTERNAL']);
    assert.equal(filters[1].channelIndex, 2);
    assert.deepEqual(filters[1].value.options,
      ['470 - 694 MHz', '694 - 1000 MHz', 'TUNABLE', '470 - 530 MHz', '530 - 606 MHz', 'EXTERNAL']);
    const s = t.last('x.wisycom-rfof.settings').channels;
    assert.equal(s[1].filter, 'TUNABLE');
    assert.equal(s[2].filter, '530 - 606 MHz');
    await t.dev.set({ propertyId: 'filter', channelIndex: 2, value: '470 - 530 MHz' });
    assert.equal(t.unit.card(1).filter, 4);
    await t.dev.set({ propertyId: 'filter', channelIndex: 2, value: '694 - 1000 MHz' });
    assert.equal(t.unit.card(1).filter, 3);
    await status400(t.dev.set({ propertyId: 'filter', channelIndex: 1, value: '470 - 530 MHz' }), /no filter/);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- shown values, errors, events, firmware gates

const SETTINGS = 'x.wisycom-rfof.settings';
const UNIT = 'x.wisycom-rfof.unit';

test('optical power is the unit\'s value as it is: no dBm, no unit on the card', () => {
  const m = cardMeters({ on: true, rfLevel: 0, opticalPower: 0.5 });
  assert.equal(m.opticalPower, 0.5);
  assert.equal('opticalPowerDbm' in m, false);
  const nodes = layoutFor(model('mfl')).channel;
  const opt = nodes.find((n) => /\.optText$/.test(n.bind));
  assert.ok(opt && opt.unit === undefined, 'the optical power cell is the reading as text, with no unit');
  assert.ok(!nodes.some((n) => /dBm/i.test(JSON.stringify(n))));
  assert.equal(nodes.find((n) => n.bind === 'meters.rfLevel').unit, undefined, 'no unit is claimed for the RF level');
});

test('the overload light is lit at exactly +10', () => {
  assert.equal(cardMeters({ on: true, rfLevel: 10 }).rfOverload, true);
  assert.equal(cardMeters({ on: true, rfLevel: 10 }).afPeak, true);
  assert.equal(cardMeters({ on: true, rfLevel: 9.99 }).rfOverload, false);
  assert.equal(cardMeters({ on: true, rfLevel: 10.01 }).rfOverload, false);
  assert.equal(cardMeters({ on: true, rfLevel: 10.01 }).afPeak, false);
});

test('error codes: line format `[XX] - text.`, the unit\'s own alarms named per model, an empty text for a code with none', () => {
  assert.equal(Object.keys(ERROR_TEXT).length, 142);
  assert.equal(describeError(0x0c), '[0C] - Power supply alarm.');
  assert.equal(describeError(0x2c), '[2C] - Antenna mismatch!\nHigh SWR on Tx out.');
  assert.equal(describeError(0xff), '[FF] - Error code not valid.');
  assert.equal(describeError(0x77), '[77] - .', 'a code with no text keeps the line format');
  assert.equal(describeError(0x77, 'mflc'), '[77] - .');
  assert.deepEqual(errorLines([0x26, 0x0c]), ['[0C] - Power supply alarm.'], 'code 38 is not shown');
  // the alarms of the unit itself
  assert.equal(describeError(0xc0, 'mfl'), '[C0] - Optical power overload. Damage may occur.');
  assert.equal(describeError(0xc0, 'mflc'), '[C0] - Optical power overload. Damage may occur.');
  assert.equal(describeError(0xc1, 'mflc'), '[C1] - Communication timeout with power module.');
  assert.equal(describeError(0xc2, 'mflc'), '[C2] - Fan alarm on power module.');
  assert.equal(describeError(0xc3, 'mflc'), '[C3] - Temperature alarm on power module.');
  assert.equal(describeError(0xc1, 'mfl'), '[C1] - .', 'the MFL has the optical overload alarm only');
  assert.deepEqual(errorLines([0xc0, 0xc3], 'mflc'), ['[C0] - Optical power overload. Damage may occur.', '[C3] - Temperature alarm on power module.']);
});

test('errors: an alarm of the unit itself is shown with its text, on a card and on the chassis', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    t.unit.card(0).errors = [0xc0];
    t.unit.state.errors = [0xc2];
    await until(async () => {
      await t.dev.pollStatus();
      return t.dev.settings[1].errors !== null && t.dev.unit.errors !== null;
    }, 'the card\'s and the chassis\'s errors');
    assert.equal(t.dev.settings[1].errors, '[C0] - Optical power overload. Damage may occur.');
    assert.equal(t.dev.unit.errors, '[C2] - Fan alarm on power module.');
  } finally { await t.done(); }
});

test('errors: a card whose status says errors are pending is asked for them, and its alarm shows them', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.settings[1].hasErrors, false);
    t.unit.card(0).errors = [0x0c, 0x77];
    t.unit.log.length = 0;
    await t.dev.pollStatus();
    await delay(80);
    const asks = t.unit.log.filter((r) => r.cmd === CMD.ERRORS);
    assert.deepEqual(asks.map((r) => [r.dst, r.payload.length]), [[1, 0]], 'only the card with errors pending is asked');
    const s = t.dev.settings[1];
    assert.equal(s.errors, '[0C] - Power supply alarm. [77] - .');
    assert.equal(s.hasErrors, true);
    assert.equal(t.dev.settings[2].hasErrors, false);
    assert.ok(t.dev.properties().some((p) => p.id === 'errors' && p.scope === 'channel' && p.access === 'readOnly'));
    // the driver keeps the codes it read last: it reads again only when a status says errors are pending
    // (that this stand-in drops its pending flag with an empty list is its own behaviour, not a known one of the units)
    t.unit.card(0).errors = [];
    await delay(1050);
    await t.dev.pollStatus();
    await delay(80);
    assert.equal(t.dev.settings[1].errors, '[0C] - Power supply alarm. [77] - .');
    t.unit.card(0).errors = [0x10];
    await t.dev.pollStatus();
    await delay(80);
    assert.equal(t.dev.settings[1].errors, '[10] - Low battery.');
  } finally { await t.done(); }
});

test('errors: events are read before errors on a card that has both pending', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    await t.dev.refresh();
    t.unit.card(0).errors = [0x0c];
    t.unit.card(0).events.push(8);
    t.unit.log.length = 0;
    await t.dev.pollStatus();
    await delay(80);
    assert.deepEqual(t.unit.log.filter((r) => r.cmd === CMD.EVENTS || r.cmd === CMD.ERRORS).map((r) => r.cmd), [CMD.EVENTS]);
    await t.dev.pollStatus();
    await delay(80);
    assert.deepEqual(t.unit.log.filter((r) => r.cmd === CMD.EVENTS || r.cmd === CMD.ERRORS).map((r) => r.cmd), [CMD.EVENTS, CMD.ERRORS]);
  } finally { await t.done(); }
});

test('errors: the chassis is asked for its errors when its status says so', async () => {
  for (const variant of ['mfl', 'mflc']) {
    const t = await boot({ variant, slots: ['TX', null, null, null] });
    try {
      await t.dev.refresh();
      assert.equal(t.dev.unit.errors, null);
      t.unit.state.errors = [0x04, 0x26];
      t.unit.log.length = 0;
      await t.dev.pollStatus();
      await delay(80);
      assert.deepEqual(t.unit.log.filter((r) => r.cmd === CMD.ERRORS).map((r) => r.dst), [0], variant);
      assert.equal(t.dev.unit.errors, '[04] - High internal temperature.');
      assert.equal(t.dev.unit.status_errorsPending, true);
      assert.ok(t.dev.properties().some((p) => p.id === 'errors' && p.scope === 'device'));
    } finally { await t.done(); }
  }
});

test('chassis events: the name and switches are read again after a parameters-changed event', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    await t.dev.refresh();
    t.unit.state.name = 'FRONT';
    t.unit.state.highOptAlarm = false;
    t.unit.state.events.push(1);
    t.unit.log.length = 0;
    await t.dev.pollStatus();
    await delay(100);
    assert.ok(t.unit.log.some((r) => r.dst === 0 && r.cmd === CMD.EVENTS), 'the chassis is asked for its events');
    assert.equal(t.last('deviceName'), 'FRONT');
    assert.equal(t.dev.unit.highOpticalPowerAlarm, false);
    assert.equal(t.dev.unit.status_eventsPending, true, 'the flag stays as the unit reported it');
    // another event reads nothing again
    t.unit.state.events.push(8);
    t.unit.state.name = 'BACK';
    await delay(1050);
    await t.dev.pollStatus();
    await delay(100);
    assert.equal(t.last('deviceName'), 'FRONT');
  } finally { await t.done(); }
});

test('chassis events (MFLC): shared supplies and the power module\'s settings are read again', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', null, null, null] });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.unit.powerSupplyShared, false);
    t.unit.state.supplyShared = true;
    t.unit.state.powerUser = [1, 0, 0];
    t.unit.state.events.push(1);
    await t.dev.pollStatus();
    await delay(120);
    assert.equal(t.dev.unit.powerSupplyShared, true);
    assert.equal(t.dev.unit.extOutSel, 'Secondary');
    assert.equal(t.dev.unit.shareLithium, false);
  } finally { await t.done(); }
});

test('link alarm lights: an MFLC receiver takes the colour from the chassis red alarm, an MFL card shows none', async () => {
  let t = await boot({ variant: 'mflc', slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    let s = t.dev.settings;
    assert.equal(s[1].alarmRed, false);
    assert.equal(s[2].alarmRed, null, 'a transmitter has no such lights');
    t.unit.state.alarmRed = true;
    await t.dev.pollStatus();
    assert.equal(t.dev.settings[1].alarmRed, true);
    assert.equal(t.dev.unit.status_alarmRed, true);
  } finally { await t.done(); }
  t = await boot({ slots: ['RX', 'TX', null, null] });
  try {
    t.unit.state.alarmRed = true;
    await t.dev.refresh();
    await t.dev.pollStatus();
    assert.equal(t.dev.settings[1].alarmRed, null);
  } finally { await t.done(); }
  // the card layout: two lights per alarm, one for each state of the chassis alarm, never one for no state
  const nodes = layoutFor(model('mflc')).channel.filter((n) => n.bind === `${SETTINGS}.opticalPowerLost`);
  assert.deepEqual(nodes.map((n) => [n.visibleWhen.bind, n.visibleWhen.equals, n.tone]), [
    [`${SETTINGS}.alarmRed`, true, 'destructive'], [`${SETTINGS}.alarmRed`, false, 'warning'],
  ]);
  for (const k of ['opticalPowerLow', 'opticalPowerHigh']) {
    const l = layoutFor(model('mfl')).channel.filter((n) => n.bind === `${SETTINGS}.${k}`);
    assert.equal(l.length, 2);
    assert.ok(l.every((n) => n.visibleWhen.bind === `${SETTINGS}.alarmRed`));
  }
});

test('minimum firmware: older units are refused when opened, the minimum itself is accepted', async () => {
  const tryOpen = async (variant, firmware) => {
    const unit = await startMflFake({ variant, firmware });
    const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 400, tries: 1 });
    await link.connect();
    const dev = new MflDevice({ link, model: model(variant), report: () => {}, saveDelayMs: SAVE_MS });
    try {
      await dev.open();
      return null;
    } catch (e) {
      return e.message;
    } finally {
      await dev.close();
      link.close();
      await unit.close();
    }
  };
  assert.match(await tryOpen('mfl', { major: 1, minor: 4, rc: 255 }), /1\.4\.0 is not supported.*needs 1\.5 or later/);
  assert.match(await tryOpen('mfl', { major: 1, minor: 5, rc: 3 }), /not supported/, 'a release candidate of 1.5 is below 1.5');
  assert.equal(await tryOpen('mfl', { major: 1, minor: 5, rc: 255 }), null);
  assert.equal(await tryOpen('mfl', { major: 2, minor: 0, rc: 0 }), null);
  assert.match(await tryOpen('mflc', { major: 0, minor: 9, rc: 255 }), /needs 1\.0 or later/);
  assert.match(await tryOpen('mflc', { major: 1, minor: 0, rc: 2 }), /not supported/);
  assert.equal(await tryOpen('mflc', { major: 1, minor: 0, rc: 255 }), null);
  assert.equal(await tryOpen('mflc', { major: 1, minor: 4, rc: 255 }), null, 'older than the MFL minimum is fine on an MFLC');
});

test('receiver status block size follows the firmware, not the length of the reply', () => {
  const block = (len) => Buffer.alloc(len);
  const ver = (major, minor, rc) => ({ major, minor, rc });
  const cards = [{ slot: 0, type: 'TX' }, { slot: 1, type: 'RX' }];
  for (const [variant, tx, rxShort, rxLong, main, from] of [['mfl', 9, 7, 11, 2, [1, 7, 0]], ['mflc', 10, 6, 10, 3, [1, 3, 0]]]) {
    const short = Buffer.concat([block(main), block(tx), block(rxShort)]);
    const long = Buffer.concat([block(main), block(tx), block(rxLong)]);
    const below = ver(from[0], from[1] - 1, 255);
    const at = ver(from[0], from[1], from[2]);
    assert.deepEqual(Object.keys(parseStatusExt(variant, cards, short, below).cards), ['0', '1'], `${variant} short on older firmware`);
    assert.deepEqual(Object.keys(parseStatusExt(variant, cards, long, at).cards), ['0', '1'], `${variant} long from the gate`);
    assert.deepEqual(parseStatusExt(variant, cards, long, below).cards, {}, `${variant}: a long reply on older firmware carries no cards`);
    assert.deepEqual(parseStatusExt(variant, cards, short, at).cards, {}, `${variant}: a short reply on newer firmware carries no cards`);
    assert.deepEqual(parseStatusExt(variant, cards, Buffer.concat([long, block(1)]), at).cards, {});
    assert.deepEqual(parseStatusExt(variant, cards, short, null).cards.length, undefined);
  }
  // only a receiver's block changes size: transmitters only
  const txOnly = Buffer.concat([block(2), block(9)]);
  assert.deepEqual(Object.keys(parseStatusExt('mfl', [{ slot: 2, type: 'TX' }], txOnly, ver(1, 2, 0)).cards), ['2']);
});

test('meters: a reply in the other block size than the firmware\'s is not guessed at; the cards are read one by one', async () => {
  const t = await boot({ slots: ['RX', 'TX', null, null], firmware: { major: 1, minor: 6, rc: 255 }, rxStatusExt: true });
  try {
    await t.dev.refresh();
    t.unit.card(0).rfLevel = -7;
    t.unit.log.length = 0;
    await t.dev.pollStatus();
    assert.equal(t.last('meters').channels[1].rfLevel, -7);
    assert.deepEqual(t.unit.log.map((r) => [r.dst, r.cmd]), [[0, CMD.STATUS_EXT], [1, CMD.STATUS], [2, CMD.STATUS]]);
  } finally { await t.done(); }
});

test('band-pass board: its ID says which kind it is, and only a board that is known is used', async () => {
  assert.equal(bandPassModelType('TBF01'), 0);
  assert.equal(bandPassModelType('TBF02'), 0);
  assert.equal(bandPassModelType('TBF04'), 1);
  assert.equal(bandPassModelType('xTBF04'), 1);
  assert.equal(bandPassModelType('TBF03'), -1);
  assert.equal(bandPassModelType(''), -1);
  // type 1 needs the long reply, type 0 the short one, an unknown board is ignored
  const short = Buffer.from([0x0a, 1, 2, 0, 8, 0x01, 0xd6, 0x03, 0x16]);
  assert.equal(parseBpfInfo(short, 0).tunable, true);
  assert.equal(parseBpfInfo(short, 0).fixedFilters, 0);
  assert.equal(parseBpfInfo(short, 1).validated, false);
  assert.equal(parseBpfInfo(short, -1), null);
  assert.equal(parseBpfInfo(short, null), null);

  const t = await boot({ slots: ['TX', 'TX', 'TX', 'TX'] });
  try {
    t.unit.card(0).fixedFilters = [{ code: 4, min: 470, max: 530 }, { code: 5, min: 530, max: 606 }]; // a TBF04
    t.unit.card(1).fixedFilters = [{ code: 4, min: 470, max: 530 }];
    t.unit.card(1).bpfModel = 'TBF01'; // a board of that kind has no fixed filters, whatever its reply holds
    t.unit.card(2).bpfModel = 'XYZ1'; // not a board this driver knows
    t.unit.card(2).filter = 2;
    await t.dev.refresh();
    const askedId = t.unit.log.filter((r) => r.cmd === CMD.ID).map((r) => r.dst);
    assert.deepEqual(askedId, [5, 6, 7, 8], 'each board is asked on its own address (slot + 5)');
    const filters = t.dev.properties().filter((p) => p.id === 'filter');
    const options = (i) => (filters.find((p) => p.channelIndex === i) ?? filters[0]).value.options;
    assert.ok(options(1).includes('530 - 606 MHz'));
    assert.ok(options(2) && !options(2).some((o) => o.startsWith('Fixed')), 'a TBF01 has no fixed filters');
    assert.ok(options(2).includes('TUNABLE'));
    assert.ok(!options(3).includes('TUNABLE'), 'an unknown board offers no band-pass filter');
    assert.ok(!t.unit.log.some((r) => r.dst === 3 && r.cmd === CMD.LINK && r.payload[0] === LINK.FIXED_FILTER_INFO));
    await status400(t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 3, value: 600 }), /no usable band-pass/);
    // the board is asked again until it has answered; a known one is not asked twice
    t.unit.log.length = 0;
    await t.dev.refresh();
    assert.ok(!t.unit.log.some((r) => r.dst === 5 && r.cmd === CMD.ID));
  } finally { await t.done(); }
});

test('fixed filters are kept whatever code the board reports for them', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    t.unit.card(0).fixedFilters = [{ code: 2, min: 470, max: 530 }, { code: 6, min: 530, max: 606 }];
    await t.dev.refresh();
    const o = t.dev.properties().find((p) => p.id === 'filter').value.options;
    assert.ok(o.includes('470 - 530 MHz') && o.includes('530 - 606 MHz'));
    await t.dev.set({ propertyId: 'filter', channelIndex: 1, value: '470 - 530 MHz' });
    assert.equal(t.unit.card(0).filter, 2, 'written with the code the board gave it');
  } finally { await t.done(); }
});

test('booster supply is shown only while the booster is on', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    let s = t.dev.settings[1];
    assert.equal(s.booster, false);
    assert.equal(s.boosterVoltage, null);
    assert.equal(s.boosterCurrent, null);
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true });
    s = t.dev.settings[1];
    assert.equal(s.boosterVoltage, 12);
    assert.equal(s.boosterCurrent, 85);
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: false });
    assert.equal(t.dev.settings[1].boosterVoltage, null);
    // a booster that cannot be switched in this mode shows nothing either
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true });
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(t.dev.settings[1].boosterAvailable, false);
    assert.equal(t.dev.settings[1].boosterVoltage, null);
  } finally { await t.done(); }
});

test('gain: with no range read the write is refused and no range is invented', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    t.dev.cards[0].gainRange = null;
    await status400(t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 3 }), /gain range.*not been read/);
    assert.equal(t.unit.card(0).gain, 0);
    for (const c of t.dev.cards) c.gainRange = null;
    const gain = t.dev.properties().find((p) => p.id === 'gain').value;
    assert.deepEqual(gain, { type: 'number', unit: 'dB', step: 0.5 });
  } finally { await t.done(); }
});

test('mode: every mode the card reports is named, the choice offered follows the firmware', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null], firmware: { major: 1, minor: 14, rc: 255 } });
  try {
    t.unit.card(0).mode = 3;
    t.unit.card(1).mode = 5;
    await t.dev.refresh();
    const s = t.dev.settings;
    assert.equal(s[1].mode, '2ifb');
    assert.equal(s[2].mode, '4ifb');
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'mode').value.options, ['ANT', 'IFB']);
    await status400(t.dev.set({ propertyId: 'mode', channelIndex: 2, value: '3ifb' }));
  } finally { await t.done(); }
});

test('filter outside ANT mode is internal filter 1; the external filter attenuation belongs to every transmitter', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.settings[1].filter, 'TUNABLE');
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(t.unit.card(0).filter, 0, 'the card still holds its own choice');
    assert.equal(t.dev.settings[1].filter, '470 - 694 MHz');
    const att = t.dev.properties().find((p) => p.id === 'extFilterAtt');
    assert.deepEqual(att.visibleWhen, { property: 'cardType', in: ['TX'] });
    await t.dev.set({ propertyId: 'extFilterAtt', channelIndex: 1, value: 2 });
    assert.equal(t.unit.card(0).extFilterAtt, 2, 'written whatever filter is selected');
  } finally { await t.done(); }
});

test('power module: readings only when it is supported, enabled and in touch; the lead battery current has no sign', async () => {
  let t = await boot({ variant: 'mflc', slots: ['RX', null, null, null] });
  try {
    t.unit.state.power.currents = [850, -120, -340];
    await t.dev.refresh();
    const u = t.dev.unit;
    assert.equal(u.current_primary, 850);
    assert.equal(u.current_secondary, -120);
    assert.equal(u.current_lead, 340);
    assert.equal(u.powerCharging, true);
    assert.equal(u.supply_v24, 24.2);
  } finally { await t.done(); }
  t = await boot({ variant: 'mflc', slots: ['RX', null, null, null] });
  try {
    t.unit.state.powerModuleEnabled = false;
    await t.dev.refresh();
    const u = t.dev.unit;
    assert.equal(u.powerModuleEnabled, false);
    for (const k of ['supply_v24', 'current_primary', 'current_lead', 'powerTemperature', 'powerCharging', 'powerFanOn', 'powerOverTemp']) assert.equal(u[k], null, k);
    assert.ok(!t.unit.log.some((r) => r.dst === 10 && r.cmd === CMD.STATUS), 'its readings are not asked for');
  } finally { await t.done(); }
  t = await boot({ variant: 'mflc', slots: ['RX', null, null, null], firmware: { major: 1, minor: 8, rc: 3 } });
  try {
    await t.dev.refresh();
    assert.equal(t.dev.unit.supply_v24, null, 'a firmware without the module\'s switch shows no readings');
    assert.equal(t.dev.unit.current_lead, null);
  } finally { await t.done(); }
});

test('failsafe: every card has the switch; a transmitter is asked for it, a receiver is written and its answer kept', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    const isFailsafe = (dst, write) => (r) => r.dst === dst && r.cmd === CMD.LINK && r.payload[0] === LINK.FAILSAFE && (r.payload.length > 1) === write;
    assert.ok(t.unit.log.some(isFailsafe(1, false)), 'the transmitter card is asked');
    assert.ok(!t.unit.log.some(isFailsafe(2, false)), 'the receiver card is not asked');
    assert.equal(t.dev.settings[1].failsafe, false);
    assert.equal(t.dev.settings[2].failsafe, null, 'not known on a receiver until it is set');
    assert.deepEqual(t.dev.properties().find((p) => p.id === 'failsafe').visibleWhen, { property: 'cardType', in: ['RX', 'TX'] });
    // the receiver card takes the write, and its answer to it is what is shown
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 2, value: true });
    assert.deepEqual([...t.unit.log.filter(isFailsafe(2, true)).at(-1).payload], [LINK.FAILSAFE, 1]);
    assert.equal(t.unit.card(1).failsafe, true);
    assert.equal(t.last(SETTINGS).channels[2].failsafe, true);
    assert.ok(!t.unit.log.some(isFailsafe(2, false)), 'still not asked');
    await t.dev.refresh();
    assert.equal(t.dev.settings[2].failsafe, true, 'kept over a refresh');
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 2, value: false });
    assert.equal(t.unit.card(1).failsafe, false);
    assert.equal(t.last(SETTINGS).channels[2].failsafe, false);
    // the transmitter as before
    await t.dev.set({ propertyId: 'failsafe', channelIndex: 1, value: true });
    assert.equal(t.last(SETTINGS).channels[1].failsafe, true);
    // like every setting but on / off and the name, only while the card is on
    await t.dev.set({ propertyId: 'on', channelIndex: 2, value: false });
    await status400(t.dev.set({ propertyId: 'failsafe', channelIndex: 2, value: true }), /is off/);
    assert.equal(t.unit.card(1).failsafe, false);
    // a card put in the slot later starts unknown again
    t.unit.setSlot(1, 'TX');
    await t.dev.refresh();
    t.unit.setSlot(1, 'RX');
    await t.dev.refresh();
    assert.equal(t.dev.settings[2].failsafe, null);
  } finally { await t.done(); }
});

test('filters are named by their pass band, the tunable one TUNABLE, and the card shows the band in use', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null] });
  try {
    await t.dev.refresh();
    const s = () => t.last('x.wisycom-rfof.settings').channels[1];
    const options = t.dev.properties().find((p) => p.id === 'filter').value.options;
    assert.ok(options.includes('TUNABLE') && options.includes('EXTERNAL'));
    assert.ok(options.some((o) => /^\d+ - \d+ MHz$/.test(o)), 'a filter with a known pass band is named by it');
    assert.equal(t.dev.properties().find((p) => p.id === 'bandPassFreq').label, 'Tunable filter centre frequency');
    await t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'TUNABLE' });
    await t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value: 600 });
    // a board with a tunable filter only (the unit's default) states its bandwidth with its other data
    assert.equal(t.dev.cards[0].bpfType, 0);
    const bw = t.unit.card(0).bandwidth;
    const low = 600 - Math.trunc(bw / 2);
    assert.equal(s().band, `${low}-${low + bw} MHz`, 'half a bandwidth below the tuned frequency, one bandwidth wide');
    assert.ok(!t.unit.log.some((r) => r.cmd === CMD.LINK && r.payload[0] === LINK.TUN_FILTER_BANDWIDTH), 'such a board is not asked for a bandwidth');
    await t.dev.set({ propertyId: 'filter', channelIndex: 1, value: 'EXTERNAL' });
    assert.equal(s().band, 'EXTERNAL');
    assert.equal(s().pawShown, false, 'a transmit card has no amplifier output figure');
    assert.equal(s().bandShown, true, 'in ANT mode the card shows its band');
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(s().bandShown, false, 'outside ANT mode there is no choice of filter, so no band on the card');
  } finally { await t.done(); }
});

test('a receiver card feeding an amplifier shows what a PAW puts out at its gain: 100 mW at 0 dB, 10 to 200 mW', async () => {
  const t = await boot({ slots: ['RX', 'TX', null, null], boosterOnRx: true });
  try {
    await t.dev.refresh();
    const s = () => t.last('x.wisycom-rfof.settings').channels[1];
    assert.equal(s().pawShown, false, 'not in ANT mode');
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'IFB' });
    assert.equal(s().pawShown, false, 'not while the booster is off');
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: true });
    for (const [gain, mw] of [[0, 100], [3, 200], [-3, 50], [-10, 10]]) {
      await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: gain });
      assert.deepEqual([s().pawShown, s().pawPower, s().pawText], [true, mw, `${mw} mW`], `gain ${gain} dB`);
    }
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 4 });
    assert.deepEqual([s().pawShown, s().pawPower], [false, null], 'outside the amplifier\'s 10 to 200 mW');
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: 0 });
    await t.dev.set({ propertyId: 'booster', channelIndex: 1, value: false });
    assert.equal(s().pawShown, false);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- corrections

test('tunable filter of a board with fixed filters: the band comes from the bandwidth the card gives where it is tuned', async () => {
  const t = await boot({ slots: ['TX', null, null, null] });
  try {
    t.unit.card(0).fixedFilters = [{ code: 4, min: 470, max: 530 }]; // a TBF04
    t.unit.card(0).bandwidth = 40; // what the board's data says; not what the band is worked out from
    t.unit.card(0).tunBandwidth = 24;
    t.unit.card(0).filter = 0;
    await t.dev.refresh();
    const s = () => t.last(SETTINGS).channels[1];
    assert.equal(t.dev.cards[0].bpfType, 1);
    const asked = t.unit.log.filter((r) => r.dst === 1 && r.cmd === CMD.LINK && r.payload[0] === LINK.TUN_FILTER_BANDWIDTH);
    assert.ok(asked.length >= 1 && asked.every((r) => r.payload.length === 1), 'asked with the sub-command alone');
    assert.equal(s().band, '588-612 MHz', '600 - 24 / 2, 24 wide');
    // the board's long reply (its count of fixed filters, then a ten-character name) is taken whole
    const info = t.unit.log.find((r) => r.dst === 1 && r.cmd === CMD.LINK && r.payload[0] === LINK.BPF_INFO);
    assert.ok(info);
    assert.equal(t.dev.cards[0].bpf.fixedFilters, 1);
    // a bandwidth that is not above zero gives no band to state: the filter's name stands
    t.unit.card(0).tunBandwidth = 0;
    await t.dev.refresh();
    assert.equal(s().band, 'TUNABLE');
    // on another filter the bandwidth is not asked for
    t.unit.card(0).filter = 1;
    t.unit.log.length = 0;
    await t.dev.refresh();
    assert.ok(!t.unit.log.some((r) => r.cmd === CMD.LINK && r.payload[0] === LINK.TUN_FILTER_BANDWIDTH));
  } finally { await t.done(); }
});

test('a slot that is emptied, or takes the other kind of card, keeps nothing of the card that was in it', async () => {
  const t = await boot({ variant: 'mflc', slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    t.unit.card(0).errors = [0x0c];
    t.unit.card(0).alarms = 0x01; // optical power lost
    t.unit.card(0).booster = true;
    await until(async () => { await t.dev.pollStatus(); return t.dev.settings[1].hasErrors === true; }, 'the card\'s errors');
    await t.dev.refresh();
    // the host merges each report of a channel into what it had: do the same here
    const merged = {};
    for (const v of t.all(SETTINGS)) for (const [n, c] of Object.entries(v.channels)) merged[n] = { ...(merged[n] ?? {}), ...c };
    assert.equal(merged[1].opticalPowerLost, true);
    assert.equal(merged[1].boosterAvailable, true);
    t.unit.setSlot(0, null);
    await t.dev.refresh();
    for (const [n, c] of Object.entries(t.last(SETTINGS).channels)) merged[n] = { ...(merged[n] ?? {}), ...c };
    const e = merged[1];
    assert.equal(e.cardType, 'Empty');
    assert.deepEqual([e.hasErrors, e.errors, e.boosterAvailable, e.booster, e.opticalPowerLost, e.alarmRed, e.pawShown, e.bandShown, e.mode, e.on],
      [false, null, false, null, null, null, false, false, null, null]);
    for (const [k, v] of Object.entries(e)) {
      if (k !== 'cardType') assert.ok(v === null || v === false, `${k} is cleared on an empty slot (${v})`);
    }
    // a card fitted afterwards does not take over the errors of the one that was there
    t.unit.setSlot(0, 'TX');
    await t.dev.refresh();
    assert.equal(t.dev.settings[1].cardType, 'TX');
    assert.deepEqual([t.dev.settings[1].hasErrors, t.dev.settings[1].errors], [false, null]);
    for (const [n, c] of Object.entries(t.last(SETTINGS).channels)) merged[n] = { ...(merged[n] ?? {}), ...c };
    assert.deepEqual([merged[1].optPwrCorr, merged[1].opticalPowerLost, merged[1].pawText], [null, null, null], 'nothing of the receive card is left');
  } finally { await t.done(); }
});

test('a value that is not one the setting takes is refused and nothing is written', async () => {
  const t = await boot({ slots: ['TX', 'RX', null, null], boosterOnRx: true });
  try {
    await t.dev.refresh();
    t.unit.card(0).gain = 5;
    t.unit.card(0).mode = 0;
    const writes = () => t.unit.log.filter((r) => (r.cmd === CMD.LINK && r.payload.length > 1 && r.payload[0] !== LINK.FIXED_FILTER_INFO)
      || ((r.cmd === CMD.NAME || r.cmd === CMD.LOCK) && r.payload.length > 0) || (r.cmd === CMD.ALARM && r.payload.length > 2)).length;
    t.unit.log.length = 0;
    for (const value of ['', null, undefined, true, 99, -1, 1.5, 'nonsense', {}]) {
      await status400(t.dev.set({ propertyId: 'mode', channelIndex: 1, value }), /mode has no value/);
      await status400(t.dev.set({ propertyId: 'gainMode', channelIndex: 1, value }), /gain mode has no value/);
    }
    for (const value of ['', ' ', null, undefined, true, false, 'abc', NaN, Infinity, {}, []]) {
      await status400(t.dev.set({ propertyId: 'gain', channelIndex: 1, value }), /gain must be a number/);
      await status400(t.dev.set({ propertyId: 'extFilterAtt', channelIndex: 1, value }), /attenuation must be a number/);
      await status400(t.dev.set({ propertyId: 'bandPassFreq', channelIndex: 1, value }), /frequency must be a number/);
    }
    for (const value of ['', null, undefined, 'yes', 2, {}, 'no']) {
      await status400(t.dev.set({ propertyId: 'on', channelIndex: 1, value }), /must be on or off/);
      await status400(t.dev.set({ propertyId: 'failsafe', channelIndex: 1, value }), /must be on or off/);
      await status400(t.dev.set({ propertyId: 'booster', channelIndex: 1, value }), /must be on or off/);
      await status400(t.dev.set({ propertyId: 'optPwrCorr', channelIndex: 2, value }), /must be on or off/);
      await status400(t.dev.set({ propertyId: 'remoteLock', value }), /must be on or off/);
      await status400(t.dev.set({ propertyId: 'highOpticalPowerAlarm', value }), /must be on or off/);
    }
    for (const value of [null, undefined, 5, true, {}]) {
      await status400(t.dev.set({ propertyId: 'channelName', channelIndex: 1, value }), /must be text/);
      await status400(t.dev.set({ propertyId: 'deviceName', value }), /must be text/);
    }
    for (const value of ['', null, true, 'nonsense', 99]) {
      await status400(t.dev.set({ propertyId: 'filter', channelIndex: 1, value }), /no filter/);
    }
    assert.equal(writes(), 0, 'no write reached the unit');
    assert.deepEqual([t.unit.card(0).on, t.unit.card(0).mode, t.unit.card(0).gain, t.unit.card(0).gainMode], [true, 0, 5, 0]);
    assert.equal(t.unit.state.name, 'MFL');
    // the values a setting does take still go through: a name, a number in the list, text that is a number
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 1 });
    assert.equal(t.unit.card(0).mode, 1);
    await t.dev.set({ propertyId: 'mode', channelIndex: 1, value: 'ANT' });
    assert.equal(t.unit.card(0).mode, 0);
    await t.dev.set({ propertyId: 'gain', channelIndex: 1, value: '2.5' });
    assert.equal(t.unit.card(0).gain, 2.5);
    await t.dev.set({ propertyId: 'on', channelIndex: 1, value: 'off' });
    assert.equal(t.unit.card(0).on, false);
  } finally { await t.done(); }
});

test('gain: in a fixed gain mode the card shows the gain that mode stands for, and no amplifier figure', async () => {
  const t = await boot({ slots: ['RX', 'TX', null, null], boosterOnRx: true });
  try {
    t.unit.card(0).gain = 3;
    await t.dev.refresh();
    const s = () => t.last(SETTINGS).channels[1];
    assert.equal(s().gain, 3, 'Manual: the gain setting');
    for (const [mode, gain] of [['Low noise', 6], ['Normal', 0], ['High IP3', -6]]) {
      await t.dev.set({ propertyId: 'gainMode', channelIndex: 1, value: mode });
      assert.deepEqual([s().gainMode, s().gain], [mode, gain]);
      assert.equal(t.unit.card(0).gain, 3, 'the gain setting itself is left alone');
    }
    // feeding an amplifier in an IFB mode: a figure only for a gain that is set (Manual)
    t.unit.card(0).mode = 1;
    t.unit.card(0).booster = true;
    t.unit.card(0).gainMode = 2;
    await t.dev.refresh();
    assert.deepEqual([s().gainMode, s().gain, s().pawShown, s().pawText], ['Normal', 0, false, null]);
    t.unit.card(0).gainMode = 0;
    await t.dev.refresh();
    assert.deepEqual([s().gain, s().pawShown, s().pawText], [3, true, '200 mW']);
    // a gain mode the driver has no name for: no gain is made up
    t.unit.card(0).gainMode = 9;
    await t.dev.refresh();
    assert.deepEqual([s().gainMode, s().gain, s().pawShown], ['9', null, false]);
  } finally { await t.done(); }
});

test('open: the unit password goes with the Open; a refused Open and an unread firmware version stop there', async () => {
  const open = async (fake, password) => {
    const unit = await startMflFake(fake);
    const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 300, tries: 1 });
    await link.connect();
    const dev = new MflDevice({ link, model: model('mfl'), report: () => {}, saveDelayMs: SAVE_MS, ...(password === undefined ? {} : { password }) });
    const done = async () => { await dev.close(); link.close(); await unit.close(); };
    return { unit, dev, done };
  };
  const opens = (unit) => unit.log.filter((r) => r.dst === 0 && r.cmd === CMD.OPEN).map((r) => r.payload.toString('latin1'));
  // no password: an Open with nothing in it
  let t = await open({});
  try { await t.dev.open(); assert.deepEqual(opens(t.unit), ['']); } finally { await t.done(); }
  // the password, as its characters
  t = await open({ password: 'abc123' }, 'abc123');
  try { await t.dev.open(); assert.deepEqual(opens(t.unit), ['abc123']); await t.dev.refresh(); } finally { await t.done(); }
  // a unit that refuses the Open is not driven
  t = await open({ password: 'abc123' }, 'other');
  try {
    await assert.rejects(t.dev.open(), /refused to open a session \(check the Unit password device setting\)/);
    assert.ok(!t.unit.log.some((r) => r.cmd === CMD.APP_VERSION || r.cmd === CMD.CONFIG), 'nothing more is asked');
  } finally { await t.done(); }
  t = await open({ password: 'abc123' });
  try { await assert.rejects(t.dev.open(), /refused to open a session:/); } finally { await t.done(); }
  // a unit that does not give its firmware version is not driven either
  t = await open({ answersVersion: false });
  try {
    await assert.rejects(t.dev.open(), /did not report its firmware version/);
    assert.ok(!t.unit.log.some((r) => r.cmd === CMD.CONFIG || r.cmd === CMD.STATUS_EXT));
  } finally { await t.done(); }
});

test('names: the whole field is read, anything unprintable as a blank; a short reply is no name', () => {
  const field = (s) => Buffer.from(s.padEnd(12, '\0'), 'latin1');
  assert.equal(parseName(field('MFL')), 'MFL');
  assert.equal(parseName(field('AB\0CD')), 'AB CD', 'a NUL inside the name does not end it');
  assert.equal(parseName(field('A\x01B\xffC')), 'A B C');
  assert.equal(parseName(field('  LEAD')), '  LEAD', 'only trailing blanks go');
  assert.equal(parseName(Buffer.alloc(12)), '');
  assert.equal(parseName(Buffer.from('SHORT', 'latin1')), null);
  assert.equal(parseName(Buffer.concat([field('TWELVE CHARS'), Buffer.from('XYZ')])), 'TWELVE CHARS');
});

test('MFLC: fan temperatures are the module\'s own; power module settings only while it is enabled and in touch', async () => {
  assert.deepEqual(parseTemperatures('mflc', Buffer.from([31, 34, 35, 0x80, 0x80, 28, 33])), { main: 31, slots: [34, 35, null, null] });
  // fan module not fitted: no temperatures from anywhere else
  let t = await boot({ variant: 'mflc' });
  try {
    t.unit.state.fanConnected = false;
    await t.dev.refresh();
    const u = t.last(UNIT);
    assert.deepEqual([u.fanModuleConnected, u.fanTempIn, u.fanTempOut], [false, null, null]);
    assert.ok(!t.unit.log.some((r) => r.dst === 9));
  } finally { await t.done(); }
  // fitted and in touch: the module's readings
  t = await boot({ variant: 'mflc' });
  try {
    await t.dev.refresh();
    assert.deepEqual([t.last(UNIT).fanTempIn, t.last(UNIT).fanTempOut], [27, 39]);
    assert.deepEqual([t.last(UNIT).extOutSel, t.last(UNIT).shareLithium, t.last(UNIT).fitted_ext], ['Primary', true, true]);
    // power module switched off: it is not asked, and nothing of it is shown
    t.unit.state.powerModuleEnabled = false;
    t.unit.log.length = 0;
    await t.dev.refresh();
    const u = t.last(UNIT);
    assert.ok(!t.unit.log.some((r) => r.dst === 10), 'the module is left alone');
    assert.deepEqual([u.powerModuleEnabled, u.extOutSel, u.leadOutSel, u.shareLithium, u.fitted_ext, u.fitted_lithium1, u.supply_v24, u.powerTemperature],
      [false, null, null, null, null, null, null, null]);
  } finally { await t.done(); }
});

test('MFL: no external DC voltage is shown for a reading that is not above zero', async () => {
  const t = await boot({});
  try {
    await t.dev.refresh();
    assert.equal(t.last(UNIT).voltage_extDc, 24.1);
    t.unit.state.voltages[0] = 0;
    await t.dev.refresh();
    assert.equal(t.last(UNIT).voltage_extDc, null);
    assert.equal(t.last(UNIT).voltage_pos12, 12.2);
  } finally { await t.done(); }
});

test('internal filters are named by a pass band; no tuning range is stated when no card has a tunable filter', async () => {
  // a configuration that does not carry the pass bands: the model's usual ones
  const link = { on() {}, off() {} };
  const dev = new MflDevice({ link, model: model('mfl'), report: () => {} });
  dev.config = parseConfig(Buffer.from([1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]));
  dev.cards[0] = { slot: 0, present: true, type: 'TX', bandPass: false };
  const props = dev.properties();
  assert.deepEqual(props.find((p) => p.id === 'filter').value.options, ['150 - 840 MHz', '470 - 840 MHz', 'EXTERNAL']);
  const bp = props.find((p) => p.id === 'bandPassFreq').value;
  assert.deepEqual([bp.type, bp.unit, bp.step, 'min' in bp, 'max' in bp], ['number', 'MHz', 1, false, false]);
});

test('products: what the driver reports per channel is a name and meters', () => {
  for (const m of MODELS) assert.deepEqual(m.capabilities, { name: true, meters: true });
});
