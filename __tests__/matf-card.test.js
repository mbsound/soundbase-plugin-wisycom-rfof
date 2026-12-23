// The MATF as ten cards: the outputs, the inputs, and one per input slot for an optical input board. Driven through
// the real adapter against the simulated unit, plus the two records the cards are built from.

import { textWidth, sameWidth, filler } from '../driver/textwidth.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, productId, createMonitoringAdapter, discoverDevices } from '../adapter.js';
import { decodeMatfConfig, decodeMatfStatus, matfAlarmAddresses, MatfCard, MATF_CHANNELS, OPTICAL_BAR_MIN } from '../driver/datalist/matf-card.js';
import { linkText } from '../driver/datalist/matf-card.js';
import { matfUnit } from '../driver/fake/simulate.js';
import { MatfAlarms, decodeAlarms, alarmText, alarmPlace } from '../driver/datalist/matf-alarms.js';
import { Link } from '../driver/link.js';
import { layoutFor } from '../driver/layouts.js';

const quiet = { simulate: false, usbDiscovery: false, broadcastDiscovery: false };
const on = { ...quiet, simulate: true, refreshIntervalMs: 60_000, meterIntervalMs: 100 };
test.after(async () => { await discoverDevices(quiet); });

const KEY = 'x.wisycom-rfof.settings';

async function open() {
  const m = MODELS.find((x) => x.id === 'matf');
  const a = createMonitoringAdapter({ id: 'sim:matf', product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.10.1', port: 2101 } }, on);
  const state = {};
  a.onState = (k, v) => {
    if (v?.channels) {
      const prev = state[k]?.channels ?? {};
      const ch = { ...prev };
      for (const [n, x] of Object.entries(v.channels)) ch[n] = x && typeof x === 'object' ? { ...(prev[n] ?? {}), ...x } : x;
      state[k] = { ...v, channels: ch };
    } else state[k] = v;
  };
  a.onFatal = (e) => { throw e; };
  const info = await a.open();
  await new Promise((r) => setTimeout(r, 400));
  return { a, info, state };
}

const chunk = (id, bytes) => Buffer.concat([Buffer.from([id, bytes.length]), bytes]);

// a line of the inputs card without its padding
const line = (x) => String(x).trimEnd();

test('the configuration says which board each slot holds, and each optical board\'s wavelengths', () => {
  const common = Buffer.alloc(25);
  [0, 0, 1, -2, 0, 0, 3, 0].forEach((t, i) => { common.writeInt8(t, i); common.writeInt8(t, 11 + i); });
  common.writeInt8(1, 8); common.writeInt8(0, 9); common.writeInt8(1, 19); common.writeInt8(0, 20);
  // power limits: two for the unit, four for each detected optical slot (3 and 7)
  const limits = Buffer.alloc(4 + 16);
  const wl = Buffer.alloc(16);
  wl.writeInt16LE(1310, 0); wl.writeInt16LE(1550, 4); wl.writeInt16LE(1270, 8); wl.writeInt16LE(1290, 10); wl.writeInt16LE(1310, 12);
  const c = decodeMatfConfig(Buffer.concat([chunk(1, common), chunk(3, limits), chunk(4, wl)]));
  assert.deepEqual(c.detected, [0, 0, 1, -2, 0, 0, 3, 0]);
  assert.deepEqual([c.configuredOutput, c.detectedOutput], [[1, 0], [1, 0]]);
  // the connection board, as configured (after the outputs) and as detected (after the detected outputs)
  assert.deepEqual([c.configuredConnection, c.detectedConnection], [0, 0]);
  const other = Buffer.from(common); other.writeInt8(2, 10); other.writeInt8(-2, 21);
  const d = decodeMatfConfig(chunk(1, other));
  assert.deepEqual([d.configuredConnection, d.detectedConnection], [2, -2]);
  assert.deepEqual(c.wavelengths[3], { A: [1310, 0], B: [1550, 0] });
  assert.deepEqual(c.wavelengths[7], { A: [1270, 1290], B: [1310, 0] });
  assert.equal(c.wavelengths[1], undefined, 'an RF board has none');
  // wavelengths are only read for the slots that have power limits: without them there are none
  assert.deepEqual(decodeMatfConfig(Buffer.concat([chunk(1, common), chunk(4, wl)])).wavelengths, {});
});

test('the extended status: supplies, output levels and each input\'s optical power per side', () => {
  const main = Buffer.alloc(12); main[2] = 2; main[3] = 0;
  const cb = Buffer.alloc(14); cb[10] = 1; cb[11] = 3; cb[12] = 2; cb[13] = 0;
  const in7 = Buffer.alloc(12); in7.writeFloatLE(1.5, 2); in7[6] = 3; in7.writeFloatLE(0.01, 7); in7[11] = 1;
  const s = decodeMatfStatus(Buffer.concat([Buffer.from([0, 12]), main, Buffer.from([1, 14]), cb, Buffer.from([8, 12]), in7]));
  assert.deepEqual([s.acLed, s.dcLed], [2, 0]);
  assert.equal(s.inputLed.length, 8);
  assert.deepEqual(s.outputs, { A14: 1, A58: 3, B14: 2, B58: 0 });
  assert.equal(Math.round(s.inputs[7].A.mW * 10) / 10, 1.5);
  assert.equal(s.inputs[7].A.state, 3);
  assert.equal(s.inputs[7].B.state, 1);
});

test('matf: ten cards: outputs, inputs, and one per slot for an optical board', async () => {
  const t = await open();
  try {
    assert.equal(t.info.channelCount, MATF_CHANNELS);
    const ch = t.state[KEY].channels;
    assert.deepEqual([ch[1].card, ch[2].card, ch[3].card, ch[10].card], ['out', 'in', 'opt', 'opt']);
    // the outputs card: one A/B pair in 8 -> 4, the supplies, the hottest board
    assert.equal(ch[1].bars, 'AB');
    assert.equal(ch[1].matrix, '8:4');
    assert.deepEqual([ch[1].acLed, ch[1].dcLed], ['green', 'green'], 'the supply lights are the colours the unit sends');
    assert.equal(ch[1].temperature, 43);
    const m = t.state.meters.channels;
    assert.ok([m[1].outA, m[1].outB].every((v) => Number.isInteger(v) && v >= 0 && v <= 3), 'output levels in three steps');
    // the inputs card: a line per slot
    assert.match(line(ch[2].in1Text), /^ANT 1 A\+B 0\/0$/, 'gains are signed: 0 has no sign');
    assert.match(line(ch[2].in3Text), /^FIBER 1 A\+B -3\/-2$/, 'an optical board without a multiplexer adds nothing to its line');
    assert.match(line(ch[2].in7Text), /^FIBER 3 A\+B 0\/0$/);
    // every line is filled out to the width of the widest (within a hair space), so they start at the same place
    const SPACES = { '\u2007': 631, '\u2002': 500, '\u2004': 333, '\u2005': 250, '\u2006': 166, '\u2009': 100, '\u200a': 50 };
    const full = (x) => textWidth(x.trimEnd()) + [...x.slice(x.trimEnd().length)].reduce((a, c) => a + SPACES[c], 0);
    const widths = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => full(ch[2][`in${n}Text`]));
    assert.ok(Math.max(...widths) - Math.min(...widths) < 50, `line widths ${widths}`);
    assert.equal(Math.max(...widths), Math.max(...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => textWidth(ch[2][`in${n}Text`].trimEnd()))), 'the widest line gets no filling');
    assert.equal(ch[1].config, 'MATFCCFFCCFF', 'the unit\'s own configuration string');
    // the input lights: the colour the unit sends for each slot
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => ch[2][`in${n}Led`]), ['green', 'green', 'green', 'green', 'green', 'green', 'off green', 'red']);
    // MATFCCFFCCFF: coaxial boards in slots 1, 2, 5, 6; optical boards in 3, 4, 7, 8 with their power and wavelengths
    assert.deepEqual([ch[3].fitted, ch[3].slot], [false, 'Coaxial - 1'], 'a coaxial board is named with its slot');
    assert.equal(ch[9].fitted, true);
    assert.equal(ch[5].fitted, true, 'slot 3 holds an optical board');
    assert.equal(ch[7].slot, 'Coaxial - 5', 'slot 5 holds a coaxial board');
    assert.match(ch[9].sideA, /^\d\.\d mW$/);
    assert.equal(ch[9].links, 'OK', 'both links in one word when they agree');
    assert.deepEqual([ch[5].label, ch[6].label, ch[9].label, ch[10].label], ['Fiber - 3', 'Fiber - 4', 'Fiber - 7', 'Fiber - 8'], 'an optical card is named with its slot');
    assert.equal(ch[9].wavelength, '1310 / 1310');
    assert.equal(typeof m[9].optA, 'number', 'optical power on the bar');
    assert.ok(m[9].optA >= OPTICAL_BAR_MIN && m[9].optA <= 10);
    assert.equal(m[3].optA, undefined, 'no optical meter on an RF slot');
    assert.equal(t.state.channelName.channels[9], 'MATF OPT 7');
  } finally {
    await t.a.close();
  }
});

test('matf: a board setting changes its line on the inputs card', async () => {
  const t = await open();
  try {
    await t.a.setProperty({ propertyId: 'IB1XX_1_GAIN_A', value: -6 });
    await new Promise((r) => setTimeout(r, 250));
    assert.match(line(t.state[KEY].channels[2].in2Text), /^ANT 2 A\+B -6\/0$/);
  } finally {
    await t.a.close();
  }
});

test('matf: the antenna scan starts from the settings, runs, and ends', async () => {
  const m = MODELS.find((x) => x.id === 'matf');
  const a = createMonitoringAdapter({ id: 'sim:matf', product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.10.1', port: 2101 } }, { ...on, refreshIntervalMs: 200 });
  const unit = {};
  a.onState = (k, v) => { if (k === 'x.wisycom-rfof.unit') Object.assign(unit, v); };
  a.onFatal = (e) => { throw e; };
  try {
    const info = await a.open();
    const start = info.properties.find((p) => p.id === 'antennaScanStart');
    assert.deepEqual(start.value.options, ['None', 'All inputs', 'Inputs with booster power', 'Input 1', 'Input 2', 'Input 5', 'Input 6'], 'all, booster-powered, or one input');
    assert.match(start.label, /powered off/);
    assert.ok(info.propertyGroups.some((g) => g.id === 'antennaScan'));
    await a.setProperty({ propertyId: 'antennaScanStart', value: 'All inputs' });
    assert.equal(unit.antennaScanRunning, true, 'the scan is running');
    assert.equal(unit.antennaScanStart, 'None', 'the start choice goes back to None');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(unit.antennaScanRunning, false, 'and it ends');
    // one input: sent as its 0-based index
    await a.setProperty({ propertyId: 'antennaScanStart', value: 'Input 5' });
    assert.equal(unit.antennaScanRunning, true);
    await new Promise((r) => setTimeout(r, 1200));
  } finally {
    await a.close();
  }
});

// ---- units set up on purpose -------------------------------------------------------------------------------

/** Waits until `ok()` holds, checking every few milliseconds, for at most `ms`. */
async function until(ok, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('the awaited condition did not come about');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function openWith(opts, { interval = 100 } = {}) {
  const unit = await matfUnit(opts);
  const m = MODELS.find((x) => x.id === 'matf');
  const a = createMonitoringAdapter({ id: 'net:127.0.0.1', product: productId(m), config: {}, transport: { kind: 'tcp', host: '127.0.0.1', port: unit.port } },
    { ...quiet, refreshIntervalMs: 60_000, meterIntervalMs: interval });
  const state = {};
  a.onState = (k, v) => {
    if (v?.channels) {
      const prev = state[k]?.channels ?? {};
      const ch = { ...prev };
      for (const [n, x] of Object.entries(v.channels)) ch[n] = x && typeof x === 'object' ? { ...(prev[n] ?? {}), ...x } : x;
      state[k] = { ...v, channels: ch };
    } else state[k] = v;
  };
  a.onFatal = (e) => { throw e; };
  const info = await a.open();
  await new Promise((r) => setTimeout(r, 400));
  return { a, info, state, unit, close: async () => { await a.close(); await unit.close(); } };
}
const ids = (info) => info.properties.map((p) => p.id);

test('matf: the supply lights show the colour sent: 0 off, 1 red, 2 green, 3 blue, 4 orange, 5 white, anything else off', async () => {
  const t = await openWith({ ledColours: [4, 5] });
  try {
    assert.deepEqual([t.state[KEY].channels[1].acLed, t.state[KEY].channels[1].dcLed], ['orange', 'white']);
  } finally { await t.close(); }
  for (const [byte, name] of [[0, 'off'], [1, 'red'], [3, 'blue'], [9, 'off']]) {
    const u = await openWith({ ledColours: [byte, byte] });
    try { assert.equal(u.state[KEY].channels[1].acLed, name); } finally { await u.close(); }
  }
});

test('matf: each input light is the colour of its LED byte: 1 red, 2 green, 3 blue, 4 off green, 5 off blue, else off', async () => {
  const t = await openWith({ ledColours: [2, 2, 1, 2, 3, 4, 5, 0, 7, 6] });
  try {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => t.state[KEY].channels[2][`in${n}Led`]), ['red', 'green', 'blue', 'off green', 'off blue', 'off', 'off', 'off']);
  } finally { await t.close(); }
});

test('matf: an input that is switched off has no effect on its light', async () => {
  const t = await openWith({ ledColours: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2] });
  try {
    await t.a.setProperty({ propertyId: 'IB1XX_0_ON', value: false });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.state[KEY].channels[2].in1Led, 'green', 'the light is the unit\'s LED, not the ON setting');
  } finally { await t.close(); }
});

test('matf: an optical card whose input is off shows - and an empty bar; 0 mW is the bar minimum while it is on', async () => {
  const t = await openWith({ opticalMw: [0, 25] });
  try {
    const ch = () => t.state[KEY].channels[5];
    assert.equal(ch().sideA, '0.0 mW');
    assert.equal(ch().sideB, '10.0 mW', 'power above 10 mW is shown as 10');
    assert.equal(t.state.meters.channels[5].optA, OPTICAL_BAR_MIN, '0 mW draws at the minimum');
    assert.equal(t.state.meters.channels[5].optB, 10);
    await t.a.setProperty({ propertyId: 'IB2XX_2_ON', value: false });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([ch().sideA, ch().sideB], ['-', '-']);
    assert.deepEqual([t.state.meters.channels[5].optA, t.state.meters.channels[5].optB], [OPTICAL_BAR_MIN, OPTICAL_BAR_MIN]);
  } finally { await t.close(); }
});

test('matf: the optical bar scale starts at the clamped minimum and has no unit', () => {
  const nodes = layoutFor(MODELS.find((x) => x.id === 'matf')).channel;
  const bar = nodes.find((n) => n.type === 'meter' && n.bind === 'meters.optA');
  assert.equal(bar.scale.min, OPTICAL_BAR_MIN);
  assert.equal(bar.scale.min, -15.2288);
  assert.equal(bar.scale.unit, undefined);
});

test('matf: wavelength text: equal -> the number unless 0; different -> both', async () => {
  const same = await openWith({ wavelengths: [1310, 1310, 1550, 1550] });
  try { assert.equal(same.state[KEY].channels[5].wavelength, '1310 / 1550'); } finally { await same.close(); }
  const diff = await openWith({ wavelengths: [1270, 1290, 0, 0] });
  try { assert.equal(diff.state[KEY].channels[5].wavelength, '1270-1290 / -'); } finally { await diff.close(); }
  const half = await openWith({ wavelengths: [1310, 0, 1310, 0] });
  try { assert.equal(half.state[KEY].channels[5].wavelength, '1310-0 / 1310-0'); } finally { await half.close(); }
  const none = await openWith({ wavelengths: [0, 0, 0, 0] });
  try { assert.equal(none.state[KEY].channels[5].wavelength, null); } finally { await none.close(); }
});

test('matf: the temperature is the highest the boards send, with no lower cut-off', async () => {
  const t = await openWith({ seed: { 'IB1XX_0.TEMPERATURE': -120, 'IB1XX_1.TEMPERATURE': -130, 'IB2XX_2.TEMPERATURE': -125, 'IB2XX_3.TEMPERATURE': -140, 'IB1XX_4.TEMPERATURE': -150, 'IB1XX_5.TEMPERATURE': -150, 'IB2XX_6.TEMPERATURE': -150, 'IB2XX_7.TEMPERATURE': -150 } });
  try { assert.equal(t.state[KEY].channels[1].temperature, -120); } finally { await t.close(); }
});

test('matf: the slot states: not configured -> Not present, error, not detected, mismatch unknown', async () => {
  // configured: RF, none (2), RF, RF, optical, OPT+MUX, RF, 7 (not a board type)
  const t = await openWith({ configured: [0, 2, 0, 0, 1, 3, 0, 7], detected: [0, 0, -2, -3, 0, 3, 1, 3] });
  try {
    const ch = t.state[KEY].channels;
    assert.equal(line(ch[2].in1Text), 'ANT 1 A+B 0/0');
    assert.equal(line(ch[2].in2Text), '2 Not present', 'configured for no board: Not present whatever was detected');
    assert.equal(line(ch[2].in3Text), '3 Not present');
    assert.equal(line(ch[2].in4Text), '4 Error');
    assert.equal(line(ch[2].in5Text), '5 unknown', 'detected something else than configured');
    assert.match(line(ch[2].in6Text), / MUX$/, 'a board with a multiplexer says so');
    assert.equal(line(ch[2].in7Text), '7 unknown');
    assert.equal(line(ch[2].in8Text), '8 Not present');
    assert.deepEqual([ch[10].slot, ch[6].slot, ch[7].slot, ch[4].slot], ['Not present', 'Error', 'Unknown board', 'Not present']);
  } finally { await t.close(); }
});

test('matf: a slot offers, reads and writes only the settings of the board it is configured for, and only when detected as the same', async () => {
  // slot 1 coaxial (ok), slot 2 coaxial configured but an optical board detected, slot 3 optical (ok), slot 4 optical configured and nothing detected
  const t = await openWith({ configured: [0, 0, 1, 1, 0, 0, 1, 1], detected: [0, 1, 1, -2, 0, 0, 1, 1] });
  try {
    const have = ids(t.info);
    assert.ok(have.includes('IB1XX_0_GAIN_A'));
    assert.ok(!have.some((i) => /^IB[12]XX_1_/.test(i)), 'configured != detected: nothing of slot 2');
    assert.ok(have.includes('IB2XX_2_GAIN_A'));
    assert.ok(!have.some((i) => /^IB1XX_2_/.test(i)), 'an optical slot has no coaxial-board settings');
    assert.ok(!have.some((i) => /^IB[12]XX_3_/.test(i)), 'nothing of a slot whose board is not detected');
    await assert.rejects(t.a.setProperty({ propertyId: 'IB1XX_1_GAIN_A', value: -3 }), (e) => e.status === 400 && /not the one it is configured for/.test(e.message));
    await assert.rejects(t.a.setProperty({ propertyId: 'IB1XX_2_GAIN_A', value: -3 }), (e) => e.status === 400);
    await assert.rejects(t.a.setProperty({ propertyId: 'IB2XX_0_GAIN_A', value: -3 }), (e) => e.status === 400);
    await t.a.setProperty({ propertyId: 'IB2XX_2_GAIN_A', value: -4 });
  } finally { await t.close(); }
});

test('matf: the output board settings follow the type detected at the output', async () => {
  const t = await openWith({});
  try {
    const have = ids(t.info);
    assert.ok(have.includes('OB4XX_0_TEMPERATURE') && have.includes('OB4XX_1_TEMPERATURE'));
    assert.ok(!have.some((i) => /^OB7XX/.test(i)));
  } finally { await t.close(); }
});

test('matf: at most two inputs can have a high-current DC setting', async () => {
  const t = await openWith({});
  try {
    await t.a.setProperty({ propertyId: 'IB1XX_0_DC', value: 'A (High Power)' });
    await t.a.setProperty({ propertyId: 'IB1XX_1_DC', value: 'AB (High Power)' });
    await assert.rejects(t.a.setProperty({ propertyId: 'IB1XX_4_DC', value: 'B (High Power)' }), (e) => e.status === 400 && /At most 2/.test(e.message));
    // below 4 is fine, and so is changing one of the two
    await t.a.setProperty({ propertyId: 'IB1XX_4_DC', value: 'AB' });
    await t.a.setProperty({ propertyId: 'IB1XX_0_DC', value: 'A (High Power) + B (Normal Power)' });
    await t.a.setProperty({ propertyId: 'IB1XX_1_DC', value: 'None' });
    await t.a.setProperty({ propertyId: 'IB1XX_4_DC', value: 'B (High Power)' });
  } finally { await t.close(); }
});

test('matf: a single input scan is offered only for coaxial slots that are configured so and detected as such', async () => {
  const t = await openWith({ configured: [0, 0, 1, 1, 0, 0, 1, 1], detected: [0, 1, 1, -2, 0, -2, 1, 1] });
  try {
    const start = t.info.properties.find((p) => p.id === 'antennaScanStart');
    assert.deepEqual(start.value.options, ['None', 'All inputs', 'Inputs with booster power', 'Input 1', 'Input 5']);
  } finally { await t.close(); }
});

test('the link line of an optical card: one word when both sides agree, else the side that is not OK', () => {
  const st = (a, b) => ({ A: { state: a }, B: { state: b } });
  assert.equal(linkText(st(3, 3)), 'OK');
  assert.equal(linkText(st(2, 3)), 'A Low');
  assert.equal(linkText(st(3, 1)), 'B Lost');
  assert.equal(linkText(st(5, 5)), 'Overload');
  assert.equal(linkText(st(2, 4)), 'Low/High');
  assert.equal(linkText(undefined), '-');
});

test('matf: the input board settings are named plainly and the booster choices are readable', async () => {
  const t = await openWith({});
  try {
    const props = new Map(t.info.properties.map((p) => [p.id, p]));
    assert.equal(props.get('IB1XX_0_NAME').label, 'Name');
    assert.equal(props.get('IB1XX_0_RF').label, 'Enable');
    assert.deepEqual(props.get('IB1XX_0_RF').value.options, ['AB', 'A', 'B']);
    assert.equal(props.get('IB1XX_0_DC').label, 'Booster');
    assert.deepEqual(props.get('IB1XX_0_DC').value.options, ['None', 'A', 'B', 'AB', 'A (High Power)', 'B (High Power)',
      'A (High Power) + B (Normal Power)', 'A (Normal Power) + B (High Power)', 'AB (High Power)']);
    assert.equal(props.get('IB1XX_0_GAIN_A').label, 'A Gain (0.5 resolution, in dB)');
    assert.equal(props.get('IB1XX_0_GAIN_B').label, 'B Gain (0.5 resolution, in dB)');
  } finally { await t.close(); }
});

test('matf: the input voltage alarm settings say what they do', async () => {
  const t = await openWith({});
  try {
    const props = new Map(t.info.properties.map((p) => [p.id, p]));
    assert.equal(props.get('VIN_ALARM_ENABLE').label, 'Low input voltage alarm');
    assert.equal(props.get('VIN_ALARM_TH').label, 'Alarm when input voltage is below');
  } finally { await t.close(); }
});

test('matf: unit and board settings carry plain names and choices', async () => {
  const t = await openWith({ configured: [0, 0, 1, 1, 0, 0, 1, 1], detected: [0, 0, 1, 1, 0, 0, 1, 1] });
  try {
    const props = new Map(t.info.properties.map((p) => [p.id, p]));
    assert.equal(props.get('DPY_SCREENSAVER').label, 'Screensaver');
    assert.equal(props.get('DPY_TOUCHSCREEN_DISABLE').label, 'Disable touchscreen');
    assert.deepEqual(props.get('DPY_BACKLIGHT_MODE').value.options, ['Auto', 'Level 1', 'Level 2', 'Level 3', 'Level 4', 'Level 5']);
    assert.deepEqual(props.get('CONFIG_CONFIG').value.options, ['8:4', '2x4:2']);
    assert.deepEqual(props.get('SA_IN_SEL').value.options.slice(-2), ['Output 1-4', 'Output 1-8 (8:4) / 5-8 (2x4:2)']);
    assert.equal(props.get('IB1XX_0_VOLTAGE_A').label, 'A voltage');
    assert.equal(props.get('IB1XX_0_TEMPERATURE').label, 'Temperature');
    const links = [...props.values()].filter((p) => /LINK_ENABLE/.test(p.id)).map((p) => p.label);
    if (links.length) assert.deepEqual(links.slice(0, 2), ['Optical link A', 'Optical link B'], 'each side of an optical output is named');
  } finally { await t.close(); }
});

test('lines are filled out by width, not by character count', () => {
  assert.ok(textWidth('WWW') > textWidth('III') * 3, 'letters differ in width');
  const [a, b] = sameWidth(['III', 'WWW']);
  assert.equal(b, 'WWW');
  assert.ok(a.length > 3 && a.trimEnd() === 'III');
  assert.equal(filler(0), '');
  assert.equal(filler(49), '', 'less than a hair space is left alone');
});

// ---- alarms ------------------------------------------------------------------------------------------------

test('matf alarms: a state reply names its type once, a queue reply for each alarm; state byte is enabled, active, count', () => {
  const stamp = [0, 0, 0, 0];
  // type 5: code 1 index 0 active, counted once; code 4 index 1 not active, counted twice
  const state = Buffer.from([5, 1, 0, 1 | 2 | (1 << 2), ...stamp, 4, 1, 1 | (2 << 2), ...stamp]);
  assert.deepEqual(decodeAlarms(state, false), [
    { type: 5, code: 1, index: 0, enabled: true, active: true, count: 1 },
    { type: 5, code: 4, index: 1, enabled: true, active: false, count: 2 },
  ]);
  const queue = Buffer.from([6, 9, 0, 3, ...stamp, 1, 0, 0, 1 | (1 << 2), ...stamp]);
  assert.deepEqual(decodeAlarms(queue, true).map((a) => [a.type, a.code, a.index, a.active, a.count]), [[6, 9, 0, true, 0], [1, 0, 0, false, 1]]);
  assert.deepEqual(decodeAlarms(Buffer.alloc(0), true), []);
  assert.equal(alarmText({ addr: 4, type: 5, code: 4, index: 1, active: true }), 'Input 3: Optical link lost (B)');
  assert.equal(alarmText({ addr: 0, type: 6, code: 9, index: 0, active: false }), 'Main: AC-IN supply lost - no longer active');
  assert.equal(alarmText({ addr: 10, type: 9, code: 9, index: 0, active: true }), 'Output A: Alarm 9.9');
  assert.deepEqual([0, 1, 2, 9, 10, 11].map(alarmPlace), ['Main', 'Connection board', 'Input 1', 'Input 8', 'Output A', 'Output B']);
});

test('matf alarms: the status says whose errors are pending: bit 2 of the unit, bit 1 of a board', () => {
  const part = (id, flags, size) => { const b = Buffer.alloc(size); b.writeUInt16LE(flags, 0); return chunk(id, b); };
  const s = decodeMatfStatus(Buffer.concat([part(0, 4, 12), part(1, 1, 14), part(2, 2, 12), part(3, 0, 12), part(9, 3, 12)]));
  assert.deepEqual(s.errorsPending, [0, 2, 9]);
});

test('matf alarms: the addresses asked are the unit, the connection board when detected, the input slots configured for a board, the outputs with a board detected', () => {
  const cfg = (o) => ({ configured: [0, 0, 1, 1, 0, 0, 1, 1], detected: [0, 0, 1, 1, 0, 0, 1, 1], configuredOutput: [0, 0], detectedOutput: [0, 0], configuredConnection: 0, detectedConnection: 0, ...o });
  assert.deepEqual(matfAlarmAddresses(cfg({})), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  // an input slot is asked by what it is configured for (0, 1 or 3), whatever is detected in it
  assert.deepEqual(matfAlarmAddresses(cfg({ configured: [0, 2, 1, 3, -2, 7, 0, 0], detected: [1, 0, -2, -3, 0, 0, 0, 0] })), [0, 1, 2, 4, 5, 8, 9, 10, 11]);
  // an output is asked when a board type (0 or 1) is detected there
  assert.deepEqual(matfAlarmAddresses(cfg({ detectedOutput: [1, -2] })), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(matfAlarmAddresses(cfg({ detectedOutput: [-3, 2] })), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // the connection board only when it is detected
  assert.deepEqual(matfAlarmAddresses(cfg({ detectedConnection: -2 })), [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  // nothing known of the boards: the unit only
  assert.deepEqual(matfAlarmAddresses(null), [0]);
  assert.deepEqual(matfAlarmAddresses(decodeMatfConfig(Buffer.alloc(0))), [0]);
});

test('matf alarms: through the card, only the addresses the configuration names are asked', async () => {
  // slot 2 configured for no board, slot 4 configured optical with nothing detected, slot 8 not a board type
  const t = await openWith({ configured: [0, 2, 1, 1, 0, 0, 1, 7], detected: [0, 0, 1, -2, 0, 0, 1, 1], pending: [3, 5] });
  try {
    const asked = () => [...new Set(t.unit.log.filter((e) => e.group === 0x43 && e.cmd === 2).map((e) => e.dst))].sort((a, b) => a - b);
    assert.deepEqual(asked(), [0, 1, 2, 4, 5, 6, 7, 8, 10, 11]);
    // errors pending at an address that keeps no alarms (slot 2) are not followed up; at one that does (slot 4), they are
    await until(() => t.unit.log.some((e) => e.group === 0x43 && e.cmd === 3 && e.dst === 5));
    assert.ok(!t.unit.log.some((e) => e.group === 0x43 && e.cmd === 3 && e.dst === 3));
  } finally { await t.close(); }
});

test('matf: a unit that stops answering the status shows no readings, not its last ones', async () => {
  const unit = await matfUnit({ ledColours: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2] });
  const real = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  // the same link, except that the status request can be left unanswered
  let silent = false;
  const link = new Proxy(real, {
    get(target, prop) {
      if (prop !== 'netv21') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
      return (dst, group, cmd, ...rest) => (silent && group === 0 && cmd === 11 ? Promise.reject(new Error('did not answer')) : target.netv21(dst, group, cmd, ...rest));
    },
  });
  const state = {};
  const report = (k, v) => { for (const [n, x] of Object.entries(v?.channels ?? {})) state[k] = { ...state[k], [n]: x && typeof x === 'object' ? { ...state[k]?.[n], ...x } : x }; };
  const card = new MatfCard({ link, model: MODELS.find((x) => x.id === 'matf'), report });
  try {
    await real.connect();
    await card.open();
    await card.refresh();
    await card.pollStatus();
    const ch = () => state[KEY];
    assert.deepEqual([ch()[1].acLed, ch()[2].in1Led, ch()[5].links], ['green', 'green', 'OK']);
    assert.match(ch()[5].sideA, /^\d\.\d mW$/);
    silent = true;
    await assert.rejects(card.pollStatus(), /did not answer/);
    assert.deepEqual([ch()[1].acLed, ch()[1].dcLed, ch()[2].in1Led, ch()[5].sideA, ch()[5].sideB, ch()[5].links, ch()[5].overA], ['unknown', 'unknown', 'unknown', '-', '-', '-', null]);
    // and shows them again when it answers
    silent = false;
    await card.pollStatus();
    assert.deepEqual([ch()[1].acLed, ch()[2].in1Led, ch()[5].links], ['green', 'green', 'OK']);
  } finally {
    await card.close();
    real.close();
    await unit.close();
  }
});

test('matf: a unit that does not answer the configuration request is not opened', async () => {
  const silent = { netv21: async () => { throw new Error('did not answer'); } };
  const card = new MatfCard({ link: silent, model: MODELS.find((x) => x.id === 'matf'), report() {} });
  await assert.rejects(card.open(), /did not answer with its configuration/);
  await card.close();
});

/** The alarm reader on a fake unit, with what it reported merged. */
async function withAlarms(opts, fn) {
  const unit = await matfUnit(opts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 500, tries: 1 });
  const seen = {};
  const alarms = new MatfAlarms({ link, report: (k, v) => Object.assign(seen, v), unitKey: 'unit', addresses: () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], queueEveryMs: 0 });
  try {
    await link.connect();
    await fn({ unit, alarms, seen });
  } finally {
    link.close();
    await unit.close();
  }
}

test('matf alarms: every type is read at the unit and each board, and the alarms found are listed in words', async () => {
  const start = [
    { addr: 0, type: 6, code: 9, index: 0, active: true, count: 0 },
    { addr: 4, type: 5, code: 1, index: 1, active: false, count: 2 },
    { addr: 10, type: 7, code: 0, index: 0, active: false, count: 0 }, // not active, never counted: not listed
  ];
  await withAlarms({ alarms: start }, async ({ unit, alarms, seen }) => {
    await alarms.refresh();
    assert.equal(seen.alarmCount, 2);
    assert.equal(seen.alarmList, 'Main: AC-IN supply lost; Input 3: Optical link low (B) - no longer active');
    assert.equal(seen.alarmReset, false);
    const asked = unit.log.filter((e) => e.group === 0x43 && e.cmd === 2);
    assert.equal(asked.length, 12 * 8, 'eight types at each of twelve addresses');
    assert.deepEqual(asked.slice(0, 8).map((e) => [e.dst, e.payload[0]]), [0, 1, 2, 3, 4, 5, 6, 7].map((t) => [0, t]));
  });
});

test('matf alarms: with none, the list says so', async () => {
  await withAlarms({}, async ({ alarms, seen }) => {
    await alarms.refresh();
    assert.deepEqual([seen.alarmList, seen.alarmCount], ['None', 0]);
  });
});

test('matf alarms: an address whose errors are pending has its queue read', async () => {
  await withAlarms({}, async ({ unit, alarms, seen }) => {
    await alarms.refresh();
    unit.alarms.push({ addr: 3, type: 4, code: 1, index: 0, active: true, count: 1 });
    await alarms.readPending([3]);
    assert.equal(seen.alarmList, 'Input 2: DC Booster active but current too high (A)');
    assert.deepEqual(unit.log.filter((e) => e.group === 0x43 && e.cmd === 3).map((e) => e.dst), [3]);
  });
});

test('matf alarms: reset sends type, code and index of each alarm listed to its own address, then reads their types again', async () => {
  const start = [
    { addr: 4, type: 5, code: 1, index: 1, active: false, count: 2 },
    { addr: 0, type: 6, code: 9, index: 0, active: true, count: 3 },
  ];
  await withAlarms({ alarms: start }, async ({ unit, alarms, seen }) => {
    await alarms.refresh();
    assert.equal(seen.alarmCount, 2);
    await alarms.set({ propertyId: 'alarmReset', value: true });
    const resets = unit.log.filter((e) => e.group === 0x43 && e.cmd === 6).map((e) => [e.dst, [...e.payload]]);
    assert.deepEqual(resets, [[0, [6, 9, 0]], [4, [5, 1, 1]]]);
    // each type that held a reset alarm is read again at its address, after the resets
    const log = unit.log.filter((e) => e.group === 0x43);
    const lastReset = log.map((e) => e.cmd).lastIndexOf(6);
    assert.deepEqual(log.slice(lastReset + 1).filter((e) => e.cmd === 2).map((e) => [e.dst, e.payload[0]]), [[0, 6], [4, 5]]);
    // the list is then whatever the unit answers. What a real unit does with a reset is not known: this stand-in
    // drops an alarm that is no longer active and clears the count of an active one
    assert.equal(seen.alarmList, 'Main: AC-IN supply lost');
    assert.equal(seen.alarmReset, false);
    // switching the control off sends nothing
    const before = unit.log.length;
    await alarms.set({ propertyId: 'alarmReset', value: false });
    assert.equal(unit.log.length, before);
  });
});

test('matf alarms: the card offers the list and the reset, and resets through the adapter', async () => {
  const t = await openWith({ alarms: [{ addr: 2, type: 4, code: 0, index: 1, active: false, count: 1 }] });
  try {
    assert.ok(['alarmList', 'alarmCount', 'alarmReset'].every((id) => ids(t.info).includes(id)));
    assert.ok(t.info.propertyGroups.some((g) => g.id === 'alarms'));
    const unitState = {};
    const prev = t.a.onState;
    t.a.onState = (k, v) => { if (k === 'x.wisycom-rfof.unit') Object.assign(unitState, v); prev(k, v); };
    await t.a.setProperty({ propertyId: 'alarmReset', value: true });
    assert.deepEqual([unitState.alarmList, unitState.alarmCount], ['None', 0]);
  } finally { await t.close(); }
});
