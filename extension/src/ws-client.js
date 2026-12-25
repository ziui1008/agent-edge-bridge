// src/ws-client.js — WebSocket 客户端连接、心跳保活、重连与 RPC 派发（零 chrome.* 顶层调用）

import {
  VERSION,
  RECONNECT_MIN_MS,
  RECONNECT_MAX_MS,
  PING_MS,
  PONG_TIMEOUT_MS,
  WAKE_PROBE_MS,
  wsState,
  attached,
  recentErrors,
  recordRecentError,
} from './state.js';
import { log } from './utils.js';

let rpcHandler = null;
let configPromise = null;
let cachedManifestVersion = '';
const CONNECT_HANDSHAKE_TIMEOUT_MS = 10_000;
const summaryWaiters = new Set();

function getManifestVersion() {
  if (cachedManifestVersion) return cachedManifestVersion;
  let manifestVer = VERSION;
  try {
    const m = chrome.runtime.getManifest();
    manifestVer = m.version_name || m.version || VERSION;
  } catch {
    /* ignore */
  }
  cachedManifestVersion = manifestVer;
  return manifestVer;
}

function resolveSummaryWaiters(summary) {
  if (!summaryWaiters.size) return;
  for (const fn of [...summaryWaiters]) {
    summaryWaiters.delete(fn);
    try {
      fn(summary);
    } catch {
      /* ignore */
    }
  }
}

export function requestBridgeSummary(timeoutMs = 250) {
  if (!wsState.socket || wsState.socket.readyState !== WebSocket.OPEN) {
    return Promise.resolve(wsState.bridgeSummary || null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      summaryWaiters.delete(onSummary);
      resolve(val || wsState.bridgeSummary || null);
    };
    const onSummary = (summary) => finish(summary);
    const timer = setTimeout(() => finish(wsState.bridgeSummary || null), Math.max(50, Number(timeoutMs) || 250));
    summaryWaiters.add(onSummary);
    if (!send({ type: 'status.sync', t: Date.now() })) {
      finish(wsState.bridgeSummary || null);
    }
  });
}

export function setRpcHandler(fn) {
  rpcHandler = typeof fn === 'function' ? fn : null;
}

function detachAndCloseSocket(sock) {
  if (!sock) return;
  try {
    sock.onopen = null;
    sock.onclose = null;
    sock.onerror = null;
    sock.onmessage = null;
    sock.close();
  } catch {
    /* ignore */
  }
}

export function clearTimers() {
  if (wsState.pingTimer) {
    clearInterval(wsState.pingTimer);
    wsState.pingTimer = null;
  }
  if (globalThis.__pingTimer) {
    clearInterval(globalThis.__pingTimer);
    globalThis.__pingTimer = null;
  }
  if (wsState.wakeProbeTimer) {
    clearTimeout(wsState.wakeProbeTimer);
    wsState.wakeProbeTimer = null;
  }
  if (wsState.connectTimer) {
    clearTimeout(wsState.connectTimer);
    wsState.connectTimer = null;
  }
  if (wsState.helloTimer) {
    clearTimeout(wsState.helloTimer);
    wsState.helloTimer = null;
  }
}

const MAX_OUTGOING_WS_CHARS = 24 * 1024 * 1024;
const MAX_BUFFERED_AMOUNT_BYTES = 16 * 1024 * 1024;
const HARD_BUFFERED_AMOUNT_BYTES = 32 * 1024 * 1024;

export function send(obj, targetSock = null) {
  const sock = targetSock || wsState.socket;
  if (!sock || sock !== wsState.socket || sock.readyState !== WebSocket.OPEN) return false;
  try {
    const buffered = Number(sock.bufferedAmount || 0);
    if (buffered > HARD_BUFFERED_AMOUNT_BYTES) {
      return false;
    }
    const raw = JSON.stringify(obj);
    const isRpcReply = !!(obj && obj.id != null);
    if (isRpcReply && raw.length > 4096 && buffered > MAX_BUFFERED_AMOUNT_BYTES) {
      sock.send(
        JSON.stringify({
          id: obj.id,
          ok: false,
          error: `RPC_QUEUE_FULL: 扩展 WS 出站缓冲背压过载 (${(buffered / 1024 / 1024).toFixed(1)} MB)，请稍后重试`,
          errorCode: 'RPC_QUEUE_FULL',
        }),
      );
      return false;
    }
    if (raw.length > MAX_OUTGOING_WS_CHARS) {
      if (isRpcReply) {
        sock.send(
          JSON.stringify({
            id: obj.id,
            ok: false,
            error: `PAYLOAD_TOO_LARGE: 扩展响应体 (${(raw.length / 1024 / 1024).toFixed(1)} MB) 超过 24MB 安全上限，请缩小 maxChars 或筛选范围`,
            errorCode: 'PAYLOAD_TOO_LARGE',
          }),
        );
        return true;
      }
      return false;
    }
    sock.send(raw);
    return true;
  } catch {
    return false;
  }
}

export function scheduleReconnect() {
  if (wsState.reconnectTimer) clearTimeout(wsState.reconnectTimer);
  const exp = Math.min(wsState.reconnectAttempt, 5);
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** exp));
  // ±20% 比例抖动且总延迟封顶 24s，严格小于 MV3 30s SW 休眠窗口
  const delay = Math.min(24000, Math.round(base * (0.8 + Math.random() * 0.4)));
  wsState.reconnectAttempt++;
  wsState.reconnectTimer = setTimeout(() => {
    wsState.reconnectTimer = null;
    connect();
  }, delay);
}

export async function loadConfig({ force = false } = {}) {
  if (!force && configPromise) return configPromise;
  const p = (async () => {
    try {
      const data = await chrome.storage.local.get(['wsUrl', 'clientId', 'bridgeToken', 'autoTabGroup']);
      if (data.wsUrl) wsState.wsUrl = data.wsUrl;
      if (typeof data.bridgeToken === 'string') wsState.token = data.bridgeToken.trim();
      wsState.autoTabGroup = !!data.autoTabGroup;
      if (data.clientId) {
        wsState.clientId = data.clientId;
      } else {
        wsState.clientId = Math.random().toString(36).slice(2, 10);
        chrome.storage.local.set({ clientId: wsState.clientId }).catch(() => {});
      }
    } catch {
      if (configPromise === p) configPromise = null;
      if (!wsState.clientId) wsState.clientId = Math.random().toString(36).slice(2, 10);
    }
  })();
  configPromise = p;
  return p;
}

export function ensureConfigLoaded() {
  return loadConfig({ force: false });
}

async function computeHmacSha256Hex(secret, nonce) {
  const keyStr = String(secret || '').trim();
  const msgStr = String(nonce || '');
  if (!keyStr || !msgStr || !globalThis.crypto?.subtle) return '';
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(keyStr),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(msgStr));
  const bytes = new Uint8Array(sig);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function buildWsConnectUrl(baseWsUrl) {
  const raw = String(baseWsUrl || '').trim();
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (u.searchParams.has('token')) {
      u.searchParams.delete('token');
      return u.toString();
    }
    return raw;
  } catch {
    return raw;
  }
}

export function forceReconnect(reason) {
  wsState.lastError = reason || '连接已失效，正在重连';
  wsState.reconnectAttempt = 0;
  clearTimers();
  if (wsState.reconnectTimer) {
    clearTimeout(wsState.reconnectTimer);
    wsState.reconnectTimer = null;
  }
  const prev = wsState.socket;
  wsState.socket = null;
  wsState.connecting = false;
  wsState.bridgeSummary = null;
  wsState.authState = 'unknown';
  wsState.pairingHint = '';
  resolveSummaryWaiters(null);
  detachAndCloseSocket(prev);
  connect();
}

export function connect() {
  if (wsState.connecting || (wsState.socket && wsState.socket.readyState <= WebSocket.OPEN)) return;
  if (wsState.reconnectTimer) {
    clearTimeout(wsState.reconnectTimer);
    wsState.reconnectTimer = null;
  }
  clearTimers();
  wsState.connecting = true;
  let sock;
  try {
    sock = new WebSocket(buildWsConnectUrl(wsState.wsUrl));
    wsState.socket = sock;
  } catch (e) {
    wsState.connecting = false;
    wsState.socket = null;
    wsState.lastError = String((e && e.message) || e);
    scheduleReconnect();
    return;
  }

  // 握手超时看门狗：防止半开 TCP / 系统休眠导致 connecting 永久卡死
  wsState.connectTimer = setTimeout(() => {
    wsState.connectTimer = null;
    if (wsState.socket !== sock || sock.readyState === WebSocket.OPEN) return;
    forceReconnect('WebSocket 握手超时，强制重连');
  }, CONNECT_HANDSHAKE_TIMEOUT_MS);

  let helloSent = false;
  const clearHelloFallback = () => {
    if (wsState.helloTimer) {
      clearTimeout(wsState.helloTimer);
      wsState.helloTimer = null;
    }
  };
  const sendHelloForSock = async (nonce = '') => {
    if (helloSent || wsState.socket !== sock || sock.readyState !== WebSocket.OPEN) return;
    helloSent = true;
    clearHelloFallback();
    const manifestVer = getManifestVersion();
    let authProof = '';
    if (wsState.token && nonce) {
      try {
        authProof = await computeHmacSha256Hex(wsState.token, nonce);
      } catch {
        authProof = '';
      }
    }
    if (wsState.socket !== sock || sock.readyState !== WebSocket.OPEN) return;
    send(
      {
        type: 'hello',
        clientId: wsState.clientId || 'ext',
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        version: manifestVer,
        autoTabGroup: !!wsState.autoTabGroup,
        ...(authProof ? { authProof } : {}),
      },
      sock,
    );
  };

  sock.onopen = () => {
    if (wsState.socket !== sock) return;
    if (wsState.connectTimer) {
      clearTimeout(wsState.connectTimer);
      wsState.connectTimer = null;
    }
    wsState.connecting = false;
    wsState.reconnectAttempt = 0;
    wsState.lastError = '';
    wsState.authState = 'unknown';
    wsState.pairingHint = '';
    const now = Date.now();
    wsState.lastConnectedAt = now;
    wsState.lastPongAt = now;
    wsState.lastTickAt = now;
    log('connected to bridge at', wsState.wsUrl);
    clearTimers();
    // 等待桥端首帧 auth.challenge（回环通常 <1ms）；若对接旧版桥则 300ms 后自动降级发送普通 hello
    wsState.helloTimer = setTimeout(() => {
      wsState.helloTimer = null;
      sendHelloForSock('');
    }, 300);
    const timer = setInterval(() => {
      if (wsState.socket !== sock) {
        clearInterval(timer);
        return;
      }
      const tNow = Date.now();
      const gap = tNow - wsState.lastTickAt;
      wsState.lastTickAt = tNow;

      if (gap > PING_MS + 10_000) {
        send({ type: 'ping', wake: true, t: tNow }, sock);
        if (wsState.wakeProbeTimer) clearTimeout(wsState.wakeProbeTimer);
        wsState.wakeProbeTimer = setTimeout(() => {
          wsState.wakeProbeTimer = null;
          if (wsState.socket !== sock) return;
          if (wsState.lastPongAt < tNow) {
            forceReconnect('休眠唤醒后心跳未响应，强制重连');
          }
        }, WAKE_PROBE_MS);
        return;
      }

      if (tNow - wsState.lastPongAt > PONG_TIMEOUT_MS) {
        forceReconnect('心跳超时，强制重连');
        return;
      }
      send({ type: 'ping', t: tNow }, sock);
    }, PING_MS);
    wsState.pingTimer = timer;
    globalThis.__pingTimer = timer;
  };

  sock.onclose = (ev) => {
    clearHelloFallback();
    if (wsState.socket !== sock) return;
    wsState.socket = null;
    wsState.connecting = false;
    wsState.bridgeSummary = null;
    wsState.authState = 'unknown';
    wsState.pairingHint = '';
    if (ev && ev.code === 4001) {
      wsState.lastError = '令牌鉴权失败：请运行 edge-ctl token show 并在 Popup 重新配对本机令牌';
    }
    resolveSummaryWaiters(null);
    clearTimers();
    scheduleReconnect();
  };

  sock.onerror = () => {
    if (wsState.socket !== sock) return;
    wsState.lastError = 'WebSocket 连接失败（桥没启动？端口不对？或 Strict 鉴权需配对令牌）';
    try {
      sock.close();
    } catch {
      /* ignore */
    }
  };

  sock.onmessage = (ev) => {
    if (wsState.socket !== sock) return;
    wsState.lastPongAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'auth.challenge') {
      sendHelloForSock(msg.nonce || '');
      return;
    }
    if (msg.type === 'ping') {
      send({ type: 'pong', t: Date.now() }, sock);
      return;
    }
    if (msg.type === 'pong' || msg.type === 'welcome' || msg.type === 'status') {
      if (msg.bridge && typeof msg.bridge === 'object') {
        wsState.bridgeSummary = msg.bridge;
        wsState.authState = msg.bridge.status || 'authenticated';
        wsState.pairingHint = typeof msg.bridge.pairingHint === 'string' ? msg.bridge.pairingHint : '';
        resolveSummaryWaiters(msg.bridge);
      }
      return;
    }
    if (!msg.id) return;
    const originSock = sock;
    if (!rpcHandler) {
      send({ id: msg.id, ok: false, error: 'RPC handler not initialized' }, originSock);
      return;
    }
    Promise.resolve()
      .then(() => rpcHandler(msg))
      .then((result) => send({ id: msg.id, ok: true, result }, originSock))
      .catch((err) => {
        const errMsg = String((err && err.message) || err);
        recordRecentError(msg.method, errMsg);
        send(
          {
            id: msg.id,
            ok: false,
            error: errMsg,
            ...(err && err.code ? { errorCode: err.code } : {}),
            ...(err && err.data ? { errorData: err.data } : {}),
          },
          originSock,
        );
      });
  };
}

export function getStatusSnapshot() {
  const manifestVer = getManifestVersion();
  const extId = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id ? chrome.runtime.id : '';
  return {
    version: manifestVer,
    extId,
    clientId: wsState.clientId || 'ext',
    wsUrl: wsState.wsUrl,
    hasToken: !!wsState.token,
    autoTabGroup: !!wsState.autoTabGroup,
    connected: !!(wsState.socket && wsState.socket.readyState === WebSocket.OPEN),
    authState: wsState.authState || 'unknown',
    pairingHint: wsState.pairingHint || '',
    lastError: wsState.lastError,
    lastConnectedAt: wsState.lastConnectedAt,
    attachedTabs: [...attached],
    recentErrors: recentErrors.slice(-5).reverse(),
    bridgeSummary: wsState.bridgeSummary || null,
  };
}

export async function setWsUrlAndReconnect(url) {
  await ensureConfigLoaded();
  wsState.wsUrl = url;
  try {
    await chrome.storage.local.set({ wsUrl: url });
  } catch {
    /* ignore */
  }
  forceReconnect('');
}

export async function setTokenAndReconnect(token) {
  await ensureConfigLoaded();
  wsState.token = String(token || '').trim();
  try {
    await chrome.storage.local.set({ bridgeToken: wsState.token });
  } catch {
    /* ignore */
  }
  forceReconnect('');
}

export async function setAutoTabGroup(enabled) {
  await ensureConfigLoaded();
  wsState.autoTabGroup = !!enabled;
  try {
    await chrome.storage.local.set({ autoTabGroup: wsState.autoTabGroup });
  } catch {
    /* ignore */
  }
  send({ type: 'config.update', autoTabGroup: wsState.autoTabGroup });
  return { autoTabGroup: wsState.autoTabGroup };
}
