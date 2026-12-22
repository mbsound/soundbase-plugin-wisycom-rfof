// Powered antennas reached through the unit they are connected to.

import { PowerLineHost, busIdHex } from './host.js';
import { XfaDevice } from './xfa-device.js';

export { PowerLineHost, PowerLineDataList, PL_CMD, PLM, PL_TYPES, busIdHex, hostTraits, replyTimeoutFor } from './host.js';
export { XfaDevice, decodeFiltersInfo, decodeGainInfo, decodeTunableInfo, decodeFilterTypeNames, decodeStatus, encodeName, decodeSerial, cleanName } from './xfa-device.js';

const antenna = (id, name, table) => ({
  id, name, displayName: `Wisycom ${name}`, family: 'antenna', driver: 'xfa', ids: [], table, channels: [],
  capabilities: { deviceProperties: true, name: true },
  traits: { channelCount: 1 },
});

export const MODELS = [
  antenna('bfa', 'BFA', 'bfa'),
  antenna('lfa', 'LFA', 'lfa'),
  antenna('adfa', 'ADFA', 'adfa'),
];

export { HOST_PROTOCOLS as HOSTS } from './host.js';
import { HOST_PROTOCOLS as HOSTS } from './host.js';

const SPL_INPUT_NAMES = ['1A', '1B', '2A', '2B'];
const BFL_INPUT_NAMES = ['A', 'B'];

/** The antennas a host lists, as discovery entries. */
export async function listHostAntennas(link, hostModel, modelById, productId) {
  const protocol = HOSTS[hostModel.id];
  if (!protocol) return [];
  const list = await new PowerLineHost(link, { protocol, name: hostModel.id }).list().catch(() => []);
  return list.map((d) => {
    const m = d.model && modelById(d.model);
    // a splitter's inputs are called 1A, 1B, 2A, 2B and a fiber link's A and B; elsewhere an input is its number and the side the antenna is on
    const where = /^spl/.test(hostModel.id) ? SPL_INPUT_NAMES[d.input - 1] ?? String(d.input)
      : hostModel.id === 'bflx2' ? BFL_INPUT_NAMES[d.input - 1] ?? String(d.input) : `${d.input}${d.side}`;
    return m && { model: m, product: productId(m), busId: d.busId, input: d.input, side: d.side, where };
  }).filter(Boolean);
}

export { busIdHex as antennaIdOf };
