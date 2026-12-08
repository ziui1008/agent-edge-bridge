// background.js — Agent Edge Bridge（扩展侧 v1.5.0）
//
// 两条通道：
//   1) 轻量通道：chrome.scripting / chrome.tabs（dom.read / dom.snapshot / dom.wait / dom.locateText / dom.select / dom.click / page.fetch / storage / nav.history，不弹黄条）
//   2) 完整 CDP 通道：chrome.debugger（交互 / 自动切焦点截图 / PDF / 上传 / 拖拽 / 网络抓包 / Console 捕获 / 弹窗拦截）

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
      version: chrome.runtime.getManifest().version,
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
  send({ type: 'tab.removed', tabId });
});

/* ----------------------------------------------------- 轻量脚本（无黄条） */

function pageReadFunc(selector, maxChars) {
  const dpr = window.devicePixelRatio || 1;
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
        try {
          const cdoc = node.contentDocument;
          const cwin = node.contentWindow;
          if (cdoc && cwin) {
            const ir = node.getBoundingClientRect();
            const cs = win.getComputedStyle(node);
            if (cs.display !== 'none' && cs.visibility !== 'hidden' && ir.width >= 2 && ir.height >= 2) {
              frameCount++;
              const bl = parseFloat(cs.borderLeftWidth) || 0;
              const bt = parseFloat(cs.borderTopWidth) || 0;
              const pl = parseFloat(cs.paddingLeft) || 0;
              const pt = parseFloat(cs.paddingTop) || 0;
              walkRoot(cdoc, cwin, offX + ir.left + bl + pl, offY + ir.top + bt + pt, true, inShadow, depth + 1);
            }
          }
        } catch {
          /* cross-origin iframe */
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
    items,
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
  function findSelect(root, depth) {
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
        const s = findSelect(el.shadowRoot, depth + 1);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) {
            const s = findSelect(el.contentDocument, depth + 1);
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

  const sel = findSelect(document, 0);
  if (!sel || sel.tagName !== 'SELECT') {
    return { ok: false, error: `找不到 <select> 元素: ${selector}` };
  }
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
      error: '未找到匹配的 option',
      available: opts.slice(0, 30).map((o, i) => ({ index: i, value: o.value, label: o.text.trim() })),
    };
  }
  sel.selectedIndex = targetIdx;
  sel.value = opts[targetIdx].value;
  sel.dispatchEvent(new Event('input', { bubbles: true }));
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, index: targetIdx, value: opts[targetIdx].value, label: opts[targetIdx].text.trim() };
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
  function findDeep(root, inFrame, inShadow, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return { el: hit, inFrame, inShadow };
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
        const s = findDeep(el.shadowRoot, inFrame, true, depth + 1);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) {
            const s = findDeep(el.contentDocument, true, inShadow, depth + 1);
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

  const found = findDeep(document, false, false, 0);
  if (!found) return { clicked: false };
  const { el, inFrame, inShadow } = found;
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
  el.click();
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
  };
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
        version: chrome.runtime.getManifest().version,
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

    case 'dom.read':
      return await execLight(params.tabId, pageReadFunc, [params.selector || null, params.maxChars || 4000]);

    case 'dom.snapshot': {
      const snap = await execLight(params.tabId, pageSnapshotFunc, [
        params.max || 80,
        !!params.viewportOnly,
        params.filter || '',
        !!params.drawMarks,
        params.rootSelector || null,
      ]);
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

    case 'dom.select': {
      const res = await execLight(
        params.tabId,
        pageSelectFunc,
        [params.selector, params.value ?? null, params.label ?? null, params.index ?? null],
        'MAIN',
      );
      if (res && res.ok === false) throw new Error(res.error || 'select 失败');
      return res;
    }

    case 'dom.click': {
      if (!params.selector) throw new Error('dom.click 需要 selector');
      const res = await execLight(params.tabId, pageDomClickFunc, [params.selector], 'MAIN');
      if (!res || !res.clicked) throw new Error(`找不到元素: ${params.selector}`);
      return res;
    }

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
      version: chrome.runtime.getManifest().version,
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
