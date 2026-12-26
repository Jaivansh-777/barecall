// Barecall browser SDK. One file, no dependencies.
//
//   const zen = new Barecall({ url: 'wss://calls.example.com/ws', getToken: () => fetchTokenFromMyBackend() });
//   await zen.connect();
//   zen.on('incoming', (inv) => inv.accept({ video: true }));
//   const call = await zen.call('priya', { video: true });
//   call.on('stream', (peer) => { videoEl.srcObject = peer.stream; });

class Emitter {
  #h = new Map();
  on(type, fn) {
    if (!this.#h.has(type)) this.#h.set(type, new Set());
    this.#h.get(type).add(fn);
    return () => this.#h.get(type).delete(fn);
  }
  emit(type, ...args) {
    for (const fn of [...(this.#h.get(type) || [])]) {
      try { fn(...args); } catch (e) { console.error('[barecall] handler for', type, e); }
    }
  }
}

export class CallError extends Error {
  constructor(code, message) { super(message || code); this.name = 'CallError'; this.code = code; }
}

const MEDIA_ERRORS = {
  NotAllowedError: ['permission-denied', 'Camera or microphone permission was blocked.'],
  NotFoundError: ['no-device', 'No camera or microphone was found.'],
  NotReadableError: ['device-busy', 'Another app is using the camera or microphone.'],
};

async function capture(constraints) {
  if (!navigator.mediaDevices?.getUserMedia) throw new CallError('insecure-page', 'Calls need HTTPS (or localhost).');
  try { return await navigator.mediaDevices.getUserMedia(constraints); }
  catch (e) { const [code, msg] = MEDIA_ERRORS[e.name] || ['media-failed', e.message]; throw new CallError(code, msg); }
}

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };

export class Barecall extends Emitter {
  // iceTransportPolicy 'relay' forces media through your TURN server (hides users' IPs from each other).
  constructor({ url, getToken, iceTransportPolicy = 'all' }) {
    super();
    Object.assign(this, { url, getToken, iceTransportPolicy });
    this.state = 'offline';
    this.current = null;
    this.ice = [];
    this.pending = new Map();
    this.invites = new Map();
    this.outbox = [];
    this.seq = 0;
    this.retry = 0;
    this.closed = true;
    this.wake = () => { if (!this.closed && this.state !== 'online' && this.retryTimer) { clearTimeout(this.retryTimer); this.#open().catch(() => {}); } };
  }

  async connect() {
    if (!this.closed) throw new CallError('already-connected');
    this.closed = false;
    window.addEventListener('online', this.wake);
    try { return await this.#open(); }
    catch (e) { this.disconnect(); throw e; }
  }

  disconnect() {
    this.current?.hangup();
    this.send({ type: 'bye' });
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.refreshTimer);
    window.removeEventListener('online', this.wake);
    this.ws?.close();
    this.resume = undefined;
    this.#setState('offline');
  }

  async call(to, { video = false, audio = true } = {}) {
    return this.#begin({ type: 'call', to: [].concat(to), video }, { video, audio });
  }

  async join(room, { video = false, audio = true } = {}) {
    return this.#begin({ type: 'join', room }, { video, audio });
  }

  async online(users) { return (await this.request({ type: 'online', users })).online; }

  async #begin(msg, want) {
    if (this.current) throw new CallError('already-in-call', 'You are already in a call.');
    const call = this.current = new Call(this, msg.type === 'join');
    try {
      await call.openMedia(want);
      if (call.ended) throw new CallError('cancelled');
      const r = await this.request({ ...msg, media: call.media });
      if (call.ended) { this.send({ type: 'leave' }); throw new CallError('cancelled'); }
      call.begin(r);
      return call;
    } catch (e) { call.finish(e.code || 'failed'); throw e; }
  }

  #setState(s) { if (s !== this.state) { this.state = s; this.emit('state', s); } }

  // Some hosts (Vercel) cut every connection after a few minutes. Open the next
  // one first and switch over, so nobody notices.
  #planRefresh(ms) {
    clearTimeout(this.refreshTimer);
    if (!ms) return;
    this.refreshTimer = setTimeout(() => {
      if (this.closed || this.state !== 'online') return;
      if (this.pending.size) return this.#planRefresh(1000);
      this.refreshing = true;
      this.#open(true).catch(() => {
        if (this.closed) return;
        if (this.ws.readyState > 1) this.#schedule(); else this.#planRefresh(15e3);
      }).finally(() => { this.refreshing = false; });
    }, ms);
  }

  async #open(quiet = false) {
    if (!quiet) { this.retryTimer = null; this.#setState('connecting'); }
    let token;
    try { token = await this.getToken(); }
    catch (e) { if (!quiet) this.#schedule(); throw e; }
    if (this.closed) throw new CallError('cancelled');
    return new Promise((resolve, reject) => {
      const old = quiet ? this.ws : null;
      const ws = new WebSocket(this.url);
      if (!quiet) this.ws = ws;
      let welcomed = false;
      const giveUp = setTimeout(() => ws.close(), 10e3);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, resume: this.resume }));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'welcome') {
          welcomed = true; clearTimeout(giveUp);
          if (this.closed) return ws.close();
          if (old && old !== this.ws) return ws.close(); // the old one dropped and a normal reconnect took over
          this.ws = ws;
          this.#welcome(m, quiet); resolve(this);
          old?.close();
        } else this.#receive(m);
      };
      ws.onclose = (ev) => {
        clearTimeout(giveUp);
        if (!welcomed && quiet) reject(new CallError('unreachable'));
        if (ws !== this.ws || (ev.code === 4409 && this.refreshing)) return; // the next connection is already on its way
        for (const p of this.pending.values()) p.reject(new CallError('connection-lost', 'Connection to the server was lost.'));
        this.pending.clear();
        if (!welcomed) reject(new CallError(ev.code === 4401 ? 'auth-failed' : 'unreachable', ev.reason || 'Could not reach the call server.'));
        if (ev.code === 4409) { this.closed = true; this.current?.finish('replaced'); this.#setState('offline'); return; }
        this.#schedule();
      };
    });
  }

  #schedule() {
    if (this.closed) return;
    this.#setState('reconnecting');
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.#open().catch(() => {}), Math.min(10e3, 500 * 2 ** this.retry++) * (0.7 + Math.random() * 0.6));
  }

  #welcome(m, quiet) {
    this.retry = 0;
    this.#planRefresh(m.refreshMs);
    Object.assign(this, { resume: m.resume, peerId: m.peerId, userId: m.userId, name: m.name, ice: m.ice });
    if (!m.resumed) {
      // The server forgot us (long outage or restart): that call and those invites are gone.
      this.outbox = [];
      this.current?.active && this.current.finish('disconnected');
      for (const i of this.invites.values()) i.end('cancelled');
    }
    this.#setState('online');
    const queued = this.outbox; this.outbox = [];
    for (const x of queued) this.send(x);
    if (m.resumed && this.current?.active) this.current.resync(m.call, !quiet);
    else if (m.call && !this.current) this.send({ type: 'leave' }); // our hang-up got lost with the old connection
  }

  send(m) {
    if (this.state === 'online' && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
    else if (!this.closed && this.outbox.length < 500) this.outbox.push(m);
  }

  request(m) {
    return new Promise((resolve, reject) => {
      if (this.state !== 'online') return reject(new CallError('not-connected', 'Not connected to the call server.'));
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CallError('timeout', 'The call server did not answer.')); }, 10e3);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); r.error ? reject(new CallError(r.error)) : resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ ...m, id });
    });
  }

  #receive(m) {
    const call = this.current;
    switch (m.type) {
      case 'reply': this.pending.get(m.id)?.resolve(m); this.pending.delete(m.id); return;
      case 'incoming': {
        if (this.invites.has(m.callId)) return;
        const invite = new Invite(this, m);
        this.invites.set(m.callId, invite);
        this.emit('incoming', invite);
        return;
      }
      case 'incoming-ended': this.invites.get(m.callId)?.end(m.reason); return;
      default: call?.receive(m);
    }
  }

  async acceptInvite(invite, want) {
    const call = await this.#begin({ type: 'accept', callId: invite.callId }, want);
    call.with = invite.from;
    return call;
  }
}

class Invite extends Emitter {
  constructor(client, m) { super(); this.client = client; this.callId = m.callId; this.from = m.from; this.video = m.video; this.group = m.group; this.timer = setTimeout(() => this.end('missed'), (m.expiresMs || 45e3) + 3000); }
  // Rejects with a CallError if the caller gave up or the camera was refused; the invite can then be retried.
  async accept({ video = this.video, audio = true } = {}) {
    const call = await this.client.acceptInvite(this, { video, audio });
    clearTimeout(this.timer);
    this.client.invites.delete(this.callId);
    return call;
  }
  reject() { this.client.send({ type: 'reject', callId: this.callId }); this.end('rejected'); }
  end(reason) { clearTimeout(this.timer); if (this.client.invites.delete(this.callId)) this.emit('ended', reason); }
}

class Call extends Emitter {
  constructor(client, room) {
    super();
    this.client = client;
    this.room = room;
    this.peers = new Map();
    this.local = new MediaStream();
    this.media = { mic: false, cam: false, screen: false };
    this.facing = 'user';
    this.early = [];
    this.active = false;
    this.ended = false;
  }

  async openMedia({ audio, video }) {
    if (!audio && !video) return;
    let stream;
    try { stream = await capture({ audio: audio && AUDIO, video: video && { ...VIDEO, facingMode: this.facing } }); }
    catch (e) {
      // A missing or busy camera should not block the call: carry on with voice.
      if (!(audio && video) || e.code === 'permission-denied' || e.code === 'insecure-page') throw e;
      stream = await capture({ audio: AUDIO });
      this.cameraError = e;
    }
    if (this.ended) { stream.getTracks().forEach((t) => t.stop()); return; }
    for (const t of stream.getTracks()) this.#adopt(t);
    this.media = { mic: !!this.#track('audio'), cam: !!this.#track('video'), screen: false };
  }

  #track(kind) { return this.local.getTracks().find((t) => t.kind === kind) || null; }

  #adopt(track) {
    const old = this.#track(track.kind);
    if (old) { this.local.removeTrack(old); old.stop(); }
    this.local.addTrack(track);
    track.onended = () => {
      if (this.#track(track.kind) !== track) return;
      this.#drop(track.kind);
      if (track.kind === 'audio') this.media.mic = false;
      else this.media.cam = this.media.screen = false;
      this.#publish();
    };
  }

  #drop(kind) { const t = this.#track(kind); if (t) { this.local.removeTrack(t); t.stop(); } }

  // Tell peers what is on, and put the current tracks on every connection.
  async #publish() {
    this.emit('local', this);
    if (!this.active) return;
    this.client.send({ type: 'media', media: this.media });
    await Promise.all([...this.peers.values()].map((p) => p.syncTracks()));
  }

  begin({ callId, peers }) {
    this.callId = callId;
    this.active = true;
    for (const p of peers) this.#addPeer(p, true); // the newcomer always makes the offer
    const early = this.early; this.early = [];
    for (const m of early) this.receive(m);
  }

  #addPeer(info, initiator) {
    const peer = new Peer(this, info, initiator);
    this.peers.set(info.peerId, peer);
    for (const p of this.peers.values()) p.tune();
    queueMicrotask(() => { if (!peer.closed) this.emit('peer', peer); });
    peer.start();
    return peer;
  }

  #removePeer(id, reason) {
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    p.close();
    for (const q of this.peers.values()) q.tune();
    this.emit('peer-left', p, reason);
  }

  receive(m) {
    if (this.ended) return;
    if (!this.active) { this.early.push(m); return; }
    switch (m.type) {
      case 'peer-join': if (!this.peers.has(m.peer.peerId)) this.#addPeer(m.peer, false); break;
      case 'peer-leave': this.#removePeer(m.peerId, m.reason); break;
      case 'signal': this.peers.get(m.from)?.signal(m.data); break;
      case 'media': { const p = this.peers.get(m.peerId); if (p) { p.media = m.media; this.emit('peer-media', p); } break; }
      case 'declined': this.emit('declined', m.userId, m.reason); break;
      case 'ended': if (m.callId === this.callId) this.finish(m.reason); break;
    }
  }

  // Back online after a drop: line up with who the server says is here, then find new network paths.
  resync(call, newPaths) {
    if (!call || call.callId !== this.callId) return this.finish('disconnected');
    const here = new Set(call.peers.map((p) => p.peerId));
    for (const id of [...this.peers.keys()]) if (!here.has(id)) this.#removePeer(id, 'disconnected');
    this.client.send({ type: 'media', media: this.media });
    for (const info of call.peers) {
      const p = this.peers.get(info.peerId);
      if (!p) { this.#addPeer(info, false); continue; }
      p.media = info.media;
      this.emit('peer-media', p);
    }
    if (!newPaths) return;
    // Messages in flight when the connection died are gone in both directions.
    for (const p of this.peers.values()) { p.say({ resend: true }); p.resend(); p.restart(); }
  }

  async setMic(on) {
    if (on && !this.#track('audio')) {
      this.#adopt((await capture({ audio: AUDIO })).getAudioTracks()[0]);
    }
    const t = this.#track('audio');
    if (t) t.enabled = on;
    this.media.mic = !!t && on;
    await this.#publish();
  }

  async setCamera(on) {
    if (on) {
      const t = (await capture({ video: { ...VIDEO, facingMode: this.facing } })).getVideoTracks()[0];
      if (this.ended) return t.stop();
      this.#adopt(t);
    } else this.#drop('video'); // really stops the camera, so its light goes off
    this.media.cam = on;
    this.media.screen = false;
    await this.#publish();
  }

  async flipCamera() {
    this.facing = this.facing === 'user' ? 'environment' : 'user';
    if (!this.media.cam) return;
    this.#drop('video'); // phones cannot open both cameras at once
    await this.setCamera(true);
  }

  async setScreen(on) {
    if (on) {
      let s;
      try { s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 30 } } }); }
      catch (e) { if (e.name === 'NotAllowedError') return false; throw new CallError('screen-failed', e.message); }
      const t = s.getVideoTracks()[0];
      if (this.ended) { t.stop(); return false; }
      t.contentHint = 'detail';
      this.camBefore = this.media.cam;
      this.#adopt(t);
      this.media.cam = false; this.media.screen = true;
      await this.#publish();
      return true;
    }
    if (!this.media.screen) return true;
    this.#drop('video');
    this.media.screen = false;
    if (this.camBefore) await this.setCamera(true); else await this.#publish();
    return true;
  }

  hangup() {
    if (this.ended) return;
    if (this.active) this.client.send({ type: 'leave' });
    this.finish('hangup');
  }

  finish(reason) {
    if (this.ended) return;
    this.ended = true;
    this.active = false;
    for (const p of this.peers.values()) p.close();
    this.peers.clear();
    this.local.getTracks().forEach((t) => t.stop());
    if (this.client.current === this) this.client.current = null;
    this.emit('ended', reason);
  }
}

// One direct, encrypted connection to one other participant.
class Peer {
  constructor(call, info, initiator) {
    Object.assign(this, info);
    this.call = call;
    this.initiator = initiator;
    this.polite = initiator;
    this.stream = new MediaStream();
    this.state = 'connecting';
    this.chain = Promise.resolve();
    this.closed = false;
  }

  start() {
    const pc = this.pc = new RTCPeerConnection({ iceServers: this.call.client.ice, iceTransportPolicy: this.call.client.iceTransportPolicy, bundlePolicy: 'max-bundle' });
    const say = (data) => { if (!this.closed) this.call.client.send({ type: 'signal', to: this.peerId, data }); };
    pc.onicecandidate = (e) => { if (e.candidate) say({ candidate: e.candidate }); };
    pc.ontrack = (e) => { this.stream.addTrack(e.track); this.call.emit('stream', this); };
    pc.onnegotiationneeded = async () => {
      try {
        this.offering = true;
        await pc.setLocalDescription();
        this.offer = { description: pc.localDescription, n: this.offerCount = (this.offerCount || 0) + 1 };
        say(this.offer);
      } catch (e) { if (!this.closed) console.error('[barecall] offer', e); }
      finally { this.offering = false; }
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      clearTimeout(this.lostTimer);
      if (s === 'connected') { this.#set('connected'); this.tune(); }
      if (s === 'disconnected') { this.#set('reconnecting'); this.lostTimer = setTimeout(() => this.restart(), 3000); }
      if (s === 'failed') { this.#set('reconnecting'); this.restart(); this.lostTimer = setInterval(() => this.restart(), 8000); }
    };
    this.say = say;
    if (this.initiator) {
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.addTransceiver('video', { direction: 'recvonly' });
      this.syncTracks();
    }
  }

  #set(s) { if (!this.closed && s !== this.state) { this.state = s; this.call.emit('peer-state', this); } }

  // There is always exactly one audio and one video lane. Turning something on or
  // off swaps the track in its lane, so calls never pile up dead tracks.
  async syncTracks() {
    if (this.closed) return;
    await Promise.all(this.pc.getTransceivers().map(async (t) => {
      if (t.stopped) return;
      const track = this.call.local.getTracks().find((x) => x.kind === t.receiver.track.kind) || null;
      t.sender.setStreams?.(this.call.local); // same stream id keeps lips and voice in sync
      t.direction = track ? 'sendrecv' : 'recvonly';
      if (t.sender.track !== track) await t.sender.replaceTrack(track);
    })).catch((e) => { if (!this.closed) throw e; });
    this.tune();
  }

  // Everyone uploads one copy per person, so shrink each copy as the call grows.
  async tune() {
    if (this.closed || !this.pc) return;
    const n = this.call.peers.size;
    const max = this.call.media.screen ? 2_500_000 : n <= 1 ? 2_000_000 : n <= 3 ? 700_000 : 350_000;
    for (const s of this.pc.getSenders()) {
      if (s.track?.kind !== 'video') continue;
      const p = s.getParameters();
      if (!p.encodings?.length || p.encodings[0].maxBitrate === max) continue;
      p.encodings[0].maxBitrate = max;
      try { await s.setParameters(p); } catch { /* renegotiating; the next tune applies it */ }
    }
  }

  // Messages are handled strictly in order; both sides may renegotiate at any time.
  signal(data) {
    this.chain = this.chain.then(() => this.#apply(data)).catch((e) => { if (!this.closed) console.error('[barecall] signal', e); });
  }

  // An offer nobody answered would block every later change, so send it again.
  resend() {
    if (!this.closed && this.pc.signalingState === 'have-local-offer' && this.offer) this.say(this.offer);
  }

  async #apply({ description, candidate, resend, n }) {
    if (this.closed) return;
    if (resend) return this.resend();
    const pc = this.pc;
    // Each answer names the offer it belongs to; late or repeated ones are dropped.
    if (description?.type === 'answer' && (n !== this.offerCount || pc.signalingState !== 'have-local-offer')) return;
    if (description) {
      const clash = description.type === 'offer' && (this.offering || pc.signalingState !== 'stable');
      this.ignored = !this.polite && clash;
      if (this.ignored) return;
      await pc.setRemoteDescription(description);
      for (const c of this.held?.splice(0) || []) await pc.addIceCandidate(c).catch(() => {});
      if (description.type === 'offer') {
        await this.syncTracks();
        await pc.setLocalDescription();
        this.say({ description: pc.localDescription, n });
      }
    } else if (candidate && !pc.remoteDescription) (this.held ??= []).push(candidate);
    else if (candidate) {
      try { await pc.addIceCandidate(candidate); } catch (e) { if (!this.ignored) throw e; }
    }
  }

  restart() {
    if (this.closed || this.call.client.state !== 'online') return;
    this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers: this.call.client.ice });
    this.pc.restartIce();
  }

  // { path: 'direct' | 'relay', rtt: ms, loss: 0..1 }
  async stats() {
    const out = { path: null, rtt: null, loss: 0 };
    if (this.closed) return out;
    const r = await this.pc.getStats();
    let lost = 0; let got = 0; let pair;
    for (const s of r.values()) {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = r.get(s.selectedCandidatePairId);
      if (s.type === 'candidate-pair' && s.selected) pair = s; // Firefox
      if (s.type === 'inbound-rtp') { lost += s.packetsLost || 0; got += s.packetsReceived || 0; }
    }
    if (pair) {
      const kinds = [r.get(pair.localCandidateId), r.get(pair.remoteCandidateId)].map((c) => c?.candidateType);
      out.path = kinds.includes('relay') ? 'relay' : 'direct';
      out.rtt = pair.currentRoundTripTime == null ? null : Math.round(pair.currentRoundTripTime * 1000);
    }
    const seen = got + lost;
    const was = this.lastLoss || { lost: 0, seen: 0 };
    if (seen > was.seen) out.loss = Math.max(0, (lost - was.lost) / (seen - was.seen));
    this.lastLoss = { lost, seen };
    return out;
  }

  close() {
    this.closed = true;
    clearTimeout(this.lostTimer);
    if (this.pc) { this.pc.onconnectionstatechange = null; this.pc.close(); }
  }
}
