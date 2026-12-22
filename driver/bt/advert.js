// What a BFLT1 or BFLR1 broadcasts over Bluetooth: the manufacturer data of its advertisements.
//
// The data starts with the two bytes 38 0B. What follows is read as a string of bits: bit p is bit (p mod 8),
// counted from the least significant, of byte (p div 8), and a field's first bit is its least significant.
//
//   bit  0  2 bits   packet kind: 0 = data (anything else is not read)
//   bit  2  5 bits   counter
//   bit  7  1 bit    pairing enabled
//   bit  8  4 bits   payload number: 0 = identity, 1 = status
//   bit 12  3 bits   payload version
//   bit 15  2 bits   privacy level
//   bit 17  8 bits   device type: 18 = BFLT1, 19 = BFLR1
//   bit 25 16 bits   token
//   bit 41  3 bits   transmit rate
//   bit 44  7 bits   alarms: 1 = link, 2 = boost
//   bit 184 8 bits   signature
//
// Payload 0 (identity):
//   bit  56 36 bits  name, first six characters (six bits each, 32 added to each)
//   bit  92 36 bits  name, last six characters
//   bit 128..152     firmware version, 8 bits each: release candidate, revision, minor, major
//   bit 160 13 bits  serial: number      bit 173 6 bits: week      bit 179 5 bits: year
//
// Payload 1 (status):
//   bit  56 8 bits signed  gain, in half dB        bit  64 4 bits  hardware revision
//   bit  68 boost on       bit 69 link on          bit  76 4 bits  RF mode (0 IFB, 1 ANT)
//   bit  80 8 bits  boost voltage reading (x100)   bit  88 8 bits  boost current reading (x2)
//   bit  96 8 bits  supply voltage, in tenths of a volt
//   BFLT1: bit 104 optical power in tenths of a mW, bit 112 RF detector (signed, halved), bit 120 laser current,
//          bit 128 filter flags, bit 136 16 bits filter low MHz, bit 152 16 bits filter high MHz
//   BFLR1: bit 104 optical power in steps of 0.025 mW

export const COMPANY = Object.freeze([0x38, 0x0b]);
export const DEVICE_TYPES = Object.freeze({ 18: 'bflt1', 19: 'bflr1' });
/** Bytes after the two leading ones that a packet needs: the signature is its last byte. */
export const PACKET_SIZE = 24;
export const ALARM = Object.freeze({ LINK: 1, BOOST: 2 });
/** The value a signature gives, combined with a paired unit's passcode, when it is genuine. */
export const SIGNATURE_CHECK = 35;

/** An unsigned field of `len` bits starting at bit `pos`; the first bit is the least significant. */
export function bits(data, pos, len) {
  let v = 0;
  for (let i = len - 1; i >= 0; i--) {
    const p = pos + i;
    v = v * 2 + ((data[p >> 3] >> (p & 7)) & 1);
  }
  return v;
}

const signed8 = (v) => (v > 127 ? v - 256 : v);

/** `count` characters of six bits each from bit `pos`; 32 is added to each. */
function chars(data, pos, count) {
  let s = '';
  for (let k = 0; k < count; k++) s += String.fromCharCode(bits(data, pos + 6 * k, 6) + 32);
  return s;
}

const versionText = (v) => `${v.major}.${v.minor}.${v.revision}${v.rc > 0 && v.rc < 255 ? `-rc${v.rc}` : ''}`;

/**
 * Decodes the manufacturer data of one advertisement (leading 38 0B included). Returns null for anything that
 * is not a data packet, with payload 0 or 1, from a BFLT1 or BFLR1.
 */
export function decodeAdvert(manufacturerData) {
  const md = manufacturerData;
  if (!md || md.length < 2 || md[0] !== COMPANY[0] || md[1] !== COMPANY[1]) return null;
  const d = md.subarray(2);
  if (d.length < PACKET_SIZE) return null;
  if ((d[0] & 3) !== 0) return null;
  const deviceType = bits(d, 17, 8);
  const model = DEVICE_TYPES[deviceType];
  if (!model) return null;
  const payload = d[1] & 0x0f;
  if (payload > 1) return null;
  const alarm = bits(d, 44, 7);
  const out = {
    model, deviceType, payload,
    counter: bits(d, 2, 5),
    pairingEnabled: bits(d, 7, 1) === 1,
    payloadVersion: bits(d, 12, 3),
    privacy: bits(d, 15, 2),
    token: bits(d, 25, 16),
    txRate: bits(d, 41, 3),
    alarm, linkAlarm: (alarm & ALARM.LINK) !== 0, boostAlarm: (alarm & ALARM.BOOST) !== 0,
    signature: bits(d, 184, 8),
  };
  if (payload === 0) {
    const firmware = { major: bits(d, 152, 8), minor: bits(d, 144, 8), revision: bits(d, 136, 8), rc: bits(d, 128, 8) };
    firmware.text = versionText(firmware);
    const number = bits(d, 160, 13), week = bits(d, 173, 6), year = bits(d, 179, 5);
    return {
      ...out,
      name: chars(d, 56, 6) + chars(d, 92, 6),
      firmware,
      serial: `${year}${String(week).padStart(2, '0')}${String(number).padStart(5, '0')}`,
    };
  }
  Object.assign(out, {
    gain: signed8(bits(d, 56, 8)) / 2,
    hwRevision: bits(d, 64, 4),
    boostOn: bits(d, 68, 1) === 1,
    linkOn: bits(d, 69, 1) === 1,
    rfMode: bits(d, 76, 4),
    boostVolts: bits(d, 80, 8) * 100,
    boostCurrent: bits(d, 88, 8) * 2,
    supplyVolts: bits(d, 96, 8) * 100 / 1000,
  });
  if (model === 'bflt1') {
    Object.assign(out, {
      opticalPower: bits(d, 104, 8) / 10,
      rfDetector: signed8(bits(d, 112, 8)) / 2,
      laserCurrent: bits(d, 120, 8),
      filterFlags: bits(d, 128, 8),
      filterMin: bits(d, 136, 16),
      filterMax: bits(d, 152, 16),
    });
  } else {
    out.opticalPower = bits(d, 104, 8) * 25 / 1000;
  }
  return out;
}

// ---------------------------------------------------------------- firmware

/** The oldest firmware these two models are connected to: 1.1.0, release candidate 2. */
export const MIN_FIRMWARE = Object.freeze({ major: 1, minor: 1, revision: 0, rc: 2 });

/**
 * Orders two versions: by major, minor and revision, then by release candidate. Two candidate numbers compare as
 * numbers; 255 (a release) ranks above every candidate number, and candidate 0 ranks above a release.
 */
export function compareVersions(a, b) {
  for (const k of ['major', 'minor', 'revision']) if (a[k] !== b[k]) return a[k] > b[k] ? 1 : -1;
  if (a.rc === b.rc) return 0;
  if (a.rc !== 255 && b.rc !== 255) return a.rc > b.rc ? 1 : -1;
  if (a.rc === 255) return 1;
  return a.rc <= 0 ? 1 : -1;
}

export const firmwareSupported = (v) => compareVersions(v, MIN_FIRMWARE) >= 0;
