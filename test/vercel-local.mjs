// Imitates Vercel on this machine: built static files, two separate function
// processes, connections alternating between them, each cut after MAX_SECONDS.
//   REDIS_URL=redis://127.0.0.1:6379 node test/vercel-local.mjs
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { fork, execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { TurnServer } from '../server/turn.js';

if (process.env.CHILD) {
  const { default: server } = await import('../api/ws.js');
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));
} else {
  const root = new URL('..', import.meta.url).pathname;
  const config = JSON.parse(await readFile(`${root}vercel.json`));
  execSync(config.buildCommand, { cwd: root });
  const PORT = +(process.env.PORT || 8797); const MAX = +(process.env.MAX_SECONDS || 9);
  Object.assign(process.env, { DEMO: '1', REDIS_PREFIX: `local${process.pid}:`, BARECALL_SECRET: 'local-test', REFRESH_SECONDS: process.env.REFRESH_SECONDS || '4' });
  const { GET } = await import('../api/demo-token.js');
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address || '127.0.0.1';
  const relay = new TurnServer({ secret: 'local-test', externalIp: lan, port: +(process.env.RELAY_PORT || 34790), minPort: 35000, maxPort: 35100 });
  await relay.listen();
  process.env.TURN_URLS = `turn:${lan}:${relay.port}?transport=udp,turn:${lan}:${relay.port}?transport=tcp`;
  const kids = [1, 2].map(() => fork(new URL(import.meta.url).pathname, { env: { ...process.env, CHILD: '1' } }));
  const ports = await Promise.all(kids.map((k) => new Promise((r) => k.once('message', r))));
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2' };
  const front = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname === '/demo/token') { const r = await GET(new Request(url)); res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(await r.text()); }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    try { const body = await readFile(`${root}public${path}`); res.writeHead(200, { 'content-type': types[path.split('.').pop()] }); res.end(body); }
    catch { res.writeHead(404); res.end(); }
  });
  let n = 0; let cuts = 0;
  front.on('upgrade', (req, sock) => {
    const up = net.connect(ports[n++ % 2], '127.0.0.1', () => {
      up.write(`GET /api/ws HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      sock.pipe(up).pipe(sock);
    });
    const cut = setTimeout(() => { cuts++; sock.destroy(); up.destroy(); }, MAX * 1000);
    for (const s of [sock, up]) { s.on('error', () => {}); s.on('close', () => { clearTimeout(cut); sock.destroy(); up.destroy(); }); }
  });
  front.listen(PORT, () => console.log(`STUN ready http://localhost:${PORT}`));
  process.on('SIGTERM', () => { console.log(`connections ${n}, forced cuts ${cuts}`); kids.forEach((k) => k.kill()); process.exit(); });
}
