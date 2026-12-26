import { Barecall } from '/barecall.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const show = (id) => { for (const p of ['login', 'home', 'stage']) $(p).hidden = p !== id; };
const slug = (s) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const REASONS = {
  offline: 'They are not online right now.', busy: 'They are on another call.', rejected: 'They declined the call.',
  'no-answer': 'No answer.', full: 'That room is full.', 'call-ended': 'That call has already ended.', disconnected: 'The connection was lost.',
  'bad-target': 'Enter the name of someone else, up to 5 people.', 'room-forbidden': 'You do not have access to that room.', 'bad-room': 'Use letters, numbers and dashes for the room name.',
  hangup: '', cancelled: '',
};
let zen; let call; let invite; let clock; const tiles = new Map();

// Ring sounds are generated, so there is no audio file to load.
const tone = (() => {
  let ctx; let timer;
  const beep = (freqs, at, len) => freqs.forEach((f) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = f; o.connect(g).connect(ctx.destination);
    const t = ctx.currentTime + at;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.06, t + 0.03); g.gain.setValueAtTime(0.06, t + len - 0.05); g.gain.linearRampToValueAtTime(0, t + len);
    o.start(t); o.stop(t + len);
  });
  return {
    unlock() { ctx ??= new AudioContext(); ctx.resume(); },
    play(kind) {
      this.stop(); if (!ctx) return;
      const once = () => (kind === 'in' ? (beep([660, 880], 0, 0.35), beep([660, 880], 0.5, 0.35)) : beep([425], 0, 1));
      once(); timer = setInterval(once, kind === 'in' ? 2200 : 3500);
    },
    stop() { clearInterval(timer); },
  };
})();

async function login(name) {
  const r = await fetch(`/demo/token?name=${encodeURIComponent(name)}`);
  const first = await r.json();
  if (!r.ok) throw new Error(first.error);
  zen = new Barecall({
    url: `${location.origin.replace('http', 'ws')}/ws`,
    getToken: async () => (await (await fetch(`/demo/token?name=${encodeURIComponent(name)}`)).json()).token,
    iceTransportPolicy: params.has('relay') ? 'relay' : 'all',
  });
  window.zen = zen;
  zen.on('state', (s) => {
    $('net').textContent = { online: 'Online', connecting: 'Connecting', reconnecting: 'Reconnecting' }[s] || 'Offline';
    $('net').classList.toggle('off', s !== 'online');
  });
  zen.on('incoming', onIncoming);
  await zen.connect();
  $('me').textContent = name;
  show('home'); $('to').focus();
}

$('login-form').onsubmit = async (e) => {
  e.preventDefault(); tone.unlock();
  const b = e.submitter; if (b) b.disabled = true;
  $('login-error').textContent = '';
  try { await login($('name').value.trim()); } catch (err) { $('login-error').textContent = err.message; }
  if (b) b.disabled = false;
};
$('call-form').onsubmit = (e) => {
  e.preventDefault();
  const names = $('to').value.split(',').map((s) => s.trim()).filter(Boolean);
  dial(names.join(', '), () => zen.call(names.map(slug), { video: e.submitter?.value !== 'voice' }), true);
};
$('room-form').onsubmit = (e) => {
  e.preventDefault();
  const room = $('room').value.trim();
  dial(room, () => zen.join(slug(room), { video: true }), false);
};

async function dial(title, start, ringing) {
  $('home-error').textContent = '';
  const buttons = document.querySelectorAll('#home button'); buttons.forEach((b) => { b.disabled = true; });
  try { enter(await start(), title, ringing); }
  catch (e) { $('home-error').textContent = REASONS[e.code] ?? e.message; }
  buttons.forEach((b) => { b.disabled = false; });
}

function onIncoming(inv) {
  if (invite || call) return inv.on('ended', () => {}); // already busy; the server times it out
  invite = inv;
  $('in-title').textContent = inv.from.name;
  $('in-avatar').textContent = inv.from.name[0];
  $('in-kind').textContent = `${inv.video ? 'Video' : 'Voice'} call${inv.group ? ', group' : ''}`;
  $('in-voice').hidden = !inv.video;
  $('in-error').textContent = '';
  $('incoming').showModal(); $('in-accept').focus(); tone.play('in');
  inv.on('ended', (why) => { closeInvite(); if (why === 'missed') $('home-error').textContent = `Missed call from ${inv.from.name}.`; });
}
function closeInvite() { invite = null; tone.stop(); $('incoming').close(); }
async function answer(video) {
  const inv = invite; if (!inv) return;
  tone.stop();
  try { const c = await inv.accept({ video }); closeInvite(); enter(c, inv.from.name, false); }
  catch (e) { $('in-error').textContent = REASONS[e.code] || e.message; }
}
$('in-accept').onclick = () => answer(invite?.video);
$('in-voice').onclick = () => answer(false);
$('in-reject').onclick = () => invite?.reject();
$('incoming').oncancel = (e) => { e.preventDefault(); invite?.reject(); };

function enter(c, title, ringing) {
  call = c;
  show('stage');
  $('call-title').textContent = title;
  $('call-status').textContent = ringing ? 'Ringing' : c.room ? 'Waiting for others' : 'Connecting';
  if (ringing) tone.play('out');
  $('c-screen').hidden = !navigator.mediaDevices.getDisplayMedia;
  $('c-flip').hidden = !matchMedia('(pointer: coarse)').matches;
  addTile('me', 'You', c.local);
  drawLocal();
  for (const p of c.peers.values()) onPeer(p);
  let connectedAt = 0;
  c.on('local', drawLocal);
  c.on('peer', onPeer);
  c.on('stream', (p) => { const v = tiles.get(p.peerId)?.querySelector('video'); if (v) play(v, p.stream); });
  c.on('peer-media', drawPeer);
  c.on('peer-state', (p) => { drawPeer(p); if (p.state === 'connected') connectedAt ||= Date.now(); });
  c.on('peer-left', (p) => { tiles.get(p.peerId)?.remove(); tiles.delete(p.peerId); layout(); });
  c.on('declined', (user, why) => { if (c.peers.size) return; $('call-status').textContent = REASONS[why] || why; });
  c.on('ended', (why) => {
    clearInterval(clock); tone.stop(); call = null;
    tiles.forEach((t) => t.remove()); tiles.clear();
    $('home-error').textContent = REASONS[why] ?? 'The call ended.';
    show('home'); $('to').focus();
  });
  clock = setInterval(async () => {
    if (!connectedAt) return;
    if (!c.peers.size) { $('call-status').textContent = 'Waiting for others'; return; }
    const all = await Promise.all([...c.peers.values()].map((p) => p.stats()));
    if (c.ended) return;
    const s = Math.floor((Date.now() - connectedAt) / 1000);
    const weak = all.some((x) => x.loss > 0.05 || x.rtt > 400);
    const again = [...c.peers.values()].some((p) => p.state === 'reconnecting');
    $('call-status').textContent = `${again ? 'Reconnecting  ' : weak ? 'Weak connection  ' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
}

function onPeer(p) {
  tone.stop();
  if (tiles.has(p.peerId)) return;
  if (!call.room) $('call-status').textContent = 'Connecting';
  addTile(p.peerId, p.name, p.stream); drawPeer(p);
}
function addTile(id, name, stream) {
  const t = document.createElement('div'); t.className = `tile${id === 'me' ? ' me' : ''}`;
  const v = document.createElement('video'); v.playsInline = true; v.autoplay = true; v.muted = id === 'me';
  const a = document.createElement('div'); a.className = 'avatar'; a.textContent = name[0];
  const n = document.createElement('div'); n.className = 'tag'; n.dataset.name = name; n.textContent = name;
  t.append(a, v, n); $('tiles').append(t); tiles.set(id, t);
  play(v, stream); layout();
}
function play(v, stream) { if (v.srcObject !== stream) v.srcObject = stream; v.play().catch(() => {}); }
function drawTile(t, media, state) {
  t.classList.toggle('on', media.cam || media.screen);
  t.classList.toggle('screen', media.screen);
  const n = t.querySelector('.tag');
  n.textContent = n.dataset.name + (state === 'reconnecting' ? ', reconnecting' : media.screen ? ', sharing screen' : media.mic ? '' : ', muted');
}
function drawPeer(p) { const t = tiles.get(p.peerId); if (t) drawTile(t, p.media, p.state); }
function drawLocal() {
  const m = call.media; const t = tiles.get('me');
  drawTile(t, m); t.classList.toggle('mirror', m.cam && call.facing === 'user');
  play(t.querySelector('video'), call.local);
  for (const [id, on] of [['c-mic', m.mic], ['c-cam', m.cam], ['c-screen', m.screen]]) {
    $(id).setAttribute('aria-pressed', on);
    $(id).querySelector('i').classList.toggle('cut', !on && id !== 'c-screen');
  }
}
function layout() {
  const n = tiles.size; const wide = innerWidth > innerHeight;
  $('tiles').classList.toggle('duo', n === 2);
  $('tiles').style.setProperty('--cols', n <= 2 ? 1 : wide ? (n <= 4 ? 2 : 3) : n <= 3 ? 1 : 2);
}
addEventListener('resize', layout);

const control = (id, fn) => { $(id).onclick = async () => {
  const b = $(id); if (b.disabled || !call) return; b.disabled = true;
  try { await fn(call); } catch (e) { $('call-status').textContent = e.message; }
  b.disabled = false;
}; };
control('c-mic', (c) => c.setMic(!c.media.mic));
control('c-cam', (c) => c.setCamera(!c.media.cam));
control('c-flip', (c) => c.flipCamera());
control('c-screen', (c) => c.setScreen(!c.media.screen));
$('c-end').onclick = () => call?.hangup();
addEventListener('pagehide', () => zen?.disconnect());

if (params.get('name')) { $('name').value = params.get('name'); $('login-form').requestSubmit(); }
