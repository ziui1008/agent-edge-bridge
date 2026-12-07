#!/usr/bin/env node
// bridge.mjs — Agent Edge Bridge 本地服务端（零依赖 v1.4.0）
//
// 特性：
//   - HTTP 127.0.0.1:9224 + WebSocket 127.0.0.1:9223
//   - 安全防线：Host 校验 + 跨站 Origin 拦截 + POST /rpc 强制 application/json
//   - 多 Edge Profile 主备连接注册表（零震荡不互踢，主连接断开秒级切备）
//   - 45s 服务端主动心跳看门狗（加速清理休眠/半开连接）
//   - 1 MB 日志自动轮转（bridge.log -> bridge.log.1）

import { createServer } from 'node:http';
import { appendFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWsServer } from './ws-lite.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const argOf = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const HOST = argOf('--host', process.env.BRIDGE_HOST || '127.0.0.1');
const WS_PORT = Number(argOf('--port', process.env.BRIDGE_WS_PORT || 9223));
const HTTP_PORT = Number(argOf('--http', process.env.BRIDGE_HTTP_PORT || 9224));
const LOG_FILE = argOf('--log', '');
const MAX_LOG_BYTES = Number(argOf('--max-log-bytes', process.env.BRIDGE_MAX_LOG_BYTES || 1024 * 1024));
const NO_PID = hasFlag('--no-pid');
const ALLOW_TEST_ORIGIN = hasFlag('--allow-test-origin') || process.env.BRIDGE_ALLOW_TEST_ORIGIN === '1';
const AUTH_TOKEN = process.env.BRIDGE_TOKEN || '';
const VERSION = '1.4.0';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STALE_MS = 45_000; // 扩展每 15-20s 发 ping；45s 无任何消息视为半开/休眠断开

/* -------------------------------------------------------------- 日志与轮转 */

function rotateLogIfNeeded(filePath) {
  if (!filePath || !Number.isFinite(MAX_LOG_BYTES) || MAX_LOG_BYTES <= 0) return;
  try {
    const st = statSync(filePath);
    if (st.size < MAX_LOG_BYTES) return;
    const backup = `${filePath}.1`;
    try {
      unlinkSync(backup);
    } catch {
      /* ignore */
    }
    renameSync(filePath, backup);
  } catch {
    /* ENOENT or transient */
  }
}

let logWrites = 0;
if (LOG_FILE) {
  rotateLogIfNeeded(LOG_FILE);
  rotateLogIfNeeded(`${LOG_FILE}.err`);
}

const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  if (LOG_FILE) {
    try {
      if (MAX_LOG_BYTES <= 4096 || ++logWrites % 25 === 0) {
        rotateLogIfNeeded(LOG_FILE);
      }
      appendFileSync(LOG_FILE, line + '\n', 'utf8');
    } catch {
      /* ignore */
    }
  }
};

if (!NO_PID) {
  try {
    writeFileSync(join(HERE, 'bridge.pid'), String(process.pid) + '\n', 'utf8');
  } catch {
    /* ignore */
  }
}

/* -------------------------------------------------------------- 安全校验 */

function isLocalHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  let hostname = raw;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    hostname = end >= 0 ? raw.slice(0, end + 1) : raw;
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon >= 0) hostname = raw.slice(0, colon);
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function isAllowedExtensionOrigin(origin) {
  return typeof origin === 'string' && /^(chrome-extension|extension):\/\//i.test(origin);
}

function checkTokenFromReq(req, reqUrl) {
  if (!AUTH_TOKEN) return true;
  const auth = String(req.headers.authorization || '');
  if (auth === `Bearer ${AUTH_TOKEN}`) return true;
  if (reqUrl && reqUrl.searchParams.get('token') === AUTH_TOKEN) return true;
  return false;
}

/* ------------------------------------------------------- 多端注册与状态 */

const clients = new Map(); // WsConnection -> { conn, info, clientId, connectedAt, lastSeen, standbyLogged }
let primary = null;
const pending = new Map(); // id -> { resolve, reject, timer, conn }
const connectWaiters = [];
let nextId = 1;
let rpcCount = 0;
let rpcErrorCount = 0;

function isEntryAlive(entry) {
  if (!entry || entry.conn.closed) return false;
  return Date.now() - entry.lastSeen < STALE_MS;
}

function getAliveEntries() {
  const list = [];
  for (const entry of clients.values()) {
    if (isEntryAlive(entry)) list.push(entry);
  }
  return list;
}

function pickPrimary() {
  if (isEntryAlive(primary)) return primary;
  primary = null;
  for (const entry of clients.values()) {
    if (isEntryAlive(entry)) {
      primary = entry;
      break;
    }
  }
  return primary;
}

function findClientById(targetClientId) {
  if (!targetClientId) return null;
  for (const entry of clients.values()) {
    if (entry.clientId === targetClientId && isEntryAlive(entry)) return entry;
  }
  return null;
}

function resolveConnectWaiters() {
  while (connectWaiters.length) {
    const w = connectWaiters.shift();
    clearTimeout(w.timer);
    w.resolve(true);
  }
}

function waitForExtension(waitConnectMs) {
  if (pickPrimary()) return Promise.resolve(true);
  if (!waitConnectMs || waitConnectMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const entry = {
      resolve,
      timer: setTimeout(() => {
        const idx = connectWaiters.indexOf(entry);
        if (idx >= 0) connectWaiters.splice(idx, 1);
        resolve(!!pickPrimary());
      }, waitConnectMs),
    };
    connectWaiters.push(entry);
  });
}

function failPendingForConn(conn, reason) {
  for (const [id, p] of pending) {
    if (conn && p.conn !== conn) continue;
    clearTimeout(p.timer);
    pending.delete(id);
    p.reject(new Error(reason));
  }
}

async function rpc(method, params = {}, timeoutMs = 30_000, waitConnectMs = 0, targetClientId = '') {
  const safeTimeout = Math.max(50, Math.min(300_000, Number(timeoutMs) || 30_000));
  const safeWaitConnect = Math.max(0, Math.min(60_000, Number(waitConnectMs) || 0));
  if (!pickPrimary() && safeWaitConnect > 0) {
    await waitForExtension(safeWaitConnect);
  }
  const target = targetClientId ? findClientById(targetClientId) : pickPrimary();
  rpcCount++;
  return new Promise((resolve, reject) => {
    if (!target) {
      rpcErrorCount++;
      if (targetClientId) {
        reject(new Error(`找不到在线的指定扩展实例: clientId=${targetClientId}`));
        return;
      }
      const hadAny = clients.size > 0;
      reject(
        new Error(
          hadAny
            ? '扩展心跳超时（无响应）：可能浏览器刚休眠或扩展被停用'
            : '扩展未连接：请在 Edge 里确认「Agent Edge Bridge」已加载并启用，且没被停用',
        ),
      );
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      rpcErrorCount++;
      reject(new Error(`RPC 超时 ${safeTimeout}ms: ${method}`));
    }, safeTimeout);
    pending.set(id, { resolve, reject, timer, conn: target.conn });
    if (!target.conn.send(JSON.stringify({ id, method, params }))) {
      clearTimeout(timer);
      pending.delete(id);
      rpcErrorCount++;
      reject(new Error('发送失败：扩展连接已断开'));
    }
  });
}

const watchdog = setInterval(() => {
  const now = Date.now();
  for (const entry of [...clients.values()]) {
    const idle = now - entry.lastSeen;
    if (idle >= STALE_MS) {
      log(`stale timeout (${Math.round(idle / 1000)}s), closing`, entry.clientId || 'unknown');
      try {
        entry.conn.close();
      } catch {
        /* ignore */
      }
      clients.delete(entry.conn);
      failPendingForConn(entry.conn, '扩展心跳超时已断开');
      if (primary && primary.conn === entry.conn) {
        primary = null;
        const promoted = pickPrimary();
        if (promoted) log('promoted standby extension to primary:', promoted.clientId || 'unknown');
      }
    } else if (idle >= 20_000) {
      try {
        entry.conn.send(JSON.stringify({ type: 'ping', server: true, t: now }));
      } catch {
        /* ignore */
      }
    }
  }
}, 15_000);
if (typeof watchdog.unref === 'function') watchdog.unref();

const ws = createWsServer({
  host: HOST,
  port: WS_PORT,
  maxPayload: MAX_BODY_BYTES,
  allowOrigin(origin, req) {
    if (AUTH_TOKEN) {
      try {
        const reqUrl = new URL(req.url || '/', `http://${HOST}:${WS_PORT}`);
        if (reqUrl.searchParams.get('token') !== AUTH_TOKEN) return false;
      } catch {
        return false;
      }
    }
    if (isAllowedExtensionOrigin(origin)) return true;
    return ALLOW_TEST_ORIGIN && !origin;
  },
  onConnection(conn, req) {
    const now = Date.now();
    const entry = { conn, info: { connectedAt: now }, clientId: null, connectedAt: now, lastSeen: now, standbyLogged: false };
    clients.set(conn, entry);
    log('extension connected from', req.socket.remoteAddress, req.headers.origin || '(no-origin)');

    const curPrimary = pickPrimary();
    if (!curPrimary || curPrimary === entry) {
      primary = entry;
    } else {
      // 不粗暴踢掉健康的主连接；只轻探一次主连接（若主连接实际已死，探活失败会快速切换）
      try {
        curPrimary.conn.send(JSON.stringify({ type: 'ping', probe: true, t: now }));
      } catch {
        /* ignore */
      }
    }
    resolveConnectWaiters();

    conn.onMessage((text) => {
      entry.lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        entry.info = { ...entry.info, ...msg, connectedAt: entry.connectedAt };
        entry.clientId = msg.clientId || null;

        // 同一 clientId 的 Service Worker 重连时，关掉旧连接并继承主身份
        if (entry.clientId) {
          for (const [oldConn, oldEntry] of [...clients.entries()]) {
            if (oldConn !== conn && oldEntry.clientId === entry.clientId) {
              const wasPrimary = primary && primary.conn === oldConn;
              clients.delete(oldConn);
              try {
                oldConn.close();
              } catch {
                /* ignore */
              }
              failPendingForConn(oldConn, '扩展已重连替换旧连接');
              if (wasPrimary) primary = entry;
            }
          }
        }

        const activePrimary = pickPrimary();
        if (activePrimary && activePrimary !== entry && !entry.standbyLogged) {
          entry.standbyLogged = true;
          log(`INFO: standby extension connected [${entry.clientId || 'unknown'}]; primary remains [${activePrimary.clientId || 'unknown'}]`);
        }
        log('hello: ext', msg.version, msg.clientId ? `[${msg.clientId}]` : '', '|', String(msg.ua || '').slice(0, 50));
        resolveConnectWaiters();
        return;
      }

      if (msg.type === 'ping') {
        conn.send(JSON.stringify({ type: 'pong', t: Date.now() }));
        return;
      }
      if (msg.type === 'pong') return;

      const p = msg.id != null && pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else {
        rpcErrorCount++;
        p.reject(new Error(msg.error || 'extension error'));
      }
    });

    conn.onClose(() => {
      log('extension disconnected', entry.clientId ? `[${entry.clientId}]` : '');
      clients.delete(conn);
      failPendingForConn(conn, '扩展连接已断开');
      if (primary && primary.conn === conn) {
        primary = null;
        const promoted = pickPrimary();
        if (promoted) {
          log('promoted standby extension to primary:', promoted.clientId || 'unknown');
        }
      }
    });
  },
});

ws.server.on('listening', () => log(`ws   listening on ws://${HOST}:${WS_PORT}`));
ws.server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`WS 端口 ${WS_PORT} 已被占用`);
    process.exit(1);
  }
  log('ws error:', e.message);
});

/* --------------------------------------------------------------- HTTP 层 */

let httpConnectionCount = 0;
let httpRequestCount = 0;

const json = (res, code, body, pretty = false) => {
  const buf = Buffer.from(pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'keep-alive': 'timeout=65',
  });
  res.end(buf);
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) {
      throw new HttpError(413, `request body too large (> ${maxBytes} bytes)`);
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseClipParam(raw) {
  if (!raw) return null;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length < 4 || parts.slice(0, 4).some((n) => !Number.isFinite(n))) {
    throw new HttpError(400, 'invalid clip parameter; expected x,y,w,h[,scale]');
  }
  const [x, y, width, height, scale] = parts;
  if (width <= 0 || height <= 0) {
    throw new HttpError(400, 'clip width and height must be > 0');
  }
  const clip = { x, y, width, height };
  if (Number.isFinite(scale) && scale > 0) clip.scale = scale;
  return clip;
}

const server = createServer({ keepAlive: true, keepAliveInitialDelay: 10_000, noDelay: true }, async (req, res) => {
  httpRequestCount++;
  let url;
  try {
    url = new URL(req.url || '/', `http://${HOST}:${HTTP_PORT}`);
  } catch {
    return json(res, 400, { ok: false, error: 'bad url' });
  }
  try {
    if ((HOST === '127.0.0.1' || HOST === 'localhost') && !isLocalHostHeader(req.headers.host)) {
      return json(res, 403, { ok: false, error: 'forbidden host' });
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedExtensionOrigin(origin)) {
      return json(res, 403, { ok: false, error: 'forbidden origin' });
    }
    if (req.method === 'OPTIONS') {
      return json(res, 403, { ok: false, error: 'CORS preflight disabled' });
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      const activePrimary = pickPrimary();
      const alive = getAliveEntries();
      const now = Date.now();
      return json(res, 200, {
        ok: true,
        name: 'agent-edge-bridge',
        version: VERSION,
        wsPort: WS_PORT,
        httpPort: HTTP_PORT,
        extensionConnected: !!activePrimary,
        extensionCount: alive.length,
        multiProfileDetected: alive.length > 1,
        extension: activePrimary ? activePrimary.info : null,
        extensions: alive.map((e) => ({
          clientId: e.clientId || null,
          version: e.info?.version || null,
          isPrimary: !!activePrimary && e === activePrimary,
          lastSeenAgoSec: Math.round((now - e.lastSeen) / 1000),
        })),
        lastSeenAgoSec: activePrimary ? Math.round((now - activePrimary.lastSeen) / 1000) : null,
        node: process.version,
        uptimeSec: Math.round(process.uptime()),
        pid: process.pid,
        httpConnections: httpConnectionCount,
        httpRequests: httpRequestCount,
        pendingRpcs: pending.size,
        rpcCount,
        rpcErrors: rpcErrorCount,
        memoryRssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      }, true);
    }

    if (req.method === 'GET' && url.pathname === '/tabs') {
      if (!checkTokenFromReq(req, url)) {
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const waitConnectMs = Number(url.searchParams.get('waitConnectMs') || 0);
      const clientId = url.searchParams.get('clientId') || '';
      const tabs = await rpc('tabs.list', {}, 10_000, waitConnectMs, clientId);
      return json(res, 200, { ok: true, tabs });
    }

    if (req.method === 'GET' && url.pathname === '/shot') {
      if (!checkTokenFromReq(req, url)) {
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const tabIdParam = url.searchParams.get('tabId');
      const tabId = tabIdParam === 'active' ? 'active' : Number(tabIdParam);
      if (!tabId) return json(res, 400, { ok: false, error: 'tabId required' });
      const clientId = url.searchParams.get('clientId') || '';
      const format = url.searchParams.get('format') === 'jpeg' || url.searchParams.get('format') === 'jpg' ? 'jpeg' : 'png';
      const qualityRaw = url.searchParams.get('quality');
      const quality = qualityRaw ? Number(qualityRaw) : undefined;
      const fullPage = url.searchParams.get('fullPage') === '1' || url.searchParams.get('fullPage') === 'true';
      const clip = parseClipParam(url.searchParams.get('clip'));
      const usePrimer = url.searchParams.get('primer') !== '0';

      const captureOnce = (timeoutMs) => {
        if (clip) {
          return rpc(
            'cdp',
            {
              tabId,
              method: 'Page.captureScreenshot',
              params: {
                format,
                ...(quality != null ? { quality } : {}),
                fromSurface: true,
                captureBeyondViewport: fullPage,
                clip,
              },
            },
            timeoutMs,
            0,
            clientId,
          );
        }
        return rpc('screenshot', { tabId, format, quality, fullPage }, timeoutMs, 0, clientId);
      };

      // 智能首枪策略：180ms 内成功出图直接返回，撞上 20s 卡顿才回退第二枪
      let r = usePrimer ? await captureOnce(180).catch(() => null) : null;
      if (!r || !r.data) {
        r = await captureOnce(20_000);
      }
      const buf = Buffer.from(r.data, 'base64');
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      res.writeHead(200, { 'content-type': mime, 'content-length': buf.length, 'cache-control': 'no-store' });
      return res.end(buf);
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      if (!checkTokenFromReq(req, url)) {
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return json(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      }
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (e) {
        if (e instanceof HttpError) return json(res, e.status, { ok: false, error: e.message });
        return json(res, 400, { ok: false, error: 'bad json' });
      }
      const { method, params, timeoutMs, waitConnectMs, clientId } = body;
      if (!method) return json(res, 400, { ok: false, error: 'method required' });
      const result = await rpc(method, params || {}, timeoutMs || 60_000, Number(waitConnectMs || 0), clientId || '');
      return json(res, 200, { ok: true, result });
    }

    if (req.method === 'POST' && url.pathname === '/shutdown') {
      if (!checkTokenFromReq(req, url)) {
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json') && req.headers['x-edge-bridge-shutdown'] !== '1') {
        return json(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      }
      json(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
      setTimeout(() => shutdown('HTTP /shutdown'), 20);
      return;
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    const code = e instanceof HttpError ? e.status : 500;
    return json(res, code, { ok: false, error: String((e && e.message) || e) });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 0;
server.maxRequestsPerSocket = 0;
server.on('connection', (sock) => {
  httpConnectionCount++;
  sock.setNoDelay(true);
});
server.on('clientError', (err, socket) => {
  if (socket.writable && err.code !== 'ECONNRESET') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  } else {
    socket.destroy();
  }
});

server.listen(HTTP_PORT, HOST, () => {
  log(`http listening on http://${HOST}:${HTTP_PORT}`);
  log(`health: curl http://${HOST}:${HTTP_PORT}/health`);
});

/* -------------------------------------------------------------- 生命周期 */

let closing = false;
function shutdown(sig) {
  if (closing) return;
  closing = true;
  clearInterval(watchdog);
  log(`${sig} → bye`);
  for (const w of connectWaiters.splice(0)) {
    clearTimeout(w.timer);
    w.resolve(false);
  }
  failPendingForConn(null, 'bridge shutting down');
  for (const entry of [...clients.values()]) {
    try {
      entry.conn.close();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
  primary = null;
  ws.close();
  try {
    server.close();
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 120);
}

for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => shutdown(s));
process.on('uncaughtException', (e) => log('uncaughtException:', e && e.stack ? e.stack : String(e)));
process.on('unhandledRejection', (e) => log('unhandledRejection:', String(e)));

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`HTTP 端口 ${HTTP_PORT} 已被占用。可能已有一个 bridge 在跑：`);
    log(`  curl http://${HOST}:${HTTP_PORT}/health`);
    log(`或换端口：node bridge.mjs --http ${HTTP_PORT + 1} --port ${WS_PORT + 1}`);
    process.exit(1);
  }
  log('http error:', e.message);
  process.exit(1);
});
