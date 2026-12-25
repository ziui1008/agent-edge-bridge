// src/state.js — 扩展全局共享常量、状态 Map 与 LRU 清理工具（零 chrome.* 顶层调用）

export const VERSION = '2.3.1';
export const DEFAULT_WS = 'ws://127.0.0.1:9223';
export const RECONNECT_MIN_MS = 1000;
export const RECONNECT_MAX_MS = 20000; // 严格低于 MV3 30s SW 休眠窗口
export const PING_MS = 15000;
export const PONG_TIMEOUT_MS = 25000;
export const WAKE_PROBE_MS = 3000;
export const MAX_REF_TABS = 32;
export const MAX_SESSION_SNAPSHOT_TABS = 12;
export const SESSION_SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const SESSION_SNAPSHOT_PREFIX = 'ae_snap_tab_';
const SESSION_SNAPSHOT_INDEX_KEY = 'ae_snap_tabs';
const MAX_SESSION_SNAPSHOT_CHARS = 256 * 1024;

export const wsState = {
  clientId: '',
  wsUrl: DEFAULT_WS,
  token: '',
  autoTabGroup: false,
  socket: null,
  connecting: false,
  reconnectTimer: null,
  reconnectAttempt: 0,
  connectTimer: null,
  helloTimer: null,
  wakeProbeTimer: null,
  pingTimer: null,
  lastError: '',
  lastConnectedAt: 0,
  lastPongAt: 0,
  lastTickAt: 0,
  bridgeSummary: null,
  authState: 'unknown',
  pairingHint: '',
};

export const attached = new Set();
export const attaching = new Map(); // tabId -> Promise
export const tabGenerations = new Map(); // tabId -> monotonic generation counter
export const enabledDomains = new Map(); // tabId -> Set<string>
export const enablingDomains = new Map(); // "${tabId}:${domain}" -> Promise
export const windowFocusStates = new Map(); // windowId -> { tail, waiters, savedActiveTabId, shouldRestore }
export const focusEmulationRefCount = new Map(); // tabId -> active focus-emulation nesting count
export const shotState = new Map(); // tabId -> { lastSuccessAt, pendingDrain, consecutiveSlow }

export const netState = new Map(); // tabId -> { enabled, max, items, byId }
export const mockState = new Map(); // tabId -> { enabled, nextRuleId, rules: [...] }
export const consoleState = new Map(); // tabId -> { enabled, max, items }
export const dialogState = new Map(); // tabId -> { autoMode, promptText, pending, history }
export const dialogWaiters = new Map(); // tabId -> Set<(info) => void>
export const snapshotRefs = new Map(); // tabId -> Map<ref, item> (LRU capped at MAX_REF_TABS)
export const snapshotCache = new Map(); // tabId -> { url, rootSelector, viewportOnly, filter, locatorKey, ts, itemsByKey }
export const tabMuteLocks = new Map(); // tabId -> { count: number, wasMuted: boolean }
export const pendingAudioRenames = new Map(); // token -> { targetFilename, resolveDownloadId }
export const pendingDirectAudioByUrl = new Map(); // url -> [{ targetFilename, createdAt }]
export const pendingDirectAudioById = new Map(); // downloadId -> { targetFilename, url }
export const pendingDownloadRenames = new Map(); // token -> { targetFilename, subdir, resolveDownloadId }
export const pendingDirectDownloadByUrl = new Map(); // url -> [{ targetFilename, subdir, createdAt }]
export const pendingDirectDownloadById = new Map(); // downloadId -> { targetFilename, subdir, url }
export const pendingClickDownloadWatchers = new Map(); // watcherId -> { subdir, filename, urlPattern, resolve, reject, timer, createdAt }
export const recentErrors = []; // ring buffer (max 10) of { ts, method, error }

export function recordRecentError(method, error) {
  recentErrors.push({
    ts: Date.now(),
    method: String(method || 'unknown'),
    error: String(error || 'unknown error').slice(0, 240),
  });
  while (recentErrors.length > 10) recentErrors.shift();
}

function getSessionStorage() {
  return typeof chrome !== 'undefined' && chrome?.storage?.session ? chrome.storage.session : null;
}

export function persistSnapshotSession(tabId) {
  const storage = getSessionStorage();
  if (!storage || tabId == null) return Promise.resolve(false);
  const tid = Number(tabId);
  if (!Number.isFinite(tid) || tid <= 0) return Promise.resolve(false);
  const refMap = snapshotRefs.get(tid);
  const cache = snapshotCache.get(tid);
  if (!refMap && !cache) return Promise.resolve(false);
  const payload = {
    v: 1,
    ts: Date.now(),
    refs: refMap ? [...refMap.entries()] : null,
    cache: cache
      ? {
          url: cache.url || '',
          rootSelector: cache.rootSelector ?? null,
          viewportOnly: !!cache.viewportOnly,
          filter: cache.filter || '',
          locatorKey: cache.locatorKey || '',
          maxItems: cache.maxItems ?? null,
          includeFrames: cache.includeFrames ?? null,
          ts: cache.ts || Date.now(),
          items:
            cache.itemsByKey instanceof Map
              ? [...cache.itemsByKey.values()].map((v) => v.item)
              : Array.isArray(cache.items)
                ? cache.items
                : [],
        }
      : null,
  };
  let approxChars = 0;
  try {
    approxChars = JSON.stringify(payload).length;
  } catch {
    return Promise.resolve(false);
  }
  if (approxChars > MAX_SESSION_SNAPSHOT_CHARS) {
    return Promise.resolve(false);
  }
  const key = `${SESSION_SNAPSHOT_PREFIX}${tid}`;
  return Promise.resolve()
    .then(async () => {
      const idxWrap = await storage.get(SESSION_SNAPSHOT_INDEX_KEY).catch(() => ({}));
      const prevIdx = Array.isArray(idxWrap?.[SESSION_SNAPSHOT_INDEX_KEY]) ? idxWrap[SESSION_SNAPSHOT_INDEX_KEY] : [];
      const nextIdx = prevIdx.filter((id) => id !== tid);
      nextIdx.push(tid);
      const evictedKeys = [];
      while (nextIdx.length > MAX_SESSION_SNAPSHOT_TABS) {
        const oldId = nextIdx.shift();
        if (oldId != null) evictedKeys.push(`${SESSION_SNAPSHOT_PREFIX}${oldId}`);
      }
      await storage.set({ [key]: payload, [SESSION_SNAPSHOT_INDEX_KEY]: nextIdx });
      if (evictedKeys.length) {
        await storage.remove(evictedKeys).catch(() => {});
      }
      return true;
    })
    .catch(() => false);
}

export async function hydrateSnapshotSession(tabId) {
  const storage = getSessionStorage();
  if (!storage || tabId == null) return false;
  const tid = Number(tabId);
  if (!Number.isFinite(tid) || tid <= 0) return false;
  if (snapshotRefs.has(tid) && snapshotCache.has(tid)) return true;
  const key = `${SESSION_SNAPSHOT_PREFIX}${tid}`;
  try {
    const res = await storage.get(key);
    const rec = res && res[key];
    if (!rec || typeof rec !== 'object') return false;
    if (!rec.ts || Date.now() - Number(rec.ts) > SESSION_SNAPSHOT_TTL_MS) {
      storage.remove(key).catch(() => {});
      return false;
    }
    let hydrated = false;
    if (!snapshotRefs.has(tid) && Array.isArray(rec.refs)) {
      setSnapshotRefs(tid, new Map(rec.refs));
      hydrated = true;
    }
    if (!snapshotCache.has(tid) && rec.cache && typeof rec.cache === 'object') {
      setSnapshotCache(tid, rec.cache);
      hydrated = true;
    }
    return hydrated;
  } catch {
    return false;
  }
}

export function removeSnapshotSession(tabId) {
  const storage = getSessionStorage();
  if (!storage || tabId == null) return Promise.resolve();
  const tid = Number(tabId);
  if (!Number.isFinite(tid) || tid <= 0) return Promise.resolve();
  const key = `${SESSION_SNAPSHOT_PREFIX}${tid}`;
  return Promise.resolve()
    .then(async () => {
      await storage.remove(key).catch(() => {});
      const idxWrap = await storage.get(SESSION_SNAPSHOT_INDEX_KEY).catch(() => ({}));
      const prevIdx = Array.isArray(idxWrap?.[SESSION_SNAPSHOT_INDEX_KEY]) ? idxWrap[SESSION_SNAPSHOT_INDEX_KEY] : null;
      if (prevIdx && prevIdx.includes(tid)) {
        await storage.set({ [SESSION_SNAPSHOT_INDEX_KEY]: prevIdx.filter((id) => id !== tid) }).catch(() => {});
      }
    })
    .catch(() => {});
}

export function setSnapshotRefs(tabId, refMap) {
  snapshotRefs.delete(tabId);
  snapshotRefs.set(tabId, refMap);
  while (snapshotRefs.size > MAX_REF_TABS) {
    const oldest = snapshotRefs.keys().next().value;
    if (oldest === undefined) break;
    snapshotRefs.delete(oldest);
  }
}

export function setSnapshotCache(tabId, entry) {
  snapshotCache.delete(tabId);
  snapshotCache.set(tabId, entry);
  while (snapshotCache.size > MAX_REF_TABS) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotCache.delete(oldest);
  }
}

export function getTabGeneration(tabId) {
  return tabGenerations.get(tabId) || 0;
}

export function bumpTabGeneration(tabId) {
  const next = (tabGenerations.get(tabId) || 0) + 1;
  tabGenerations.set(tabId, next);
  return next;
}

export function clearTabState(tabId, { keepRefs = false } = {}) {
  bumpTabGeneration(tabId);
  attached.delete(tabId);
  attaching.delete(tabId);
  enabledDomains.delete(tabId);
  const prefix = `${tabId}:`;
  for (const k of enablingDomains.keys()) {
    if (k.startsWith(prefix)) enablingDomains.delete(k);
  }
  netState.delete(tabId);
  mockState.delete(tabId);
  consoleState.delete(tabId);
  dialogState.delete(tabId);
  dialogWaiters.delete(tabId);
  shotState.delete(tabId);
  focusEmulationRefCount.delete(tabId);
  tabMuteLocks.delete(tabId);
  if (!keepRefs) {
    snapshotRefs.delete(tabId);
    snapshotCache.delete(tabId);
    removeSnapshotSession(tabId);
  }
}
