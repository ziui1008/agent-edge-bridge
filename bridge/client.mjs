// client.mjs — Agent Edge Bridge 客户端库（零依赖 v2.0.0）
//
// 设计要点：
//   1) 默认走 windowFocusLock 自动短切前台截图，截完立刻切回，多 Agent 并发截图不卡死
//   2) click 单次 RPC + 内建按压抖动（不发 mouseMoved，避开 hidden 5s 卡顿）；scroll 后台自动降级 DOM 滚动
//   3) node:http Keep-Alive 连接池 + 复合 ${clientId}:${tabId} 独占租约 + 本机令牌自动鉴权 + /v2/* 协议支持

import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalToken } from './auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = (process.env.BRIDGE_HTTP || 'http://127.0.0.1:9224').replace(/\/$/, '');
function resolveAuthToken() {
  return readLocalToken().token;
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
  maxSockets: 32,
  maxFreeSockets: 16,
  scheduling: 'lifo',
  timeout: 55_000,
});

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

function request(method, path, { body, timeoutMs = 30000, headers: extraHeaders = null } = {}) {
  const url = new URL(BRIDGE + path);
  const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  const headers = {};
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  const authToken = resolveAuthToken();
  if (authToken) {
    headers.authorization = `Bearer ${authToken}`;
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v != null && v !== '') headers[k] = String(v);
    }
  }
  return new Promise((resolvePromise, reject) => {
    const sendOnce = (attempt) => {
      let gotResponse = false;
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname + url.search,
          method,
          agent: httpAgent,
          headers,
        },
        (res) => {
          gotResponse = true;
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = chunks.length === 1 ? chunks[0] : chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
            resolvePromise({ status: res.statusCode, buf });
          });
          res.on('error', reject);
        },
      );
      req.setNoDelay(true);
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`请求超时 ${timeoutMs}ms: ${method} ${path}`));
      });
      req.on('error', (err) => {
        if (
          attempt === 0 &&
          !gotResponse &&
          req.reusedSocket &&
          (err.code === 'ECONNRESET' || err.code === 'EPIPE' || /socket hang up/i.test(String(err.message || '')))
        ) {
          sendOnce(1);
          return;
        }
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    };
    sendOnce(0);
  });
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
  const effTimeoutMs = params?.wake === true ? Math.max(Number(timeoutMs) || 30000, 30000) : timeoutMs;
  const bodyObj = {
    method,
    params,
    timeoutMs: effTimeoutMs,
    ...(waitConnectMs > 0 ? { waitConnectMs } : {}),
    ...(effClientId ? { clientId: effClientId } : {}),
    ...(effBrowser ? { browser: effBrowser } : {}),
    ...(effAgent ? { agentId: effAgent } : {}),
  };
  const { status, buf } = await request('POST', '/rpc', {
    body: bodyObj,
    timeoutMs: effTimeoutMs + waitConnectMs + 2000,
    headers: effAgent ? { 'x-agent-id': effAgent } : null,
  });
  let body;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error(`桥返回的不是 JSON（HTTP ${status}）: ${buf.toString('utf8').slice(0, 200)}`);
  }
  if (!body.ok) {
    const err = new Error(body.error || `HTTP ${status}`);
    if (body.code) err.code = body.code;
    if (body.details) err.details = body.details;
    throw err;
  }
  return body.result;
}

export async function health() {
  const { buf } = await request('GET', '/health', { timeoutMs: 4000 });
  return JSON.parse(buf.toString('utf8'));
}

export async function v2Health() {
  const { status, buf } = await request('GET', '/v2/health', { timeoutMs: 4000 });
  const j = JSON.parse(buf.toString('utf8'));
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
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
  const j = JSON.parse(buf.toString('utf8'));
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
  const effTimeoutMs = params?.wake === true ? Math.max(Number(timeoutMs) || 30000, 30000) : timeoutMs;
  const bodyObj = {
    method,
    params,
    timeoutMs: effTimeoutMs,
    ...(waitConnectMs > 0 ? { waitConnectMs } : {}),
    ...(effClientId ? { clientId: effClientId } : {}),
    ...(effBrowser ? { browser: effBrowser } : {}),
    ...(effAgent ? { agentId: effAgent } : {}),
  };
  const { status, buf } = await request('POST', '/v2/rpc', {
    body: bodyObj,
    timeoutMs: effTimeoutMs + waitConnectMs + 2000,
    headers: effAgent ? { 'x-agent-id': effAgent } : null,
  });
  const j = JSON.parse(buf.toString('utf8'));
  if (!j.ok) {
    const err = new Error(j.error?.message || j.error || `HTTP ${status}`);
    if (j.error?.code) err.code = j.error.code;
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
  const j = JSON.parse(buf.toString('utf8'));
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
  const j = JSON.parse(buf.toString('utf8'));
  if (!j.ok) throw new Error(j.error || `HTTP ${status}`);
  return j;
}

export async function startBridgeDetached({ waitSec = 6 } = {}) {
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

    const outFd = openSync(logOut, 'a');
    const errFd = openSync(logErr, 'a');
    const child = spawn(process.execPath, [bridgePath, '--port', String(wsPort), '--http', String(httpPort)], {
      cwd: HERE,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
    child.unref();
    if (child.pid) {
      try {
        writeFileSync(pidFile, String(child.pid) + '\n', 'utf8');
      } catch {
        /* ignore */
      }
    }
  }

  const deadline = Date.now() + waitSec * 1000;
  let lastH = null;
  while (Date.now() < deadline) {
    try {
      lastH = await health();
      if (lastH && lastH.ok && lastH.extensionConnected) return lastH;
    } catch {
      /* starting */
    }
    await sleep(250);
  }
  return lastH;
}

export async function shutdownBridge() {
  const { status, buf } = await request('POST', '/shutdown', { body: {}, timeoutMs: 5000 });
  if (status >= 400) throw new Error(`关闭桥失败 HTTP ${status}: ${buf.toString('utf8')}`);
  return JSON.parse(buf.toString('utf8'));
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
  let h = null;
  try {
    h = await health();
  } catch {
    if (!autoStart) {
      throw new Error(`桥没在跑（${BRIDGE}）。启动：edge-ctl start  或  start-bridge.ps1`);
    }
    h = await startBridgeDetached({ waitSec });
    if (!h) {
      throw new Error(`自动启动桥失败（${BRIDGE}）。请查看 ${join(HERE, 'bridge.log.err')}`);
    }
  }
  if (!isTargetReadyInHealth(h, { clientId, browser })) {
    const deadline = Date.now() + waitSec * 1000;
    while (Date.now() < deadline) {
      await sleep(300);
      try {
        h = await health();
        if (isTargetReadyInHealth(h, { clientId, browser })) return h;
      } catch {
        /* ignore */
      }
    }
    const cid = String(clientId || '').trim();
    const br = normalizeBrowserName(browser);
    if (cid) {
      throw new Error(`桥在跑，但指定的扩展实例未连上（clientId=${cid}）。请确认目标浏览器已打开且扩展已启用。`);
    }
    if (br && br !== 'any' && br !== 'auto') {
      throw new Error(`桥在跑，但指定的浏览器扩展未连上（browser=${br}）。请确认目标浏览器已打开且「Agent Edge Bridge」已启用。`);
    }
    throw new Error('桥在跑，但扩展没连上。打开 Edge → edge://extensions → 确认「Agent Edge Bridge」已启用，再点扩展图标看状态。');
  }
  return h;
}

export async function listTabs(clientId = defaultClientId, browser = defaultBrowser) {
  const qs = new URLSearchParams();
  if (clientId) qs.set('clientId', String(clientId).trim());
  const br = normalizeBrowserName(browser);
  if (br) qs.set('browser', br);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { buf } = await request('GET', `/tabs${suffix}`, { timeoutMs: 10000 });
  const j = JSON.parse(buf.toString('utf8'));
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

export async function evaluate(tabId, expression, { retry = 2, timeoutMs = 20000 } = {}) {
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
        return { err: value.exceptionDetails.exception?.description || value.exceptionDetails.text || 'eval threw' };
      }
      return { value: value && value.result ? value.result.value : null };
    } catch (e) {
      if (a === retry) return { err: String(e.message || e) };
      await sleep(180);
    }
  }
  return { err: 'unreachable' };
}

export async function ev(tabId, expression, opt) {
  const r = await evaluate(tabId, expression, opt);
  return 'err' in r ? undefined : r.value;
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

export async function clip(
  tabId,
  { x, y, width, height, scale = 1.5, quality = 92, format = 'jpeg', fullPage = false, autoFocus = true, restoreFocus = true } = {},
) {
  const r = await captureScreenshotRpc(tabId, {
    format,
    ...(format === 'jpeg' ? { quality } : {}),
    fullPage: !!fullPage,
    clip: { x, y, width, height, scale },
    autoFocus: autoFocus !== false,
    restoreFocus: restoreFocus !== false,
  });
  return Buffer.from(r.data, 'base64');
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

    const r = await captureScreenshotRpc(tabId, {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      fullPage: !!fullPage,
      autoFocus: autoFocus !== false,
      restoreFocus: restoreFocus !== false,
    });
    const buf = Buffer.from(r.data, 'base64');
    return {
      buf,
      meta: { format, fullPage, marked: !!mark, ...(r.switchedFocus ? { switchedFocus: true } : {}) },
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
    wake ? 30000 : 12000,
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
      ...(selector ? { selector } : {}),
      ...(shadowPath ? { shadowPath } : {}),
      ...(locator ? { locator } : {}),
      ...(frameId != null ? { frameId } : {}),
      ...(frameOffset ? { frameOffset } : {}),
      ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
      ...(wake ? { wake: true } : {}),
    },
    wake ? Math.max(baseTimeout, 30000) : baseTimeout,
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
    wake ? 30000 : 12000,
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
    wake ? 30000 : 12000,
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

export async function typeText(tabId, text) {
  return await rpc('type', { tabId, text });
}

export async function fill(
  tabId,
  selector,
  text,
  { clear = true, frameId = null, allFrames = true, locator = null, shadowPath = null, autoWaitMs, wake = false } = {},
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
        text: strText,
        clear: clear !== false,
        ...(frameId != null ? { frameId } : {}),
        allFrames: allFrames !== false,
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      },
      wake ? 30000 : 15000,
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

export async function fillRef(tabId, ref, text, { clear = true, autoWaitMs, wake = false } = {}) {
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
          text: strText,
          clear: clear !== false,
          ...(item.frameId != null ? { frameId: item.frameId } : {}),
          allFrames: true,
          ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
          ...(wake ? { wake: true } : {}),
        },
        wake ? 30000 : 15000,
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
    wake ? 30000 : 15000,
  );
}

export async function uploadFiles(tabId, selector, files) {
  const absFiles = (Array.isArray(files) ? files : [files]).map((f) => resolve(String(f)));
  return await rpc('file.upload', { tabId, selector, files: absFiles }, 20000);
}

export async function drag(tabId, fromX, fromY, toX, toY, { steps = 10, durationMs = 240 } = {}) {
  return await rpc('drag', { tabId, fromX, fromY, toX, toY, steps, durationMs }, 30000);
}

export async function press(tabId, key) {
  try {
    return await rpc('press', { tabId, key }, 10000);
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
    wake ? 30000 : 12000,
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
    method = '',
    action = '',
    status = 200,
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
  { selector = null, hidden = false, text = null, url = null, locator = null, shadowPath = null, timeoutMs = 15000, wake = false } = {},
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

export async function releaseTab({ tabId = null, agentId = defaultAgentId, all = false, close = false, force = false } = {}) {
  return await rpc('tab.release', {
    ...(tabId != null ? { tabId } : {}),
    ...(agentId ? { agentId } : {}),
    all: !!all,
    close: !!close,
    force: !!force,
  });
}

export async function listLeases({ agentId = '' } = {}) {
  return await rpc('tab.leases', { ...(agentId ? { agentId } : {}) });
}

export async function closeTabs(tabIds) {
  const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter(Boolean);
  if (!ids.length) return { closed: [], count: 0 };
  try {
    return await rpc('tab.close', { tabIds: ids });
  } catch {
    const closed = [];
    for (const id of ids) {
      await rpc(
        'cdp',
        {
          tabId: id,
          method: 'Runtime.evaluate',
          params: { expression: 'window.close()', userGesture: true, returnByValue: true },
        },
        8000,
      ).catch(() => {});
      closed.push(id);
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
