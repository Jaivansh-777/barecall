// Where call state lives. MemoryStore: one server process. RedisStore: many
// short-lived instances (Vercel) that must agree on who is in which call.
import { randomBytes } from 'node:crypto';
import { Redis } from './redis.js';

class Mutex {
  tail = Promise.resolve();
  run(fn) { const r = this.tail.then(fn); this.tail = r.catch(() => {}); return r; }
}

export class MemoryStore {
  constructor() { this.data = new Map(); this.listeners = new Map(); this.mutex = new Mutex(); setInterval(() => this.sweep(), 60e3).unref(); }
  #live(k) { const e = this.data.get(k); if (e && e.until <= Date.now()) { this.data.delete(k); return undefined; } return e; }
  async get(k) { const e = this.#live(k); return e ? structuredClone(e.v) : null; }
  async set(k, v, ttl) { this.data.set(k, { v: structuredClone(v), until: Date.now() + ttl }); }
  async del(k) { this.data.delete(k); }
  async exists(keys) { return keys.map((k) => !!this.#live(k)); }
  async add(k, m, ttl) { const e = this.#live(k) || { v: new Set() }; e.v.add(m); e.until = Date.now() + ttl; this.data.set(k, e); }
  async remove(k, m) { const e = this.#live(k); e?.v.delete(m); if (e && !e.v.size) this.data.delete(k); }
  async members(k) { return [...(this.#live(k)?.v || [])]; }
  async push(box, msg, ttl) {
    const e = this.#live(box) || { v: [] };
    e.v.push(structuredClone(msg)); e.until = Date.now() + ttl; this.data.set(box, e);
    this.notify(box, '');
  }
  async drain(box) { const e = this.#live(box); this.data.delete(box); return e ? e.v : []; }
  async notify(box, note) { for (const fn of [...(this.listeners.get(box) || [])]) fn(note); }
  async listen(box, fn) {
    if (!this.listeners.has(box)) this.listeners.set(box, new Set());
    const set = this.listeners.get(box);
    set.add(fn);
    return () => { set.delete(fn); if (!set.size) this.listeners.delete(box); };
  }
  lock(fn) { return this.mutex.run(fn); }
  sweep() { for (const k of [...this.data.keys()]) this.#live(k); }
}

export class RedisStore {
  constructor(url, prefix = 'zc:') { this.redis = new Redis(url); this.p = prefix; this.mutex = new Mutex(); this.fns = new Map(); }
  async get(k) { const v = await this.redis.cmd('GET', this.p + k); return v === null ? null : JSON.parse(v); }
  async set(k, v, ttl) { await this.redis.cmd('SET', this.p + k, JSON.stringify(v), 'PX', ttl); }
  async del(k) { await this.redis.cmd('DEL', this.p + k); }
  async exists(keys) { return keys.length ? (await this.redis.cmd('MGET', ...keys.map((k) => this.p + k))).map((v) => v !== null) : []; }
  async add(k, m, ttl) { await Promise.all([this.redis.cmd('SADD', this.p + k, m), this.redis.cmd('PEXPIRE', this.p + k, ttl)]); }
  async remove(k, m) { await this.redis.cmd('SREM', this.p + k, m); }
  async members(k) { return this.redis.cmd('SMEMBERS', this.p + k); }
  async push(box, msg, ttl) {
    await Promise.all([this.redis.cmd('RPUSH', this.p + box, JSON.stringify(msg)), this.redis.cmd('PEXPIRE', this.p + box, ttl), this.redis.cmd('PUBLISH', this.p + box, '')]);
  }
  async drain(box) {
    const all = [];
    for (;;) {
      const part = (await this.redis.cmd('LPOP', this.p + box, 100)) || [];
      all.push(...part.map((x) => JSON.parse(x)));
      if (part.length < 100) return all;
    }
  }
  async notify(box, note) { await this.redis.cmd('PUBLISH', this.p + box, note); }
  // Several connections on one instance may briefly share a box during a handover.
  async listen(box, fn) {
    const ch = this.p + box;
    if (!this.fns.has(ch)) {
      const set = new Set([fn]);
      this.fns.set(ch, set);
      set.ready = this.redis.subscribe(ch, (note) => { for (const f of [...set]) f(note); });
    } else this.fns.get(ch).add(fn);
    const set = this.fns.get(ch);
    const drop = () => {
      set.delete(fn);
      if (set.size || this.fns.get(ch) !== set) return;
      this.fns.delete(ch);
      set.ready.then((stop) => stop(), () => {});
    };
    try { await set.ready; } catch (e) { drop(); if (this.fns.get(ch) === set) this.fns.delete(ch); throw e; }
    return drop;
  }
  // Calls change rarely, so one short lock around each change is simple and safe.
  lock(fn) {
    return this.mutex.run(async () => {
      const key = `${this.p}lock`; const mine = randomBytes(8).toString('hex'); const giveUp = Date.now() + 6000;
      while ((await this.redis.cmd('SET', key, mine, 'NX', 'PX', 5000)) !== 'OK') {
        if (Date.now() > giveUp) throw new Error('lock timeout');
        await new Promise((r) => setTimeout(r, 8 + Math.random() * 25));
      }
      try { return await fn(); }
      finally { await this.redis.cmd('EVAL', "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", 1, key, mine).catch(() => {}); }
    });
  }
  close() { this.redis.close(); }
}
