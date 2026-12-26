// STUN message format (RFC 5389): parse, build, sign, verify.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';

export const COOKIE = 0x2112a442;
export const METHOD = { BINDING: 1, ALLOCATE: 3, REFRESH: 4, SEND: 6, DATA: 7, PERMISSION: 8, CHANNEL: 9 };
export const CLASS = { REQUEST: 0, INDICATION: 0x10, SUCCESS: 0x100, ERROR: 0x110 };
export const ATTR = {
  USERNAME: 0x06, INTEGRITY: 0x08, ERROR: 0x09, UNKNOWN: 0x0a, CHANNEL: 0x0c, LIFETIME: 0x0d,
  PEER: 0x12, DATA: 0x13, REALM: 0x14, NONCE: 0x15, RELAYED: 0x16, FAMILY: 0x17,
  TRANSPORT: 0x19, MAPPED: 0x20, SOFTWARE: 0x8022, FINGERPRINT: 0x8028,
};

export function isStun(b) {
  return b.length >= 20 && (b[0] & 0xc0) === 0 && b.readUInt32BE(4) === COOKIE;
}

export function parse(b) {
  if (!isStun(b)) return null;
  const type = b.readUInt16BE(0);
  const len = b.readUInt16BE(2);
  if (len % 4 || b.length < 20 + len) return null;
  const msg = { method: type & 0x3eef, cls: type & 0x110, txid: b.subarray(8, 20), attrs: new Map(), peers: [], integrityAt: -1, raw: b };
  let p = 20;
  while (p + 4 <= 20 + len) {
    const t = b.readUInt16BE(p);
    const l = b.readUInt16BE(p + 2);
    if (p + 4 + l > 20 + len) return null;
    const v = b.subarray(p + 4, p + 4 + l);
    // Anything after MESSAGE-INTEGRITY is unsigned, so it must be ignored.
    if (msg.integrityAt < 0) {
      if (t === ATTR.INTEGRITY) msg.integrityAt = p;
      if (t === ATTR.PEER) msg.peers.push(v);
      if (!msg.attrs.has(t)) msg.attrs.set(t, v);
    }
    p += 4 + l + ((4 - (l % 4)) % 4);
  }
  return msg;
}

export const longTermKey = (user, realm, pass) => createHash('md5').update(`${user}:${realm}:${pass}`).digest();

function hmacUpTo(raw, end, key) {
  const head = Buffer.from(raw.subarray(0, end));
  head.writeUInt16BE(end - 20 + 24, 2); // length as if the message ended after this attribute
  return createHmac('sha1', key).update(head).digest();
}

export function verifyIntegrity(msg, key) {
  const got = msg.attrs.get(ATTR.INTEGRITY);
  if (!got || got.length !== 20) return false;
  return timingSafeEqual(got, hmacUpTo(msg.raw, msg.integrityAt, key));
}

export function build(method, cls, txid, attrs, key) {
  const parts = [Buffer.alloc(20)];
  let size = 0;
  const add = (t, v) => {
    const pad = (4 - (v.length % 4)) % 4;
    const a = Buffer.alloc(4 + v.length + pad);
    a.writeUInt16BE(t, 0);
    a.writeUInt16BE(v.length, 2);
    v.copy(a, 4);
    parts.push(a);
    size += a.length;
  };
  for (const [t, v] of attrs) add(t, Buffer.isBuffer(v) ? v : Buffer.from(v));
  parts[0].writeUInt16BE(method | cls, 0);
  parts[0].writeUInt32BE(COOKIE, 4);
  txid.copy(parts[0], 8);
  if (key) add(ATTR.INTEGRITY, hmacUpTo(Buffer.concat(parts), 20 + size, key));
  parts[0].writeUInt16BE(size + 8, 2);
  const fp = Buffer.alloc(4);
  fp.writeUInt32BE((crc32(Buffer.concat(parts)) ^ 0x5354554e) >>> 0);
  add(ATTR.FINGERPRINT, fp);
  parts[0].writeUInt16BE(size, 2);
  return Buffer.concat(parts);
}

export function xorAddress(ip, port) {
  const b = Buffer.alloc(8);
  b[1] = 1;
  b.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  const o = ip.split('.').map(Number);
  b.writeUInt32BE((((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) ^ COOKIE) >>> 0, 4);
  return b;
}

// Returns null for IPv6, which this relay does not carry.
export function readXorAddress(v) {
  if (!v || v.length !== 8 || v[1] !== 1) return null;
  const n = (v.readUInt32BE(4) ^ COOKIE) >>> 0;
  return { ip: [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'), port: v.readUInt16BE(2) ^ (COOKIE >>> 16) };
}

export function errorAttr(code, reason) {
  return Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(reason)]);
}

export const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
