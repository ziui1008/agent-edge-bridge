// background.js — Agent Edge Bridge（扩展侧 v1.6.0）
//
// 两条通道：
//   1) 轻量通道：chrome.scripting / chrome.tabs（dom.read / dom.snapshot / dom.fill / dom.wait / dom.locateText / dom.select / dom.click / audio.capture / audio.cleanup / page.fetch / storage / nav.history，不弹黄条）
//   2) 完整 CDP 通道：chrome.debugger（交互 / 自动切焦点截图 / PDF / 上传 / 拖拽 / 网络抓包 / Console 捕获 / 弹窗拦截）

const VERSION = '1.6.0';
const DEFAULT_WS = 'ws://127.0.0.1:9223';
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const PING_MS = 15000;
const PONG_TIMEOUT_MS = 25000;
const WAKE_PROBE_MS = 3000;
const MAX_REF_TABS = 32;

let clientId = '';
let socket = null;
let connecting = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let wakeProbeTimer = null;
let wsUrl = DEFAULT_WS;
let lastError = '';
let lastConnectedAt = 0;
let lastPongAt = 0;
let lastTickAt = 0;

const attached = new Set();
const attaching = new Map(); // tabId -> Promise
const enabledDomains = new Map(); // tabId -> Set<string>
const enablingDomains = new Map(); // "${tabId}:${domain}" -> Promise
const windowFocusStates = new Map(); // windowId -> { tail, waiters, savedActiveTabId, shouldRestore }

const netState = new Map(); // tabId -> { enabled, max, items, byId }
const consoleState = new Map(); // tabId -> { enabled, max, items }
const dialogState = new Map(); // tabId -> { autoMode, promptText, pending, history }
const snapshotRefs = new Map(); // tabId -> Map<ref, item> (LRU capped at MAX_REF_TABS)
const tabMuteLocks = new Map(); // tabId -> { count: number, wasMuted: boolean }
const pendingAudioRenames = new Map(); // token -> { targetFilename, resolveDownloadId }
const pendingDirectAudioByUrl = new Map(); // url -> [{ targetFilename, createdAt }]
const pendingDirectAudioById = new Map(); // downloadId -> { targetFilename, url }

const log = (...a) => console.log('[agent-bridge]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setSnapshotRefs(tabId, refMap) {
  snapshotRefs.delete(tabId);
  snapshotRefs.set(tabId, refMap);
  while (snapshotRefs.size > MAX_REF_TABS) {
    const oldest = snapshotRefs.keys().next().value;
    if (oldest === undefined) break;
    snapshotRefs.delete(oldest);
  }
}

/* --------------------------------------------------------------- 连接管理 */

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const exp = Math.min(reconnectAttempt, 5);
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** exp)) + Math.round(Math.random() * 400);
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

async function loadConfig() {
  try {
    const data = await chrome.storage.local.get(['wsUrl', 'clientId']);
    if (data.wsUrl) wsUrl = data.wsUrl;
    if (data.clientId) {
      clientId = data.clientId;
    } else {
      clientId = Math.random().toString(36).slice(2, 10);
      chrome.storage.local.set({ clientId }).catch(() => {});
    }
  } catch {
    if (!clientId) clientId = Math.random().toString(36).slice(2, 10);
  }
}

function clearTimers() {
  clearInterval(globalThis.__pingTimer);
  if (wakeProbeTimer) {
    clearTimeout(wakeProbeTimer);
    wakeProbeTimer = null;
  }
}

function forceReconnect(reason) {
  lastError = reason || '连接已失效，正在重连';
  reconnectAttempt = 0;
  clearTimers();
  try {
    socket && socket.close();
  } catch {
    /* ignore */
  }
  socket = null;
  connecting = false;
  connect();
}

function connect() {
  if (connecting || (socket && socket.readyState <= WebSocket.OPEN)) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearTimers();
  connecting = true;
  try {
    socket = new WebSocket(wsUrl);
  } catch (e) {
    connecting = false;
    lastError = String((e && e.message) || e);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    connecting = false;
    reconnectAttempt = 0;
    lastError = '';
    const now = Date.now();
    lastConnectedAt = now;
    lastPongAt = now;
    lastTickAt = now;
    log('connected to bridge at', wsUrl);
    send({
      type: 'hello',
      clientId: clientId || 'ext',
      ua: navigator.userAgent,
      version: chrome.runtime.getManifest().version || VERSION,
    });
    clearTimers();
    globalThis.__pingTimer = setInterval(() => {
      const tNow = Date.now();
      const gap = tNow - lastTickAt;
      lastTickAt = tNow;

      if (gap > PING_MS + 10_000) {
        send({ type: 'ping', wake: true, t: tNow });
        if (wakeProbeTimer) clearTimeout(wakeProbeTimer);
        wakeProbeTimer = setTimeout(() => {
          wakeProbeTimer = null;
          if (lastPongAt < tNow) {
            forceReconnect('休眠唤醒后心跳未响应，强制重连');
          }
        }, WAKE_PROBE_MS);
        return;
      }

      if (tNow - lastPongAt > PONG_TIMEOUT_MS) {
        forceReconnect('心跳超时，强制重连');
        return;
      }
      send({ type: 'ping', t: tNow });
    }, PING_MS);
  };

  socket.onclose = () => {
    connecting = false;
    clearTimers();
    scheduleReconnect();
  };

  socket.onerror = () => {
    lastError = 'WebSocket 连接失败（桥没启动？端口不对？）';
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  };

  socket.onmessage = (ev) => {
    lastPongAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'ping') {
      send({ type: 'pong', t: Date.now() });
      return;
    }
    if (msg.type === 'pong' || msg.type === 'welcome') return;
    if (!msg.id) return;
    handle(msg)
      .then((result) => send({ id: msg.id, ok: true, result }))
      .catch((err) => send({ id: msg.id, ok: false, error: String((err && err.message) || err) }));
  };
}

function send(obj) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

/* --------------------------------------------------------------- 调试器与事件 */

function clearTabState(tabId, { keepRefs = false } = {}) {
  attached.delete(tabId);
  enabledDomains.delete(tabId);
  const prefix = `${tabId}:`;
  for (const k of enablingDomains.keys()) {
    if (k.startsWith(prefix)) enablingDomains.delete(k);
  }
  netState.delete(tabId);
  consoleState.delete(tabId);
  dialogState.delete(tabId);
  if (!keepRefs) snapshotRefs.delete(tabId);
}

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  if (attaching.has(tabId)) return await attaching.get(tabId);

  const p = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      attached.add(tabId);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/already attached/i.test(msg)) {
        attached.add(tabId);
        return;
      }
      throw e;
    } finally {
      attaching.delete(tabId);
    }
  })();

  attaching.set(tabId, p);
  return await p;
}

async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/not attached|detached|target closed/i.test(msg)) {
      clearTabState(tabId, { keepRefs: true });
    }
    throw e;
  }
}

async function ensureDomain(tabId, domain, enableParams = {}) {
  await ensureAttached(tabId);
  let set = enabledDomains.get(tabId);
  if (!set) {
    set = new Set();
    enabledDomains.set(tabId, set);
  }
  if (set.has(domain)) return;

  const key = `${tabId}:${domain}`;
  if (enablingDomains.has(key)) return await enablingDomains.get(key);

  const p = (async () => {
    try {
      let cur = enabledDomains.get(tabId);
      if (cur && cur.has(domain)) return;
      await chrome.debugger.sendCommand({ tabId }, `${domain}.enable`, enableParams);
      cur = enabledDomains.get(tabId);
      if (!cur) {
        cur = new Set();
        enabledDomains.set(tabId, cur);
      }
      cur.add(domain);
    } finally {
      enablingDomains.delete(key);
    }
  })();

  enablingDomains.set(key, p);
  return await p;
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'set-cookie' || lk === 'cookie' || lk === 'authorization') {
      out[k] = '[redacted]';
    } else {
      out[k] = String(v).slice(0, 200);
    }
  }
  return out;
}

function formatRemoteObject(arg) {
  if (!arg || typeof arg !== 'object') return String(arg);
  if ('value' in arg) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.unserializableValue) return arg.unserializableValue;
  if (arg.description) return arg.description;
  return `[${arg.type || 'object'}]`;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null) return;

  // 1) 网络抓包缓冲
  const ns = netState.get(tabId);
  if (ns && ns.enabled) {
    if (method === 'Network.requestWillBeSent') {
      const entry = {
        requestId: params.requestId,
        url: params.request?.url || '',
        method: params.request?.method || 'GET',
        type: params.type || 'Other',
        ts: Date.now(),
        status: null,
        statusText: '',
        mimeType: '',
        failed: false,
      };
      ns.byId.set(entry.requestId, entry);
      ns.items.push(entry);
      while (ns.items.length > ns.max) {
        const old = ns.items.shift();
        if (old) ns.byId.delete(old.requestId);
      }
    } else if (method === 'Network.responseReceived') {
      const entry = ns.byId.get(params.requestId);
      if (entry && params.response) {
        entry.status = params.response.status;
        entry.statusText = params.response.statusText || '';
        entry.mimeType = params.response.mimeType || '';
        entry.headers = sanitizeHeaders(params.response.headers);
      }
    } else if (method === 'Network.loadingFailed') {
      const entry = ns.byId.get(params.requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = params.errorText || 'failed';
      }
    }
  }

  // 2) Console / 异常缓冲
  const cs = consoleState.get(tabId);
  if (cs && cs.enabled) {
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || []).map(formatRemoteObject).join(' ').slice(0, 1000);
      cs.items.push({ kind: 'console', level: params.type || 'log', text, ts: Date.now() });
      while (cs.items.length > cs.max) cs.items.shift();
    } else if (method === 'Runtime.exceptionThrown') {
      const det = params.exceptionDetails || {};
      const msg = det.exception?.description || det.text || 'uncaught exception';
      cs.items.push({ kind: 'exception', level: 'error', text: String(msg).slice(0, 1000), ts: Date.now() });
      while (cs.items.length > cs.max) cs.items.shift();
    }
  }

  // 3) 原生弹窗拦截
  if (method === 'Page.javascriptDialogOpening') {
    let ds = dialogState.get(tabId);
    if (!ds) {
      ds = { autoMode: null, promptText: '', pending: null, history: [] };
      dialogState.set(tabId, ds);
    }
    const info = {
      type: params.type || 'alert',
      message: params.message || '',
      defaultPrompt: params.defaultPrompt || '',
      url: params.url || '',
      ts: Date.now(),
    };
    ds.pending = info;
    ds.history.push(info);
    if (ds.history.length > 50) ds.history.shift();
    if (ds.autoMode === 'accept' || ds.autoMode === 'dismiss') {
      const accept = ds.autoMode === 'accept';
      chrome.debugger
        .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
          accept,
          ...(accept && info.type === 'prompt' ? { promptText: ds.promptText || info.defaultPrompt || '' } : {}),
        })
        .then(() => {
          if (ds.pending === info) ds.pending = null;
        })
        .catch(() => {});
    }
  } else if (method === 'Page.javascriptDialogClosed') {
    const ds = dialogState.get(tabId);
    if (ds) ds.pending = null;
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) clearTabState(source.tabId, { keepRefs: true });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabState(tabId);
  tabMuteLocks.delete(tabId);
  send({ type: 'tab.removed', tabId });
});

if (chrome.downloads && chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const hay = `${item.filename || ''} ${item.url || ''}`;
    const m = hay.match(/__agent_edge_audio_([a-z0-9]+)/i);
    if (m) {
      const entry = pendingAudioRenames.get(m[1]);
      if (!entry) return;
      try {
        suggest({ filename: entry.targetFilename, conflictAction: 'uniquify' });
      } catch {
        /* ignore */
      }
      if (typeof entry.resolveDownloadId === 'function') {
        entry.resolveDownloadId(item.id);
      }
      return;
    }

    let directEntry = pendingDirectAudioById.get(item.id);
    if (!directEntry && (!item.byExtensionId || item.byExtensionId === chrome.runtime.id)) {
      const urlQueue =
        (item.url && pendingDirectAudioByUrl.get(item.url)) ||
        (item.finalUrl && pendingDirectAudioByUrl.get(item.finalUrl));
      if (urlQueue && urlQueue.length) {
        directEntry = urlQueue[0];
      }
    }
    if (directEntry && directEntry.targetFilename) {
      try {
        suggest({ filename: directEntry.targetFilename, conflictAction: 'uniquify' });
      } catch {
        /* ignore */
      }
    }
  });
}

/* ----------------------------------------------------- 轻量脚本（无黄条） */

function pageReadFunc(selector, maxChars) {
  const dpr = window.devicePixelRatio || 1;
  let inFrame = false;
  let crossOriginFrame = false;
  if (window !== window.top) {
    inFrame = true;
    try {
      let cur = window;
      while (cur !== window.top) {
        if (!cur.frameElement || !cur.parent || !cur.parent.document) {
          crossOriginFrame = true;
          break;
        }
        cur = cur.parent;
      }
    } catch {
      crossOriginFrame = true;
    }
  }
  const base = {
    title: document.title,
    url: location.href,
    visibilityState: document.visibilityState,
    dpr,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
  };
  if (selector) {
    const el = document.querySelector(selector);
    if (!el) return { ...base, found: false };
    const r = el.getBoundingClientRect();
    const attrs = {};
    for (const a of el.attributes) attrs[a.name] = a.value.slice(0, 120);
    return {
      ...base,
      found: true,
      ...(inFrame ? { inFrame: true, crossOriginFrame } : {}),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').trim().slice(0, maxChars),
      value: 'value' in el ? String(el.value ?? '').slice(0, maxChars) : undefined,
      html: (el.outerHTML || '').slice(0, Math.min(maxChars, 2000)),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        cx: Math.round(r.left + r.width / 2),
        cy: Math.round(r.top + r.height / 2),
      },
      attrs,
    };
  }
  const text = (document.body ? document.body.innerText : document.documentElement?.innerText || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    ...base,
    textLength: text.length,
    truncated: text.length > maxChars,
    text: text.slice(0, maxChars),
  };
}

function pageSnapshotFunc(maxItems, viewportOnly, filterText, drawMarks, rootSelector) {
  const dpr = window.devicePixelRatio || 1;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const filterLower = String(filterText || '').trim().toLowerCase();

  const oldOverlay = document.getElementById('__agent_som_overlay');
  if (oldOverlay) oldOverlay.remove();

  let startRoot = document;
  if (rootSelector) {
    try {
      startRoot = document.querySelector(rootSelector);
    } catch {
      startRoot = null;
    }
    if (!startRoot) {
      return {
        title: document.title,
        url: location.href,
        visibilityState: document.visibilityState,
        dpr,
        viewport: { w: vw, h: vh },
        frameCount: 0,
        totalFound: 0,
        rootNotFound: true,
        items: [],
      };
    }
  }

  const SKIP_SUBTREE = {
    SCRIPT: 1,
    STYLE: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    SVG: 1,
    MATH: 1,
    HEAD: 1,
    OPTION: 1,
    OPTGROUP: 1,
  };

  function collectTextWithoutHiddenTags(el) {
    let out = '';
    const stack = [];
    for (let c = el.lastChild; c; c = c.previousSibling) stack.push(c);
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 3) {
        out += n.nodeValue;
      } else if (n.nodeType === 1 && !SKIP_SUBTREE[n.tagName]) {
        for (let c = n.lastChild; c; c = c.previousSibling) stack.push(c);
      }
    }
    return out;
  }

  function fastText(el) {
    const tag = el.tagName;
    let raw = '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '';
    } else if (tag === 'SELECT') {
      raw =
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        (el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '') ||
        '';
    } else {
      if (el.childElementCount === 0) {
        raw = el.textContent || '';
      } else if (el.querySelector && el.querySelector('style,script,noscript')) {
        raw = collectTextWithoutHiddenTags(el);
      } else {
        raw = el.textContent || '';
      }
      if (!raw || !raw.trim()) {
        raw = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      }
    }
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }

  function isUniqueMatch(scope, sel, el) {
    try {
      return scope.querySelector(sel) === el;
    } catch {
      return false;
    }
  }

  function uniqueSelector(el, rootDoc) {
    const scope = rootDoc || document;
    if (el.id) {
      const sel = '#' + cssEscapeIdent(el.id);
      if (scope === document) {
        if (scope.getElementById(el.id) === el) return sel;
      } else if (scope.querySelector && isUniqueMatch(scope, sel, el)) {
        return sel;
      }
    }
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) {
      const sel = `${tag}[name="${String(name).replace(/"/g, '\\"')}"]`;
      if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria.length <= 60) {
      const sel = `${tag}[aria-label="${String(aria).replace(/"/g, '\\"')}"]`;
      if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      const t = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + cssEscapeIdent(cur.id));
        break;
      }
      let prevCnt = 0;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) prevCnt++;
        sib = sib.previousElementSibling;
      }
      let hasNextSame = false;
      if (prevCnt === 0) {
        let ns = cur.nextElementSibling;
        while (ns) {
          if (ns.tagName === cur.tagName) {
            hasNextSame = true;
            break;
          }
          ns = ns.nextElementSibling;
        }
      }
      parts.unshift(prevCnt > 0 || hasNextSame ? `${t}:nth-of-type(${prevCnt + 1})` : t);
      cur = cur.parentElement;
      if (!cur || cur.nodeType !== 1 || cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
    }
    return parts.join(' > ');
  }

  const interactiveSel = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[onclick],[tabindex]';
  const inViewEntries = [];
  const offViewEntries = [];
  let totalFound = 0;
  let frameCount = 0;
  let hasCrossOriginFrames = false;
  const crossOriginIframes = [];
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';

  function walkRoot(root, win, offX, offY, inFrame, inShadow, depth) {
    if (!root || depth > 5 || inViewEntries.length >= maxItems) return;

    // 1) 直接由 C++ querySelectorAll 筛出交互节点，避免扫描成千上万个 div/span
    const matches = root.querySelectorAll(interactiveSel);
    totalFound += matches.length;
    for (let i = 0; i < matches.length; i++) {
      const el = matches[i];
      if (el.id === '__agent_som_overlay') continue;
      if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;

      let rawText;
      let placeholder;
      if (filterLower) {
        rawText = fastText(el);
        placeholder = el.getAttribute('placeholder') || '';
        const matchHay = `${el.tagName} ${el.getAttribute('role') || ''} ${rawText} ${placeholder}`.toLowerCase();
        if (!matchHay.includes(filterLower)) continue;
      }

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;

      const left = r.left + offX;
      const top = r.top + offY;
      const right = left + r.width;
      const bottom = top + r.height;
      const inViewport = bottom > 0 && right > 0 && top < vh && left < vw;
      if (viewportOnly && !inViewport) continue;
      if (!inViewport && inViewEntries.length + offViewEntries.length >= maxItems) continue;

      if (hasCheckVisibility) {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      } else {
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      }

      if (!filterLower) {
        rawText = fastText(el);
        placeholder = el.getAttribute('placeholder') || '';
      }

      const item = {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || undefined,
        type: el.getAttribute('type') || undefined,
        text: rawText || undefined,
        placeholder: placeholder || undefined,
        value: 'value' in el && el.tagName !== 'BUTTON' ? String(el.value ?? '').slice(0, 40) || undefined : undefined,
        checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
        inViewport,
        inFrame: inFrame || undefined,
        inShadow: inShadow || undefined,
        x: Math.round(left + r.width / 2),
        y: Math.round(top + r.height / 2),
        left: Math.round(left),
        top: Math.round(top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        selector: '',
      };
      const entry = { item, el, root };
      if (inViewport) {
        inViewEntries.push(entry);
        if (inViewEntries.length >= maxItems) break;
      } else {
        offViewEntries.push(entry);
      }
    }

    if (inViewEntries.length >= maxItems) return;

    // 2) 跳过 SVG/HEAD/STYLE/SCRIPT 等无关子树，仅穿透 Shadow DOM 与同源 iframe
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      if (inViewEntries.length >= maxItems) break;
      const node = stack.pop();
      if (node.shadowRoot) {
        walkRoot(node.shadowRoot, win, offX, offY, inFrame, true, depth + 1);
      }
      if (node.tagName === 'IFRAME') {
        let crossOrigin = false;
        let cdoc = null;
        let cwin = null;
        try {
          cdoc = node.contentDocument;
          cwin = node.contentWindow;
          if (!cdoc || !cwin) crossOrigin = true;
        } catch {
          crossOrigin = true;
        }
        const ir = node.getBoundingClientRect();
        const cs = win.getComputedStyle(node);
        if (cs.display !== 'none' && cs.visibility !== 'hidden' && ir.width >= 2 && ir.height >= 2) {
          const bl = parseFloat(cs.borderLeftWidth) || 0;
          const bt = parseFloat(cs.borderTopWidth) || 0;
          const pl = parseFloat(cs.paddingLeft) || 0;
          const pt = parseFloat(cs.paddingTop) || 0;
          const nextOffX = offX + ir.left + bl + pl;
          const nextOffY = offY + ir.top + bt + pt;
          if (!crossOrigin && cdoc && cwin) {
            frameCount++;
            walkRoot(cdoc, cwin, nextOffX, nextOffY, true, inShadow, depth + 1);
          } else {
            hasCrossOriginFrames = true;
            crossOriginIframes.push({
              src: node.getAttribute('src') || node.src || '',
              left: Math.round(nextOffX),
              top: Math.round(nextOffY),
              w: Math.round(ir.width),
              h: Math.round(ir.height),
            });
          }
        }
        continue;
      }
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
  }

  walkRoot(startRoot, window, 0, 0, false, false, 0);

  const winners = (viewportOnly ? inViewEntries : inViewEntries.concat(offViewEntries)).slice(0, maxItems);
  const items = new Array(winners.length);
  for (let i = 0; i < winners.length; i++) {
    const { item, el, root } = winners[i];
    item.selector = uniqueSelector(el, root);
    item.idx = i + 1;
    item.ref = `e${i + 1}`;
    items[i] = item;
  }

  if (drawMarks && items.length) {
    const ov = document.createElement('div');
    ov.id = '__agent_som_overlay';
    ov.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
    for (const it of items) {
      if (!it.inViewport) continue;
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${it.left}px;top:${it.top}px;width:${it.w}px;height:${it.h}px;border:1.5px solid #e11d48;box-sizing:border-box;background:rgba(225,29,72,0.06);`;
      const badge = document.createElement('span');
      badge.textContent = it.ref;
      const badgeTop = it.top >= 16 ? -15 : 0;
      badge.style.cssText = `position:absolute;left:0;top:${badgeTop}px;background:#e11d48;color:#fff;font:bold 11px/14px Consolas,monospace;padding:0 3px;border-radius:2px;white-space:nowrap;`;
      box.appendChild(badge);
      ov.appendChild(box);
    }
    (document.body || document.documentElement).appendChild(ov);
  }

  return {
    title: document.title,
    url: location.href,
    visibilityState: document.visibilityState,
    dpr,
    viewport: { w: vw, h: vh },
    frameCount,
    totalFound,
    hasCrossOriginFrames,
    crossOriginIframes,
    items,
  };
}

function pageDrawMarksFunc(items) {
  const oldOverlay = document.getElementById('__agent_som_overlay');
  if (oldOverlay) oldOverlay.remove();
  if (!Array.isArray(items) || !items.length) return { drawn: 0 };
  const ov = document.createElement('div');
  ov.id = '__agent_som_overlay';
  ov.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
  let count = 0;
  for (const it of items) {
    if (!it || !it.inViewport) continue;
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;left:${it.left}px;top:${it.top}px;width:${it.w}px;height:${it.h}px;border:1.5px solid #e11d48;box-sizing:border-box;background:rgba(225,29,72,0.06);`;
    const badge = document.createElement('span');
    badge.textContent = it.ref || '';
    const badgeTop = it.top >= 16 ? -15 : 0;
    badge.style.cssText = `position:absolute;left:0;top:${badgeTop}px;background:#e11d48;color:#fff;font:bold 11px/14px Consolas,monospace;padding:0 3px;border-radius:2px;white-space:nowrap;`;
    box.appendChild(badge);
    ov.appendChild(box);
    count++;
  }
  if (count > 0) {
    (document.body || document.documentElement).appendChild(ov);
  }
  return { drawn: count };
}

function pageSnapshotChildFrameFunc(maxItems, viewportOnly, filterText) {
  if (window === window.top) return { skipped: true };
  let reachableFromTop = true;
  try {
    let cur = window;
    while (cur !== window.top) {
      const fe = cur.frameElement;
      if (!fe || !cur.parent || !cur.parent.document) {
        reachableFromTop = false;
        break;
      }
      cur = cur.parent;
    }
  } catch {
    reachableFromTop = false;
  }
  if (reachableFromTop) return { skipped: true };

  const filterLower = String(filterText || '').trim().toLowerCase();
  const SKIP_SUBTREE = {
    SCRIPT: 1,
    STYLE: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    SVG: 1,
    MATH: 1,
    HEAD: 1,
    OPTION: 1,
    OPTGROUP: 1,
  };
  function collectTextWithoutHiddenTags(el) {
    let out = '';
    const stack = [];
    for (let c = el.lastChild; c; c = c.previousSibling) stack.push(c);
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1 && !SKIP_SUBTREE[n.tagName]) {
        for (let c = n.lastChild; c; c = c.previousSibling) stack.push(c);
      }
    }
    return out;
  }
  function fastText(el) {
    const tag = el.tagName;
    let raw = '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '';
    } else if (tag === 'SELECT') {
      raw =
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        (el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '') ||
        '';
    } else {
      if (el.childElementCount === 0) raw = el.textContent || '';
      else if (el.querySelector && el.querySelector('style,script,noscript')) raw = collectTextWithoutHiddenTags(el);
      else raw = el.textContent || '';
      if (!raw || !raw.trim()) raw = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    }
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function isUniqueMatch(scope, sel, el) {
    try {
      return scope.querySelector(sel) === el;
    } catch {
      return false;
    }
  }
  function uniqueSelector(el, rootDoc) {
    const scope = rootDoc || document;
    if (el.id) {
      const sel = '#' + cssEscapeIdent(el.id);
      if (scope === document) {
        if (scope.getElementById(el.id) === el) return sel;
      } else if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) {
      const sel = `${tag}[name="${String(name).replace(/"/g, '\\"')}"]`;
      if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria.length <= 60) {
      const sel = `${tag}[aria-label="${String(aria).replace(/"/g, '\\"')}"]`;
      if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      const t = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + cssEscapeIdent(cur.id));
        break;
      }
      let prevCnt = 0;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) prevCnt++;
        sib = sib.previousElementSibling;
      }
      let hasNextSame = false;
      if (prevCnt === 0) {
        let ns = cur.nextElementSibling;
        while (ns) {
          if (ns.tagName === cur.tagName) {
            hasNextSame = true;
            break;
          }
          ns = ns.nextElementSibling;
        }
      }
      parts.unshift(prevCnt > 0 || hasNextSame ? `${t}:nth-of-type(${prevCnt + 1})` : t);
      cur = cur.parentElement;
      if (!cur || cur.nodeType !== 1 || cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
    }
    return parts.join(' > ');
  }

  const interactiveSel = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[onclick],[tabindex]';
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';
  const entries = [];
  let totalFound = 0;

  function walkChild(root, inShadow, depth) {
    if (!root || depth > 4 || entries.length >= maxItems) return;
    const matches = root.querySelectorAll(interactiveSel);
    totalFound += matches.length;
    for (let i = 0; i < matches.length; i++) {
      if (entries.length >= maxItems) break;
      const el = matches[i];
      if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;
      let rawText;
      let placeholder;
      if (filterLower) {
        rawText = fastText(el);
        placeholder = el.getAttribute('placeholder') || '';
        const matchHay = `${el.tagName} ${el.getAttribute('role') || ''} ${rawText} ${placeholder}`.toLowerCase();
        if (!matchHay.includes(filterLower)) continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (hasCheckVisibility) {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      } else {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
      }
      if (!filterLower) {
        rawText = fastText(el);
        placeholder = el.getAttribute('placeholder') || '';
      }
      entries.push({
        item: {
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || undefined,
          type: el.getAttribute('type') || undefined,
          text: rawText || undefined,
          placeholder: placeholder || undefined,
          value: 'value' in el && el.tagName !== 'BUTTON' ? String(el.value ?? '').slice(0, 40) || undefined : undefined,
          checked: typeof el.checked === 'boolean' ? el.checked : undefined,
          disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
          inViewport: true,
          inFrame: true,
          crossOriginFrame: true,
          inShadow: inShadow || undefined,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          left: Math.round(r.left),
          top: Math.round(r.top),
          w: Math.round(r.width),
          h: Math.round(r.height),
          selector: uniqueSelector(el, root),
        },
      });
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length && entries.length < maxItems) {
      const node = stack.pop();
      if (node.shadowRoot) walkChild(node.shadowRoot, true, depth + 1);
      if (node.tagName === 'IFRAME') continue;
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
  }

  walkChild(document, false, 0);
  return {
    skipped: false,
    url: location.href,
    totalFound,
    items: entries.map((e) => e.item),
  };
}

function pageGetIframeOffsetFunc(frameUrl, scrollIntoViewFirst) {
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  const iframes = [];
  function collectIframes(root, win, offX, offY, depth) {
    if (!root || depth > 5) return;
    const list = root.querySelectorAll ? root.querySelectorAll('iframe') : [];
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      iframes.push({ node, win, offX, offY });
      try {
        if (node.contentDocument && node.contentWindow) {
          const ir = node.getBoundingClientRect();
          const cs = win.getComputedStyle(node);
          const bl = parseFloat(cs.borderLeftWidth) || 0;
          const bt = parseFloat(cs.borderTopWidth) || 0;
          const pl = parseFloat(cs.paddingLeft) || 0;
          const pt = parseFloat(cs.paddingTop) || 0;
          collectIframes(node.contentDocument, node.contentWindow, offX + ir.left + bl + pl, offY + ir.top + bt + pt, depth + 1);
        }
      } catch {
        /* cross-origin */
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const n = stack.pop();
      if (n.shadowRoot) collectIframes(n.shadowRoot, win, offX, offY, depth + 1);
      for (let c = n.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
  }
  collectIframes(document, window, 0, 0, 0);
  if (!iframes.length) return { offX: 0, offY: 0, matched: false };

  let target = null;
  if (frameUrl) {
    const targetLower = String(frameUrl).toLowerCase();
    for (const entry of iframes) {
      const rawSrc = entry.node.getAttribute('src') || entry.node.src || '';
      if (!rawSrc) continue;
      let absSrc = rawSrc;
      try {
        absSrc = new URL(rawSrc, location.href).href;
      } catch {
        /* ignore */
      }
      if (absSrc.toLowerCase() === targetLower || rawSrc.toLowerCase() === targetLower) {
        target = entry;
        break;
      }
    }
    if (!target) {
      for (const entry of iframes) {
        const rawSrc = entry.node.getAttribute('src') || entry.node.src || '';
        if (rawSrc && (targetLower.includes(rawSrc.toLowerCase()) || rawSrc.toLowerCase().includes(targetLower))) {
          target = entry;
          break;
        }
      }
    }
  }
  if (!target && iframes.length === 1) target = iframes[0];
  if (!target) return { offX: 0, offY: 0, matched: false };

  if (scrollIntoViewFirst) {
    try {
      target.node.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* ignore */
    }
  }
  const ir = target.node.getBoundingClientRect();
  const cs = target.win.getComputedStyle(target.node);
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const pl = parseFloat(cs.paddingLeft) || 0;
  const pt = parseFloat(cs.paddingTop) || 0;
  return {
    offX: Math.round(target.offX + ir.left + bl + pl),
    offY: Math.round(target.offY + ir.top + bt + pt),
    matched: true,
  };
}

function pageUnmarkFunc() {
  const ov = document.getElementById('__agent_som_overlay');
  if (ov) {
    ov.remove();
    return { removed: true };
  }
  return { removed: false };
}

function pageLocateFunc(selector, mode, clear) {
  const SKIP_SUBTREE = {
    SCRIPT: 1,
    STYLE: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    SVG: 1,
    MATH: 1,
    HEAD: 1,
    OPTION: 1,
    OPTGROUP: 1,
  };

  function findDeep(root, win, offX, offY, inFrame, inShadow, depth, frameChain) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return { el: hit, win, offX, offY, inFrame, inShadow, frameChain };
    } catch {
      /* ignore */
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        const s = findDeep(node.shadowRoot, win, offX, offY, inFrame, true, depth + 1, frameChain);
        if (s) return s;
      }
      if (node.tagName === 'IFRAME') {
        try {
          const cdoc = node.contentDocument;
          const cwin = node.contentWindow;
          if (cdoc && cwin) {
            const ir = node.getBoundingClientRect();
            const cs = win.getComputedStyle(node);
            const bl = parseFloat(cs.borderLeftWidth) || 0;
            const bt = parseFloat(cs.borderTopWidth) || 0;
            const pl = parseFloat(cs.paddingLeft) || 0;
            const pt = parseFloat(cs.paddingTop) || 0;
            const nextChain = frameChain.concat({ node, win });
            const s = findDeep(cdoc, cwin, offX + ir.left + bl + pl, offY + ir.top + bt + pt, true, inShadow, depth + 1, nextChain);
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  const found = findDeep(document, window, 0, 0, false, false, 0, []);
  if (!found) return null;
  const { el, inFrame, inShadow, frameChain } = found;
  el.scrollIntoView({ block: 'center', inline: 'center' });

  // scrollIntoView 可能移动外层或 iframe 坐标；直接按 frameChain 重算偏移，避免二次全 DOM 遍历
  let offX = 0;
  let offY = 0;
  for (let i = 0; i < frameChain.length; i++) {
    const { node, win } = frameChain[i];
    const ir = node.getBoundingClientRect();
    const cs = win.getComputedStyle(node);
    offX += ir.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
    offY += ir.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
  }
  const r = el.getBoundingClientRect();
  const left = r.left + offX;
  const top = r.top + offY;

  let focused = false;
  let isNativeInput = false;
  if (mode === 'fillPrep') {
    el.focus();
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    focused = rootNode && rootNode.activeElement ? rootNode.activeElement === el : document.activeElement === el;
    isNativeInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    if (clear && 'value' in el) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  return {
    cx: Math.round(left + r.width / 2),
    cy: Math.round(top + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height),
    inFrame,
    inShadow,
    ...(mode === 'fillPrep' ? { focused, isNativeInput } : {}),
  };
}

function pageLocateTextFunc(needle, exact) {
  const SKIP_SUBTREE = {
    SCRIPT: 1,
    STYLE: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    SVG: 1,
    MATH: 1,
    HEAD: 1,
    OPTION: 1,
    OPTGROUP: 1,
  };
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const target = norm(needle);
  if (!target) return null;

  const candSel = 'a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,span,div';
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';
  let best = null;

  function scanRoot(root, win, inFrame, inShadow, depth, frameChain) {
    if (!root || depth > 5) return;
    const cands = root.querySelectorAll(candSel);
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      if (el.id === '__agent_som_overlay') continue;
      // 先在文本层过滤，命中后再测布局，避免整页调用 getBoundingClientRect
      const raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.value || el.textContent || '';
      const t = norm(raw);
      if (!t) continue;
      const matched = exact ? t === target : t.includes(target);
      if (!matched) continue;
      if (best && t.length > best.len) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (hasCheckVisibility) {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      } else {
        const st = win.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
      }
      const area = r.width * r.height;
      if (!best || t.length < best.len || (t.length === best.len && area < best.area)) {
        best = { el, len: t.length, area, text: t, inFrame, inShadow, frameChain };
      }
    }

    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        scanRoot(node.shadowRoot, win, inFrame, true, depth + 1, frameChain);
      }
      if (node.tagName === 'IFRAME') {
        try {
          const cdoc = node.contentDocument;
          const cwin = node.contentWindow;
          if (cdoc && cwin) {
            const ir = node.getBoundingClientRect();
            const cs = win.getComputedStyle(node);
            if (cs.display !== 'none' && cs.visibility !== 'hidden' && ir.width >= 2 && ir.height >= 2) {
              scanRoot(cdoc, cwin, true, inShadow, depth + 1, frameChain.concat({ node, win }));
            }
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
  }

  scanRoot(document, window, false, false, 0, []);
  if (!best) return null;

  best.el.scrollIntoView({ block: 'center', inline: 'center' });
  let offX = 0;
  let offY = 0;
  for (let i = 0; i < best.frameChain.length; i++) {
    const { node, win } = best.frameChain[i];
    const ir = node.getBoundingClientRect();
    const cs = win.getComputedStyle(node);
    offX += ir.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
    offY += ir.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
  }
  const r = best.el.getBoundingClientRect();
  return {
    cx: Math.round(r.left + offX + r.width / 2),
    cy: Math.round(r.top + offY + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height),
    matched: best.text.slice(0, 60),
    inFrame: best.inFrame,
    inShadow: best.inShadow,
  };
}

async function pageWaitFunc(opts) {
  const { selector = null, hidden = false, text = null, url = null } = opts || {};
  const timeoutMs = Math.max(100, Math.min(60000, Number(opts?.timeoutMs || 15000)));
  const t0 = Date.now();
  let tries = 0;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  let urlRe = null;
  if (url) {
    try {
      urlRe = new RegExp(url, 'i');
    } catch {
      urlRe = null;
    }
  }

  function deepQuery(root, sel, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(sel);
      if (hit) return hit;
    } catch {
      return null;
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        const s = deepQuery(node.shadowRoot, sel, depth + 1);
        if (s) return s;
      }
      if (node.tagName === 'IFRAME') {
        try {
          if (node.contentDocument) {
            const s = deepQuery(node.contentDocument, sel, depth + 1);
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  function isElementVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  }

  function check() {
    tries++;
    if (selector) {
      const el = deepQuery(document, selector, 0);
      return hidden ? !el || !isElementVisible(el) : !!el;
    }
    if (text) {
      return (document.body ? document.body.textContent : document.documentElement?.textContent || '').includes(text);
    }
    if (url) {
      return urlRe ? urlRe.test(location.href) : location.href.toLowerCase().includes(String(url).toLowerCase());
    }
    return false;
  }

  const firstVal = check();
  if (firstVal) return { ok: true, value: firstVal, ms: Date.now() - t0, tries };

  return await new Promise((resolve) => {
    let done = false;
    let obs = null;
    let pollTimer = null;
    let endTimer = null;

    const finish = (ok) => {
      if (done) return;
      done = true;
      if (obs) {
        try {
          obs.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (pollTimer) clearInterval(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      resolve({ ok, value: ok, ms: Date.now() - t0, tries });
    };

    const tick = () => {
      if (!done && check()) finish(true);
    };

    if (typeof MutationObserver !== 'undefined' && document.documentElement && (selector || text)) {
      obs = new MutationObserver(tick);
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: !!selector,
        characterData: !!text,
      });
    }
    pollTimer = setInterval(tick, 120);
    endTimer = setTimeout(() => finish(false), timeoutMs);
  });
}

function pageEnsureScrollFunc(x, y) {
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  let curX = x;
  let curY = y;
  if (curY < 0 || curY >= vh || curX < 0 || curX >= vw) {
    const targetTop = Math.max(0, window.scrollY + curY - Math.round(vh / 2));
    const targetLeft = Math.max(0, window.scrollX + curX - Math.round(vw / 2));
    const dx = targetLeft - window.scrollX;
    const dy = targetTop - window.scrollY;
    window.scrollTo(targetLeft, targetTop);
    curX -= dx;
    curY -= dy;
  }
  return { x: Math.round(curX), y: Math.round(curY), inViewport: true };
}

async function pageFetchFunc(url, method, headers, body, maxChars) {
  const init = {
    method: method || 'GET',
    credentials: 'include',
  };
  if (headers && typeof headers === 'object' && Object.keys(headers).length) {
    init.headers = headers;
  }
  if (body != null && init.method !== 'GET' && init.method !== 'HEAD') {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const resp = await fetch(url, init);
  const text = await resp.text();
  return {
    ok: resp.ok,
    status: resp.status,
    statusText: resp.statusText,
    url: resp.url,
    contentType: resp.headers.get('content-type') || '',
    length: text.length,
    truncated: text.length > maxChars,
    body: text.slice(0, maxChars),
  };
}

function pageSelectFunc(selector, value, label, index) {
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  function findSelect(root, win, inFrame, inShadow, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return { el: hit, win, inFrame, inShadow };
    } catch {
      /* ignore */
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findSelect(el.shadowRoot, win, inFrame, true, depth + 1);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findSelect(el.contentDocument, el.contentWindow, true, inShadow, depth + 1);
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  const found = findSelect(document, window, window !== window.top, false, 0);
  if (!found || !found.el || found.el.tagName !== 'SELECT') {
    return { ok: false, notFound: true, error: `找不到 <select> 元素: ${selector}` };
  }
  const { el: sel, win, inFrame, inShadow } = found;
  const opts = Array.from(sel.options);
  let targetIdx = -1;
  if (index != null && Number.isInteger(index) && index >= 0 && index < opts.length) {
    targetIdx = index;
  } else if (value != null) {
    targetIdx = opts.findIndex((o) => o.value === String(value));
  } else if (label != null) {
    const lb = String(label).trim();
    targetIdx = opts.findIndex((o) => o.text.trim() === lb || o.text.trim().includes(lb));
  }
  if (targetIdx < 0) {
    return {
      ok: false,
      notFound: false,
      optionNotFound: true,
      error: '未找到匹配的 option',
      available: opts.slice(0, 30).map((o, i) => ({ index: i, value: o.value, label: o.text.trim() })),
    };
  }
  try {
    sel.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }
  try {
    if (typeof sel.focus === 'function') sel.focus({ preventScroll: true });
    sel.dispatchEvent(new win.FocusEvent('focus', { bubbles: false, composed: true }));
    sel.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true, composed: true }));
  } catch {
    /* ignore */
  }
  const prevValue = String(sel.value ?? '');
  const nextValue = opts[targetIdx].value;
  sel.selectedIndex = targetIdx;
  const desc = win.HTMLSelectElement && Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
  if (desc && desc.set) desc.set.call(sel, nextValue);
  else sel.value = nextValue;
  if (sel._valueTracker && typeof sel._valueTracker.setValue === 'function') {
    sel._valueTracker.setValue(prevValue === nextValue && nextValue !== '' ? '' : prevValue);
  }
  try {
    sel.dispatchEvent(new win.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: nextValue }));
  } catch {
    sel.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
  }
  sel.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
  try {
    if (typeof sel.blur === 'function') sel.blur();
    sel.dispatchEvent(new win.FocusEvent('blur', { bubbles: false, composed: true }));
    sel.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true, composed: true }));
  } catch {
    /* ignore */
  }
  return {
    ok: true,
    index: targetIdx,
    value: nextValue,
    label: opts[targetIdx].text.trim(),
    ...(inFrame ? { inFrame: true } : {}),
    ...(inShadow ? { inShadow: true } : {}),
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

function pageStorageGetFunc(area, key, includeValues, maxKeys) {
  const store = area === 'session' ? window.sessionStorage : window.localStorage;
  if (key != null) {
    const val = store.getItem(String(key));
    return {
      area: area === 'session' ? 'session' : 'local',
      key: String(key),
      exists: val !== null,
      length: val === null ? 0 : val.length,
      value: val,
    };
  }
  const keys = [];
  for (let i = 0; i < store.length && keys.length < maxKeys; i++) {
    const k = store.key(i);
    const v = store.getItem(k);
    keys.push(
      includeValues
        ? { key: k, length: v ? v.length : 0, value: v ? v.slice(0, 500) : '' }
        : { key: k, length: v ? v.length : 0 },
    );
  }
  return { area: area === 'session' ? 'session' : 'local', total: store.length, keys };
}

function pageStorageSetFunc(area, key, value) {
  const store = area === 'session' ? window.sessionStorage : window.localStorage;
  if (value === null) {
    store.removeItem(String(key));
    return { area: area === 'session' ? 'session' : 'local', key: String(key), removed: true };
  }
  store.setItem(String(key), String(value));
  return { area: area === 'session' ? 'session' : 'local', key: String(key), length: String(value).length };
}

function pageScrollFunc(dx, dy, selector) {
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  function findEl(root, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return hit;
    } catch {
      /* ignore */
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findEl(el.shadowRoot, depth + 1);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) {
            const s = findEl(el.contentDocument, depth + 1);
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  if (selector) {
    const el = findEl(document, 0);
    if (!el) return { scrolled: false, via: 'dom', error: `找不到滚动容器: ${selector}` };
    if (typeof el.scrollBy === 'function') el.scrollBy(dx, dy);
    else {
      el.scrollLeft += dx;
      el.scrollTop += dy;
    }
    return { scrolled: true, via: 'dom', selector, scrollTop: Math.round(el.scrollTop || 0), scrollLeft: Math.round(el.scrollLeft || 0) };
  }
  window.scrollBy(dx, dy);
  return { scrolled: true, via: 'dom', x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
}

function pageDomClickFunc(selector) {
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  function findDeep(root, win, inFrame, inShadow, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return { el: hit, win, inFrame, inShadow };
    } catch {
      /* ignore */
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findDeep(el.shadowRoot, win, inFrame, true, depth + 1);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findDeep(el.contentDocument, el.contentWindow, true, inShadow, depth + 1);
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  const found = findDeep(document, window, window !== window.top, false, 0);
  if (!found) return { clicked: false, notFound: true };
  const { el, win, inFrame, inShadow } = found;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }
  try {
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
  const r = el.getBoundingClientRect();
  const cx = Math.round(r.left + r.width / 2);
  const cy = Math.round(r.top + r.height / 2);
  if (typeof win.PointerEvent === 'function') {
    for (const type of ['pointerdown', 'pointerup']) {
      try {
        el.dispatchEvent(
          new win.PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: cx,
            clientY: cy,
            button: 0,
            buttons: type === 'pointerdown' ? 1 : 0,
            pointerId: 1,
            pointerType: 'mouse',
            view: win,
          }),
        );
      } catch {
        /* ignore */
      }
    }
  }
  for (const type of ['mousedown', 'mouseup']) {
    try {
      el.dispatchEvent(
        new win.MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: cx,
          clientY: cy,
          button: 0,
          buttons: type === 'mousedown' ? 1 : 0,
          view: win,
        }),
      );
    } catch {
      /* ignore */
    }
  }
  if (typeof el.click === 'function') {
    el.click();
  } else {
    el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, view: win }));
  }
  const text = String(el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return {
    clicked: true,
    via: 'dom',
    tag: el.tagName.toLowerCase(),
    ...(text ? { text } : {}),
    ...(inFrame ? { inFrame: true } : {}),
    ...(inShadow ? { inShadow: true } : {}),
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

function pageDomFillFunc(selector, text, clear) {
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  function findDeep(root, win, inFrame, inShadow, depth, frameChain) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return { el: hit, win, inFrame, inShadow, frameChain };
    } catch {
      /* ignore */
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findDeep(el.shadowRoot, win, inFrame, true, depth + 1, frameChain);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findDeep(el.contentDocument, el.contentWindow, true, inShadow, depth + 1, frameChain.concat({ node: el, win }));
            if (s) return s;
          }
        } catch {
          /* cross-origin */
        }
        continue;
      }
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  const found = findDeep(document, window, window !== window.top, false, 0, []);
  if (!found) return { found: false, notFound: true };
  const { el, win, inFrame, inShadow, frameChain } = found;
  const tag = el.tagName.toLowerCase();
  const strText = String(text ?? '');
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }

  const nonTextInput = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden']);
  const isNativeText =
    el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !nonTextInput.has(String(el.type || 'text').toLowerCase()));

  if (isNativeText) {
    try {
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.dispatchEvent(new win.FocusEvent('focus', { bubbles: false, composed: true }));
      el.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true, composed: true }));
    } catch {
      /* ignore */
    }
    const prevValue = String(el.value ?? '');
    const targetVal = clear !== false ? strText : prevValue + strText;
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(el, targetVal);
    else el.value = targetVal;
    if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
      el._valueTracker.setValue(prevValue === targetVal && targetVal !== '' ? '' : prevValue);
    }
    try {
      el.dispatchEvent(
        new win.InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: strText === '' && clear !== false ? 'deleteContentBackward' : 'insertText',
          data: strText,
        }),
      );
    } catch {
      el.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
    try {
      if (typeof el.blur === 'function') el.blur();
      el.dispatchEvent(new win.FocusEvent('blur', { bubbles: false, composed: true }));
      el.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true, composed: true }));
    } catch {
      /* ignore */
    }
    return {
      found: true,
      filled: true,
      via: 'dom',
      tag,
      length: targetVal.length,
      inFrame: !!inFrame,
      inShadow: !!inShadow,
      ...(window !== window.top ? { frameUrl: location.href } : {}),
    };
  }

  if (el.isContentEditable) {
    try {
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.dispatchEvent(new win.FocusEvent('focus', { bubbles: false, composed: true }));
      el.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true, composed: true }));
    } catch {
      /* ignore */
    }
    const prevText = String(el.textContent ?? '');
    const targetVal = clear !== false ? strText : prevText + strText;
    el.textContent = targetVal;
    try {
      el.dispatchEvent(
        new win.InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: strText === '' && clear !== false ? 'deleteContentBackward' : 'insertText',
          data: strText,
        }),
      );
    } catch {
      el.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
    try {
      if (typeof el.blur === 'function') el.blur();
      el.dispatchEvent(new win.FocusEvent('blur', { bubbles: false, composed: true }));
      el.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true, composed: true }));
    } catch {
      /* ignore */
    }
    return {
      found: true,
      filled: true,
      via: 'dom-contenteditable',
      tag,
      length: targetVal.length,
      inFrame: !!inFrame,
      inShadow: !!inShadow,
      ...(window !== window.top ? { frameUrl: location.href } : {}),
    };
  }

  let offX = 0;
  let offY = 0;
  for (let i = 0; i < frameChain.length; i++) {
    const { node, win: pwin } = frameChain[i];
    const ir = node.getBoundingClientRect();
    const cs = pwin.getComputedStyle(node);
    offX += ir.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
    offY += ir.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
  }
  const r = el.getBoundingClientRect();
  return {
    found: true,
    editable: false,
    cx: Math.round(r.left + offX + r.width / 2),
    cy: Math.round(r.top + offY + r.height / 2),
    tag,
    inFrame: !!inFrame,
    inShadow: !!inShadow,
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

async function pageAudioSniffFunc(opts) {
  const { triggerPlay = true, waitMs = 450, selector = null } = opts || {};
  const AUDIO_EXT_RE = /\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)(\?|#|$)/i;
  const candidates = [];
  const seenUrls = new Set();
  const discoveredMedia = new Set();

  function addCandidate(url, source, mime) {
    const u = String(url || '').trim();
    if (!u || u === 'about:blank') return;
    const key = `${source}::${u}`;
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    candidates.push({ url: u, source, ...(mime ? { mime: String(mime) } : {}) });
  }

  function silenceMedia(el) {
    try {
      el.muted = true;
      el.defaultMuted = true;
      el.volume = 0;
    } catch {
      /* ignore */
    }
  }

  function scanMediaRoots(root, depth) {
    if (!root || depth > 6) return;
    const mediaEls = root.querySelectorAll ? root.querySelectorAll('audio,video') : [];
    for (let i = 0; i < mediaEls.length; i++) {
      const m = mediaEls[i];
      discoveredMedia.add(m);
      silenceMedia(m);
      const sources = [];
      if (m.currentSrc) sources.push({ u: m.currentSrc, t: '' });
      if (m.src) sources.push({ u: m.src, t: '' });
      const attrSrc = m.getAttribute && m.getAttribute('src');
      if (attrSrc) {
        try {
          sources.push({ u: new URL(attrSrc, location.href).href, t: '' });
        } catch {
          sources.push({ u: attrSrc, t: '' });
        }
      }
      const childSources = m.querySelectorAll ? m.querySelectorAll('source') : [];
      for (let j = 0; j < childSources.length; j++) {
        const s = childSources[j];
        const su = s.src || s.getAttribute('src') || '';
        if (su) {
          try {
            sources.push({ u: new URL(su, location.href).href, t: s.type || '' });
          } catch {
            sources.push({ u: su, t: s.type || '' });
          }
        }
      }
      for (const item of sources) {
        addCandidate(item.u, 'media-element', item.t);
      }
    }
    const allEls = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < allEls.length; i++) {
      if (allEls[i].shadowRoot) scanMediaRoots(allEls[i].shadowRoot, depth + 1);
    }
  }

  function scanPerformance() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return;
    const entries = performance.getEntriesByType('resource') || [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const name = String(e.name || '');
      const initType = String(e.initiatorType || '').toLowerCase();
      const ct = String(e.contentType || '');
      if (AUDIO_EXT_RE.test(name) || initType === 'audio' || initType === 'media' || /^audio\//i.test(ct)) {
        addCandidate(name, 'performance', ct);
      }
    }
  }

  function findDeepSelector(root, sel, depth) {
    if (!root || depth > 6) return null;
    try {
      const hit = root.querySelector(sel);
      if (hit) return hit;
    } catch {
      return null;
    }
    const allEls = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < allEls.length; i++) {
      if (allEls[i].shadowRoot) {
        const s = findDeepSelector(allEls[i].shadowRoot, sel, depth + 1);
        if (s) return s;
      }
    }
    return null;
  }

  scanMediaRoots(document, 0);
  scanPerformance();

  let needsTrigger = false;
  if (triggerPlay !== false) {
    if (candidates.length === 0) {
      needsTrigger = true;
    } else {
      for (const m of discoveredMedia) {
        if (!m.currentSrc && !m.src) {
          needsTrigger = true;
          break;
        }
      }
    }
  }

  if (needsTrigger) {
    const hookedMedia = new Set();
    const origPlay = window.__agentOrigMediaPlay || HTMLMediaElement.prototype.play;
    window.__agentOrigMediaPlay = origPlay;
    window.__agentHookedMedia = hookedMedia;
    try {
      HTMLMediaElement.prototype.play = function () {
        try {
          this.muted = true;
          this.defaultMuted = true;
          this.volume = 0;
          hookedMedia.add(this);
          const u = this.currentSrc || this.src || (this.getAttribute && this.getAttribute('src')) || '';
          if (u) addCandidate(u, 'play-hook', '');
        } catch {
          /* ignore */
        }
        try {
          const ret = origPlay.apply(this, arguments);
          if (ret && typeof ret.catch === 'function') ret.catch(() => {});
          return ret;
        } catch {
          return Promise.resolve();
        }
      };

      for (const m of discoveredMedia) {
        silenceMedia(m);
        try {
          const p = m.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          /* ignore */
        }
      }

      if (selector) {
        const targetEl = findDeepSelector(document, selector, 0);
        if (targetEl) {
          if (targetEl.tagName === 'AUDIO' || targetEl.tagName === 'VIDEO') {
            silenceMedia(targetEl);
            try {
              const p = targetEl.play();
              if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
              /* ignore */
            }
          } else if (typeof targetEl.click === 'function') {
            try {
              targetEl.click();
            } catch {
              /* ignore */
            }
          }
        }
      } else if (candidates.length === 0) {
        const btnSels = ['[aria-label*="play" i]', '[title*="播放"]', '[title*="play" i]', '.play-btn', 'button[class*="play" i]'];
        for (const bs of btnSels) {
          const btn = findDeepSelector(document, bs, 0);
          if (btn && typeof btn.click === 'function') {
            try {
              btn.click();
              break;
            } catch {
              /* ignore */
            }
          }
        }
      }

      await new Promise((r) => setTimeout(r, waitMs));
    } finally {
      HTMLMediaElement.prototype.play = origPlay;
      for (const m of discoveredMedia) {
        try {
          silenceMedia(m);
          m.pause();
        } catch {
          /* ignore */
        }
      }
      for (const hm of hookedMedia) {
        try {
          silenceMedia(hm);
          const u = hm.currentSrc || hm.src || '';
          if (u) addCandidate(u, 'play-hook', '');
          hm.pause();
        } catch {
          /* ignore */
        }
      }
    }
    scanMediaRoots(document, 0);
    scanPerformance();
  }

  return {
    url: location.href,
    candidates,
  };
}

function pageAudioCleanupPlaybackFunc() {
  try {
    if (window.__agentOrigMediaPlay && HTMLMediaElement.prototype.play !== window.__agentOrigMediaPlay) {
      HTMLMediaElement.prototype.play = window.__agentOrigMediaPlay;
    }
  } catch {
    /* ignore */
  }
  function pauseRoot(root, depth) {
    if (!root || depth > 6) return;
    const media = root.querySelectorAll ? root.querySelectorAll('audio,video') : [];
    for (let i = 0; i < media.length; i++) {
      try {
        media[i].muted = true;
        media[i].volume = 0;
        media[i].pause();
      } catch {
        /* ignore */
      }
    }
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) pauseRoot(all[i].shadowRoot, depth + 1);
    }
  }
  pauseRoot(document, 0);
  if (window.__agentHookedMedia) {
    for (const m of window.__agentHookedMedia) {
      try {
        m.muted = true;
        m.volume = 0;
        m.pause();
      } catch {
        /* ignore */
      }
    }
  }
  return { cleaned: true };
}

async function pageAudioBlobDownloadFunc(url, tempDownloadName, token) {
  const resp = await fetch(url, { credentials: 'include' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const blob = await resp.blob();
  if (!blob || blob.size === 0) throw new Error('Empty audio blob');
  const objUrl = URL.createObjectURL(blob);
  window.__agentAudioBlobs = window.__agentAudioBlobs || {};
  window.__agentAudioBlobs[token] = objUrl;
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = tempDownloadName;
  a.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
  return {
    mime: blob.type || resp.headers.get('content-type') || '',
    size: blob.size,
  };
}

function pageAudioRevokeBlobFunc(token) {
  try {
    if (window.__agentAudioBlobs && window.__agentAudioBlobs[token]) {
      URL.revokeObjectURL(window.__agentAudioBlobs[token]);
      delete window.__agentAudioBlobs[token];
    }
  } catch {
    /* ignore */
  }
}

function pageDomClickAtFunc(x, y) {
  let root = document;
  let win = window;
  let cx = x;
  let cy = y;
  let inFrame = false;
  let inShadow = false;
  let el = null;

  for (let depth = 0; depth < 6; depth++) {
    const hit = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null;
    if (!hit || hit === el) break;
    el = hit;
    if (el.tagName === 'IFRAME') {
      try {
        const cdoc = el.contentDocument;
        const cwin = el.contentWindow;
        if (cdoc && cwin) {
          const ir = el.getBoundingClientRect();
          const cs = win.getComputedStyle(el);
          cx -= ir.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
          cy -= ir.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
          root = cdoc;
          win = cwin;
          inFrame = true;
          continue;
        }
      } catch {
        /* cross-origin */
      }
      break;
    }
    if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
      const sub = el.shadowRoot.elementFromPoint(cx, cy);
      if (sub && sub !== el) {
        root = el.shadowRoot;
        inShadow = true;
        continue;
      }
    }
    break;
  }

  if (!el) return { clicked: false };
  try {
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
  for (const type of ['mousedown', 'mouseup']) {
    try {
      el.dispatchEvent(
        new win.MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
          button: 0,
          buttons: type === 'mousedown' ? 1 : 0,
          view: win,
        }),
      );
    } catch {
      /* ignore */
    }
  }
  if (typeof el.click === 'function') {
    el.click();
  } else {
    el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: win }));
  }
  return {
    clicked: true,
    via: 'dom-bg',
    x: Math.round(x),
    y: Math.round(y),
    tag: el.tagName.toLowerCase(),
    ...(inFrame ? { inFrame: true } : {}),
    ...(inShadow ? { inShadow: true } : {}),
  };
}

async function execLight(tabId, func, args, world = 'ISOLATED') {
  const res = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func,
    args,
  });
  return res && res[0] ? res[0].result : null;
}

async function execLightFrame(tabId, frameId, func, args, world = 'ISOLATED') {
  const res = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [Number(frameId)] },
    world,
    func,
    args,
  });
  return res && res[0] ? res[0].result : null;
}

async function execLightFrames(tabId, func, args, { world = 'MAIN', frameId = null, allFrames = true } = {}) {
  if (frameId != null) {
    const fid = Number(frameId);
    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [fid] },
      world,
      func,
      args,
    });
    const out = res && res[0] ? res[0].result : null;
    if (out && fid !== 0 && out.found !== false && out.notFound !== true) {
      return { ...out, frameId: fid, inFrame: true };
    }
    return out;
  }

  const mainRes = await execLight(tabId, func, args, world);
  if (mainRes && mainRes.found !== false && mainRes.notFound !== true) {
    return mainRes;
  }
  if (allFrames === false) return mainRes;

  const allRes = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      world,
      func,
      args,
    })
    .catch(() => []);
  for (const entry of allRes) {
    if (!entry || entry.frameId === 0 || !entry.result) continue;
    const r = entry.result;
    if (r.found !== false && r.notFound !== true) {
      return { ...r, frameId: entry.frameId, inFrame: true };
    }
  }
  return mainRes;
}

const MIME_TO_AUDIO_EXT = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aac': 'aac',
  'audio/x-aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/webm': 'weba',
  'video/webm': 'weba',
};

function extFromMimeOrUrl(mime, url) {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_AUDIO_EXT[cleanMime]) return MIME_TO_AUDIO_EXT[cleanMime];
  const m = String(url || '').match(/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)(\?|#|$)/i);
  if (m) return m[1].toLowerCase();
  return 'mp3';
}

function buildTargetAudioFilename(hint, mime, url) {
  const ext = extFromMimeOrUrl(mime, url);
  if (hint && typeof hint === 'string') {
    const parts = hint.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
    let base = parts.length ? parts[parts.length - 1] : '';
    base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
    if (base) {
      if (!/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)$/i.test(base)) {
        base = `${base}.${ext}`;
      }
      return `agent_edge_audio/${base}`;
    }
  }
  return `agent_edge_audio/${Date.now()}.${ext}`;
}

function isValidAgentAudioPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  const segs = p.split(/[\\/]+/);
  if (segs.includes('..')) return false;
  return /(?:^|[\\/])agent_edge_audio[\\/]/i.test(p);
}

function normPathCmp(p) {
  return String(p || '').replace(/[\\/]+/g, '/').toLowerCase();
}

async function waitForDownloadCompletion(downloadId, timeoutMs) {
  const checkNow = async () => {
    const list = await chrome.downloads.search({ id: downloadId }).catch(() => []);
    return list && list[0] ? list[0] : null;
  };
  const immediate = await checkNow();
  if (immediate && immediate.state === 'complete') return immediate;
  if (immediate && immediate.state === 'interrupted') {
    throw new Error(`下载中断: ${immediate.error || 'INTERRUPTED'}`);
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let endTimer = null;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      chrome.downloads.onChanged.removeListener(onChanged);
    };

    const done = (err, item) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(item);
    };

    const inspect = async () => {
      const it = await checkNow();
      if (!it) return;
      if (it.state === 'complete') done(null, it);
      else if (it.state === 'interrupted') done(new Error(`下载中断: ${it.error || 'INTERRUPTED'}`));
    };

    const onChanged = (delta) => {
      if (!delta || delta.id !== downloadId) return;
      if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        inspect();
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);
    pollTimer = setInterval(inspect, 250);
    endTimer = setTimeout(() => done(new Error(`音频下载超时 ${timeoutMs}ms`)), timeoutMs);
    inspect();
  });
}

async function downloadViaFrameFetch(tabId, candidate, targetFilename, timeoutMs) {
  const token = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const ext = extFromMimeOrUrl(candidate.mime, candidate.url);
  const tempDownloadName = `__agent_edge_audio_${token}.${ext}`;

  let resolveDownloadId;
  const downloadIdPromise = new Promise((resolve) => {
    resolveDownloadId = resolve;
  });
  pendingAudioRenames.set(token, { targetFilename, resolveDownloadId });

  const t0 = Date.now();
  try {
    const execRes = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [candidate.frameId] },
      world: 'MAIN',
      func: pageAudioBlobDownloadFunc,
      args: [candidate.url, tempDownloadName, token],
    });
    const info = execRes && execRes[0] ? execRes[0].result : null;
    if (!info) throw new Error('frame fetch 返回为空');

    const rem = Math.max(1000, timeoutMs - (Date.now() - t0));
    let dlId = await Promise.race([
      downloadIdPromise,
      (async () => {
        const deadline = Date.now() + Math.min(rem, 8000);
        while (Date.now() < deadline) {
          const found = await chrome.downloads.search({ query: [tempDownloadName] }).catch(() => []);
          const hit = found.find((d) => String(d.filename || '').includes(tempDownloadName));
          if (hit) return hit.id;
          await sleep(150);
        }
        return null;
      })(),
    ]);
    if (dlId == null) throw new Error('未能捕获帧内音频下载任务');

    const leftMs = Math.max(1000, timeoutMs - (Date.now() - t0));
    const item = await waitForDownloadCompletion(dlId, leftMs);
    return { item, mime: info.mime || item.mime || candidate.mime || '', size: info.size || item.fileSize || 0 };
  } finally {
    pendingAudioRenames.delete(token);
    await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [candidate.frameId] },
        world: 'MAIN',
        func: pageAudioRevokeBlobFunc,
        args: [token],
      })
      .catch(() => {});
  }
}

async function capturePageAudio(params) {
  const tabId = params.tabId;
  const allFrames = params.allFrames !== false;
  const triggerPlay = params.triggerPlay !== false;
  const waitMs = Math.max(100, Math.min(3000, Number(params.waitMs ?? 450)));
  const timeoutMs = Math.max(1000, Math.min(120000, Number(params.timeoutMs ?? 30000)));
  const selector = params.selector || null;
  const urlPattern = params.urlPattern || null;
  const filenameHint = params.filename || null;

  let lock = tabMuteLocks.get(tabId);
  if (!lock) {
    const tab = await chrome.tabs.get(tabId);
    const wasMuted = !!(tab.mutedInfo && tab.mutedInfo.muted);
    lock = { count: 1, wasMuted };
    tabMuteLocks.set(tabId, lock);
    if (!wasMuted) {
      await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
    }
  } else {
    lock.count++;
  }

  try {
    const frameResults = await chrome.scripting.executeScript({
      target: allFrames ? { tabId, allFrames: true } : { tabId },
      world: 'MAIN',
      func: pageAudioSniffFunc,
      args: [{ triggerPlay, waitMs, selector }],
    });

    const sourceRank = { 'media-element': 0, 'play-hook': 1, performance: 2 };
    const byUrl = new Map();
    for (const r of frameResults || []) {
      if (!r || !r.result || !Array.isArray(r.result.candidates)) continue;
      const fid = r.frameId ?? 0;
      const furl = r.result.url || '';
      for (const c of r.result.candidates) {
        if (!c || !c.url) continue;
        if (urlPattern && !safeMatches(c.url, urlPattern)) continue;
        const existing = byUrl.get(c.url);
        const rank = sourceRank[c.source] ?? 9;
        if (!existing || rank < (sourceRank[existing.source] ?? 9)) {
          byUrl.set(c.url, {
            url: c.url,
            source: c.source,
            ...(c.mime ? { mime: c.mime } : {}),
            frameId: fid,
            frameUrl: furl,
          });
        }
      }
    }

    const candidates = Array.from(byUrl.values()).sort(
      (a, b) => (sourceRank[a.source] ?? 9) - (sourceRank[b.source] ?? 9),
    );
    if (!candidates.length) {
      throw new Error('未在页面或 iframe 中检测到音频资源');
    }

    let lastErr = null;
    for (const cand of candidates) {
      const targetFilename = buildTargetAudioFilename(filenameHint, cand.mime, cand.url);
      const isBlobOrData = /^(blob|data):/i.test(cand.url);
      let item = null;
      let resolvedMime = cand.mime || '';
      let finalSource = cand.source;
      let fallbackSize = 0;

      if (!isBlobOrData) {
        const directEntry = { targetFilename, createdAt: Date.now() };
        let urlQueue = pendingDirectAudioByUrl.get(cand.url);
        if (!urlQueue) {
          urlQueue = [];
          pendingDirectAudioByUrl.set(cand.url, urlQueue);
        }
        urlQueue.push(directEntry);
        let dlId = null;
        try {
          dlId = await chrome.downloads.download({
            url: cand.url,
            filename: targetFilename,
            saveAs: false,
            conflictAction: 'uniquify',
          });
          pendingDirectAudioById.set(dlId, { targetFilename, url: cand.url });
          item = await waitForDownloadCompletion(dlId, timeoutMs);
          resolvedMime = item.mime || resolvedMime;
        } catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          if (/SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|NETWORK_FAILED|403|401|INTERRUPTED/i.test(msg)) {
            item = null;
          } else {
            continue;
          }
        } finally {
          if (dlId != null) pendingDirectAudioById.delete(dlId);
          const idx = urlQueue.indexOf(directEntry);
          if (idx >= 0) urlQueue.splice(idx, 1);
          if (urlQueue.length === 0 && pendingDirectAudioByUrl.get(cand.url) === urlQueue) {
            pendingDirectAudioByUrl.delete(cand.url);
          }
        }
      }

      if (!item) {
        try {
          const fb = await downloadViaFrameFetch(tabId, cand, targetFilename, timeoutMs);
          item = fb.item;
          resolvedMime = fb.mime || resolvedMime;
          fallbackSize = fb.size || 0;
          finalSource = isBlobOrData ? 'blob-fetch' : 'frame-fetch';
        } catch (e) {
          lastErr = e;
          continue;
        }
      }

      const filePath = item.filename || '';
      if (!filePath || filePath.includes('\0') || filePath.split(/[\\/]+/).includes('..')) {
        throw new Error(`下载文件路径非法: ${filePath}`);
      }
      let needsRelocate = false;
      if (!isValidAgentAudioPath(filePath)) {
        needsRelocate = true;
        await chrome.downloads.erase({ id: item.id }).catch(() => {});
      }
      return {
        success: true,
        filePath,
        audioUrl: cand.url,
        downloadId: item.id,
        mime: resolvedMime || `audio/${extFromMimeOrUrl(resolvedMime, cand.url)}`,
        fileSize: Number(item.fileSize > 0 ? item.fileSize : item.totalBytes > 0 ? item.totalBytes : item.bytesReceived || fallbackSize || 0),
        source: finalSource,
        frameUrl: cand.frameUrl,
        frameId: cand.frameId,
        ...(needsRelocate ? { needsRelocate: true, targetFilename } : {}),
        candidates: candidates.map(({ url, source, mime, frameId, frameUrl }) => ({
          url,
          source,
          ...(mime ? { mime } : {}),
          frameId,
          frameUrl,
        })),
      };
    }

    throw lastErr || new Error('所有候选音频均下载失败');
  } finally {
    try {
      await chrome.scripting
        .executeScript({
          target: allFrames ? { tabId, allFrames: true } : { tabId },
          world: 'MAIN',
          func: pageAudioCleanupPlaybackFunc,
        })
        .catch(() => {});
    } finally {
      lock.count--;
      if (lock.count <= 0) {
        tabMuteLocks.delete(tabId);
        if (!lock.wasMuted) {
          await chrome.tabs.update(tabId, { muted: false }).catch(() => {});
        }
      }
    }
  }
}

async function cleanupDownloadedAudio(params) {
  const { filePath = null, filePaths = null, downloadId = null, all = false } = params || {};
  const reqPaths = [];
  if (filePath != null) reqPaths.push(String(filePath));
  if (Array.isArray(filePaths)) {
    for (const p of filePaths) {
      if (p != null) reqPaths.push(String(p));
    }
  }
  if (!reqPaths.length && downloadId == null && all !== true) {
    throw new Error('audio.cleanup 需要 filePath、filePaths、downloadId 或 all: true');
  }
  for (const p of reqPaths) {
    if (!isValidAgentAudioPath(p)) {
      throw new Error(`禁止清理 agent_edge_audio 目录以外的路径: ${p}`);
    }
  }

  const allItems = await chrome.downloads.search({ limit: 0 });
  const matched = [];
  const seenIds = new Set();

  if (downloadId != null) {
    const idNum = Number(downloadId);
    const byId = allItems.filter((it) => it.id === idNum);
    for (const it of byId) {
      if (!isValidAgentAudioPath(it.filename || '')) {
        throw new Error(`禁止清理 agent_edge_audio 目录以外的下载项 (downloadId=${idNum}): ${it.filename || ''}`);
      }
      if (!seenIds.has(it.id)) {
        seenIds.add(it.id);
        matched.push(it);
      }
    }
  }

  if (reqPaths.length) {
    const cmpSet = new Set(reqPaths.map(normPathCmp));
    for (const it of allItems) {
      if (!it.filename) continue;
      if (cmpSet.has(normPathCmp(it.filename))) {
        if (!isValidAgentAudioPath(it.filename)) {
          throw new Error(`禁止清理 agent_edge_audio 目录以外的文件: ${it.filename}`);
        }
        if (!seenIds.has(it.id)) {
          seenIds.add(it.id);
          matched.push(it);
        }
      }
    }
  }

  if (all === true) {
    for (const it of allItems) {
      if (it.filename && isValidAgentAudioPath(it.filename) && !seenIds.has(it.id)) {
        seenIds.add(it.id);
        matched.push(it);
      }
    }
  }

  const removedPaths = [];
  const erasedDownloadIds = [];
  for (const it of matched) {
    if (it.exists) {
      await chrome.downloads.removeFile(it.id).catch(() => {});
    }
    await chrome.downloads.erase({ id: it.id }).catch(() => {});
    if (it.filename) removedPaths.push(it.filename);
    erasedDownloadIds.push(it.id);
  }

  return { removedPaths, erasedDownloadIds };
}

function matchCrossOriginIframeRect(childUrl, crossOriginIframes, pageUrl) {
  if (!Array.isArray(crossOriginIframes) || !crossOriginIframes.length) return { left: 0, top: 0 };
  const target = String(childUrl || '').toLowerCase();
  for (const fr of crossOriginIframes) {
    if (!fr || !fr.src) continue;
    let abs = fr.src;
    try {
      abs = new URL(fr.src, pageUrl).href;
    } catch {
      /* ignore */
    }
    if (abs.toLowerCase() === target || fr.src.toLowerCase() === target) {
      return { left: fr.left || 0, top: fr.top || 0 };
    }
  }
  for (const fr of crossOriginIframes) {
    if (!fr || !fr.src) continue;
    const raw = fr.src.toLowerCase();
    if (target.includes(raw) || raw.includes(target)) {
      return { left: fr.left || 0, top: fr.top || 0 };
    }
  }
  if (crossOriginIframes.length === 1) {
    return { left: crossOriginIframes[0].left || 0, top: crossOriginIframes[0].top || 0 };
  }
  return { left: 0, top: 0 };
}

async function withWindowFocusLock(tabId, fn, { restoreFocus = true, timeoutMs = 15000 } = {}) {
  const tab = await chrome.tabs.get(tabId);
  const windowId = tab.windowId;
  let st = windowFocusStates.get(windowId);
  if (!st) {
    st = { tail: Promise.resolve(), waiters: 0, savedActiveTabId: null, shouldRestore: false };
    windowFocusStates.set(windowId, st);
  }
  st.waiters++;
  if (restoreFocus) st.shouldRestore = true;

  const run = async () => {
    let curTabId = tabId;
    let switched = false;
    let timer = null;
    try {
      const curTab = await chrome.tabs.get(tabId);
      curTabId = curTab.id;
      if (st.savedActiveTabId == null) {
        const activeTabs = await chrome.tabs.query({ windowId, active: true }).catch(() => []);
        if (activeTabs.length) st.savedActiveTabId = activeTabs[0].id;
      }
      if (!curTab.active) {
        switched = true;
        await chrome.tabs.update(tabId, { active: true });
        await sleep(16);
      }
      return await Promise.race([
        fn(switched),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`窗口焦点锁操作超时 ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      st.waiters--;
      if (st.waiters === 0) {
        const restoreId = st.savedActiveTabId;
        const doRestore = st.shouldRestore;
        st.savedActiveTabId = null;
        st.shouldRestore = false;
        if (doRestore && restoreId != null && restoreId !== curTabId) {
          await chrome.tabs.update(restoreId, { active: true }).catch(() => {});
        }
        if (st.waiters === 0) windowFocusStates.delete(windowId);
      }
    }
  };

  const p = st.tail.then(run, run);
  st.tail = p.catch(() => {});
  return await p;
}

async function captureWithPrimer(tabId, captureParams, { primerMs = 120, timeoutMs = 12000 } = {}) {
  let err1 = null;
  const p1 = cdp(tabId, 'Page.captureScreenshot', captureParams).catch((e) => {
    err1 = e;
    return null;
  });
  const first = await Promise.race([
    p1.then((r) => (r && r.data ? { ok: true, res: r } : { ok: false, failed: true })),
    sleep(primerMs).then(() => ({ ok: false, timedOut: true })),
  ]);
  if (first.ok) return first.res;
  if (first.failed) throw err1 || new Error('captureScreenshot failed');

  let err2 = null;
  const p2 = cdp(tabId, 'Page.captureScreenshot', captureParams).catch((e) => {
    err2 = e;
    return null;
  });

  const firstValid = new Promise((resolve, reject) => {
    let settled = 0;
    let done = false;
    const onOne = (r) => {
      settled++;
      if (!done && r && r.data) {
        done = true;
        resolve(r);
      } else if (!done && settled === 2) {
        done = true;
        reject(err2 || err1 || new Error('captureScreenshot empty'));
      }
    };
    p1.then(onOne);
    p2.then(onOne);
  });

  let raceTimer = null;
  try {
    const winRes = await Promise.race([
      firstValid,
      new Promise((_, reject) => {
        raceTimer = setTimeout(() => reject(new Error(`captureWithPrimer 超时 ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    await Promise.race([Promise.allSettled([p1, p2]), sleep(350)]);
    return winRes;
  } finally {
    if (raceTimer) clearTimeout(raceTimer);
  }
}

/* --------------------------------------------------------------- 按键解析 */

const SPECIAL_KEYS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  ins: { key: 'Insert', code: 'Insert', keyCode: 45 },
  capslock: { key: 'CapsLock', code: 'CapsLock', keyCode: 20 },
  numlock: { key: 'NumLock', code: 'NumLock', keyCode: 144 },
  pause: { key: 'Pause', code: 'Pause', keyCode: 19 },
  printscreen: { key: 'PrintScreen', code: 'PrintScreen', keyCode: 44 },
  f1: { key: 'F1', code: 'F1', keyCode: 112 },
  f2: { key: 'F2', code: 'F2', keyCode: 113 },
  f3: { key: 'F3', code: 'F3', keyCode: 114 },
  f4: { key: 'F4', code: 'F4', keyCode: 115 },
  f5: { key: 'F5', code: 'F5', keyCode: 116 },
  f6: { key: 'F6', code: 'F6', keyCode: 117 },
  f7: { key: 'F7', code: 'F7', keyCode: 118 },
  f8: { key: 'F8', code: 'F8', keyCode: 119 },
  f9: { key: 'F9', code: 'F9', keyCode: 120 },
  f10: { key: 'F10', code: 'F10', keyCode: 121 },
  f11: { key: 'F11', code: 'F11', keyCode: 122 },
  f12: { key: 'F12', code: 'F12', keyCode: 123 },
};

const PUNCT_CODES = {
  '-': { code: 'Minus', keyCode: 189 },
  '=': { code: 'Equal', keyCode: 187 },
  '[': { code: 'BracketLeft', keyCode: 219 },
  ']': { code: 'BracketRight', keyCode: 221 },
  '\\': { code: 'Backslash', keyCode: 220 },
  ';': { code: 'Semicolon', keyCode: 186 },
  "'": { code: 'Quote', keyCode: 222 },
  ',': { code: 'Comma', keyCode: 188 },
  '.': { code: 'Period', keyCode: 190 },
  '/': { code: 'Slash', keyCode: 191 },
  '`': { code: 'Backquote', keyCode: 192 },
};

const MOD_BITS = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  win: 4,
  shift: 8,
};

function parseKeyCombo(combo) {
  const parts = String(combo || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('press 需要 key 参数');
  let modifiers = 0;
  const mainPart = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const bit = MOD_BITS[parts[i].toLowerCase()];
    if (!bit) throw new Error(`未知修饰键: ${parts[i]}`);
    modifiers |= bit;
  }

  const lower = mainPart.toLowerCase();
  if (SPECIAL_KEYS[lower]) {
    const sp = SPECIAL_KEYS[lower];
    return {
      key: sp.key,
      code: sp.code,
      windowsVirtualKeyCode: sp.keyCode,
      nativeVirtualKeyCode: sp.keyCode,
      modifiers,
      text: modifiers === 0 || modifiers === 8 ? sp.text : undefined,
      unmodifiedText: sp.text,
    };
  }
  if (mainPart.length === 1) {
    const upper = mainPart.toUpperCase();
    const chCode = upper.charCodeAt(0);
    const isLetter = chCode >= 65 && chCode <= 90;
    const isDigit = chCode >= 48 && chCode <= 57;
    const punct = PUNCT_CODES[mainPart];
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : punct ? punct.code : undefined;
    const keyCode = isLetter || isDigit ? chCode : punct ? punct.keyCode : mainPart.charCodeAt(0);
    const sendText = (modifiers & (2 | 1 | 4)) === 0 ? mainPart : undefined;
    return {
      key: mainPart,
      ...(code ? { code } : {}),
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      ...(sendText ? { text: sendText, unmodifiedText: mainPart } : {}),
    };
  }
  throw new Error(`不支持的按键名: ${combo}`);
}

/* ------------------------------------------------------------------- 方法 */

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.map((t) => {
    const fav = t.favIconUrl && !(t.favIconUrl.startsWith('data:') && t.favIconUrl.length > 200) ? t.favIconUrl : undefined;
    return {
      id: t.id,
      windowId: t.windowId,
      active: t.active,
      title: t.title,
      url: t.url,
      status: t.status,
      ...(t.pinned ? { pinned: true } : {}),
      ...(t.incognito ? { incognito: true } : {}),
      ...(fav ? { favIconUrl: fav } : {}),
    };
  });
}

async function detachAllTabs() {
  const targets = await chrome.debugger.getTargets();
  const ids = new Set(attached);
  for (const t of targets) {
    if (t.attached && t.tabId != null) ids.add(t.tabId);
  }
  const detached = [];
  for (const tabId of ids) {
    try {
      await chrome.debugger.detach({ tabId });
      detached.push(tabId);
    } catch {
      /* already detached */
    }
    clearTabState(tabId);
  }
  return { detached, count: detached.length };
}

async function resolveTabId(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  if (raw === 'active' || raw === '--active') {
    let list = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!list.length) list = await chrome.tabs.query({ active: true });
    if (!list.length) list = await chrome.tabs.query({});
    if (!list.length) throw new Error('Edge 当前没有任何标签页');
    return list[0].id;
  }
  return raw;
}

function safeMatches(text, pattern) {
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return String(text || '').toLowerCase().includes(String(pattern || '').toLowerCase());
  }
}

async function handle(msg) {
  const { method } = msg;
  const params = msg.params ? { ...msg.params } : {};
  if (params.tabId !== undefined) {
    params.tabId = await resolveTabId(params.tabId);
  }
  switch (method) {
    case 'tabs.list':
      return await listTabs();

    case 'status.get':
      return {
        version: chrome.runtime.getManifest().version || VERSION,
        clientId: clientId || 'ext',
        wsUrl,
        connected: !!(socket && socket.readyState === WebSocket.OPEN),
        lastError,
        lastConnectedAt,
        attachedTabs: [...attached],
      };

    case 'tab.attach':
      await ensureAttached(params.tabId);
      return { attached: true, tabId: params.tabId };

    case 'tab.detach':
      try {
        await chrome.debugger.detach({ tabId: params.tabId });
      } catch {
        /* already gone */
      }
      clearTabState(params.tabId, { keepRefs: true });
      return { attached: false, tabId: params.tabId };

    case 'tab.detachAll':
      return await detachAllTabs();

    case 'tab.create': {
      const targetUrl = params.url || 'about:blank';
      const active = params.active !== false;
      try {
        const t = await chrome.tabs.create({ url: targetUrl, active });
        return { id: t.id, windowId: t.windowId, url: t.url, title: t.title };
      } catch (e) {
        if (!/no current window/i.test(String(e && e.message))) throw e;
        const win = await chrome.windows.create({ url: targetUrl, focused: active });
        const t = win && win.tabs && win.tabs[0];
        return { id: t ? t.id : 0, windowId: t ? t.windowId : win ? win.id : 0, url: t ? t.url : targetUrl, title: t ? t.title : '', createdWindow: true };
      }
    }

    case 'tab.keepAwake': {
      const keep = params.keepAwake !== false;
      await chrome.tabs.update(params.tabId, { autoDiscardable: !keep });
      return { tabId: params.tabId, keepAwake: keep, autoDiscardable: !keep };
    }

    case 'tab.close': {
      const ids = Array.isArray(params.tabIds)
        ? params.tabIds
        : params.tabId != null
          ? [params.tabId]
          : [];
      if (!ids.length) throw new Error('tab.close 需要 tabId 或 tabIds');
      const closed = [];
      for (const id of ids) {
        try {
          await chrome.tabs.remove(id);
          clearTabState(id);
          closed.push(id);
        } catch {
          /* ignore */
        }
      }
      return { closed, count: closed.length };
    }

    case 'tab.activate':
      await chrome.tabs.update(params.tabId, { active: true });
      return { activated: true, tabId: params.tabId };

    case 'nav.history': {
      const op = params.op;
      if (op === 'back') {
        await chrome.tabs.goBack(params.tabId);
        return { ok: true, op };
      }
      if (op === 'forward') {
        await chrome.tabs.goForward(params.tabId);
        return { ok: true, op };
      }
      if (op === 'reload') {
        await chrome.tabs.reload(params.tabId, { bypassCache: !!params.ignoreCache });
        return { ok: true, op, bypassCache: !!params.ignoreCache };
      }
      throw new Error(`未知 nav.history 操作: ${op}`);
    }

    case 'dom.read': {
      const selector = params.selector || null;
      const maxChars = Number(params.maxChars || 4000);
      const includeFrames = params.includeFrames !== false;
      const mainRes = await execLight(params.tabId, pageReadFunc, [selector, maxChars]);
      if (!includeFrames) return mainRes;

      if (selector) {
        if (mainRes && mainRes.found) return mainRes;
        const allRes = await chrome.scripting
          .executeScript({
            target: { tabId: params.tabId, allFrames: true },
            world: 'ISOLATED',
            func: pageReadFunc,
            args: [selector, maxChars],
          })
          .catch(() => []);
        for (const r of allRes) {
          if (r && r.frameId !== 0 && r.result && r.result.found) {
            return {
              ...r.result,
              frameId: r.frameId,
              frameUrl: r.result.url,
              inFrame: true,
              crossOriginFrame: !!r.result.crossOriginFrame,
            };
          }
        }
        return mainRes;
      }

      const allRes = await chrome.scripting
        .executeScript({
          target: { tabId: params.tabId, allFrames: true },
          world: 'ISOLATED',
          func: pageReadFunc,
          args: [null, maxChars],
        })
        .catch(() => []);
      if (!allRes.length) return mainRes;

      const childFrames = [];
      for (const r of allRes) {
        if (!r || r.frameId === 0 || !r.result) continue;
        const txt = String(r.result.text || '').trim();
        if (!txt) continue;
        childFrames.push({
          frameId: r.frameId,
          url: r.result.url || '',
          title: r.result.title || '',
          textLength: r.result.textLength || txt.length,
          text: txt,
        });
      }
      if (!childFrames.length) return mainRes;

      const base = mainRes || {
        title: '',
        url: '',
        visibilityState: 'visible',
        dpr: 1,
        viewport: { w: 0, h: 0 },
        scroll: { x: 0, y: 0 },
        text: '',
      };
      const parts = [];
      if (base.text) parts.push(base.text);
      for (const f of childFrames) {
        parts.push(`[iframe: ${f.url}]\n${f.text}`);
      }
      const combined = parts.join('\n\n');
      return {
        ...base,
        textLength: combined.length,
        truncated: combined.length > maxChars,
        text: combined.slice(0, maxChars),
        frameCount: childFrames.length,
        frames: childFrames,
      };
    }

    case 'dom.snapshot': {
      const maxItems = Number(params.max || 80);
      const viewportOnly = !!params.viewportOnly;
      const filterText = params.filter || '';
      const drawMarks = !!params.drawMarks;
      const rootSelector = params.rootSelector || null;
      const includeFrames = params.includeFrames !== false;

      const snap = await execLight(params.tabId, pageSnapshotFunc, [
        maxItems,
        viewportOnly,
        filterText,
        includeFrames ? false : drawMarks,
        rootSelector,
      ]);

      if (snap && includeFrames && snap.hasCrossOriginFrames) {
        const childResults = await chrome.scripting
          .executeScript({
            target: { tabId: params.tabId, allFrames: true },
            world: 'ISOLATED',
            func: pageSnapshotChildFrameFunc,
            args: [maxItems, viewportOnly, filterText],
          })
          .catch(() => []);
        const vh = snap.viewport ? snap.viewport.h : 0;
        const vw = snap.viewport ? snap.viewport.w : 0;
        const extraInView = [];
        const extraOffView = [];
        let extraFrameCount = 0;
        let extraTotal = 0;

        for (const r of childResults) {
          if (!r || r.frameId === 0 || !r.result || r.result.skipped) continue;
          extraFrameCount++;
          extraTotal += Number(r.result.totalFound || 0);
          const off = matchCrossOriginIframeRect(r.result.url, snap.crossOriginIframes, snap.url);
          const frameOffset = { left: off.left, top: off.top };
          for (const it of r.result.items || []) {
            const left = it.left + off.left;
            const top = it.top + off.top;
            const x = it.x + off.left;
            const y = it.y + off.top;
            const inViewport = top + it.h > 0 && left + it.w > 0 && top < vh && left < vw;
            if (viewportOnly && !inViewport) continue;
            const mergedItem = {
              ...it,
              inViewport,
              inFrame: true,
              crossOriginFrame: true,
              frameId: r.frameId,
              frameUrl: r.result.url || '',
              frameOffset,
              x,
              y,
              left,
              top,
            };
            if (inViewport) extraInView.push(mergedItem);
            else extraOffView.push(mergedItem);
          }
        }

        const mainItems = Array.isArray(snap.items) ? snap.items : [];
        const mainInView = mainItems.filter((it) => it.inViewport);
        const mainOffView = mainItems.filter((it) => !it.inViewport);
        const combined = (viewportOnly ? mainInView.concat(extraInView) : mainInView.concat(extraInView, mainOffView, extraOffView)).slice(
          0,
          maxItems,
        );
        for (let i = 0; i < combined.length; i++) {
          combined[i].idx = i + 1;
          combined[i].ref = `e${i + 1}`;
        }
        snap.items = combined;
        snap.frameCount = Number(snap.frameCount || 0) + extraFrameCount;
        snap.totalFound = Number(snap.totalFound || 0) + extraTotal;
      }

      if (snap) {
        delete snap.hasCrossOriginFrames;
        delete snap.crossOriginIframes;
      }

      if (includeFrames && drawMarks && snap && Array.isArray(snap.items) && snap.items.length) {
        await execLight(params.tabId, pageDrawMarksFunc, [snap.items], 'ISOLATED');
      }

      if (snap && Array.isArray(snap.items)) {
        const refMap = new Map();
        for (const it of snap.items) {
          if (it.ref) refMap.set(it.ref, it);
        }
        setSnapshotRefs(params.tabId, refMap);
      }
      return snap;
    }

    case 'dom.unmark':
      return await execLight(params.tabId, pageUnmarkFunc, []);

    case 'dom.resolveRef': {
      const raw = String(params.ref || '').trim();
      const key = /^\d+$/.test(raw) ? `e${raw}` : raw;
      const map = snapshotRefs.get(params.tabId);
      const item = map ? map.get(key) : null;
      if (!item) throw new Error(`找不到元素句柄 ${raw}，请先运行 snapshot`);
      if (params.ensureVisible && !item.inViewport) {
        if (item.frameId != null && item.frameId !== 0) {
          const off = await execLight(params.tabId, pageGetIframeOffsetFunc, [item.frameUrl || null, true], 'ISOLATED');
          const offX = off && off.matched ? off.offX : item.frameOffset ? item.frameOffset.left : 0;
          const offY = off && off.matched ? off.offY : item.frameOffset ? item.frameOffset.top : 0;
          if (item.selector) {
            const loc = await execLightFrame(params.tabId, item.frameId, pageLocateFunc, [item.selector, 'locate', false], 'ISOLATED');
            if (loc) {
              item.x = Math.round(loc.cx + offX);
              item.y = Math.round(loc.cy + offY);
              item.frameOffset = { left: offX, top: offY };
              item.inViewport = true;
              return item;
            }
          }
        }
        if (item.selector) {
          const loc = await execLight(params.tabId, pageLocateFunc, [item.selector, 'locate', false]);
          if (loc) {
            item.x = loc.cx;
            item.y = loc.cy;
            item.inViewport = true;
            return item;
          }
        }
        const adj = await execLight(params.tabId, pageEnsureScrollFunc, [item.x, item.y]);
        if (adj) {
          item.x = adj.x;
          item.y = adj.y;
          item.inViewport = true;
        }
      }
      return item;
    }

    case 'dom.locate':
      return await execLight(params.tabId, pageLocateFunc, [params.selector, 'locate', false], 'MAIN');

    case 'dom.locateText':
      return await execLight(params.tabId, pageLocateTextFunc, [params.text, !!params.exact], 'MAIN');

    case 'dom.wait':
      return await execLight(
        params.tabId,
        pageWaitFunc,
        [
          {
            selector: params.selector || null,
            hidden: !!params.hidden,
            text: params.text || null,
            url: params.url || null,
            timeoutMs: Number(params.timeoutMs || 15000),
          },
        ],
        'ISOLATED',
      );

    case 'dom.fillPrep':
      return await execLight(params.tabId, pageLocateFunc, [params.selector, 'fillPrep', params.clear !== false], 'MAIN');

    case 'dom.fill': {
      if (!params.selector) throw new Error('dom.fill 需要 selector');
      const text = String(params.text ?? '');
      const clear = params.clear !== false;
      const res = await execLightFrames(params.tabId, pageDomFillFunc, [params.selector, text, clear], {
        world: 'MAIN',
        frameId: params.frameId ?? null,
        allFrames: params.allFrames !== false,
      });
      if (!res || res.found === false || res.notFound === true) {
        throw new Error(`找不到元素: ${params.selector}`);
      }
      if (res.editable === false) {
        let cx = res.cx;
        let cy = res.cy;
        if (res.frameId != null && res.frameId !== 0) {
          const off = await execLight(params.tabId, pageGetIframeOffsetFunc, [res.frameUrl || null, true], 'ISOLATED');
          if (off && off.matched) {
            cx += off.offX;
            cy += off.offY;
          }
        }
        const doCdpFill = async () => {
          await cdp(params.tabId, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: Math.round(cx),
            y: Math.round(cy),
            button: 'left',
            clickCount: 1,
            buttons: 1,
          });
          await cdp(params.tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: Math.round(cx),
            y: Math.round(cy),
            button: 'left',
            clickCount: 1,
            buttons: 0,
          });
          if (text) {
            await cdp(params.tabId, 'Input.insertText', { text });
          }
        };
        const t = await chrome.tabs.get(params.tabId).catch(() => null);
        if (t && !t.active) {
          await withWindowFocusLock(params.tabId, doCdpFill, { restoreFocus: true, timeoutMs: 12000 });
        } else {
          await doCdpFill();
        }
        return {
          filled: true,
          via: 'cdp',
          tag: res.tag,
          length: text.length,
          inFrame: !!res.inFrame,
          inShadow: !!res.inShadow,
          ...(res.frameId != null ? { frameId: res.frameId } : {}),
          ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
        };
      }
      return {
        filled: true,
        via: res.via || 'dom',
        tag: res.tag,
        length: res.length,
        inFrame: !!res.inFrame,
        inShadow: !!res.inShadow,
        ...(res.frameId != null ? { frameId: res.frameId } : {}),
        ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
      };
    }

    case 'dom.select': {
      const res = await execLightFrames(
        params.tabId,
        pageSelectFunc,
        [params.selector, params.value ?? null, params.label ?? null, params.index ?? null],
        {
          world: 'MAIN',
          frameId: params.frameId ?? null,
          allFrames: params.allFrames !== false,
        },
      );
      if (!res || res.ok === false) throw new Error((res && res.error) || 'select 失败');
      return res;
    }

    case 'dom.click': {
      if (!params.selector) throw new Error('dom.click 需要 selector');
      const res = await execLightFrames(params.tabId, pageDomClickFunc, [params.selector], {
        world: 'MAIN',
        frameId: params.frameId ?? null,
        allFrames: params.allFrames !== false,
      });
      if (!res || !res.clicked) throw new Error(`找不到元素: ${params.selector}`);
      return res;
    }

    case 'audio.capture':
    case 'capture_page_audio':
      return await capturePageAudio(params);

    case 'audio.cleanup':
    case 'cleanup_downloaded_audio':
      return await cleanupDownloadedAudio(params);

    case 'page.fetch':
      return await execLight(
        params.tabId,
        pageFetchFunc,
        [params.url, params.method || 'GET', params.headers || null, params.body ?? null, params.maxChars || 8000],
        'MAIN',
      );

    case 'storage.get':
      return await execLight(
        params.tabId,
        pageStorageGetFunc,
        [params.area || 'local', params.key ?? null, !!params.includeValues, params.maxKeys || 100],
        'MAIN',
      );

    case 'storage.set':
      return await execLight(
        params.tabId,
        pageStorageSetFunc,
        [params.area || 'local', params.key, params.value ?? null],
        'MAIN',
      );

    case 'cdp':
      return await cdp(params.tabId, params.method, params.params || {});

    case 'eval': {
      const r = await cdp(params.tabId, 'Runtime.evaluate', {
        expression: params.expression,
        returnByValue: true,
        awaitPromise: params.awaitPromise !== false,
        userGesture: params.userGesture !== false,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval threw');
      }
      return r.result?.value !== undefined ? r.result.value : (r.result?.description ?? null);
    }

    case 'nav':
      await ensureDomain(params.tabId, 'Page');
      return await cdp(params.tabId, 'Page.navigate', { url: params.url });

    case 'screenshot': {
      const format = params.format === 'jpeg' || params.format === 'jpg' ? 'jpeg' : 'png';
      const captureParams = {
        format,
        ...(params.quality != null ? { quality: params.quality } : {}),
        captureBeyondViewport: params.fullPage === true,
        fromSurface: params.fromSurface !== false,
        ...(format === 'png' && params.optimizeForSpeed !== false ? { optimizeForSpeed: true } : {}),
        ...(params.clip ? { clip: params.clip } : {}),
      };
      await ensureDomain(params.tabId, 'Page');
      const primerMs = params.fullPage ? 350 : 120;

      if (params.autoFocus === false) {
        const r = await captureWithPrimer(params.tabId, captureParams, { primerMs, timeoutMs: 15000 });
        return { data: r.data, format, switchedFocus: false };
      }

      if (params.autoFocus === 'force') {
        return await withWindowFocusLock(
          params.tabId,
          async (switched) => {
            const r = await captureWithPrimer(params.tabId, captureParams, { primerMs, timeoutMs: 12000 });
            return { data: r.data, format, switchedFocus: switched };
          },
          { restoreFocus: params.restoreFocus !== false, timeoutMs: 16000 },
        );
      }

      try {
        const r = await captureWithPrimer(params.tabId, captureParams, {
          primerMs,
          timeoutMs: params.fullPage ? 3000 : 1500,
        });
        return { data: r.data, format, switchedFocus: false };
      } catch (e) {
        if (/target closed|no tab/i.test(String((e && e.message) || e))) throw e;
        return await withWindowFocusLock(
          params.tabId,
          async (switched) => {
            const r = await captureWithPrimer(params.tabId, captureParams, { primerMs, timeoutMs: 12000 });
            return { data: r.data, format, switchedFocus: switched };
          },
          { restoreFocus: params.restoreFocus !== false, timeoutMs: 16000 },
        );
      }
    }

    case 'page.pdf': {
      await ensureDomain(params.tabId, 'Page');
      const r = await cdp(params.tabId, 'Page.printToPDF', {
        landscape: !!params.landscape,
        printBackground: params.printBackground !== false,
        ...(params.pageRanges ? { pageRanges: String(params.pageRanges) } : {}),
        ...(params.scale ? { scale: Number(params.scale) } : {}),
      });
      return { data: r.data };
    }

    case 'hover': {
      const px = Math.round(params.x);
      const py = Math.round(params.y);
      const doHover = async () => {
        await cdp(params.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, buttons: 0 });
        return { hovered: true, x: px, y: py };
      };
      const t = await chrome.tabs.get(params.tabId).catch(() => null);
      if (t && !t.active && params.autoFocus !== false) {
        return await withWindowFocusLock(params.tabId, doHover, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 12000,
        });
      }
      return await doHover();
    }

    case 'click': {
      const { tabId, x, y, button = 'left', clickCount = 1, hover = false, holdMs = 0, mode = 'auto', autoFocus } = params;
      const px = Math.round(x);
      const py = Math.round(y);
      const downButtons = button === 'left' ? 1 : button === 'right' ? 2 : 4;
      const cdpClick = async () => {
        if (hover) {
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, buttons: 0 });
        }
        await cdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: px,
          y: py,
          button,
          clickCount,
          buttons: downButtons,
        });
        if (holdMs > 0) await sleep(holdMs);
        await cdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: px,
          y: py,
          button,
          clickCount,
          buttons: 0,
        });
        return { clicked: true, x: px, y: py, hovered: hover };
      };

      if (mode === 'dom') {
        const res = await execLight(tabId, pageDomClickAtFunc, [px, py], 'MAIN');
        if (!res || !res.clicked) throw new Error(`坐标 (${px}, ${py}) 未命中可点击元素`);
        return res;
      }

      const t = await chrome.tabs.get(tabId).catch(() => null);
      const isBg = !!t && !t.active;
      if (!isBg) {
        return await cdpClick();
      }

      if (mode === 'cdp' || autoFocus === true || button !== 'left' || clickCount > 1 || hover) {
        return await withWindowFocusLock(tabId, cdpClick, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 15000,
        });
      }

      const domRes = await execLight(tabId, pageDomClickAtFunc, [px, py], 'MAIN').catch(() => null);
      if (domRes && domRes.clicked) return domRes;
      return await withWindowFocusLock(tabId, cdpClick, {
        restoreFocus: params.restoreFocus !== false,
        timeoutMs: 15000,
      });
    }

    case 'drag': {
      const { tabId, fromX, fromY, toX, toY, steps = 10, durationMs = 240 } = params;
      const sx = Math.round(fromX);
      const sy = Math.round(fromY);
      const ex = Math.round(toX);
      const ey = Math.round(toY);
      const n = Math.max(2, Math.min(40, Number(steps) || 10));
      const stepDelay = Math.max(5, Math.round((Number(durationMs) || 240) / n));

      const doDrag = async () => {
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, buttons: 0 });
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1, buttons: 1 });
        for (let i = 1; i <= n; i++) {
          const t = i / n;
          const cx = Math.round(sx + (ex - sx) * t);
          const cy = Math.round(sy + (ey - sy) * t);
          await sleep(stepDelay);
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'left', buttons: 1 });
        }
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: 'left', clickCount: 1, buttons: 0 });
        return { dragged: true, from: [sx, sy], to: [ex, ey] };
      };

      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t && !t.active && params.autoFocus !== false) {
        return await withWindowFocusLock(tabId, doDrag, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 20000,
        });
      }
      return await doDrag();
    }

    case 'file.upload': {
      const { tabId, selector, files } = params;
      if (!selector || !Array.isArray(files) || !files.length) {
        throw new Error('file.upload 需要 selector 和非空 files[] 路径数组');
      }
      await ensureDomain(tabId, 'DOM');
      const doc = await cdp(tabId, 'DOM.getDocument', { depth: 1, pierce: true });
      const q = await cdp(tabId, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector });
      if (!q || !q.nodeId) throw new Error(`找不到文件输入框: ${selector}`);
      await cdp(tabId, 'DOM.setFileInputFiles', { nodeId: q.nodeId, files });
      return { uploaded: true, selector, filesCount: files.length };
    }

    case 'type':
      await cdp(params.tabId, 'Input.insertText', { text: params.text });
      return { typed: params.text.length };

    case 'press': {
      const spec = parseKeyCombo(params.key);
      await cdp(params.tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
      await cdp(params.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...spec });
      return { pressed: params.key };
    }

    case 'keys': {
      const list = params.specs || params.keys || [];
      for (const k of list) {
        await cdp(params.tabId, 'Input.dispatchKeyEvent', k);
      }
      return { sent: list.length };
    }

    case 'scroll': {
      const deltaX = params.deltaX ?? params.dx ?? 0;
      const deltaY = params.deltaY ?? params.dy ?? 0;
      const mode = params.mode || 'auto';
      const selector = params.selector || null;

      if (mode === 'dom' || selector) {
        const r = await execLight(params.tabId, pageScrollFunc, [deltaX, deltaY, selector], 'MAIN');
        if (r && r.scrolled === false) throw new Error(r.error || 'scroll 失败');
        return r || { scrolled: true, via: 'dom', deltaX, deltaY };
      }

      if (mode === 'auto') {
        const t = await chrome.tabs.get(params.tabId).catch(() => null);
        if (!t || !t.active) {
          const r = await execLight(params.tabId, pageScrollFunc, [deltaX, deltaY, null], 'MAIN');
          return r || { scrolled: true, via: 'dom', deltaX, deltaY };
        }
        try {
          await cdp(params.tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: params.x ?? 100,
            y: params.y ?? 100,
            deltaX,
            deltaY,
          });
          return { scrolled: true, via: 'wheel', deltaX, deltaY };
        } catch {
          const r = await execLight(params.tabId, pageScrollFunc, [deltaX, deltaY, null], 'MAIN');
          return r || { scrolled: true, via: 'dom', deltaX, deltaY };
        }
      }

      await cdp(params.tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: params.x ?? 100,
        y: params.y ?? 100,
        deltaX,
        deltaY,
      });
      return { scrolled: true, via: 'wheel', deltaX, deltaY };
    }

    case 'cookies.get': {
      await ensureDomain(params.tabId, 'Network');
      let cookies;
      if (params.all === true) {
        const r = await cdp(params.tabId, 'Network.getAllCookies', {});
        cookies = r.cookies || [];
      } else {
        let urls;
        if (params.url) {
          urls = [params.url];
        } else {
          const tab = await chrome.tabs.get(params.tabId);
          if (tab && tab.url && /^https?:/i.test(tab.url)) urls = [tab.url];
        }
        const r = urls
          ? await cdp(params.tabId, 'Network.getCookies', { urls })
          : await cdp(params.tabId, 'Network.getAllCookies', {});
        cookies = r.cookies || [];
      }
      if (params.domain) {
        const d = String(params.domain).toLowerCase();
        cookies = cookies.filter((c) => String(c.domain || '').toLowerCase().includes(d));
      }
      return cookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        expires: c.expires,
        session: c.session,
      }));
    }

    /* ----------------------------------------------------------- 网络 & Console */

    case 'net.start': {
      const max = Math.max(10, Math.min(1000, Number(params.max || 200)));
      await ensureDomain(params.tabId, 'Network', {
        maxTotalBufferSize: 16 * 1024 * 1024,
        maxResourceBufferSize: 4 * 1024 * 1024,
      });
      netState.set(params.tabId, { enabled: true, max, items: [], byId: new Map() });
      return { capturing: true, tabId: params.tabId, max };
    }

    case 'net.stop': {
      const ns = netState.get(params.tabId);
      if (ns) ns.enabled = false;
      const set = enabledDomains.get(params.tabId);
      if (set && set.has('Network')) {
        set.delete('Network');
        await cdp(params.tabId, 'Network.disable', {}).catch(() => {});
      }
      return { capturing: false, tabId: params.tabId };
    }

    case 'net.list': {
      const ns = netState.get(params.tabId);
      if (!ns) return { capturing: false, items: [] };
      let items = ns.items;
      if (params.filter) {
        items = items.filter((x) => safeMatches(x.url, params.filter));
      }
      if (params.type) {
        const tp = String(params.type).toLowerCase();
        items = items.filter((x) => String(x.type || '').toLowerCase() === tp);
      }
      if (params.clear) {
        const out = items.slice();
        ns.items = [];
        ns.byId.clear();
        return { capturing: ns.enabled, count: out.length, items: out };
      }
      return { capturing: ns.enabled, count: items.length, items: items.slice(-Number(params.limit || 100)) };
    }

    case 'net.body': {
      const maxChars = Number(params.maxChars || 16000);
      const r = await cdp(params.tabId, 'Network.getResponseBody', { requestId: params.requestId });
      const body = String(r.body || '');
      return {
        requestId: params.requestId,
        base64Encoded: !!r.base64Encoded,
        length: body.length,
        truncated: body.length > maxChars,
        body: body.slice(0, maxChars),
      };
    }

    case 'console.start': {
      const max = Math.max(10, Math.min(1000, Number(params.max || 200)));
      await ensureDomain(params.tabId, 'Runtime');
      consoleState.set(params.tabId, { enabled: true, max, items: [] });
      return { capturing: true, tabId: params.tabId, max };
    }

    case 'console.stop': {
      const cs = consoleState.get(params.tabId);
      if (cs) cs.enabled = false;
      const set = enabledDomains.get(params.tabId);
      if (set && set.has('Runtime')) {
        set.delete('Runtime');
        await cdp(params.tabId, 'Runtime.disable', {}).catch(() => {});
      }
      return { capturing: false, tabId: params.tabId };
    }

    case 'console.list': {
      const cs = consoleState.get(params.tabId);
      if (!cs) return { capturing: false, items: [] };
      let items = cs.items;
      if (params.level) {
        const lv = String(params.level).toLowerCase();
        items = items.filter((x) => String(x.level || '').toLowerCase() === lv);
      }
      if (params.clear) {
        const out = items.slice();
        cs.items = [];
        return { capturing: cs.enabled, count: out.length, items: out };
      }
      return { capturing: cs.enabled, count: items.length, items: items.slice(-Number(params.limit || 100)) };
    }

    /* ----------------------------------------------------------- 原生弹窗 */

    case 'dialog.config': {
      await ensureDomain(params.tabId, 'Page');
      let ds = dialogState.get(params.tabId);
      if (!ds) {
        ds = { autoMode: null, promptText: '', pending: null, history: [] };
        dialogState.set(params.tabId, ds);
      }
      if (params.autoMode !== undefined) {
        ds.autoMode = params.autoMode === 'accept' || params.autoMode === 'dismiss' ? params.autoMode : null;
      }
      if (params.promptText !== undefined) ds.promptText = String(params.promptText || '');
      return { configured: true, autoMode: ds.autoMode, pending: ds.pending };
    }

    case 'dialog.status': {
      const ds = dialogState.get(params.tabId);
      return ds
        ? { autoMode: ds.autoMode, pending: ds.pending, history: ds.history }
        : { autoMode: null, pending: null, history: [] };
    }

    case 'dialog.handle': {
      await ensureDomain(params.tabId, 'Page');
      const accept = params.accept !== false;
      await cdp(params.tabId, 'Page.handleJavaScriptDialog', {
        accept,
        ...(accept && params.promptText !== undefined ? { promptText: String(params.promptText) } : {}),
      });
      const ds = dialogState.get(params.tabId);
      if (ds) ds.pending = null;
      return { handled: true, accept };
    }

    default:
      throw new Error(`unknown method: ${method}`);
  }
}

/* --------------------------------------------------------------- 生命周期 */

chrome.runtime.onInstalled.addListener(() => {
  loadConfig().then(connect);
});
chrome.runtime.onStartup.addListener(() => {
  loadConfig().then(connect);
});
chrome.alarms.create('agent-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'agent-keepalive') connect();
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'status.get') {
    reply({
      version: chrome.runtime.getManifest().version || VERSION,
      clientId: clientId || 'ext',
      wsUrl,
      connected: !!(socket && socket.readyState === WebSocket.OPEN),
      lastError,
      lastConnectedAt,
      attachedTabs: [...attached],
    });
    return false;
  }
  if (msg && msg.type === 'reconnect') {
    try {
      socket && socket.close();
    } catch {
      /* ignore */
    }
    connecting = false;
    reconnectAttempt = 0;
    loadConfig().then(() => {
      connect();
      reply({ ok: true, wsUrl });
    });
    return true;
  }
  if (msg && msg.type === 'detachAll') {
    detachAllTabs()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'setWsUrl' && msg.wsUrl) {
    wsUrl = msg.wsUrl;
    chrome.storage.local.set({ wsUrl });
    try {
      socket && socket.close();
    } catch {
      /* ignore */
    }
    connecting = false;
    reconnectAttempt = 0;
    setTimeout(connect, 300);
    reply({ ok: true, wsUrl });
    return true;
  }
  return false;
});

loadConfig().then(connect);
