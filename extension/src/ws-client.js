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

export function setRpcHandler(fn) {
  rpcHandler = typeof fn === 'function' ? fn : null;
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
}

export function send(obj) {
  if (wsState.socket && wsState.socket.readyState === WebSocket.OPEN) {
    wsState.socket.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

export function scheduleReconnect() {
  if (wsState.reconnectTimer) clearTimeout(wsState.reconnectTimer);
  const exp = Math.min(wsState.reconnectAttempt, 5);
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** exp)) + Math.round(Math.random() * 400);
  wsState.reconnectAttempt++;
  wsState.reconnectTimer = setTimeout(() => {
    wsState.reconnectTimer = null;
    connect();
  }, delay);
}

export async function loadConfig() {
  try {
    const data = await chrome.storage.local.get(['wsUrl', 'clientId', 'bridgeToken']);
    if (data.wsUrl) wsState.wsUrl = data.wsUrl;
    if (typeof data.bridgeToken === 'string') wsState.token = data.bridgeToken.trim();
    if (data.clientId) {
      wsState.clientId = data.clientId;
    } else {
      wsState.clientId = Math.random().toString(36).slice(2, 10);
      chrome.storage.local.set({ clientId: wsState.clientId }).catch(() => {});
    }
  } catch {
    if (!wsState.clientId) wsState.clientId = Math.random().toString(36).slice(2, 10);
  }
}

export function buildWsConnectUrl(baseWsUrl, token) {
  const raw = String(baseWsUrl || '').trim();
  const tok = String(token || '').trim();
  if (!tok) return raw;
  try {
    const u = new URL(raw);
    if (!u.searchParams.has('token')) u.searchParams.set('token', tok);
    return u.toString();
  } catch {
    return raw;
  }
}

export function forceReconnect(reason) {
  wsState.lastError = reason || '连接已失效，正在重连';
  wsState.reconnectAttempt = 0;
  clearTimers();
  try {
    wsState.socket && wsState.socket.close();
  } catch {
    /* ignore */
  }
  wsState.socket = null;
  wsState.connecting = false;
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
    sock = new WebSocket(buildWsConnectUrl(wsState.wsUrl, wsState.token));
    wsState.socket = sock;
  } catch (e) {
    wsState.connecting = false;
    wsState.lastError = String((e && e.message) || e);
    scheduleReconnect();
    return;
  }

  sock.onopen = () => {
    wsState.connecting = false;
    wsState.reconnectAttempt = 0;
    wsState.lastError = '';
    const now = Date.now();
    wsState.lastConnectedAt = now;
    wsState.lastPongAt = now;
    wsState.lastTickAt = now;
    log('connected to bridge at', wsState.wsUrl);
    let manifestVer = VERSION;
    try {
      manifestVer = chrome.runtime.getManifest().version || VERSION;
    } catch {
      /* ignore */
    }
    send({
      type: 'hello',
      clientId: wsState.clientId || 'ext',
      ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      version: manifestVer,
    });
    clearTimers();
    const timer = setInterval(() => {
      const tNow = Date.now();
      const gap = tNow - wsState.lastTickAt;
      wsState.lastTickAt = tNow;

      if (gap > PING_MS + 10_000) {
        send({ type: 'ping', wake: true, t: tNow });
        if (wsState.wakeProbeTimer) clearTimeout(wsState.wakeProbeTimer);
        wsState.wakeProbeTimer = setTimeout(() => {
          wsState.wakeProbeTimer = null;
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
      send({ type: 'ping', t: tNow });
    }, PING_MS);
    wsState.pingTimer = timer;
    globalThis.__pingTimer = timer;
  };

  sock.onclose = () => {
    wsState.connecting = false;
    clearTimers();
    scheduleReconnect();
  };

  sock.onerror = () => {
    wsState.lastError = 'WebSocket 连接失败（桥没启动？端口不对？）';
    try {
      sock.close();
    } catch {
      /* ignore */
    }
  };

  sock.onmessage = (ev) => {
    wsState.lastPongAt = Date.now();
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
    if (!rpcHandler) {
      send({ id: msg.id, ok: false, error: 'RPC handler not initialized' });
      return;
    }
    Promise.resolve()
      .then(() => rpcHandler(msg))
      .then((result) => send({ id: msg.id, ok: true, result }))
      .catch((err) => {
        const errMsg = String((err && err.message) || err);
        recordRecentError(msg.method, errMsg);
        send({
          id: msg.id,
          ok: false,
          error: errMsg,
          ...(err && err.code ? { errorCode: err.code } : {}),
          ...(err && err.data ? { errorData: err.data } : {}),
        });
      });
  };
}

export function getStatusSnapshot() {
  let manifestVer = VERSION;
  try {
    manifestVer = chrome.runtime.getManifest().version || VERSION;
  } catch {
    /* ignore */
  }
  return {
    version: manifestVer,
    clientId: wsState.clientId || 'ext',
    wsUrl: wsState.wsUrl,
    hasToken: !!wsState.token,
    connected: !!(wsState.socket && wsState.socket.readyState === WebSocket.OPEN),
    lastError: wsState.lastError,
    lastConnectedAt: wsState.lastConnectedAt,
    attachedTabs: [...attached],
    recentErrors: recentErrors.slice(-5).reverse(),
  };
}

export function setWsUrlAndReconnect(url) {
  wsState.wsUrl = url;
  try {
    chrome.storage.local.set({ wsUrl: url });
  } catch {
    /* ignore */
  }
  try {
    wsState.socket && wsState.socket.close();
  } catch {
    /* ignore */
  }
  wsState.connecting = false;
  wsState.reconnectAttempt = 0;
  setTimeout(connect, 300);
}

export function setTokenAndReconnect(token) {
  wsState.token = String(token || '').trim();
  try {
    chrome.storage.local.set({ bridgeToken: wsState.token });
  } catch {
    /* ignore */
  }
  try {
    wsState.socket && wsState.socket.close();
  } catch {
    /* ignore */
  }
  wsState.connecting = false;
  wsState.reconnectAttempt = 0;
  setTimeout(connect, 300);
}
