// Every product this plugin provides (the Wisycom RF over fiber devices, and the powered antennas on them), and how each maps onto SoundBase.
//
//   id        product model id (deviceTypeId = plugin:wisycom-rfof/<id>)
//   ids       names the unit reports in its ID reply
//   table     parameter table in driver/datalist/tables
//   channels  [{ name, frequency, index }] per SoundBase channel: the table keys
//             that carry the channel's name and tuned frequency (Hz), and the
//             array index the channel uses
//   status    status-block layout for meters (driver/status.js)
//   slots     a rack whose slot modules are reached on data port + slot number
//   traits    the manifest traits for the product

const rx = (n, name = 'RxName', frequency = 'TunedFreq') =>
  Array.from({ length: n }, (_, i) => ({ name, frequency, index: i }));

export const MODELS = [
  {
    id: 'matf', name: 'MATF', displayName: 'Wisycom MATF', family: 'matf', driver: 'matf',
    // ten cards: the outputs, the inputs, and one per input slot for an optical input board
    ids: ['MATF'], table: 'matf', channels: Array.from({ length: 10 }, (_, i) => ({ index: i + 1 })),
    capabilities: { deviceProperties: true, name: true, meters: true },
    traits: { isRackDevice: true, channelCount: 10 },
  },
  {
    id: 'bflx2', name: 'BFLx2', displayName: 'Wisycom BFLx2', family: 'bfl', driver: 'bflx2',
    // the PFL portable boxes are taken up as the fiber link inside them
    ids: ['BFLx2', 'BFLR2', 'BFLT2', 'PFL-x', 'PFL-T', 'PFL-R'], table: 'bflx2',
    // two fiber channels: named, but they carry no carrier of their own (the TX tuning is a filter setting)
    channels: rx(2, 'TR.NAME', null),
    capabilities: { deviceProperties: true, name: true },
    // on the card: an overview of both channels, then one card for each
    traits: { isRackDevice: true, channelCount: 3 },
  },
  ...[['bflt1', 'BFLT1'], ['bflr1', 'BFLR1']].map(([id, name]) => ({
    id, name, displayName: `Wisycom ${name}`, family: 'bfl1', driver: 'bfl1',
    // one fiber channel; the name takes twelve characters of letters, digits, space, - and _
    ids: [name],
    channelName: { maxLength: 12, allowsSpaces: true, allowedChars: '^[0-9A-Za-z_ -]*$' },
    capabilities: { deviceProperties: true, name: true },
    traits: { channelCount: 1 },
  })),
];

import { MODELS as MFL_MODELS } from './netv2/mfl/index.js';
import { MODELS as ANTENNA_MODELS } from './powerline/index.js';
MODELS.push(...MFL_MODELS, ...ANTENNA_MODELS);

export const FAMILY_NAMES = {
  antenna: 'Powered antennas', mfl: 'MFL fiber links', bfl: 'BFL fiber links', bfl1: 'BFL Bluetooth fiber links', matf: 'MATF fiber matrix',
};

export const PLUGIN_ID = 'wisycom-rfof';
export const productId = (m) => `plugin:${PLUGIN_ID}/${m.id}`;

/** SoundBase channel count of a model (table models list their channels, driver models give a number). */
export const channelCountOf = (m) => m.traits?.channelCount ?? (Array.isArray(m.channels) ? m.channels.length : m.channels ?? 0);

const byIdName = new Map();
for (const m of MODELS) for (const n of m.ids) byIdName.set(n, m);

/**
 * The model a unit's ID reply names, or null. The name has to be one of a model's `ids` exactly, letter case
 * included; any other name that starts with MFL is an MFL.
 */
export function modelFromIdName(name) {
  const n = String(name ?? '');
  return byIdName.get(n) ?? (n.startsWith('MFL') ? MODELS.find((m) => m.id === 'mfl') ?? null : null);
}

export const modelById = (id) => MODELS.find((m) => m.id === id) ?? null;
export const modelByProduct = (product) => MODELS.find((m) => productId(m) === product) ?? null;

// What a unit's network module calls its product (in the reply to a discovery request), and the model that is.
// A unit is taken up only when its product is one of these: other units belong to other software.
const NET_PRODUCTS = { 'MFL': 'mfl', 'MFLC': 'mflc', 'MATF': 'matf', 'BFLx2': 'bflx2', 'BFLT2': 'bflx2', 'BFLR2': 'bflx2',
  // a PFL portable box announces its own name: it is taken up as a BFLx2
  'PFL-x': 'bflx2', 'PFL-T': 'bflx2', 'PFL-R': 'bflx2' };

/** The model a network module's product name stands for (the exact name, letter case included), or null when it is not one of this plugin's. */
export const netModelFor = (product) => MODELS.find((m) => m.id === NET_PRODUCTS[String(product ?? '')]) ?? null;
