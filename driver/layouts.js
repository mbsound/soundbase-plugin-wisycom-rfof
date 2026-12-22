// How each product's channel is drawn.
//
// SoundBase draws a plugin card as two halves side by side: the meters (LED columns, each
// with a caption underneath) and a column of status cells. The captions and cell labels are
// single lines that do not wrap or shorten, so anything wider than its slot spills over its
// neighbour, and the cells stack vertically so more than four overflow the card's height.
// Hence, in every layout below:
//   meter captions   at most 3 characters
//   status lights    at most 5 characters when the card has meters (12 when it has none)
//   readings         label at most 8 characters, unit at most 3
//   status cells     at most 4 on the card; the rest go to `region: 'detail'` (list view)
// `__tests__/layout-limits.test.js` holds every product to these.

const SETTINGS = 'x.wisycom-rfof.settings';

const meter = (bind, metric, label) => ({ type: 'meter', bind: `meters.${bind}`, metric, label });
const light = (bind, label, tone, extra = {}) => ({ type: 'indicator', bind: `meters.${bind}`, label, ...(tone ? { tone } : {}), ...extra });
const value = (bind, label, extra = {}) => ({ type: 'value', bind: `meters.${bind}`, label, ...extra });
// The battery sits at the left of the footer with the word "Battery" to its right. A lone battery node
// is stretched across the row with its label in front, so the label is a separate text node.
const battery = () => [
  { type: 'battery', bind: 'battery', region: 'footer' },
  { type: 'text', text: 'Battery', region: 'footer' },
];
const setting = (bind, label, extra = {}) => ({ type: 'value', bind: `${SETTINGS}.${bind}`, label, ...extra });
const detail = (node) => ({ ...node, region: 'detail' });
const flag = (bind, label, tone) => ({ type: 'indicator', bind: `${SETTINGS}.${bind}`, label, ...(tone ? { tone } : {}) });

/** Receivers: RF A/B, link quality where reported, deviation, antenna and lock lights, transmitter battery. */
function receiver({ quality = false, deviation = 'Dev', overLight = true, retune = false } = {}) {
  return {
    channel: [
      meter('rf1', 'RF_LEVEL', 'RFA'),
      meter('rf2', 'RF_LEVEL', 'RFB'),
      ...(quality ? [meter('lqi', 'QUALITY', 'LQ')] : []),
      meter('af', 'AUDIO_LEVEL', deviation),
      ...(overLight ? [light('afPeak', 'Over', 'destructive')] : []),
      light('div1', 'A', 'success'),
      light('div2', 'B', 'success'),
      light('pllLocked', 'PLL', 'success'),
      ...battery(),
      // receivers that tune from their channel memory: which channel a retune would overwrite
      ...(retune ? [detail(setting('retuneTarget', 'Retune', { format: 'text' }))] : []),
    ],
  };
}

const LAYOUTS = {
  // stereo IEM / IFB transmitters
  mtk: {
    channel: [
      meter('af', 'AUDIO_LEVEL', 'L'),
      meter('afR', 'AUDIO_LEVEL_RIGHT', 'R'),
      light('afPeak', 'Clip', 'destructive'),
      light('overDeviation', 'Over', 'warning'),
      light('txOn', 'RF', 'success'),
      light('pllLocked', 'PLL', 'success'),
      detail(value('forwardPowerMw', 'Fwd', { unit: 'mW', format: 'number', precision: 0 })),
      detail(value('swr', 'SWR', { format: 'number', precision: 2 })),
    ],
  },
  // RF power amplifier (no meters: the cells have the whole card)
  mpa: {
    channel: [
      light('txOn', 'RF on', 'success'),
      light('outputProtection', 'Protection', 'destructive'),
      value('powerMw', 'Power', { unit: 'mW', format: 'number', precision: 0 }),
      value('swr', 'SWR', { format: 'number', precision: 2 }),
      detail(value('forwardPowerMw', 'Fwd', { unit: 'mW', format: 'number', precision: 0 })),
      detail(value('reflectedPowerMw', 'Refl', { unit: 'mW', format: 'number', precision: 0 })),
    ],
  },
  // fiber link cards: the card's RF level on the level meter. An MFLC receiver's link alarm lights take their
  // colour from the chassis's red alarm light (the setting `alarmRed`: true / false there, null on every other card)
  mfl: {
    channel: (() => {
      const alarm = (bind, label, extra = {}) => [[true, 'destructive'], [false, 'warning']].map(([red, tone]) => ({
        ...flag(bind, label, tone), visibleWhen: { bind: `${SETTINGS}.alarmRed`, equals: red }, ...extra,
      }));
      // the first channel is the overview: the RF level of each card slot, what each slot holds, and an error light;
      // the others are the cards. `bars` and `card` say which a channel is.
      const module = { visibleWhen: { bind: `${SETTINGS}.card`, equals: 'module' } };
      const overview = { visibleWhen: { bind: `${SETTINGS}.card`, equals: 'overview' } };
      return [
        ...[1, 2, 3, 4].map((n) => ({ ...meter(`slot${n}`, 'AUDIO_LEVEL', String(n)), visibleWhen: { bind: `${SETTINGS}.bars`, equals: 'overview' } })),
        // the unit's make-up, then each slot's optical power line
        { ...setting('config', 'Config', { format: 'text' }), ...overview },
        ...[1, 2, 3, 4].map((n) => ({ ...setting(`opt${n}`, String(n), { format: 'text' }), ...overview })),
        { ...flag('anyErrors', 'Err', 'destructive'), ...overview },
        { ...meter('af', 'AUDIO_LEVEL', 'RF'), visibleWhen: { bind: `${SETTINGS}.bars`, equals: 'module' } },
        { ...light('afPeak', 'Over', 'destructive'), ...module },
        { ...light('rfPowerOn', 'On', 'success'), ...module },
        // the mode a fitted card works in (ANT, IFB, ...)
        { ...setting('mode', 'Mode', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.cardType`, in: ['RX', 'TX'] } },
        { ...setting('optText', 'Opt', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.cardType`, equals: 'RX' } },
        // a transmit card in ANT mode: what it passes (the tunable filter's band as tuned, or the selected filter), in the
        // full-width strip under the card where the whole range fits
        { ...setting('band', 'Band', { format: 'text' }), region: 'footer', visibleWhen: { bind: `${SETTINGS}.bandShown`, equals: true } },
        // a receive card feeding an amplifier: what a PAW amplifier puts out at the card's gain
        { ...setting('pawText', 'PAW', { format: 'text' }), region: 'footer', visibleWhen: { bind: `${SETTINGS}.pawShown`, equals: true } },
        // a card whose booster can be switched now shows it: lit while it is on
        { ...flag('booster', 'Boost', 'success'), visibleWhen: { bind: `${SETTINGS}.boosterAvailable`, equals: true } },
        ...alarm('opticalPowerLost', 'Lost'),
        { ...flag('hasErrors', 'Err', 'destructive'), ...module },
        detail({ ...value('rfLevel', 'RF', { format: 'number', precision: 2 }), ...module }),
        ...alarm('opticalPowerLow', 'Low', { region: 'detail' }),
        ...alarm('opticalPowerHigh', 'High', { region: 'detail' }),
      ];
    })(),
  },
  // transmitters that report only whether they are on air
  tx: { channel: [light('txOn', 'Tx on', 'success')] },
  // RPU500: channel 1 is its transmitter, channel 2 its receiver
  rpu: {
    channel: [
      { ...light('txOn', 'Tx on', 'success'), visibleWhen: { bind: `${SETTINGS}.role`, equals: 'iem' } },
      { ...meter('rf1', 'RF_LEVEL', 'RF'), visibleWhen: { bind: `${SETTINGS}.role`, equals: 'rx' } },
      { ...meter('lqi', 'QUALITY', 'LQ'), visibleWhen: { bind: `${SETTINGS}.role`, equals: 'rx' } },
    ],
  },
  // receivers with no live status: what they are tuned to
  memory: {
    channel: [
      setting('group', 'Group', { format: 'integer' }),
      setting('memoryChannel', 'Channel', { format: 'integer' }),
    ],
  },
  // charger: one channel per slot (no meters)
  lbc: {
    channel: [
      setting('docked', 'Docked', { format: 'text' }),
      flag('charging', 'Charging', 'info'),
      flag('charged', 'Charged', 'success'),
      flag('fault', 'Fault', 'destructive'),
      detail(setting('chargeState', 'State', { format: 'text' })),
      detail(setting('voltage', 'Volts', { unit: 'V', format: 'number', precision: 2 })),
      ...battery(),
    ],
  },
  // powered antenna: one channel (no meters)
  antenna: {
    channel: [
      setting('gain', 'Gain', { format: 'text' }),
      setting('filter', 'Filter', { format: 'text' }),
      flag('alarmDcIn', 'DC in', 'destructive'),
      detail(setting('supply', 'Supply', { unit: 'V', format: 'number', precision: 1 })),
      detail(setting('statusLed', 'LED', { format: 'text' })),
    ],
  },
};

// the colours of an input's status LED, and the tone each is drawn in
/**
 * The MATF: ten cards, told apart by the channel's `card` setting. The outputs card has the A and B output level bars
 * (three steps, as the unit shows them; two pairs in 2 x 4 -> 2) with the matrix setting, supplies and temperature;
 * the inputs card a line per input slot; and each optical card the A and B optical receive power of the board in
 * that slot, with each side's reading and state and the wavelengths, or what the slot holds when it is not optical.
 */
function matf() {
  const card = (name) => ({ visibleWhen: { bind: `${SETTINGS}.card`, equals: name } });
  const bars = (n) => ({ visibleWhen: { bind: `${SETTINGS}.bars`, equals: n } });
  // three LEDs per bar, as the unit's own output level shows (0 = all off, 3 = all lit)
  const steps = { min: 0, max: 3, steps: 3 };
  const optical = { min: -15.2288, max: 10, ticks: [-15, -10, -5, 0, 5, 10] };
  // a light that shows the colour the unit reports: one node for each colour that has a tone, the unit's colour
  // names in the bound setting; a colour with no tone is written out as text, and an unlit light is neutral
  const colours = (bind, label, lit, text, off, labelFrom) => [
    ...lit.map(([colour, tone]) => ({
      type: 'indicator', bind: `${SETTINGS}.${bind}`, label, ...(labelFrom ? { labelFrom: { bind: `${SETTINGS}.${labelFrom}` } } : {}), tone,
      // lit by the colour name it stands for
      on: colour,
      visibleWhen: { bind: `${SETTINGS}.${bind}`, equals: colour },
    })),
    {
      type: 'indicator', bind: `${SETTINGS}.${bind}`, label, ...(labelFrom ? { labelFrom: { bind: `${SETTINGS}.${labelFrom}` } } : {}), tone: 'neutral', on: 'never',
      visibleWhen: { bind: `${SETTINGS}.${bind}`, in: off },
    },
    ...(text.length ? [{
      type: 'value', bind: `${SETTINGS}.${bind}`, label, format: 'text', ...(labelFrom ? { labelFrom: { bind: `${SETTINGS}.${labelFrom}` } } : {}),
      visibleWhen: { bind: `${SETTINGS}.${bind}`, in: text },
    }] : []),
  ];
  const supply = (bind, label) => colours(bind, label, [['red', 'destructive'], ['green', 'success'], ['blue', 'info'], ['orange', 'warning']], ['white'], ['off', 'unknown']);
  return {
    channel: [
      { ...meter('outA', 'AUDIO_LEVEL', 'A'), scale: steps, ...bars('AB') },
      { ...meter('outB', 'AUDIO_LEVEL', 'B'), scale: steps, ...bars('AB') },
      ...[['out1A', '1A'], ['out1B', '1B'], ['out2A', '2A'], ['out2B', '2B']].map(([b, l]) => ({ ...meter(b, 'AUDIO_LEVEL', l), scale: steps, ...bars('split') })),
      { ...meter('optA', 'AUDIO_LEVEL', 'A'), scale: optical, ...bars('opt') },
      { ...meter('optB', 'AUDIO_LEVEL', 'B'), scale: optical, ...bars('opt') },
      { ...setting('matrix', 'Mode', { format: 'text' }), ...card('out') },
      ...supply('acLed', 'AC'),
      ...supply('dcLed', 'DC'),
      { ...setting('temperature', 'T', { unit: '°C', format: 'number', precision: 0 }), ...card('out') },
      // each input's light is the colour the unit reports for it; the two dimmed colours are drawn unlit
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => colours(`in${n}Led`, `In ${n}`, [['red', 'destructive'], ['green', 'success'], ['blue', 'info']], [], ['off', 'off green', 'off blue', 'unknown'], `in${n}Text`)),
      { ...setting('label', 'Input', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.fitted`, equals: true } },
      { ...setting('sideA', 'A', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.fitted`, equals: true } },
      { ...setting('sideB', 'B', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.fitted`, equals: true } },
      { ...setting('links', 'Link', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.fitted`, equals: true } },
      // the full-width row under the card: the wavelengths of an optical board, the unit's configuration on the first card
      { ...setting('wavelength', 'nm', { format: 'text' }), region: 'footer', visibleWhen: { bind: `${SETTINGS}.fitted`, equals: true } },
      { ...setting('config', 'Config', { format: 'text' }), region: 'footer', ...card('out') },
      { ...setting('slot', 'Slot', { format: 'text' }), visibleWhen: { bind: `${SETTINGS}.fitted`, equals: false } },
    ],
  };
}


/**
 * The BFLx2. Its first card is the overview: a bar for each channel (RF level of a transmitting unit, optical
 * power of a receiving one), what the unit does, each channel's optical power and whether an error is held.
 * A transmitting channel's card has its RF bar, mode, gain (in ANT mode), overload, the configured link power
 * and, in the strip below, the RF band; a receiving one its optical power bar, mode, gain, optical power, peak
 * light and, in the strip below in IFB mode, what it feeds an IFB amplifier; either shows its booster when that can
 * be switched; a channel the unit does not have says so. The `card` and `bars` settings tell them apart.
 */
function bflx2() {
  const card = (name) => ({ visibleWhen: { bind: `${SETTINGS}.card`, equals: name } });
  const bars = (name) => ({ visibleWhen: { bind: `${SETTINGS}.bars`, equals: name } });
  const both = { visibleWhen: { bind: `${SETTINGS}.card`, in: ['tx', 'rx'] } };
  const rf = { min: -15, max: 10, ticks: [-15, -10, -5, 0, 5, 10] };
  const optical = { min: -15.2288, max: 10, ticks: [-15, -10, -5, 0, 5, 10] };
  return {
    channel: [
      ...[1, 2].map((n) => ({ ...meter(`level${n}`, 'AUDIO_LEVEL', String(n)), scale: rf, ...bars('all-tx') })),
      ...[1, 2].map((n) => ({ ...meter(`level${n}`, 'AUDIO_LEVEL', String(n)), scale: optical, ...bars('all-rx') })),
      { ...setting('kindText', 'Unit', { format: 'text' }), ...card('overview') },
      ...[1, 2].map((n) => ({ ...setting(`line${n}`, String(n), { format: 'text' }), ...card('overview') })),
      // each channel's booster, on the overview only while that channel can switch it (a light's label is at
      // most five characters beside meters)
      ...[1, 2].map((n) => ({ ...flag(`boost${n}`, `Bst ${n}`, 'success'), visibleWhen: { bind: `${SETTINGS}.boostShown${n}`, equals: true } })),
      { ...flag('anyErrors', 'Err', 'destructive'), ...card('overview') },
      { ...meter('level', 'AUDIO_LEVEL', 'RF'), scale: rf, ...bars('tx') },
      { ...meter('level', 'AUDIO_LEVEL', 'Opt'), scale: optical, ...bars('rx') },
      { ...setting('TR_MODE', 'Mode', { format: 'text' }), ...both },
      { ...setting('gain', 'Gain', { format: 'text' }), ...both },
      { ...flag('over', 'Over', 'destructive'), ...card('tx') },
      { ...setting('opt', 'Opt', { format: 'text' }), ...both },
      { ...setting('band', 'Band', { format: 'text' }), region: 'footer', ...card('tx') },
      { ...flag('peak', 'Peak', 'destructive'), ...card('rx') },
      // a channel whose booster can be switched in its present mode shows it: lit while it is on
      { ...flag('boost', 'Boost', 'success'), visibleWhen: { bind: `${SETTINGS}.boostShown`, equals: true } },
      { ...flag('err', 'Err', 'destructive'), ...both },
      // a receiving channel in IFB mode: what it feeds an IFB amplifier, or the amplifier's output
      { ...setting('amp', 'IFB', { format: 'text' }), region: 'footer', visibleWhen: { bind: `${SETTINGS}.ampShown`, equals: true } },
      { ...setting('state', 'Channel', { format: 'text' }), ...card('none') },
      detail({ ...setting('rf', 'RF', { unit: 'dB', format: 'number', precision: 1 }), ...card('tx') }),
    ],
  };
}

/**
 * The BFLT1 and BFLR1: the link and boost lights (red for a fault, green when on, unlit when off), the RF mode,
 * the gain (in ANT mode), the optical power and the supply voltage; a transmitter also shows, in the strip below,
 * the band it passes: the filter in use, or the range a tunable filter is tuned to.
 */
function bfl1(transmitter) {
  const led = (bind, label) => [
    ...[['red', 'destructive'], ['green', 'success']].map(([colour, tone]) => ({
      type: 'indicator', bind: `${SETTINGS}.${bind}`, label, tone, on: colour, visibleWhen: { bind: `${SETTINGS}.${bind}`, equals: colour },
    })),
    { type: 'indicator', bind: `${SETTINGS}.${bind}`, label, tone: 'neutral', on: 'never', visibleWhen: { bind: `${SETTINGS}.${bind}`, equals: 'off' } },
  ];
  return {
    channel: [
      ...led('linkLed', 'Link'),
      ...led('boostLed', 'Boost'),
      setting('mode', 'Mode', { format: 'text' }),
      setting('gain', 'Gain', { unit: 'dB', format: 'text' }),
      // a transmitter: the band it passes (a tunable filter's range as tuned), in the full-width strip below
      ...(transmitter ? [{ ...setting('band', 'Band', { format: 'text' }), region: 'footer' }] : []),
      setting('opt', 'Opt', { unit: 'mW', format: 'number', precision: 2 }),
      detail(setting('volts', 'Voltage', { unit: 'V', format: 'number', precision: 1 })),
    ],
  };
}

export function layoutFor(model) {
  if (!model.traits?.channelCount) return undefined;
  switch (model.driver) {
    case 'mtk': return LAYOUTS.mtk;
    case 'mpa': return LAYOUTS.mpa;
    case 'mfl': return LAYOUTS.mfl;
    case 'matf': return matf();
    case 'bflx2': return bflx2();
    case 'bfl1': return bfl1(model.id === 'bflt1');
    case 'lbc': return LAYOUTS.lbc;
    case 'xfa':
      return model.id === 'bfa'
        ? { channel: [...LAYOUTS.antenna.channel, flag('alarmDcOut', 'DC out', 'destructive'), detail(flag('boost', 'Boost', 'info'))] }
        : LAYOUTS.antenna;
    case 'mpr':
      // the MPR30 IEM / IFB receivers report no live status
      if (model.id === 'mpr30iem' || model.id === 'mpr30ifb') return LAYOUTS.memory;
      // the MPR50 in-ear receivers report their own battery and a plain level bar, with no over-deviation light
      if (model.id === 'mpr50iem' || model.id === 'mpr50ifb') return receiver({ overLight: false, deviation: 'Aud' });
      return receiver();
    case 'mcr42':
    case 'mrk9x0':
    case 'mrk920':
      return receiver();
    default:
      break;
  }
  if (model.status === 'rx14' || model.status === 'mpr') return receiver({ quality: true, retune: !!model.tuningConfig });
  if (model.status === 'rpu') return LAYOUTS.rpu;
  if (model.status === 'tx') return LAYOUTS.tx;
  return undefined;
}
