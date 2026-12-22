// Builds the Bluetooth manufacturer data a BFLT1 or BFLR1 advertises, for tests and the stand-in Bluetooth
// library: the two leading bytes 38 0B, then 24 bytes of bit fields (first bit of a field = least significant).
//
//   encodeAdvert({ model: 'bflt1', payload: 0, name: 'FIBER TX', firmware: { major: 1, minor: 2, revision: 0, rc: 255 },
//                  serial: { year: 24, week: 15, number: 1 }, token: 0x1234, pairingEnabled: true, signature: 0 })
//   encodeAdvert({ model: 'bflr1', payload: 1, gain: -3, linkOn: true, rfMode: 1, supplyVolts: 12, opticalPower: 0.8 })

const TYPES = { bflt1: 18, bflr1: 19 };

/** Writes `len` bits of value at bit `pos`: bit p is bit (p mod 8) of byte (p div 8). */
export function setBits(data, pos, len, value) {
  let v = BigInt.asUintN(64, BigInt(Math.trunc(value)));
  for (let i = 0; i < len; i++) {
    const p = pos + i;
    if (v & 1n) data[p >> 3] |= 1 << (p & 7);
    else data[p >> 3] &= ~(1 << (p & 7));
    v >>= 1n;
  }
}

/** The serial number as the unit's advertisement gives it: year, week in two digits, number in five. */
export const serialText = ({ year, week, number }) => `${year}${String(week).padStart(2, '0')}${String(number).padStart(5, '0')}`;

/** The signature a unit with this passcode puts in its advertisements. */
export const signatureFor = (passcode) => (35 ^ (passcode & 0xff)) & 0xff;

export function encodeAdvert({ model = 'bflt1', deviceType = TYPES[model], kind = 0, payload = 0, counter = 0, pairingEnabled = false,
  payloadVersion = 0, privacy = 0, token = 0, txRate = 0, alarm = 0, signature = 0,
  name = '', firmware = { major: 1, minor: 2, revision: 0, rc: 255 }, serial = { year: 24, week: 15, number: 1 },
  gain = 0, hwRevision = 0, boostOn = false, linkOn = false, rfMode = 1, boostVolts = 0, boostCurrent = 0, supplyVolts = 0,
  opticalPower = 0, rfDetector = 0, laserCurrent = 0, filterFlags = 0, filterMin = 0, filterMax = 0 } = {}) {
  const d = Buffer.alloc(24);
  setBits(d, 0, 2, kind);
  setBits(d, 2, 5, counter);
  setBits(d, 7, 1, pairingEnabled ? 1 : 0);
  setBits(d, 8, 4, payload);
  setBits(d, 12, 3, payloadVersion);
  setBits(d, 15, 2, privacy);
  setBits(d, 17, 8, deviceType);
  setBits(d, 25, 16, token);
  setBits(d, 41, 3, txRate);
  setBits(d, 44, 7, alarm);
  setBits(d, 184, 8, signature);
  if (payload === 0) {
    const text = String(name).toUpperCase().padEnd(12, ' ').slice(0, 12);
    for (let k = 0; k < 12; k++) setBits(d, (k < 6 ? 56 : 92) + 6 * (k % 6), 6, text.charCodeAt(k) - 32);
    setBits(d, 128, 8, firmware.rc);
    setBits(d, 136, 8, firmware.revision);
    setBits(d, 144, 8, firmware.minor);
    setBits(d, 152, 8, firmware.major);
    setBits(d, 160, 13, serial.number);
    setBits(d, 173, 6, serial.week);
    setBits(d, 179, 5, serial.year);
  } else if (payload === 1) {
    setBits(d, 56, 8, Math.round(gain * 2));
    setBits(d, 64, 4, hwRevision);
    setBits(d, 68, 1, boostOn ? 1 : 0);
    setBits(d, 69, 1, linkOn ? 1 : 0);
    setBits(d, 76, 4, rfMode);
    setBits(d, 80, 8, Math.round(boostVolts / 100));
    setBits(d, 88, 8, Math.round(boostCurrent / 2));
    setBits(d, 96, 8, Math.round(supplyVolts * 10));
    if (model === 'bflt1') {
      setBits(d, 104, 8, Math.round(opticalPower * 10));
      setBits(d, 112, 8, Math.round(rfDetector * 2));
      setBits(d, 120, 8, laserCurrent);
      setBits(d, 128, 8, filterFlags);
      setBits(d, 136, 16, filterMin);
      setBits(d, 152, 16, filterMax);
    } else {
      setBits(d, 104, 8, Math.round(opticalPower * 40));
    }
  }
  return Buffer.concat([Buffer.from([0x38, 0x0b]), d]);
}
