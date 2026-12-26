// Demo login: trusts whatever name is typed. Only for DEMO=1.
import { createToken } from './token.js';

export function demoLogin(name, secret) {
  const clean = String(name || '').trim().slice(0, 40);
  const userId = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!userId) return [400, { error: 'Use at least one letter or number.' }];
  return [200, { userId, token: createToken({ userId, name: clean, rooms: '*' }, secret) }];
}
