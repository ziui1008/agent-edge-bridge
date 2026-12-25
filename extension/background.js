// background.js — Agent Edge Bridge MV3 ESM 入口（扩展侧 v2.3.1）
//
// 两条通道：
//   1) 轻量通道：chrome.scripting / chrome.tabs / chrome.tabGroups（dom.read / dom.snapshot 3.0 / dom.fill / dom.wait / dom.locateText / dom.select / dom.click / net.light* / audio.capture / download.* / page.fetch / storage / nav.history / tab.group* / recorder.*，不弹黄条）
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
  setAutoTabGroup,
} from './src/ws-client.js';
import { CDP_METHODS, detachAllTabs, registerDebuggerListeners, handleCdpRpc } from './src/cdp.js';
import { TAB_METHODS, resolveTabId, registerTabListeners, handleTabRpc } from './src/tabs.js';
import { SNAPSHOT_METHODS, handleSnapshotRpc } from './src/snapshot.js';
import { ACTION_METHODS, handleActionRpc } from './src/actions.js';
import { MEDIA_METHODS, registerMediaListeners, handleMediaRpc } from './src/media.js';
import { LIGHT_NET_METHODS, handleLightNetRpc } from './src/network.js';
import {
  RECORDER_METHODS,
  registerRecorderListeners,
  handleRecorderRpc,
  handleRecorderPageEvent,
  startRecording,
  stopRecording,
  getRecorderStatus,
  clearRecording,
  removeLastRecordedStep,
  exportRecording,
} from './src/recorder.js';

export const VERSION = STATE_VERSION || '2.3.1';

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
  if (RECORDER_METHODS.has(method)) {
    return await handleRecorderRpc(method, params);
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
registerRecorderListeners();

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

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && msg.type === 'recorder.event') {
    handleRecorderPageEvent(msg.event, sender?.tab?.id ?? null)
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.status') {
    getRecorderStatus()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.start') {
    startRecording({ tabId: msg.tabId ?? 'active', reset: msg.reset !== false })
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.stop') {
    stopRecording()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.clear') {
    clearRecording()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.removeLast') {
    removeLastRecordedStep()
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'recorder.export') {
    exportRecording({ format: msg.format || 'mcp' })
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'setAutoTabGroup') {
    setAutoTabGroup(!!msg.enabled)
      .then((res) => reply({ ok: true, ...res }))
      .catch((e) => reply({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === 'status.get') {
    ensureConfigLoaded()
      .then(() =>
        Promise.all([
          msg.syncBridge === false ? null : requestBridgeSummary(250),
          getRecorderStatus().catch(() => null),
        ]),
      )
      .then(([, recorder]) => reply({ ...getStatusSnapshot(), ...(recorder ? { recorder } : {}) }))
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
