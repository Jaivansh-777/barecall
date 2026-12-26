// WebSocket server protocol (RFC 6455), written on top of a raw TCP socket.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 256 * 1024; // an SDP offer is a few KB, so this is generous
const MAX_BUFFERED = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function encodeFrame(opcode, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (n < 126) head[1] = n;
  else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = null;
    this.open = true;
    this.alive = true;
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (d) => this.#onData(d));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.#closed());
    // Dead mobile connections never send FIN. Ping, and drop anyone who stays silent.
    this.timer = setInterval(() => {
      if (!this.alive) return socket.destroy();
      this.alive = false;
      this.#write(0x9, Buffer.alloc(0));
    }, 15000);
    this.timer.unref();
  }

  send(text) { this.#write(0x1, Buffer.from(text)); }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.#write(0x8, body);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 2000).unref();
    this.#closed();
  }

  #write(opcode, payload) {
    if (!this.open || this.socket.destroyed) return;
    this.socket.write(encodeFrame(opcode, payload));
    if (this.socket.writableLength > MAX_BUFFERED) this.socket.destroy();
  }

  #closed() {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.timer);
    this.emit('close');
  }

  #onData(chunk) {
    if (!this.open) return;
    this.alive = true;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.open && this.#readFrame());
  }

  #readFrame() {
    const b = this.buffer;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    if (b[0] & 0x70) return this.close(1002, 'reserved bits');
    if (!(b[1] & 0x80)) return this.close(1002, 'unmasked frame');
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) return this.close(1009, 'too large');
      len = Number(big); off = 10;
    }
    if (len > MAX_MESSAGE) return this.close(1009, 'too large');
    if (opcode >= 8 && (len > 125 || !fin)) return this.close(1002, 'bad control frame');
    if (b.length < off + 4 + len) return false;
    const mask = b.subarray(off, off + 4);
    const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    this.buffer = b.subarray(off + 4 + len);
    this.#handle(fin, opcode, data);
    return true;
  }

  #handle(fin, opcode, data) {
    if (opcode === 0x8) return this.close(1000);
    if (opcode === 0x9) return this.#write(0xa, data);
    if (opcode === 0xa) return;
    if (opcode === 0x1) {
      if (this.fragments) return this.close(1002, 'expected continuation');
      this.fragments = []; this.size = 0;
    } else if (opcode !== 0x0) return this.close(1003, 'text only');
    else if (!this.fragments) return this.close(1002, 'unexpected continuation');
    this.size += data.length;
    if (this.size > MAX_MESSAGE) return this.close(1009, 'too large');
    this.fragments.push(data);
    if (!fin) return;
    const all = Buffer.concat(this.fragments);
    this.fragments = null;
    let text;
    try { text = utf8.decode(all); } catch { return this.close(1007, 'bad utf-8'); }
    this.emit('message', text);
  }
}

// Attach to a node http(s) server. onConnection(connection, request)
export function attachWebSocket(server, path, onConnection) {
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const ok = (path === null || req.url.split('?')[0] === path)
      && (req.headers.upgrade || '').toLowerCase() === 'websocket'
      && req.headers['sec-websocket-version'] === '13' && key;
    if (!ok) return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
      + `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = new WebSocketConnection(socket);
    onConnection(conn, req);
    if (head.length) socket.unshift(head);
  });
}
