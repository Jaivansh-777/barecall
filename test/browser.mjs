// Real-browser test: node test/browser.mjs   (needs playwright; set PLAYWRIGHT to its path if not installed here)
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const { chromium } = (await import(process.env.PLAYWRIGHT || 'playwright')).default;
const SHOTS = process.env.SHOTS; const PORT = +(process.env.PORT || 8799);
const srv = spawn('node', [process.env.SERVER || 'server/index.js'], { env: { ...process.env, DEMO: '1', PORT, TURN_PORT: 34781, RELAY_MIN_PORT: 34900, RELAY_MAX_PORT: 34999 }, stdio: ['ignore', 'pipe', 'inherit'] });
process.on('exit', () => srv.kill()); // also when the browser fails to start
await new Promise((r) => srv.stdout.on('data', (d) => (String(d).includes('STUN') ? r() : console.log(String(d).trim()))));
const browser = await chromium.launch({ channel: process.env.CHANNEL, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--auto-accept-this-tab-capture', '--autoplay-policy=no-user-gesture-required'] });
const errors = [];
const open = async (name, q = '', view = { width: 1280, height: 760 }) => {
  const page = await (await browser.newContext({ viewport: view, permissions: ['camera', 'microphone'] })).newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  await page.goto(`http://localhost:${PORT}/?name=${name}${q}`);
  await page.waitForFunction(() => window.zen?.state === 'online');
  await page.locator('#home').waitFor();
  return page;
};
const shot = (p, n) => SHOTS && p.screenshot({ path: `${SHOTS}/${n}.png` });
// Media proof: decoded video frames and received audio energy must keep growing.
// Digital silence can still decode to one-bit noise (about 1e-9), so energy needs a floor.
const flow = (p) => p.evaluate(async () => {
  const read = async () => { const o = []; for (const x of window.zen.current.peers.values()) { let f = 0; let a = 0; for (const s of (await x.pc.getStats()).values()) { if (s.type === 'inbound-rtp' && s.kind === 'video') f = s.framesDecoded || 0; if (s.type === 'inbound-rtp' && s.kind === 'audio') a = s.totalAudioEnergy || 0; } o.push({ f, a, path: (await x.stats()).path }); } return o; };
  const one = await read(); await new Promise((r) => setTimeout(r, 1500)); const two = await read();
  return two.map((t, i) => ({ video: t.f > (one[i]?.f ?? t.f), audio: t.a - (one[i]?.a ?? t.a) > 1e-6, path: t.path }));
});
const until = async (p, want, what) => { let got; for (let i = 0; i < 8; i++) { got = await flow(p); if (got.length && got.every((g) => Object.entries(want).every(([k, v]) => g[k] === v))) return; } assert.fail(`${what}: ${JSON.stringify(got)}`); };
const dial = async (a, b, bName, kind = 'video') => { await a.fill('#to', bName); await a.click(`#call-form button[value=${kind}]`); await b.locator('#incoming[open]').waitFor(); };

const cases = {
  async direct() {
    const [a, b] = await Promise.all([open('Aarav'), open('Priya', '', { width: 390, height: 844 })]);
    await shot(a, 'home'); await shot(b, 'home-phone');
    await dial(a, b, 'Priya'); await shot(b, 'incoming'); await shot(a, 'ringing');
    await b.click('#in-accept');
    await Promise.all([until(a, { video: true, audio: true, path: 'direct' }, 'a'), until(b, { video: true, audio: true }, 'b')]);
    await shot(a, 'call'); await shot(b, 'call-phone');
    await a.click('#c-cam'); await until(b, { video: false, audio: true }, 'camera off');
    await a.click('#c-mic'); await until(b, { audio: false }, 'mic off'); await shot(b, 'muted');
    await a.click('#c-cam'); await a.click('#c-mic'); await until(b, { video: true, audio: true }, 'both back on');
    await b.click('#c-end'); await a.locator('#home').waitFor();
    assert.equal(await a.evaluate(() => window.zen.current), null);
    await dial(a, b, 'Priya'); await b.click('#in-reject'); await a.locator('#home').waitFor();
    assert.match(await a.textContent('#home-error'), /declined/);
  },
  async relayUdp() {
    const [a, b] = await Promise.all([open('Udp1', '&relay'), open('Udp2', '&relay')]);
    await dial(a, b, 'Udp2'); await b.click('#in-accept');
    await until(a, { video: true, audio: true, path: 'relay' }, 'relay udp');
  },
  async relayTcp() {
    const [a, b] = await Promise.all([open('Tcp1', '&relay'), open('Tcp2', '&relay')]);
    for (const p of [a, b]) await p.evaluate(() => { window.zen.ice = window.zen.ice.slice(1).map((s) => ({ ...s, urls: s.urls.filter((u) => u.endsWith('tcp')) })); });
    await dial(a, b, 'Tcp2'); await b.click('#in-accept');
    await until(a, { video: true, audio: true, path: 'relay' }, 'relay tcp');
  },
  async voiceThenVideoThenScreen() {
    const [a, b] = await Promise.all([open('Voice1'), open('Voice2')]);
    await dial(a, b, 'Voice2', 'voice'); await b.click('#in-accept');
    await until(b, { video: false, audio: true }, 'voice');
    await Promise.all([a.click('#c-cam'), b.click('#c-cam')]); // both at once: negotiation clash
    await Promise.all([until(a, { video: true, audio: true }, 'upgrade a'), until(b, { video: true, audio: true }, 'upgrade b')]);
    // Headless has no screen picker, so stand in a canvas for the chosen screen.
    await a.evaluate(() => { navigator.mediaDevices.getDisplayMedia = async () => { const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d'); let i = 0; setInterval(() => { g.fillStyle = `hsl(${i++ % 360} 50% 50%)`; g.fillRect(0, 0, 1280, 720); }, 40); return c.captureStream(25); }; });
    await a.click('#c-screen'); await until(b, { video: true }, 'screen');
    assert.ok(await b.locator('.tile.screen').count());
    await a.click('#c-screen'); await until(b, { video: true }, 'camera after screen');
  },
  async group() {
    const ps = await Promise.all(['Asha', 'Kabir', 'Meera'].map((n) => open(n)));
    for (const p of ps) { await p.fill('#room', 'standup'); await p.click('#room-form button'); }
    await ps[0].waitForFunction(() => window.zen.current?.peers.size === 2);
    await Promise.all(ps.map((p) => until(p, { video: true, audio: true }, 'group')));
    await shot(ps[0], 'group');
    await ps[2].evaluate(() => { window.zen.disconnect = () => {}; window.zen.closed = true; window.zen.ws.close(); });
    await ps[0].waitForFunction(() => window.zen.current.peers.size === 1, null, { timeout: 25000 });
  },
  // A call must outlive the connection to the server being replaced again and again.
  async longCall() {
    const [a, b] = await Promise.all([open('Long1'), open('Long2')]);
    await dial(a, b, 'Long2'); await b.click('#in-accept'); await until(a, { video: true }, 'start');
    await a.evaluate(() => { window.states = []; window.zen.on('state', (s) => window.states.push(s)); });
    const first = await a.evaluate(() => { window.w0 = window.zen.ws; return window.zen.ws.url; });
    await a.waitForTimeout(14000);
    if (process.env.SERVER) assert.ok(await a.evaluate(() => window.w0 !== window.zen.ws), `connection was replaced ${first}`);
    assert.deepEqual(await a.evaluate(() => window.states), [], 'the user never saw a reconnect');
    await Promise.all([until(a, { video: true, audio: true }, 'later a'), until(b, { video: true, audio: true }, 'later b')]);
    await b.click('#c-end'); await a.locator('#home').waitFor();
  },
  async networkDrop() {
    const [a, b] = await Promise.all([open('Drop1'), open('Drop2')]);
    await dial(a, b, 'Drop2'); await b.click('#in-accept'); await until(a, { video: true }, 'before drop');
    const ufrag = () => a.evaluate(() => [...window.zen.current.peers.values()][0].pc.localDescription.sdp.match(/ice-ufrag:(\S+)/)[1]);
    const before = await ufrag();
    await a.evaluate(() => window.zen.ws.close());
    await a.waitForFunction(() => window.zen.state !== 'online'); await a.waitForFunction(() => window.zen.state === 'online');
    await Promise.all([until(a, { video: true, audio: true }, 'after drop a'), until(b, { video: true, audio: true }, 'after drop b')]);
    assert.notEqual(await ufrag(), before, 'new network path negotiated');
  },
};
const only = process.argv.slice(2);
let bad = 0;
await Promise.all(Object.entries(cases).filter(([n]) => !only.length || only.includes(n)).map(async ([n, f]) => {
  const t = Date.now();
  try { await f(); console.log(`ok   ${n} ${Date.now() - t}ms`); } catch (e) { bad++; console.log(`FAIL ${n} ${e.message}`); }
}));
if (errors.length) { bad++; console.log('page errors:', errors); }
await browser.close(); srv.kill(); await new Promise((r) => srv.on('close', r)); process.exit(bad ? 1 : 0);
