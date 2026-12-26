// Small Redis client (RESP2 over TCP or TLS): commands plus one shared subscriber.
import net from 'node:net';
import tls from 'node:tls';

export function encodeCommand(args) {
  return `*${args.length}\r\n${args.map((a) => { const s = String(a); return `$${Buffer.byteLength(s)}\r\n${s}\r\n`; }).join('')}`;
}

// Returns [value, nextOffset], or null when the reply is not complete yet.
export function decodeReply(b, at = 0) {
  const end = b.indexOf('\r\n', at);
  if (end < 0) return null;
  const line = b.toString('utf8', at + 1, end);
  const next = end + 2;
  switch (String.fromCharCode(b[at])) {
    case '+': return [line, next];
    case '-': return [new Error(line), next];
    case ':': return [Number(line), next];
    case '$': {
      const n = Number(line);
      if (n < 0) return [null, next];
      return b.length < next + n + 2 ? null : [b.toString('utf8', next, next + n), next + n + 2];
    }
    case '*': {
      const n = Number(line);
      if (n < 0) return [null, next];
      const out = []; let p = next;
      for (let i = 0; i < n; i++) { const r = decodeReply(b, p); if (!r) return null; out.push(r[0]); p = r[1]; }
      return [out, p];
    }
    default: throw new Error('bad redis reply');
  }
}

class Link {
  constructor(url, onPush) {
    this.waiting = [];
    this.dead = false;
    this.used = Date.now();
    const opts = { host: url.hostname, port: +(url.port || 6379) };
    const s = this.socket = url.protocol === 'rediss:' ? tls.connect({ ...opts, servername: url.hostname }) : net.connect(opts);
    s.setNoDelay(true);
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      let at = 0;
      try {
        for (let r; at < buf.length && (r = decodeReply(buf, at)); at = r[1]) {
          const v = r[0];
          if (onPush && Array.isArray(v) && v[0] === 'message') { onPush(v[1], v[2]); continue; }
          const w = this.waiting.shift();
          if (w) { clearTimeout(w.timer); v instanceof Error ? w.no(v) : w.ok(v); }
        }
      } catch (e) { this.kill(e); }
      buf = buf.subarray(at);
    });
    s.on('error', (e) => this.kill(e));
    s.on('close', () => this.kill(new Error('redis connection closed')));
    const pass = decodeURIComponent(url.password);
    if (pass) this.run(['AUTH', ...(url.username ? [decodeURIComponent(url.username)] : []), pass]).catch((e) => this.kill(e));
    const db = url.pathname.slice(1);
    if (db && db !== '0') this.run(['SELECT', db]).catch((e) => this.kill(e));
  }

  run(args) {
    if (this.dead) return Promise.reject(new Error('redis connection closed'));
    this.used = Date.now();
    return new Promise((ok, no) => {
      const timer = setTimeout(() => this.kill(new Error('redis timeout')), 5000);
      this.waiting.push({ ok, no, timer });
      this.socket.write(encodeCommand(args));
    });
  }

  kill(e) {
    if (this.dead) return;
    this.dead = true;
    this.socket.destroy();
    for (const w of this.waiting) { clearTimeout(w.timer); w.no(e); }
    this.onDead?.();
  }
}

export class Redis {
  constructor(url) { this.url = new URL(url); this.handlers = new Map(); }

  cmd(...args) {
    if (this.closed) return Promise.reject(new Error('redis client closed'));
    // A paused serverless instance can wake up with a socket that died in its sleep.
    if (this.link && !this.link.dead && !this.link.waiting.length && Date.now() - this.link.used > 30e3) this.link.kill(new Error('idle'));
    if (!this.link || this.link.dead) this.link = new Link(this.url);
    return this.link.run(args);
  }

  #subscriber() {
    if (this.sub && !this.sub.dead) return this.sub;
    const sub = this.sub = new Link(this.url, (ch, msg) => this.handlers.get(ch)?.(msg));
    sub.onDead = () => {
      clearInterval(sub.ping);
      if (this.sub !== sub || !this.handlers.size) return;
      setTimeout(() => {
        if (!this.handlers.size || (this.sub && !this.sub.dead)) return;
        const again = this.#subscriber();
        // '' tells each listener to look for messages it may have missed.
        for (const [ch, fn] of this.handlers) again.run(['SUBSCRIBE', ch]).then(() => fn('')).catch(() => {});
      }, 300);
    };
    sub.ping = setInterval(() => sub.run(['PING']).catch(() => {}), 25e3);
    sub.ping.unref();
    return sub;
  }

  async subscribe(ch, fn) {
    if (this.closed) throw new Error('redis client closed');
    this.handlers.set(ch, fn);
    await this.#subscriber().run(['SUBSCRIBE', ch]);
    return () => {
      if (this.handlers.get(ch) !== fn) return;
      this.handlers.delete(ch);
      if (this.handlers.size) this.sub.run(['UNSUBSCRIBE', ch]).catch(() => {});
      else this.close(true);
    };
  }

  close(subOnly) {
    const s = this.sub; this.sub = null; s?.kill(new Error('closed'));
    if (!subOnly) { this.closed = true; this.handlers.clear(); this.link?.kill(new Error('closed')); }
  }
}
