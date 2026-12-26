// Login tokens. Your own backend calls createToken() after it has checked who
// the user is, and hands the result to the browser. Never ship the secret.
import { createHmac, timingSafeEqual } from 'node:crypto';

const sign = (body, secret) => createHmac('sha256', secret).update(`token:${body}`).digest('base64url');

// rooms: names this user may join, or '*' for any. Without it they can join none.
export function createToken({ userId, name = userId, ttl = 3600, rooms = [] }, secret) {
  if (!/^[\w.@-]{1,64}$/.test(userId)) throw new Error('userId must be 1-64 characters: letters, digits, _ . @ -');
  if (rooms !== '*' && !Array.isArray(rooms)) throw new Error("rooms must be an array of room names, or '*'");
  const body = Buffer.from(JSON.stringify({ u: userId, n: String(name).slice(0, 80), e: Math.floor(Date.now() / 1000) + ttl, r: rooms })).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

export function verifyToken(token, secret) {
  if (typeof token !== 'string') return null;
  const [body, sig = ''] = token.split('.');
  const want = Buffer.from(sign(body, secret));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const { u, n, e, r = [] } = JSON.parse(Buffer.from(body, 'base64url'));
    return e > Date.now() / 1000 ? { userId: u, name: n, rooms: r } : null;
  } catch { return null; }
}
