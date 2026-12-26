import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocket } from './ws.js';
import { Signaling } from './signaling.js';
import { TurnServer, turnCredentials } from './turn.js';
import { RedisStore } from './store.js';
import { externalIce } from './ice.js';
import { demoLogin } from './demo-login.js';

const env = process.env;
const DEMO = env.DEMO === '1';
const PORT = +(env.PORT || 8787);
const TURN_PORT = +(env.TURN_PORT || 3478);
const TURNS_PORT = +(env.TURNS_PORT || 5349);
if (!env.BARECALL_SECRET && !DEMO) {
  console.error('Set BARECALL_SECRET first. Generate one with: openssl rand -hex 32');
  process.exit(1);
}
const SECRET = env.BARECALL_SECRET || randomBytes(32).toString('hex');
const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address || '127.0.0.1';
const EXTERNAL_IP = env.EXTERNAL_IP || lanIp;
if (!net.isIPv4(EXTERNAL_IP)) { console.error('EXTERNAL_IP must be an IPv4 address'); process.exit(1); }
const tlsOptions = env.TLS_CERT && env.TLS_KEY ? { cert: readFileSync(env.TLS_CERT), key: readFileSync(env.TLS_KEY) } : null;

const turn = new TurnServer({
  secret: SECRET, externalIp: EXTERNAL_IP, port: TURN_PORT, tlsPort: TURNS_PORT, tlsOptions,
  minPort: +(env.RELAY_MIN_PORT || 49160), maxPort: +(env.RELAY_MAX_PORT || 49660),
});
await turn.listen();

function ownIce(user, req) {
  // Chrome does not reliably reach a TURN server named "localhost", so use the real address there.
  const page = (req.headers.host || '').replace(/:\d+$/, '');
  const host = env.PUBLIC_HOST || (!page || page === 'localhost' || page.startsWith('[') ? EXTERNAL_IP : page);
  const urls = [`turn:${host}:${TURN_PORT}?transport=udp`, `turn:${host}:${TURN_PORT}?transport=tcp`];
  if (tlsOptions) urls.push(`turns:${host}:${TURNS_PORT}?transport=tcp`);
  return [{ urls: `stun:${host}:${TURN_PORT}` }, { urls, ...turnCredentials(SECRET, user.userId) }];
}

const signaling = new Signaling({
  secret: SECRET,
  ringMs: +(env.RING_SECONDS || 45) * 1000,
  iceFor: env.TURN_URLS || env.CLOUDFLARE_TURN_KEY_ID ? externalIce(env, SECRET) : ownIce,
  ...(env.REDIS_URL && { store: new RedisStore(env.REDIS_URL) }),
});

const root = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

async function handler(req, res) {
  const send = (code, body, type = 'application/json', extra = {}) => {
    res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', ...extra });
    res.end(typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/health') return send(200, { ok: true });
    // Demo login: trusts whatever name is typed. Off unless DEMO=1.
    if (DEMO && url.pathname === '/demo/token') {
      const [code, body] = demoLogin(url.searchParams.get('name'), SECRET);
      return send(code, body, undefined, { 'cache-control': 'no-store' });
    }
    if (req.method !== 'GET') return send(405, { error: 'method' });
    // Apps on other domains import the SDK, so it is readable cross-origin.
    if (url.pathname === '/barecall.js') {
      return send(200, await readFile(join(root, 'sdk/barecall.js')), TYPES['.js'], { 'access-control-allow-origin': '*', 'cache-control': 'no-cache' });
    }
    if (DEMO) {
      const base = join(root, 'demo') + sep;
      const file = normalize(join(base, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
      if (file.startsWith(base) && TYPES[extname(file)]) return send(200, await readFile(file), TYPES[extname(file)], { 'cache-control': 'no-cache' });
    }
    send(404, { error: 'not found' });
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof URIError)) console.error('[http]', e.message);
    if (!res.headersSent) send(404, { error: 'not found' });
  }
}

const web = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
attachWebSocket(web, '/ws', (conn, req) => signaling.connect(conn, req));
web.listen(PORT, () => {
  const s = tlsOptions ? 's' : '';
  console.log(`Barecall on http${s}://localhost:${PORT}${DEMO ? '  (demo login is ON, anyone can use any name)' : ''}`);
  console.log(`STUN/TURN on ${EXTERNAL_IP}:${TURN_PORT} udp+tcp${s ? `, tls ${TURNS_PORT}` : ''}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { turn.close(); process.exit(0); });
