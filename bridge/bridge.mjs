#!/usr/bin/env node
// bridge.mjs — Agent Edge Bridge 本地服务端（零依赖 v2.3.0）
//
// 特性：
//   - HTTP 127.0.0.1:9224 + WebSocket 127.0.0.1:9223（支持 /v2/* 规范协议 + v1 兼容双轨）
//   - 安全防线：Host 校验 + 跨站 Origin 拦截 + POST /rpc 强制 application/json + 本机自动令牌 (~/.agent-edge-bridge/token)
//   - 同窗口/双浏览器多 Agent 支持：复合 ${clientId}:${tabId} 租约命名空间 + 按实例/Tab 隔离串行队列
//   - 多浏览器 Profile 主备连接注册表（零震荡不互踢，主连接断开秒级切备）
//   - 45s 服务端主动心跳看门狗（加速清理休眠/半开连接）
//   - 1 MB 日志自动轮转（bridge.log -> bridge.log.1）

import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureLocalTokenFile,
  getDefaultTokenPath,
  mutateAllowedExtensions,
  normalizeExtensionId,
  readAllowedExtensionsFile,
  timingSafeTokenEqual,
  writeAllowedExtensionsAtomic,
} from './auth.mjs';
import { safeMoveFileSync } from './fs-utils.mjs';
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
const ALLOW_QUERY_TOKEN = hasFlag('--allow-query-token') || process.env.BRIDGE_ALLOW_QUERY_TOKEN === '1';
const COMPAT_OPEN_DUAL = hasFlag('--compat-open-dual') || process.env.BRIDGE_COMPAT_OPEN_DUAL === '1';
const AUTH_CHALLENGE_TIMEOUT_MS = 3_000;
const MAX_PENDING_APPROVAL_CLIENTS = 8;
const COMPAT_V1_NO_AUTH =
  hasFlag('--compat-v1-no-auth') ||
  hasFlag('--legacy-open') ||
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
const ALLOW_EXT_FILE = resolve(argOf('--allow-ext-file', join(dirname(TOKEN_FILE_ARG), 'allowed-extensions.json')));
const allowExtInit = readAllowedExtensionsFile(ALLOW_EXT_FILE);
let TOFU_ALLOW_EXT =
  hasFlag('--tofu-allow-ext') ||
  process.env.BRIDGE_TOFU_ALLOW_EXT === '1' ||
  allowExtInit.tofu === true;
const ALLOWED_EXT_IDS = (() => {
  const out = new Set();
  const addList = (raw) => {
    for (const part of String(raw || '').split(',')) {
      const id = normalizeExtensionId(part);
      if (id) out.add(id);
    }
  };
  addList(argOf('--allow-ext', ''));
  addList(process.env.BRIDGE_ALLOWED_EXTENSIONS || '');
  for (const item of allowExtInit.allowedIds) addList(item);
  return out;
})();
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
const VERSION = '2.3.0';
const AUTO_TAB_GROUP = hasFlag('--auto-tab-group') || process.env.BRIDGE_AUTO_TAB_GROUP === '1';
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
const BODY_READ_TIMEOUT_MS = 30_000;
const MAX_PENDING_RPCS = 512;
const MAX_TOTAL_PENDING_RPCS = 2048;
const MAX_CONNECT_WAITERS = 128;
const MAX_CAPTURED_RECORDS = 500;
const CAPTURED_RECORD_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 45_000; // 扩展每 15-20s 发 ping；45s 无任何消息视为半开/休眠断开
const PONG_DEADLINE_MS = 5_000; // 服务端主动探活后 5s 无应答立即强制踢出并切备
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;
const SILENCE_STDOUT_LOG = hasFlag('--no-stdout-log') || process.env.BRIDGE_LOG_NO_STDOUT === '1';

for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
  });
}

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
  if (!SILENCE_STDOUT_LOG) {
    try {
      console.log(line);
    } catch {
      /* ignore EPIPE */
    }
  }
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

const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/;
const FAST_LOCAL_HOSTS = new Set([
  `127.0.0.1:${HTTP_PORT}`,
  `localhost:${HTTP_PORT}`,
  `[::1]:${HTTP_PORT}`,
  `127.0.0.1:${WS_PORT}`,
  `localhost:${WS_PORT}`,
  `[::1]:${WS_PORT}`,
  '127.0.0.1',
  'localhost',
  '[::1]',
]);
const STRICT_EXT_ORIGIN_RE = /^(?:chrome-extension|extension):\/\/([a-p]{32})$/i;
const TEST_EXT_ORIGIN_RE = /^(?:chrome-extension|extension):\/\/([a-z0-9_-]{1,64})$/i;

function isLocalHostHeader(hostHeader) {
  if (!hostHeader) return false;
  if (typeof hostHeader === 'string' && FAST_LOCAL_HOSTS.has(hostHeader)) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (FAST_LOCAL_HOSTS.has(raw)) return true;
  const m = LOCAL_HOST_RE.exec(raw);
  if (!m) return false;
  if (m[1]) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function extractExtensionId(origin) {
  if (typeof origin !== 'string') return '';
  const m = STRICT_EXT_ORIGIN_RE.exec(origin.trim());
  return m ? m[1].toLowerCase() : '';
}

function pinExtensionIdOnFirstUse(extId) {
  const id = normalizeExtensionId(extId);
  if (!id || !TOFU_ALLOW_EXT || ALLOWED_EXT_IDS.size > 0) return false;
  ALLOWED_EXT_IDS.add(id);
  try {
    writeAllowedExtensionsAtomic(ALLOW_EXT_FILE, { allowedIds: [...ALLOWED_EXT_IDS], tofu: true });
    log(`SECURITY(TOFU): pinned first extension id [${id}] into ${ALLOW_EXT_FILE}`);
  } catch (e) {
    log(`SECURITY(TOFU): pinned [${id}] in memory (failed to persist ${ALLOW_EXT_FILE}: ${e?.message || e})`);
  }
  return true;
}

function evictDisallowedExtensions() {
  if (ALLOWED_EXT_IDS.size === 0) return 0;
  let evicted = 0;
  for (const entry of [...clients.values()]) {
    if (entry.extId && !ALLOWED_EXT_IDS.has(entry.extId)) {
      evictDeadEntry(entry, '扩展 ID 已从白名单移除');
      evicted++;
    }
  }
  return evicted;
}

function isAllowedExtensionOrigin(origin) {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  const extId = extractExtensionId(trimmed);
  if (extId) {
    if (ALLOWED_EXT_IDS.size > 0) return ALLOWED_EXT_IDS.has(extId);
    return true;
  }
  if (ALLOW_TEST_ORIGIN && TEST_EXT_ORIGIN_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function extractTokenFromReq(req, reqUrl) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const hdrTok = String(req.headers['x-bridge-token'] || '').trim();
  if (hdrTok) return hdrTok;
  if (ALLOW_QUERY_TOKEN && reqUrl) {
    const q = reqUrl.searchParams.get('token');
    if (q != null && q !== '') return String(q).trim();
  }
  return '';
}

function checkTokenFromReq(req, reqUrl, apiVersion = 'v1') {
  if (AUTH_MODE === 'none' || !AUTH_TOKEN) return true;
  const provided = extractTokenFromReq(req, reqUrl);
  // HTTP 端点无论 v1 还是 v2 默认均强制 Bearer / X-Bridge-Token 鉴权（仅显式 --compat-v1-no-auth 放行匿名）
  void apiVersion;
  return timingSafeTokenEqual(provided, AUTH_TOKEN);
}

/* ------------------------------------------------------- 多端注册与状态 */

const clients = new Map(); // WsConnection -> { conn, info, clientId, browser, connectedAt, lastSeen, standbyLogged }
let primary = null;
const pending = new Map(); // id -> { resolve, reject, timer, conn }
const connectWaiters = [];
let rpcCount = 0;
let rpcErrorCount = 0;
let backpressureRejectCount = 0;

const tabLeases = new Map(); // `${clientId}:${tabId}` -> { leaseKey, tabId, agentId, clientId, browser, label, acquiredAt, ttlMs, expiresAt }
const tabQueues = new Map(); // `${clientId}:${tabId}` -> Promise
const capturedAudioFiles = new Map(); // normalizedResolvedPath -> { filePath, downloadId, audioUrl, mime, fileSize, capturedAt }
const capturedDownloadFiles = new Map(); // normalizedResolvedPath -> { filePath, downloadId, url, mime, fileSize, capturedAt }
const rpcTraceRing = new Array(MAX_TRACE_ENTRIES); // O(1) 固定容量环形缓冲，零 splice 搬移
let rpcTraceHead = 0;
let rpcTraceCount = 0;
let nextTraceId = 1;
const SHARED_READ_METHODS = new Set(['dom.read', 'page.fetch', 'storage.get', 'cookies.get', 'net.list', 'net.lightList', 'mock.list', 'console.list', 'dialog.status']);
const SERIALIZED_METHODS = new Set([
  'click', 'hover', 'drag', 'type', 'press', 'keys', 'scroll', 'nav', 'nav.history', 'file.upload',
  'dom.snapshot', 'dom.unmark', 'dom.resolveRef', 'dom.locate', 'dom.locateText', 'dom.fillPrep', 'dom.fill',
  'dom.select', 'dom.click', 'screenshot', 'page.pdf', 'storage.set', 'dialog.config', 'dialog.handle',
  'tab.activate', 'tab.attach', 'tab.detach', 'tab.close', 'tab.keepAwake', 'tab.group', 'tab.ungroup',
  'recorder.start', 'recorder.stop', 'recorder.clear',
  'net.lightStart', 'net.lightStop', 'mock.add', 'mock.clear',
  'audio.capture', 'capture_page_audio', 'download.start', 'download.waitClick',
]);

function recordRpcTrace({ method, tabId = null, clientId = '', browser = '', agentId = '', durationMs = 0, ok = true, error = null, code = '', retryable }) {
  const rec = {
    id: nextTraceId++,
    ts: Date.now(),
    method: String(method || ''),
    durationMs: Math.max(0, Math.round(durationMs)),
    ok: !!ok,
  };
  if (tabId != null) rec.tabId = tabId;
  if (clientId) rec.clientId = clientId;
  if (browser) rec.browser = browser;
  if (agentId) rec.agentId = agentId;
  if (error) rec.error = String(error).slice(0, 240);
  if (code) rec.code = String(code).slice(0, 64);
  if (typeof retryable === 'boolean') rec.retryable = retryable;
  rpcTraceRing[rpcTraceHead] = rec;
  rpcTraceHead = (rpcTraceHead + 1) % MAX_TRACE_ENTRIES;
  if (rpcTraceCount < MAX_TRACE_ENTRIES) rpcTraceCount++;
}

function getRpcTraceSnapshot() {
  if (rpcTraceCount === 0) return [];
  const out = new Array(rpcTraceCount);
  const start = rpcTraceCount === MAX_TRACE_ENTRIES ? rpcTraceHead : 0;
  for (let i = 0; i < rpcTraceCount; i++) {
    out[i] = rpcTraceRing[(start + i) % MAX_TRACE_ENTRIES];
  }
  return out;
}

function clearRpcTrace() {
  rpcTraceRing.fill(undefined);
  rpcTraceHead = 0;
  rpcTraceCount = 0;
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

function verifyWsAuthProof(nonce, proof) {
  if (!AUTH_TOKEN || !nonce || typeof proof !== 'string') return false;
  const provided = proof.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = createHmac('sha256', AUTH_TOKEN).update(String(nonce)).digest('hex');
  return timingSafeTokenEqual(provided, expected);
}

function isEntryAlive(entry) {
  if (!entry || entry.conn.closed || entry.authState !== 'authenticated') return false;
  return Date.now() - entry.lastSeen < STALE_MS;
}

function getAliveEntries() {
  const list = [];
  for (const entry of clients.values()) {
    if (isEntryAlive(entry)) list.push(entry);
  }
  return list;
}

function getPendingApprovalEntries() {
  const list = [];
  const now = Date.now();
  for (const entry of clients.values()) {
    if (!entry || entry.conn.closed || entry.authState !== 'pending_approval') continue;
    if (now - entry.lastSeen < STALE_MS) list.push(entry);
  }
  return list;
}

function enforcePendingApprovalCap() {
  const pendingEntries = getPendingApprovalEntries();
  if (pendingEntries.length <= MAX_PENDING_APPROVAL_CLIENTS) return;
  pendingEntries.sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0));
  while (pendingEntries.length > MAX_PENDING_APPROVAL_CLIENTS) {
    const oldest = pendingEntries.shift();
    if (!oldest) break;
    clearEntryAuthTimer(oldest);
    clearEntryPingTimer(oldest);
    clients.delete(oldest.conn);
    try {
      oldest.conn.close(4008, 'pending approval pool full');
    } catch {
      /* ignore */
    }
  }
}

function clearEntryAuthTimer(entry) {
  if (entry && entry.authTimer) {
    clearTimeout(entry.authTimer);
    entry.authTimer = null;
  }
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

function buildBridgeSummaryForEntry(entry) {
  if (!entry || entry.authState !== 'authenticated') {
    return {
      version: VERSION,
      authMode: AUTH_MODE,
      status: entry?.authState || 'pending_approval',
      isPrimary: false,
      browser: entry?.browser || 'unknown',
      clientId: entry?.clientId || null,
      extId: entry?.extId || null,
      pairingHint: '运行 edge-ctl allow-ext pin-connected 一键放行，或在下方粘贴 edge-ctl token show 令牌配对。',
      ts: Date.now(),
    };
  }
  const activePrimary = pickPrimary();
  const alive = getAliveEntries();
  return {
    version: VERSION,
    authMode: AUTH_MODE,
    status: 'authenticated',
    isPrimary: !!activePrimary && activePrimary === entry,
    browser: entry?.browser || 'unknown',
    clientId: entry?.clientId || null,
    extId: entry?.extId || null,
    extensionCount: alive.length,
    activeLeases: tabLeases.size,
    rpcCount,
    memoryRssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    ts: Date.now(),
  };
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
  if (connectWaiters.length >= MAX_CONNECT_WAITERS) return Promise.resolve(false);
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
    entry.timer.unref?.();
    connectWaiters.push(entry);
  });
}

function failPendingForConn(conn, reason, knownEntry = null) {
  if (conn) {
    const entry = knownEntry || clients.get(conn);
    const ids = entry && entry.pendingIds ? [...entry.pendingIds] : null;
    if (ids) {
      entry.pendingIds.clear();
      entry.pendingCount = 0;
      for (const id of ids) {
        const p = pending.get(id);
        if (!p) continue;
        clearTimeout(p.timer);
        pending.delete(id);
        p.reject(new Error(reason));
      }
      return;
    }
  }
  for (const [id, p] of pending) {
    if (conn && p.conn !== conn) continue;
    clearTimeout(p.timer);
    pending.delete(id);
    if (p.entry) {
      p.entry.pendingIds?.delete(id);
      if (p.entry.pendingCount > 0) p.entry.pendingCount--;
    }
    p.reject(new Error(reason));
  }
}

function clearEntryPingTimer(entry) {
  if (entry && entry.pingTimer) {
    clearTimeout(entry.pingTimer);
    entry.pingTimer = null;
  }
}

function evictDeadEntry(entry, reason) {
  if (!entry) return;
  clearEntryAuthTimer(entry);
  clearEntryPingTimer(entry);
  if (!clients.has(entry.conn)) return;
  clients.delete(entry.conn);
  try {
    if (typeof entry.conn.terminate === 'function') entry.conn.terminate();
    else entry.conn.close();
  } catch {
    /* ignore */
  }
  failPendingForConn(entry.conn, reason, entry);
  if (primary && primary.conn === entry.conn) {
    primary = null;
    const promoted = pickPrimary();
    if (promoted) log('promoted standby extension to primary:', promoted.clientId || 'unknown');
  }
}

function probeEntry(entry, kind = 'server') {
  if (!entry || !clients.has(entry.conn) || entry.pingTimer) return;
  const now = Date.now();
  const payload = JSON.stringify({ type: 'ping', [kind]: true, t: now });
  const ok = entry.conn.send(payload, { priority: 'control' });
  if (!ok) {
    if (entry.conn.lastSendError === 'BACKPRESSURE') {
      log(`probe deferred (${kind}) due to transient backpressure`, entry.clientId || 'unknown');
      return;
    }
    log(`probe write failed (${kind}), evicting`, entry.clientId || 'unknown');
    evictDeadEntry(entry, '扩展连接写入失败已断开');
    return;
  }
  entry.pingTimer = setTimeout(() => {
    entry.pingTimer = null;
    if (!clients.has(entry.conn)) return;
    if (entry.lastSeen >= now) return;
    log(`pong deadline (${PONG_DEADLINE_MS}ms, ${kind}) expired, terminating`, entry.clientId || 'unknown');
    evictDeadEntry(entry, '扩展心跳探活超时已断开');
  }, PONG_DEADLINE_MS);
  entry.pingTimer.unref?.();
}

function pruneCapturedMap(map, now = Date.now()) {
  if (map.size === 0) return;
  for (const [k, rec] of [...map.entries()]) {
    const expired = !rec || !(now - (rec.capturedAt || 0) < CAPTURED_RECORD_TTL_MS);
    if (expired || (rec.filePath && !existsSync(rec.filePath))) {
      map.delete(k);
    }
  }
  while (map.size > MAX_CAPTURED_RECORDS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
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
        reject(new HttpError(503, `找不到在线的指定扩展实例: clientId=${targetClientId}`, 'EXTENSION_OFFLINE'));
        return;
      }
      if (normBrowser && normBrowser !== 'any' && normBrowser !== 'auto') {
        const online = getAliveEntries()
          .map((e) => `${e.browser || 'unknown'}[${e.clientId || 'unknown'}]`)
          .join(', ');
        reject(
          new HttpError(
            503,
            `找不到在线的指定浏览器扩展: browser=${normBrowser}（当前在线: ${online || '无'}）`,
            'EXTENSION_OFFLINE',
          ),
        );
        return;
      }
      const hadAny = clients.size > 0;
      reject(
        new HttpError(
          503,
          hadAny
            ? '扩展心跳超时（无响应）：可能浏览器刚休眠或扩展被停用'
            : '扩展未连接：请在 Edge 里确认「Agent Edge Bridge」已加载并启用，且没被停用',
          'EXTENSION_OFFLINE',
        ),
      );
      return;
    }
    const connPending = target.pendingCount || 0;
    if (connPending >= MAX_PENDING_RPCS || pending.size >= MAX_TOTAL_PENDING_RPCS) {
      rpcErrorCount++;
      reject(
        new HttpError(
          503,
          `桥接并发 RPC 队列已满 (conn=${connPending}/${MAX_PENDING_RPCS}, total=${pending.size}/${MAX_TOTAL_PENDING_RPCS})，请稍后重试`,
          'RPC_QUEUE_FULL',
        ),
      );
      return;
    }
    const id = randomBytes(12).toString('hex');
    target.pendingCount = connPending + 1;
    target.pendingIds?.add(id);
    const timer = setTimeout(() => {
      pending.delete(id);
      target.pendingIds?.delete(id);
      if (target.pendingCount > 0) target.pendingCount--;
      rpcErrorCount++;
      reject(new Error(`RPC 超时 ${safeTimeout}ms: ${method}`));
    }, safeTimeout);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer, conn: target.conn, entry: target });
    if (!target.conn.send(JSON.stringify({ id, method, params }))) {
      clearTimeout(timer);
      pending.delete(id);
      target.pendingIds?.delete(id);
      if (target.pendingCount > 0) target.pendingCount--;
      rpcErrorCount++;
      if (target.conn.lastSendError === 'BACKPRESSURE') {
        backpressureRejectCount++;
        reject(new HttpError(503, '发送失败：扩展连接写缓冲背压过载，请稍后重试', 'RPC_QUEUE_FULL'));
      } else {
        reject(new Error('发送失败：扩展连接已断开'));
      }
    }
  });
}

const watchdog = setInterval(() => {
  const now = Date.now();
  pruneExpiredLeases(now);
  pruneCapturedMap(capturedAudioFiles, now);
  pruneCapturedMap(capturedDownloadFiles, now);
  for (const entry of [...clients.values()]) {
    const idle = now - entry.lastSeen;
    if (idle >= STALE_MS) {
      log(`stale timeout (${Math.round(idle / 1000)}s), terminating`, entry.clientId || 'unknown');
      evictDeadEntry(entry, '扩展心跳超时已断开');
    } else if (idle >= 20_000) {
      probeEntry(entry, 'server');
    }
  }
}, 15_000);
if (typeof watchdog.unref === 'function') watchdog.unref();

function integrateAuthenticatedHello(entry, conn, claimedClientId) {
  if (claimedClientId) {
    const conflicting = [...clients.entries()].filter(
      ([oldConn, oldEntry]) => oldConn !== conn && oldEntry.authState === 'authenticated' && oldEntry.clientId === claimedClientId,
    );
    for (const [, oldEntry] of conflicting) {
      const sameOrigin = !!entry.origin && entry.origin === oldEntry.origin;
      const allowReplace = sameOrigin || entry.wsAuthed || (ALLOW_TEST_ORIGIN && !entry.origin && !oldEntry.origin);
      if (!allowReplace) {
        log(
          `SECURITY: rejected clientId hijacking attempt for [${claimedClientId}] from origin=${entry.origin || '(none)'} (held by origin=${oldEntry.origin || '(none)'})`,
        );
        clearEntryAuthTimer(entry);
        clearEntryPingTimer(entry);
        clients.delete(conn);
        if (primary && primary.conn === conn) primary = pickPrimary();
        try {
          if (typeof conn.terminate === 'function') conn.terminate();
          else conn.close();
        } catch {}
        return false;
      }
    }
    for (const [oldConn, oldEntry] of conflicting) {
      const wasPrimary = primary && primary.conn === oldConn;
      clearEntryAuthTimer(oldEntry);
      clearEntryPingTimer(oldEntry);
      clients.delete(oldConn);
      if (wasPrimary) primary = entry;
      failPendingForConn(oldConn, '扩展已重连替换旧连接', oldEntry);
      try {
        if (typeof oldConn.terminate === 'function') oldConn.terminate();
        else oldConn.close();
      } catch {
        /* ignore */
      }
    }
  }

  const curPrimary = pickPrimary();
  const trustRank = (e) => (!e || e.authState !== 'authenticated' ? -1 : e.wsAuthed ? 2 : e.extId && ALLOWED_EXT_IDS.has(e.extId) ? 1 : 0);
  const entryRank = trustRank(entry);
  const primaryRank = trustRank(curPrimary);
  // 安全防劫持：严格按信任等级偏序（wsAuthed=2 > allowlist=1 > compat-open=0），低信任连接绝不可覆盖高信任 primary
  const authUpgrade = !!curPrimary && curPrimary !== entry && entryRank > primaryRank;
  const canPromoteOverPrimary = entryRank >= primaryRank;
  if (!curPrimary) {
    primary = entry;
  } else if (
    authUpgrade &&
    (!PREFER_BROWSER || PREFER_BROWSER === 'none' || entry.browser === PREFER_BROWSER || curPrimary.browser !== PREFER_BROWSER)
  ) {
    const prevId = curPrimary.clientId || 'unknown';
    const prevBrowser = curPrimary.browser || 'unknown';
    primary = entry;
    curPrimary.standbyLogged = true;
    log(
      `promoted authenticated extension [${entry.browser}] [${entry.clientId || 'unknown'}] over lower-trust [${prevBrowser}] [${prevId}]`,
    );
  } else if (
    canPromoteOverPrimary &&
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
  return true;
}

function promoteAllowlistedPendingExtensions() {
  if (ALLOWED_EXT_IDS.size === 0) return 0;
  let promoted = 0;
  for (const entry of [...clients.values()]) {
    if (!entry || entry.conn.closed || entry.authState !== 'pending_approval') continue;
    if (!entry.extId || !ALLOWED_EXT_IDS.has(entry.extId)) continue;
    entry.authState = 'authenticated';
    clearEntryAuthTimer(entry);
    if (!integrateAuthenticatedHello(entry, entry.conn, entry.clientId)) continue;
    promoted++;
    log(`SECURITY(PAIRING): hot-promoted extension [${entry.browser}] [${entry.clientId || 'unknown'}] extId=${entry.extId}`);
    entry.conn.send(JSON.stringify({ type: 'welcome', bridge: buildBridgeSummaryForEntry(entry) }), { priority: 'control' });
  }
  if (promoted > 0) resolveConnectWaiters();
  return promoted;
}

const ws = createWsServer({
  host: HOST,
  port: WS_PORT,
  maxPayload: MAX_BODY_BYTES,
  allowOrigin(origin, req) {
    if ((HOST === '127.0.0.1' || HOST === 'localhost') && !isLocalHostHeader(req.headers.host)) {
      return false;
    }
    let wsAuthed = AUTH_MODE === 'none' || !AUTH_TOKEN;
    if (AUTH_MODE !== 'none' && AUTH_TOKEN) {
      let provided = '';
      const auth = String(req.headers.authorization || '').trim();
      if (/^bearer\s+/i.test(auth)) {
        provided = auth.replace(/^bearer\s+/i, '').trim();
      } else if (req.headers['x-bridge-token']) {
        provided = String(req.headers['x-bridge-token']).trim();
      } else {
        try {
          const reqUrl = new URL(req.url || '/', `http://${HOST}:${WS_PORT}`);
          if (reqUrl.searchParams.has('token')) {
            if (!ALLOW_QUERY_TOKEN) return false;
            provided = String(reqUrl.searchParams.get('token') || '').trim();
          }
        } catch {
          return false;
        }
      }
      if (provided) {
        if (!timingSafeTokenEqual(provided, AUTH_TOKEN)) return false;
        wsAuthed = true;
      }
    }
    req._wsAuthed = wsAuthed;
    req._wsOrigin = typeof origin === 'string' ? origin.trim().toLowerCase() : '';
    req._wsClientIdHeader = String(req.headers['x-bridge-client-id'] || '').trim();
    if (isAllowedExtensionOrigin(origin)) return true;
    return ALLOW_TEST_ORIGIN && !origin;
  },
  onConnection(conn, req) {
    const now = Date.now();
    const originNorm = req._wsOrigin || String(req.headers.origin || '').trim().toLowerCase();
    const extId = extractExtensionId(originNorm);
    const wsAuthed = !!req._wsAuthed;
    if (extId && TOFU_ALLOW_EXT && ALLOWED_EXT_IDS.size === 0 && (AUTH_MODE !== 'strict' || wsAuthed)) {
      pinExtensionIdOnFirstUse(extId);
    }
    const isAllowlisted = !!(extId && ALLOWED_EXT_IDS.has(extId));
    const initialAuthenticated =
      AUTH_MODE === 'none' ||
      !AUTH_TOKEN ||
      wsAuthed ||
      (AUTH_MODE === 'dual' && (isAllowlisted || COMPAT_OPEN_DUAL || (ALLOW_TEST_ORIGIN && !originNorm)));

    const entry = {
      conn,
      info: { connectedAt: now },
      clientId: null,
      browser: 'unknown',
      origin: originNorm,
      extId,
      wsAuthed,
      authState: initialAuthenticated ? 'authenticated' : 'pre_auth',
      authNonce: randomBytes(16).toString('hex'),
      authTimer: null,
      expectedClientIdHeader: req._wsClientIdHeader || '',
      connectedAt: now,
      lastSeen: now,
      standbyLogged: false,
      pingTimer: null,
      pendingCount: 0,
      pendingIds: new Set(),
    };
    clients.set(conn, entry);
    log('extension connected from', req.socket.remoteAddress, req.headers.origin || '(no-origin)', `state=${entry.authState}`);

    // 下发首帧随机挑战，支持浏览器扩展以 HMAC-SHA256(token, nonce) 完成零 URL 泄露鉴权
    conn.send(JSON.stringify({ type: 'auth.challenge', nonce: entry.authNonce, protocol: 2, authMode: AUTH_MODE }), { priority: 'control' });

    if (entry.authState === 'pre_auth') {
      entry.authTimer = setTimeout(() => {
        entry.authTimer = null;
        if (!clients.has(conn) || entry.authState !== 'pre_auth') return;
        log(`SECURITY: closing unauthenticated pre_auth WS after ${AUTH_CHALLENGE_TIMEOUT_MS}ms (${entry.origin || 'no-origin'})`);
        clients.delete(conn);
        try {
          conn.close(4001, 'authentication timeout');
        } catch {
          /* ignore */
        }
      }, AUTH_CHALLENGE_TIMEOUT_MS);
      entry.authTimer.unref?.();
    } else {
      const curPrimary = pickPrimary();
      if (!curPrimary || curPrimary === entry) {
        primary = entry;
      } else {
        // 不粗暴踢掉健康的主连接；轻探主连接并挂 5s 超时，若主连接实际半开已死则秒级切备
        probeEntry(curPrimary, 'probe');
      }
      resolveConnectWaiters();
    }

    conn.onMessage((text) => {
      entry.lastSeen = Date.now();
      clearEntryPingTimer(entry);
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        clearEntryAuthTimer(entry);
        const claimedClientId = msg.clientId ? String(msg.clientId).trim() : null;
        if (entry.expectedClientIdHeader && entry.expectedClientIdHeader !== claimedClientId) {
          log(`SECURITY: rejected hello with mismatched x-bridge-client-id (${entry.expectedClientIdHeader} vs ${claimedClientId || '(missing)'})`);
          clearEntryPingTimer(entry);
          clients.delete(conn);
          if (primary && primary.conn === conn) primary = pickPrimary();
          try {
            if (typeof conn.terminate === 'function') conn.terminate();
            else conn.close(4003, 'mismatched clientId header');
          } catch {}
          return;
        }

        if (AUTH_MODE !== 'none' && AUTH_TOKEN && typeof msg.authProof === 'string' && msg.authProof.trim()) {
          if (!verifyWsAuthProof(entry.authNonce, msg.authProof)) {
            log(`SECURITY: rejected hello with invalid HMAC authProof from ${entry.origin || '(none)'}`);
            clearEntryPingTimer(entry);
            clients.delete(conn);
            if (primary && primary.conn === conn) primary = pickPrimary();
            try {
              conn.close(4001, 'invalid auth proof');
            } catch {}
            return;
          }
          entry.wsAuthed = true;
          entry.authState = 'authenticated';
          if (entry.extId && TOFU_ALLOW_EXT && ALLOWED_EXT_IDS.size === 0) {
            pinExtensionIdOnFirstUse(entry.extId);
          }
        }

        if (entry.authState !== 'authenticated') {
          if (AUTH_MODE === 'strict') {
            log(`SECURITY: rejected unauthenticated hello in strict mode from ${entry.origin || '(none)'}`);
            clearEntryPingTimer(entry);
            clients.delete(conn);
            try {
              conn.close(4001, 'authentication required');
            } catch {}
            return;
          }
          const allowlistedNow = !!(entry.extId && ALLOWED_EXT_IDS.has(entry.extId));
          if (allowlistedNow || COMPAT_OPEN_DUAL) {
            entry.authState = 'authenticated';
          } else {
            entry.authState = 'pending_approval';
            entry.info = { ...entry.info, ...msg, connectedAt: entry.connectedAt };
            entry.clientId = claimedClientId;
            entry.browser = detectBrowserFromUa(msg.ua);
            enforcePendingApprovalCap();
            log(
              `SECURITY(PAIRING): extension [${entry.browser}] [${claimedClientId || 'unknown'}] extId=${entry.extId || 'none'} parked in pending_approval`,
            );
            conn.send(JSON.stringify({ type: 'welcome', bridge: buildBridgeSummaryForEntry(entry) }), { priority: 'control' });
            return;
          }
        }

        entry.info = { ...entry.info, ...msg, connectedAt: entry.connectedAt };
        entry.clientId = claimedClientId;
        entry.browser = detectBrowserFromUa(msg.ua);
        entry.autoTabGroup = !!msg.autoTabGroup;

        if (!integrateAuthenticatedHello(entry, conn, claimedClientId)) return;

        log('hello: ext', msg.version, `[${entry.browser}]`, msg.clientId ? `[${msg.clientId}]` : '', '|', String(msg.ua || '').slice(0, 50));
        conn.send(JSON.stringify({ type: 'welcome', bridge: buildBridgeSummaryForEntry(entry) }), { priority: 'control' });
        resolveConnectWaiters();
        return;
      }

      if (msg.type === 'ping') {
        conn.send(JSON.stringify({ type: 'pong', t: Date.now(), bridge: buildBridgeSummaryForEntry(entry) }), { priority: 'control' });
        return;
      }
      if (msg.type === 'status.sync') {
        conn.send(JSON.stringify({ type: 'status', t: Date.now(), bridge: buildBridgeSummaryForEntry(entry) }), { priority: 'control' });
        return;
      }
      if (msg.type === 'pong') return;

      // 严禁未鉴权 / 隔离配对态连接触发租约清理或兑现任何 RPC
      if (entry.authState !== 'authenticated') return;

      if (msg.type === 'config.update') {
        if (msg.autoTabGroup !== undefined) {
          entry.autoTabGroup = !!msg.autoTabGroup;
        }
        return;
      }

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
      if (p.conn !== conn) {
        log(
          `SECURITY: rejected cross-connection RPC response for id=${msg.id} from [${entry.clientId || 'unknown'}] (expected [${p.entry?.clientId || 'unknown'}])`,
        );
        return;
      }
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (p.entry) {
        p.entry.pendingIds?.delete(msg.id);
        if (p.entry.pendingCount > 0) p.entry.pendingCount--;
      }
      if (msg.ok) p.resolve(msg.result);
      else {
        rpcErrorCount++;
        const err = new Error(msg.error || 'extension error');
        if (msg.errorCode) err.code = msg.errorCode;
        if (msg.errorData) err.details = msg.errorData;
        p.reject(err);
      }
    });

    if (typeof conn.onOversized === 'function') {
      conn.onOversized(({ length, headText }) => {
        const m = typeof headText === 'string' ? headText.match(/"id"\s*:\s*(?:"([^"]+)"|(\d+))/) : null;
        const rpcId = m ? (m[1] != null ? m[1] : Number(m[2])) : null;
        log(`ws oversized payload skipped (${length} B, rpcId=${rpcId ?? 'unknown'})`, entry.clientId || 'unknown');
        if (rpcId != null && pending.has(rpcId)) {
          const p = pending.get(rpcId);
          if (p && p.conn === conn) {
            clearTimeout(p.timer);
            pending.delete(rpcId);
            if (p.entry) {
              p.entry.pendingIds?.delete(rpcId);
              if (p.entry.pendingCount > 0) p.entry.pendingCount--;
            }
            rpcErrorCount++;
            p.reject(
              new HttpError(
                413,
                `扩展响应体超过上限 (${(length / 1024 / 1024).toFixed(1)} MB > ${(MAX_BODY_BYTES / 1024 / 1024).toFixed(0)} MB)，已拒绝单条 RPC（WS 连接保持存活）`,
                'PAYLOAD_TOO_LARGE',
              ),
            );
          }
        }
      });
    }

    conn.onClose(() => {
      clearEntryAuthTimer(entry);
      clearEntryPingTimer(entry);
      const existed = clients.delete(conn);
      if (existed) {
        log('extension disconnected', entry.clientId ? `[${entry.clientId}]` : '');
      }
      failPendingForConn(conn, '扩展连接已断开', entry);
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

const REQ_ID_PREFIX = `req_${randomUUID().slice(0, 6)}`;
let reqIdSeq = 0;

const json = (res, code, body, pretty = false, extraHeaders = null) => {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const buf = Buffer.from(pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body), 'utf8');
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'keep-alive': 'timeout=65',
  };
  if (extraHeaders) {
    for (const k in extraHeaders) headers[k] = extraHeaders[k];
  }
  res.writeHead(code, headers);
  res.end(buf);
};

function makeRequestId() {
  return `${REQ_ID_PREFIX}_${(++reqIdSeq).toString(36)}`;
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

const ERROR_METADATA_BY_CODE = {
  TAB_DISCARDED: {
    retryable: true,
    hint: 'Pass wake: true (or --wake) to reload the discarded tab before retrying.',
  },
  TAB_FROZEN: {
    retryable: true,
    hint: 'Retry the operation; frozen tabs auto-wake losslessly on retry.',
  },
  TAB_NOT_ACTIVE: {
    retryable: true,
    hint: 'Activate the tab first or omit autoFocus: false.',
  },
  TAB_LOCKED: {
    retryable: true,
    hint: 'Wait for the holding agent to release the tab lease, or pass force: true if safe.',
  },
  NOT_VISIBLE: {
    retryable: true,
    hint: 'Scroll the target into the viewport or wait until it becomes visible.',
  },
  ELEMENT_NOT_FOUND: {
    retryable: true,
    hint: 'Run snapshot to inspect current selectors/refs or increase autoWaitMs.',
  },
  INVALID_PATTERN: {
    retryable: false,
    hint: 'Fix the URL glob/regex pattern or set patternType explicitly.',
  },
  UNSUPPORTED_URL_SCHEME: {
    retryable: false,
    hint: 'Use an http:// or https:// URL.',
  },
  UNAUTHORIZED: {
    retryable: false,
    hint: 'Provide a valid Bearer or X-Bridge-Token matching ~/.agent-edge-bridge/token.',
  },
  FORBIDDEN: {
    retryable: false,
    hint: 'Verify path confinement, Origin/Host headers, and allowed-extensions.json.',
  },
  FORBIDDEN_ORIGIN: {
    retryable: false,
    hint: 'Verify extension Origin and allowed-extensions.json allowlist.',
  },
  FORBIDDEN_HOST: {
    retryable: false,
    hint: 'Connect only via localhost / 127.0.0.1.',
  },
  EXTENSION_OFFLINE: {
    retryable: true,
    hint: 'Ensure Edge/Chrome is open with the Agent Edge Bridge extension connected, or pass waitConnectMs.',
  },
  RPC_QUEUE_FULL: {
    retryable: true,
    hint: 'Too many concurrent RPCs on this browser connection; retry shortly or close stalled tabs.',
  },
  PAYLOAD_TOO_LARGE: {
    retryable: false,
    hint: 'Reduce maxChars or narrow selector/filter so the RPC response stays below 32MB.',
  },
  ELEMENT_DISABLED: {
    retryable: false,
    hint: 'Wait until the target control becomes enabled before clicking.',
  },
  QUOTA_EXCEEDED: {
    retryable: false,
    hint: 'Reduce stored value size or clear unused storage keys.',
  },
  NAVIGATION_ERROR: {
    retryable: false,
    hint: 'Verify the destination URL is reachable and uses an allowed http/https scheme.',
  },
  RPC_TIMEOUT: {
    retryable: true,
    hint: 'Increase timeoutMs or inspect /trace; if the page is stuck in an infinite JS loop, close and recreate the tab.',
  },
  BAD_REQUEST: {
    retryable: false,
    hint: 'Check required RPC parameters and types.',
  },
  TAB_NOT_FOUND: {
    retryable: false,
    hint: 'The specified tabId does not exist or was closed. Run tabs list to get a valid tabId.',
  },
  UNSUPPORTED_PAGE: {
    retryable: false,
    hint: 'Navigate the tab to a regular http:// or https:// page before running DOM or page.fetch operations.',
  },
};

function v2Err(res, status, requestId, errOrMsg, codeOverride = '') {
  const isObj = typeof errOrMsg === 'object' && errOrMsg !== null;
  const message = typeof errOrMsg === 'string' ? errOrMsg : String((errOrMsg && errOrMsg.message) || errOrMsg);
  const code = codeOverride || mapV2ErrorCode(status, isObj ? errOrMsg : null);
  const meta = ERROR_METADATA_BY_CODE[code] || null;
  const retryable = isObj && typeof errOrMsg.retryable === 'boolean'
    ? errOrMsg.retryable
    : meta ? meta.retryable : status >= 500 && status !== 501;
  const hint = isObj && typeof errOrMsg.hint === 'string' && errOrMsg.hint
    ? errOrMsg.hint
    : meta?.hint || '';
  const details = isObj && errOrMsg.details !== undefined ? errOrMsg.details : undefined;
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
        retryable,
        ...(hint ? { hint } : {}),
        ...(details !== undefined ? { details } : {}),
      },
    },
    false,
    { 'x-bridge-api-version': 'v2', 'x-request-id': requestId },
  );
}

function inferRpcErrorStatusAndCode(err) {
  const msg = String((err && err.message) || err || '');
  let status = err instanceof HttpError ? err.status : 500;
  let code = err?.code || '';
  if (!(err instanceof HttpError)) {
    if (/^INVALID_PATTERN\b/i.test(msg)) {
      status = 400;
      code = 'INVALID_PATTERN';
    } else if (/^UNSUPPORTED_URL_SCHEME\b/i.test(msg)) {
      status = 400;
      code = 'UNSUPPORTED_URL_SCHEME';
    } else if (/^BAD_REQUEST\b/i.test(msg)) {
      status = 400;
      code = 'BAD_REQUEST';
    } else if (/^PAYLOAD_TOO_LARGE\b/i.test(msg)) {
      status = 413;
      code = 'PAYLOAD_TOO_LARGE';
    } else if (/^ELEMENT_DISABLED\b/i.test(msg)) {
      status = 400;
      code = 'ELEMENT_DISABLED';
    } else if (/^QUOTA_EXCEEDED\b/i.test(msg)) {
      status = 400;
      code = 'QUOTA_EXCEEDED';
    } else if (/^NAVIGATION_ERROR\b/i.test(msg)) {
      status = 400;
      code = 'NAVIGATION_ERROR';
    } else if (/^NOT_VISIBLE\b/i.test(msg)) {
      status = 400;
      code = 'NOT_VISIBLE';
    } else if (/^TAB_NOT_ACTIVE\b/i.test(msg)) {
      status = 409;
      code = 'TAB_NOT_ACTIVE';
    } else if (/^TAB_DISCARDED\b/i.test(msg)) {
      // 保留 HTTP 500 兼容既有 selftest/调用方断言，同时补齐标准错误码与提示
      code = 'TAB_DISCARDED';
    } else if (/^TAB_FROZEN\b/i.test(msg)) {
      code = 'TAB_FROZEN';
    } else if (/RPC 超时|timed?\s*out/i.test(msg)) {
      code = 'RPC_TIMEOUT';
    } else if (/找不到元素|找不到文件输入框|找不到可点击元素|找不到 drag 元素|找不到元素句柄/i.test(msg)) {
      code = 'ELEMENT_NOT_FOUND';
    } else if (/No tab with id:/i.test(msg)) {
      status = 404;
      code = 'TAB_NOT_FOUND';
    } else if (/Cannot access contents of url|cannot be scripted|extensions gallery cannot be scripted|Cannot access a chrome:\/\/ URL/i.test(msg)) {
      status = 400;
      code = 'UNSUPPORTED_PAGE';
    }
  } else if (!code) {
    code = mapV2ErrorCode(status, err);
  }
  const meta = ERROR_METADATA_BY_CODE[code] || null;
  const retryable = typeof err?.retryable === 'boolean'
    ? err.retryable
    : meta ? meta.retryable : status >= 500 && status !== 501;
  const hint = typeof err?.hint === 'string' && err.hint ? err.hint : meta?.hint || '';
  return { status, code, message: msg, retryable, hint };
}

class HttpError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    if (code) this.code = code;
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

function isDirSelfSymlinkRedirected(dirPath) {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) return true;
  const realDir = normalizePathForCompare(realpathSync(dirPath));
  const expectedViaRealParent = normalizePathForCompare(resolve(realpathSync(dirname(dirPath)), basename(dirPath)));
  return realDir !== expectedViaRealParent;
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
  if (isDirSelfSymlinkRedirected(destDir)) {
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
  safeMoveFileSync(src, destPath);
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
  if (capturedAudioFiles.size > MAX_CAPTURED_RECORDS) {
    const oldestKey = capturedAudioFiles.keys().next().value;
    if (oldestKey !== undefined) capturedAudioFiles.delete(oldestKey);
  }
  return true;
}

let ffmpegAvailablePromise = null;

function runChildAsync(cmd, args, timeoutMs = 60_000) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolvePromise({ ok: false, status: null, error });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolvePromise({ ok: false, status: null, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ok: false, status: null, error });
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, status: code, error: null });
    });
  });
}

function checkFfmpegAvailable() {
  if (!ffmpegAvailablePromise) {
    ffmpegAvailablePromise = runChildAsync('ffmpeg', ['-version'], 3000).then((r) => {
      if (!r.ok) ffmpegAvailablePromise = null;
      return r.ok;
    });
  }
  return ffmpegAvailablePromise;
}

async function tryRemuxCapturedAudio(res) {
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
  const hasFfmpeg = await checkFfmpegAvailable();
  if (!hasFfmpeg) {
    res.remuxed = false;
    res.remuxNote = '本机未检测到 ffmpeg，已保留原生拼装流文件（零依赖降级）';
    return;
  }
  const dir = dirname(srcPath);
  const dotIdx = basename(srcPath).lastIndexOf('.');
  const stem = dotIdx > 0 ? basename(srcPath).slice(0, dotIdx) : basename(srcPath);
  const normSrc = normalizePathForCompare(srcPath);
  let outPath = resolve(dir, `${stem}.${fmt}`);
  if (normalizePathForCompare(outPath) === normSrc) {
    outPath = resolve(dir, `${stem}-remux.${fmt}`);
  }
  let n = 1;
  while (existsSync(outPath) || normalizePathForCompare(outPath) === normSrc) {
    outPath = resolve(dir, `${stem}-remux-${n}.${fmt}`);
    n++;
  }
  const srcExt = dotIdx > 0 ? basename(srcPath).slice(dotIdx + 1).toLowerCase() : '';
  const needsAacTranscode = fmt !== 'mp3' && /^(wav|pcm|flac|ogg|oga|opus|webm|aif|aiff)$/i.test(srcExt);
  const faststartArgs = fmt === 'mp4' ? ['-movflags', '+faststart'] : [];
  const primaryArgs =
    fmt === 'mp3'
      ? ['-y', '-i', srcPath, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outPath]
      : needsAacTranscode
        ? ['-y', '-i', srcPath, '-vn', '-c:a', 'aac', '-b:a', '192k', ...faststartArgs, outPath]
        : ['-y', '-i', srcPath, '-c', 'copy', ...faststartArgs, outPath];
  let run = await runChildAsync('ffmpeg', primaryArgs, 60_000);
  if ((!run.ok || !existsSync(outPath)) && fmt !== 'mp3' && !needsAacTranscode && !run.timedOut) {
    try {
      if (existsSync(outPath) && normalizePathForCompare(outPath) !== normSrc) unlinkSync(outPath);
    } catch {
      /* ignore partial cleanup error */
    }
    const fallbackArgs = ['-y', '-i', srcPath, '-vn', '-c:a', 'aac', '-b:a', '192k', ...faststartArgs, outPath];
    run = await runChildAsync('ffmpeg', fallbackArgs, 60_000);
  }
  if (!run.ok || !existsSync(outPath)) {
    try {
      if (existsSync(outPath) && normalizePathForCompare(outPath) !== normSrc) unlinkSync(outPath);
    } catch {
      /* ignore partial cleanup error */
    }
    res.remuxed = false;
    res.remuxNote = run.timedOut ? 'ffmpeg 转封超时，已保留原生音频文件' : 'ffmpeg 转封失败，已保留原生音频文件';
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
  if (isDirSelfSymlinkRedirected(destDir)) {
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
  safeMoveFileSync(src, destPath);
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
  if (capturedDownloadFiles.size > MAX_CAPTURED_RECORDS) {
    const oldestKey = capturedDownloadFiles.keys().next().value;
    if (oldestKey !== undefined) capturedDownloadFiles.delete(oldestKey);
  }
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
      try {
        if (isDirSelfSymlinkRedirected(DOWNLOAD_DIR)) {
          throw new HttpError(403, '拒绝访问：agent_edge_downloads 目录不能为符号链接');
        }
        const realDlDir = normalizePathForCompare(realpathSync(DOWNLOAD_DIR));
        const realParent = normalizePathForCompare(realpathSync(parentDir));
        if (realParent !== realDlDir) {
          throw new HttpError(403, '拒绝访问：agent_edge_downloads 目录存在符号链接重定向');
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(403, `拒绝访问：无法校验下载目录 (${rawPath})`);
      }
    }
  } else if (inCapturedRegistry) {
    if (existsSync(parentDir)) {
      try {
        if (isDirSelfSymlinkRedirected(parentDir)) {
          throw new HttpError(403, '拒绝访问：自定义 agent_edge_downloads 目录存在符号链接重定向');
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(403, `拒绝访问：无法校验下载目录 (${rawPath})`);
      }
    }
  } else {
    throw new HttpError(403, `拒绝访问：目标路径不在 agent_edge_downloads 目录内 (${rawPath})`);
  }

  let st = null;
  try {
    st = lstatSync(candidate);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new HttpError(403, `拒绝访问：无法校验目标文件 (${rawPath})`);
    }
  }
  if (st) {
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
      if (isDirSelfSymlinkRedirected(parentDir)) {
        throw new HttpError(403, `拒绝访问：音频目录不能为符号链接 (${rawPath})`);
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
  return null;
}

function pruneExpiredLeases(now = Date.now()) {
  for (const [key, lease] of tabLeases) {
    if (!(lease.expiresAt > now)) tabLeases.delete(key);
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
    ...(lease.groupId != null ? { groupId: lease.groupId } : {}),
    ...(lease.groupTitle ? { groupTitle: lease.groupTitle } : {}),
    ...(lease.groupColor ? { groupColor: lease.groupColor } : {}),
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
    const matchesClient = scopeCid ? !lease.clientId || lease.clientId === scopeCid : !lease.clientId;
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

function hasForeignActiveLeaseForClient(agentId, clientId = '') {
  if (!tabLeases.size) return false;
  const now = Date.now();
  const scopeCid = String(clientId || '').trim();
  for (const [key, lease] of tabLeases) {
    if (!(lease.expiresAt > now)) {
      tabLeases.delete(key);
      continue;
    }
    const matchesClient = !scopeCid || !lease.clientId || lease.clientId === scopeCid;
    if (matchesClient && (!agentId || lease.agentId !== agentId)) return true;
  }
  return false;
}

function enqueueTabOp(tabId, fn, clientId = '') {
  let qKey = '';
  if (tabId === 'active' || tabId === '--active') {
    qKey = `${String(clientId || '').trim() || 'default'}:active`;
  } else {
    const id = Number(tabId);
    if (!Number.isFinite(id) || id <= 0) return fn();
    qKey = makeLeaseKey(clientId || 'default', id);
  }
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
  if (!(lease.expiresAt > now)) {
    tabLeases.delete(lease.leaseKey || makeLeaseKey(lease.clientId, id));
    return;
  }
  if (agentId && lease.agentId === agentId) {
    lease.expiresAt = now + lease.ttlMs;
    return;
  }
  if (params && params.allowSharedRead === true && SHARED_READ_METHODS.has(method)) {
    if (params.wake === true) {
      throw new HttpError(409, `Tab ${id} 已被 agent "${lease.agentId}" 独占锁定（只读共享访问不允许 wake=true reload）`, 'TAB_LOCKED');
    }
    if (method === 'page.fetch') {
      const httpMethod = String(params.method || 'GET').trim().toUpperCase();
      if ((httpMethod !== 'GET' && httpMethod !== 'HEAD') || (params.body !== undefined && params.body !== null)) {
        throw new HttpError(
          409,
          `Tab ${id} 已被 agent "${lease.agentId}" 独占锁定（allowSharedRead 仅允许 page.fetch 的无 body GET/HEAD 只读请求，拒绝 ${httpMethod}）`,
          'TAB_LOCKED',
        );
      }
    }
    return;
  }
  const remSec = Math.max(1, Math.round((lease.expiresAt - now) / 1000));
  throw new HttpError(
    409,
    `Tab ${id} 已被 agent "${lease.agentId}" 独占锁定（当前请求 agent="${agentId || 'anonymous'}"，剩余 ${remSec}s）；请操作自己的 tabId 或先释放租约`,
  );
}

async function resolveActiveTabForLease({ waitConnectMs = 0, clientId = '', browser = '', effAgent = '', effLeaseCid = '', method = '', params = {} } = {}) {
  // 优先调用扩展侧 tab.resolveActive（直接走 chrome.tabs.query({ active: true, lastFocusedWindow: true })），保证与扩展 100% 同源
  const direct = await rpc('tab.resolveActive', {}, 5_000, waitConnectMs, clientId, browser).catch(() => null);
  const directId = direct && typeof direct === 'object' ? Number(direct.tabId) : NaN;
  if (Number.isInteger(directId) && directId > 0) {
    return directId;
  }
  // 兼容旧版或测试用假扩展：回退到 tabs.list
  const tabs = await rpc('tabs.list', {}, 10_000, waitConnectMs, clientId, browser);
  if (!Array.isArray(tabs) || !tabs.length) return null;
  const focused = tabs.find((t) => t && t.active && (t.lastFocusedWindow === true || t.windowFocused === true));
  if (focused && Number.isInteger(Number(focused.id)) && Number(focused.id) > 0) {
    return Number(focused.id);
  }
  const actives = tabs.filter((t) => t && t.active && Number.isInteger(Number(t.id)) && Number(t.id) > 0);
  if (actives.length === 1) return Number(actives[0].id);
  if (actives.length > 1) {
    // 多窗口多个 active 且扩展未提供 lastFocusedWindow 标识时，逐一校验租约（fail-closed，防止绕过他人窗口独占锁）
    for (const t of actives) {
      assertTabAccess(Number(t.id), effAgent, method, params, effLeaseCid);
    }
    return Number(actives[actives.length - 1].id);
  }
  const fallback = tabs[0];
  return fallback && Number.isInteger(Number(fallback.id)) && Number(fallback.id) > 0 ? Number(fallback.id) : null;
}

async function handleBridgeRpc(method, params = {}, { timeoutMs = 60_000, waitConnectMs = 0, clientId = '', browser = '', agentId = '' } = {}) {
  if (method === 'file.upload') {
    const files = params?.files;
    if (!Array.isArray(files) || !files.length) {
      throw new HttpError(400, 'file.upload 需要非空 files[] 路径数组', 'BAD_REQUEST');
    }
    for (const rawPath of files) {
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new HttpError(400, `file.upload 包含非法文件路径: ${String(rawPath)}`, 'BAD_REQUEST');
      }
      let st;
      try {
        st = statSync(rawPath);
      } catch {
        throw new HttpError(400, `file.upload 文件不存在: ${rawPath}`, 'BAD_REQUEST');
      }
      if (!st.isFile()) {
        throw new HttpError(400, `file.upload 路径不是常规文件（不能上传目录）: ${rawPath}`, 'BAD_REQUEST');
      }
    }
  }

  if (method === 'download.start') {
    const rawUrl = String(params.url || '').trim();
    if (!rawUrl) {
      throw new HttpError(400, 'download.start 需要提供 url', 'BAD_REQUEST');
    }
    let schemeOk = false;
    if (/^(?:blob|data):/i.test(rawUrl)) {
      schemeOk = true;
    } else {
      try {
        const parsed = new URL(rawUrl);
        schemeOk = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        schemeOk = false;
      }
    }
    if (!schemeOk) {
      throw new HttpError(
        400,
        `download.start 不支持该 URL 协议（仅允许 http/https/blob/data）: ${rawUrl.slice(0, 80)}`,
        'UNSUPPORTED_URL_SCHEME',
      );
    }
  }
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
    const parsedTtl = Number(params.ttlMs);
    const ttlMs = Math.max(
      1000,
      Math.min(MAX_LEASE_TTL_MS, Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : DEFAULT_LEASE_TTL_MS),
    );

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
      const resolvedId = await resolveActiveTabForLease({
        waitConnectMs,
        clientId,
        browser,
        effAgent: owner,
        effLeaseCid: effClientId,
        method: 'tab.claim',
        params,
      });
      if (!resolvedId) throw new Error('浏览器当前没有任何标签页');
      tabId = resolvedId;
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

    if (existing && existing.leaseKey && existing.leaseKey !== leaseKey) {
      tabLeases.delete(existing.leaseKey);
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
    rpc('tab.keepAwake', { tabId, keepAwake: true }, 3000, 0, effClientId || clientId, effClientId ? '' : browser).catch(() => {});
    const shouldGroup =
      params.group === true ||
      (params.group !== false && (AUTO_TAB_GROUP || !!targetEntry?.autoTabGroup));
    let groupInfo = null;
    if (shouldGroup) {
      try {
        const gRes = await rpc(
          'tab.group',
          {
            tabId,
            ...(params.groupTitle ? { title: String(params.groupTitle) } : {}),
            ...(lease.label ? { label: lease.label } : {}),
            agentId: owner,
            ...(params.groupColor ? { color: String(params.groupColor) } : {}),
            ...(params.collapsed !== undefined ? { collapsed: !!params.collapsed } : {}),
            reuseByTitle: params.reuseByTitle !== false,
          },
          5000,
          0,
          effClientId || clientId,
          effClientId ? '' : browser,
        );
        if (gRes && gRes.grouped && gRes.groupId != null) {
          if (tabLeases.get(leaseKey) === lease) {
            lease.groupId = gRes.groupId;
            if (gRes.title) lease.groupTitle = gRes.title;
            if (gRes.color) lease.groupColor = gRes.color;
          }
          groupInfo = {
            groupId: gRes.groupId,
            ...(gRes.title ? { title: gRes.title } : {}),
            ...(gRes.color ? { color: gRes.color } : {}),
            reused: !!gRes.reused,
          };
        }
      } catch {
        /* tab grouping is best-effort; never fail claim */
      }
    }
    return {
      claimed: true,
      created,
      tabId,
      leaseKey,
      ...(createdUrl ? { url: createdUrl } : {}),
      ...(groupInfo ? { group: groupInfo } : {}),
      lease: formatLease(lease, now),
    };
  }

  if (method === 'tab.renew') {
    const now = Date.now();
    pruneExpiredLeases(now);
    const owner = String(params.agentId || agentId || '').trim();
    let rawTabId = params.tabId;
    if (rawTabId === 'active' || rawTabId === '--active') {
      const resolvedId = await resolveActiveTabForLease({
        waitConnectMs,
        clientId,
        browser,
        effAgent: owner,
        effLeaseCid: resolveLeaseClientId(targetSpec),
        method: 'tab.renew',
        params,
      });
      if (!resolvedId) throw new HttpError(404, '浏览器当前没有任何标签页');
      rawTabId = resolvedId;
    }
    const tabId = Number(rawTabId);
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
    const ungroupByClient = new Map(); // clientId -> tabId[]
    const recordReleased = (lease) => {
      released.push(lease.tabId);
      const cid = lease.clientId || '';
      if (!releasedByClient.has(cid)) releasedByClient.set(cid, []);
      releasedByClient.get(cid).push(lease.tabId);
      if (lease.groupId != null) {
        if (!ungroupByClient.has(cid)) ungroupByClient.set(cid, []);
        ungroupByClient.get(cid).push(lease.tabId);
      }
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
      let rawTabId = params.tabId;
      if (rawTabId === 'active' || rawTabId === '--active') {
        const resolvedId = await resolveActiveTabForLease({
          waitConnectMs,
          clientId,
          browser,
          effAgent: owner,
          effLeaseCid: effCid,
          method: 'tab.release',
          params,
        });
        if (!resolvedId) throw new HttpError(404, '浏览器当前没有任何标签页');
        rawTabId = resolvedId;
      }
      const tabId = Number(rawTabId);
      if (!Number.isFinite(tabId) || tabId <= 0) throw new HttpError(400, `无效 tabId: ${params.tabId}`);
      const releaseCid = resolveLeaseClientId(targetSpec) || effCid;
      const lease = findLeaseEntry(tabId, releaseCid);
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
      if (params.ungroup !== false && ungroupByClient.size > 0) {
        await Promise.all(
          [...ungroupByClient.entries()].map(([cid, ids]) =>
            rpc('tab.ungroup', { tabIds: ids }, 3000, 0, cid || clientId, cid ? '' : browser).catch(() => {}),
          ),
        );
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
      validateDownloadPath(filePath);
      let fileStat = null;
      try {
        fileStat = lstatSync(filePath);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          capturedDownloadFiles.delete(norm);
          notFound.push(filePath);
          continue;
        }
        throw err;
      }
      if (fileStat.isSymbolicLink()) {
        throw new HttpError(403, `拒绝访问：禁止清理符号链接 (${filePath})`);
      }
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
  if (!resolveTargetClient(targetSpec) && waitConnectMs > 0) {
    await waitForExtension(waitConnectMs, targetSpec);
  }
  const effLeaseCid = resolveLeaseClientId(targetSpec);
  if (method === 'tab.close') {
    const rawList = Array.isArray(params.tabIds)
      ? params.tabIds
      : params.tabId != null
        ? [params.tabId]
        : [];
    if (!rawList.length) {
      throw new HttpError(400, 'tab.close 需要提供 tabId 或 tabIds', 'BAD_REQUEST');
    }
    const ids = [];
    let hadActive = false;
    for (const raw of rawList) {
      if (raw === 'active' || raw === '--active') {
        hadActive = true;
        const resolvedId = await resolveActiveTabForLease({
          waitConnectMs,
          clientId,
          browser,
          effAgent,
          effLeaseCid,
          method,
          params,
        });
        if (!resolvedId) {
          if (hasForeignActiveLeaseForClient(effAgent, effLeaseCid)) {
            throw new HttpError(
              409,
              '存在其他 agent 的活跃标签页租约且无法确认 active 归属，拒绝通过 active 关闭标签页',
              'TAB_LOCKED',
            );
          }
          throw new HttpError(400, 'tab.close 无法解析 active 标签页', 'BAD_REQUEST');
        }
        ids.push(resolvedId);
      } else {
        const n = Number(raw);
        if (!Number.isInteger(n) || n <= 0) {
          throw new HttpError(400, `tab.close 包含非法 tabId: ${String(raw)}`, 'BAD_REQUEST');
        }
        ids.push(n);
      }
    }
    const uniqueIds = [...new Set(ids)];
    for (const id of uniqueIds) assertTabAccess(id, effAgent, method, params, effLeaseCid);
    const closeParams = hadActive
      ? Array.isArray(params.tabIds)
        ? { ...params, tabIds: uniqueIds }
        : { ...params, tabId: uniqueIds[0] }
      : params;
    const runClose = async () => {
      const curCid = resolveLeaseClientId(targetSpec);
      for (const id of uniqueIds) assertTabAccess(id, effAgent, method, closeParams, curCid);
      const res = await rpc(method, closeParams, timeoutMs, waitConnectMs, clientId, browser);
      for (const id of uniqueIds) {
        const lease = findLeaseEntry(id, curCid);
        if (lease) tabLeases.delete(lease.leaseKey || makeLeaseKey(lease.clientId, id));
      }
      return res;
    };
    if (uniqueIds.length === 1) {
      return await enqueueTabOp(uniqueIds[0], runClose, effLeaseCid);
    }
    // 多标签页关闭前等待各标签页在途串行任务收尾，避免并发竞态
    const tails = uniqueIds.map((id) => tabQueues.get(makeLeaseKey(effLeaseCid || 'default', id))).filter(Boolean);
    if (tails.length) await Promise.allSettled(tails);
    return await runClose();
  }

  if (method === 'tab.group' || method === 'tab.ungroup') {
    const rawList = Array.isArray(params.tabIds)
      ? params.tabIds
      : params.tabId != null
        ? [params.tabId]
        : [];
    if (!rawList.length) {
      throw new HttpError(400, `${method} 需要提供 tabId 或 tabIds`, 'BAD_REQUEST');
    }
    const ids = [];
    let hadActive = false;
    for (const raw of rawList) {
      if (raw === 'active' || raw === '--active') {
        hadActive = true;
        const resolvedId = await resolveActiveTabForLease({
          waitConnectMs,
          clientId,
          browser,
          effAgent,
          effLeaseCid,
          method,
          params,
        });
        if (!resolvedId) {
          throw new HttpError(400, `${method} 无法解析 active 标签页`, 'BAD_REQUEST');
        }
        ids.push(resolvedId);
      } else {
        const n = Number(raw);
        if (!Number.isInteger(n) || n <= 0) {
          throw new HttpError(400, `${method} 包含非法 tabId: ${String(raw)}`, 'BAD_REQUEST');
        }
        ids.push(n);
      }
    }
    const uniqueIds = [...new Set(ids)];
    for (const id of uniqueIds) assertTabAccess(id, effAgent, method, params, effLeaseCid);
    const nextParams = hadActive
      ? Array.isArray(params.tabIds)
        ? { ...params, tabIds: uniqueIds }
        : { ...params, tabId: uniqueIds[0] }
      : params;
    const runGroupOp = async () => {
      const curCid = resolveLeaseClientId(targetSpec);
      for (const id of uniqueIds) assertTabAccess(id, effAgent, method, nextParams, curCid);
      return await rpc(method, nextParams, timeoutMs, waitConnectMs, clientId, browser);
    };
    if (uniqueIds.length === 1) {
      return await enqueueTabOp(uniqueIds[0], runGroupOp, effLeaseCid);
    }
    const tails = uniqueIds.map((id) => tabQueues.get(makeLeaseKey(effLeaseCid || 'default', id))).filter(Boolean);
    if (tails.length) await Promise.allSettled(tails);
    return await runGroupOp();
  }

  let res;
  const effectiveMethodParams =
    method === 'recorder.start' && (!params || params.tabId === undefined)
      ? { ...(params || {}), tabId: 'active' }
      : params;
  if (effectiveMethodParams && effectiveMethodParams.tabId !== undefined) {
    let effectiveTabId = effectiveMethodParams.tabId;
    let effectiveParams = effectiveMethodParams;
    // 仅当目标为 'active' 且存在其他 agent 活跃租约时，解析真实 active tabId 防止绕过独占锁
    if ((effectiveTabId === 'active' || effectiveTabId === '--active') && hasForeignActiveLeaseForClient(effAgent, effLeaseCid)) {
      const resolvedId = await resolveActiveTabForLease({
        waitConnectMs,
        clientId,
        browser,
        effAgent,
        effLeaseCid,
        method,
        params,
      });
      if (resolvedId) {
        effectiveTabId = resolvedId;
        effectiveParams = { ...params, tabId: effectiveTabId };
      }
    }
    assertTabAccess(effectiveTabId, effAgent, method, effectiveParams, effLeaseCid);
    if (needsTabSerialization(method, effectiveParams)) {
      res = await enqueueTabOp(
        effectiveTabId,
        async () => {
          // 排队轮到本请求时二次校验租约（含 active 态 TOCTOU 重解析），防止等待期间被其他 agent 接管
          const curCid = resolveLeaseClientId(targetSpec);
          let runTabId = effectiveTabId;
          let runParams = effectiveParams;
          if ((runTabId === 'active' || runTabId === '--active') && hasForeignActiveLeaseForClient(effAgent, curCid)) {
            const resolvedId = await resolveActiveTabForLease({
              waitConnectMs,
              clientId,
              browser,
              effAgent,
              effLeaseCid: curCid,
              method,
              params: effectiveParams,
            });
            if (resolvedId) {
              runTabId = resolvedId;
              runParams = { ...effectiveParams, tabId: runTabId };
            }
          }
          assertTabAccess(runTabId, effAgent, method, runParams, curCid);
          return rpc(method, runParams, timeoutMs, waitConnectMs, clientId, browser);
        },
        effLeaseCid,
      );
    } else {
      res = await rpc(method, effectiveParams, timeoutMs, waitConnectMs, clientId, browser);
    }
  } else {
    res = await rpc(method, params, timeoutMs, waitConnectMs, clientId, browser);
  }

  if ((method === 'audio.capture' || method === 'capture_page_audio') && res && typeof res.filePath === 'string') {
    relocateCapturedAudioIfNeeded(res);
    const origNorm = normalizePathForCompare(res.filePath);
    if (!recordCapturedAudioFile(res)) {
      throw new Error(`下载文件路径异常（不在 agent_edge_audio 目录内）: ${res.filePath}`);
    }
    await tryRemuxCapturedAudio(res);
    if (res.remuxed && typeof res.filePath === 'string') {
      const newNorm = normalizePathForCompare(res.filePath);
      if (newNorm !== origNorm) capturedAudioFiles.delete(origNorm);
      recordCapturedAudioFile(res);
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

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const clHeader = req.headers['content-length'];
  if (clHeader !== undefined) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return Promise.reject(new HttpError(413, `request body too large (> ${maxBytes} bytes)`));
    }
  }
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onErr);
      req.removeListener('aborted', onAborted);
      if (err) rejectBody(err);
      else resolveBody(val);
    };
    const timer = setTimeout(() => {
      const err = new HttpError(408, `request body read timeout (${BODY_READ_TIMEOUT_MS}ms)`);
      done(err);
      try {
        req.destroy(err);
      } catch {
        /* ignore */
      }
    }, BODY_READ_TIMEOUT_MS);
    timer.unref?.();

    const onData = (c) => {
      total += c.length;
      if (total > maxBytes) {
        done(new HttpError(413, `request body too large (> ${maxBytes} bytes)`));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      if (chunks.length === 0) done(null, '');
      else if (chunks.length === 1) done(null, chunks[0].toString('utf8'));
      else done(null, Buffer.concat(chunks, total).toString('utf8'));
    };
    const onErr = (e) => done(e);
    const onAborted = () => done(new HttpError(408, 'request body aborted'));

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onErr);
    req.once('aborted', onAborted);
  });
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
  const pendingApproval = getPendingApprovalEntries();
  const now = Date.now();
  return {
    ok: true,
    name: 'agent-edge-bridge',
    version: VERSION,
    apiVersions: ['v1', 'v2'],
    authMode: AUTH_MODE,
    ...(AUTH_MODE === 'none' ? { legacyNoAuth: true } : {}),
    tokenEnabled: !!AUTH_TOKEN,
    tokenSource: TOKEN_SOURCE,
    wsPort: WS_PORT,
    httpPort: HTTP_PORT,
    extensionConnected: !!activePrimary,
    extensionCount: alive.length,
    pendingExtensionCount: pendingApproval.length,
    multiProfileDetected: alive.length > 1,
    preferredBrowser: PREFER_BROWSER,
    autoTabGroup: AUTO_TAB_GROUP,
    tofuAllowExt: TOFU_ALLOW_EXT,
    allowedExtensionCount: ALLOWED_EXT_IDS.size,
    allowExtFile: ALLOW_EXT_FILE,
    extension: activePrimary ? activePrimary.info : null,
    extensions: alive.map((e) => ({
      clientId: e.clientId || null,
      extId: e.extId || null,
      wsAuthed: !!e.wsAuthed,
      authState: e.authState,
      browser: e.browser || 'unknown',
      version: e.info?.version || null,
      autoTabGroup: !!e.autoTabGroup,
      isPrimary: !!activePrimary && e === activePrimary,
      lastSeenAgoSec: Math.round((now - e.lastSeen) / 1000),
      ua: e.info?.ua || null,
    })),
    pendingExtensions: pendingApproval.map((e) => ({
      clientId: e.clientId || null,
      extId: e.extId || null,
      browser: e.browser || 'unknown',
      version: e.info?.version || null,
      connectedAt: e.connectedAt,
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
    backpressureRejects: backpressureRejectCount,
    activeLeases: tabLeases.size,
    queuedTabs: tabQueues.size,
    memoryRssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  };
}

function buildTracePayload(url) {
  const rawLimit = Number(url.searchParams.get('limit'));
  const limit = Math.max(1, Math.min(MAX_TRACE_ENTRIES, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50));
  const onlyErrors = url.searchParams.get('onlyErrors') === '1' || url.searchParams.get('onlyErrors') === 'true';
  const methodFilter = String(url.searchParams.get('method') || '').trim().toLowerCase();
  const browserFilter = normalizeBrowser(url.searchParams.get('browser') || '');
  const clientFilter = String(url.searchParams.get('clientId') || '').trim();
  const shouldClear = url.searchParams.get('clear') === '1' || url.searchParams.get('clear') === 'true';

  let items = getRpcTraceSnapshot();
  if (onlyErrors) items = items.filter((it) => !it.ok);
  if (methodFilter) items = items.filter((it) => it.method.toLowerCase().includes(methodFilter));
  if (browserFilter) items = items.filter((it) => normalizeBrowser(it.browser) === browserFilter);
  if (clientFilter) items = items.filter((it) => it.clientId === clientFilter);

  const summary = computeTraceSummary(items);
  const sliced = items.slice(-limit);
  if (shouldClear) clearRpcTrace();

  return {
    ok: true,
    version: VERSION,
    totalBuffered: rpcTraceCount,
    summary,
    items: sliced,
  };
}

const V1_HEADERS = { 'x-bridge-api-version': 'v1', 'x-bridge-deprecation': V1_DEPRECATION_HEADER };
const EMPTY_SEARCH_PARAMS = { get: () => null };
const FAST_PATHS = new Set(['/', '/health', '/rpc', '/tabs', '/trace', '/allow-ext', '/shutdown', '/v2', '/v2/', '/v2/health', '/v2/rpc', '/v2/tabs', '/v2/trace', '/v2/allow-ext', '/v2/shutdown']);

const server = createServer({ keepAlive: true, keepAliveInitialDelay: 10_000, noDelay: true }, async (req, res) => {
  httpRequestCount++;
  const rawUrl = req.url || '/';
  let url;
  if (FAST_PATHS.has(rawUrl)) {
    url = { pathname: rawUrl, searchParams: EMPTY_SEARCH_PARAMS };
  } else {
    try {
      url = new URL(rawUrl, `http://${HOST}:${HTTP_PORT}`);
    } catch {
      return json(res, 400, { ok: false, error: 'bad url' });
    }
  }
  const isV2 = url.pathname === '/v2' || url.pathname.startsWith('/v2/');
  const requestId = isV2 ? makeRequestId() : '';
  const apiVer = isV2 ? 'v2' : 'v1';
  const v1Headers = V1_HEADERS;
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
      if (!isV2 && AUTH_MODE !== 'none' && AUTH_TOKEN && !checkTokenFromReq(req, url, 'v1')) {
        return json(
          res,
          200,
          {
            ok: true,
            name: 'agent-edge-bridge',
            version: VERSION,
            authMode: AUTH_MODE,
            authRequired: true,
            extensionConnected: !!pickPrimary(),
          },
          true,
          v1Headers,
        );
      }
      const payload = buildHealthPayload();
      return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
    }

    if (req.method === 'GET' && routePath === '/trace') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
      }
      const payload = buildTracePayload(url);
      return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
    }

    if ((req.method === 'GET' || req.method === 'POST') && routePath === '/allow-ext') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
      }
      if (req.method === 'GET') {
        const payload = {
          ok: true,
          path: ALLOW_EXT_FILE,
          tofu: TOFU_ALLOW_EXT,
          allowedIds: [...ALLOWED_EXT_IDS],
          connectedExtIds: getAliveEntries().map((e) => e.extId).filter(Boolean),
          pendingExtIds: getPendingApprovalEntries().map((e) => e.extId).filter(Boolean),
        };
        return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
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
        if (e instanceof HttpError) {
          return isV2 ? v2Err(res, e.status, requestId, e) : json(res, e.status, { ok: false, error: e.message }, false, v1Headers);
        }
        return isV2
          ? v2Err(res, 400, requestId, 'invalid json', 'BAD_REQUEST')
          : json(res, 400, { ok: false, error: 'invalid json', code: 'BAD_REQUEST', retryable: false });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return isV2
          ? v2Err(res, 400, requestId, 'request body must be a JSON object', 'BAD_REQUEST')
          : json(res, 400, { ok: false, error: 'request body must be a JSON object', code: 'BAD_REQUEST', retryable: false }, false, v1Headers);
      }
      const addIds = Array.isArray(body.add) ? [...body.add] : [];
      if (body.pinConnected) {
        for (const e of [...getAliveEntries(), ...getPendingApprovalEntries()]) {
          if (e.extId) addIds.push(e.extId);
        }
      }
      let saved;
      try {
        // 先以当前内存集合与文件并集为基准（除非显式 clear），保证 CLI --allow-ext 与文件同步
        if (!body.clear) {
          for (const id of ALLOWED_EXT_IDS) {
            if (!Array.isArray(body.remove) || !body.remove.includes(id)) addIds.push(id);
          }
        }
        saved = mutateAllowedExtensions(ALLOW_EXT_FILE, {
          add: addIds,
          remove: Array.isArray(body.remove) ? body.remove : [],
          clear: !!body.clear,
          ...(typeof body.tofu === 'boolean' ? { tofu: body.tofu } : {}),
        });
      } catch (err) {
        return isV2
          ? v2Err(res, 400, requestId, err.message || String(err), 'BAD_REQUEST')
          : json(res, 400, { ok: false, error: err.message || String(err), code: 'BAD_REQUEST', retryable: false });
      }
      ALLOWED_EXT_IDS.clear();
      for (const id of saved.allowedIds) ALLOWED_EXT_IDS.add(id);
      TOFU_ALLOW_EXT = !!saved.tofu;
      const evicted = evictDisallowedExtensions();
      const promoted = promoteAllowlistedPendingExtensions();
      const payload = {
        ok: true,
        path: saved.path,
        tofu: TOFU_ALLOW_EXT,
        allowedIds: [...ALLOWED_EXT_IDS],
        evicted,
        promoted,
        updatedAt: saved.updatedAt,
      };
      return isV2 ? v2Ok(res, requestId, payload, {}, true) : json(res, 200, payload, true, v1Headers);
    }

    if (req.method === 'GET' && routePath === '/tabs') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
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
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
      }
      const tabIdParam = url.searchParams.get('tabId');
      let tabId = tabIdParam === 'active' || tabIdParam === '--active' ? 'active' : Number(tabIdParam);
      if (tabId !== 'active' && (!Number.isInteger(tabId) || tabId <= 0)) {
        return isV2 ? v2Err(res, 400, requestId, 'valid tabId required', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'valid tabId required' });
      }
      const clientId = url.searchParams.get('clientId') || String(req.headers['x-bridge-client-id'] || '').trim();
      const browser = url.searchParams.get('browser') || String(req.headers['x-bridge-browser'] || '').trim();
      const agentId = String(url.searchParams.get('agentId') || req.headers['x-agent-id'] || '').trim();
      const effCid = resolveLeaseClientId({ clientId, browser });
      const format = url.searchParams.get('format') === 'jpeg' || url.searchParams.get('format') === 'jpg' ? 'jpeg' : 'png';
      const qualityRaw = url.searchParams.get('quality');
      const quality = qualityRaw ? Number(qualityRaw) : undefined;
      const fullPage = url.searchParams.get('fullPage') === '1' || url.searchParams.get('fullPage') === 'true';
      const clip = parseClipParam(url.searchParams.get('clip'));
      const autoFocus = url.searchParams.get('autoFocus') !== '0';
      const restoreFocus = url.searchParams.get('restoreFocus') !== '0';
      const shotStart = Date.now();
      let r;
      try {
        if (tabId === 'active' && hasForeignActiveLeaseForClient(agentId, effCid)) {
          const resolvedId = await resolveActiveTabForLease({
            waitConnectMs: 0,
            clientId,
            browser,
            effAgent: agentId,
            effLeaseCid: effCid,
            method: 'screenshot',
            params: {},
          });
          if (resolvedId) tabId = resolvedId;
        }
        assertTabAccess(tabId, agentId, 'screenshot', {}, effCid);

        r = await enqueueTabOp(
          tabId,
          async () => {
            const curCid = resolveLeaseClientId({ clientId, browser });
            let runTabId = tabId;
            if (runTabId === 'active' && hasForeignActiveLeaseForClient(agentId, curCid)) {
              const resolvedId = await resolveActiveTabForLease({
                waitConnectMs: 0,
                clientId,
                browser,
                effAgent: agentId,
                effLeaseCid: curCid,
                method: 'screenshot',
                params: {},
              });
              if (resolvedId) runTabId = resolvedId;
            }
            assertTabAccess(runTabId, agentId, 'screenshot', {}, curCid);
            return rpc(
              'screenshot',
              {
                tabId: runTabId,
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
            );
          },
          effCid,
        );
        if (!r || typeof r.data !== 'string') {
          throw new Error('screenshot returned empty image data');
        }
      } catch (err) {
        const resolvedTarget = resolveTargetClient({ clientId, browser });
        recordRpcTrace({
          method: 'screenshot',
          tabId,
          clientId: resolvedTarget?.clientId || clientId || '',
          browser: resolvedTarget?.browser || normalizeBrowser(browser) || '',
          agentId,
          durationMs: Date.now() - shotStart,
          ok: false,
          error: String(err?.message || err),
          code: err?.code || (err instanceof HttpError ? `HTTP_${err.status}` : ''),
        });
        throw err;
      }
      const resolvedTarget = resolveTargetClient({ clientId, browser });
      recordRpcTrace({
        method: 'screenshot',
        tabId,
        clientId: resolvedTarget?.clientId || clientId || '',
        browser: resolvedTarget?.browser || normalizeBrowser(browser) || '',
        agentId,
        durationMs: Date.now() - shotStart,
        ok: true,
      });
      const buf = Buffer.from(r.data, 'base64');
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      if (res.headersSent || res.writableEnded || res.destroyed) return;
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
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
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
        if (e instanceof HttpError) {
          // 413/408 必须关闭 keep-alive 连接，防止未读完的请求体残留污染下一请求帧
          if (e.status === 413 || e.status === 408) {
            res.setHeader('connection', 'close');
          }
          if (isV2) v2Err(res, e.status, requestId, e);
          else json(res, e.status, { ok: false, error: e.message }, false, v1Headers);
          if (e.status === 413 || e.status === 408) {
            res.once('finish', () => {
              try {
                req.destroy();
              } catch {
                /* ignore */
              }
            });
          }
          return;
        }
        return isV2 ? v2Err(res, 400, requestId, 'bad json', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'bad json' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return isV2
          ? v2Err(res, 400, requestId, 'request body must be a JSON object', 'BAD_REQUEST')
          : json(res, 400, { ok: false, error: 'request body must be a JSON object', code: 'BAD_REQUEST', retryable: false }, false, v1Headers);
      }
      const method = typeof body.method === 'string' ? body.method.trim() : '';
      const { params, timeoutMs, waitConnectMs } = body;
      const clientId = String(body.clientId || req.headers['x-bridge-client-id'] || '').trim();
      const browser = String(body.browser || req.headers['x-bridge-browser'] || '').trim();
      const agentId = String(body.agentId || req.headers['x-agent-id'] || '').trim();
      if (!method) {
        return isV2 ? v2Err(res, 400, requestId, 'method required', 'BAD_REQUEST') : json(res, 400, { ok: false, error: 'method required', code: 'BAD_REQUEST', retryable: false });
      }
      if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
        return isV2
          ? v2Err(res, 400, requestId, 'params must be a JSON object', 'BAD_REQUEST')
          : json(res, 400, { ok: false, error: 'params must be a JSON object', code: 'BAD_REQUEST', retryable: false });
      }
      const traceStart = Date.now();
      const traceTabId = params && params.tabId !== undefined ? params.tabId : null;
      try {
        const result = await handleBridgeRpc(method, params || {}, {
          timeoutMs: timeoutMs || 60_000,
          waitConnectMs: Number(waitConnectMs || 0),
          clientId,
          browser,
          agentId,
        });
        const resolvedTarget = resolveTargetClient({ clientId, browser });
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
        const resolvedTarget = resolveTargetClient({ clientId, browser });
        const inferred = inferRpcErrorStatusAndCode(rpcErr);
        recordRpcTrace({
          method,
          tabId: traceTabId,
          clientId: resolvedTarget?.clientId || clientId || '',
          browser: resolvedTarget?.browser || normalizeBrowser(browser) || '',
          agentId,
          durationMs: Date.now() - traceStart,
          ok: false,
          error: inferred.message,
          code: inferred.code || (rpcErr instanceof HttpError ? `HTTP_${rpcErr.status}` : ''),
          retryable: inferred.retryable,
        });
        throw rpcErr;
      }
    }

    if (req.method === 'POST' && routePath === '/shutdown') {
      if (!checkTokenFromReq(req, url, apiVer)) {
        return isV2
          ? v2Err(res, 401, requestId, 'unauthorized', 'UNAUTHORIZED')
          : json(res, 401, { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED', retryable: false, hint: ERROR_METADATA_BY_CODE.UNAUTHORIZED.hint }, false, v1Headers);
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
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const { status: code, code: errCode, message: msg, retryable, hint } = inferRpcErrorStatusAndCode(e);
    if (isV2) {
      const wrapped = errCode && !e?.code ? new HttpError(code, msg, errCode) : e;
      if (wrapped && typeof wrapped === 'object') {
        if (wrapped.retryable === undefined) wrapped.retryable = retryable;
        if (hint && !wrapped.hint) wrapped.hint = hint;
      }
      return v2Err(res, code, requestId, wrapped);
    }
    return json(
      res,
      code,
      {
        ok: false,
        error: msg,
        ...(errCode ? { code: errCode } : {}),
        retryable,
        ...(hint ? { hint } : {}),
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
server.on('upgrade', (_req, socket) => {
  try {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nHTTP control port does not accept WebSocket upgrades; connect to the WS port instead.\n');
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
  t.unref?.();
  socket.once('close', () => clearTimeout(t));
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
    clearEntryAuthTimer(entry);
    clearEntryPingTimer(entry);
    try {
      entry.conn.close();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
  primary = null;
  if (!NO_PID) {
    try {
      unlinkSync(join(HERE, 'bridge.pid'));
    } catch {
      /* ignore */
    }
  }
  try {
    ws.server?.closeAllConnections?.();
  } catch {
    /* ignore */
  }
  ws.close();
  try {
    server.closeAllConnections?.();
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
