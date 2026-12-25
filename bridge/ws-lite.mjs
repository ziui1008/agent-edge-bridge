// ws-lite.mjs — 零依赖的最小 WebSocket 服务端（v2.3.1）
//
// 优化：
//   - O(N) 分块队列 + neededBytes 门槛：大帧到达中途零 Buffer.concat 拷贝
//   - 32 位整字 XOR 解掩码（>>> 0），减少大帧 CPU/GC 开销
//   - 支持文本帧、分片、ping/pong、close、64 位长度、最大帧体限制、Origin 校验

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024; // 32 MB
const MAX_CONTROL_PAYLOAD = 125;

// 复用 4 字节对齐 scratch，确保 Uint32Array 掩码在任意字节序下与内存布局完全一致
const _maskScratch = Buffer.allocUnsafe(4);
const _maskU32 = new Uint32Array(_maskScratch.buffer, _maskScratch.byteOffset, 1);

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

const SMALL_TEXT_FAST_CHARS = 48000;
const CONTROL_BACKPRESSURE_HEADROOM = 1024 * 1024;
const CLOSE_EMPTY_FRAME = Buffer.from([0x80 | OP.CLOSE, 0x00]);
const PONG_EMPTY_FRAME = Buffer.from([0x80 | OP.PONG, 0x00]);
const VALID_OPCODES = new Set([OP.CONT, OP.TEXT, OP.BIN, OP.CLOSE, OP.PING, OP.PONG]);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function writeFrame(socket, opcode, payload) {
  const len = payload.length;
  if (len === 0) {
    if (opcode === OP.CLOSE) socket.write(CLOSE_EMPTY_FRAME);
    else if (opcode === OP.PONG) socket.write(PONG_EMPTY_FRAME);
    else socket.write(buildFrameHeader(opcode, 0));
    return;
  }
  if (len <= 16384) {
    const headLen = len < 126 ? 2 : 4;
    const frame = Buffer.allocUnsafe(headLen + len);
    frame[0] = 0x80 | opcode;
    if (len < 126) {
      frame[1] = len;
    } else {
      frame[1] = 126;
      frame.writeUInt16BE(len, 2);
    }
    payload.copy(frame, headLen);
    socket.write(frame);
    return;
  }
  const head = buildFrameHeader(opcode, len);
  socket.cork();
  try {
    socket.write(head);
    socket.write(payload);
  } finally {
    socket.uncork();
  }
}

function writeTextFrameFast(socket, str) {
  const byteLen = Buffer.byteLength(str, 'utf8');
  if (byteLen < 65536) {
    const headLen = byteLen < 126 ? 2 : 4;
    const frame = Buffer.allocUnsafe(headLen + byteLen);
    frame[0] = 0x80 | OP.TEXT;
    if (byteLen < 126) {
      frame[1] = byteLen;
    } else {
      frame[1] = 126;
      frame.writeUInt16BE(byteLen, 2);
    }
    if (byteLen > 0) frame.write(str, headLen, byteLen, 'utf8');
    socket.write(frame);
    return;
  }
  writeFrame(socket, OP.TEXT, Buffer.from(str, 'utf8'));
}

/** 32 位原生 Uint32Array 就地解掩码（比 readUInt32LE/writeUInt32LE 快 ~7.8×） */
export function unmaskInPlace(payload, maskBuf) {
  const len = payload.length;
  if (!len) return;
  if (len < 16) {
    for (let i = 0; i < len; i++) {
      payload[i] ^= maskBuf[i & 3];
    }
    return;
  }
  const headLen = (4 - (payload.byteOffset & 3)) & 3;
  for (let i = 0; i < headLen; i++) {
    payload[i] ^= maskBuf[i & 3];
  }
  _maskScratch[0] = maskBuf[headLen & 3];
  _maskScratch[1] = maskBuf[(headLen + 1) & 3];
  _maskScratch[2] = maskBuf[(headLen + 2) & 3];
  _maskScratch[3] = maskBuf[(headLen + 3) & 3];
  const m32 = _maskU32[0];
  const words = (len - headLen) >>> 2;
  const u32 = new Uint32Array(payload.buffer, payload.byteOffset + headLen, words);
  for (let w = 0; w < words; w++) {
    u32[w] ^= m32;
  }
  for (let i = headLen + (words << 2); i < len; i++) {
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
    this._onOversized = [];
    this._skip = null;
    this.fragDrop = null;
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

  onOversized(fn) {
    this._onOversized.push(fn);
    return this;
  }

  send(text, { priority = 'normal' } = {}) {
    if (this.closed || this._closeSent || this.socket.destroyed || !this.socket.writable) {
      this.lastSendError = 'CLOSED';
      return false;
    }
    const maxWritable =
      priority === 'control'
        ? this.maxPayload * 2 + CONTROL_BACKPRESSURE_HEADROOM
        : this.maxPayload * 2;
    if (this.socket.writableLength > maxWritable) {
      this.lastSendError = 'BACKPRESSURE';
      return false;
    }
    try {
      const str = typeof text === 'string' ? text : String(text);
      if (str.length <= SMALL_TEXT_FAST_CHARS) {
        writeTextFrameFast(this.socket, str);
      } else {
        writeFrame(this.socket, OP.TEXT, Buffer.from(str, 'utf8'));
      }
      this.lastSendError = null;
      return true;
    } catch {
      this.lastSendError = 'WRITE_ERROR';
      return false;
    }
  }

  close(code = 0, reason = '') {
    if (this._closeSent) return;
    this._closeSent = true;
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        let closePayload = Buffer.alloc(0);
        if (Number.isInteger(code) && code >= 1000 && code <= 4999) {
          const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
          closePayload = Buffer.allocUnsafe(2 + reasonBuf.length);
          closePayload.writeUInt16BE(code, 0);
          if (reasonBuf.length > 0) reasonBuf.copy(closePayload, 2);
        }
        writeFrame(this.socket, OP.CLOSE, closePayload);
        this.socket.end();
      }
    } catch {
      /* ignore */
    }
    const sock = this.socket;
    if (!sock.destroyed) {
      const killer = setTimeout(() => {
        try {
          if (!sock.destroyed) sock.destroy();
        } catch {
          /* ignore */
        }
      }, 1000);
      killer.unref?.();
      sock.once('close', () => clearTimeout(killer));
    }
    this._fireClose();
  }

  /** 立即销毁底层 TCP socket，用于半开/僵尸连接秒级故障转移 */
  terminate() {
    this._closeSent = true;
    this._fireClose();
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch {
      /* ignore */
    }
  }

  _abort() {
    this._fireClose();
    try {
      if (!this.socket.destroyed) this.socket.destroy();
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
    this.frag.length = 0;
    this.fragBytes = 0;
    this.fragOp = 0;
    this._skip = null;
    this.fragDrop = null;
    this._onMessage.length = 0;
    this._onOversized.length = 0;
    const closeListeners = this._onClose.splice(0);
    for (const fn of closeListeners) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  _emitOversized(info) {
    for (const fn of this._onOversized) {
      try {
        fn(info);
      } catch {
        /* ignore */
      }
    }
  }

  _feed(chunk) {
    if (this.closed || !chunk.length) return;
    while (this._skip && chunk.length > 0) {
      const sk = this._skip;
      const take = Math.min(chunk.length, sk.remaining);
      if (sk.peekLen < 512) {
        const pLen = Math.min(take, 512 - sk.peekLen);
        const slice = Buffer.from(chunk.subarray(0, pLen));
        if (sk.maskKey) {
          for (let i = 0; i < slice.length; i++) {
            slice[i] ^= sk.maskKey[(sk.maskOff + i) & 3];
          }
        }
        sk.peekChunks.push(slice);
        sk.peekLen += pLen;
      }
      sk.maskOff = (sk.maskOff + take) & 3;
      sk.remaining -= take;
      chunk = chunk.subarray(take);
      if (sk.remaining === 0) {
        const headText = sk.peekChunks.length ? Buffer.concat(sk.peekChunks, sk.peekLen).toString('utf8') : '';
        this._skip = null;
        if (sk.opcode === OP.CONT) {
          if (this.fragDrop) {
            this.fragDrop.length += sk.totalLen;
            if (sk.fin) {
              const dropped = this.fragDrop;
              this.fragDrop = null;
              this._emitOversized(dropped);
            }
          }
        } else if (sk.fin) {
          this._emitOversized({ length: sk.totalLen, headText, opcode: sk.opcode });
        } else {
          this.fragDrop = { length: sk.totalLen, headText, opcode: sk.opcode };
        }
        if (this.closed) return;
      }
    }
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    if (this.bufferedBytes > this.maxPayload + 65536) {
      this._abort();
      return;
    }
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
      if ((b0 & 0x70) !== 0) {
        this._abort();
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      // RFC 6455 §5.1/§5.2: 服务端必须拒绝未掩码客户端帧及未知 opcode
      if (!masked || !VALID_OPCODES.has(opcode)) {
        this.close(1002, !masked ? 'client frames must be masked' : 'unsupported opcode');
        return;
      }

      // RFC 6455: 控制帧不可分片且载荷不得超过 125 字节
      if (opcode >= 0x8 && (!fin || len > MAX_CONTROL_PAYLOAD)) {
        this.close(1002, 'invalid control frame');
        return;
      }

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

      const maskLen = masked ? 4 : 0;
      const hardAbortLimit = Math.max(this.maxPayload * 8, 256 * 1024 * 1024);
      if (!Number.isSafeInteger(len) || len < 0 || len > hardAbortLimit) {
        this._abort();
        return;
      }

      // 单帧超过 maxPayload 但未达到恶意洪泛硬上限时，流式丢弃该帧并保持 WS 存活，避免连带打断同连接其它并发 RPC
      if (len > this.maxPayload) {
        if (avail < off + maskLen) {
          this.neededBytes = off + maskLen;
          break;
        }
        const maskKey = masked ? Buffer.from(b.subarray(pos + off, pos + off + 4)) : null;
        const tail = b.subarray(pos + off + maskLen);
        this.chunks.length = 0;
        this.bufferedBytes = 0;
        this.neededBytes = 2;
        this._skip = {
          remaining: len,
          maskKey,
          maskOff: 0,
          peekChunks: [],
          peekLen: 0,
          opcode,
          fin,
          totalLen: len,
        };
        if (tail.length > 0) this._feed(tail);
        return;
      }

      const frameLen = off + maskLen + len;
      if (avail < frameLen) {
        this.neededBytes = frameLen;
        break;
      }

      const payloadStart = pos + off + maskLen;
      // 单帧 TEXT 热路径直接就地切片解掩码并同步解码；BIN 帧直接跳过避免无效拷贝
      let payload;
      if (opcode === OP.BIN || (opcode === OP.CONT && this.fragOp === OP.BIN)) {
        payload = Buffer.alloc(0);
      } else {
        payload =
          fin && opcode === OP.TEXT
            ? b.subarray(payloadStart, payloadStart + len)
            : Buffer.from(b.subarray(payloadStart, payloadStart + len));
        if (masked) {
          unmaskInPlace(payload, b.subarray(pos + off, pos + off + 4));
        }
      }

      pos += frameLen;
      this.neededBytes = 2;
      this._frame(fin, opcode, payload);
      if (this.closed) return;
    }

    const rest = b.length - pos;
    if (rest > 0) {
      // 当残留尾片远小于底层大缓冲时独立拷贝，避免 8MB 缓冲被数 KB 尾片长期钉死
      const tail = b.length > 65536 && rest < b.length >>> 1 ? Buffer.from(b.subarray(pos)) : b.subarray(pos);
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
        if (!this.socket.destroyed && this.socket.writable) {
          writeFrame(this.socket, OP.PONG, payload);
        }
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
      if (this.fragDrop) {
        this.fragDrop.length += payload.length;
        if (fin) {
          const dropped = this.fragDrop;
          this.fragDrop = null;
          this._emitOversized(dropped);
        }
        return;
      }
      if (!this.fragOp) {
        this.close(1002, 'unexpected continuation frame');
        return;
      }
      if (this.fragOp === OP.BIN) {
        if (fin) this.fragOp = 0;
        return;
      }
      this.fragBytes += payload.length;
      if (this.fragBytes > this.maxPayload) {
        const headBuf = this.frag.length ? this.frag[0].subarray(0, 512) : payload.subarray(0, 512);
        const headText = headBuf.toString('utf8');
        const info = { length: this.fragBytes, headText, opcode: this.fragOp };
        this.frag = [];
        this.fragBytes = 0;
        this.fragOp = 0;
        if (fin) this._emitOversized(info);
        else this.fragDrop = info;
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
      if (this.fragOp || this.fragDrop) {
        this.close(1002, 'new data frame while fragmented message in progress');
        return;
      }
      if (!fin) {
        this.fragOp = opcode;
        this.frag = opcode === OP.BIN ? [] : [payload];
        this.fragBytes = opcode === OP.BIN ? 0 : payload.length;
        return;
      }
      this._emit(opcode, payload);
    }
  }

  _emit(opcode, payload) {
    if (opcode === OP.BIN) return;
    let text;
    try {
      text = UTF8_FATAL_DECODER.decode(payload);
    } catch {
      this.close(1007, 'invalid utf-8 payload');
      return;
    }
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
    if (String(req.headers.upgrade || '').trim().toLowerCase() === 'websocket') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end('Invalid WebSocket upgrade headers: Connection: Upgrade required\n');
      return;
    }
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('这是 WebSocket 端口，HTTP 接口在另一个端口（默认 9224）。\n');
  });

  server.on('upgrade', (req, socket, head) => {
    const preErr = () => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    };
    socket.on('error', preErr);

    const rejectUpgrade = (statusLine, bodyText, extraHeaders = '') => {
      try {
        socket.end(
          `HTTP/1.1 ${statusLine}\r\n${extraHeaders}Content-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${bodyText}\n`,
        );
      } catch {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      const t = setTimeout(() => {
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          /* ignore */
        }
      }, 200);
      if (typeof t.unref === 'function') t.unref();
      socket.once('close', () => clearTimeout(t));
    };

    const origin = req.headers.origin;
    if (typeof allowOrigin === 'function' && !allowOrigin(origin, req)) {
      rejectUpgrade('403 Forbidden', 'Forbidden WS origin');
      return;
    }

    const upgradeHdr = String(req.headers.upgrade || '').trim().toLowerCase();
    const connTokens = String(req.headers.connection || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const key = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgradeHdr !== 'websocket' || !connTokens.includes('upgrade') || !key) {
      rejectUpgrade('400 Bad Request', 'Invalid WebSocket upgrade headers');
      return;
    }
    const wsVersion = String(req.headers['sec-websocket-version'] || '').trim();
    if (wsVersion !== '13') {
      rejectUpgrade('426 Upgrade Required', 'Sec-WebSocket-Version 13 required', 'Sec-WebSocket-Version: 13\r\n');
      return;
    }
    try {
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
    } catch {
      socket.destroy();
      return;
    }
    socket.off('error', preErr);
    const conn = new WsConnection(socket, req, { maxPayload });
    if (onConnection) {
      try {
        onConnection(conn, req);
      } catch {
        conn.terminate();
        return;
      }
    }
    // 透传随 HTTP Upgrade 同包到达的首批 WS 帧字节，防止 hello 丢帧或协议错位
    if (head && head.length > 0 && !conn.closed) {
      conn._feed(head);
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
