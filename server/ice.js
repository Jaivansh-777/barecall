// Which STUN/TURN servers the browser should use, when the relay is not part of
// this process (Vercel functions cannot open UDP ports).
import { turnCredentials } from './turn.js';

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

export function externalIce(env, secret) {
  // Your own Barecall relay (or coturn with use-auth-secret) on any small server.
  if (env.TURN_URLS) {
    const urls = env.TURN_URLS.split(',').map((s) => s.trim()).filter(Boolean);
    return async (user) => [...STUN, { urls, ...turnCredentials(env.TURN_SECRET || secret, user.userId) }];
  }
  if (env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN) {
    return async () => {
      try {
        const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`, {
          method: 'POST', signal: AbortSignal.timeout(4000), body: JSON.stringify({ ttl: 12 * 3600 }),
          headers: { authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`, 'content-type': 'application/json' },
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()).iceServers;
      } catch (e) { console.error('[ice] cloudflare turn', e.message); return STUN; } // direct calls still work
    };
  }
  return async () => STUN;
}
