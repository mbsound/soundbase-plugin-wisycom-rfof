// Powered antennas reached through the unit they are connected to.

import { PowerLineHost, busIdHex } from './host.js';
import { XfaDevice } from './xfa-device.js';

export { PowerLineHost, PowerLineDataList, PL_CMD, PLM, isAntennaType, hostInputName, describePlCode, busIdHex, hostTraits, replyTimeoutFor } from './host.js';
export { XfaDevice, decodeFiltersInfo, decodeGainInfo, decodeTunableInfo, decodeFilterTypeNames, decodeStatus, encodeName, decodeSerial, cleanName, nameProblem } from './xfa-device.js';

// the name takes eight characters of letters, digits, space, - and _
const NAME_RULE = { maxLength: 8, allowsSpaces: true, allowedChars: '^[0-9A-Za-z_ -]*$' };

const antenna = (id, name, table) => ({
  id, name, displayName: `Wisycom ${name}`, family: 'antenna', driver: 'xfa', ids: [], table, channels: [],
  channelName: { ...NAME_RULE },
  capabilities: { deviceProperties: true, name: true },
  traits: { channelCount: 1 },
});

export const MODELS = [
  antenna('bfa', 'BFA', 'bfa'),
  antenna('lfa', 'LFA', 'lfa'),
  antenna('adfa', 'ADFA', 'adfa'),
];

/** The antenna model whose name an antenna's ID reply gives, or null. */
export const antennaModelFor = (idName) => MODELS.find((m) => m.name === idName) ?? null;

export { HOST_PROTOCOLS as HOSTS } from './host.js';
import { HOST_PROTOCOLS as HOSTS, hostProtocolFor, hostInputName } from './host.js';

/**
 * The antennas a host lists, as discovery entries. Each listed antenna is asked what it is; one that does not
 * say, or is not a model of this plugin, is left out. Nothing is asked while the host scans its inputs.
 * @param {string} [hostIdName]  the name the host identified with, when known: a unit that is taken up as
 *   hostModel but does not itself carry antenna messages is not asked
 */
export async function listHostAntennas(link, hostModel, modelById, productId, hostIdName = undefined) {
  const protocol = HOSTS[hostModel.id];
  if (!protocol) return [];
  if (hostIdName !== undefined && hostProtocolFor(hostIdName) !== protocol) return [];
  const host = new PowerLineHost(link, { protocol, name: hostModel.id });
  try {
    const list = await host.list();
    if (!list.length || await host.scanning({ fresh: true }) !== false) return [];
    const out = [];
    for (const d of list) {
      const said = await host.identify(d.input, d.index);
      const named = said && antennaModelFor(said.name);
      const m = named && modelById(named.id);
      if (!m) continue;
      // a splitter's inputs are called 1A, 1B, 2A, 2B and a fiber link's A and B; elsewhere an input is its number and the side the antenna is on
      const input = hostInputName(hostModel.id, d.input);
      const where = typeof input === 'string' ? input : `${d.input}${d.side}`;
      out.push({ model: m, product: productId(m), busId: d.busId, input: d.input, side: d.side, where });
    }
    return out;
  } catch {
    return [];
  }
}

export { busIdHex as antennaIdOf };
