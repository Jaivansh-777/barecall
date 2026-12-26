import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dgram from 'node:dgram';
import { attachWebSocket } from '../server/ws.js';
import { MemoryStore, RedisStore } from '../server/store.js';
import { decodeReply, encodeCommand } from '../server/redis.js';
import { Signaling } from '../server/signaling.js';
import { TurnServer, turnCredentials } from '../server/turn.js';
import { createToken, verifyToken } from '../server/token.js';
import { ATTR, CLASS, METHOD, build, longTermKey, parse, readXorAddress, verifyIntegrity, xorAddress } from '../server/stun.js';

const SECRET = 'test-secret';

test('STUN matches the RFC 5769 sample request', () => {
  const raw = Buffer.from('000100582112a442b7e7a701bc34d686fa87dfae802200105354554e207465737420636c69656e74002400046e0001ff80290008932ff9b151263b36000600096576746a3a68367659202020000800149aeaa70cbfd8cb56781ef2b5b2d3f249c1b571a280280004e57a3bcf', 'hex');
  const m = parse(raw);
  assert.equal(m.attrs.get(ATTR.USERNAME).toString(), 'evtj:h6vY');
  assert.ok(verifyIntegrity(m, Buffer.from('VOkJxbRl1RmTxUk/WvJxBt')));
  assert.ok(!verifyIntegrity(m, Buffer.from('wrong')));
  assert.deepEqual(readXorAddress(Buffer.from('0001a147e112a643', 'hex')), { ip: '192.0.2.1', port: 32853 });
});

test('tokens: valid, tampered, expired', () => {
  const t = createToken({ userId: 'a' }, SECRET);
  assert.equal(verifyToken(t, SECRET).userId, 'a');
  assert.equal(verifyToken(t, 'other'), null);
  assert.equal(verifyToken(`x${t}`, SECRET), null);
  assert.equal(verifyToken(createToken({ userId: 'a', ttl: -1 }, SECRET), SECRET), null);
});

function turnClient(port) {
  const s = dgram.createSocket('udp4');
  const waiting = new Map(); const packets = [];
  s.on('message', (b) => { const m = parse(b); const w = m && waiting.get(m.txid.toString('hex')); if (w) w(m); else packets.push(b); });
  let auth = null; let n = 0;
  const raw = (method, attrs, key) => new Promise((ok, no) => {
    const tx = Buffer.alloc(12); tx.writeUInt32BE(++n, 8); tx.writeUInt32BE(port, 0);
    const t = setTimeout(() => no(new Error('no reply')), 1500);
    waiting.set(tx.toString('hex'), (m) => { clearTimeout(t); ok(m); });
    s.send(build(method, CLASS.REQUEST, tx, attrs, key), port, '127.0.0.1');
  });
  return {
    s, packets, raw,
    async login({ username, credential }) {
      const c = await raw(METHOD.ALLOCATE, [[ATTR.TRANSPORT, Buffer.from([17, 0, 0, 0])]]);
      assert.equal(code(c), 401);
      const realm = c.attrs.get(ATTR.REALM).toString();
      auth = { key: longTermKey(username, realm, credential), attrs: [[ATTR.USERNAME, username], [ATTR.REALM, realm], [ATTR.NONCE, Buffer.from(c.attrs.get(ATTR.NONCE))]] };
    },
    req: (method, attrs) => raw(method, [...attrs, ...auth.attrs], auth.key),
  };
}
const code = (m) => { const e = m.attrs.get(ATTR.ERROR); return e ? e[2] * 100 + e[3] : 0; };
const UDP = [[ATTR.TRANSPORT, Buffer.from([17, 0, 0, 0])]];

test('TURN: auth, private-network block, relay between two clients, no leak without permission', async () => {
  const turn = new TurnServer({ secret: SECRET, externalIp: '127.0.0.1', port: 34780, minPort: 34800, maxPort: 34820, perUser: 2 });
  await turn.listen();
  const [a, b, bad] = [turnClient(34780), turnClient(34780), turnClient(34780)];
  try {
    assert.equal((await a.raw(METHOD.BINDING, [])).cls, CLASS.SUCCESS);
    await bad.login({ username: '9999999999:x', credential: 'nope' });
    assert.equal(code(await bad.req(METHOD.ALLOCATE, UDP)), 401);
    await bad.login(turnCredentials(SECRET, 'x', -10));
    assert.equal(code(await bad.req(METHOD.ALLOCATE, UDP)), 401, 'expired');
    await a.login(turnCredentials(SECRET, 'a')); await b.login(turnCredentials(SECRET, 'b'));
    const ra = readXorAddress((await a.req(METHOD.ALLOCATE, UDP)).attrs.get(ATTR.RELAYED));
    const rb = readXorAddress((await b.req(METHOD.ALLOCATE, UDP)).attrs.get(ATTR.RELAYED));
    for (const ip of ['192.168.1.1', '10.0.0.1', '169.254.169.254', '127.0.0.2']) {
      assert.equal(code(await a.req(METHOD.PERMISSION, [[ATTR.PEER, xorAddress(ip, 80)]])), 403, ip);
    }
    const chan = Buffer.from([0x40, 0, 0, 0]);
    assert.equal(code(await a.req(METHOD.CHANNEL, [[ATTR.CHANNEL, chan], [ATTR.PEER, xorAddress(rb.ip, rb.port)]])), 0);
    const send = () => a.s.send(Buffer.concat([Buffer.from([0x40, 0, 0, 5]), Buffer.from('hello')]), 34780, '127.0.0.1');
    send(); await new Promise((r) => setTimeout(r, 100));
    assert.equal(b.packets.length, 0, 'b has not allowed a yet');
    await b.req(METHOD.PERMISSION, [[ATTR.PEER, xorAddress(ra.ip, ra.port)]]);
    send(); await new Promise((r) => setTimeout(r, 100));
    const m = parse(b.packets[0]);
    assert.equal(m.method, METHOD.DATA);
    assert.equal(m.attrs.get(ATTR.DATA).toString(), 'hello');
    assert.deepEqual(readXorAddress(m.attrs.get(ATTR.PEER)), ra);
    assert.equal(code(await a.req(METHOD.REFRESH, [[ATTR.LIFETIME, Buffer.alloc(4)]])), 0);
    assert.equal(turn.allocations.size, 1);
  } finally { for (const c of [a, b, bad]) c.s.close(); turn.close(); }
});

test('redis wire format', () => {
  assert.equal(encodeCommand(['SET', 'k', '\u20b9']), '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$3\r\n\u20b9\r\n');
  const b = Buffer.from('*3\r\n$2\r\nhi\r\n:5\r\n$-1\r\n+OK\r\n');
  assert.deepEqual(decodeReply(b), [['hi', 5, null], b.length - 5]);
  for (let i = 1; i < b.length - 5; i++) assert.equal(decodeReply(b.subarray(0, i)), null, `cut at ${i}`);
});

// Two servers share one store and users alternate between them, as on Vercel.
// Memory always runs; set REDIS_URL to also run everything on a real Redis.
const backends = { memory: () => { const s = new MemoryStore(); return [s, s]; } };
if (process.env.REDIS_URL) backends.redis = () => { const p = `t${Math.random()}:`; return [new RedisStore(process.env.REDIS_URL, p), new RedisStore(process.env.REDIS_URL, p)]; };

for (const [backend, make] of Object.entries(backends)) {
  const run = (name, opts, fn) => test(`${backend}: ${name}`, async () => {
    const stores = make();
    const servers = [];
    for (const store of stores) {
      const server = http.createServer();
      const sig = new Signaling({ secret: SECRET, iceFor: () => [], store, ...opts });
      attachWebSocket(server, null, (c, r) => sig.connect(c, r));
      await new Promise((r) => server.listen(0, r));
      servers.push(server);
    }
    const open = []; let turn = 0;
    const raw = async () => { const ws = new WebSocket(`ws://127.0.0.1:${servers[turn++ % 2].address().port}/ws`); open.push(ws); await new Promise((r) => { ws.onopen = r; }); return ws; };
    const user = async (userId, resume, rooms = '*') => {
      const ws = await raw();
      const inbox = []; let wake = () => {};
      ws.onmessage = (e) => { inbox.push(JSON.parse(e.data)); wake(); };
      const c = {
        ws, inbox, say: (m) => ws.send(JSON.stringify(m)),
        async next(type) {
          const end = Date.now() + 3000;
          for (;;) {
            const i = inbox.findIndex((m) => m.type === type);
            if (i >= 0) return inbox.splice(i, 1)[0];
            if (Date.now() > end) throw new Error(`${userId}: no ${type}, have ${inbox.map((m) => m.type)}`);
            await new Promise((r) => { wake = r; setTimeout(r, 100); });
          }
        },
      };
      c.say({ type: 'auth', token: createToken({ userId, rooms }, SECRET), resume });
      c.me = await c.next('welcome');
      return c;
    };
    try { await fn(user, stores[0], raw); }
    finally {
      open.forEach((w) => w.close());
      await new Promise((r) => setTimeout(r, 150));
      servers.forEach((s) => { s.closeAllConnections(); s.close(); });
      stores.forEach((s) => s.close?.());
    }
  });

  run('call flow: ring, accept, signal, hang up, busy, offline', {}, async (user, store) => {
    const a = await user('a'); const b = await user('b'); const b2 = await user('b'); const c = await user('c');
    a.say({ type: 'call', id: 1, to: ['nobody'] });
    assert.equal((await a.next('reply')).error, 'offline');
    a.say({ type: 'online', id: 9, users: ['b', 'zzz'] });
    assert.deepEqual((await a.next('reply')).online, ['b']);
    a.say({ type: 'call', id: 2, to: ['b'], video: true });
    const { callId } = await a.next('reply');
    assert.equal((await b.next('incoming')).from.userId, 'a'); await b2.next('incoming');
    const late = await user('b');
    assert.equal((await late.next('incoming')).callId, callId, 'a tab opened mid-ring rings too');
    for (const type of ['accept', 'signal']) c.say({ type, id: 1, callId, to: a.me.peerId, data: 'x' });
    assert.equal((await c.next('reply')).error, 'call-ended', 'a stranger cannot take the call');
    b.say({ type: 'accept', id: 1, callId });
    assert.equal((await b.next('reply')).peers[0].userId, 'a');
    assert.equal((await b2.next('incoming-ended')).reason, 'answered-elsewhere');
    await a.next('peer-join');
    c.say({ type: 'signal', to: a.me.peerId, data: 'x' });
    b.say({ type: 'signal', to: a.me.peerId, data: 'y'.repeat(70000) });
    for (let i = 0; i < 30; i++) b.say({ type: 'signal', to: a.me.peerId, data: i });
    assert.equal((await a.next('signal')).data.length, 70000, 'big frame, and not the stranger\'s');
    for (let i = 0; i < 30; i++) assert.equal((await a.next('signal')).data, i, 'in order');
    b.say({ type: 'media', media: { mic: true } });
    assert.equal((await a.next('media')).media.mic, true);
    c.say({ type: 'call', id: 2, to: ['a'] });
    assert.equal((await c.next('reply')).error, 'busy');
    b.say({ type: 'leave' });
    assert.equal((await a.next('ended')).reason, 'hangup');
    assert.equal(await store.lock(() => store.get(`c:${callId}`)), null);
  });

  run('reject, no answer, cancel', { ringMs: 300 }, async (user) => {
    const a = await user('a'); const b = await user('b');
    a.say({ type: 'call', id: 1, to: ['b'] });
    b.say({ type: 'reject', callId: (await b.next('incoming')).callId });
    assert.equal((await a.next('ended')).reason, 'rejected');
    a.say({ type: 'call', id: 2, to: ['b'] }); await b.next('incoming');
    assert.equal((await a.next('ended')).reason, 'no-answer');
    assert.equal((await b.next('incoming-ended')).reason, 'missed');
    a.say({ type: 'call', id: 3, to: ['b'] }); await b.next('incoming');
    a.say({ type: 'leave' });
    assert.equal((await b.next('incoming-ended')).reason, 'cancelled');
  });

  run('caller vanishes while ringing', { graceMs: 200 }, async (user) => {
    const a = await user('a'); const b = await user('b');
    a.say({ type: 'call', id: 1, to: ['b'] }); await b.next('incoming');
    a.ws.close();
    assert.equal((await b.next('incoming-ended')).reason, 'cancelled');
  });

  run('two devices answer at once, only one gets the call', {}, async (user) => {
    const a = await user('a'); const b = await user('b'); const b2 = await user('b');
    a.say({ type: 'call', id: 1, to: ['b'] });
    const { callId } = await a.next('reply');
    await b.next('incoming'); await b2.next('incoming');
    for (const x of [b, b2]) x.say({ type: 'accept', id: 1, callId });
    const got = await Promise.all([b.next('reply'), b2.next('reply')]);
    assert.deepEqual(got.map((r) => r.error || 'in').sort(), ['call-ended', 'in']);
  });

  run('a dropped connection can resume its call; a lost one ends it', { graceMs: 500 }, async (user) => {
    const a = await user('a'); const b = await user('b');
    a.say({ type: 'join', id: 1, room: 'r' }); await a.next('reply');
    b.say({ type: 'join', id: 1, room: 'r' }); await b.next('reply');
    b.ws.close(); await new Promise((r) => setTimeout(r, 100));
    a.say({ type: 'signal', to: b.me.peerId, data: 'queued' });
    const back = await user('b', b.me.resume);
    assert.equal(back.me.resumed, true);
    assert.equal(back.me.call.peers[0].userId, 'a');
    assert.equal((await back.next('signal')).data, 'queued');
    assert.equal((await user('c', b.me.resume)).me.resumed, false, 'someone else cannot take the session');
    back.ws.close();
    assert.equal((await a.next('peer-leave')).reason, 'disconnected');
  });

  run('handover to a new connection while the old one is still open', { graceMs: 300 }, async (user) => {
    const a = await user('a'); const b = await user('b');
    a.say({ type: 'join', id: 1, room: 'r' }); await a.next('reply');
    b.say({ type: 'join', id: 1, room: 'r' }); await b.next('reply');
    const closed = new Promise((r) => { b.ws.onclose = r; });
    const b2 = await user('b', b.me.resume);
    assert.equal((await closed).code, 4409);
    a.say({ type: 'signal', to: b.me.peerId, data: 'hi' });
    assert.equal((await b2.next('signal')).data, 'hi');
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!a.inbox.some((m) => m.type === 'peer-leave'), 'nobody saw them leave');
  });

  run('someone vanishes while the other side is changing connections', { graceMs: 700 }, async (user) => {
    let a = await user('a'); const b = await user('b');
    a.say({ type: 'join', id: 1, room: 'r' }); await a.next('reply');
    b.say({ type: 'join', id: 1, room: 'r' }); await b.next('reply');
    b.ws.close();
    const seen = [a.inbox];
    for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 250)); a = await user('a', a.me.resume); seen.push(a.inbox); }
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(seen.flat().filter((m) => m.type === 'peer-leave').length, 1);
  });

  run('rooms: only those named in the token', {}, async (user) => {
    const a = await user('a', undefined, ['team']); const b = await user('b', undefined, []);
    a.say({ type: 'join', id: 1, room: 'other' });
    assert.equal((await a.next('reply')).error, 'room-forbidden');
    a.say({ type: 'join', id: 2, room: 'team' });
    assert.equal((await a.next('reply')).callId, 'room:team');
    b.say({ type: 'join', id: 1, room: 'team' });
    assert.equal((await b.next('reply')).error, 'room-forbidden');
    // A resumed session follows the new token, not the old one.
    const again = await user('a', a.me.resume, []);
    again.say({ type: 'leave' }); again.say({ type: 'join', id: 3, room: 'team' });
    assert.equal((await again.next('reply')).error, 'room-forbidden');
  });

  run('bad logins are refused', {}, async (user, store, raw) => {
    const ws = await raw();
    ws.send(JSON.stringify({ type: 'auth', token: 'junk' }));
    assert.equal((await new Promise((r) => { ws.onclose = r; })).code, 4401);
  });
}
