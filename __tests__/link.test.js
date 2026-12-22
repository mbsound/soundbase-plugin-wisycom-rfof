// The connection to a unit: one socket however many devices open it at once,
// what counts as the answer to a request, replies that arrive in two steps,
// resends, and noticing a unit that has gone quiet.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { Link, LinkPool } from '../driver/link.js';
import * as slip from '../driver/wire/slip.js';
import * as netv2 from '../driver/wire/netv2.js';
import * as netv21 from '../driver/wire/netv21.js';
import { decodeVersion } from '../driver/identify.js';
import { echo } from '../driver/tibbo.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scripted unit: `on(req, send)` decides what goes back for each request. */
async function unit(on) {
  const sockets = new Set();
  let accepted = 0;
  const requests = [];
  const server = net.createServer((s) => {
    accepted++;
    sockets.add(s);
    const dec = new slip.Decoder((raw) => {
      const req = netv21.parse(raw) ?? netv2.parse(raw);
      if (!req) return;
      requests.push(req);
      const send = (o) => {
        const base = { src: req.dst, dst: req.src, token: req.token, status: 0x40, cmd: req.cmd, payload: Buffer.alloc(0), ...o };
        const m = req.protocol === 'netv21' ? netv21.build({ group: req.group, ...base }) : netv2.build(base);
        s.write(slip.encode(m));
      };
      on(req, send, requests.length);
    });
    s.on('data', (d) => dec.push(d));
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port, requests,
    accepted: () => accepted, open: () => sockets.size,
    waitAccepted: () => accepted ? Promise.resolve() : new Promise((r) => server.once('connection', r)),
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

test('devices opening one shared connection at the same moment get a single socket', async () => {
  const u = await unit((req, send) => send({ payload: Buffer.from([1]) }));
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 300, tries: 1 });
  try {
    await Promise.all([link.connect(), link.connect(), link.connect()]);
    await link.connect();
    await delay(30);
    assert.equal(u.accepted(), 1);
    assert.deepEqual([...(await link.netv2(0, 0x02, null))], [1]);
  } finally {
    link.close();
    await u.close();
  }
});

test('closing while a connect is under way leaves no socket behind', async () => {
  const u = await unit(() => {});
  const link = new Link({ host: '127.0.0.1', port: u.port });
  const p = link.connect();
  link.close();
  await assert.rejects(p);
  await delay(50);
  assert.equal(u.open(), 0);
  await u.close();
});

test('NETv2 event survives overlapping NETv21 parsing while idle and during a NETv21 request', async () => {
  const event = Buffer.from('01fe0204800c0000000075', 'hex');
  let peer;
  let accepted;
  const peerReady = new Promise((r) => { accepted = r; });
  const server = net.createServer((s) => {
    peer = s;
    accepted();
    const decoder = new slip.Decoder((raw) => {
      const req = netv21.parse(raw);
      s.write(slip.encode(event));
      s.write(slip.encode(netv21.build({ src: req.dst, dst: req.src, token: req.token, status: 0x40, group: req.group, cmd: req.cmd })));
    });
    s.on('data', (d) => decoder.push(d));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const link = new Link({ host: '127.0.0.1', port: server.address().port, timeoutMs: 300, tries: 1 });
  try {
    await link.connect();
    await peerReady; // the server may see the connection a moment after the client does
    const idle = new Promise((r) => link.once('event', r));
    peer.write(slip.encode(event));
    assert.equal((await idle).protocol, 'netv2');
    const active = new Promise((r) => link.once('event', r));
    await link.netv21(0, 0, 2, null);
    assert.equal((await active).protocol, 'netv2');
  } finally {
    link.close();
    await new Promise((r) => server.close(r));
  }
});

test('only an acknowledgement from the unit asked, to the command sent, answers a request', async () => {
  const events = [], stray = [];
  const u = await unit((req, send) => {
    send({ status: 0x80, payload: Buffer.from([0xee]) });                 // an event carrying the same token
    send({ status: 0x00, payload: Buffer.from([0xdd]) });                 // not an acknowledgement
    send({ src: 9, payload: Buffer.from([0xcc]) });                       // another address
    send({ cmd: req.cmd + 1, payload: Buffer.from([0xbb]) });             // another command
    send({ payload: Buffer.from([0x01]) });                               // the answer
  });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 400, tries: 1 });
  link.on('event', (m) => events.push(m.payload[0]));
  link.on('unsolicited', (m) => stray.push(m.payload[0]));
  try {
    await link.connect();
    assert.deepEqual([...(await link.netv2(3, 0x20, null))], [1]);
    assert.deepEqual(events, [0xee]);
    assert.deepEqual(stray, [0xdd, 0xcc, 0xbb]);
    // NETv21: the group must match too
    assert.deepEqual([...(await link.netv21(3, 0x40, 1, null))], [1]);
  } finally {
    link.close();
    await u.close();
  }
});

test('a pending acknowledgement keeps the request open until the real answer arrives', async () => {
  const u = await unit((req, send, n) => {
    if (n !== 1) return send({ payload: Buffer.from([2]) });
    send({ status: 0x40 | 17, payload: Buffer.from([0xaa]) });
    setTimeout(() => send({ payload: Buffer.from([0x07]) }), 250); // later than the request's own timeout
  });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 100, tries: 1 });
  try {
    await link.connect();
    const first = link.netv21(0, 3, 1, null);
    const second = link.netv21(0, 0, 2, null); // must wait its turn behind the pending one
    assert.deepEqual([...(await first)], [7]);
    assert.deepEqual([...(await second)], [2]);
    assert.equal(u.requests.length, 2, 'the pending request was not sent again');
  } finally {
    link.close();
    await u.close();
  }
});

test('a resend repeats the same token, and a late answer to the first send counts', async () => {
  const u = await unit((req, send, n) => { if (n === 2) send({ payload: Buffer.from([5]) }); });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 120, tries: 3 });
  try {
    await link.connect();
    assert.deepEqual([...(await link.netv2(0, 0x06, null))], [5]);
    assert.equal(u.requests.length, 2);
    assert.equal(u.requests[0].token, u.requests[1].token);
  } finally {
    link.close();
    await u.close();
  }
});

test('a unit that stops answering is dropped, so the devices behind it are told', async () => {
  const u = await unit(() => {}); // accepts, never answers
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 40, tries: 1, silentRequests: 3, silentMs: 100 });
  let lost = 0;
  link.on('lost', () => lost++);
  try {
    await link.connect();
    for (let i = 0; i < 6 && !lost; i++) await link.netv2(0, 0x0d, null).catch(() => {});
    await delay(30);
    assert.equal(lost, 1);
    assert.equal(link.connected, false);
  } finally {
    link.close();
    await u.close();
  }
});

test('a unit that answers some requests is not dropped for the ones it ignores', async () => {
  const u = await unit((req, send) => { if (req.cmd === 0x0d) send({ payload: Buffer.from([1]) }); });
  const link = new Link({ host: '127.0.0.1', port: u.port, timeoutMs: 30, tries: 1, silentRequests: 2, silentMs: 60 });
  let lost = 0;
  link.on('lost', () => lost++);
  try {
    await link.connect();
    for (let i = 0; i < 8; i++) {
      await link.netv2(0, 0x55, null).catch(() => {}); // never answered
      await link.netv2(0, 0x0d, null);                  // answered
    }
    assert.equal(lost, 0);
  } finally {
    link.close();
    await u.close();
  }
});

test('a partial frame from before a reconnect does not corrupt the first answer after it', async () => {
  let n = 0;
  const server = net.createServer((s) => {
    n++;
    if (n === 1) { s.write(Buffer.from([slip.BOF, 0x01, 0x02])); setTimeout(() => s.destroy(), 20); return; }
    const dec = new slip.Decoder((raw) => {
      const req = netv2.parse(raw);
      s.write(slip.encode(netv2.build({ src: req.dst, dst: req.src, token: req.token, status: 0x40, cmd: req.cmd, payload: Buffer.from([9]) })));
    });
    s.on('data', (d) => dec.push(d));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const link = new Link({ host: '127.0.0.1', port: server.address().port, timeoutMs: 300, tries: 1 });
  try {
    await link.connect();
    await new Promise((r) => link.once('lost', r));
    await link.connect();
    assert.deepEqual([...(await link.netv2(0, 0x02, null))], [9]);
  } finally {
    link.close();
    await new Promise((r) => server.close(r));
  }
});

test('probe ownership delays all pooled connects and adapter ownership blocks probes', async () => {
  for (const [host, port] of [['192.0.2.9', 2101], [{ path: '/dev/test-port' }, undefined]]) {
    const pool = new LinkPool();
    let finish;
    let connecting = 0;
    class TestLink {
      connect() { connecting++; return Promise.resolve(); }
      close() {}
    }
    const probe = pool.startProbe(host, port, () => new Promise((resolve) => { finish = resolve; }));
    assert.ok(probe);
    assert.equal(pool.startProbe(host, port, () => {}), null);
    const link = pool.acquire(host, port, { LinkClass: TestLink });
    const first = link.connect();
    const second = link.connect();
    await Promise.resolve();
    assert.equal(connecting, 0);
    finish();
    await Promise.all([probe, first, second]);
    assert.equal(connecting, 1);
    assert.equal(pool.startProbe(host, port, () => {}), null);
    pool.release(link);
    await pool.startProbe(host, port, () => {});
  }
});

test('a released link cannot connect when its pending probe completes', async () => {
  const pool = new LinkPool();
  let finish, connecting = 0;
  class TestLink { connect() { connecting++; } close() {} }
  const probe = pool.startProbe('192.0.2.9', 2101, () => new Promise((resolve) => { finish = resolve; }));
  const link = pool.acquire('192.0.2.9', 2101, { LinkClass: TestLink });
  const opening = link.connect();
  await Promise.resolve();
  pool.release(link);
  finish();
  await probe;
  await assert.rejects(opening, /link closed/);
  assert.equal(connecting, 0);
});

test('failed probes release endpoint ownership and let waiting links connect', async () => {
  const pool = new LinkPool();
  let rejectProbe, connecting = 0;
  class TestLink { connect() { connecting++; } close() {} }
  const probe = pool.startProbe('192.0.2.9', 2101, () => new Promise((_, reject) => { rejectProbe = reject; }));
  const link = pool.acquire('192.0.2.9', 2101, { LinkClass: TestLink });
  const opening = link.connect();
  await Promise.resolve();
  rejectProbe(new Error('probe failed'));
  await assert.rejects(probe, /probe failed/);
  await opening;
  assert.equal(connecting, 1);
  pool.release(link);
});

test('a pooled TCP link waits until a real probe socket closes', async () => {
  const u = await unit(() => {});
  const pool = new LinkPool();
  let ready, finish;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  const probe = pool.startProbe('127.0.0.1', u.port, async () => {
    const link = new Link({ host: '127.0.0.1', port: u.port });
    await link.connect();
    ready();
    await new Promise((resolve) => { finish = resolve; });
    const socket = link.socket;
    const closed = new Promise((resolve) => socket.once('close', resolve));
    link.close();
    await closed;
  });
  await readyPromise;
  const link = pool.acquire('127.0.0.1', u.port);
  try {
    const opening = link.connect();
    await delay(30);
    assert.equal(u.accepted(), 1);
    finish();
    await probe;
    await opening;
    await delay(30);
    assert.equal(u.accepted(), 2);
    assert.equal(u.open(), 1);
  } finally {
    pool.release(link);
    await u.close();
  }
});

test('a NETv21 message with bytes after its declared payload is still read', () => {
  const m = netv21.build({ dst: 0xfe, src: 0, token: 7, status: 0x40, group: 0, cmd: 2, payload: Buffer.from([1, 2, 3]) });
  const padded = Buffer.concat([m, Buffer.from([0, 0])]);
  const p = netv21.parse(padded);
  assert.deepEqual([...p.payload], [1, 2, 3]);
  assert.equal(netv21.parse(m.subarray(0, m.length - 1)), null, 'a short message is refused');
});

test('firmware versions read as major.minor.patch with a release-candidate suffix', () => {
  assert.equal(decodeVersion(Buffer.from([0xff, 9, 2, 0, 0])).text, '2.9.0');
  assert.equal(decodeVersion(Buffer.from([3, 15, 1])).text, '1.15.0-rc3');
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 7, 1, 4, 0])), { major: 1, minor: 7, patch: 0, rc: 255, text: '1.7.0' }, 'no patch byte');
  assert.deepEqual(decodeVersion(Buffer.from([0xff, 2, 4, 1, 2]), 0, { fiveByte: true }), { major: 1, minor: 4, patch: 2, rc: 255, text: '1.4.2' }, 'the five-byte layout');
  assert.equal(decodeVersion(Buffer.from([1, 2])), null);
});

test('a unit that answers the echo once per data port is listed once, at its lowest port', async () => {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, rinfo) => {
    for (const port of [2103, 2101, 2102]) {
      sock.send(Buffer.from(`A0.36.119.1.2.3/${port}/NT*I_/**/Owner/Charger`, 'latin1'), rinfo.port, rinfo.address);
    }
  });
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  try {
    const found = await echo({ targets: ['127.0.0.1'], broadcast: false, port: sock.address().port, timeoutMs: 500 });
    assert.equal(found.length, 1);
    assert.equal(found[0].dataPort, 2101);
    assert.deepEqual(found[0].ports, [2101, 2102, 2103]);
  } finally {
    sock.close();
  }
});
