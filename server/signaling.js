// Who is online, who is ringing whom, and passing connection details between
// browsers. No audio or video passes through here.
//
// Nothing about a call is kept in this process: it all goes through the store,
// so two people in one call can be connected to two different servers.
//   s:<key>  session        a:<key>  alive marker, expires when someone vanishes
//   u:<user> their sessions c:<id>   call      r:<user> calls ringing them
//   i:<key>  inbox of messages waiting to be delivered to that session
import { randomBytes } from 'node:crypto';
import { verifyToken } from './token.js';
import { MemoryStore } from './store.js';

const id = (n = 9) => randomBytes(n).toString('base64url');
const cleanMedia = (m) => ({ mic: !!m?.mic, cam: !!m?.cam, screen: !!m?.screen });
const DAY = 24 * 3600e3;
const INBOX_MS = 60e3;

export class Signaling {
  constructor({ secret, iceFor, store = new MemoryStore(), maxPeers = 6, ringMs = 45e3, graceMs = 15e3, beatMs = 60e3, refreshMs = 0, background = () => {} }) {
    Object.assign(this, { secret, iceFor, store, maxPeers, ringMs, graceMs, beatMs, refreshMs, background });
  }

  connect(conn, req) {
    const link = { conn, id: id(), key: null, timers: new Set() };
    let budget = 200; // simple flood guard, refilled every second
    const refill = setInterval(() => { budget = Math.min(200, budget + 50); }, 1000);
    const authTimer = setTimeout(() => conn.close(4401, 'auth timeout'), 10e3);
    let chain = Promise.resolve(); // one message at a time, in order
    conn.on('close', () => {
      clearInterval(refill); clearTimeout(authTimer); clearInterval(link.beat);
      for (const t of link.timers) clearTimeout(t);
      this.background(chain = chain.then(() => this.#dropped(link)).catch((e) => console.error('[signaling] close', e.message)));
    });
    conn.on('message', (text) => {
      if (--budget < 0) return conn.close(4429, 'too many messages');
      let m;
      try { m = JSON.parse(text); } catch { return conn.close(4400, 'bad json'); }
      if (!m || typeof m !== 'object') return conn.close(4400, 'bad message');
      chain = chain.then(async () => {
        if (!conn.open) return;
        if (link.key) return this.#handle(link, m);
        if (m.type !== 'auth') return conn.close(4401, 'auth first');
        const user = verifyToken(m.token, this.secret);
        if (!user) return conn.close(4401, 'invalid token');
        clearTimeout(authTimer);
        link.rooms = user.rooms;
        await this.#open(link, user, typeof m.resume === 'string' ? m.resume : '', req);
      }).catch((e) => { console.error('[signaling]', e.message); conn.close(1011, 'server error'); });
    });
  }

  async #open(link, user, resume, req) {
    const { store } = this;
    const ice = await this.iceFor(user, req);
    let resumed = false;
    const s = await store.lock(async () => {
      let old = resume && (await store.exists([`a:${resume}`]))[0] ? await store.get(`s:${resume}`) : null;
      if (old?.userId !== user.userId) old = null;
      resumed = !!old;
      const x = old || { key: id(18), peerId: id(), userId: user.userId, name: user.name, call: null, media: cleanMedia() };
      x.link = link.id;
      await this.#save(x);
      await store.set(`a:${x.key}`, 1, this.beatMs * 2.5);
      await store.add(`u:${x.userId}`, x.key, DAY);
      return x;
    });
    link.key = s.key; link.userId = s.userId;
    let ready = false;
    link.stop = await store.listen(`i:${s.key}`, (note) => {
      // A newer connection took over this session: step aside.
      if (note && note !== link.id) { link.replaced = true; link.stop?.(); link.conn.close(4409, 'replaced'); return; }
      if (ready) this.#deliver(link);
    });
    if (!link.conn.open) { link.stop(); return; }
    const call = s.call && await store.get(`c:${s.call}`);
    this.#tell(link, {
      type: 'welcome', resumed, resume: s.key, peerId: s.peerId, userId: s.userId, name: s.name, ice, refreshMs: this.refreshMs,
      call: call ? { callId: call.id, peers: this.#others(call, s).map(this.#view) } : null,
    });
    if (resumed) await store.notify(`i:${s.key}`, link.id); // tell the older connection to step aside
    ready = true;
    this.#deliver(link);
    let beats = 0;
    link.beat = setInterval(() => this.#beat(link, ++beats).catch((e) => console.error('[signaling] beat', e.message)), this.beatMs);
    link.beat.unref();
    link.inCall = !!call;
    if (call) {
      // Timers die with the connection that set them, so each new one looks again.
      for (const t of [0, this.graceMs, ...Object.values(call.ringing).map((x) => x - Date.now())]) this.#later(link, t);
    }
    for (const callId of await store.members(`r:${s.userId}`)) {
      if (resumed) { this.#later(link, this.graceMs, callId); continue; }
      const c = await store.get(`c:${callId}`);
      if (c?.ringing[s.userId] > Date.now()) this.#tell(link, this.#incoming(c));
    }
  }

  async #beat(link, n) {
    if (link.replaced) return;
    await this.store.set(`a:${link.key}`, 1, this.beatMs * 2.5);
    if (n % 60 === 0) {
      await this.store.add(`u:${link.userId}`, link.key, DAY);
      await this.store.lock(async () => { const s = await this.store.get(`s:${link.key}`); if (s) await this.#save(s); });
    }
    await this.#deliver(link);
    if (link.inCall) await this.#sweep(link);
  }

  // Networks blink (wifi to 4G). Hold the seat for a moment before hanging up.
  async #dropped(link) {
    link.stop?.();
    if (!link.key || link.replaced) return;
    await this.store.lock(async () => {
      const s = await this.store.get(`s:${link.key}`);
      if (!s || s.link !== link.id) return;
      await this.store.set(`a:${s.key}`, 1, this.graceMs);
      const c = s.call && await this.store.get(`c:${s.call}`);
      if (!c) return;
      const check = { type: '_check', in: this.graceMs, callId: c.id };
      for (const p of this.#others(c, s)) await this.#push(p.key, check);
      for (const u of Object.keys(c.ringing)) for (const x of await this.#sessionsOf(u)) await this.#push(x.key, check);
    });
  }

  #tell(link, m) {
    // The connection notes for itself whether it is in a call, so idle users cost nothing.
    if (m.type === 'ended') link.inCall = false;
    if (link.conn.open) link.conn.send(JSON.stringify(m));
  }

  #push(key, m) { return this.store.push(`i:${key}`, m, INBOX_MS); }

  #deliver(link) {
    link.want = true;
    link.busy ??= (async () => {
      try {
        while (link.want && link.conn.open && !link.replaced) {
          link.want = false;
          for (const m of await this.store.drain(`i:${link.key}`)) {
            if (m.type === '_check') this.#later(link, m.in, m.callId);
            else this.#tell(link, m);
          }
        }
      } catch (e) { console.error('[signaling] deliver', e.message); }
      finally { link.busy = null; }
    })();
    return link.busy;
  }

  #later(link, ms, callId) {
    const t = setTimeout(() => { link.timers.delete(t); this.#sweep(link, callId).catch((e) => console.error('[signaling] sweep', e.message)); }, Math.max(0, ms) + 60);
    t.unref();
    link.timers.add(t);
  }

  // Remove people who vanished and ring attempts that ran out.
  #sweep(link, callId) {
    return this.store.lock(async () => {
      callId ??= (await this.store.get(`s:${link.key}`))?.call;
      const c = callId && await this.store.get(`c:${callId}`);
      if (!c) return;
      const alive = await this.store.exists(c.peers.map((p) => `a:${p.key}`));
      for (const p of c.peers.filter((_, i) => !alive[i])) {
        await this.#leave(c, p.key, 'disconnected');
        await this.#forget(p.key, p.userId);
      }
      for (const [u, t] of Object.entries(c.ringing)) {
        if (t > Date.now()) continue;
        await this.#stopRinging(c, u, 'missed');
        await this.#declined(c, u, 'no-answer');
      }
    });
  }

  #save(s) { return this.store.set(`s:${s.key}`, s, DAY); }
  #saveCall(c) { return this.store.set(`c:${c.id}`, c, DAY); }
  async #forget(key, userId) { await this.store.del(`s:${key}`); await this.store.del(`a:${key}`); await this.store.remove(`u:${userId}`, key); }
  #others(c, s) { return c.peers.filter((p) => p.key !== s.key); }
  #view = (p) => ({ peerId: p.peerId, userId: p.userId, name: p.name, media: p.media });
  #incoming(c) { return { type: 'incoming', callId: c.id, from: c.from, video: c.video, group: c.group, expiresMs: Math.max(0, ...Object.values(c.ringing)) - Date.now() }; }

  async #sessionsOf(userId) {
    const keys = await this.store.members(`u:${userId}`);
    const alive = await this.store.exists(keys.map((k) => `a:${k}`));
    const out = [];
    for (const [i, k] of keys.entries()) {
      const s = alive[i] && await this.store.get(`s:${k}`);
      if (s) out.push(s); else await this.store.remove(`u:${userId}`, k);
    }
    return out;
  }

  async #handle(link, m) {
    const { store } = this;
    const reply = (data) => { if (data.callId) link.inCall = true; this.#tell(link, { type: 'reply', id: m.id, ...data }); };
    if (m.type === 'online') {
      const list = Array.isArray(m.users) ? m.users.filter((u) => typeof u === 'string').slice(0, 100) : [];
      const online = [];
      for (const u of list) if ((await this.#sessionsOf(u)).length) online.push(u);
      return reply({ online });
    }
    if (m.type === 'signal') {
      // Only people in the same call may exchange connection details.
      const s = await store.get(`s:${link.key}`);
      const c = s?.call && await store.get(`c:${s.call}`);
      const to = c && c.peers.some((p) => p.key === s.key) && this.#others(c, s).find((p) => p.peerId === m.to);
      if (to) await this.#push(to.key, { type: 'signal', from: s.peerId, data: m.data });
      return;
    }
    if (!['call', 'join', 'accept', 'reject', 'leave', 'media', 'bye'].includes(m.type)) return;
    await store.lock(async () => {
      const s = await store.get(`s:${link.key}`);
      if (!s) throw new Error('session expired');
      const current = s.call && await store.get(`c:${s.call}`);
      switch (m.type) {
        case 'call': return this.#startCall(link, s, m, reply);
        case 'join': {
          if (typeof m.room !== 'string' || !/^[\w-]{1,64}$/.test(m.room)) return reply({ error: 'bad-room' });
          if (link.rooms !== '*' && !(Array.isArray(link.rooms) && link.rooms.includes(m.room))) return reply({ error: 'room-forbidden' });
          if (current) return reply({ error: 'already-in-call' });
          const callId = `room:${m.room}`;
          const c = await store.get(`c:${callId}`) || { id: callId, room: true, peers: [], ringing: {} };
          const alive = await store.exists(c.peers.map((p) => `a:${p.key}`));
          c.peers = c.peers.filter((_, i) => alive[i]);
          return this.#enter(s, c, m, reply);
        }
        case 'accept': case 'reject': {
          const c = typeof m.callId === 'string' && await store.get(`c:${m.callId}`);
          const ringing = c && Object.hasOwn(c.ringing, s.userId);
          if (m.type === 'reject') {
            if (!ringing) return;
            await this.#stopRinging(c, s.userId, 'answered-elsewhere', s.key);
            return this.#declined(c, s.userId, 'rejected');
          }
          if (!ringing) return reply({ error: 'call-ended' });
          if (current) return reply({ error: 'already-in-call' });
          await this.#stopRinging(c, s.userId, 'answered-elsewhere', s.key);
          return this.#enter(s, c, m, reply);
        }
        case 'leave': case 'bye':
          link.inCall = false;
          if (current) await this.#leave(current, s.key, 'hangup');
          if (m.type === 'bye') { await this.#forget(s.key, s.userId); link.conn.close(1000, 'bye'); }
          return;
        case 'media': {
          const p = current?.peers.find((x) => x.key === s.key);
          if (!p) return;
          p.media = cleanMedia(m.media);
          await this.#saveCall(current);
          for (const q of this.#others(current, s)) await this.#push(q.key, { type: 'media', peerId: s.peerId, media: p.media });
        }
      }
    });
  }

  async #startCall(link, s, m, reply) {
    if (s.call && await this.store.get(`c:${s.call}`)) return reply({ error: 'already-in-call' });
    const to = [...new Set(Array.isArray(m.to) ? m.to : [m.to])].filter((u) => typeof u === 'string' && u !== s.userId);
    if (!to.length || to.length >= this.maxPeers) return reply({ error: 'bad-target' });
    const online = [];
    for (const u of to) { const list = await this.#sessionsOf(u); if (list.length) online.push([u, list.filter((x) => !x.call)]); }
    if (!online.length) return reply({ error: 'offline' });
    const free = online.filter(([, list]) => list.length);
    if (!free.length) return reply({ error: 'busy' });
    const until = Date.now() + this.ringMs;
    const c = {
      id: id(12), room: false, video: !!m.video, group: free.length > 1, from: { userId: s.userId, name: s.name },
      peers: [], ringing: Object.fromEntries(free.map(([u]) => [u, until])),
    };
    await this.#enter(s, c, m, reply);
    for (const [u, list] of free) {
      await this.store.add(`r:${u}`, c.id, this.ringMs);
      for (const x of list) await this.#push(x.key, this.#incoming(c));
    }
    this.#later(link, this.ringMs);
  }

  async #stopRinging(c, userId, reason, exceptKey) {
    delete c.ringing[userId];
    await this.#saveCall(c);
    await this.store.remove(`r:${userId}`, c.id);
    for (const x of await this.#sessionsOf(userId)) if (x.key !== exceptKey) await this.#push(x.key, { type: 'incoming-ended', callId: c.id, reason });
  }

  async #declined(c, userId, reason) {
    for (const p of c.peers) await this.#push(p.key, { type: 'declined', userId, reason });
    await this.#settle(c, reason);
  }

  async #enter(s, c, m, reply) {
    if (c.peers.length >= this.maxPeers) return reply({ error: 'full' });
    const me = { key: s.key, peerId: s.peerId, userId: s.userId, name: s.name, media: cleanMedia(m.media) };
    const others = [...c.peers];
    c.peers.push(me);
    s.call = c.id;
    await this.#saveCall(c);
    await this.#save(s);
    for (const p of others) await this.#push(p.key, { type: 'peer-join', peer: this.#view(me) });
    reply({ callId: c.id, peers: others.map(this.#view) });
  }

  async #release(key) { const s = await this.store.get(`s:${key}`); if (s) { s.call = null; await this.#save(s); } }

  async #leave(c, key, reason) {
    const gone = c.peers.find((p) => p.key === key);
    c.peers = c.peers.filter((p) => p !== gone);
    await this.#release(key);
    if (gone) for (const p of c.peers) await this.#push(p.key, { type: 'peer-leave', peerId: gone.peerId, reason });
    await this.#settle(c, reason);
  }

  // A direct call ends when nobody is left to talk to. A room stays open.
  async #settle(c, reason) {
    if (!c.room && c.peers.length + Object.keys(c.ringing).length < 2) {
      for (const p of c.peers) { await this.#release(p.key); await this.#push(p.key, { type: 'ended', callId: c.id, reason }); }
      c.peers = [];
    }
    if (c.peers.length) return this.#saveCall(c);
    for (const u of Object.keys(c.ringing)) await this.#stopRinging(c, u, 'cancelled');
    await this.store.del(`c:${c.id}`);
  }
}
