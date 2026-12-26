// Vercel entry point for signaling. State is in Redis because the two sides of
// a call are often connected to different function instances.
import http from 'node:http';
import { attachWebSocket } from '../server/ws.js';
import { Signaling } from '../server/signaling.js';
import { RedisStore } from '../server/store.js';
import { externalIce } from '../server/ice.js';

const env = process.env;
const url = env.REDIS_URL || env.KV_URL;
const missing = [!env.BARECALL_SECRET && 'BARECALL_SECRET', !url && 'REDIS_URL'].filter(Boolean);
const server = http.createServer((req, res) => {
  res.writeHead(missing.length ? 503 : 426, { 'content-type': 'application/json' });
  res.end(JSON.stringify(missing.length ? { error: `Set ${missing.join(' and ')} in the Vercel project settings.` } : { error: 'WebSocket only' }));
});

if (!missing.length) {
  const signaling = new Signaling({
    secret: env.BARECALL_SECRET,
    store: new RedisStore(url, env.REDIS_PREFIX || undefined),
    iceFor: externalIce(env, env.BARECALL_SECRET),
    ringMs: +(env.RING_SECONDS || 45) * 1000,
    // The platform cuts every connection at maxDuration (300 s), so browsers move to a new one first.
    refreshMs: +(env.REFRESH_SECONDS || 240) * 1000,
    // Lets the last write finish after a socket closes. Without it, expiry in Redis does the clean-up.
    background: (p) => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(p),
  });
  attachWebSocket(server, null, (conn, req) => signaling.connect(conn, req));
}

export default server;
