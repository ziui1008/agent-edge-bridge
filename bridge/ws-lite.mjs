// ws-lite.mjs — 零依赖的最小 WebSocket 服务端（v1.4.0）
//
// 优化：
//   - O(N) 分块队列 + neededBytes 门槛：大帧到达中途零 Buffer.concat 拷贝
//   - 32 位整字 XOR 解掩码（>>> 0），减少大帧 CPU/GC 开销
//   - 支持文本帧、分片、ping/pong、close、64 位长度、最大帧体限制、Origin 校验

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024; // 32 MB

export const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64');

function defaultAllowOrigin(origin) {
  return typeof origin === 'string' && /^(chrome-extension|extension):\/\//i.test(origin);
}

/** 组帧头并分段写入，避免每帧 Buffer.concat 分配与拷贝 */
function buildFrameHeader(opcode, len) {
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[0] = 0x80 | opcode;
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return head;
}

function writeFrame(socket, opcode, payload) {
  const head = buildFrameHeader(opcode, payload.length);
  if (payload.length === 0) {
    socket.write(head);
    return;
  }
  socket.cork();
  socket.write(head);
  socket.write(payload);
  socket.uncork();
}

/** 32 位步长就地解掩码（无符号 >>> 0 防止溢出抛 RangeError） */
function unmaskInPlace(payload, maskBuf) {
  const len = payload.length;
  if (!len) return;
  const m32 = maskBuf.readUInt32LE(0);
  let i = 0;
  const aligned = len & ~3;
  for (; i < aligned; i += 4) {
    payload.writeUInt32LE((payload.readUInt32LE(i) ^ m32) >>> 0, i);
  }
  for (; i < len; i++) {
    payload[i] ^= maskBuf[i & 3];
  }
}

export class WsConnection {
  constructor(socket, req, { maxPayload = DEFAULT_MAX_PAYLOAD } = {}) {
    this.socket = socket;
    this.req = req;
    this.maxPayload = maxPayload;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.neededBytes = 2;
    this.frag = [];
    this.fragBytes = 0;
    this.fragOp = 0;
    this.closed = false;
    this._closeSent = false;
    this._onMessage = [];
    this._onClose = [];
    socket.setNoDelay(true);
    socket.on('data', (d) => this._feed(d));

    socket.on('end', () => {
      this._fireClose();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
    socket.on('close', () => this._fireClose());
    socket.on('error', () => {
      this._fireClose();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
  }

  get readyState() {
    return this.closed ? 3 : 1;
  }

  onMessage(fn) {
    this._onMessage.push(fn);
    return this;
  }

  onClose(fn) {
    this._onClose.push(fn);
    return this;
  }

  send(text) {
    if (this.closed || this._closeSent) return false;
    try {
      writeFrame(this.socket, OP.TEXT, Buffer.from(String(text), 'utf8'));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (this._closeSent) return;
    this._closeSent = true;
    try {
      writeFrame(this.socket, OP.CLOSE, Buffer.alloc(0));
      this.socket.end();
    } catch {
      /* ignore */
    }
    this._fireClose();
  }

  _abort() {
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    this._fireClose();
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }

  _fireClose() {
    if (this.closed) return;
    this.closed = true;
    this._closeSent = true;
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    for (const fn of this._onClose) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  _feed(chunk) {
    if (this.closed || !chunk.length) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    if (this.bufferedBytes < this.neededBytes) return;

    let b = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.bufferedBytes);
    let pos = 0;

    for (;;) {
      const avail = b.length - pos;
      if (avail < 2) {
        this.neededBytes = 2;
        break;
      }

      const b0 = b[pos];
      const b1 = b[pos + 1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (avail < off + 2) {
          this.neededBytes = off + 2;
          break;
        }
        len = b.readUInt16BE(pos + off);
        off += 2;
      } else if (len === 127) {
        if (avail < off + 8) {
          this.neededBytes = off + 8;
          break;
        }
        const bigLen = b.readBigUInt64BE(pos + off);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this._abort();
          return;
        }
        len = Number(bigLen);
        off += 8;
      }

      if (!Number.isSafeInteger(len) || len < 0 || len > this.maxPayload) {
        this._abort();
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = off + maskLen + len;
      if (avail < frameLen) {
        this.neededBytes = frameLen;
        break;
      }

      const payloadStart = pos + off + maskLen;
      // 单帧 TEXT 热路径直接就地切片解掩码并同步解码，省去整块 Buffer 拷贝
      const payload =
        fin && opcode === OP.TEXT
          ? b.subarray(payloadStart, payloadStart + len)
          : Buffer.from(b.subarray(payloadStart, payloadStart + len));
      if (masked) {
        unmaskInPlace(payload, b.subarray(pos + off, pos + off + 4));
      }

      pos += frameLen;
      this.neededBytes = 2;
      this._frame(fin, opcode, payload);
      if (this.closed) return;
    }

    const rest = b.length - pos;
    if (rest > 0) {
      // 复制出较小尾部或直接保留切片，避免大块 Buffer 长期被小尾片 pinned
      const tail = rest <= 4096 && b.length > 65536 ? Buffer.from(b.subarray(pos)) : b.subarray(pos);
      this.chunks = [tail];
      this.bufferedBytes = rest;
    } else {
      this.chunks.length = 0;
      this.bufferedBytes = 0;
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === OP.PING) {
      try {
        writeFrame(this.socket, OP.PONG, payload);
      } catch {
        /* ignore */
      }
      return;
    }
    if (opcode === OP.PONG) return;
    if (opcode === OP.CLOSE) {
      this.close();
      return;
    }

    if (opcode === OP.CONT) {
      if (!this.fragOp) return;
      this.fragBytes += payload.length;
      if (this.fragBytes > this.maxPayload) {
        this._abort();
        return;
      }
      this.frag.push(payload);
      if (!fin) return;
      const full = Buffer.concat(this.frag, this.fragBytes);
      const op = this.fragOp;
      this.frag = [];
      this.fragBytes = 0;
      this.fragOp = 0;
      this._emit(op, full);
      return;
    }

    if (opcode === OP.TEXT || opcode === OP.BIN) {
      if (!fin) {
        this.fragOp = opcode;
        this.frag = [payload];
        this.fragBytes = payload.length;
        return;
      }
      this._emit(opcode, payload);
    }
  }

  _emit(opcode, payload) {
    if (opcode === OP.BIN) return;
    const text = payload.toString('utf8');
    for (const fn of this._onMessage) {
      try {
        fn(text);
      } catch {
        /* ignore */
      }
    }
  }
}

export function createWsServer({
  host = '127.0.0.1',
  port = 9223,
  maxPayload = DEFAULT_MAX_PAYLOAD,
  allowOrigin = defaultAllowOrigin,
  onConnection,
} = {}) {
  const server = createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('这是 WebSocket 端口，HTTP 接口在另一个端口（默认 9224）。\n');
  });

  server.on('upgrade', (req, socket) => {
    const origin = req.headers.origin;
    if (typeof allowOrigin === 'function' && !allowOrigin(origin, req)) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nForbidden WS origin\n');
      } catch {
        /* ignore */
      }
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.destroy();
      return;
    }
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
        '',
        '',
      ].join('\r\n'),
    );
    const conn = new WsConnection(socket, req, { maxPayload });
    if (onConnection) {
      try {
        onConnection(conn, req);
      } catch {
        conn.close();
      }
    }
  });

  server.on('clientError', (_err, socket) => {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  });

  server.listen(port, host);
  return {
    server,
    close: () => {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    },
  };
}
