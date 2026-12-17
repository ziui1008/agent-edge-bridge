// background.js — Agent Edge Bridge MV3 ESM 入口（扩展侧 v2.2.2-alpha）
//
// 两条通道：
//   1) 轻量通道：chrome.scripting / chrome.tabs（dom.read / dom.snapshot 3.0 / dom.fill / dom.wait / dom.locateText / dom.select / dom.click / net.light* / audio.capture / download.* / page.fetch / storage / nav.history，不弹黄条）
//   2) 完整 CDP 通道：chrome.debugger（交互 / 自动切焦点截图 / PDF / 上传 / 拖拽 / 网络抓包 & Fetch Mock / Console 捕获 / 弹窗拦截）

import { VERSION as STATE_VERSION, wsState } from './src/state.js';
import {
  setRpcHandler,
  loadConfig,
  ensureConfigLoaded,
  forceReconnect,
  connect,
  send,
  getStatusSnapshot,
  requestBridgeSummary,
  setWsUrlAndReconnect,
  setTokenAndReconnect,
} from './src/ws-client.js';
import { CDP_METHODS, detachAllTabs, registerDebuggerListeners, handleCdpRpc } from './src/cdp.js';
import { TAB_METHODS, resolveTabId, registerTabListeners, handleTabRpc } from './src/tabs.js';
import { SNAPSHOT_METHODS, handleSnapshotRpc } from './src/snapshot.js';
import { ACTION_METHODS, handleActionRpc } from './src/actions.js';
import { MEDIA_METHODS, registerMediaListeners, handleMediaRpc } from './src/media.js';
import { LIGHT_NET_METHODS, handleLightNetRpc } from './src/network.js';

export const VERSION = STATE_VERSION || '2.2.2-alpha';

async function handle(msg) {
  const { method } = msg;
  const params = msg.params ? { ...msg.params } : {};
  if (params.tabId !== undefined) {
    params.tabId = await resolveTabId(params.tabId);
  }

  if (method === 'status.get') {
    return getStatusSnapshot();
  }
  if (TAB_METHODS.has(method)) {
    return await handleTabRpc(method, params);
  }
  if (SNAPSHOT_METHODS.has(method)) {
    return await handleSnapshotRpc(method, params);
  }
  if (ACTION_METHODS.has(method)) {
    return await handleActionRpc(method, params);
  }
  if (MEDIA_METHODS.has(method)) {
    return await handleMediaRpc(method, params);
  }
  if (LIGHT_NET_METHODS.has(method)) {
    return await handleLightNetRpc(method, params);
  }
  if (CDP_METHODS.has(method)) {
    return await handleCdpRpc(method, params);
  }
  throw new Error(`unknown method: ${method}`);
}

/* --------------------------------------------------------------- 生命周期 (同步顶层注册) */

setRpcHandler(handle);
registerDebuggerListeners();
registerTabListeners({
  onRemoved: (tabId) => send({ type: 'tab.removed', tabId }),
});
registerMediaListeners();

function ensureKeepaliveAlarm() {
  try {
    chrome.alarms.get('agent-keepalive', (existing) => {
      if (!existing) {
        chrome.alarms.create('agent-keepalive', { periodInMinutes: 0.5 });
      }
    });
  } catch {
    chrome.alarms.create('agent-keepalive', { periodInMinutes: 0.5 });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureKeepaliveAlarm();
  ensureConfigLoaded().then(connect);
});
chrome.runtime.onStartup.addListener(() => {
  ensureKeepaliveAlarm();
  ensureConfigLoaded().then(connect);
});
ensureKeepaliveAlarm();
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'agent-keepalive') {
    ensureConfigLoaded().then(connect);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'status.get') {
    ensureConfigLoaded()
      .then(() => (msg.syncBridge === false ? null : requestBridgeSummary(250)))
      .then(() => reply(getStatusSnapshot()))
      .catch(() => reply(getStatusSnapshot()));
    return true;
  }
  if (msg && msg.type === 'reconnect') {
    loadConfig({ force: true })
      .then(() => {
        forceReconnect('');
        reply({ ok: true, wsUrl: wsState.wsUrl });
      })
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'detachAll') {
    detachAllTabs()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'setWsUrl' && msg.wsUrl) {
    setWsUrlAndReconnect(msg.wsUrl)
      .then(() => reply({ ok: true, wsUrl: wsState.wsUrl }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'setToken') {
    setTokenAndReconnect(msg.token || '')
      .then(() => reply({ ok: true, hasToken: !!wsState.token }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  return false;
});

ensureConfigLoaded().then(connect);
