// The MFL / MFLC as five channels: an overview of the four card slots, then the cards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../driver/link.js';
import { MODELS } from '../driver/models.js';
import { deviceClassFor } from '../driver/families.js';
import { MflOverview, MFL_CHANNELS } from '../driver/netv2/mfl/index.js';
import { startMflFake } from '../driver/fake/mfl-fake.js';

const SETTINGS = 'x.wisycom-rfof.settings';
const model = (id) => MODELS.find((m) => m.id === id);

async function boot(opts = {}, id = opts.variant ?? 'mfl') {
  const unit = await startMflFake(opts);
  const link = new Link({ host: '127.0.0.1', port: unit.port, timeoutMs: 400, tries: 1 });
  await link.connect();
  const state = {}; // key -> channel -> merged value
  const report = (key, value) => {
    if (!value?.channels) { state[key] = { ...(state[key] ?? {}), ...(value && typeof value === 'object' ? value : { value }) }; return; }
    state[key] ??= {};
    for (const [n, v] of Object.entries(value.channels)) {
      state[key][n] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(state[key][n] ?? {}), ...v } : v;
    }
  };
  const dev = new MflOverview({ link, model: model(id), report, saveDelayMs: 40 });
  await dev.open();
  return { unit, link, dev, state, done: async () => { await dev.close(); link.close(); await unit.close(); } };
}

test('mfl: the product is the overview driver, with five channels', () => {
  assert.equal(deviceClassFor(model('mfl')), MflOverview);
  assert.equal(deviceClassFor(model('mflc')), MflOverview);
  assert.equal(MFL_CHANNELS, 5);
});

test('mfl: channel 1 is the overview, channels 2 to 5 are the cards in slots 1 to 4', async () => {
  const t = await boot({ slots: ['RX', 'TX', null, 'TX'] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    const s = t.state[SETTINGS];
    assert.deepEqual([s[1].card, s[1].bars], ['overview', 'overview']);
    assert.deepEqual([s[1].slot1, s[1].slot2, s[1].slot3, s[1].slot4], ['RX', 'TX', 'Empty', 'TX'], 'what each slot holds');
    assert.equal(s[1].anyErrors, false);
    assert.equal(s[1].config, 'RT-T', 'the make-up of the unit, a letter per slot');
    assert.match(s[1].opt1, /^1: -?\d/, 'a receive card: its optical power');
    assert.deepEqual([s[1].opt2, s[1].opt3, s[1].opt4], ['2: TX', '3: -', '4: TX'], 'a transmit card reports none, an empty slot nothing');
    assert.equal(s[1].opt1, `1: ${t.state.meters[2].opticalPower}`, 'the same value the card reports');
    assert.equal(s[2].optText, `Opt ${t.state.meters[2].opticalPower}`, 'the receive card names its reading');
    assert.equal(s[3].optText ?? null, null, 'a transmit card has no optical reading');
    assert.equal(typeof s[3].boosterAvailable, 'boolean');
    for (const n of [2, 3, 5]) assert.deepEqual([s[n].card, s[n].bars], ['module', 'module'], `channel ${n} is a card`);
    assert.deepEqual([s[2].cardType, s[3].cardType, s[5].cardType], ['RX', 'TX', 'TX'], 'slot n is channel n + 1');
    assert.equal(t.state.channelName[1], 'MFL RF');
    // the overview bars are the cards' own RF levels
    const m = t.state.meters;
    for (const [slot, channel] of [[1, 2], [2, 3], [4, 5]]) {
      assert.equal(typeof m[channel].af, 'number');
      assert.equal(m[1][`slot${slot}`], m[channel].af, `slot ${slot} bar is card channel ${channel}'s level`);
    }
    assert.ok(!('slot3' in m[1]), 'an empty slot has no bar value');
  } finally { await t.done(); }
});

test('mfl: card settings sit on the card channels, and the overview has none', async () => {
  const t = await boot({ slots: ['RX', 'TX', 'RX', 'TX'] });
  try {
    await t.dev.refresh();
    const channel = t.dev.properties().filter((p) => p.scope === 'channel');
    assert.ok(channel.length > 0);
    assert.ok(channel.every((p) => p.channelIndex >= 2 && p.channelIndex <= 5), 'every card setting names a card channel');
    assert.deepEqual([...new Set(channel.filter((p) => p.id === 'channelName').map((p) => p.channelIndex))].sort(), [2, 3, 4, 5]);
    await assert.rejects(t.dev.set({ propertyId: 'on', channelIndex: 1, value: false }), (e) => e.status === 400 && /overview/i.test(e.message));
    // a write on channel 3 reaches the card in slot 2
    await t.dev.set({ propertyId: 'channelName', channelIndex: 3, value: 'TX TWO' });
    assert.equal(t.state.channelName[3], 'TX TWO');
    assert.equal(t.state.channelName[1], 'MFL RF', 'the overview keeps its own title');
    // device settings pass straight through
    assert.ok(t.dev.properties().some((p) => p.scope === 'device'));
    assert.equal(typeof t.dev.identity, 'function');
  } finally { await t.done(); }
});

test('mfl: the overview error light follows any card or the chassis holding an error', async () => {
  const t = await boot({ slots: ['RX', 'TX', 'RX', 'TX'] });
  try {
    await t.dev.refresh();
    assert.equal(t.state[SETTINGS][1].anyErrors, false);
    t.dev.take(SETTINGS, { channels: { 2: { hasErrors: true } } });
    assert.equal(t.state[SETTINGS][1].anyErrors, true, 'a card in error');
    t.dev.take(SETTINGS, { channels: { 2: { hasErrors: false } } });
    assert.equal(t.state[SETTINGS][1].anyErrors, false);
    t.dev.take('x.wisycom-rfof.unit', { errors: '[0C] - Power supply alarm.' });
    assert.equal(t.state[SETTINGS][1].anyErrors, true, 'the chassis in error');
  } finally { await t.done(); }
});

test('mfl: a setting is listed once per card channel, a card\'s own form of it in place of the common one', async () => {
  const t = await boot({ slots: ['TX', 'TX', 'RX', 'TX'] });
  try {
    // cards with their own gain limits and their own list of filters
    t.unit.card(1).gainRange = { nominalMin: -6, nominalMax: 12, realMin: -8, realMax: 14 };
    t.unit.card(3).fixedFilters = [{ code: 4, min: 470, max: 530 }];
    await t.dev.refresh();
    const channel = t.dev.properties().filter((p) => p.scope === 'channel');
    const seen = new Map();
    for (const p of channel) seen.set(`${p.id}/${p.channelIndex}`, (seen.get(`${p.id}/${p.channelIndex}`) ?? 0) + 1);
    assert.deepEqual([...seen].filter(([, n]) => n > 1), [], 'no setting twice on one channel');
    const gain = (n) => channel.filter((p) => p.id === 'gain' && p.channelIndex === n).map((p) => [p.value.min, p.value.max]);
    assert.deepEqual(gain(2), [[-10, 20]]);
    assert.deepEqual(gain(3), [[-6, 12]], 'slot 2 has its own limits, and only those');
    const filter = (n) => channel.filter((p) => p.id === 'filter' && p.channelIndex === n).map((p) => p.value.options);
    assert.equal(filter(5).length, 1);
    assert.ok(filter(5)[0].includes('470 - 530 MHz'));
    assert.ok(!filter(2)[0].includes('470 - 530 MHz'));
  } finally { await t.done(); }
});

test('mfl: a slot that is emptied leaves no reading, level or error on the overview', async () => {
  const t = await boot({ slots: ['RX', 'TX', null, null] });
  try {
    await t.dev.refresh();
    await t.dev.pollStatus();
    assert.match(t.state[SETTINGS][1].opt1, /^1: -?\d/);
    assert.equal(typeof t.state.meters[1].slot1, 'number');
    t.dev.take(SETTINGS, { channels: { 1: { hasErrors: true } } });
    assert.equal(t.state[SETTINGS][1].anyErrors, true);
    t.unit.setSlot(0, null);
    await t.dev.refresh();
    const s = t.state[SETTINGS];
    assert.deepEqual([s[1].slot1, s[1].opt1, s[1].config, s[1].anyErrors], ['Empty', '1: -', '-T--', false]);
    assert.deepEqual([s[2].cardType, s[2].optText, s[2].hasErrors, s[2].boosterAvailable], ['Empty', null, false, false]);
    // the overview's bars carry the slots that hold a card
    let frame = null;
    const out = t.dev.out;
    t.dev.out = (key, value) => { if (key === 'meters') frame = value; out(key, value); };
    await t.dev.pollStatus();
    assert.ok(frame && !('slot1' in frame.channels[1]) && 'slot2' in frame.channels[1]);
    // a transmit card in the slot of a receive card has no optical reading
    t.unit.setSlot(0, 'TX');
    await t.dev.refresh();
    assert.deepEqual([t.state[SETTINGS][1].opt1, t.state[SETTINGS][2].optText], ['1: TX', null]);
  } finally { await t.done(); }
});
