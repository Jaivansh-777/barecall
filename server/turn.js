// STUN + TURN server (RFC 5389 / RFC 5766) over UDP, TCP and optionally TLS.
// STUN tells a client its public address. TURN relays media when two clients
// cannot reach each other directly (mobile data, strict office NATs).
// Relayed media stays end-to-end encrypted (DTLS-SRTP): this server cannot read it.
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ATTR, CLASS, METHOD, build, errorAttr, isStun, longTermKey, parse, readXorAddress, u32, verifyIntegrity, xorAddress } from './stun.js';

const REALM = 'barecall';
const LIFETIME = 600;
const PERMISSION_MS = 5 * 60e3;
const CHANNEL_MS = 10 * 60e3;
const NONCE_MS = 3600e3;

// Time-limited credentials: username is "expiry:user", password is its HMAC.
export function turnCredentials(secret, userId, ttl = 12 * 3600) {
  const username = `${Math.floor(Date.now() / 1000) + ttl}:${userId}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

// Without this block anyone with a token could use the relay to reach
// services inside your own network.
const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) {
  blocked.addSubnet(ip, bits);
}

export class TurnServer {
  constructor({ secret, externalIp, port = 3478, tlsPort = 5349, tlsOptions = null, minPort = 49160, maxPort = 49660, perUser = 24 }) {
    Object.assign(this, { secret, externalIp, port, tlsPort, tlsOptions, minPort, maxPort, perUser });
    this.nonceKey = randomBytes(16);
    this.allocations = new Map(); // client 5-tuple -> allocation
    this.byPort = new Map(); // relay port -> allocation
    this.stats = { relayedBytes: 0 };
  }

  async listen() {
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (m, r) => this.#onPacket(m, {
      key: `u${r.address}:${r.port}`, ip: r.address, port: r.port,
      send: (b) => this.udp.send(b, r.port, r.address, () => {}),
    }));
    await new Promise((ok, no) => { this.udp.once('error', no); this.udp.bind(this.port, () => { this.udp.off('error', no); ok(); }); });
    this.udp.on('error', (e) => console.error('[turn] udp', e.message));
    this.tcp = net.createServer((s) => this.#onStream(s));
    await new Promise((ok, no) => { this.tcp.once('error', no); this.tcp.listen(this.port, ok); });
    if (this.tlsOptions) {
      this.tls = tls.createServer(this.tlsOptions, (s) => this.#onStream(s));
      this.tls.on('tlsClientError', () => {});
      await new Promise((ok, no) => { this.tls.once('error', no); this.tls.listen(this.tlsPort, ok); });
    }
    this.sweeper = setInterval(() => this.#sweep(), 10e3);
    this.sweeper.unref();
  }

  close() {
    clearInterval(this.sweeper);
    for (const a of [...this.allocations.values()]) this.#free(a);
    this.udp?.close(); this.tcp?.close(); this.tls?.close();
  }

  // TCP and TLS carry the same messages back to back, so split them by length.
  #onStream(socket) {
    const client = {
      key: `t${socket.remoteAddress}:${socket.remotePort}:${randomBytes(4).toString('hex')}`,
      ip: (socket.remoteAddress || '').replace('::ffff:', ''), port: socket.remotePort, stream: true,
      // Late media is useless: drop packets rather than queue them on a slow link.
      send: (b) => { if (!socket.destroyed && socket.writableLength < 512 * 1024) socket.write(b); },
    };
    let buf = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.setTimeout(120e3, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { const a = this.allocations.get(client.key); if (a) this.#free(a); });
    socket.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 4) {
        const len = buf.readUInt16BE(2);
        const channel = (buf[0] & 0xc0) === 0x40;
        if (!channel && (buf[0] & 0xc0) !== 0) return socket.destroy();
        const size = channel ? 4 + len + ((4 - (len % 4)) % 4) : 20 + len;
        if (buf.length < size) break;
        this.#onPacket(buf.subarray(0, size), client);
        buf = buf.subarray(size);
      }
    });
  }

  #onPacket(b, client) {
    try {
      if (b.length >= 4 && (b[0] & 0xc0) === 0x40) return this.#onChannelData(b, client);
      if (!isStun(b)) return;
      const msg = parse(b);
      if (msg) this.#onMessage(msg, client);
    } catch (e) { console.error('[turn]', e.message); }
  }

  #onMessage(msg, client) {
    if (msg.cls === CLASS.INDICATION) {
      if (msg.method === METHOD.SEND) {
        const a = this.allocations.get(client.key);
        const peer = readXorAddress(msg.attrs.get(ATTR.PEER));
        const data = msg.attrs.get(ATTR.DATA);
        if (a && peer && data) this.#toPeer(a, peer, data);
      }
      return;
    }
    if (msg.cls !== CLASS.REQUEST) return;
    if (msg.method === METHOD.BINDING) {
      if (!net.isIPv4(client.ip)) return;
      return client.send(build(METHOD.BINDING, CLASS.SUCCESS, msg.txid, [[ATTR.MAPPED, xorAddress(client.ip, client.port)]]));
    }
    const auth = this.#authenticate(msg, client);
    if (!auth) return;
    const ok = (attrs = []) => client.send(build(msg.method, CLASS.SUCCESS, msg.txid, attrs, auth.key));
    const fail = (code, reason) => this.#fail(msg, client, code, reason, [], auth.key);
    if (msg.method === METHOD.ALLOCATE) return this.#allocate(msg, client, auth, ok, fail);

    const a = this.allocations.get(client.key);
    if (!a) return fail(437, 'Allocation Mismatch');
    if (a.username !== auth.username) return fail(441, 'Wrong Credentials');
    if (msg.method === METHOD.REFRESH) {
      const seconds = this.#lifetime(msg);
      if (seconds === 0) this.#free(a); else a.expires = Date.now() + seconds * 1000;
      return ok([[ATTR.LIFETIME, u32(seconds)]]);
    }
    if (msg.method === METHOD.PERMISSION) {
      const peers = msg.peers.map(readXorAddress);
      if (!peers.length) return fail(400, 'Bad Request');
      if (peers.includes(null)) return fail(443, 'Peer Address Family Mismatch');
      if (peers.some((p) => !this.#allowed(p.ip))) return fail(403, 'Forbidden');
      for (const p of peers) if (!this.#permit(a, p.ip)) return fail(508, 'Insufficient Capacity');
      return ok();
    }
    if (msg.method === METHOD.CHANNEL) {
      const v = msg.attrs.get(ATTR.CHANNEL);
      const peer = readXorAddress(msg.attrs.get(ATTR.PEER));
      const num = v?.length === 4 ? v.readUInt16BE(0) : 0;
      if (!peer || num < 0x4000 || num > 0x7ffe) return fail(400, 'Bad Request');
      if (!this.#allowed(peer.ip)) return fail(403, 'Forbidden');
      const id = `${peer.ip}:${peer.port}`;
      const old = a.channels.get(num);
      if ((old && old.id !== id) || (a.channelOf.has(id) && a.channelOf.get(id) !== num)) return fail(400, 'Channel In Use');
      if (!this.#permit(a, peer.ip) || a.channels.size > 256) return fail(508, 'Insufficient Capacity');
      a.channels.set(num, { id, peer, expires: Date.now() + CHANNEL_MS });
      a.channelOf.set(id, num);
      return ok();
    }
    fail(400, 'Bad Request');
  }

  #fail(msg, client, code, reason, extra = [], key) {
    client.send(build(msg.method, CLASS.ERROR, msg.txid, [[ATTR.ERROR, errorAttr(code, reason)], ...extra], key));
  }

  #nonce(ts = Date.now().toString(36)) {
    return `${ts}-${createHmac('sha256', this.nonceKey).update(ts).digest('hex').slice(0, 24)}`;
  }

  #authenticate(msg, client) {
    const challenge = (code, reason) => {
      this.#fail(msg, client, code, reason, [[ATTR.REALM, REALM], [ATTR.NONCE, this.#nonce()]]);
      return null;
    };
    if (!msg.attrs.has(ATTR.INTEGRITY)) return challenge(401, 'Unauthorized');
    const username = msg.attrs.get(ATTR.USERNAME)?.toString();
    const nonce = msg.attrs.get(ATTR.NONCE)?.toString();
    if (!username || !nonce) { this.#fail(msg, client, 400, 'Bad Request'); return null; }
    const ts = nonce.split('-')[0];
    const want = Buffer.from(this.#nonce(ts));
    const got = Buffer.from(nonce);
    if (want.length !== got.length || !timingSafeEqual(want, got) || Date.now() - parseInt(ts, 36) > NONCE_MS) return challenge(438, 'Stale Nonce');
    const password = createHmac('sha1', this.secret).update(username).digest('base64');
    const key = longTermKey(username, REALM, password);
    if (!verifyIntegrity(msg, key)) return challenge(401, 'Unauthorized');
    // Expiry stops new relays. A call already in progress may keep refreshing.
    const expired = !(parseInt(username, 10) > Date.now() / 1000);
    if (expired && !this.allocations.has(client.key)) return challenge(401, 'Unauthorized');
    return { username, key, userId: username.slice(username.indexOf(':') + 1) };
  }

  #lifetime(msg) {
    const v = msg.attrs.get(ATTR.LIFETIME);
    const n = v?.length === 4 ? v.readUInt32BE(0) : LIFETIME;
    return n === 0 ? 0 : Math.min(Math.max(n, LIFETIME), 3600);
  }

  async #allocate(msg, client, auth, ok, fail) {
    const reply = (a) => ok([
      [ATTR.RELAYED, xorAddress(this.externalIp, a.relayPort)],
      ...(net.isIPv4(client.ip) ? [[ATTR.MAPPED, xorAddress(client.ip, client.port)]] : []),
      [ATTR.LIFETIME, u32(a.lifetime)],
    ]);
    const existing = this.allocations.get(client.key);
    if (existing) {
      if (!existing.txid.equals(msg.txid)) return fail(437, 'Allocation Mismatch');
      return existing.ready ? reply(existing) : undefined; // UDP retransmit
    }
    if (msg.attrs.get(ATTR.TRANSPORT)?.[0] !== 17) return fail(442, 'Unsupported Transport Protocol');
    if (msg.attrs.has(ATTR.FAMILY) && msg.attrs.get(ATTR.FAMILY)[0] !== 1) return fail(440, 'Address Family not Supported');
    let mine = 0;
    for (const x of this.allocations.values()) if (x.userId === auth.userId) mine++;
    if (mine >= this.perUser) return fail(486, 'Allocation Quota Reached');

    const lifetime = this.#lifetime(msg) || LIFETIME;
    const a = {
      client, username: auth.username, userId: auth.userId, txid: Buffer.from(msg.txid), lifetime,
      expires: Date.now() + lifetime * 1000, permissions: new Map(), channels: new Map(), channelOf: new Map(), ready: false,
    };
    this.allocations.set(client.key, a);
    const span = this.maxPort - this.minPort + 1;
    const start = Math.floor(Math.random() * span);
    for (let i = 0; i < span && !a.freed; i++) {
      const port = this.minPort + ((start + i) % span);
      if (this.byPort.has(port)) continue;
      this.byPort.set(port, a);
      const s = dgram.createSocket('udp4');
      const bound = await new Promise((done) => { s.once('error', () => done(false)); s.bind(port, () => done(true)); });
      if (!bound || a.freed) { this.byPort.delete(port); try { s.close(); } catch {} continue; }
      s.on('error', () => {});
      s.on('message', (m, r) => this.#toClient(a, r.address, r.port, m));
      Object.assign(a, { socket: s, relayPort: port, ready: true });
      return reply(a);
    }
    this.#free(a);
    fail(508, 'Insufficient Capacity');
  }

  #free(a) {
    a.freed = true;
    this.allocations.delete(a.client.key);
    if (a.ready) { this.byPort.delete(a.relayPort); a.socket.close(); a.ready = false; }
  }

  #allowed(ip) { return ip === this.externalIp || !blocked.check(ip); }

  #permit(a, ip) {
    if (!a.permissions.has(ip) && a.permissions.size >= 128) return false;
    a.permissions.set(ip, Date.now() + PERMISSION_MS);
    return true;
  }

  #permitted(a, ip) { return (a.permissions.get(ip) || 0) > Date.now(); }

  #onChannelData(b, client) {
    const a = this.allocations.get(client.key);
    const ch = a?.channels.get(b.readUInt16BE(0));
    const len = b.readUInt16BE(2);
    if (ch && ch.expires > Date.now() && b.length >= 4 + len) this.#toPeer(a, ch.peer, b.subarray(4, 4 + len));
  }

  #toPeer(a, peer, data) {
    if (!a.ready || !this.#permitted(a, peer.ip)) return;
    this.stats.relayedBytes += data.length;
    // Both sides relayed here: hand over in memory. Cloud VMs often cannot send
    // to their own public IP, and it keeps other ports on this host unreachable.
    if (peer.ip === this.externalIp) {
      const other = this.byPort.get(peer.port);
      if (other?.ready) this.#toClient(other, this.externalIp, a.relayPort, data);
      return;
    }
    a.socket.send(data, peer.port, peer.ip, () => {});
  }

  #toClient(a, ip, port, data) {
    if (!this.#permitted(a, ip)) return;
    const num = a.channelOf.get(`${ip}:${port}`);
    if (num !== undefined && a.channels.get(num).expires > Date.now()) {
      const pad = a.client.stream ? (4 - (data.length % 4)) % 4 : 0;
      const out = Buffer.alloc(4 + data.length + pad);
      out.writeUInt16BE(num, 0);
      out.writeUInt16BE(data.length, 2);
      data.copy(out, 4);
      return a.client.send(out);
    }
    a.client.send(build(METHOD.DATA, CLASS.INDICATION, randomBytes(12), [[ATTR.PEER, xorAddress(ip, port)], [ATTR.DATA, data]]));
  }

  #sweep() {
    const now = Date.now();
    for (const a of [...this.allocations.values()]) {
      if (a.expires < now) { this.#free(a); continue; }
      for (const [ip, t] of a.permissions) if (t < now) a.permissions.delete(ip);
      for (const [n, c] of a.channels) if (c.expires < now) { a.channels.delete(n); a.channelOf.delete(c.id); }
    }
  }
}
