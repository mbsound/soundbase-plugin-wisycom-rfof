// The BFLT1 and BFLR1 over Bluetooth: what they advertise, the pairing arithmetic, the Bluetooth worker as a
// process of its own, the part of the plugin that looks after that process, and a unit found, paired, opened
// and set through the adapter. A stand-in Bluetooth library takes the place of the real one throughout.
//
// What the tests settle about pairing is what the plugin sends and keeps. That a unit accepts the value sent,
// and refuses everything as "closed" before it has, is how the stand-in unit is made.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeAdvert, bits, compareVersions, firmwareSupported, MIN_FIRMWARE } from '../driver/bt/advert.js';
import { hashBytes, hashToken, signatureValid, decodeConfirm, connectionValue, PairingStore, establish } from '../driver/bt/pairing.js';
import { BleManager } from '../driver/bt/ble.js';
import { BluetoothUnits, LINK_RULES } from '../driver/bt/units.js';
import { Bfl1Device } from '../driver/bt/bfl1-device.js';
import { Link, ResponseError } from '../driver/link.js';
import * as slip from '../driver/wire/slip.js';
import * as netv21 from '../driver/wire/netv21.js';
import { modelById } from '../driver/models.js';
import { encodeAdvert, serialText, signatureFor } from '../driver/fake/bfl1-advert.js';
import { startBleFake } from '../driver/fake/ble-fake.js';
import { discoverDevices, createMonitoringAdapter, useBluetoothUnits, productId } from '../adapter.js';

const WORKER = fileURLToPath(new URL('../driver/bt/worker/ble-worker.cjs', import.meta.url));
const UNIT = 'x.wisycom-rfof.unit';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what = 'condition', ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const hit = await fn();
    if (hit) return hit;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
};
const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

const TX = { id: 'radio-1', model: 'bflt1', name: 'FIBER TX', serial: { year: 24, week: 15, number: 1 }, passcode: 0x00c0ffee, token: 0x0042,
  pairingBytes: '0102030405060708090a', firmware: { major: 1, minor: 2, revision: 0, rc: 255 } };
const RX = { id: 'radio-2', model: 'bflr1', name: 'FIBER RX', serial: { year: 24, week: 15, number: 2 }, passcode: 0x0badf00d, token: 0x1001,
  pairingBytes: 'a1a2a3a4a5a6a7a8a9aa', firmware: { major: 1, minor: 1, revision: 0, rc: 2 } };
const TX_SERIAL = serialText(TX.serial);
const RX_SERIAL = serialText(RX.serial);

/** The frames written to a unit, as 'group/command' with the payload in hex. */
function framesTo(fake, id, from = 0) {
  const out = [];
  const dec = new slip.Decoder((m) => {
    const p = netv21.parse(m);
    out.push(`${p.group}/${p.cmd}${p.payload.length ? ' ' + p.payload.toString('hex') : ''}`);
  });
  for (const e of fake.log.slice(from)) if (e.what === 'write' && e.id === id && e.characteristic.startsWith('a9da6040')) dec.push(Buffer.from(e.hex, 'hex'));
  return out;
}

const tempDirs = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'ble-test-')); tempDirs.push(d); return d; };
test.after(() => { for (const d of tempDirs) rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------- (a) advertisements

test('ble: a field is read from its first bit up, across byte boundaries', () => {
  // bit p is bit (p mod 8) of byte (p div 8): the 16 bits from bit 4 of 0xA5 0x3C 0x7E are 0xE3CA
  assert.equal(bits(Buffer.from([0xa5, 0x3c, 0x7e]), 4, 16), 0xe3ca);
  assert.equal(bits(Buffer.from([0x80, 0x01]), 7, 2), 3);
});

test('ble: an identity advertisement of a BFLT1 decodes, byte by byte', () => {
  // byte 0   0x94 = packet kind 0 (bits 0-1), counter 5 (bits 2-6), pairing enabled (bit 7)
  // byte 1   0x00 = payload 0, payload version 0, low bit of the privacy level
  // byte 2   0x24 = device type 18 from bit 17 (18 << 1)
  // byte 3-5 token 0xBEEF from bit 25: low seven bits 0x6F << 1 = 0xDE, next eight 0x7D, top bit in byte 5 bit 0;
  //          byte 5 also holds transmit rate 3 (bits 1-3) and the low four alarm bits, 3 (bits 4-7): 0x37
  // byte 7   0x21 = 'A' (65 - 32 = 33), the first character; the other five of the first half are blanks (0)
  // byte 11-12  the second half starts at bit 92: 'Z' (58) puts 0xA in the top of byte 11 and 3 in byte 12
  // byte 16-19  firmware: release candidate 2, revision 0, minor 1, major 1
  // byte 20-22  serial: number 1234 in 13 bits (0xD2, low five bits of 0xE4), week 15 in six bits (top three
  //             bits of 0xE4, low three of 0xC1), year 24 in five bits (top five of 0xC1)
  // byte 23  signature 0x5A
  const md = hex('380b 94 00 24 de 7d 37 00 21 00 00 00 a0 03 00 00 00 02 00 01 01 d2 e4 c1 5a');
  const a = decodeAdvert(md);
  assert.deepEqual(a, {
    model: 'bflt1', deviceType: 18, payload: 0, counter: 5, pairingEnabled: true, payloadVersion: 0, privacy: 0,
    token: 0xbeef, txRate: 3, alarm: 3, linkAlarm: true, boostAlarm: true, signature: 0x5a,
    name: 'A     Z     ', firmware: { major: 1, minor: 1, revision: 0, rc: 2, text: '1.1.0-rc2' }, serial: '241501234',
  });
});

test('ble: a status advertisement decodes for each model, byte by byte', () => {
  // receiver: byte 1 = payload 1; byte 2 = type 19 << 1; byte 7 = gain -6 half dB; byte 8 = hardware revision 2,
  // boost (bit 4) and link (bit 5) on; byte 9 top half = RF mode 1; bytes 10-13 = boost volts 50, boost current 10,
  // supply 120 tenths of a volt, optical power 32 steps of 0.025 mW
  const rx = decodeAdvert(hex('380b 00 01 26 00 00 00 00 fa 32 10 32 0a 78 20 00 00 00 00 00 00 00 00 00 00'));
  assert.equal(rx.model, 'bflr1');
  assert.equal(rx.payload, 1);
  assert.equal(rx.pairingEnabled, false);
  assert.deepEqual([rx.gain, rx.hwRevision, rx.boostOn, rx.linkOn, rx.rfMode], [-3, 2, true, true, 1]);
  assert.deepEqual([rx.boostVolts, rx.boostCurrent, rx.supplyVolts, rx.opticalPower], [5000, 20, 12, 0.8]);
  assert.equal(rx.filterMin, undefined);
  // transmitter: byte 13 = optical power 40 tenths of a mW, byte 14 = RF detector -2 halves, byte 15 = laser
  // current 77, byte 16 = filter flags 7, bytes 17-18 = 470, bytes 19-20 = 550
  const tx = decodeAdvert(hex('380b 80 01 24 00 00 00 00 0c 00 00 00 00 7b 28 fe 4d 07 d6 01 26 02 00 00 00'));
  assert.equal(tx.model, 'bflt1');
  assert.deepEqual([tx.gain, tx.linkOn, tx.boostOn, tx.rfMode, tx.supplyVolts], [6, false, false, 0, 12.3]);
  assert.deepEqual([tx.opticalPower, tx.rfDetector, tx.laserCurrent, tx.filterFlags, tx.filterMin, tx.filterMax], [4, -1, 77, 7, 470, 550]);
});

test('ble: only data packets with payload 0 or 1 from device types 18 and 19 are taken', () => {
  const ok = encodeAdvert({ model: 'bflt1', payload: 0 });
  assert.ok(decodeAdvert(ok));
  assert.equal(decodeAdvert(null), null);
  assert.equal(decodeAdvert(Buffer.from([0x38])), null);
  // another maker's data
  assert.equal(decodeAdvert(Buffer.concat([Buffer.from([0x4c, 0x00]), ok.subarray(2)])), null);
  // too short to hold the signature
  assert.equal(decodeAdvert(ok.subarray(0, 25)), null);
  for (const kind of [1, 2, 3]) assert.equal(decodeAdvert(encodeAdvert({ kind })), null, `packet kind ${kind}`);
  for (const payload of [2, 3, 4, 5, 15]) assert.equal(decodeAdvert(encodeAdvert({ payload })), null, `payload ${payload}`);
  for (const deviceType of [0, 10, 16, 17, 20, 21, 24, 25, 26]) assert.equal(decodeAdvert(encodeAdvert({ deviceType })), null, `type ${deviceType}`);
  assert.equal(decodeAdvert(encodeAdvert({ deviceType: 19 })).model, 'bflr1');
});

test('ble: what the encoder writes, the decoder reads back', () => {
  const id = decodeAdvert(encodeAdvert({ model: 'bflr1', payload: 0, name: 'STAGE LEFT 1', firmware: { major: 2, minor: 3, revision: 4, rc: 255 },
    serial: { year: 31, week: 53, number: 8191 }, token: 0xffff, alarm: 0x7f, signature: 0xff, counter: 31, pairingEnabled: true }));
  assert.equal(id.name, 'STAGE LEFT 1');
  assert.equal(id.firmware.text, '2.3.4');
  assert.equal(id.serial, '315308191');
  assert.deepEqual([id.token, id.alarm, id.signature, id.counter, id.pairingEnabled], [0xffff, 0x7f, 0xff, 31, true]);
  assert.equal(decodeAdvert(encodeAdvert({ serial: { year: 5, week: 3, number: 7 } })).serial, '50300007');
  const st = decodeAdvert(encodeAdvert({ model: 'bflt1', payload: 1, gain: -6, boostOn: true, linkOn: true, rfMode: 1, supplyVolts: 11.9, opticalPower: 3.5, filterMin: 470, filterMax: 694 }));
  assert.deepEqual([st.gain, st.boostOn, st.linkOn, st.rfMode, st.supplyVolts, st.opticalPower, st.filterMin, st.filterMax], [-6, true, true, 1, 11.9, 3.5, 470, 694]);
});

test('ble: firmware older than 1.1.0 release candidate 2 is not supported', () => {
  const v = (major, minor, revision, rc) => ({ major, minor, revision, rc });
  assert.deepEqual(MIN_FIRMWARE, v(1, 1, 0, 2));
  for (const [fw, ok] of [
    [v(1, 1, 0, 2), true], [v(1, 1, 0, 3), true], [v(1, 1, 0, 255), true], [v(1, 1, 1, 0), true], [v(1, 2, 0, 1), true], [v(2, 0, 0, 0), true],
    [v(1, 1, 0, 1), false], [v(1, 1, 0, 0), false], [v(1, 0, 9, 255), false], [v(0, 9, 9, 255), false],
  ]) assert.equal(firmwareSupported(fw), ok, JSON.stringify(fw));
  // a release (255) ranks above a candidate number, and candidate 0 above a release
  assert.equal(compareVersions(v(1, 0, 0, 255), v(1, 0, 0, 7)), 1);
  assert.equal(compareVersions(v(1, 0, 0, 7), v(1, 0, 0, 255)), -1);
  assert.equal(compareVersions(v(1, 0, 0, 0), v(1, 0, 0, 255)), 1);
  assert.equal(compareVersions(v(1, 0, 0, 4), v(1, 0, 0, 4)), 0);
});

// ---------------------------------------------------------------- (b) the pairing arithmetic

test('ble: the pairing value, worked by hand', () => {
  const ten = (set = {}) => { const b = Buffer.alloc(10); for (const [i, v] of Object.entries(set)) b[i] = v; return b; };
  // The ten bytes are 80 input bits, taken byte by byte from each byte's lowest bit. Input bit i is combined
  // (exclusive or) with passcode bit (i mod 32) and lands on output bit (i mod 32); the two or three input bits
  // that share an output bit are or-ed.
  //
  // All input bits 0: every output bit is just the passcode bit, so the value is the passcode itself.
  assert.equal(hashBytes(0xa5a5a5a5, ten()), 0xa5a5a5a5);
  // Passcode 0: an output bit is set when any input bit that lands on it is set. Byte 0 = 0x80 is input bit 7;
  // byte 1 = 0x01 is input bit 8; byte 4 = 0x02 is input bit 33, which lands on output bit 1.
  assert.equal(hashBytes(0, ten({ 0: 0x80 })), 0x00000080);
  assert.equal(hashBytes(0, ten({ 1: 0x01 })), 0x00000100);
  assert.equal(hashBytes(0, ten({ 4: 0x02 })), 0x00000002);
  // byte 9 = 0x80 is input bit 79, which lands on output bit 15 (79 - 64)
  assert.equal(hashBytes(0, ten({ 9: 0x80 })), 0x00008000);
  // Passcode 1 (bit 0 set). Output bit 0 collects input bits 0, 32 and 64 (bit 0 of bytes 0, 4 and 8), each
  // flipped by the passcode bit. With bytes 0 and 4 = 0x01: 1^1 = 0, 1^1 = 0, 0^1 = 1, or-ed = 1.
  assert.equal(hashBytes(1, ten({ 0: 0x01, 4: 0x01 })), 0x00000001);
  // With byte 8 = 0x01 as well all three give 0, and nothing else is set.
  assert.equal(hashBytes(1, ten({ 0: 0x01, 4: 0x01, 8: 0x01 })), 0x00000000);
  // All input bits 1 and all passcode bits 1: every pair gives 0.
  assert.equal(hashBytes(0xffffffff, Buffer.alloc(10, 0xff)), 0);
  // All input bits 1, passcode 0x0000ffff: output bits 16..31 get 1^0 = 1, bits 0..15 get 1^1 = 0.
  assert.equal(hashBytes(0x0000ffff, Buffer.alloc(10, 0xff)), 0xffff0000);
});

test('ble: the value sent to connect is the pairing value, combined with the advertised token when there is one', () => {
  // a token is 16 bits taken as a 32-bit number, so each of 32 bits lands on its own output bit: plain exclusive or
  assert.equal(hashToken(0x12345678, 0x00ff), 0x12345687);
  assert.equal(hashToken(0xffffffff, 0xffff), 0xffff0000);
  assert.equal(connectionValue({ pc: 1, hash: 0x12345678 }, 0x00ff), 0x12345687);
  assert.equal(connectionValue({ pc: 1, hash: 0x12345678 }, 0), 0x12345678);
  assert.equal(connectionValue({ pc: 1, hash: 0x12345678 }, null), 0x12345678);
});

test('ble: the pairing answer is ten bytes and a little-endian passcode', () => {
  const p = Buffer.concat([Buffer.alloc(10), Buffer.from([0x78, 0x56, 0x34, 0x12])]);
  assert.deepEqual(decodeConfirm(p), { pc: 0x12345678, hash: 0x12345678 });
  assert.equal(decodeConfirm(p.subarray(0, 13)), null);
  assert.equal(decodeConfirm(null), null);
});

test('ble: an advertisement is signed when its signature and the low byte of the passcode give 35', () => {
  // low byte 0x34: 0x34 ^ 0x17 = 0x23 = 35
  assert.equal(signatureValid(0x00001234, 0x17), true);
  assert.equal(signatureValid(0x00001234, 0x18), false);
  // only the low byte of the passcode counts
  assert.equal(signatureValid(0xffff0034, 0x17), true);
  assert.equal(signatureFor(0x00001234), 0x17);
});

test('ble: paired units are kept in one file in the plugin folder, and only in memory without one', () => {
  const dir = tempDir();
  const a = new PairingStore(dir);
  assert.equal(a.persistent, true);
  assert.equal(a.get('241500001'), null);
  a.set('241500001', { pc: 0xfffffffe, hash: 7 });
  a.set('241500002', { pc: 1, hash: 2 });
  a.delete('241500002');
  const saved = JSON.parse(readFileSync(join(dir, 'bluetooth-units.json'), 'utf8'));
  assert.deepEqual(saved, { version: 1, units: { 241500001: { pc: 0xfffffffe, hash: 7 } } });
  // another run reads it back
  assert.deepEqual(new PairingStore(dir).get('241500001'), { pc: 0xfffffffe, hash: 7 });
  // set() says whether the pairing reached the file
  assert.equal(a.set('241500003', { pc: 3, hash: 4 }), true);
  const none = new PairingStore('');
  assert.equal(none.persistent, false);
  assert.equal(none.set('x', { pc: 1, hash: 2 }), false);
  assert.deepEqual(none.get('x'), { pc: 1, hash: 2 });
  assert.equal(new PairingStore('').get('x'), null);
});

test('ble: a pairing that cannot be written to the plugin folder is kept for the run only, and set() says so', () => {
  // the folder's path is a plain file: nothing can be written under it
  const blocked = join(tempDir(), 'plain-file');
  writeFileSync(blocked, 'x');
  const store = new PairingStore(blocked);
  assert.equal(store.persistent, true, 'a folder was given');
  assert.equal(store.set('241500001', { pc: 1, hash: 2 }), false, 'but the pairing did not reach a file');
  assert.deepEqual(store.get('241500001'), { pc: 1, hash: 2 });
  assert.equal(new PairingStore(blocked).get('241500001'), null);
});

// ---------------------------------------------------------------- the link rules

/** A Link over a scripted stream: what is written is collected, and the test says what comes back. */
function scripted(options = {}) {
  const stream = new EventEmitter();
  stream.destroyed = false;
  stream.readyState = 'open';
  stream.written = [];
  stream.write = (b) => { stream.written.push(netv21.parse(decodeOne(b))); return true; };
  stream.destroy = () => { if (!stream.destroyed) { stream.destroyed = true; stream.readyState = 'closed'; stream.emit('close'); } };
  const link = new Link({ host: 'bt:test', port: 0, open: async () => stream, ...options });
  const say = (o) => stream.emit('data', slip.encode(netv21.build({ src: 0, dst: 0xfe, token: 0, status: 0x40, payload: Buffer.alloc(0), ...o })));
  return { stream, link, say };
}
function decodeOne(frame) {
  let got = null;
  new slip.Decoder((m) => { got = m; }).push(frame);
  return got;
}

test('ble link: a caller-supplied stream is used, and the default rules are unchanged on it', async () => {
  const { stream, link, say } = scripted({ timeoutMs: 200, tries: 1 });
  await link.connect();
  assert.equal(link.connected, true);
  const pending = link.netv21(0, 0, 2, null);
  await delay(5);
  const sent = stream.written[0];
  assert.equal(sent.src, 0xfe);
  assert.equal(sent.flags, 0);
  // by default an answer needs the request's token
  say({ group: 0, cmd: 2, token: (sent.token + 1) & 0xff, payload: Buffer.from('no') });
  say({ group: 0, cmd: 2, token: sent.token, payload: Buffer.from('yes') });
  assert.equal((await pending).toString(), 'yes');
  let lost = 0;
  link.on('lost', () => lost++);
  stream.destroy();
  assert.equal(lost, 1);
  assert.equal(link.connected, false);
});

test('ble link: with the Bluetooth rules any acknowledgement ends the request, tokens count from 0, and "pending" is ignored', async () => {
  const { stream, link, say } = scripted({ ...LINK_RULES, timeoutMs: 300, silentRequests: 99 });
  await link.connect();
  const others = [];
  link.on('unsolicited', (m) => others.push(`${m.group}/${m.cmd}`));
  // the answer carries another token and another sender: it still counts
  let pending = link.netv21(0, 0, 2, null);
  await delay(5);
  assert.equal(stream.written[0].token, 0);
  say({ group: 0, cmd: 2, token: 99, src: 7, payload: Buffer.from('id') });
  assert.equal((await pending).toString(), 'id');
  // an acknowledgement to another command ends the request with nothing, and is passed on
  pending = link.netv21(0, 0, 3, null);
  await delay(5);
  assert.equal(stream.written[1].token, 1);
  say({ group: 64, cmd: 1, payload: Buffer.from([0, 0, 0, 0, 1]) });
  assert.equal(await pending, null);
  assert.deepEqual(others, ['64/1']);
  // a "pending" answer (code 17) is dropped: the request goes on waiting for its answer
  pending = link.netv21(0, 0, 4, null);
  await delay(5);
  say({ group: 0, cmd: 4, status: 0x40 | 17 });
  say({ group: 0, cmd: 4, payload: Buffer.from('name') });
  assert.equal((await pending).toString(), 'name');
  // an error code in the answer to the command sent fails it
  pending = link.netv21(0, 0, 5, null);
  await delay(5);
  say({ group: 0, cmd: 5, status: 0x40 | 9 });
  await assert.rejects(pending, (e) => e instanceof ResponseError && e.code === 9);
  // a message that is not an acknowledgement never ends a request
  pending = link.netv21(0, 0, 7, null);
  await delay(5);
  say({ group: 0, cmd: 7, status: 0 });
  say({ group: 0, cmd: 7, payload: Buffer.from([1]) });
  assert.deepEqual([...(await pending)], [1]);
  assert.deepEqual(others, ['64/1', '0/7']);
  // post() sends without waiting; tokens wrap after 255
  link.token = 255;
  link.post(0, 6, 0, null);
  link.post(0, 6, 0, null);
  assert.deepEqual(stream.written.slice(-2).map((m) => [m.group, m.cmd, m.token]), [[6, 0, 255], [6, 0, 0]]);
  link.close();
});

test('ble link: a request is sent five times a second and a half apart, and a unit that never answers is dropped', async () => {
  assert.deepEqual([LINK_RULES.timeoutMs, LINK_RULES.tries], [1500, 5]);
  // the same rules with a short wait, so the test does not take seven seconds
  const { stream, link } = scripted({ ...LINK_RULES, timeoutMs: 40 });
  await link.connect();
  let lost = 0;
  link.on('lost', () => lost++);
  await assert.rejects(link.netv21(0, 0, 2, null), /did not answer/);
  assert.equal(stream.written.length, 5);
  // every send is the same message, token included
  assert.equal(new Set(stream.written.map((m) => m.token)).size, 1);
  assert.equal(lost, 1);
  assert.equal(stream.destroyed, true);
});

test('ble: the unit\'s own answer to the connection request counts when it comes after another acknowledgement', async () => {
  const { stream, link, say } = scripted({ ...LINK_RULES, timeoutMs: 300, silentRequests: 99 });
  await link.connect();
  const kept = { pc: 1, hash: 0x12345678 };
  const report = () => say({ group: 0, cmd: 11, payload: Buffer.alloc(22) });
  // an acknowledged report ends the request; then the unit refuses the pairing it was given before
  let p = establish(link, { pairing: kept, name: 'the BFLT1', acceptMs: 500 });
  await until(() => stream.written.length === 1, 'the connection request');
  report();
  say({ group: 6, cmd: 1, status: 0x40 | 9 });
  await assert.rejects(p, (e) => e.forget === true && /no longer accepts this computer/.test(e.message));
  // the same, and the unit refuses for another reason: the pairing is not forgotten
  p = establish(link, { pairing: kept, name: 'the BFLT1', acceptMs: 500 });
  await until(() => stream.written.length === 2, 'the connection request');
  report();
  say({ group: 6, cmd: 1, status: 0x40 | 10 });
  await assert.rejects(p, (e) => e.forget === undefined && /refused the Bluetooth connection \(execution error\)/.test(e.message));
  // the same, and the unit accepts
  p = establish(link, { pairing: kept, name: 'the BFLT1', acceptMs: 500 });
  await until(() => stream.written.length === 3, 'the connection request');
  report();
  say({ group: 6, cmd: 1 });
  assert.deepEqual(await p, { pairing: kept, first: false });
  // and no answer of the unit's own at all
  p = establish(link, { pairing: kept, name: 'the BFLT1', acceptMs: 60 });
  await until(() => stream.written.length === 4, 'the connection request');
  report();
  await assert.rejects(p, /did not accept the Bluetooth connection/);
  link.close();
});

test('ble: waiting for approval ends when the connection is closed from this side', async () => {
  const { stream, link } = scripted({ ...LINK_RULES, timeoutMs: 300 });
  await link.connect();
  const started = Date.now();
  const p = establish(link, { name: 'the BFLT1', approvalMs: 30000 });
  await until(() => stream.written.length === 1, 'the pairing request');
  assert.deepEqual([stream.written[0].group, stream.written[0].cmd], [6, 0]);
  link.close();
  await assert.rejects(p, /was lost while waiting for approval/);
  assert.ok(Date.now() - started < 5000, 'not after the approval time');
  assert.equal(stream.listenerCount('close'), 1, 'only the Link still listens to the stream');
});

// ---------------------------------------------------------------- (c) the worker process

/** The worker as a process, spoken to line by line. */
function startWorker(env) {
  const child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const events = [];
  const waiting = new Map();
  const garbage = [];
  let buffered = '';
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    let at;
    while ((at = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      let m;
      try { m = JSON.parse(line); } catch { garbage.push(line); continue; }
      if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else events.push({ ...m, at: Date.now() });
    }
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    child, events, garbage, exited,
    call: (op, args = {}) => new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
    }),
    stop: async () => { child.stdin.end(); await exited; },
  };
}

test('ble worker: scanning passes on only this maker\'s units', async () => {
  const fake = await startBleFake({
    units: [TX],
    others: [
      { id: 'headset', manufacturerData: '4c000215aabbcc', localName: 'Headset' },
      { id: 'by-data', manufacturerData: '380b00' },
      { id: 'short-data', manufacturerData: '38' },
      // The 128-bit service entry of an advertisement is sixteen bytes. A unit of this maker is one whose
      // sixteen bytes are f5 36 1a 33 59 24 ea 45 9d 95 61 42 f0 c4 b3 07, or 33 1a 36 f5 24 59 45 ea and the
      // same last eight. The library names an entry by those bytes in reverse order.
      { id: 'by-service', serviceUuids: ['07b3c4f04261959d45ea2459331a36f5'] },
      { id: 'by-service-2', serviceUuids: ['07B3C4F0-4261-959D-EA45-5924F5361A33'] },
      // the stream service's identifier as it is written out is neither of the two
      { id: 'service-as-written', serviceUuids: ['331a36f5245945ea9d956142f0c4b307'] },
      { id: 'service-as-written-2', serviceUuids: ['f5361a335924ea459d956142f0c4b307'] },
      { id: 'other-service', serviceUuids: ['180f'] },
    ],
  });
  const w = startWorker(fake.env);
  try {
    const r = await w.call('scan');
    assert.equal(r.ok, true);
    await until(() => ['radio-1', 'by-data', 'by-service', 'by-service-2'].every((id) => w.events.some((e) => e.event === 'adv' && e.peripheral === id)), 'the adverts');
    await delay(100);
    const seen = new Set(w.events.filter((e) => e.event === 'adv').map((e) => e.peripheral));
    assert.deepEqual([...seen].sort(), ['by-data', 'by-service', 'by-service-2', 'radio-1']);
    // every advertisement is asked for, with no service filter
    assert.deepEqual(fake.log.find((e) => e.what === 'scan'), { what: 'scan', serviceUuids: [], allowDuplicates: true });
    const adv = w.events.find((e) => e.event === 'adv' && e.peripheral === 'radio-1');
    assert.equal(adv.manufacturerData.slice(0, 4), '380b');
    assert.equal(typeof adv.rssi, 'number');
    // an unchanged advertisement is not repeated more than once a second
    const same = w.events.filter((e) => e.event === 'adv' && e.peripheral === 'by-data');
    assert.equal(same.length, 1);
    assert.equal((await w.call('stopScan')).ok, true);
    await until(() => fake.log.some((e) => e.what === 'stopScan'), 'scanning to stop');
    assert.equal((await w.call('nonsense')).ok, false);
    assert.deepEqual(w.garbage, []);
  } finally {
    await w.stop();
    await fake.close();
  }
});

test('ble worker: scanning waits for Bluetooth to be on', async () => {
  const fake = await startBleFake({ state: 'poweredOff', units: [TX] });
  const w = startWorker(fake.env);
  try {
    await until(() => w.events.some((e) => e.event === 'state' && e.state === 'poweredOff'), 'the state');
    const r = await w.call('scan');
    assert.deepEqual([r.ok, r.scanning, r.state], [true, false, 'poweredOff']);
    assert.equal(fake.log.some((e) => e.what === 'scan'), false);
    fake.send({ cmd: 'state', state: 'poweredOn' });
    await until(() => w.events.some((e) => e.event === 'adv'), 'an advert once Bluetooth is on');
  } finally {
    await w.stop();
    await fake.close();
  }
});

test('ble worker: connecting, one write per frame, the keep-alive every two seconds, disconnecting', async () => {
  const fake = await startBleFake({ units: [TX], notifyChunk: 5 });
  const w = startWorker(fake.env);
  try {
    await w.call('scan');
    await until(() => w.events.some((e) => e.event === 'adv' && e.peripheral === 'radio-1'), 'the unit');
    assert.equal((await w.call('connect', { peripheral: 'nobody' })).ok, false);
    const from = fake.log.length;
    const c = await w.call('connect', { peripheral: 'radio-1' });
    assert.equal(c.ok, true, c.error);
    await until(() => fake.log.length >= from + 6, 'the library calls');
    // scanning stops, then: connect, all services, the stream service's characteristics, stream mode written
    // with response, notifications on
    assert.deepEqual(fake.log.slice(from).map((e) => e.what), ['stopScan', 'connect', 'services', 'characteristics', 'write', 'subscribe']);
    const mode = fake.log.slice(from).find((e) => e.what === 'write');
    assert.deepEqual([mode.characteristic, mode.hex, mode.withoutResponse], ['75a9f022af034e41b4bc9de90a47d50b', '01', false]);
    assert.equal(fake.log.at(-1).characteristic, 'a73e9a10628f4494a09912efaf72258f');
    assert.equal((await w.call('connect', { peripheral: 'radio-1' })).ok, false);

    // a frame goes out as one write without response, whatever its length, in the order asked
    const long = slip.encode(netv21.build({ dst: 0, token: 1, group: 6, cmd: 0, payload: Buffer.alloc(300, 0x11) }));
    const short = slip.encode(netv21.build({ dst: 0, token: 2, group: 6, cmd: 0 }));
    const before = fake.log.length;
    const [a, b] = await Promise.all([w.call('write', { peripheral: 'radio-1', hex: long.toString('hex') }), w.call('write', { peripheral: 'radio-1', hex: short.toString('hex') })]);
    assert.deepEqual([a.ok, b.ok], [true, true]);
    await until(() => fake.log.slice(before).filter((e) => e.what === 'write').length >= 2, 'the writes');
    const writes = fake.log.slice(before).filter((e) => e.what === 'write');
    assert.deepEqual(writes.map((e) => [e.characteristic, e.hex, e.withoutResponse]), [
      ['a9da60400823499594ec9ce41ca28833', long.toString('hex'), true],
      ['a9da60400823499594ec9ce41ca28833', short.toString('hex'), true],
    ]);
    // the unit's answer (to the pairing request) comes back in pieces of five bytes, passed on as they come
    await until(() => w.events.filter((e) => e.event === 'data').length >= 2, 'the answer');
    const pieces = w.events.filter((e) => e.event === 'data');
    assert.ok(pieces.every((e) => e.peripheral === 'radio-1' && e.hex.length <= 10));
    const whole = Buffer.concat(pieces.map((e) => Buffer.from(e.hex, 'hex')));
    assert.equal(whole[0], 0xc0);

    // nothing is written to the mode characteristic until the keep-alive is asked for
    const modeWrites = () => fake.log.filter((e) => e.what === 'write' && e.characteristic.startsWith('75a9f022')).length;
    assert.equal(modeWrites(), 1);
    const started = Date.now();
    assert.equal((await w.call('keepAlive', { peripheral: 'radio-1' })).ok, true);
    await until(() => modeWrites() >= 2, 'the first keep-alive', 3000);
    const first = Date.now() - started;
    await until(() => modeWrites() >= 3, 'the second keep-alive', 3000);
    const second = Date.now() - started;
    assert.ok(first >= 1900 && first < 2600, `first keep-alive after ${first} ms`);
    assert.ok(second - first >= 1800 && second - first < 2400, `second keep-alive ${second - first} ms later`);
    const beat = fake.log.filter((e) => e.what === 'write' && e.characteristic.startsWith('75a9f022')).at(-1);
    assert.deepEqual([beat.hex, beat.withoutResponse], ['01', false]);

    assert.equal((await w.call('disconnect', { peripheral: 'radio-1' })).ok, true);
    assert.ok(w.events.some((e) => e.event === 'disconnected' && e.peripheral === 'radio-1'));
    assert.equal((await w.call('write', { peripheral: 'radio-1', hex: '00' })).ok, false);
    const after = modeWrites();
    await delay(2200);
    assert.equal(modeWrites(), after, 'the keep-alive stops with the connection');
    assert.deepEqual(w.garbage, []);
  } finally {
    await w.stop();
    await fake.close();
  }
});

test('ble worker: a unit without the stream service, one that never connects, and one that drops', async () => {
  const fake = await startBleFake({ units: [{ ...TX, noService: true }, { ...RX }] });
  const w = startWorker(fake.env);
  try {
    await w.call('scan');
    await until(() => ['radio-1', 'radio-2'].every((id) => w.events.some((e) => e.event === 'adv' && e.peripheral === id)), 'the units');
    const r = await w.call('connect', { peripheral: 'radio-1' });
    assert.equal(r.ok, false);
    assert.match(r.error, /no stream service/);
    await until(() => fake.log.some((e) => e.what === 'disconnect' && e.id === 'radio-1'), 'the unit to be let go');
    assert.equal((await w.call('connect', { peripheral: 'radio-2' })).ok, true);
    fake.send({ cmd: 'drop', id: 'radio-2' });
    await until(() => w.events.some((e) => e.event === 'disconnected' && e.peripheral === 'radio-2'), 'the drop');
    assert.equal((await w.call('write', { peripheral: 'radio-2', hex: '00' })).ok, false);
  } finally {
    await w.stop();
    await fake.close();
  }
});

test('ble worker: a missing Bluetooth library is reported in one line, and the worker leaves', async () => {
  const w = startWorker({ WISYCOM_BLE_LIB: join(tmpdir(), 'no-such-bluetooth-library') });
  const { code } = await w.exited;
  assert.equal(code, 2);
  assert.equal(w.events.length, 1);
  assert.match(w.events[0].message, /could not be loaded/);
  assert.deepEqual(w.garbage, []);
});

// ---------------------------------------------------------------- (c, d) the manager

const managerFor = (fake, options = {}) => new BleManager({ env: { ...process.env, ...fake.env }, ...options });

test('ble manager: frames split across notifications are put together again by the Link', async () => {
  const fake = await startBleFake({ units: [TX], notifyChunk: 3 });
  const manager = managerFor(fake);
  const heard = [];
  manager.on('adv', (a) => heard.push(a));
  try {
    assert.equal(manager.running, false);
    assert.equal(await manager.startScan(), true);
    await until(() => heard.length > 0, 'an advert');
    assert.ok(Buffer.isBuffer(heard[0].manufacturerData));
    assert.equal(heard[0].peripheral, 'radio-1');
    const link = new Link({ host: `bt:${TX_SERIAL}`, port: 0, ...LINK_RULES, open: () => manager.connect('radio-1') });
    await link.connect();
    assert.equal(link.connected, true);
    const { pairing, first } = await establish(link, { token: TX.token, name: 'the BFLT1' });
    assert.equal(first, true);
    assert.equal(pairing.pc, TX.passcode);
    assert.equal(pairing.hash, hashBytes(TX.passcode, Buffer.from(TX.pairingBytes, 'hex')));
    // a long answer (the configuration, then a filter record) arrives three bytes at a time and is read whole
    const state = {};
    const dev = new Bfl1Device({ link, model: modelById('bflt1'), report: (k, v) => { state[k] = { ...state[k], ...v }; } });
    await dev.open();
    assert.equal(dev.id.name, 'BFLT1');
    assert.equal(dev.filters.length, 4);
    assert.equal(dev.filters[3].name, 'TUNE');
    await until(() => dev.supplyVolts === 12000, 'a status report');
    await until(() => framesTo(fake, 'radio-1').length >= 20, 'the frames');
    // each frame sent was one write
    const frames = fake.log.filter((e) => e.what === 'write' && e.characteristic.startsWith('a9da6040'));
    for (const f of frames) {
      const b = Buffer.from(f.hex, 'hex');
      assert.equal(b[0], 0xc0);
      assert.equal(b.at(-1), 0xc1);
      assert.equal(b.subarray(1, -1).includes(0xc0), false);
      assert.equal(f.withoutResponse, true);
    }
    assert.deepEqual(framesTo(fake, 'radio-1').slice(0, 4), ['6/0', `6/1 ${Buffer.from(new Uint32Array([(pairing.hash ^ TX.token) >>> 0]).buffer).toString('hex')}`, '0/0', '2/0 003200']);
    dev.close();
    let lost = 0;
    link.on('lost', () => lost++);
    link.close();
    await until(() => fake.log.some((e) => e.what === 'disconnect' && e.id === 'radio-1'), 'the disconnect');
    assert.equal(lost, 0);
    assert.equal(manager.streams.size, 0);
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: a unit that drops closes its stream, and the Link says the connection is lost', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake);
  try {
    await manager.startScan();
    await until(() => fake.log.some((e) => e.what === 'scan'), 'the scan');
    await delay(80);
    const link = new Link({ host: 'bt:x', port: 0, ...LINK_RULES, open: () => manager.connect('radio-1') });
    await link.connect();
    let lost = 0;
    link.on('lost', () => lost++);
    fake.send({ cmd: 'drop', id: 'radio-1' });
    await until(() => lost === 1, 'the loss');
    assert.equal(link.connected, false);
    assert.equal(manager.running, true);
    // and it can be connected to again
    await manager.startScan();
    await delay(80);
    await link.connect();
    assert.equal(link.connected, true);
    link.close();
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: a worker that exits is replaced on the next use, and open streams close', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake, { quickDeathMs: 0 });
  try {
    await manager.startScan();
    await until(() => fake.log.some((e) => e.what === 'scan'), 'the scan');
    await delay(80);
    const stream = await manager.connect('radio-1');
    let closed = 0, down = 0;
    stream.on('close', () => closed++);
    manager.on('down', () => down++);
    fake.send({ cmd: 'exit', code: 1 });
    await until(() => down === 1, 'the worker to go');
    assert.equal(closed, 1);
    assert.equal(stream.destroyed, true);
    assert.equal(stream.readyState, 'closed');
    assert.equal(stream.write(Buffer.from([0])), false);
    assert.equal(manager.running, false);
    assert.equal(manager.streams.size, 0);
    await assert.rejects(manager.call('ping'), /not running/);
    // the next use starts another
    assert.equal(await manager.startScan(), true);
    assert.equal(manager.running, true);
    await until(() => fake.workers === 2, 'the second worker');
    assert.equal(manager.starts, 2);
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: a worker that stops answering is killed, and the plugin carries on', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake, { callTimeoutMs: 300, quickDeathMs: 0 });
  try {
    await manager.startScan();
    await until(() => fake.log.some((e) => e.what === 'scan'), 'the scan');
    let down = 0;
    manager.on('down', () => down++);
    const child = manager.child;
    fake.send({ cmd: 'hang' });
    await delay(50);
    const started = Date.now();
    await assert.rejects(manager.call('ping'), /stopped by SIGKILL/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(down, 1);
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(await manager.startScan(), true);
    await until(() => fake.workers === 2, 'the second worker');

    // library calls that never finish, in a worker that still answers: the write is given up on by killing it
    await delay(80);
    const stream = await manager.connect('radio-1');
    let closed = 0;
    stream.on('close', () => closed++);
    fake.send({ cmd: 'silence' });
    await delay(50);
    stream.write(Buffer.from([0xc0, 0xc1]));
    await until(() => closed === 1, 'the stream to close', 3000);
    assert.equal(down, 2);
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: a write that never finishes closes that unit only, while another unit is connected', async () => {
  const fake = await startBleFake({ units: [TX, RX] });
  const manager = managerFor(fake, { callTimeoutMs: 300, pingEveryMs: 60000 });
  const heard = new Set();
  manager.on('adv', (a) => heard.add(a.peripheral));
  try {
    await manager.startScan();
    await until(() => heard.has('radio-1') && heard.has('radio-2'), 'both units');
    const a = await manager.connect('radio-1');
    const b = await manager.connect('radio-2');
    let aClosed = 0, bClosed = 0, down = 0;
    a.on('close', () => aClosed++);
    b.on('close', () => bClosed++);
    manager.on('down', () => down++);
    // library calls stop finishing; one write is asked of the first unit only
    fake.send({ cmd: 'silence' });
    await until(() => fake.log.some((e) => e.what === 'did' && e.cmd === 'silence'), 'the library to go quiet');
    a.write(Buffer.from([0xc0, 0x00, 0xc1]));
    await until(() => aClosed === 1, 'the first unit to close', 3000);
    assert.equal(a.destroyed, true);
    // the worker still answers, and the other unit is untouched
    assert.equal((await manager.call('ping')).ok, true);
    assert.deepEqual([bClosed, b.destroyed, down, manager.running, manager.starts], [0, false, 0, true, 1]);
    assert.deepEqual([...manager.streams.keys()], ['radio-2']);
    // with no other unit connected, the same thing is given up on by replacing the worker
    b.write(Buffer.from([0xc0, 0x00, 0xc1]));
    await until(() => down === 1, 'the worker to be replaced', 3000);
    assert.equal(bClosed, 1);
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble: after the worker is replaced, a unit is connected to once the new worker has heard it', async () => {
  const fake = await startBleFake({ units: [{ ...TX, advEveryMs: 300 }] });
  const manager = managerFor(fake, { quickDeathMs: 0 });
  const units = new BluetoothUnits({ manager, store: new PairingStore(''), findMs: 4000 });
  try {
    await until(async () => (await units.seen()).length === 1, 'the unit');
    const down = new Promise((r) => manager.once('down', r));
    fake.send({ cmd: 'exit', code: 1 });
    await down;
    // heard a moment ago, but not by the worker that will make the connection
    assert.deepEqual((await units.seen()).map((u) => u.serial), [TX_SERIAL], 'still listed');
    const stream = await units.openStream(TX_SERIAL, modelById('bflt1'));
    assert.equal(stream.destroyed, false);
    assert.equal(fake.workers, 2);
    assert.equal(fake.log.filter((e) => e.what === 'connect').length, 1);
    stream.destroy();
  } finally {
    await units.rest();
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: a worker the system kills as it starts is left alone for a while, with a plain reason', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake, { retryMs: 400 });
  try {
    await manager.startScan();
    await until(() => fake.connected, 'the worker');
    let down = 0;
    manager.on('down', () => down++);
    fake.send({ cmd: 'abort' });
    await until(() => down === 1, 'the worker to be killed');
    assert.match(manager.problem, /Bluetooth cannot be used on this computer/);
    // not started again straight away
    assert.equal(await manager.startScan(), false);
    assert.equal(manager.running, false);
    assert.equal(manager.starts, 1);
    await assert.rejects(manager.connect('radio-1'), /Bluetooth cannot be used/);
    await delay(450);
    assert.equal(await manager.startScan(), true);
    assert.equal(manager.starts, 2);
  } finally {
    await manager.shutdown();
    await fake.close();
  }
});

test('ble manager: with no Bluetooth library the worker cannot start: nothing is found, and the reason is kept', async () => {
  const manager = new BleManager({ env: { ...process.env, WISYCOM_BLE_LIB: join(tmpdir(), 'no-such-bluetooth-library') } });
  const units = new BluetoothUnits({ manager, store: new PairingStore(''), findMs: 300 });
  await manager.startScan();
  await until(() => !manager.running, 'the worker to leave');
  assert.match(manager.problem, /Bluetooth library could not be loaded/);
  assert.deepEqual(await units.seen(), []);
  await assert.rejects(units.openStream(TX_SERIAL, modelById('bflt1')), /Bluetooth library could not be loaded/);
  await units.rest();
});

test('ble manager: Bluetooth switched off finds nothing and says so when a unit is opened', async () => {
  const fake = await startBleFake({ state: 'poweredOff', units: [TX] });
  const manager = managerFor(fake);
  const units = new BluetoothUnits({ manager, store: new PairingStore(''), findMs: 300 });
  try {
    assert.deepEqual(await units.seen(), []);
    await until(() => manager.state === 'poweredOff', 'the state');
    await assert.rejects(units.openStream(TX_SERIAL, modelById('bflt1')), /Bluetooth is switched off on this computer/);
    fake.send({ cmd: 'state', state: 'unauthorized' });
    await until(() => manager.state === 'unauthorized', 'the state');
    await assert.rejects(units.openStream(TX_SERIAL, modelById('bflt1')), /not allowed to use Bluetooth/);
  } finally {
    await units.rest();
    await fake.close();
  }
});

// ---------------------------------------------------------------- (e, f, g) through the adapter

const CONFIG = { bluetooth: true, broadcastDiscovery: false };

/** A Bluetooth side for the adapter with its own stand-in library, store folder and short waits. */
async function bluetoothSide(fakeConfig, { dir = tempDir(), ...options } = {}) {
  const fake = await startBleFake(fakeConfig);
  const manager = managerFor(fake);
  const store = new PairingStore(dir);
  const units = new BluetoothUnits({ manager, store, findMs: 1500, approvalMs: 600, ...options });
  await useBluetoothUnits(units);
  return { fake, manager, store, units, dir, stop: async () => { await useBluetoothUnits(null); await manager.shutdown(); await fake.close(); } };
}

/** An adapter with what it reports merged the way the host does. */
function adapterFor(id, modelId, config = CONFIG) {
  const adapter = createMonitoringAdapter({ id, product: productId(modelById(modelId)) }, config);
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => { state[k] = typeof v === 'object' && v && !Array.isArray(v) ? { ...state[k], ...v } : v; };
  adapter.onWarnings = (w) => warnings.push(...w);
  adapter.fatal = [];
  adapter.onFatal = (e) => adapter.fatal.push(e);
  return { adapter, state, warnings };
}

test('ble: a unit is found as bt:<serial>, paired, opened, set and heard from, through the adapter', async () => {
  const side = await bluetoothSide({ units: [TX, RX], notifyChunk: 20 });
  try {
    const found = await until(async () => {
      const list = (await discoverDevices(CONFIG)).filter((d) => d.id.startsWith('bt:'));
      return list.length === 2 ? list : null;
    }, 'both units');
    found.sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(found, [
      { id: `bt:${TX_SERIAL}`, name: 'BFLT1 FIBER TX', product: 'plugin:wisycom-rfof/bflt1', transport: { kind: 'bluetooth', serial: TX_SERIAL } },
      { id: `bt:${RX_SERIAL}`, name: 'BFLR1 FIBER RX', product: 'plugin:wisycom-rfof/bflr1', transport: { kind: 'bluetooth', serial: RX_SERIAL } },
    ]);
    // the id carries the serial number the unit advertises, never the radio's own name for it
    assert.equal(found.some((d) => JSON.stringify(d).includes('radio-')), false);

    const { adapter, state, warnings } = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    const info = await adapter.open();
    assert.equal(info.channelCount, 1);
    assert.deepEqual(info.identity, { model: 'BFLT1', firmware: '1.2.0', serial: '24150001' });
    assert.equal(state.connection.connected, true);
    assert.equal(state[UNIT].name, 'FIBER TX');
    assert.deepEqual(warnings, []);
    // pairing first, then the connection with the pairing value and the advertised token, then the session
    const value = (hashBytes(TX.passcode, Buffer.from(TX.pairingBytes, 'hex')) ^ TX.token) >>> 0;
    const le = Buffer.alloc(4); le.writeUInt32LE(value);
    await until(() => framesTo(side.fake, 'radio-1').length >= 5, 'the opening frames');
    assert.deepEqual(framesTo(side.fake, 'radio-1').slice(0, 5), ['6/0', `6/1 ${le.toString('hex')}`, '0/0', '2/0 003200', '0/15']);
    // the keep-alive starts once the connection is accepted
    await until(() => side.fake.log.filter((e) => e.what === 'write' && e.id === 'radio-1' && e.characteristic.startsWith('75a9f022')).length >= 2, 'a keep-alive', 3500);

    // a setting changed
    const from = side.fake.log.length;
    await adapter.setProperty({ propertyId: 'name', value: 'STAGE L' });
    await until(() => state[UNIT].name === 'STAGE L', 'the new name');
    await until(() => framesTo(side.fake, 'radio-1', from).length >= 3, 'the write and the saves');
    assert.ok(framesTo(side.fake, 'radio-1', from)[0].startsWith('64/1 00000000' + Buffer.from('STAGE L').toString('hex')));
    // status reports arrive by themselves
    await until(() => state[UNIT].voltage === 12, 'a status report');
    assert.equal(state[UNIT].link, true);

    // the other unit at the same time
    const other = adapterFor(`bt:${RX_SERIAL}`, 'bflr1');
    await other.adapter.open();
    assert.equal(other.state[UNIT].name, 'FIBER RX');
    // both stay listed while they are open
    const still = (await discoverDevices(CONFIG)).filter((d) => d.id.startsWith('bt:')).map((d) => d.id).sort();
    assert.deepEqual(still, [`bt:${RX_SERIAL}`, `bt:${TX_SERIAL}`].sort());

    // closing ends the session and lets the unit go
    const at = side.fake.log.length;
    await adapter.close();
    await until(() => side.fake.log.slice(at).some((e) => e.what === 'disconnect' && e.id === 'radio-1'), 'the disconnect');
    await until(() => framesTo(side.fake, 'radio-1', at).at(-1) === '0/1', 'the close');
    assert.equal(framesTo(side.fake, 'radio-1', at).at(-1), '0/1');
    assert.deepEqual(adapter.fatal, []);
    assert.equal(other.state.connection.connected, true);
    await other.adapter.close();

    // nothing kept about a unit shows in what was reported
    const reported = JSON.stringify([state, other.state, info]);
    for (const secret of [TX.passcode, value, hashBytes(TX.passcode, Buffer.from(TX.pairingBytes, 'hex'))]) assert.equal(reported.includes(String(secret)), false);
  } finally {
    await side.stop();
  }
});

test('ble: a pairing is kept and used again, also after a restart, without asking the unit to approve', async () => {
  const dir = tempDir();
  let side = await bluetoothSide({ units: [TX] }, { dir });
  try {
    const first = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await first.adapter.open();
    await first.adapter.close();
    const saved = JSON.parse(readFileSync(join(dir, 'bluetooth-units.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.units), [TX_SERIAL]);
    assert.equal(saved.units[TX_SERIAL].pc, TX.passcode);

    // again in the same run: no pairing request
    await until(() => side.fake.log.some((e) => e.what === 'disconnect'), 'the disconnect');
    let from = side.fake.log.length;
    const second = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await second.adapter.open();
    await until(() => framesTo(side.fake, 'radio-1', from).length > 0, 'the connection value');
    assert.equal(framesTo(side.fake, 'radio-1', from)[0].startsWith('6/1 '), true);
    assert.equal(framesTo(side.fake, 'radio-1', from).includes('6/0'), false);
    await second.adapter.close();
    await side.stop();

    // a new run with the same folder, and the unit advertising another token
    side = await bluetoothSide({ units: [{ ...TX, token: 0x7777, approve: 'manual' }] }, { dir });
    from = side.fake.log.length;
    const third = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await third.adapter.open();
    const le = Buffer.alloc(4); le.writeUInt32LE((hashBytes(TX.passcode, Buffer.from(TX.pairingBytes, 'hex')) ^ 0x7777) >>> 0);
    await until(() => framesTo(side.fake, 'radio-1', from).length > 0, 'the connection value');
    assert.equal(framesTo(side.fake, 'radio-1', from)[0], `6/1 ${le.toString('hex')}`);
    assert.deepEqual(third.warnings, []);
    await third.adapter.close();
  } finally {
    await side.stop();
  }
});

test('ble: a first connection waits for approval on the unit, and says so when none comes', async () => {
  const side = await bluetoothSide({ units: [{ ...TX, approve: 'manual' }] }, { approvalMs: 1500 });
  try {
    // approved while waiting
    const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    const opening = a.adapter.open();
    await until(() => framesTo(side.fake, 'radio-1').includes('6/0'), 'the pairing request');
    await delay(200);
    // nothing else is sent while waiting, and the keep-alive has not started
    assert.deepEqual(framesTo(side.fake, 'radio-1'), ['6/0']);
    assert.equal(side.fake.log.filter((e) => e.what === 'write' && e.characteristic.startsWith('75a9f022')).length, 1);
    side.fake.send({ cmd: 'approve', id: 'radio-1' });
    await opening;
    assert.equal(a.state.connection.connected, true);
    assert.equal(side.store.has(TX_SERIAL), true);
    await a.adapter.close();
  } finally {
    await side.stop();
  }
  const never = await bluetoothSide({ units: [{ ...RX, approve: 'manual' }] }, { approvalMs: 300 });
  try {
    const b = adapterFor(`bt:${RX_SERIAL}`, 'bflr1');
    await assert.rejects(b.adapter.open(), /Approve the connection on the BFLR1, then try again/);
    assert.equal(never.store.has(RX_SERIAL), false);
    // the failed open let the unit go
    await until(() => never.fake.log.some((e) => e.what === 'disconnect' && e.id === 'radio-2'), 'the disconnect');
    assert.equal(never.manager.streams.size, 0);
  } finally {
    await never.stop();
  }
});

test('ble: without a plugin folder the pairing lasts for the run, with a warning that says so', async () => {
  const side = await bluetoothSide({ units: [TX] }, { dir: '' });
  try {
    const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await a.adapter.open();
    assert.deepEqual(a.warnings.map((w) => w.id), ['bluetooth-pairing-not-kept']);
    assert.match(a.warnings[0].message, /approved on the unit again/);
    assert.equal(JSON.stringify(a.warnings).includes(String(TX.passcode)), false);
    await a.adapter.close();
    await until(() => side.fake.log.some((e) => e.what === 'disconnect'), 'the disconnect');
    const from = side.fake.log.length;
    const b = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await b.adapter.open();
    assert.equal(framesTo(side.fake, 'radio-1', from).includes('6/0'), false);
    await b.adapter.close();
  } finally {
    await side.stop();
  }
});

test('ble: a pairing that could not be written to the plugin folder opens with the same warning', async () => {
  const blocked = join(tempDir(), 'plain-file');
  writeFileSync(blocked, 'x');
  const side = await bluetoothSide({ units: [TX] }, { dir: blocked });
  try {
    const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await a.adapter.open();
    assert.deepEqual(a.warnings.map((w) => w.id), ['bluetooth-pairing-not-kept']);
    assert.match(a.warnings[0].message, /could not be kept .* approved on the unit again/);
    assert.equal(side.store.has(TX_SERIAL), true, 'kept for this run');
    await a.adapter.close();
  } finally {
    await side.stop();
  }
});

test('ble: a unit that refuses a kept pairing is forgotten, and so is one whose advertisements are no longer signed with it', async () => {
  const dir = tempDir();
  const pairing = { pc: TX.passcode, hash: hashBytes(TX.passcode, Buffer.from(TX.pairingBytes, 'hex')) };
  new PairingStore(dir).set(TX_SERIAL, pairing);
  // the unit has another passcode now but still signs as before: the connection is refused as closed
  let side = await bluetoothSide({ units: [{ ...TX, passcode: 0x11111111, signs: TX.passcode }] }, { dir });
  try {
    const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await assert.rejects(a.adapter.open(), /no longer accepts this computer/);
    assert.equal(side.store.has(TX_SERIAL), false);
    assert.equal(existsSync(join(dir, 'bluetooth-units.json')), true);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'bluetooth-units.json'), 'utf8')).units, {});
    // the next open pairs anew
    await until(() => side.fake.log.some((e) => e.what === 'disconnect'), 'the disconnect');
    const from = side.fake.log.length;
    side.fake.send({ cmd: 'set', id: 'radio-1', values: { signs: null } });
    const b = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await b.adapter.open();
    await until(() => framesTo(side.fake, 'radio-1', from).length > 0, 'the pairing request');
    assert.equal(framesTo(side.fake, 'radio-1', from)[0], '6/0');
    assert.equal(side.store.get(TX_SERIAL).pc, 0x11111111);
    await b.adapter.close();
  } finally {
    await side.stop();
  }
  // a kept pairing, and a unit that signs with another passcode: the pairing goes when it is heard
  new PairingStore(dir).set(TX_SERIAL, pairing);
  side = await bluetoothSide({ units: [{ ...TX, passcode: 0x22222200 }] }, { dir });
  try {
    await discoverDevices(CONFIG);
    await until(() => !side.store.has(TX_SERIAL), 'the pairing to be forgotten');
  } finally {
    await side.stop();
  }
});

test('ble: a unit is not connected to with old firmware, with pairing off, from too far away, or as the wrong model', async () => {
  const side = await bluetoothSide({ units: [
    { ...TX, firmware: { major: 1, minor: 1, revision: 0, rc: 1 } },
    { ...RX, pairingEnabled: false },
  ] }, { findMs: 400 });
  try {
    const old = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await assert.rejects(old.adapter.open(), /BFLT1 firmware 1\.1\.0-rc1 is not supported over Bluetooth: 1\.1\.0-rc2 or later is needed/);
    const off = adapterFor(`bt:${RX_SERIAL}`, 'bflr1');
    await assert.rejects(off.adapter.open(), /Pairing is switched off on BFLR1/);
    const wrong = adapterFor(`bt:${RX_SERIAL}`, 'bflt1');
    await assert.rejects(wrong.adapter.open(), /is a BFLR1, not a BFLT1/);
    const absent = adapterFor('bt:990100001', 'bflt1');
    await assert.rejects(absent.adapter.open(), /was not found over Bluetooth/);
    // none of these connected
    assert.equal(side.fake.log.some((e) => e.what === 'connect'), false);

    // an unpaired unit heard weakly is not paired with; a paired one is connected to all the same
    side.fake.send({ cmd: 'set', id: 'radio-2', values: { pairingEnabled: true, rssi: -80 } });
    await delay(200);
    await assert.rejects(off.adapter.open(), /too far away to pair/);
    side.store.set(RX_SERIAL, { pc: RX.passcode, hash: hashBytes(RX.passcode, Buffer.from(RX.pairingBytes, 'hex')) });
    await off.adapter.open();
    await off.adapter.close();
    // a paired unit is connected to with pairing switched off as well
    await until(() => side.fake.log.some((e) => e.what === 'disconnect'), 'the disconnect');
    side.fake.send({ cmd: 'set', id: 'radio-2', values: { pairingEnabled: false, rssi: -50 } });
    await delay(200);
    await off.adapter.open();
    await off.adapter.close();
  } finally {
    await side.stop();
  }
});

test('ble: a unit that goes away while open is reported as lost', async () => {
  const side = await bluetoothSide({ units: [TX] });
  try {
    const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1');
    await a.adapter.open();
    side.fake.send({ cmd: 'drop', id: 'radio-1' });
    await until(() => a.adapter.fatal.length === 1, 'the loss');
    assert.match(a.adapter.fatal[0].message, new RegExp(`lost the connection to bt:${TX_SERIAL}`));
    await a.adapter.close();
  } finally {
    await side.stop();
  }
});

test('ble: with "Bluetooth discovery" off nothing touches Bluetooth, and a Bluetooth unit is refused plainly', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake);
  const units = new BluetoothUnits({ manager, store: new PairingStore(''), findMs: 300 });
  await useBluetoothUnits(units);
  try {
    for (const config of [{ broadcastDiscovery: false }, { broadcastDiscovery: false, bluetooth: false }, { broadcastDiscovery: false, bluetooth: 'yes' }]) {
      assert.deepEqual((await discoverDevices(config)).filter((d) => d.id.startsWith('bt:')), []);
      const a = adapterFor(`bt:${TX_SERIAL}`, 'bflt1', config);
      await assert.rejects(a.adapter.open(), /Bluetooth is off: turn on "Bluetooth discovery" in the plugin settings/);
    }
    assert.equal(manager.running, false);
    assert.equal(manager.starts, 0);
    assert.equal(fake.workers, 0);
    // switched on, units are found; switched off again, the worker is stopped and the list is empty
    await until(async () => (await discoverDevices(CONFIG)).some((d) => d.id === `bt:${TX_SERIAL}`), 'the unit');
    assert.equal(manager.running, true);
    assert.deepEqual((await discoverDevices({ broadcastDiscovery: false })).filter((d) => d.id.startsWith('bt:')), []);
    assert.equal(manager.running, false);
    // a model that is not a Bluetooth unit is refused under a Bluetooth id
    const odd = adapterFor('bt:123', 'matf', CONFIG);
    await assert.rejects(odd.adapter.open(), /MATF does not connect over Bluetooth/);
  } finally {
    await useBluetoothUnits(null);
    await manager.shutdown();
    await fake.close();
  }
});

test('ble: scanning stops by itself when nothing asks for units any more', async () => {
  const fake = await startBleFake({ units: [TX] });
  const manager = managerFor(fake);
  const units = new BluetoothUnits({ manager, store: new PairingStore(''), idleMs: 300 });
  try {
    await until(async () => (await units.seen()).length === 1, 'the unit');
    assert.equal(manager.running, true);
    await until(() => !manager.running, 'the worker to be stopped', 3000);
  } finally {
    await units.rest();
    await fake.close();
  }
});

test('ble: the plugin setting is in the manifest, off by default', () => {
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const field = manifest.pluginConfigFields.find((f) => f.id === 'bluetooth');
  assert.equal(field.label, 'Bluetooth discovery');
  assert.equal(field.type, 'checkbox');
  assert.equal(field.default, false);
});
