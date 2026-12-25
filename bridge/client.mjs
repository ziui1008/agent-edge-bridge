// client.mjs — Agent Edge Bridge 客户端库（零依赖 v2.3.0）
//
// 设计要点：
//   1) 默认走 windowFocusLock 自动短切前台截图，截完立刻切回，多 Agent 并发截图不卡死
//   2) click 单次 RPC + 内建按压抖动（不发 mouseMoved，避开 hidden 5s 卡顿）；scroll 后台自动降级 DOM 滚动
//   3) node:http Keep-Alive 连接池 + 复合 ${clientId}:${tabId} 独占租约 + 本机令牌自动鉴权 + /v2/* 协议支持

import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalToken } from './auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = (process.env.BRIDGE_HTTP || 'http://127.0.0.1:9224').replace(/\/$/, '');

let cachedToken = null;
let cachedTokenEnvKey = '';

function resolveAuthToken({ forceReload = false } = {}) {
  const envTok = String(process.env.BRIDGE_TOKEN || '').trim();
  if (envTok) return envTok;
  const envKey = `${process.env.BRIDGE_TOKEN_FILE || ''}|${process.env.BRIDGE_NO_TOKEN_FILE || ''}|${process.env.AGENT_EDGE_BRIDGE_HOME || ''}`;
  if (!forceReload && cachedToken !== null && cachedTokenEnvKey === envKey) {
    return cachedToken;
  }
  const tok = readLocalToken().token;
  cachedToken = tok;
  cachedTokenEnvKey = envKey;
  return tok;
}

export function clearAuthTokenCache() {
  cachedToken = null;
  cachedTokenEnvKey = '';
}
function normalizeBrowserName(v) {
  if (v == null) return '';
  const s = String(v).trim().toLowerCase();
  if (!s) return '';
  if (s === 'msedge' || s === 'microsoft-edge' || s === 'edge') return 'edge';
  if (s === 'google-chrome' || s === 'chromium' || s === 'chrome') return 'chrome';
  return s;
}

let defaultClientId = (process.env.BRIDGE_CLIENT_ID || '').trim();
let defaultBrowser = normalizeBrowserName(process.env.BRIDGE_BROWSER || '');
let defaultAgentId = process.env.BRIDGE_AGENT_ID || '';

export function setDefaultClientId(id) {
  defaultClientId = id ? String(id).trim() : '';
  return defaultClientId;
}

export function getDefaultClientId() {
  return defaultClientId;
}

export function setDefaultBrowser(browser) {
  defaultBrowser = normalizeBrowserName(browser);
  return defaultBrowser;
}

export function getDefaultBrowser() {
  return defaultBrowser;
}

export function setDefaultAgentId(id) {
  defaultAgentId = id ? String(id).trim() : '';
  return defaultAgentId;
}

export function getDefaultAgentId() {
  return defaultAgentId;
}

const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  maxFreeSockets: 32,
  scheduling: 'lifo',
  timeout: 55_000,
});
const BRIDGE_PARSED = new URL(BRIDGE);
const BRIDGE_HOSTNAME = BRIDGE_PARSED.hostname;
const BRIDGE_PORT = BRIDGE_PARSED.port || (BRIDGE_PARSED.protocol === 'https:' ? 443 : 80);
const BRIDGE_BASE_PATH = BRIDGE_PARSED.pathname === '/' ? '' : BRIDGE_PARSED.pathname.replace(/\/$/, '');

export function closeHttpPool() {
  try {
    httpAgent.destroy();
  } catch {
    /* ignore */
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const die = (msg) => {
  console.error('✗ ' + msg);
  process.exit(1);
};

/* ------------------------------------------------------------- HTTP 底座 */

const MAX_HTTP_RESPONSE_BYTES = 64 * 1024 * 1024;

function parseJsonBuf(buf, status) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error(`桥返回的不是 JSON（HTTP ${status}）: ${buf.toString('utf8').slice(0, 200)}`);
  }
}

function requestRaw(method, path, { body, timeoutMs = 30000, headers: extraHeaders = null, authToken = '', idempotent = false } = {}) {
  const reqPath = `${BRIDGE_BASE_PATH}${path}`;
  const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  const headers = {};
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  if (authToken) {
    headers.authorization = `Bearer ${authToken}`;
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v != null && v !== '') headers[k] = String(v);
    }
  }
  const safeTimeoutMs = Math.max(200, Number(timeoutMs) || 30000);
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(val);
    };
    const sendOnce = (attempt) => {
      let gotResponse = false;
      const req = http.request(
        {
          hostname: BRIDGE_HOSTNAME,
          port: BRIDGE_PORT,
          path: reqPath,
          method,
          agent: httpAgent,
          headers,
        },
        (res) => {
          gotResponse = true;
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > MAX_HTTP_RESPONSE_BYTES) {
              req.destroy(new Error(`响应体超过上限 (${MAX_HTTP_RESPONSE_BYTES} bytes)`));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const buf = chunks.length === 1 ? chunks[0] : chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
            done(null, { status: res.statusCode, buf, headers: res.headers });
          });
          res.on('close', () => {
            if (!res.complete) {
              done(new Error(`连接在响应完整接收前意外关闭: ${method} ${path}`));
            }
          });
          res.on('error', (err) => done(err));
        },
      );
      req.setNoDelay(true);
      req.setTimeout(safeTimeoutMs, () => {
        req.destroy(new Error(`请求超时 ${safeTimeoutMs}ms: ${method} ${path}`));
      });
      req.on('error', (err) => {
        const isIdempotent = method === 'GET' || method === 'HEAD' || idempotent === true;
        if (
          isIdempotent &&
          attempt === 0 &&
          !gotResponse &&
          req.reusedSocket &&
          (err.code === 'ECONNRESET' || err.code === 'EPIPE' || /socket hang up/i.test(String(err.message || '')))
        ) {
          sendOnce(1);
          return;
        }
        done(err);
      });
      if (payload) req.end(payload);
      else req.end();
    };
    sendOnce(0);
  });
}

async function request(method, path, opts = {}) {
  const token1 = resolveAuthToken();
  const res = await requestRaw(method, path, { ...opts, authToken: token1 });
  // 若本地令牌刚被轮换或首次生成导致 401，自动刷新一次磁盘缓存并重试
  if (res.status === 401 && !process.env.BRIDGE_TOKEN) {
    const token2 = resolveAuthToken({ forceReload: true });
    if (token2 && token2 !== token1) {
      return await requestRaw(method, path, { ...opts, authToken: token2 });
    }
  }
  return res;
}

/* ------------------------------------------------------------------ RPC */

export async function rpc(
  method,
  params = {},
  timeoutMs = 30000,
  waitConnectMs = 0,
  clientId = defaultClientId,
  agentId = defaultAgentId,
  browser = defaultBrowser,
) {
  const effClientId = clientId ? String(clientId).trim() : '';
  const effBrowser = normalizeBrowserName(browser);
  const effAgent = agentId ? String(agentId).trim() : '';
  const numTimeout = Number(timeoutMs) || 30000;
  const numWaitConnect = Math.max(0, Number(waitConnectMs) || 0);
  const effTimeoutMs = params?.wake === true ? Math.max(numTimeout, 30000) : numTimeout;
  const bodyObj = {
    method,
    params,
    timeoutMs: effTimeoutMs,
    ...(numWaitConnect > 0 ? { waitConnectMs: numWaitConnect } : {}),
    ...(effClientId ? { clientId: effClientId } : {}),
    ...(effBrowser ? { browser: effBrowser } : {}),
    ...(effAgent ? { agentId: effAgent } : {}),
  };
  const { status, buf } = await request('POST', '/rpc', {
    body: bodyObj,
    timeoutMs: effTimeoutMs + numWaitConnect + 2000,
    headers: effAgent ? { 'x-agent-id': effAgent } : null,
  });
  const body = parseJsonBuf(buf, status);
  if (!body.ok) {
    const err = new Error(body.error || `HTTP ${status}`);
    if (body.code) err.code = body.code;
    if (typeof body.retryable === 'boolean') err.retryable = body.retryable;
    if (body.hint) err.hint = body.hint;
    if (body.details) err.details = body.details;
    throw err;
  }
  return body.result;
}

export async function health() {
  const { status, buf } = await request('GET', '/health', { timeoutMs: 4000 });
  return parseJsonBuf(buf, status);
}

export async function getAllowExt() {
  const { status, buf } = await request('GET', '/allow-ext', { timeoutMs: 4000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error || `HTTP ${status}`);
    if (j.code) err.code = j.code;
    if (typeof j.retryable === 'boolean') err.retryable = j.retryable;
    if (j.hint) err.hint = j.hint;
    throw err;
  }
  return j;
}

export async function updateAllowExt({ add, remove, clear, pinConnected, tofu } = {}) {
  const { status, buf } = await request('POST', '/allow-ext', {
    body: {
      ...(Array.isArray(add) ? { add } : {}),
      ...(Array.isArray(remove) ? { remove } : {}),
      ...(clear ? { clear: true } : {}),
      ...(pinConnected ? { pinConnected: true } : {}),
      ...(typeof tofu === 'boolean' ? { tofu } : {}),
    },
    timeoutMs: 5000,
  });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error || `HTTP ${status}`);
    if (j.code) err.code = j.code;
    if (typeof j.retryable === 'boolean') err.retryable = j.retryable;
    if (j.hint) err.hint = j.hint;
    throw err;
  }
  return j;
}

export async function v2Health() {
  const { status, buf } = await request('GET', '/v2/health', { timeoutMs: 4000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
    if (typeof j.error?.retryable === 'boolean') err.retryable = j.error.retryable;
    if (j.error?.hint) err.hint = j.error.hint;
    throw err;
  }
  return j;
}

export async function v2ListTabs({ waitConnectMs = 0, clientId = defaultClientId, browser = defaultBrowser } = {}) {
  const qs = new URLSearchParams();
  if (waitConnectMs > 0) qs.set('waitConnectMs', String(waitConnectMs));
  if (clientId) qs.set('clientId', String(clientId).trim());
  if (browser) qs.set('browser', normalizeBrowserName(browser));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { status, buf } = await request('GET', `/v2/tabs${suffix}`, { timeoutMs: 12000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
    throw err;
  }
  return j;
}

export async function v2Rpc(
  method,
  params = {},
  timeoutMs = 30000,
  waitConnectMs = 0,
  clientId = defaultClientId,
  agentId = defaultAgentId,
  browser = defaultBrowser,
) {
  const effClientId = clientId ? String(clientId).trim() : '';
  const effBrowser = normalizeBrowserName(browser);
  const effAgent = agentId ? String(agentId).trim() : '';
  const numTimeout = Number(timeoutMs) || 30000;
  const numWaitConnect = Math.max(0, Number(waitConnectMs) || 0);
  const effTimeoutMs = params?.wake === true ? Math.max(numTimeout, 30000) : numTimeout;
  const bodyObj = {
    method,
    params,
    timeoutMs: effTimeoutMs,
    ...(numWaitConnect > 0 ? { waitConnectMs: numWaitConnect } : {}),
    ...(effClientId ? { clientId: effClientId } : {}),
    ...(effBrowser ? { browser: effBrowser } : {}),
    ...(effAgent ? { agentId: effAgent } : {}),
  };
  const { status, buf } = await request('POST', '/v2/rpc', {
    body: bodyObj,
    timeoutMs: effTimeoutMs + numWaitConnect + 2000,
    headers: effAgent ? { 'x-agent-id': effAgent } : null,
  });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
    if (typeof j.error?.retryable === 'boolean') err.retryable = j.error.retryable;
    if (j.error?.hint) err.hint = j.error.hint;
    if (j.error?.details !== undefined) err.details = j.error.details;
    throw err;
  }
  return j;
}

export async function v2Trace({ limit = 50, onlyErrors = false, method = '', browser = '', clientId = '', clear = false } = {}) {
  const qs = new URLSearchParams();
  if (limit != null) qs.set('limit', String(limit));
  if (onlyErrors) qs.set('onlyErrors', '1');
  if (method) qs.set('method', String(method));
  if (browser) qs.set('browser', normalizeBrowserName(browser));
  if (clientId) qs.set('clientId', String(clientId).trim());
  if (clear) qs.set('clear', '1');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { status, buf } = await request('GET', `/v2/trace${suffix}`, { timeoutMs: 5000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
    throw err;
  }
  return j;
}

export async function trace({ limit = 50, onlyErrors = false, method = '', browser = '', clientId = '', clear = false } = {}) {
  const qs = new URLSearchParams();
  if (limit != null) qs.set('limit', String(limit));
  if (onlyErrors) qs.set('onlyErrors', '1');
  if (method) qs.set('method', String(method));
  if (browser) qs.set('browser', normalizeBrowserName(browser));
  if (clientId) qs.set('clientId', String(clientId).trim());
  if (clear) qs.set('clear', '1');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { status, buf } = await request('GET', `/trace${suffix}`, { timeoutMs: 5000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) throw new Error(j.error || `HTTP ${status}`);
  return j;
}

let startBridgeInflight = null;
const ensureReadyInflight = new Map();

export async function startBridgeDetached({ waitSec = 6, requireExtension = true } = {}) {
  if (startBridgeInflight) return await startBridgeInflight;
  const run = (async () => {
    const url = new URL(BRIDGE);
    const httpPort = Number(url.port || 9224);
    const wsPort = Number(process.env.BRIDGE_WS_PORT || httpPort - 1);

    let startedViaTask = false;
    if (httpPort === 9224 && wsPort === 9223 && process.platform === 'win32') {
      try {
        const r = spawnSync('schtasks.exe', ['/run', '/tn', 'Agent-Edge-Bridge'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 4000,
        });
        if (r.status === 0) startedViaTask = true;
      } catch {
        /* task not installed */
      }
    }

    if (!startedViaTask) {
      const bridgePath = join(HERE, 'bridge.mjs');
      const logOut = join(HERE, 'bridge.log');
      const logErr = join(HERE, 'bridge.log.err');
      const pidFile = join(HERE, 'bridge.pid');

      let errFd = -1;
      try {
        errFd = openSync(logErr, 'a');
        const child = spawn(
          process.execPath,
          [bridgePath, '--port', String(wsPort), '--http', String(httpPort), '--log', logOut, '--no-stdout-log'],
          {
            cwd: HERE,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', 'ignore', errFd],
          },
        );
        child.unref();
        if (child.pid) {
          try {
            writeFileSync(pidFile, String(child.pid) + '\n', 'utf8');
          } catch {
            /* ignore */
          }
        }
      } finally {
        if (errFd >= 0) {
          try {
            closeSync(errFd);
          } catch {
            /* ignore */
          }
        }
      }
    }

    const deadline = Date.now() + waitSec * 1000;
    let lastH = null;
    let delayMs = 50;
    while (Date.now() < deadline) {
      try {
        lastH = await health();
        if (lastH && lastH.ok && (!requireExtension || lastH.extensionConnected)) return lastH;
      } catch {
        /* starting */
      }
      await sleep(delayMs);
      delayMs = Math.min(200, Math.round(delayMs * 1.6));
    }
    return lastH;
  })();
  startBridgeInflight = run;
  try {
    return await run;
  } finally {
    if (startBridgeInflight === run) startBridgeInflight = null;
  }
}

export async function shutdownBridge() {
  const { status, buf } = await request('POST', '/shutdown', { body: {}, timeoutMs: 5000 });
  if (status >= 400) throw new Error(`关闭桥失败 HTTP ${status}: ${buf.toString('utf8')}`);
  return parseJsonBuf(buf, status);
}

function isTargetReadyInHealth(h, { clientId = defaultClientId, browser = defaultBrowser } = {}) {
  if (!h || !h.ok) return false;
  const cid = String(clientId || '').trim();
  const br = normalizeBrowserName(browser);
  const exts = Array.isArray(h.extensions) ? h.extensions : [];
  if (cid) {
    if (exts.length) return exts.some((e) => e && e.clientId === cid);
    return !!(h.extensionConnected && h.extension?.clientId === cid);
  }
  if (br && br !== 'any' && br !== 'auto') {
    if (exts.length) {
      return exts.some((e) => {
        if (!e) return false;
        const eb = normalizeBrowserName(e.browser);
        if (eb) return eb === br;
        const ua = String(e.ua || '');
        if (!ua) return false;
        return br === 'edge' ? /\bEdg(?:A|iOS)?\//i.test(ua) : br === 'chrome' ? /\bChrome\//i.test(ua) && !/\bEdg(?:A|iOS)?\//i.test(ua) : false;
      });
    }
    const ua = String(h.extension?.ua || '');
    if (!h.extensionConnected || !ua) return false;
    return br === 'edge' ? /\bEdg(?:A|iOS)?\//i.test(ua) : br === 'chrome' ? /\bChrome\//i.test(ua) && !/\bEdg(?:A|iOS)?\//i.test(ua) : false;
  }
  return !!h.extensionConnected;
}

export async function ensureReady({ autoStart = false, waitSec = 5, clientId = defaultClientId, browser = defaultBrowser } = {}) {
  const cid = String(clientId || '').trim();
  const br = normalizeBrowserName(browser);
  const key = `${autoStart ? 1 : 0}|${cid}|${br}`;
  const existing = ensureReadyInflight.get(key);
  if (existing) return await existing;

  const run = (async () => {
    const totalDeadline = Date.now() + Math.max(1, Number(waitSec) || 5) * 1000;
    let h = null;
    try {
      h = await health();
    } catch {
      if (!autoStart) {
        throw new Error(`桥没在跑（${BRIDGE}）。启动：edge-ctl start  或  start-bridge.ps1`);
      }
      const remSec = Math.max(1, (totalDeadline - Date.now()) / 1000);
      h = await startBridgeDetached({ waitSec: remSec, requireExtension: false });
      if (!h) {
        throw new Error(`自动启动桥失败（${BRIDGE}）。请查看 ${join(HERE, 'bridge.log.err')}`);
      }
    }
    if (h && h.ok && h.authRequired === true) {
      const err = new Error('桥接鉴权失败 (401)：本地令牌不匹配或缺失。请检查 BRIDGE_TOKEN 或运行 edge-ctl token status');
      err.code = 'UNAUTHORIZED';
      throw err;
    }
    if (!isTargetReadyInHealth(h, { clientId: cid, browser: br })) {
      let delayMs = 80;
      while (Date.now() < totalDeadline) {
        await sleep(delayMs);
        delayMs = Math.min(250, Math.round(delayMs * 1.5));
        try {
          h = await health();
          if (isTargetReadyInHealth(h, { clientId: cid, browser: br })) return h;
        } catch {
          /* ignore */
        }
      }
      if (cid) {
        throw new Error(`桥在跑，但指定的扩展实例未连上（clientId=${cid}）。请确认目标浏览器已打开且扩展已启用。`);
      }
      if (br && br !== 'any' && br !== 'auto') {
        throw new Error(`桥在跑，但指定的浏览器扩展未连上（browser=${br}）。请确认目标浏览器已打开且「Agent Edge Bridge」已启用。`);
      }
      throw new Error('桥在跑，但扩展没连上。打开 Edge → edge://extensions → 确认「Agent Edge Bridge」已启用，再点扩展图标看状态。');
    }
    return h;
  })();

  ensureReadyInflight.set(key, run);
  try {
    return await run;
  } finally {
    if (ensureReadyInflight.get(key) === run) ensureReadyInflight.delete(key);
  }
}

export async function listTabs(clientId = defaultClientId, browser = defaultBrowser) {
  const qs = new URLSearchParams();
  if (clientId) qs.set('clientId', String(clientId).trim());
  const br = normalizeBrowserName(browser);
  if (br) qs.set('browser', br);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { status, buf } = await request('GET', `/tabs${suffix}`, { timeoutMs: 10000 });
  const j = parseJsonBuf(buf, status);
  if (!j.ok) throw new Error(j.error || 'tabs.list 失败');
  return j.tabs || [];
}

export async function resolveTab(spec, cachedTabs = null) {
  if (typeof spec === 'number' && Number.isFinite(spec) && spec > 0) return spec;
  const s = String(spec ?? '').trim();
  if (/^\d+$/.test(s)) return Number(s);

  const tabs = cachedTabs || (await listTabs());
  if (!tabs.length) throw new Error('Edge 当前没有任何标签页');

  if (!s || s === 'active' || s === '--active') {
    const hit = tabs.find((t) => t.active) || tabs.find((t) => /^https?:/i.test(t.url || '')) || tabs[0];
    return hit.id;
  }

  let pattern = s;
  if (s.startsWith('url:')) pattern = s.slice(4);
  let hit = null;
  if (spec instanceof RegExp) {
    hit = tabs.find((t) => spec.test(t.url || '') || spec.test(t.title || ''));
  } else {
    try {
      const re = new RegExp(pattern, 'i');
      hit = tabs.find((t) => re.test(t.url || '') || re.test(t.title || ''));
    } catch {
      const lower = pattern.toLowerCase();
      hit = tabs.find((t) => (t.url || '').toLowerCase().includes(lower) || (t.title || '').toLowerCase().includes(lower));
    }
  }
  if (!hit) throw new Error(`找不到匹配 "${pattern}" 的标签页`);
  return hit.id;
}

/* ------------------------------------------------------- 页面求值 / 只读 */

export async function evaluate(tabId, expression, { retry = 2, timeoutMs = 20000, throwOnError = false } = {}) {
  const FATAL_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN', 'TAB_LOCKED', 'TAB_DISCARDED', 'EXTENSION_OFFLINE', 'ECONNREFUSED']);
  const isFatalInfraErr = (e) => {
    if (e && e.code && FATAL_CODES.has(String(e.code))) return true;
    const msg = String((e && e.message) || e || '');
    return /No tab with|TAB_LOCKED|TAB_DISCARDED|401|403|409|unauthorized|forbidden|独占锁定|ECONNREFUSED|扩展未连接|找不到在线的指定|bridge shutting down/i.test(msg);
  };
  const isTimeoutErr = (e) => {
    if (e && String(e.code || '') === 'RPC_TIMEOUT') return true;
    const msg = String((e && e.message) || e || '');
    return /RPC 超时|timed?\s*out|AbortError/i.test(msg);
  };
  for (let a = 0; a <= retry; a++) {
    try {
      const value = await rpc(
        'cdp',
        {
          tabId,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        },
        timeoutMs,
      );
      if (value && value.exceptionDetails) {
        const errMsg = value.exceptionDetails.exception?.description || value.exceptionDetails.text || 'eval threw';
        if (throwOnError) throw new Error(errMsg);
        return { ok: false, err: errMsg };
      }
      return { value: value && value.result ? value.result.value : null };
    } catch (e) {
      if (isFatalInfraErr(e)) throw e;
      // 超时意味着表达式已派发至页面并可能仍在执行，绝不能自动重试非幂等求值
      if (isTimeoutErr(e) || a === retry) {
        if (throwOnError) throw e;
        return { ok: false, err: String(e.message || e) };
      }
      await sleep(180);
    }
  }
  return { ok: false, err: 'unreachable' };
}

export async function ev(tabId, expression, opt) {
  try {
    const r = await evaluate(tabId, expression, opt);
    return 'err' in r ? undefined : r.value;
  } catch {
    return undefined;
  }
}

export async function domRead(tabId, { selector = null, maxChars = 4000, includeFrames = true, wake = false } = {}) {
  try {
    return await rpc(
      'dom.read',
      { tabId, selector, maxChars, includeFrames: includeFrames !== false, ...(wake ? { wake: true } : {}) },
      wake ? 30000 : 15000,
    );
  } catch (e) {
    if (!/unknown method/i.test(e.message)) throw e;
    const expr = `((selector, maxChars) => {
      const dpr = window.devicePixelRatio || 1;
      const base = { title: document.title, url: location.href, visibilityState: document.visibilityState, dpr, viewport: { w: innerWidth, h: innerHeight }, scroll: { x: Math.round(scrollX), y: Math.round(scrollY) } };
      if (selector) {
        const el = document.querySelector(selector);
        if (!el) return { ...base, found: false };
        const r = el.getBoundingClientRect();
        return { ...base, found: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, maxChars), value: 'value' in el ? String(el.value ?? '').slice(0, maxChars) : undefined, rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) } };
      }
      const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
      return { ...base, textLength: text.length, truncated: text.length > maxChars, text: text.slice(0, maxChars), _fallback: 'eval' };
    })(${JSON.stringify(selector)}, ${Number(maxChars)})`;
    return await rpc('eval', { tabId, expression: expr }, 15000);
  }
}

export async function snapshot(
  tabId,
  {
    max = 80,
    viewportOnly = false,
    filter = '',
    drawMarks = false,
    rootSelector = null,
    includeFrames = true,
    diff = false,
    locator = null,
    wake = false,
  } = {},
) {
  try {
    return await rpc(
      'dom.snapshot',
      {
        tabId,
        max,
        viewportOnly,
        filter,
        drawMarks,
        includeFrames: includeFrames !== false,
        ...(rootSelector ? { rootSelector } : {}),
        ...(diff ? { diff: true } : {}),
        ...(locator ? { locator } : {}),
        ...(wake ? { wake: true } : {}),
      },
      wake ? 30000 : 15000,
    );
  } catch (e) {
    if (!/unknown method/i.test(e.message)) throw e;
    const expr = `((maxItems) => {
      const vw = innerWidth, vh = innerHeight, dpr = window.devicePixelRatio || 1;
      const q = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[onclick],[tabindex]';
      const items = [];
      const cands = document.querySelectorAll(q);
      for (const el of cands) {
        if (items.length >= maxItems) break;
        if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const idx = items.length + 1;
        const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
        items.push({ idx, ref: 'e' + idx, tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || undefined, type: el.getAttribute('type') || undefined, text: t || undefined, placeholder: el.getAttribute('placeholder') || undefined, inViewport: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), selector: el.id ? '#' + el.id : el.tagName.toLowerCase() });
      }
      return { title: document.title, url: location.href, dpr, viewport: { w: vw, h: vh }, totalFound: cands.length, items, _fallback: 'eval' };
    })(${Number(max)})`;
    return await rpc('eval', { tabId, expression: expr }, 15000);
  }
}

export async function unmark(tabId) {
  return await rpc('dom.unmark', { tabId }, 10000).catch(() => ({ removed: false }));
}

export async function resolveRef(tabId, ref, { ensureVisible = true, wake = false } = {}) {
  return await rpc('dom.resolveRef', { tabId, ref, ensureVisible, ...(wake ? { wake: true } : {}) }, wake ? 30000 : 10000);
}

/* ------------------------------------------------------------------ 截图/PDF */

async function captureScreenshotRpc(tabId, opts, timeoutMs = 25000) {
  try {
    return await rpc('screenshot', { tabId, ...opts }, timeoutMs);
  } catch (e) {
    if (!/unknown method/i.test(e.message) || !opts.clip) throw e;
    const { clip: clipObj, format, quality, fullPage } = opts;
    return await rpc(
      'cdp',
      {
        tabId,
        method: 'Page.captureScreenshot',
        params: {
          format,
          ...(format === 'jpeg' && quality != null ? { quality } : {}),
          fromSurface: true,
          captureBeyondViewport: !!fullPage,
          clip: clipObj,
        },
      },
      timeoutMs,
    );
  }
}

async function captureScreenshotBinary(tabId, opts, timeoutMs = 25000) {
  const qs = new URLSearchParams();
  qs.set('tabId', String(tabId));
  qs.set('format', opts.format === 'jpeg' ? 'jpeg' : 'png');
  if (opts.format === 'jpeg' && opts.quality != null) qs.set('quality', String(opts.quality));
  if (opts.fullPage) qs.set('fullPage', '1');
  if (opts.clip) {
    const { x, y, width, height, scale } = opts.clip;
    qs.set('clip', `${x},${y},${width},${height}${scale != null ? `,${scale}` : ''}`);
  }
  if (opts.autoFocus === false) qs.set('autoFocus', '0');
  if (opts.restoreFocus === false) qs.set('restoreFocus', '0');
  if (defaultClientId) qs.set('clientId', defaultClientId);
  if (defaultBrowser) qs.set('browser', defaultBrowser);
  if (defaultAgentId) qs.set('agentId', defaultAgentId);

  const { status, buf, headers } = await request('GET', `/shot?${qs.toString()}`, {
    timeoutMs: timeoutMs + 2000,
    headers: defaultAgentId ? { 'x-agent-id': defaultAgentId } : null,
  });
  const ct = String(headers?.['content-type'] || '').toLowerCase();
  if (status === 200 && ct.startsWith('image/')) {
    return buf;
  }
  const j = parseJsonBuf(buf, status);
  const err = new Error(j?.error?.message || j?.error || `HTTP ${status}`);
  if (j?.code || j?.error?.code) err.code = j.code || j.error.code;
  throw err;
}

export async function clip(
  tabId,
  { x, y, width, height, scale = 1.5, quality = 92, format = 'jpeg', fullPage = false, autoFocus = true, restoreFocus = true } = {},
) {
  const opts = {
    format,
    ...(format === 'jpeg' ? { quality } : {}),
    fullPage: !!fullPage,
    clip: { x, y, width, height, scale },
    autoFocus: autoFocus !== false,
    restoreFocus: restoreFocus !== false,
  };
  try {
    return await captureScreenshotBinary(tabId, opts);
  } catch (e) {
    if (!/unknown method|not found/i.test(String(e?.message || ''))) throw e;
    const r = await captureScreenshotRpc(tabId, opts);
    return Buffer.from(r.data, 'base64');
  }
}

export async function shot(
  tabId,
  {
    format = 'png',
    quality = 90,
    fullPage = false,
    clipRect = null,
    scale = 1.5,
    selector = null,
    ref = null,
    mark = false,
    markMax = 60,
    filter = '',
    autoFocus = true,
    restoreFocus = true,
    allFrames = true,
    wake = false,
  } = {},
) {
  let marks = null;
  if (mark) {
    const snap = await snapshot(tabId, {
      max: markMax,
      viewportOnly: !fullPage,
      filter,
      drawMarks: true,
      wake,
    });
    marks = (snap && snap.items ? snap.items : []).map((it) => ({
      ref: it.ref,
      tag: it.tag,
      role: it.role,
      text: it.text || it.placeholder || it.value || '',
      x: it.x,
      y: it.y,
      inFrame: it.inFrame,
    }));
  }

  try {
    let rect = clipRect;
    if (ref && !selector && !rect) {
      const item = await resolveRef(tabId, ref, { ensureVisible: true, wake });
      const w = Math.max(4, Number(item.w || 24));
      const h = Math.max(4, Number(item.h || 24));
      rect = {
        x: Math.max(0, Math.round(item.x - w / 2 - 4)),
        y: Math.max(0, Math.round(item.y - h / 2 - 4)),
        width: w + 8,
        height: h + 8,
        scale,
      };
    } else if (selector) {
      let geo = await rpc(
        'dom.locate',
        { tabId, selector, allFrames: allFrames !== false, ...(wake ? { wake: true } : {}) },
        wake ? 30000 : 12000,
      ).catch((e) => {
        if (/unknown method/i.test(e.message)) return '__FALLBACK__';
        throw e;
      });
      if (geo === '__FALLBACK__') {
        geo = await ev(
          tabId,
          `((sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
          })(${JSON.stringify(selector)})`,
        );
      }
      if (!geo || geo.w < 1 || geo.h < 1) throw new Error(`截图找不到元素: ${selector}`);
      rect = {
        x: Math.max(0, geo.cx - Math.round(geo.w / 2) - 4),
        y: Math.max(0, geo.cy - Math.round(geo.h / 2) - 4),
        width: geo.w + 8,
        height: geo.h + 8,
        scale,
      };
    } else if (rect) {
      rect = { ...rect, scale: rect.scale || scale };
    }

    if (rect) {
      const buf = await clip(tabId, { ...rect, format, quality, fullPage, autoFocus, restoreFocus });
      return { buf, meta: { format, ...rect, marked: !!mark }, ...(marks ? { marks } : {}) };
    }

    const shotOpts = {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      fullPage: !!fullPage,
      autoFocus: autoFocus !== false,
      restoreFocus: restoreFocus !== false,
    };
    let buf;
    let switchedFocus = false;
    try {
      buf = await captureScreenshotBinary(tabId, shotOpts);
    } catch (e) {
      if (!/unknown method|not found/i.test(String(e?.message || ''))) throw e;
      const r = await captureScreenshotRpc(tabId, shotOpts);
      buf = Buffer.from(r.data, 'base64');
      switchedFocus = !!r.switchedFocus;
    }
    return {
      buf,
      meta: { format, fullPage, marked: !!mark, ...(switchedFocus ? { switchedFocus: true } : {}) },
      ...(marks ? { marks } : {}),
    };
  } finally {
    if (mark) {
      await unmark(tabId);
    }
  }
}

export async function printPdf(tabId, { landscape = false, printBackground = true, pageRanges = '', scale = 1 } = {}) {
  const r = await rpc('page.pdf', { tabId, landscape, printBackground, pageRanges, scale }, 45000);
  return Buffer.from(r.data, 'base64');
}

/* --------------------------------------------------------------- 交互 */

export async function focus(tabId) {
  try {
    await rpc('cdp', { tabId, method: 'Page.bringToFront', params: {} }, 8000);
  } catch {
    /* ignore */
  }
}

export async function isVisible(tabId) {
  const v = await ev(tabId, 'document.visibilityState');
  return v === 'visible';
}

export async function hover(tabId, x, y) {
  return await rpc('hover', { tabId, x: Math.round(x), y: Math.round(y) }, 12000);
}

export async function hoverRef(tabId, ref, { wake = false } = {}) {
  const item = await resolveRef(tabId, ref, { ensureVisible: true, wake });
  const r = await hover(tabId, item.x, item.y);
  return { ...r, ref: item.ref, text: item.text, inFrame: item.inFrame, inShadow: item.inShadow };
}

function autoWaitRpcTimeout(baseMs, autoWaitMs, wake) {
  const waitBudget = Number.isFinite(Number(autoWaitMs)) && Number(autoWaitMs) > 0 ? Math.min(30000, Number(autoWaitMs)) + 5000 : 0;
  return Math.max(baseMs, waitBudget, wake ? 30000 : 0);
}

export async function hoverSelector(
  tabId,
  selector,
  { locator = null, shadowPath = null, autoWaitMs, allFrames = true, wake = false } = {},
) {
  const geo = await rpc(
    'dom.locate',
    {
      tabId,
      ...(selector ? { selector } : {}),
      ...(locator ? { locator } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      allFrames: allFrames !== false,
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(12000, autoWaitMs, wake),
  );
  if (!geo || geo.w < 1 || geo.h < 1) throw new Error(`找不到可悬停元素: ${selector || JSON.stringify(locator)}`);
  const r = await hover(tabId, geo.cx, geo.cy);
  return { ...r, ...(selector ? { selector } : {}), ...(locator ? { locator } : {}), inFrame: geo.inFrame, inShadow: geo.inShadow };
}

export async function click(
  tabId,
  x,
  y,
  {
    settle,
    hover = false,
    button = 'left',
    clickCount = 1,
    mode = 'auto',
    autoFocus,
    selector = null,
    shadowPath = null,
    locator = null,
    frameId = null,
    frameOffset = null,
    strict = false,
    allowDomFallback,
    autoWaitMs,
    wake = false,
  } = {},
) {
  const px = Math.round(x);
  const py = Math.round(y);
  const holdMs = Math.round(38 + Math.random() * 24);
  const baseTimeout = hover || autoFocus ? 25000 : 12000;
  const res = await rpc(
    'click',
    {
      tabId,
      x: px,
      y: py,
      button,
      clickCount,
      hover,
      holdMs,
      mode,
      ...(autoFocus !== undefined ? { autoFocus } : {}),
      ...(strict ? { strict: true } : {}),
      ...(allowDomFallback !== undefined ? { allowDomFallback: !!allowDomFallback } : {}),
      ...(selector ? { selector } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      ...(locator ? { locator } : {}),
      ...(frameId != null ? { frameId } : {}),
      ...(frameOffset ? { frameOffset } : {}),
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(baseTimeout, autoWaitMs, wake),
  );
  const settleMs = settle !== undefined ? settle : res && res.via === 'dom-bg' ? 0 : 80;
  if (settleMs > 0) await sleep(settleMs);
  return res;
}

export async function clickRef(tabId, ref, opt = {}) {
  const wake = !!opt.wake;
  const item = await resolveRef(tabId, ref, { ensureVisible: true, wake });
  const r = await click(tabId, item.x, item.y, {
    ...opt,
    ...(item.selector ? { selector: item.selector } : {}),
    ...(item.shadowPath ? { shadowPath: item.shadowPath } : {}),
    ...(item.frameId != null ? { frameId: item.frameId } : {}),
    ...(item.frameOffset ? { frameOffset: item.frameOffset } : {}),
  });
  return { ...r, ref: item.ref, text: item.text, inFrame: item.inFrame, inShadow: item.inShadow };
}

export async function clickSelector(tabId, selector, opts = {}) {
  const { locator = null, shadowPath = null, autoWaitMs: rawAutoWaitMs, allFrames = true, wake = false, ...clickOpt } = opts;
  const autoWaitMs = rawAutoWaitMs === undefined ? 1000 : rawAutoWaitMs;
  let geo = await rpc(
    'dom.locate',
    {
      tabId,
      ...(selector ? { selector } : {}),
      ...(locator ? { locator } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      autoWaitMs,
      allFrames: allFrames !== false,
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(12000, autoWaitMs, wake),
  ).catch((e) => {
    if (selector && /unknown method/i.test(e.message)) return '__FALLBACK__';
    throw e;
  });
  if (geo === '__FALLBACK__' && selector) {
    geo = await ev(
      tabId,
      `((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
      })(${JSON.stringify(selector)})`,
    );
  }
  if (!geo || geo.w < 1 || geo.h < 1) throw new Error(`找不到可点击元素: ${selector || JSON.stringify(locator)}`);
  const r = await click(tabId, geo.cx, geo.cy, {
    ...clickOpt,
    ...(geo.selector || selector ? { selector: geo.selector || selector } : {}),
    ...(geo.shadowPath || shadowPath ? { shadowPath: geo.shadowPath || shadowPath } : {}),
    ...(locator ? { locator } : {}),
    ...(geo.frameId != null ? { frameId: geo.frameId } : {}),
    ...(geo.frameOffset ? { frameOffset: geo.frameOffset } : {}),
    autoWaitMs,
    ...(wake ? { wake: true } : {}),
  });
  return { ...r, ...(selector ? { selector } : {}), ...(locator ? { locator } : {}), inFrame: geo.inFrame, inShadow: geo.inShadow };
}

export async function clickText(tabId, text, opts = {}) {
  const { exact = false, autoWaitMs: rawAutoWaitMs, allFrames = true, wake = false, ...clickOpt } = opts;
  const autoWaitMs = rawAutoWaitMs === undefined ? 1000 : rawAutoWaitMs;
  let geo = await rpc(
    'dom.locateText',
    {
      tabId,
      text,
      exact,
      autoWaitMs,
      allFrames: allFrames !== false,
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(12000, autoWaitMs, wake),
  ).catch((e) => {
    if (/unknown method/i.test(e.message)) return '__FALLBACK__';
    throw e;
  });
  if (geo === '__FALLBACK__') {
    geo = await ev(
      tabId,
      `((needle, exact) => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const target = norm(needle);
        const cands = document.querySelectorAll('a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,span,div');
        let best = null;
        for (const el of cands) {
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const t = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.value);
          if (!t) continue;
          const ok = exact ? t === target : t.includes(target);
          if (!ok) continue;
          const area = r.width * r.height;
          if (!best || t.length < best.len || (t.length === best.len && area < best.area)) {
            best = { el, len: t.length, area, text: t };
          }
        }
        if (!best) return null;
        best.el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = best.el.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), matched: best.text.slice(0, 60) };
      })(${JSON.stringify(text)}, ${!!exact})`,
    );
  }
  if (!geo) throw new Error(`找不到包含文本的元素: ${text}`);
  const r = await click(tabId, geo.cx, geo.cy, {
    ...clickOpt,
    ...(geo.selector ? { selector: geo.selector } : {}),
    ...(geo.shadowPath || opts.shadowPath ? { shadowPath: geo.shadowPath || opts.shadowPath } : {}),
    ...(geo.frameId != null ? { frameId: geo.frameId } : {}),
    ...(geo.frameOffset ? { frameOffset: geo.frameOffset } : {}),
    autoWaitMs,
    ...(wake ? { wake: true } : {}),
  });
  return { ...r, matched: geo.matched, ...(geo.inFrame ? { inFrame: true } : {}), ...(geo.inShadow ? { inShadow: true } : {}) };
}

export async function typeText(tabId, text, { autoFocus } = {}) {
  return await rpc('type', { tabId, text, ...(autoFocus !== undefined ? { autoFocus } : {}) });
}

export async function fill(
  tabId,
  selector,
  text,
  { clear = true, frameId = null, allFrames = true, locator = null, shadowPath = null, richMode, autoWaitMs, wake = false } = {},
) {
  const strText = String(text ?? '');
  try {
    const res = await rpc(
      'dom.fill',
      {
        tabId,
        ...(selector ? { selector } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(richMode ? { richMode } : {}),
        text: strText,
        clear: clear !== false,
        ...(frameId != null ? { frameId } : {}),
        allFrames: allFrames !== false,
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      },
      autoWaitRpcTimeout(15000, autoWaitMs, wake),
    );
    return { ...res, ...(selector ? { selector } : {}), ...(locator ? { locator } : {}) };
  } catch (e) {
    if (!selector || !/unknown method/i.test(e.message)) throw e;
  }

  let prep = await rpc('dom.fillPrep', { tabId, selector, clear, ...(wake ? { wake: true } : {}) }, wake ? 30000 : 12000).catch((e) => {
    if (/unknown method/i.test(e.message)) return '__FALLBACK__';
    throw e;
  });
  let usedFallback = false;
  if (prep === '__FALLBACK__') {
    usedFallback = true;
    prep = await ev(
      tabId,
      `((sel, clear) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus();
        if (clear && 'value' in el) {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && desc.set) desc.set.call(el, '');
          else el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const r = el.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
      })(${JSON.stringify(selector)}, ${!!clear})`,
    );
  }
  if (!prep) throw new Error(`找不到输入框: ${selector}`);
  if (!(!usedFallback && prep.focused && prep.isNativeInput && !prep.inFrame)) {
    await click(tabId, prep.cx, prep.cy, { settle: 20 });
  }
  if (strText) await typeText(tabId, strText);
  if (usedFallback) {
    await ev(
      tabId,
      `((sel) => {
        const el = document.querySelector(sel);
        if (el) {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })(${JSON.stringify(selector)})`,
    );
  }
  return { filled: true, selector, length: strText.length, inFrame: prep.inFrame, inShadow: prep.inShadow };
}

export async function fillRef(tabId, ref, text, { clear = true, richMode, autoWaitMs, wake = false } = {}) {
  const strText = String(text ?? '');
  const item = await resolveRef(tabId, ref, { ensureVisible: true, wake });
  if (item?.selector) {
    try {
      const res = await rpc(
        'dom.fill',
        {
          tabId,
          selector: item.selector,
          ...(item.shadowPath ? { shadowPath: item.shadowPath } : {}),
          ...(richMode ? { richMode } : {}),
          text: strText,
          clear: clear !== false,
          ...(item.frameId != null ? { frameId: item.frameId } : {}),
          allFrames: true,
          ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
          ...(wake ? { wake: true } : {}),
        },
        autoWaitRpcTimeout(15000, autoWaitMs, wake),
      );
      return { ...res, ref: item.ref };
    } catch (e) {
      if (!/unknown method|找不到元素|not found/i.test(e.message)) throw e;
    }
  }
  await click(tabId, item.x, item.y, { settle: 35, wake });
  if (clear) {
    await press(tabId, 'Control+A');
    await press(tabId, 'Backspace');
  }
  if (strText) await typeText(tabId, strText);
  return { filled: true, ref: item.ref, length: strText.length, inFrame: item.inFrame, inShadow: item.inShadow };
}

export async function selectOption(
  tabId,
  selector,
  { value = null, label = null, index = null, frameId = null, allFrames = true, locator = null, shadowPath = null, autoWaitMs, wake = false } = {},
) {
  return await rpc(
    'dom.select',
    {
      tabId,
      ...(selector ? { selector } : {}),
      ...(locator ? { locator } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      value,
      label,
      index,
      ...(frameId != null ? { frameId } : {}),
      allFrames: allFrames !== false,
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(15000, autoWaitMs, wake),
  );
}

export async function uploadFiles(
  tabId,
  selector,
  files,
  { shadowPath = null, locator = null, frameId = null, allFrames = true, autoWaitMs, wake = false } = {},
) {
  const absFiles = (Array.isArray(files) ? files : [files]).map((f) => resolve(String(f)));
  return await rpc(
    'file.upload',
    {
      tabId,
      ...(selector ? { selector } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      ...(locator ? { locator } : {}),
      ...(frameId != null ? { frameId } : {}),
      allFrames: allFrames !== false,
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
      files: absFiles,
    },
    autoWaitRpcTimeout(20000, autoWaitMs, wake),
  );
}

export async function drag(tabId, fromXOrOpts, fromY, toX, toY, opts = {}) {
  let payload;
  let wake = false;
  let autoWaitMs;
  if (fromXOrOpts && typeof fromXOrOpts === 'object') {
    const o = fromXOrOpts;
    wake = !!o.wake;
    autoWaitMs = o.autoWaitMs;
    payload = {
      tabId,
      ...(o.fromX != null ? { fromX: o.fromX } : {}),
      ...(o.fromY != null ? { fromY: o.fromY } : {}),
      ...(o.toX != null ? { toX: o.toX } : {}),
      ...(o.toY != null ? { toY: o.toY } : {}),
      ...(o.fromSelector ? { fromSelector: o.fromSelector } : {}),
      ...(o.toSelector ? { toSelector: o.toSelector } : {}),
      ...(o.fromRef ? { fromRef: o.fromRef } : {}),
      ...(o.toRef ? { toRef: o.toRef } : {}),
      ...(o.fromLocator ? { fromLocator: o.fromLocator } : {}),
      ...(o.toLocator ? { toLocator: o.toLocator } : {}),
      ...(Array.isArray(o.fromShadowPath) ? { fromShadowPath: o.fromShadowPath } : {}),
      ...(Array.isArray(o.toShadowPath) ? { toShadowPath: o.toShadowPath } : {}),
      ...(o.frameId != null ? { frameId: o.frameId } : {}),
      ...(o.allFrames !== undefined ? { allFrames: o.allFrames !== false } : {}),
      ...(o.autoFocus !== undefined ? { autoFocus: !!o.autoFocus } : {}),
      ...(o.restoreFocus !== undefined ? { restoreFocus: !!o.restoreFocus } : {}),
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
      steps: o.steps ?? 10,
      durationMs: o.durationMs ?? 240,
    };
  } else {
    const { steps = 10, durationMs = 240, wake: optWake = false, autoFocus, restoreFocus } = opts || {};
    wake = !!optWake;
    payload = {
      tabId,
      fromX: fromXOrOpts,
      fromY,
      toX,
      toY,
      steps,
      durationMs,
      ...(autoFocus !== undefined ? { autoFocus: !!autoFocus } : {}),
      ...(restoreFocus !== undefined ? { restoreFocus: !!restoreFocus } : {}),
      ...(wake ? { wake: true } : {}),
    };
  }
  return await rpc('drag', payload, autoWaitRpcTimeout(30000, autoWaitMs, wake));
}

export async function press(tabId, key, { autoFocus } = {}) {
  try {
    return await rpc('press', { tabId, key, ...(autoFocus !== undefined ? { autoFocus } : {}) }, 10000);
  } catch (e) {
    if (!/unknown method/i.test(e.message)) throw e;
    const map = { Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' }, Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 } };
    const spec = map[key] || { key, windowsVirtualKeyCode: key.charCodeAt(0), text: key.length === 1 ? key : undefined };
    await rpc('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', ...spec } });
    await rpc('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...spec } });
    return { pressed: key, _fallback: 'cdp' };
  }
}

export async function scroll(tabId, dy = 400, { x = 400, y = 400, dx = 0, mode = 'auto', selector = null, wake = false } = {}) {
  return await rpc(
    'scroll',
    { tabId, x, y, deltaX: dx, deltaY: dy, mode, ...(selector ? { selector } : {}), ...(wake ? { wake: true } : {}) },
    wake ? 30000 : 30000,
  );
}

export async function domClick(
  tabId,
  selector,
  { frameId = null, allFrames = true, locator = null, shadowPath = null, autoWaitMs, wake = false } = {},
) {
  return await rpc(
    'dom.click',
    {
      tabId,
      ...(selector ? { selector } : {}),
      ...(locator ? { locator } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      ...(frameId != null ? { frameId } : {}),
      allFrames: allFrames !== false,
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
    },
    autoWaitRpcTimeout(12000, autoWaitMs, wake),
  );
}

export async function capturePageAudio(
  tabId,
  {
    allFrames = true,
    triggerPlay = true,
    waitMs = 450,
    timeoutMs = 30000,
    selector = null,
    urlPattern = null,
    filename = null,
    remux = false,
    remuxFormat = 'mp4',
    maxSegments = null,
    concurrency = null,
    wake = false,
  } = {},
) {
  const effTimeoutMs = Number(timeoutMs) || 30000;
  return await rpc(
    'audio.capture',
    {
      tabId,
      allFrames: allFrames !== false,
      triggerPlay: triggerPlay !== false,
      waitMs: Number(waitMs) || 450,
      timeoutMs: effTimeoutMs,
      ...(selector ? { selector } : {}),
      ...(urlPattern ? { urlPattern } : {}),
      ...(filename ? { filename } : {}),
      ...(remux ? { remux: true, remuxFormat: String(remuxFormat || 'mp4') } : {}),
      ...(maxSegments != null ? { maxSegments: Number(maxSegments) } : {}),
      ...(concurrency != null ? { concurrency: Number(concurrency) } : {}),
      ...(wake ? { wake: true } : {}),
    },
    Math.max(35000, effTimeoutMs + (remux ? 65000 : 10000)),
  );
}

export async function cleanupDownloadedAudio({ filePath = null, filePaths = null, downloadId = null, all = false } = {}) {
  return await rpc(
    'audio.cleanup',
    {
      ...(filePath ? { filePath } : {}),
      ...(Array.isArray(filePaths) && filePaths.length ? { filePaths } : {}),
      ...(downloadId != null ? { downloadId } : {}),
      ...(all ? { all: true } : {}),
    },
    20000,
  );
}

export async function downloadStart({ url, tabId = null, filename = null, timeoutMs = 60000, frameId = null, wake = false } = {}) {
  const effTimeoutMs = Number(timeoutMs) || 60000;
  return await rpc(
    'download.start',
    {
      url,
      ...(tabId != null ? { tabId } : {}),
      ...(filename ? { filename } : {}),
      timeoutMs: effTimeoutMs,
      ...(frameId != null ? { frameId } : {}),
      ...(wake ? { wake: true } : {}),
    },
    Math.max(20000, effTimeoutMs + 10000),
  );
}

export async function downloadWaitClick({
  tabId = null,
  selector = null,
  urlPattern = null,
  filename = null,
  timeoutMs = 30000,
  frameId = null,
  allFrames = true,
  wake = false,
} = {}) {
  const effTimeoutMs = Number(timeoutMs) || 30000;
  return await rpc(
    'download.waitClick',
    {
      ...(tabId != null ? { tabId } : {}),
      ...(selector ? { selector } : {}),
      ...(urlPattern ? { urlPattern } : {}),
      ...(filename ? { filename } : {}),
      timeoutMs: effTimeoutMs,
      ...(frameId != null ? { frameId } : {}),
      allFrames: allFrames !== false,
      ...(wake ? { wake: true } : {}),
    },
    Math.max(20000, effTimeoutMs + 10000),
  );
}

export async function downloadList({ limit = 50 } = {}) {
  return await rpc('download.list', { limit: Number(limit) || 50 }, 15000);
}

export async function downloadCleanup({ filePath = null, filePaths = null, downloadId = null, all = false } = {}) {
  return await rpc(
    'download.cleanup',
    {
      ...(filePath ? { filePath } : {}),
      ...(Array.isArray(filePaths) && filePaths.length ? { filePaths } : {}),
      ...(downloadId != null ? { downloadId } : {}),
      ...(all ? { all: true } : {}),
    },
    20000,
  );
}

export async function navigate(tabId, url, timeoutMs = 30000) {
  return await rpc('nav', { tabId, url }, timeoutMs);
}

export async function goBack(tabId) {
  return await rpc('nav.history', { tabId, op: 'back' }, 15000);
}

export async function goForward(tabId) {
  return await rpc('nav.history', { tabId, op: 'forward' }, 15000);
}

export async function reload(tabId, { ignoreCache = false } = {}) {
  return await rpc('nav.history', { tabId, op: 'reload', ignoreCache }, 20000);
}

/* ----------------------------------------------------- 网络 / Console / 弹窗 / 存储 */

export async function netStart(tabId, { max = 200 } = {}) {
  return await rpc('net.start', { tabId, max }, 15000);
}
export async function netStop(tabId) {
  return await rpc('net.stop', { tabId }, 10000);
}
export async function netList(tabId, { filter = '', type = '', limit = 100, clear = false } = {}) {
  return await rpc('net.list', { tabId, filter, type, limit, clear }, 10000);
}
export async function netBody(tabId, requestId, { maxChars = 16000 } = {}) {
  return await rpc('net.body', { tabId, requestId, maxChars }, 20000);
}

export async function lightNetStart(
  tabId,
  { max = 200, maxBodyChars = 4000, includeStatic = false, filter = '', clear = true, wake = false } = {},
) {
  return await rpc(
    'net.lightStart',
    { tabId, max, maxBodyChars, includeStatic: !!includeStatic, filter, clear: clear !== false, ...(wake ? { wake: true } : {}) },
    wake ? 30000 : 12000,
  );
}

export async function lightNetStop(tabId, { clear = false, wake = false } = {}) {
  return await rpc('net.lightStop', { tabId, clear: !!clear, ...(wake ? { wake: true } : {}) }, wake ? 30000 : 10000);
}

export async function lightNetList(
  tabId,
  { filter = '', method = '', kind = '', limit = 100, clear = false, includeBodies = true, wake = false } = {},
) {
  return await rpc(
    'net.lightList',
    {
      tabId,
      filter,
      method,
      kind,
      limit,
      clear: !!clear,
      includeBodies: includeBodies !== false,
      ...(wake ? { wake: true } : {}),
    },
    wake ? 30000 : 12000,
  );
}

export async function mockAdd(
  tabId,
  {
    urlPattern,
    patternType = '',
    method = '',
    action = '',
    status = undefined,
    headers = null,
    body = undefined,
    json = undefined,
    isBase64 = false,
    block = false,
    errorReason = '',
    requestHeaders = null,
    overrideUrl = '',
    overrideMethod = '',
  } = {},
) {
  return await rpc(
    'mock.add',
    {
      tabId,
      urlPattern,
      ...(patternType ? { patternType } : {}),
      ...(method ? { method } : {}),
      ...(action ? { action } : {}),
      ...(status != null ? { status: Number(status) } : {}),
      ...(headers ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(json !== undefined ? { json } : {}),
      ...(isBase64 ? { isBase64: true } : {}),
      ...(block ? { block: true } : {}),
      ...(errorReason ? { errorReason } : {}),
      ...(requestHeaders ? { requestHeaders } : {}),
      ...(overrideUrl ? { overrideUrl } : {}),
      ...(overrideMethod ? { overrideMethod } : {}),
    },
    15000,
  );
}

export async function mockList(tabId) {
  return await rpc('mock.list', { tabId }, 10000);
}

export async function mockClear(tabId, { ruleId = null } = {}) {
  return await rpc('mock.clear', { tabId, ...(ruleId ? { ruleId } : {}) }, 10000);
}

export async function consoleStart(tabId, { max = 200 } = {}) {
  return await rpc('console.start', { tabId, max }, 15000);
}
export async function consoleStop(tabId) {
  return await rpc('console.stop', { tabId }, 10000);
}
export async function consoleList(tabId, { level = '', limit = 100, clear = false } = {}) {
  return await rpc('console.list', { tabId, level, limit, clear }, 10000);
}

export async function pageFetch(tabId, url, { method = 'GET', headers = null, body = null, maxChars = 8000, wake = false } = {}) {
  return await rpc('page.fetch', { tabId, url, method, headers, body, maxChars, ...(wake ? { wake: true } : {}) }, 30000);
}

export async function dialogConfig(tabId, { autoMode = null, promptText = '' } = {}) {
  return await rpc('dialog.config', { tabId, autoMode, promptText }, 10000);
}
export async function dialogStatus(tabId) {
  return await rpc('dialog.status', { tabId }, 10000);
}
export async function dialogHandle(tabId, { accept = true, promptText } = {}) {
  return await rpc('dialog.handle', { tabId, accept, ...(promptText !== undefined ? { promptText } : {}) }, 10000);
}

export async function storageGet(tabId, { area = 'local', key = null, includeValues = false, maxKeys = 100, wake = false } = {}) {
  return await rpc('storage.get', { tabId, area, key, includeValues, maxKeys, ...(wake ? { wake: true } : {}) }, wake ? 30000 : 10000);
}
export async function storageSet(tabId, { area = 'local', key, value = null, wake = false } = {}) {
  return await rpc('storage.set', { tabId, area, key, value, ...(wake ? { wake: true } : {}) }, wake ? 30000 : 10000);
}

export async function cookiesGet(tabId, { url = null, domain = null, all = false } = {}) {
  return await rpc('cookies.get', { tabId, ...(url ? { url } : {}), ...(domain ? { domain } : {}), all: !!all }, 15000);
}

export async function waitDom(
  tabId,
  { selector = null, hidden = false, text = null, url = null, locator = null, shadowPath = null, anyOf = null, timeoutMs = 15000, wake = false } = {},
) {
  try {
    return await rpc(
      'dom.wait',
      {
        tabId,
        selector,
        hidden: !!hidden,
        text,
        url,
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(Array.isArray(anyOf) && anyOf.length ? { anyOf } : {}),
        timeoutMs,
        ...(wake ? { wake: true } : {}),
      },
      Math.max(timeoutMs + 3000, wake ? 30000 : 0),
    );
  } catch (e) {
    if (!/unknown method/i.test(e.message)) throw e;
    return await waitFor(
      async () => {
        if (selector) {
          const exists = await evaluate(tabId, `!!document.querySelector(${JSON.stringify(selector)})`).then((r) => r.value);
          return hidden ? !exists : exists;
        }
        if (text) return await evaluate(tabId, `(document.body?.textContent||'').includes(${JSON.stringify(text)})`).then((r) => r.value);
        if (url) return await evaluate(tabId, `new RegExp(${JSON.stringify(url)}, 'i').test(location.href)`).then((r) => r.value);
        return false;
      },
      { timeoutMs, intervalMs: 120 },
    );
  }
}

/* --------------------------------------------------------------- 标签页 */

export async function createTabAt(url, { active = true } = {}) {
  const r = await rpc('tab.create', { url, active });
  if (r && r.id) await sleep(300);
  return (r && r.id) || 0;
}

export async function claimTab({
  tabId = null,
  url = null,
  active = false,
  agentId = defaultAgentId,
  ttlMs = null,
  force = false,
  label = '',
  group = undefined,
  groupTitle = '',
  groupColor = '',
  collapsed = undefined,
  settleMs = 80,
} = {}) {
  const owner = agentId || defaultAgentId || `cli-${process.pid}`;
  if (!defaultAgentId) setDefaultAgentId(owner);
  const res = await rpc(
    'tab.claim',
    {
      ...(tabId != null ? { tabId } : {}),
      ...(url ? { url } : {}),
      active: !!active,
      agentId: owner,
      ...(ttlMs != null ? { ttlMs } : {}),
      force: !!force,
      ...(label ? { label } : {}),
      ...(group !== undefined ? { group: !!group } : {}),
      ...(groupTitle ? { groupTitle } : {}),
      ...(groupColor ? { groupColor } : {}),
      ...(collapsed !== undefined ? { collapsed: !!collapsed } : {}),
    },
    15000,
    0,
    defaultClientId,
    owner,
    defaultBrowser,
  );
  if (res && res.created && url && settleMs > 0) await sleep(settleMs);
  return res;
}

export async function renewLease({ tabId, agentId = defaultAgentId, ttlMs = null, force = false } = {}) {
  return await rpc('tab.renew', {
    tabId,
    ...(agentId ? { agentId } : {}),
    ...(ttlMs != null ? { ttlMs } : {}),
    force: !!force,
  });
}

export async function releaseTab({
  tabId = null,
  agentId = defaultAgentId,
  all = false,
  close = false,
  force = false,
  ungroup = undefined,
} = {}) {
  return await rpc('tab.release', {
    ...(tabId != null ? { tabId } : {}),
    ...(agentId ? { agentId } : {}),
    all: !!all,
    close: !!close,
    force: !!force,
    ...(ungroup !== undefined ? { ungroup: !!ungroup } : {}),
  });
}

export async function listLeases({ agentId = '' } = {}) {
  return await rpc('tab.leases', { ...(agentId ? { agentId } : {}) });
}

export async function groupTabs({
  tabId = null,
  tabIds = null,
  groupId = null,
  title = undefined,
  label = undefined,
  agentId = undefined,
  color = undefined,
  collapsed = undefined,
  reuseByTitle = true,
} = {}) {
  return await rpc('tab.group', {
    ...(tabId != null ? { tabId } : {}),
    ...(Array.isArray(tabIds) && tabIds.length ? { tabIds } : {}),
    ...(groupId != null ? { groupId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(collapsed !== undefined ? { collapsed: !!collapsed } : {}),
    reuseByTitle: reuseByTitle !== false,
  });
}

export async function ungroupTabs({ tabId = null, tabIds = null } = {}) {
  return await rpc('tab.ungroup', {
    ...(tabId != null ? { tabId } : {}),
    ...(Array.isArray(tabIds) && tabIds.length ? { tabIds } : {}),
  });
}

export async function listTabGroups({ windowId = null, title = '', color = '' } = {}) {
  return await rpc('tab.groups', {
    ...(windowId != null ? { windowId } : {}),
    ...(title ? { title } : {}),
    ...(color ? { color } : {}),
  });
}

export async function recorderStart({ tabId = 'active', reset = true, includeStartNav = true } = {}) {
  return await rpc('recorder.start', { tabId, reset: reset !== false, includeStartNav: includeStartNav !== false });
}

export async function recorderStop() {
  return await rpc('recorder.stop', {});
}

export async function recorderStatus() {
  return await rpc('recorder.status', {});
}

export async function recorderClear() {
  return await rpc('recorder.clear', {});
}

export async function recorderExport({ format = 'mcp', tabId = null } = {}) {
  return await rpc('recorder.export', { format, ...(tabId != null ? { tabId } : {}) });
}

export async function closeTabs(tabIds) {
  const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter(Boolean);
  if (!ids.length) return { closed: [], count: 0 };
  try {
    return await rpc('tab.close', { tabIds: ids });
  } catch (e) {
    if (!/unknown method/i.test(String(e?.message || ''))) throw e;
    const closed = [];
    for (const id of ids) {
      try {
        await rpc(
          'cdp',
          {
            tabId: id,
            method: 'Runtime.evaluate',
            params: { expression: 'window.close()', userGesture: true, returnByValue: true },
          },
          8000,
        );
        closed.push(id);
      } catch {
        /* skip failed fallback tab */
      }
    }
    return { closed, count: closed.length, via: 'window.close' };
  }
}

export async function closeBlankTabs() {
  const tabs = await listTabs();
  const blanks = tabs.filter((t) => !t.url || t.url === 'about:blank');
  if (!blanks.length) return [];
  const r = await closeTabs(blanks.map((t) => t.id));
  return r.closed || [];
}

export async function detach(tabId) {
  return await rpc('tab.detach', { tabId });
}

export async function detachAll() {
  try {
    return await rpc('tab.detachAll', {});
  } catch (e) {
    if (!/unknown method/i.test(e.message)) throw e;
    const tabs = await listTabs();
    const detached = [];
    for (const t of tabs) {
      await rpc('tab.detach', { tabId: t.id }).catch(() => {});
      detached.push(t.id);
    }
    return { detached, count: detached.length, _fallback: 'per-tab' };
  }
}

/* --------------------------------------------------------------- 轮询 */

export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 120, label = '' } = {}) {
  const t0 = Date.now();
  let tries = 0;
  for (;;) {
    tries++;
    let v;
    try {
      v = await fn(tries);
    } catch {
      v = undefined;
    }
    if (v) return { ok: true, value: v, ms: Date.now() - t0, tries };
    if (Date.now() - t0 >= timeoutMs) return { ok: false, value: v, ms: Date.now() - t0, tries, label };
    await sleep(intervalMs);
  }
}
