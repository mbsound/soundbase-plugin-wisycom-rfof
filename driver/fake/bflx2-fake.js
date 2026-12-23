// A stand-in BFLx2 fiber link for tests and the simulator: answers the table, a five-byte version, the
// configuration (kind, channels, filters, link powers) and the extended status.
//
//   const unit = await bflx2Unit({ kind: 1 });
//   unit.state.rf = [-3.5, 2];      // what the status reports for each channel
//   unit.state.overload = [false, true];
//   unit.state.unitFlags = 8 | 4;   // the unit's own status flags: 1 boot failed, 2 events pending, 4 errors pending, 8 start-up done
//   unit.log                        // every request: { dst, group, cmd, payload }

import { startFakeUnit } from './fake-unit.js';

const FILTERS = [
  // flags: 1 valid, 2 visible, 4 tunable, 8 SAW, 16 IFB
  { flags: 3, min: 470, max: 550 },
  { flags: 3, min: 550, max: 630 },
  { flags: 1, min: 630, max: 710 }, // valid but not visible
  { flags: 7, min: 470, max: 790 }, // tunable
  { flags: 7, min: 500, max: 700 }, // a second tunable one
];
const IFB = { flags: 17, min: 606, max: 614 };

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const filter = (f) => Buffer.concat([Buffer.from([f.flags]), u16(f.min), u16(f.max)]);

/**
 * The configuration reply for a unit of `kind` (1 transmits, 2 receives) with `channels` channels. `perChannel`
 * gives a channel its own `filters`, `ifb` or `powersUw` in place of the ones every channel gets.
 */
export function bflx2Config({ kind = 1, channels = 2, filters = FILTERS, ifb = IFB, powersUw = [2000, 4000], perChannel = [] } = {}) {
  const head = Buffer.from([1, 2, kind, channels]);
  const block = (_, i) => {
    const own = { filters, ifb, powersUw, ...(perChannel[i] ?? {}) };
    const body = [u16(1310), u16(1550), u16(own.powersUw[0]), u16(own.powersUw[1])];
    if (kind === 1) body.push(Buffer.from([own.filters.length]), ...own.filters.map(filter), Buffer.from([0]), filter(own.ifb));
    const b = Buffer.concat(body);
    return Buffer.concat([Buffer.from([2, b.length]), b]);
  };
  return Buffer.concat([head, ...Array.from({ length: kind === 1 || kind === 2 ? channels : 0 }, block)]);
}

/** The extended status reply: a unit part of two 16-bit words, the first its flags, then a block for each channel. */
export function bflx2Status({ kind = 1, channels = 2, rf = [], overload = [], mw = [], opt = [], unitFlags = 8 } = {}) {
  const unit = Buffer.alloc(6);
  unit[0] = 1; unit[1] = 4;
  unit.writeUInt16LE(unitFlags, 2);
  const parts = [unit];
  for (let i = 0; i < channels; i++) {
    const b = Buffer.alloc(7);
    b.writeUInt16LE(4, 0);
    b.writeFloatLE(kind === 1 ? rf[i] ?? 0 : mw[i] ?? 0, 2);
    b[6] = kind === 1 ? (overload[i] ? 1 : 0) : opt[i] ?? 3;
    parts.push(Buffer.from([2, 7]), b);
  }
  return Buffer.concat(parts);
}

export async function bflx2Unit({ kind = 1, channels = 2, name = null, firmware = [0xff, 2, 1, 1], seed = {}, config = {}, configured = true, extra = null, ...rest } = {}) {
  const state = { rf: [-4.5, 1], overload: [false, true], mw: [0.8, 0], opt: [3, 5], unitFlags: 8, configured };
  const unit = await startFakeUnit({
    model: 'bflx2', name: name ?? (kind === 1 ? 'BFLT2' : 'BFLR2'), seed, ...rest,
    extra: (req) => {
      const other = extra?.(req);
      if (other !== undefined && other !== null) return other;
      if (req.group !== 0) return undefined;
      // [rc, patch, minor, major, flags]
      if (req.cmd === 7) return Buffer.from([firmware[0], firmware[1], firmware[2], firmware[3], 0]);
      if (req.cmd === 15) return state.configured ? bflx2Config({ kind, channels, ...config }) : { code: 6 };
      if (req.cmd === 11) return bflx2Status({ kind, channels, ...state });
      return undefined;
    },
  });
  return Object.assign(unit, { state });
}
