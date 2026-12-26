# Barecall

[![test](https://github.com/Jaivansh-777/barecall/actions/workflows/test.yml/badge.svg)](https://github.com/Jaivansh-777/barecall/actions/workflows/test.yml)

Self-hosted voice and video calling with zero npm dependencies. The WebSocket server, signaling, STUN/TURN relay, Redis client and browser SDK are all in this repo.

![The demo app](docs/img/demo.png)

> Early version (0.1). It has automated tests, including real calls in Chrome, but has not been used in production.

## What makes it different

- **The whole path is readable.** Many WebRTC projects stop at signaling and point to someone else's relay. Here the relay, the WebSocket protocol and the Redis protocol are short plain JavaScript files with no build step.
- **Zero npm dependencies.** `npm start` works without `npm install`. The browser SDK is one file, about 7 KB gzipped.
- **Calls survive a bad network.** The server holds your place for 15 seconds, messages wait in an inbox, and the SDK reconnects and looks for a new network path.
- **Signaling runs on serverless too.** State lives in Redis, so two people in one call can be on different instances. The SDK opens its next connection before the host cuts the old one.
- **The relay is locked down.** It uses expiring credentials, refuses to reach private networks, and limits relays per user.
- **Tests make real calls.** Chrome instances call each other and the tests check that decoded video frames and received audio keep growing, directly and through the relay over UDP and TCP.

## Architecture

![Architecture: two browsers, the signaling server, and the STUN/TURN relay](docs/img/architecture.png)

What happens during a call:

```mermaid
sequenceDiagram
  autonumber
  participant A as Browser A
  participant S as Signaling
  participant T as STUN/TURN
  participant B as Browser B
  A->>S: WebSocket login with signed token
  S-->>A: welcome, relay credentials
  B->>S: WebSocket login with signed token
  S-->>B: welcome, relay credentials
  A->>S: call B
  S->>B: incoming (every free device rings)
  B->>S: accept
  S->>A: peer joined
  B->>S: offer
  S->>A: offer
  A->>S: answer
  S->>B: answer
  par finding a path
    A->>T: public address? reserve a relay
    B->>T: public address? reserve a relay
    A->>S: ICE candidates
    S->>B: ICE candidates
    B->>S: ICE candidates
    S->>A: ICE candidates
  end
  alt direct path works
    A->>B: encrypted audio and video, both ways
  else direct path blocked
    A->>T: encrypted packets
    T->>B: forwarded, cannot be decrypted here
  end
  Note over A,S: Connection drops: seat held for 15 s
  A->>S: login with resume key
  S-->>A: same call, waiting messages
  A->>B: ICE restart finds a new path
```

Media is encrypted between the browsers (DTLS-SRTP). The relay forwards packets it cannot read.

| Part | File | Job |
|---|---|---|
| WebSocket server | `server/ws.js` | RFC 6455 protocol on a raw socket |
| Signaling | `server/signaling.js` | online status, ringing, accept/decline, rooms, resume after a drop |
| STUN/TURN relay | `server/stun.js`, `server/turn.js` | finds public addresses, relays media when a direct path fails |
| Call state | `server/store.js`, `server/redis.js` | in memory on one server, in Redis on Vercel |
| Vercel functions | `api/`, `vercel.json` | the same signaling code as a serverless function |
| Login tokens | `server/token.js` | signed, expiring user tokens |
| Browser SDK | `sdk/barecall.js` | the file your apps import |
| Demo app | `demo/` | full calling UI built on the SDK |

Capture, codecs (Opus, VP8/H.264), echo cancellation and encryption come from WebRTC, which is built into every browser.

<details>
<summary>The same story in one picture</summary>

![What happens when you tap call](docs/img/explainer.png)

</details>

## Try it

    npm run demo        # http://localhost:8787

Open it in two windows with two different names. Add `?relay` to the URL to force media through the relay.
Another device needs HTTPS, because browsers block the camera on plain `http://` addresses other than localhost.

## Use it in an app

Backend, after checking who the user is (never expose the secret to the browser):

```js
import { createToken } from './server/token.js';
const token = createToken({ userId: 'priya', name: 'Priya', rooms: ['team-standup'] }, process.env.BARECALL_SECRET);
```

`rooms` lists the rooms this user may join, or `'*'` for any. Leave it out and they can join none. Direct calls are not limited by it: any signed-in user can ring any other.

Not on Node? Token = `body + "." + base64url(HMAC_SHA256(secret, "token:" + body))`, where `body` is base64url of `{"u":userId,"n":name,"e":expiryUnixSeconds,"r":["room"]}`.

Browser:

```js
import { Barecall } from 'https://calls.example.com/barecall.js';

const client = new Barecall({ url: 'wss://calls.example.com/ws', getToken: async () => (await fetch('/my-token')).text() });
await client.connect();

const attach = (call) => {
  call.on('stream', (peer) => { remoteVideo.srcObject = peer.stream; });
  call.on('ended', (reason) => console.log(reason));
  myVideo.srcObject = call.local;      // mute this element
};

client.on('incoming', async (inv) => {    // inv.from.name, inv.video
  attach(await inv.accept());          // or inv.reject()
});

attach(await client.call('priya', { video: true }));   // one user, or an array
// attach(await client.join('team-standup', { video: true }));
```

Call: `setMic(bool)`, `setCamera(bool)`, `flipCamera()`, `setScreen(bool)`, `hangup()`, `media`, `peers`.
Call events: `peer`, `stream`, `peer-media`, `peer-state`, `peer-left`, `declined`, `local`, `ended`.
Client: `online(['a','b'])`, `disconnect()`, events `incoming` and `state`.
Peer: `name`, `userId`, `stream`, `media`, `stats()` gives path (direct or relay), rtt and loss.
Errors are `CallError` with a `code`: `offline`, `busy`, `full`, `room-forbidden`, `permission-denied`, `no-device`, `insecure-page` and so on.
Pass `iceTransportPolicy: 'relay'` to stop callers seeing each other's IP address (all media then uses your bandwidth).

## Put it online: Vercel

Signaling, SDK and demo run on Vercel. The relay does not, because Vercel functions cannot open UDP ports.

    vercel link
    vercel integration add upstash/upstash-kv      # Redis, sets REDIS_URL. Pick Mumbai (same region as vercel.json)
    openssl rand -hex 32 | vercel env add BARECALL_SECRET production
    printf 1 | vercel env add DEMO production      # optional: public demo page, anyone can use any name
    vercel deploy --prod

Your apps then use `wss://<project>.vercel.app/ws` and `https://<project>.vercel.app/barecall.js`.

Add a relay, or calls between some mobile and office networks will not connect. Either:

- **Your own:** run this project on any small server (next section) with the same `BARECALL_SECRET`, and set on Vercel
  `TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp`
- **Cloudflare TURN:** create a TURN key in the Cloudflare dashboard and set `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`.

Good to know:

- Every online user holds a WebSocket open, which counts towards your Vercel usage. On a free plan that allowance is shared by all your projects, so use a separate account or your own server for a public demo.
- Vercel ends every connection after 300 s. The SDK opens the next one at 240 s and switches over; media is not affected.
- Redis is used for each connect, once a minute per online user, and for each call. Watch the free quota as users grow.
- If preview and production share one Redis, give each its own `REDIS_PREFIX`.

## Put it online: your own server

Needs a Linux server with a public IPv4 address. Runs everything, relay included, without Redis.

1. Point a domain's A record at the server. Install Node 22.2+ and [Caddy](https://caddyserver.com) (free HTTPS).
2. `cp .env.example .env` and fill it in. Leave `DEMO` unset: demo login lets anyone use any name.
3. Caddyfile:

       calls.example.com {
           reverse_proxy localhost:8787
       }

4. Open ports in the firewall and in the cloud provider's security rules: TCP 80, 443; UDP and TCP 3478; UDP 49160-49660. Keep 8787 closed.
5. Run `npm start` under systemd or similar so it restarts on boot.

Optional `TLS_CERT` and `TLS_KEY` add TURN over TLS (port 5349) for very strict networks. They also switch the web port to HTTPS, so run without Caddy or proxy to `https://`.

## Limits

- Groups are peer to peer: each person uploads a copy to everyone else, so the cap is 6. Larger calls need a media server (SFU).
- On your own server, state is in memory, so a restart ends signaling for current calls. Set `REDIS_URL` to keep it.
- An incoming call only rings while the app is open. Ringing a closed app needs push notifications.
- The relay is IPv4.

## Test

    npm test                     # protocol tests
    REDIS_URL=redis://127.0.0.1:6379 npm test                 # the same, also on a real Redis
    node test/browser.mjs        # real browser calls (needs playwright)
    REDIS_URL=... SERVER=test/vercel-local.mjs node test/browser.mjs   # same calls on a local imitation of Vercel

## License

MIT. The demo's fonts, Anton and Archivo, are under the SIL Open Font License (`demo/fonts/*-OFL.txt`).
