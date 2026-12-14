#!/usr/bin/env node
// bridge.mjs — Agent Edge Bridge 本地服务端（零依赖 v2.0.0）
//
// 特性：
//   - HTTP 127.0.0.1:9224 + WebSocket 127.0.0.1:9223（支持 /v2/* 规范协议 + v1 兼容双轨）
//   - 安全防线：Host 校验 + 跨站 Origin 拦截 + POST /rpc 强制 application/json + 本机自动令牌 (~/.agent-edge-bridge/token)
//   - 同窗口/双浏览器多 Agent 支持：复合 ${clientId}:${tabId} 租约命名空间 + 按实例/Tab 隔离串行队列
//   - 多浏览器 Profile 主备连接注册表（零震荡不互踢，主连接断开秒级切备）
//   - 45s 服务端主动心跳看门狗（加速清理休眠/半开连接）
//   - 1 MB 日志自动轮转（bridge.log -> bridge.log.1）

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLocalTokenFile, getDefaultTokenPath, timingSafeTokenEqual } from './auth.mjs';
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
const COMPAT_V1_NO_AUTH =
  hasFlag('--compat-v1-no-auth') ||
  process.env.BRIDGE_COMPAT_V1_NO_AUTH === '1' ||
  String(process.env.BRIDGE_AUTH_MODE || '').trim().toLowerCase() === 'none';
const EXPLICIT_ENV_TOKEN = String(process.env.BRIDGE_TOKEN || '').trim();
const STRICT_AUTH_REQUESTED =
  hasFlag('--strict-auth') ||
  hasFlag('--require-token') ||
  String(process.env.BRIDGE_AUTH_MODE || '').trim().toLowerCase() === 'strict' ||
  !!EXPLICIT_ENV_TOKEN;
const AUTH_MODE = COMPAT_V1_NO_AUTH ? 'none' : STRICT_AUTH_REQUESTED ? 'strict' : 'dual';
const TOKEN_FILE_ARG = argOf('--token-file', getDefaultTokenPath());
let AUTH_TOKEN = '';
let TOKEN_SOURCE = 'none';
let TOKEN_FILE_PATH = null;
if (AUTH_MODE !== 'none') {
  if (EXPLICIT_ENV_TOKEN) {
    AUTH_TOKEN = EXPLICIT_ENV_TOKEN;
    TOKEN_SOURCE = 'env';
  } else if (!hasFlag('--no-token-file') && process.env.BRIDGE_NO_TOKEN_FILE !== '1') {
    const ensured = ensureLocalTokenFile(TOKEN_FILE_ARG);
    AUTH_TOKEN = ensured.token;
    TOKEN_SOURCE = 'file';
    TOKEN_FILE_PATH = ensured.path;
  }
}
const VERSION = '2.0.0';
const V1_DEPRECATION_HEADER = 'v1 compatibility track; migrate to /v2/* with Bearer token';
const PREFER_BROWSER = (() => {
  const raw = String(argOf('--prefer-browser', process.env.BRIDGE_PREFER_BROWSER || 'edge')).trim().toLowerCase();
  if (!raw || raw === 'edge' || raw === 'msedge' || raw === 'microsoft-edge') return 'edge';
  if (raw === 'chrome' || raw === 'google-chrome' || raw === 'chromium') return 'chrome';
  return raw;
})();
const IS_WIN32 = process.platform === 'win32';
const AUDIO_DIR = resolve(homedir(), 'Downloads', 'agent_edge_audio');
const DOWNLOAD_DIR = resolve(homedir(), 'Downloads', 'agent_edge_downloads');
const MAX_TRACE_ENTRIES = 200;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STALE_MS = 45_000; // 扩展每 15-20s 发 ping；45s 无任何消息视为半开/休眠断开
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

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

function extractTokenFromReq(req, reqUrl) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  if (reqUrl) {
    const q = reqUrl.searchParams.get('token');
    if (q != null && q !== '') return String(q).trim();
  }
  return '';
}

function checkTokenFromReq(req, reqUrl, apiVersion = 'v1') {
  if (AUTH_MODE === 'none' || !AUTH_TOKEN) return true;
  const provided = extractTokenFromReq(req, reqUrl);
  if (apiVersion === 'v2' || AUTH_MODE === 'strict') {
    return timingSafeTokenEqual(provided, AUTH_TOKEN);
  }
  // dual 模式下 v1 端点默认放行无令牌旧脚本以保障平滑过渡；若携带了错误令牌仍严格拒绝
  if (provided) return timingSafeTokenEqual(provided, AUTH_TOKEN);
  return true;
}

/* ------------------------------------------------------- 多端注册与状态 */

const clients = new Map(); // WsConnection -> { conn, info, clientId, browser, connectedAt, lastSeen, standbyLogged }
let primary = null;
const pending = new Map(); // id -> { resolve, reject, timer, conn }
const connectWaiters = [];
let nextId = 1;
let rpcCount = 0;
let rpcErrorCount = 0;

const tabLeases = new Map(); // `${clientId}:${tabId}` -> { leaseKey, tabId, agentId, clientId, browser, label, acquiredAt, ttlMs, expiresAt }
const tabQueues = new Map(); // `${clientId}:${tabId}` -> Promise
const capturedAudioFiles = new Map(); // normalizedResolvedPath -> { filePath, downloadId, audioUrl, mime, fileSize, capturedAt }
const capturedDownloadFiles = new Map(); // normalizedResolvedPath -> { filePath, downloadId, url, mime, fileSize, capturedAt }
const rpcTrace = []; // ring buffer (max MAX_TRACE_ENTRIES)
let nextTraceId = 1;
const SHARED_READ_METHODS = new Set(['dom.read', 'page.fetch', 'storage.get', 'cookies.get', 'net.list', 'net.lightList', 'mock.list', 'console.list', 'dialog.status']);
const SERIALIZED_METHODS = new Set([
  'click', 'hover', 'drag', 'type', 'press', 'keys', 'scroll', 'nav', 'nav.history', 'file.upload',
  'dom.snapshot', 'dom.unmark', 'dom.resolveRef', 'dom.locate', 'dom.locateText', 'dom.fillPrep', 'dom.fill',
  'dom.select', 'dom.click', 'screenshot', 'page.pdf', 'storage.set', 'dialog.config', 'dialog.handle',
  'tab.activate', 'tab.attach', 'tab.detach', 'tab.close', 'tab.keepAwake',
  'net.lightStart', 'net.lightStop', 'mock.add', 'mock.clear',
  'audio.capture', 'capture_page_audio', 'download.start', 'download.waitClick',
]);

function recordRpcTrace({ method, tabId = null, clientId = '', browser = '', agentId = '', durationMs = 0, ok = true, error = null }) {
  rpcTrace.push({
    id: nextTraceId++,
    ts: Date.now(),
    method: String(method || ''),
    ...(tabId != null ? { tabId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(browser ? { browser } : {}),
    ...(agentId ? { agentId } : {}),
    durationMs: Math.max(0, Math.round(durationMs)),
    ok: !!ok,
    ...(error ? { error: String(error).slice(0, 240) } : {}),
  });
  while (rpcTrace.length > MAX_TRACE_ENTRIES) rpcTrace.shift();
}

function computeTraceSummary(items) {
  const count = items.length;
  if (!count) return { count: 0, errors: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  let errors = 0;
  const durs = [];
  for (const it of items) {
    if (!it.ok) errors++;
    durs.push(Number(it.durationMs) || 0);
  }
  durs.sort((a, b) => a - b);
  const pick = (p) => durs[Math.min(durs.length - 1, Math.max(0, Math.ceil(durs.length * p) - 1))];
  return { count, errors, p50Ms: pick(0.5), p95Ms: pick(0.95), maxMs: durs[durs.length - 1] };
}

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

function normalizeBrowser(v) {
  if (v == null) return '';
  const s = String(v).trim().toLowerCase();
  if (!s) return '';
  if (s === 'msedge' || s === 'microsoft-edge' || s === 'edge') return 'edge';
  if (s === 'google-chrome' || s === 'chromium' || s === 'chrome') return 'chrome';
  return s;
}

function detectBrowserFromUa(ua) {
  const s = String(ua || '');
  if (!s) return 'unknown';
  if (/\bEdg(?:A|iOS)?\//i.test(s)) return 'edge';
  if (/\bOPR\//i.test(s)) return 'opera';
  if (/\bVivaldi\//i.test(s)) return 'vivaldi';
  if (/\bChrome\//i.test(s)) return 'chrome';
  return 'unknown';
}

function pickPrimary() {
  if (isEntryAlive(primary)) return primary;
  primary = null;
  const alive = getAliveEntries();
  if (!alive.length) return null;
  if (PREFER_BROWSER && PREFER_BROWSER !== 'none') {
    const preferred = alive.find((e) => e.browser === PREFER_BROWSER);
    if (preferred) {
      primary = preferred;
      return primary;
    }
  }
  primary = alive[0];
  return primary;
}

function findClientById(targetClientId) {
  if (!targetClientId) return null;
  for (const entry of clients.values()) {
    if (entry.clientId === targetClientId && isEntryAlive(entry)) return entry;
  }
  return null;
}

function findClientByBrowser(targetBrowser) {
  const norm = normalizeBrowser(targetBrowser);
  if (!norm || norm === 'any' || norm === 'auto') return null;
  if (isEntryAlive(primary) && primary.browser === norm) return primary;
  for (const entry of clients.values()) {
    if (entry.browser === norm && isEntryAlive(entry)) return entry;
  }
  return null;
}

function resolveTargetClient({ clientId = '', browser = '' } = {}) {
  const cid = String(clientId || '').trim();
  if (cid) return findClientById(cid);
  const br = normalizeBrowser(browser);
  if (br && br !== 'any' && br !== 'auto') return findClientByBrowser(br);
  return pickPrimary();
}

function resolveConnectWaiters() {
  for (let i = connectWaiters.length - 1; i >= 0; i--) {
    const w = connectWaiters[i];
    if (resolveTargetClient(w.targetSpec)) {
      connectWaiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(true);
    }
  }
}

function waitForExtension(waitConnectMs, targetSpec = {}) {
  if (resolveTargetClient(targetSpec)) return Promise.resolve(true);
  if (!waitConnectMs || waitConnectMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const entry = {
      targetSpec,
      resolve,
      timer: setTimeout(() => {
        const idx = connectWaiters.indexOf(entry);
        if (idx >= 0) connectWaiters.splice(idx, 1);
        resolve(!!resolveTargetClient(targetSpec));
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

async function rpc(method, params = {}, timeoutMs = 30_000, waitConnectMs = 0, targetClientId = '', targetBrowser = '') {
  const safeTimeout = Math.max(50, Math.min(300_000, Number(timeoutMs) || 30_000));
  const safeWaitConnect = Math.max(0, Math.min(60_000, Number(waitConnectMs) || 0));
  const targetSpec = { clientId: targetClientId, browser: targetBrowser };
  if (!resolveTargetClient(targetSpec) && safeWaitConnect > 0) {
    await waitForExtension(safeWaitConnect, targetSpec);
  }
  const target = resolveTargetClient(targetSpec);
  const normBrowser = normalizeBrowser(targetBrowser);
  rpcCount++;
  return new Promise((resolve, reject) => {
    if (!target) {
      rpcErrorCount++;
      if (targetClientId) {
        reject(new Error(`找不到在线的指定扩展实例: clientId=${targetClientId}`));
        return;
      }
      if (normBrowser && normBrowser !== 'any' && normBrowser !== 'auto') {
        const online = getAliveEntries()
          .map((e) => `${e.browser || 'unknown'}[${e.clientId || 'unknown'}]`)
          .join(', ');
        reject(new Error(`找不到在线的指定浏览器扩展: browser=${normBrowser}（当前在线: ${online || '无'}）`));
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
  pruneExpiredLeases(now);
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
    if (AUTH_MODE !== 'none' && AUTH_TOKEN) {
      let provided = '';
      try {
        const reqUrl = new URL(req.url || '/', `http://${HOST}:${WS_PORT}`);
        provided = String(reqUrl.searchParams.get('token') || '').trim();
      } catch {
        return false;
      }
      if (AUTH_MODE === 'strict') {
        if (!timingSafeTokenEqual(provided, AUTH_TOKEN)) return false;
      } else if (provided && !timingSafeTokenEqual(provided, AUTH_TOKEN)) {
        return false;
      }
    }
    if (isAllowedExtensionOrigin(origin)) return true;
    return ALLOW_TEST_ORIGIN && !origin;
  },
  onConnection(conn, req) {
    const now = Date.now();
    const entry = { conn, info: { connectedAt: now }, clientId: null, browser: 'unknown', connectedAt: now, lastSeen: now, standbyLogged: false };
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
        entry.browser = detectBrowserFromUa(msg.ua);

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

        const curPrimary = pickPrimary();
        if (
          PREFER_BROWSER &&
          PREFER_BROWSER !== 'none' &&
          entry.browser === PREFER_BROWSER &&
          curPrimary &&
          curPrimary !== entry &&
          curPrimary.browser !== PREFER_BROWSER
        ) {
          const prevId = curPrimary.clientId || 'unknown';
          const prevBrowser = curPrimary.browser || 'unknown';
          primary = entry;
          curPrimary.standbyLogged = true;
          log(
            `promoted preferred browser [${entry.browser}] [${entry.clientId || 'unknown'}] to primary; [${prevBrowser}] [${prevId}] is now standby`,
          );
        }

        const activePrimary = pickPrimary();
        if (activePrimary && activePrimary !== entry && !entry.standbyLogged) {
          entry.standbyLogged = true;
          log(
            `INFO: standby extension connected [${entry.browser}] [${entry.clientId || 'unknown'}]; primary remains [${activePrimary.browser}] [${activePrimary.clientId || 'unknown'}]`,
          );
        }
        log('hello: ext', msg.version, `[${entry.browser}]`, msg.clientId ? `[${msg.clientId}]` : '', '|', String(msg.ua || '').slice(0, 50));
        resolveConnectWaiters();
        return;
      }

      if (msg.type === 'ping') {
        conn.send(JSON.stringify({ type: 'pong', t: Date.now() }));
        return;
      }
      if (msg.type === 'pong') return;
      if (msg.type === 'tab.removed') {
        const tid = Number(msg.tabId);
        if (Number.isFinite(tid) && tid > 0) {
          const cid = entry.clientId || 'default';
          const key = makeLeaseKey(cid, tid);
          const lease = tabLeases.get(key);
          if (lease) tabLeases.delete(key);
          tabQueues.delete(key);
          if (cid === 'default') {
            for (const [k, l] of [...tabLeases.entries()]) {
              if (l.tabId === tid && !l.clientId) tabLeases.delete(k);
            }
          }
        }
        return;
      }

      const p = msg.id != null && pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else {
        rpcErrorCount++;
        const err = new Error(msg.error || 'extension error');
        if (msg.errorCode) err.code = msg.errorCode;
        if (msg.errorData) err.details = msg.errorData;
        p.reject(err);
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

const json = (res, code, body, pretty = false, extraHeaders = null) => {
  const buf = Buffer.from(pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'keep-alive': 'timeout=65',
    ...(extraHeaders || {}),
  });
  res.end(buf);
};

function makeRequestId() {
  return `req_${randomUUID().slice(0, 12)}`;
}

function mapV2ErrorCode(status, err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'TAB_LOCKED';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 415) return 'UNSUPPORTED_MEDIA_TYPE';
  if (status === 503) return 'EXTENSION_OFFLINE';
  return 'RPC_ERROR';
}

function v2Ok(res, requestId, data, meta = {}, pretty = false) {
  return json(
    res,
    200,
    {
      ok: true,
      apiVersion: 'v2',
      requestId,
      data,
      meta: { version: VERSION, authMode: AUTH_MODE, ...meta },
    },
    pretty,
    { 'x-bridge-api-version': 'v2', 'x-request-id': requestId },
  );
}

function v2Err(res, status, requestId, errOrMsg, codeOverride = '') {
  const message = typeof errOrMsg === 'string' ? errOrMsg : String((errOrMsg && errOrMsg.message) || errOrMsg);
  const code = codeOverride || mapV2ErrorCode(status, typeof errOrMsg === 'object' ? errOrMsg : null);
  const details = typeof errOrMsg === 'object' && errOrMsg && errOrMsg.details !== undefined ? errOrMsg.details : undefined;
  return json(
    res,
    status,
    {
      ok: false,
      apiVersion: 'v2',
      requestId,
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    },
    false,
    { 'x-bridge-api-version': 'v2', 'x-request-id': requestId },
  );
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------------------------- 音频下载目录安全校验 */

function normalizePathForCompare(p) {
  const r = resolve(p);
  return IS_WIN32 ? r.toLowerCase() : r;
}

function hasDotDotSegment(rawPath) {
  return String(rawPath)
    .split(/[\\/]+/)
    .some((seg) => seg === '..');
}

function relocateCapturedAudioIfNeeded(res) {
  if (!res || typeof res.filePath !== 'string' || res.needsRelocate !== true) return;
  const rawPath = res.filePath;
  if (!rawPath || rawPath.includes('\0') || hasDotDotSegment(rawPath) || !isAbsolute(rawPath)) {
    throw new HttpError(403, `拒绝重定位非法音频路径: ${rawPath}`);
  }
  const src = resolve(rawPath);
  const st = lstatSync(src);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new HttpError(403, `拒绝重定位符号链接或非常规文件: ${src}`);
  }
  const destDir = basename(dirname(src)).toLowerCase() === 'agent_edge_audio'
    ? dirname(src)
    : resolve(dirname(src), 'agent_edge_audio');
  mkdirSync(destDir, { recursive: true });
  const dirStat = lstatSync(destDir);
  if (dirStat.isSymbolicLink() || normalizePathForCompare(realpathSync(destDir)) !== normalizePathForCompare(destDir)) {
    throw new HttpError(403, `拒绝写入非法的 agent_edge_audio 目录: ${destDir}`);
  }
  let rawName = basename(String(res.targetFilename || basename(src)));
  rawName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!rawName || rawName === '.' || rawName === '..') rawName = `${Date.now()}.mp3`;
  const dotIdx = rawName.lastIndexOf('.');
  const stem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
  const ext = dotIdx > 0 ? rawName.slice(dotIdx) : '';
  let destPath = resolve(destDir, rawName);
  let counter = 1;
  while (existsSync(destPath)) {
    destPath = resolve(destDir, `${stem}-${counter}${ext}`);
    counter++;
  }
  renameSync(src, destPath);
  res.filePath = destPath;
  res.relocated = true;
  delete res.needsRelocate;
  delete res.targetFilename;
}

function recordCapturedAudioFile(res) {
  const rawPath = res?.filePath;
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return false;
  if (hasDotDotSegment(rawPath)) return false;
  if (!isAbsolute(rawPath)) return false;
  const resolved = resolve(rawPath);
  if (basename(dirname(resolved)).toLowerCase() !== 'agent_edge_audio') return false;
  const key = normalizePathForCompare(resolved);
  capturedAudioFiles.set(key, {
    filePath: resolved,
    downloadId: res.downloadId ?? null,
    audioUrl: res.audioUrl || null,
    mime: res.mime || null,
    fileSize: res.fileSize ?? null,
    capturedAt: Date.now(),
  });
  return true;
}

function tryRemuxCapturedAudio(res) {
  if (!res || res.remuxRequested !== true || typeof res.filePath !== 'string') return;
  delete res.remuxRequested;
  const fmtRaw = String(res.remuxFormat || 'mp4').trim().toLowerCase();
  const fmt = fmtRaw === 'mp3' || fmtRaw === 'm4a' || fmtRaw === 'mp4' ? fmtRaw : 'mp4';
  const srcPath = validateAudioPath(res.filePath);
  if (!existsSync(srcPath)) {
    res.remuxed = false;
    res.remuxNote = '源文件不存在，跳过转封';
    return;
  }
  const probe = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
  if (probe.error || probe.status !== 0) {
    res.remuxed = false;
    res.remuxNote = '本机未检测到 ffmpeg，已保留原生拼装流文件（零依赖降级）';
    return;
  }
  const dir = dirname(srcPath);
  const dotIdx = basename(srcPath).lastIndexOf('.');
  const stem = dotIdx > 0 ? basename(srcPath).slice(0, dotIdx) : basename(srcPath);
  let outPath = resolve(dir, `${stem}.${fmt}`);
  let n = 1;
  while (existsSync(outPath) && normalizePathForCompare(outPath) !== normalizePathForCompare(srcPath)) {
    outPath = resolve(dir, `${stem}-remux-${n}.${fmt}`);
    n++;
  }
  if (normalizePathForCompare(outPath) === normalizePathForCompare(srcPath)) {
    outPath = resolve(dir, `${stem}-remux.${fmt}`);
  }
  const args =
    fmt === 'mp3'
      ? ['-y', '-i', srcPath, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outPath]
      : ['-y', '-i', srcPath, '-c', 'copy', ...(fmt === 'mp4' ? ['-movflags', '+faststart'] : []), outPath];
  const run = spawnSync('ffmpeg', args, { windowsHide: true, stdio: 'ignore', timeout: 60_000 });
  if (run.error || run.status !== 0 || !existsSync(outPath)) {
    res.remuxed = false;
    res.remuxNote = 'ffmpeg 转封失败，已保留原生拼装流文件';
    return;
  }
  try {
    unlinkSync(srcPath);
  } catch {
    /* ignore */
  }
  const st = statSync(outPath);
  res.filePath = outPath;
  res.fileSize = st.size;
  res.mime = fmt === 'mp3' ? 'audio/mpeg' : fmt === 'm4a' ? 'audio/mp4' : 'video/mp4';
  res.remuxed = true;
  res.remuxFormat = fmt;
}

function relocateCapturedDownloadIfNeeded(res) {
  if (!res || typeof res.filePath !== 'string' || res.needsRelocate !== true) return;
  const rawPath = res.filePath;
  if (!rawPath || rawPath.includes('\0') || hasDotDotSegment(rawPath) || !isAbsolute(rawPath)) {
    throw new HttpError(403, `拒绝重定位非法下载路径: ${rawPath}`);
  }
  const src = resolve(rawPath);
  const st = lstatSync(src);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new HttpError(403, `拒绝重定位符号链接或非常规文件: ${src}`);
  }
  const destDir = basename(dirname(src)).toLowerCase() === 'agent_edge_downloads'
    ? dirname(src)
    : resolve(dirname(src), 'agent_edge_downloads');
  mkdirSync(destDir, { recursive: true });
  const dirStat = lstatSync(destDir);
  if (dirStat.isSymbolicLink() || normalizePathForCompare(realpathSync(destDir)) !== normalizePathForCompare(destDir)) {
    throw new HttpError(403, `拒绝写入非法的 agent_edge_downloads 目录: ${destDir}`);
  }
  let rawName = basename(String(res.targetFilename || basename(src)));
  rawName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!rawName || rawName === '.' || rawName === '..') rawName = `download-${Date.now()}.bin`;
  const dotIdx = rawName.lastIndexOf('.');
  const stem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
  const ext = dotIdx > 0 ? rawName.slice(dotIdx) : '';
  let destPath = resolve(destDir, rawName);
  let counter = 1;
  while (existsSync(destPath)) {
    destPath = resolve(destDir, `${stem}-${counter}${ext}`);
    counter++;
  }
  renameSync(src, destPath);
  res.filePath = destPath;
  res.relocated = true;
  delete res.needsRelocate;
  delete res.targetFilename;
}

function recordCapturedDownloadFile(res) {
  const rawPath = res?.filePath;
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return false;
  if (hasDotDotSegment(rawPath)) return false;
  if (!isAbsolute(rawPath)) return false;
  const resolved = resolve(rawPath);
  if (basename(dirname(resolved)).toLowerCase() !== 'agent_edge_downloads') return false;
  const key = normalizePathForCompare(resolved);
  capturedDownloadFiles.set(key, {
    filePath: resolved,
    downloadId: res.downloadId ?? null,
    url: res.url || null,
    mime: res.mime || null,
    fileSize: res.fileSize ?? null,
    capturedAt: Date.now(),
  });
  return true;
}

function validateDownloadPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new HttpError(403, '拒绝访问：非法下载路径');
  }
  if (hasDotDotSegment(rawPath)) {
    throw new HttpError(403, `拒绝访问：下载路径禁止包含 ".." (${rawPath})`);
  }
  if (IS_WIN32 && /^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    throw new HttpError(403, `拒绝访问：禁止盘符相对路径 (${rawPath})`);
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(DOWNLOAD_DIR, rawPath);
  const normCandidate = normalizePathForCompare(candidate);
  const normDlDir = normalizePathForCompare(DOWNLOAD_DIR);
  const dlDirPrefix = normDlDir.endsWith(sep) ? normDlDir : normDlDir + sep;
  const parentDir = dirname(candidate);
  const normParent = normalizePathForCompare(parentDir);

  const inDlDir = normCandidate !== normDlDir && normCandidate.startsWith(dlDirPrefix);
  const inCapturedRegistry =
    capturedDownloadFiles.has(normCandidate) && basename(parentDir).toLowerCase() === 'agent_edge_downloads';

  if (inDlDir) {
    if (normParent !== normDlDir) {
      throw new HttpError(403, `拒绝访问：仅允许清理 agent_edge_downloads 根目录下的文件 (${rawPath})`);
    }
    if (existsSync(DOWNLOAD_DIR)) {
      let dirStat;
      try {
        dirStat = lstatSync(DOWNLOAD_DIR);
      } catch {
        throw new HttpError(403, `拒绝访问：无法校验下载目录 (${rawPath})`);
      }
      if (dirStat.isSymbolicLink()) {
        throw new HttpError(403, '拒绝访问：agent_edge_downloads 目录不能为符号链接');
      }
      let realDlDir;
      try {
        realDlDir = normalizePathForCompare(realpathSync(DOWNLOAD_DIR));
      } catch {
        throw new HttpError(403, `拒绝访问：无法解析下载目录真实路径 (${rawPath})`);
      }
      if (realDlDir !== normDlDir) {
        throw new HttpError(403, '拒绝访问：agent_edge_downloads 目录存在符号链接重定向');
      }
    }
  } else if (inCapturedRegistry) {
    if (existsSync(parentDir)) {
      let dirStat;
      try {
        dirStat = lstatSync(parentDir);
      } catch {
        throw new HttpError(403, `拒绝访问：无法校验下载目录 (${rawPath})`);
      }
      if (dirStat.isSymbolicLink() || normalizePathForCompare(realpathSync(parentDir)) !== normParent) {
        throw new HttpError(403, '拒绝访问：自定义 agent_edge_downloads 目录存在符号链接重定向');
      }
    }
  } else {
    throw new HttpError(403, `拒绝访问：目标路径不在 agent_edge_downloads 目录内 (${rawPath})`);
  }

  if (existsSync(candidate)) {
    let st;
    try {
      st = lstatSync(candidate);
    } catch {
      throw new HttpError(403, `拒绝访问：无法校验目标文件 (${rawPath})`);
    }
    if (st.isSymbolicLink()) {
      throw new HttpError(403, `拒绝访问：禁止清理符号链接 (${rawPath})`);
    }
    if (!st.isFile()) {
      throw new HttpError(403, `拒绝访问：仅允许清理常规文件 (${rawPath})`);
    }
  }

  return candidate;
}

function validateAudioPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new HttpError(403, '拒绝访问：非法音频路径');
  }
  if (hasDotDotSegment(rawPath)) {
    throw new HttpError(403, `拒绝访问：音频路径禁止包含 ".." (${rawPath})`);
  }
  if (IS_WIN32 && /^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    throw new HttpError(403, `拒绝访问：禁止盘符相对路径 (${rawPath})`);
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(AUDIO_DIR, rawPath);
  const normCandidate = normalizePathForCompare(candidate);
  const normAudioDir = normalizePathForCompare(AUDIO_DIR);
  const audioDirPrefix = normAudioDir.endsWith(sep) ? normAudioDir : normAudioDir + sep;
  const parentDir = dirname(candidate);
  const normParent = normalizePathForCompare(parentDir);

  const inAudioDir = normCandidate !== normAudioDir && normCandidate.startsWith(audioDirPrefix);
  const inCapturedRegistry =
    capturedAudioFiles.has(normCandidate) && basename(parentDir).toLowerCase() === 'agent_edge_audio';

  if (inAudioDir) {
    if (normParent !== normAudioDir) {
      throw new HttpError(403, `拒绝访问：仅允许清理 agent_edge_audio 根目录下的音频文件 (${rawPath})`);
    }
    if (existsSync(AUDIO_DIR)) {
      let dirStat;
      try {
        dirStat = lstatSync(AUDIO_DIR);
      } catch {
        throw new HttpError(403, `拒绝访问：无法校验音频目录 (${rawPath})`);
      }
      if (dirStat.isSymbolicLink()) {
        throw new HttpError(403, '拒绝访问：agent_edge_audio 目录不能为符号链接');
      }
      const realAudioDir = normalizePathForCompare(realpathSync(AUDIO_DIR));
      const realParent = normalizePathForCompare(realpathSync(parentDir));
      if (realParent !== realAudioDir) {
        throw new HttpError(403, `拒绝访问：音频目录存在非法符号链接 (${rawPath})`);
      }
    }
  } else if (inCapturedRegistry) {
    try {
      const parentStat = lstatSync(parentDir);
      if (parentStat.isSymbolicLink()) {
        throw new HttpError(403, `拒绝访问：音频目录不能为符号链接 (${rawPath})`);
      }
      if (normalizePathForCompare(realpathSync(parentDir)) !== normParent) {
        throw new HttpError(403, `拒绝访问：音频目录包含符号链接 (${rawPath})`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new HttpError(403, `拒绝访问：无法校验音频目录 (${rawPath})`);
      }
    }
  } else {
    throw new HttpError(403, `拒绝访问：路径越界，仅允许清理 Downloads/agent_edge_audio/ 下的文件 (${rawPath})`);
  }

  let fileStat = null;
  try {
    fileStat = lstatSync(candidate);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new HttpError(403, `拒绝访问：无法读取音频文件状态 (${rawPath})`);
    }
  }
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      throw new HttpError(403, `拒绝访问：禁止清理符号链接文件 (${rawPath})`);
    }
    if (!fileStat.isFile()) {
      throw new HttpError(403, `拒绝访问：目标不是常规文件 (${rawPath})`);
    }
  }

  return candidate;
}

/* ------------------------------------------------- 多 Agent 租约与同 Tab 串行队列 */

function makeLeaseKey(clientId, tabId) {
  const cid = String(clientId || '').trim() || 'default';
  return `${cid}:${Number(tabId)}`;
}

function resolveLeaseClientId(targetSpec = {}) {
  const entry = resolveTargetClient(targetSpec);
  if (entry && entry.clientId) return entry.clientId;
  if (targetSpec && targetSpec.clientId) return String(targetSpec.clientId).trim();
  return 'default';
}

function findLeaseEntry(tabId, clientId = '') {
  const id = Number(tabId);
  if (!Number.isFinite(id) || id <= 0) return null;
  if (clientId) {
    const exact = tabLeases.get(makeLeaseKey(clientId, id));
    if (exact) return exact;
    const def = tabLeases.get(makeLeaseKey('default', id));
    if (def) return def;
    return null;
  }
  const primaryCid = pickPrimary()?.clientId || 'default';
  const fromPrimary = tabLeases.get(makeLeaseKey(primaryCid, id));
  if (fromPrimary) return fromPrimary;
  const fromDefault = tabLeases.get(makeLeaseKey('default', id));
  if (fromDefault) return fromDefault;
  for (const lease of tabLeases.values()) {
    if (lease.tabId === id) return lease;
  }
  return null;
}

function pruneExpiredLeases(now = Date.now()) {
  for (const [key, lease] of tabLeases) {
    if (lease.expiresAt <= now) tabLeases.delete(key);
  }
}

function formatLease(lease, now = Date.now()) {
  return {
    leaseKey: lease.leaseKey || makeLeaseKey(lease.clientId, lease.tabId),
    tabId: lease.tabId,
    agentId: lease.agentId,
    clientId: lease.clientId || null,
    browser: lease.browser || null,
    ...(lease.label ? { label: lease.label } : {}),
    acquiredAt: lease.acquiredAt,
    ttlMs: lease.ttlMs,
    expiresInSec: Math.max(0, Math.round((lease.expiresAt - now) / 1000)),
  };
}

function annotateAndSyncTabs(tabs, clientIdForSync = '') {
  const now = Date.now();
  pruneExpiredLeases(now);
  if (!Array.isArray(tabs)) return tabs;
  const liveIds = new Set(tabs.map((t) => Number(t.id)));
  const scopeCid = String(clientIdForSync || '').trim();
  for (const [key, lease] of tabLeases) {
    const matchesClient = !scopeCid || !lease.clientId || lease.clientId === scopeCid;
    if (matchesClient && !liveIds.has(lease.tabId)) {
      tabLeases.delete(key);
    }
  }
  return tabs.map((t) => {
    const lease = findLeaseEntry(Number(t.id), scopeCid);
    if (!lease) return t;
    return {
      ...t,
      leaseKey: lease.leaseKey || makeLeaseKey(lease.clientId, lease.tabId),
      leasedBy: lease.agentId,
      ...(lease.label ? { leaseLabel: lease.label } : {}),
      leaseExpiresInSec: Math.max(0, Math.round((lease.expiresAt - now) / 1000)),
    };
  });
}

function needsTabSerialization(method, params) {
  if (params && params.wake === true) return true;
  if (SERIALIZED_METHODS.has(method)) return true;
  if (method === 'cdp') {
    const m = String(params?.method || '');
    return m.startsWith('Input.') || m === 'Page.navigate' || m === 'Page.captureScreenshot' || m === 'Page.bringToFront' || m === 'Page.printToPDF';
  }
  return false;
}

function enqueueTabOp(tabId, fn, clientId = '') {
  const id = Number(tabId);
  if (!Number.isFinite(id) || id <= 0) return fn();
  const qKey = makeLeaseKey(clientId || 'default', id);
  const prev = tabQueues.get(qKey) || Promise.resolve();
  const run = () => fn();
  const cur = prev.then(run, run);
  const cleanup = cur.then(
    () => {
      if (tabQueues.get(qKey) === cleanup) tabQueues.delete(qKey);
    },
    () => {
      if (tabQueues.get(qKey) === cleanup) tabQueues.delete(qKey);
    },
  );
  tabQueues.set(qKey, cleanup);
  return cur;
}

function assertTabAccess(tabId, agentId, method, params, clientId = '') {
  const id = Number(tabId);
  if (!Number.isFinite(id) || id <= 0) return;
  const lease = findLeaseEntry(id, clientId);
  if (!lease) return;
  const now = Date.now();
  if (lease.expiresAt <= now) {
    tabLeases.delete(lease.leaseKey || makeLeaseKey(lease.clientId, id));
    return;
  }
  if (agentId && lease.agentId === agentId) {
    lease.expiresAt = now + lease.ttlMs;
    return;
  }
  if (params && params.allowSharedRead === true && SHARED_READ_METHODS.has(method)) {
    if (params.wake === true) {
      throw new HttpError(409, `Tab ${id} 已被 agent "${lease.agentId}" 独占锁定（只读共享访问不允许 wake=true reload）`);
    }
    return;
  }
  const remSec = Math.max(1, Math.round((lease.expiresAt - now) / 1000));
  throw new HttpError(
    409,
    `Tab ${id} 已被 agent "${lease.agentId}" 独占锁定（当前请求 agent="${agentId || 'anonymous'}"，剩余 ${remSec}s）；请操作自己的 tabId 或先释放租约`,
  );
}

async function handleBridgeRpc(method, params = {}, { timeoutMs = 60_000, waitConnectMs = 0, clientId = '', browser = '', agentId = '' } = {}) {
  const targetSpec = { clientId, browser };
  if (method === 'tab.leases') {
    const now = Date.now();
    pruneExpiredLeases(now);
    const filterAgent = params.agentId ? String(params.agentId).trim() : '';
    const list = [];
    for (const lease of tabLeases.values()) {
      if (filterAgent && lease.agentId !== filterAgent) continue;
      list.push(formatLease(lease, now));
    }
    return { count: list.length, leases: list };
  }

  if (method === 'tab.claim') {
    const now = Date.now();
    pruneExpiredLeases(now);
    const owner = String(params.agentId || agentId || '').trim();
    if (!owner) throw new HttpError(400, 'tab.claim 需要 agentId');
    const ttlMs = Math.max(1000, Math.min(MAX_LEASE_TTL_MS, Number(params.ttlMs || DEFAULT_LEASE_TTL_MS)));

    if (!resolveTargetClient(targetSpec) && waitConnectMs > 0) {
      await waitForExtension(Math.max(0, Math.min(60_000, Number(waitConnectMs) || 0)), targetSpec);
    }
    const targetEntry = resolveTargetClient(targetSpec);
    const effClientId = targetEntry ? targetEntry.clientId || '' : clientId || '';
    const effBrowser = targetEntry ? targetEntry.browser || '' : normalizeBrowser(browser) || '';

    let tabId = null;
    let created = false;
    let createdUrl = null;
    if (params.tabId != null && params.tabId !== 'active' && params.tabId !== '--active') {
      tabId = Number(params.tabId);
      if (!Number.isFinite(tabId) || tabId <= 0) throw new HttpError(400, `无效 tabId: ${params.tabId}`);
    } else if (params.url) {
      const r = await rpc('tab.create', { url: params.url, active: params.active === true }, timeoutMs, waitConnectMs, clientId, browser);
      tabId = Number(r && r.id);
      if (!Number.isFinite(tabId) || tabId <= 0) throw new Error('tab.create 未返回有效 tabId');
      created = true;
      createdUrl = (r && r.url) || params.url;
    } else {
      const tabs = await rpc('tabs.list', {}, 10_000, waitConnectMs, clientId, browser);
      const hit = Array.isArray(tabs) ? tabs.find((t) => t.active) || tabs[0] : null;
      if (!hit || !hit.id) throw new Error('浏览器当前没有任何标签页');
      tabId = Number(hit.id);
    }

    const leaseKey = makeLeaseKey(effClientId, tabId);
    const existing = findLeaseEntry(tabId, effClientId);
    if (existing && existing.agentId !== owner && !params.force) {
      if (created) {
        await rpc('tab.close', { tabIds: [tabId] }, 5000, 0, clientId, browser).catch(() => {});
      }
      const remSec = Math.max(1, Math.round((existing.expiresAt - now) / 1000));
      throw new HttpError(409, `Tab ${tabId} 已被 agent "${existing.agentId}" 独占锁定（剩余 ${remSec}s）`);
    }

    const lease = {
      leaseKey,
      tabId,
      agentId: owner,
      clientId: effClientId,
      browser: effBrowser,
      label: String(params.label || '').slice(0, 80),
      acquiredAt: now,
      ttlMs,
      expiresAt: now + ttlMs,
    };
    tabLeases.set(leaseKey, lease);
    rpc('tab.keepAwake', { tabId, keepAwake: true }, 3000, 0, clientId, browser).catch(() => {});
    return {
      claimed: true,
      created,
      tabId,
      leaseKey,
      ...(createdUrl ? { url: createdUrl } : {}),
      lease: formatLease(lease, now),
    };
  }

  if (method === 'tab.renew') {
    const now = Date.now();
    pruneExpiredLeases(now);
    const owner = String(params.agentId || agentId || '').trim();
    const tabId = Number(params.tabId);
    const effCid = resolveLeaseClientId(targetSpec);
    const lease = params.leaseKey
      ? tabLeases.get(String(params.leaseKey))
      : Number.isFinite(tabId) && tabId > 0
        ? findLeaseEntry(tabId, effCid)
        : null;
    if (!params.leaseKey && (!Number.isFinite(tabId) || tabId <= 0)) {
      throw new HttpError(400, 'tab.renew 需要有效 tabId 或 leaseKey');
    }
    if (!lease) throw new HttpError(404, `Tab ${params.leaseKey || tabId} 当前无活跃租约`);
    if (!params.force && lease.agentId !== owner) {
      throw new HttpError(409, `Tab ${lease.tabId} 归属 agent "${lease.agentId}"，无权以 "${owner || 'anonymous'}" 续租`);
    }
    if (params.ttlMs != null) {
      lease.ttlMs = Math.max(1000, Math.min(MAX_LEASE_TTL_MS, Number(params.ttlMs) || lease.ttlMs));
    }
    lease.expiresAt = now + lease.ttlMs;
    return { renewed: true, lease: formatLease(lease, now) };
  }

  if (method === 'tab.release') {
    const now = Date.now();
    pruneExpiredLeases(now);
    const owner = String(params.agentId || agentId || '').trim();
    const force = !!params.force;
    const effCid = resolveLeaseClientId(targetSpec);
    const released = [];
    const releasedByClient = new Map(); // clientId -> tabId[]
    const recordReleased = (lease) => {
      released.push(lease.tabId);
      const cid = lease.clientId || '';
      if (!releasedByClient.has(cid)) releasedByClient.set(cid, []);
      releasedByClient.get(cid).push(lease.tabId);
    };

    if (params.leaseKey && !params.all) {
      const k = String(params.leaseKey);
      const lease = tabLeases.get(k);
      if (lease) {
        if (!force && lease.agentId !== owner) {
          throw new HttpError(409, `Tab ${lease.tabId} 归属 agent "${lease.agentId}"，无权以 "${owner || 'anonymous'}" 释放`);
        }
        tabLeases.delete(k);
        recordReleased(lease);
      }
    } else if (params.tabId != null && !params.all) {
      const tabId = Number(params.tabId);
      if (!Number.isFinite(tabId) || tabId <= 0) throw new HttpError(400, `无效 tabId: ${params.tabId}`);
      const lease = findLeaseEntry(tabId, effCid);
      if (lease) {
        if (!force && lease.agentId !== owner) {
          throw new HttpError(409, `Tab ${tabId} 归属 agent "${lease.agentId}"，无权以 "${owner || 'anonymous'}" 释放`);
        }
        tabLeases.delete(lease.leaseKey || makeLeaseKey(lease.clientId, tabId));
        recordReleased(lease);
      }
    } else {
      if (!owner && !force) throw new HttpError(400, 'tab.release 需要 agentId、tabId 或 leaseKey');
      for (const [key, lease] of [...tabLeases.entries()]) {
        if ((force && !owner) || lease.agentId === owner) {
          tabLeases.delete(key);
          recordReleased(lease);
        }
      }
    }

    if (params.close === true && released.length > 0) {
      for (const [cid, ids] of releasedByClient.entries()) {
        await rpc('tab.close', { tabIds: ids }, 15_000, waitConnectMs, cid || clientId, cid ? '' : browser).catch(() => {});
      }
    } else {
      for (const [cid, ids] of releasedByClient.entries()) {
        for (const id of ids) {
          rpc('tab.keepAwake', { tabId: id, keepAwake: false }, 3000, 0, cid || clientId, cid ? '' : browser).catch(() => {});
        }
      }
    }
    return { released, count: released.length, closed: !!params.close && released.length > 0 };
  }

  if (method === 'tabs.list') {
    const tabs = await rpc('tabs.list', params, timeoutMs, waitConnectMs, clientId, browser);
    return annotateAndSyncTabs(tabs, resolveTargetClient(targetSpec)?.clientId || clientId || '');
  }

  if (method === 'audio.cleanup' || method === 'cleanup_downloaded_audio') {
    const hasFilePath = params.filePath !== undefined && params.filePath !== null;
    if (params.filePaths !== undefined && params.filePaths !== null && !Array.isArray(params.filePaths)) {
      throw new HttpError(400, 'audio.cleanup 参数 filePaths 必须为数组');
    }
    const rawFilePaths = Array.isArray(params.filePaths) ? params.filePaths : [];
    const hasFilePaths = rawFilePaths.length > 0;
    const hasDownloadId = params.downloadId !== undefined && params.downloadId !== null;
    const isAll = params.all === true;

    if (!hasFilePath && !hasFilePaths && !hasDownloadId && !isAll) {
      throw new HttpError(400, 'audio.cleanup 需要至少指定 filePath、filePaths、downloadId 或 all: true');
    }

    let parsedDownloadId = null;
    if (hasDownloadId) {
      parsedDownloadId = Number(params.downloadId);
      if (!Number.isInteger(parsedDownloadId) || parsedDownloadId <= 0) {
        throw new HttpError(400, `无效 downloadId: ${params.downloadId}`);
      }
    }

    const explicitTargets = new Map(); // normPath -> resolvedPath
    if (hasFilePath) {
      const valid = validateAudioPath(params.filePath);
      explicitTargets.set(normalizePathForCompare(valid), valid);
    }
    for (const raw of rawFilePaths) {
      const valid = validateAudioPath(raw);
      explicitTargets.set(normalizePathForCompare(valid), valid);
    }

    const extTarget = resolveTargetClient(targetSpec);
    if (hasDownloadId && !extTarget) {
      throw new HttpError(503, '扩展未连接，无法按 downloadId 清理');
    }

    const deletedSet = new Map(); // normPath -> filePath
    const erasedIds = new Set();
    const notFound = [];
    const diskTargets = new Map(explicitTargets);
    if (parsedDownloadId != null) {
      for (const [norm, rec] of [...capturedAudioFiles.entries()]) {
        if (rec?.downloadId === parsedDownloadId && rec?.filePath) {
          try {
            const validated = validateAudioPath(rec.filePath);
            diskTargets.set(norm, validated);
          } catch {
            /* ignore stale or invalid registry entry */
          }
        }
      }
    }

    if (extTarget) {
      const extParams = {
        ...(explicitTargets.size > 0 ? { filePaths: [...explicitTargets.values()] } : {}),
        ...(parsedDownloadId != null ? { downloadId: parsedDownloadId } : {}),
        ...(isAll ? { all: true } : {}),
      };
      try {
        const extRes = await rpc('audio.cleanup', extParams, timeoutMs, waitConnectMs, clientId, browser);
        if (Array.isArray(extRes?.removedPaths)) {
          for (const p of extRes.removedPaths) {
            if (typeof p === 'string' && p.trim() && !hasDotDotSegment(p)) {
              const resolved = resolve(p);
              const norm = normalizePathForCompare(resolved);
              deletedSet.set(norm, resolved);
            }
          }
        }
        if (Array.isArray(extRes?.erasedDownloadIds)) {
          for (const id of extRes.erasedDownloadIds) {
            const num = Number(id);
            if (Number.isFinite(num)) {
              erasedIds.add(num);
            }
          }
        }
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/unauthorized|forbidden|outside|agent_edge_audio|拒绝|越权|非法|traversal|\.\./i.test(msg)) {
          throw new HttpError(403, msg);
        }
        if (/unknown method/i.test(msg) && !hasDownloadId) {
          log('extension audio.cleanup unavailable, falling back to local unlink:', msg);
        } else {
          throw err;
        }
      }
    }

    if (isAll) {
      if (existsSync(AUDIO_DIR)) {
        const dirStat = lstatSync(AUDIO_DIR);
        if (dirStat.isSymbolicLink()) {
          throw new HttpError(403, '拒绝访问：agent_edge_audio 目录不能为符号链接');
        }
        for (const dirent of readdirSync(AUDIO_DIR, { withFileTypes: true })) {
          if (!dirent.isSymbolicLink() && dirent.isFile()) {
            const candidate = resolve(AUDIO_DIR, dirent.name);
            const validated = validateAudioPath(candidate);
            diskTargets.set(normalizePathForCompare(validated), validated);
          }
        }
      }
      for (const [norm, rec] of [...capturedAudioFiles.entries()]) {
        if (rec?.filePath) {
          try {
            const validated = validateAudioPath(rec.filePath);
            diskTargets.set(norm, validated);
          } catch {
            /* ignore stale or invalid registry entry */
          }
        }
      }
    }

    for (const [norm, targetPath] of diskTargets) {
      if (deletedSet.has(norm)) {
        capturedAudioFiles.delete(norm);
        continue;
      }
      const validated = validateAudioPath(targetPath);
      let st = null;
      try {
        st = lstatSync(validated);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          throw new HttpError(403, `拒绝访问：无法读取音频文件状态 (${validated})`);
        }
      }

      if (st) {
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new HttpError(403, `拒绝访问：禁止清理符号链接或非常规文件 (${validated})`);
        }
        unlinkSync(validated);
        deletedSet.set(norm, validated);
      } else {
        capturedAudioFiles.delete(norm);
        if (!deletedSet.has(norm) && explicitTargets.has(norm)) {
          notFound.push(validated);
        }
      }
    }

    for (const norm of deletedSet.keys()) {
      capturedAudioFiles.delete(norm);
    }
    if (erasedIds.size > 0) {
      for (const [k, rec] of [...capturedAudioFiles.entries()]) {
        if (rec?.downloadId != null && erasedIds.has(Number(rec.downloadId))) {
          capturedAudioFiles.delete(k);
        }
      }
    }

    const deletedFiles = [...deletedSet.values()];
    const erasedDownloadIds = [...erasedIds];
    return {
      success: true,
      deletedFiles,
      erasedDownloadIds,
      notFound,
      count: deletedFiles.length,
    };
  }

  if (method === 'download.cleanup') {
    const hasFilePath = params.filePath !== undefined && params.filePath !== null;
    if (params.filePaths !== undefined && params.filePaths !== null && !Array.isArray(params.filePaths)) {
      throw new HttpError(400, 'download.cleanup 参数 filePaths 必须为数组');
    }
    const rawFilePaths = Array.isArray(params.filePaths) ? params.filePaths : [];
    const hasFilePaths = rawFilePaths.length > 0;
    const hasDownloadId = params.downloadId !== undefined && params.downloadId !== null;
    const isAll = params.all === true;

    if (!hasFilePath && !hasFilePaths && !hasDownloadId && !isAll) {
      throw new HttpError(400, 'download.cleanup 需要至少指定 filePath、filePaths、downloadId 或 all: true');
    }

    let parsedDownloadId = null;
    if (hasDownloadId) {
      parsedDownloadId = Number(params.downloadId);
      if (!Number.isInteger(parsedDownloadId) || parsedDownloadId <= 0) {
        throw new HttpError(400, `无效 downloadId: ${params.downloadId}`);
      }
    }

    const explicitTargets = new Map();
    if (hasFilePath) {
      const valid = validateDownloadPath(params.filePath);
      explicitTargets.set(normalizePathForCompare(valid), valid);
    }
    for (const raw of rawFilePaths) {
      const valid = validateDownloadPath(raw);
      explicitTargets.set(normalizePathForCompare(valid), valid);
    }

    const extTarget = resolveTargetClient(targetSpec);
    if (hasDownloadId && !extTarget) {
      throw new HttpError(503, '扩展未连接，无法按 downloadId 清理');
    }

    const deletedSet = new Map();
    const erasedIds = new Set();
    const notFound = [];
    const diskTargets = new Map(explicitTargets);
    if (parsedDownloadId != null) {
      for (const [norm, rec] of [...capturedDownloadFiles.entries()]) {
        if (rec?.downloadId === parsedDownloadId && rec?.filePath) {
          try {
            const validated = validateDownloadPath(rec.filePath);
            diskTargets.set(norm, validated);
          } catch {
            /* ignore stale */
          }
        }
      }
    }

    if (extTarget) {
      const extParams = {
        ...(explicitTargets.size > 0 ? { filePaths: [...explicitTargets.values()] } : {}),
        ...(parsedDownloadId != null ? { downloadId: parsedDownloadId } : {}),
        ...(isAll ? { all: true } : {}),
      };
      try {
        const extRes = await rpc('download.cleanup', extParams, timeoutMs, waitConnectMs, clientId, browser);
        if (Array.isArray(extRes?.removedPaths)) {
          for (const p of extRes.removedPaths) {
            if (typeof p === 'string' && p.trim() && !hasDotDotSegment(p)) {
              const resolved = resolve(p);
              deletedSet.set(normalizePathForCompare(resolved), resolved);
            }
          }
        }
        if (Array.isArray(extRes?.erasedDownloadIds)) {
          for (const id of extRes.erasedDownloadIds) {
            const num = Number(id);
            if (Number.isFinite(num)) erasedIds.add(num);
          }
        }
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/unauthorized|forbidden|outside|agent_edge_downloads|拒绝|越权|非法|traversal|\.\./i.test(msg)) {
          throw new HttpError(403, msg);
        }
        if (/unknown method/i.test(msg) && !hasDownloadId) {
          log('extension download.cleanup unavailable, falling back to local unlink:', msg);
        } else {
          throw err;
        }
      }
    }

    if (isAll) {
      if (existsSync(DOWNLOAD_DIR)) {
        const dirStat = lstatSync(DOWNLOAD_DIR);
        if (dirStat.isSymbolicLink()) {
          throw new HttpError(403, '拒绝访问：agent_edge_downloads 目录不能为符号链接');
        }
        for (const dirent of readdirSync(DOWNLOAD_DIR, { withFileTypes: true })) {
          if (!dirent.isSymbolicLink() && dirent.isFile()) {
            const candidate = resolve(DOWNLOAD_DIR, dirent.name);
            const validated = validateDownloadPath(candidate);
            diskTargets.set(normalizePathForCompare(validated), validated);
          }
        }
      }
      for (const [norm, rec] of [...capturedDownloadFiles.entries()]) {
        if (rec?.filePath && existsSync(rec.filePath)) {
          try {
            const validated = validateDownloadPath(rec.filePath);
            diskTargets.set(norm, validated);
          } catch {
            /* ignore */
          }
        }
      }
    }

    for (const [norm, filePath] of diskTargets.entries()) {
      if (deletedSet.has(norm)) continue;
      if (!existsSync(filePath)) {
        notFound.push(filePath);
        continue;
      }
      validateDownloadPath(filePath);
      unlinkSync(filePath);
      deletedSet.set(norm, filePath);
    }

    for (const norm of deletedSet.keys()) capturedDownloadFiles.delete(norm);
    if (erasedIds.size > 0) {
      for (const [k, rec] of [...capturedDownloadFiles.entries()]) {
        if (rec?.downloadId != null && erasedIds.has(Number(rec.downloadId))) {
          capturedDownloadFiles.delete(k);
        }
      }
    }

    const deletedFiles = [...deletedSet.values()];
    return {
      success: true,
      deletedFiles,
      erasedDownloadIds: [...erasedIds],
      notFound,
      count: deletedFiles.length,
    };
  }

  const effAgent = String(agentId || '').trim();
  const effLeaseCid = resolveLeaseClientId(targetSpec);
  if (method === 'tab.close') {
    const ids = Array.isArray(params.tabIds)
      ? params.tabIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : params.tabId != null
        ? [Number(params.tabId)].filter((n) => Number.isFinite(n) && n > 0)
        : [];
    for (const id of ids) assertTabAccess(id, effAgent, method, params, effLeaseCid);
    const runClose = async () => {
      const res = await rpc(method, params, timeoutMs, waitConnectMs, clientId, browser);
      for (const id of ids) {
        const lease = findLeaseEntry(id, effLeaseCid);
        if (lease) tabLeases.delete(lease.leaseKey || makeLeaseKey(lease.clientId, id));
      }
      return res;
    };
    return ids.length === 1 ? await enqueueTabOp(ids[0], runClose, effLeaseCid) : await runClose();
  }

  let res;
  if (params && params.tabId !== undefined) {
    assertTabAccess(params.tabId, effAgent, method, params, effLeaseCid);
    if (needsTabSerialization(method, params)) {
      res = await enqueueTabOp(params.tabId, () => rpc(method, params, timeoutMs, waitConnectMs, clientId, browser), effLeaseCid);
    } else {
      res = await rpc(method, params, timeoutMs, waitConnectMs, clientId, browser);
    }
  } else {
    res = await rpc(method, params, timeoutMs, waitConnectMs, clientId, browser);
  }

  if ((method === 'audio.capture' || method === 'capture_page_audio') && res && typeof res.filePath === 'string') {
    relocateCapturedAudioIfNeeded(res);
    tryRemuxCapturedAudio(res);
    if (!recordCapturedAudioFile(res)) {
      throw new Error(`下载文件路径异常（不在 agent_edge_audio 目录内）: ${res.filePath}`);
    }
  }
  if ((method === 'download.start' || method === 'download.waitClick') && res && typeof res.filePath === 'string') {
    relocateCapturedDownloadIfNeeded(res);
    if (!recordCapturedDownloadFile(res)) {
      throw new Error(`下载文件路径异常（不在 agent_edge_downloads 目录内）: ${res.filePath}`);
    }
  }
  return res;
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
  if (chunks.length === 0) return '';
  if (chunks.length === 1) return chunks[0].toString('utf8');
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

function buildHealthPayload() {
  const activePrimary = pickPrimary();
  const alive = getAliveEntries();
  const now = Date.now();
  return {
    ok: true,
    name: 'agent-edge-bridge',
    version: VERSION,
    apiVersions: ['v1', 'v2'],
    authMode: AUTH_MODE,
    tokenEnabled: !!AUTH_TOKEN,
    tokenSource: TOKEN_SOURCE,
    wsPort: WS_PORT,
    httpPort: HTTP_PORT,
    extensionConnected: !!activePrimary,
    extensionCount: alive.length,
    multiProfileDetected: alive.length > 1,
    preferredBrowser: PREFER_BROWSER,
    extension: activePrimary ? activePrimary.info : null,
    extensions: alive.map((e) => ({
      clientId: e.clientId || null,
      browser: e.browser || 'unknown',
      version: e.info?.version || null,
      isPrimary: !!activePrimary && e === activePrimary,
      lastSeenAgoSec: Math.round((now - e.lastSeen) / 1000),
      ua: e.info?.ua || null,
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
    activeLeases: tabLeases.size,
    queuedTabs: tabQueues.size,
    memoryRssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  };
}

function buildTracePayload(url) {
  const limit = Math.max(1, Math.min(MAX_TRACE_ENTRIES, Number(url.searchParams.get('limit') || 50)));
  const onlyErrors = url.searchParams.get('onlyErrors') === '1' || url.searchParams.get('onlyErrors') === 'true';
  const methodFilter = String(url.searchParams.get('method') || '').trim().toLowerCase();
  const browserFilter = normalizeBrowser(url.searchParams.get('browser') || '');
  const clientFilter = String(url.searchParams.get('clientId') || '').trim();
  const shouldClear = url.searchParams.get('clear') === '1' || url.searchParams.get('clear') === 'true';

  let items = rpcTrace.slice();
  if (onlyErrors) items = items.filter((it) => !it.ok);
  if (methodFilter) items = items.filter((it) => it.method.toLowerCase().includes(methodFilter));
  if (browserFilter) items = items.filter((it) => normalizeBrowser(it.browser) === browserFilter);
  if (clientFilter) items = items.filter((it) => it.clientId === clientFilter);

  const summary = computeTraceSummary(items);
  const sliced = items.slice(-limit);
  if (shouldClear) rpcTrace.length = 0;

  return {
    ok: true,
    version: VERSION,
    totalBuffered: rpcTrace.length,
    summary,
    items: sliced,
  };
}

const server = createServer({ keepAlive: true, keepAliveInitialDelay: 10_000, noDelay: true }, async (req, res) => {
  httpRequestCount++;
  let url;
  try {
    url = new URL(req.url || '/', `http://${HOST}:${HTTP_PORT}`);
  } catch {
    return json(res, 400, { ok: false, error: 'bad url' });
  }
  const isV2 = url.pathname === '/v2' || url.pathname.startsWith('/v2/');
  const requestId = isV2 ? makeRequestId() : '';
  const apiVer = isV2 ? 'v2' : 'v1';
  const v1Headers = { 'x-bridge-api-version': 'v1', 'x-bridge-deprecation': V1_DEPRECATION_HEADER };
  const routePath = isV2 ? url.pathname.slice(3) || '/' : url.pathname;

  try {
    if ((HOST === '127.0.0.1' || HOST === 'localhost') && !isLocalHostHeader(req.headers.host)) {
      return isV2 ? v2Err(res, 403, requestId, 'forbidden host', 'FORBIDDEN_HOST') : json(res, 403, { ok: false, error: 'forbidden host' });
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedExtensionOrigin(origin)) {
      return isV2 ? v2Err(res, 403, requestId, 'forbidden origin', 'FORBIDDEN_ORIGIN') : json(res, 403, { ok: false, error: 'forbidden origin' });
    }
    if (req.method === 'OPTIONS') {
      return isV2 ? v2Err(res, 403, requestId, 'CORS preflight disabled', 'FORBIDDEN') : json(res, 403, { ok: false, error: 'CORS preflight disabled' });
    }

    if (req.method === 'GET' && (routePath === '/health' || routePath === '/')) {
      if (isV2 && !checkTokenFromReq(req, url, 'v2')) {
        return v2Err(res, 401, requestId, 'unauthorized: Bearer token required for /v2/*', 'UNAUTHORIZED');
      }
      const payload = buildHealthPayload();
      return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
    }

    if (req.method === 'GET' && routePath === '/trace') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2 ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED') : json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const payload = buildTracePayload(url);
      return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
    }

    if (req.method === 'GET' && routePath === '/tabs') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2 ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED') : json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const waitConnectMs = Number(url.searchParams.get('waitConnectMs') || 0);
      const clientId = url.searchParams.get('clientId') || String(req.headers['x-bridge-client-id'] || '').trim();
      const browser = url.searchParams.get('browser') || String(req.headers['x-bridge-browser'] || '').trim();
      const rawTabs = await rpc('tabs.list', {}, 10_000, waitConnectMs, clientId, browser);
      const target = resolveTargetClient({ clientId, browser });
      const tabs = annotateAndSyncTabs(rawTabs, target?.clientId || clientId || '');
      if (isV2) {
        return v2Ok(res, requestId, { tabs, clientId: target?.clientId || clientId || null, browser: target?.browser || normalizeBrowser(browser) || null });
      }
      return json(res, 200, { ok: true, tabs }, false, v1Headers);
    }

    if (req.method === 'GET' && routePath === '/shot') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2 ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED') : json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const tabIdParam = url.searchParams.get('tabId');
      const tabId = tabIdParam === 'active' ? 'active' : Number(tabIdParam);
      if (!tabId) {
        return isV2 ? v2Err(res, 400, requestId, 'tabId required', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'tabId required' });
      }
      const clientId = url.searchParams.get('clientId') || String(req.headers['x-bridge-client-id'] || '').trim();
      const browser = url.searchParams.get('browser') || String(req.headers['x-bridge-browser'] || '').trim();
      const agentId = String(url.searchParams.get('agentId') || req.headers['x-agent-id'] || '').trim();
      const effCid = resolveLeaseClientId({ clientId, browser });
      assertTabAccess(tabId, agentId, 'screenshot', {}, effCid);

      const format = url.searchParams.get('format') === 'jpeg' || url.searchParams.get('format') === 'jpg' ? 'jpeg' : 'png';
      const qualityRaw = url.searchParams.get('quality');
      const quality = qualityRaw ? Number(qualityRaw) : undefined;
      const fullPage = url.searchParams.get('fullPage') === '1' || url.searchParams.get('fullPage') === 'true';
      const clip = parseClipParam(url.searchParams.get('clip'));
      const autoFocus = url.searchParams.get('autoFocus') !== '0';
      const restoreFocus = url.searchParams.get('restoreFocus') !== '0';

      const r = await enqueueTabOp(
        tabId,
        () =>
          rpc(
            'screenshot',
            {
              tabId,
              format,
              quality,
              fullPage,
              ...(clip ? { clip } : {}),
              autoFocus,
              restoreFocus,
            },
            25_000,
            0,
            clientId,
            browser,
          ),
        effCid,
      );
      const buf = Buffer.from(r.data, 'base64');
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      res.writeHead(200, {
        'content-type': mime,
        'content-length': buf.length,
        'cache-control': 'no-store',
        ...(isV2 ? { 'x-bridge-api-version': 'v2', 'x-request-id': requestId } : v1Headers),
      });
      return res.end(buf);
    }

    if (req.method === 'POST' && routePath === '/rpc') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2 ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED') : json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return isV2
          ? v2Err(res, 415, requestId, 'Content-Type must be application/json', 'UNSUPPORTED_MEDIA_TYPE')
          : json(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      }
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (e) {
        if (e instanceof HttpError) return isV2 ? v2Err(res, e.status, requestId, e) : json(res, e.status, { ok: false, error: e.message });
        return isV2 ? v2Err(res, 400, requestId, 'bad json', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'bad json' });
      }
      const { method, params, timeoutMs, waitConnectMs } = body;
      const clientId = String(body.clientId || req.headers['x-bridge-client-id'] || '').trim();
      const browser = String(body.browser || req.headers['x-bridge-browser'] || '').trim();
      const agentId = String(body.agentId || req.headers['x-agent-id'] || '').trim();
      if (!method) {
        return isV2 ? v2Err(res, 400, requestId, 'method required', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'method required' });
      }
      const traceStart = Date.now();
      const resolvedTarget = resolveTargetClient({ clientId, browser });
      const traceTabId = params && params.tabId !== undefined ? params.tabId : null;
      try {
        const result = await handleBridgeRpc(method, params || {}, {
          timeoutMs: timeoutMs || 60_000,
          waitConnectMs: Number(waitConnectMs || 0),
          clientId,
          browser,
          agentId,
        });
        const durationMs = Date.now() - traceStart;
        recordRpcTrace({
          method,
          tabId: traceTabId,
          clientId: resolvedTarget?.clientId || clientId || '',
          browser: resolvedTarget?.browser || normalizeBrowser(browser) || '',
          agentId,
          durationMs,
          ok: true,
        });
        if (isV2) {
          return v2Ok(res, requestId, result, {
            method,
            durationMs,
            clientId: resolvedTarget?.clientId || clientId || null,
            browser: resolvedTarget?.browser || normalizeBrowser(browser) || null,
          });
        }
        return json(res, 200, { ok: true, result }, false, v1Headers);
      } catch (rpcErr) {
        recordRpcTrace({
          method,
          tabId: traceTabId,
          clientId: resolvedTarget?.clientId || clientId || '',
          browser: resolvedTarget?.browser || normalizeBrowser(browser) || '',
          agentId,
          durationMs: Date.now() - traceStart,
          ok: false,
          error: (rpcErr && rpcErr.message) || String(rpcErr),
        });
        throw rpcErr;
      }
    }

    if (req.method === 'POST' && routePath === '/shutdown') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2 ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED') : json(res, 401, { ok: false, error: 'unauthorized' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json') && req.headers['x-edge-bridge-shutdown'] !== '1') {
        return isV2
          ? v2Err(res, 415, requestId, 'Content-Type must be application/json', 'UNSUPPORTED_MEDIA_TYPE')
          : json(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      }
      if (isV2) {
        v2Ok(res, requestId, { shuttingDown: true, pid: process.pid });
      } else {
        json(res, 200, { ok: true, shuttingDown: true, pid: process.pid }, false, v1Headers);
      }
      setTimeout(() => shutdown(`HTTP ${url.pathname}`), 20);
      return;
    }

    return isV2 ? v2Err(res, 404, requestId, 'not found', 'NOT_FOUND') : json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    const code = e instanceof HttpError ? e.status : 500;
    if (isV2) return v2Err(res, code, requestId, e);
    return json(
      res,
      code,
      {
        ok: false,
        error: String((e && e.message) || e),
        ...(e?.code ? { code: e.code } : {}),
        ...(e?.details ? { details: e.details } : {}),
      },
      false,
      v1Headers,
    );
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
