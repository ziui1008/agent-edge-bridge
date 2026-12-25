// src/tabs.js — 标签页管理、窗口焦点锁与 R3 分级智能唤醒（零 chrome.* 顶层调用）

import { windowFocusStates, tabMuteLocks, snapshotRefs, snapshotCache, clearTabState } from './state.js';
import { sleep } from './utils.js';
import { cdp, ensureDomain } from './cdp.js';

export const TAB_METHODS = new Set([
  'tabs.list',
  'tab.resolveActive',
  'tab.create',
  'tab.keepAwake',
  'tab.close',
  'tab.activate',
  'tab.group',
  'tab.ungroup',
  'tab.groups',
  'nav.history',
]);

export const TAB_GROUP_COLORS = Object.freeze([
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
]);
const TAB_GROUP_COLOR_SET = new Set(TAB_GROUP_COLORS);
const VIBRANT_GROUP_COLORS = ['blue', 'cyan', 'green', 'purple', 'orange', 'pink', 'yellow', 'red'];

export function normalizeGroupColor(color, fallbackKey = '') {
  const c = String(color || '').trim().toLowerCase();
  if (c && TAB_GROUP_COLOR_SET.has(c)) return c;
  const key = String(fallbackKey || '').trim();
  if (!key) return 'blue';
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return VIBRANT_GROUP_COLORS[h % VIBRANT_GROUP_COLORS.length];
}

export function buildAgentGroupTitle({ title = '', label = '', agentId = '' } = {}) {
  const explicit = String(title || '').trim();
  if (explicit) return explicit.slice(0, 40);
  const lbl = String(label || '').trim();
  if (lbl) return `Agent: ${lbl}`.slice(0, 32);
  const aid = String(agentId || '').trim();
  if (aid) {
    const shortAid = /^mcp-\d+-([a-z0-9]+)$/i.test(aid) ? aid.replace(/^mcp-\d+-/i, 'mcp-') : aid;
    return `Agent: ${shortAid}`.slice(0, 32);
  }
  return 'Agent';
}

export async function listTabs() {
  const [tabs, lastWin, allWins] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows && chrome.windows.getLastFocused ? chrome.windows.getLastFocused({ populate: false }).catch(() => null) : Promise.resolve(null),
    chrome.windows && chrome.windows.getAll ? chrome.windows.getAll({ populate: false }).catch(() => []) : Promise.resolve([]),
  ]);
  const focusedWinIds = new Set((allWins || []).filter((w) => w && w.focused).map((w) => w.id));
  const lastFocusedId = lastWin ? lastWin.id : null;
  return tabs.map((t) => {
    const fav = t.favIconUrl && !(t.favIconUrl.startsWith('data:') && t.favIconUrl.length > 200) ? t.favIconUrl : undefined;
    return {
      id: t.id,
      windowId: t.windowId,
      active: !!t.active,
      ...(lastFocusedId != null ? { lastFocusedWindow: t.windowId === lastFocusedId } : {}),
      ...(focusedWinIds.size ? { windowFocused: focusedWinIds.has(t.windowId) } : {}),
      title: t.title,
      url: t.url,
      status: t.status,
      discarded: !!t.discarded,
      frozen: !!t.frozen,
      autoDiscardable: t.autoDiscardable !== undefined ? !!t.autoDiscardable : true,
      ...(t.groupId != null && t.groupId >= 0 ? { groupId: t.groupId } : {}),
      ...(t.pinned ? { pinned: true } : {}),
      ...(t.incognito ? { incognito: true } : {}),
      ...(fav ? { favIconUrl: fav } : {}),
    };
  });
}

export async function resolveTabId(raw) {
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

export async function withWindowFocusLock(tabId, fn, { restoreFocus = true, timeoutMs = 15000 } = {}) {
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
    let timer = null;
    const abortState = { aborted: false };
    try {
      const work = (async () => {
        const curTab = await chrome.tabs.get(tabId);
        curTabId = curTab.id;
        if (abortState.aborted) return;
        const win = chrome.windows && chrome.windows.get ? await chrome.windows.get(windowId).catch(() => null) : null;
        if (abortState.aborted) return;
        if (win && win.state === 'minimized' && chrome.windows.update) {
          await chrome.windows.update(windowId, { state: 'normal', focused: false }).catch(() => {});
          await sleep(60);
        }
        if (abortState.aborted) return;
        if (st.savedActiveTabId == null) {
          const activeTabs = await chrome.tabs.query({ windowId, active: true }).catch(() => []);
          if (activeTabs.length) st.savedActiveTabId = activeTabs[0].id;
        }
        let switched = false;
        if (!curTab.active) {
          switched = true;
          await chrome.tabs.update(tabId, { active: true });
          await sleep(24);
        }
        if (abortState.aborted) return;
        return await fn(switched, abortState);
      })();
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            abortState.aborted = true;
            reject(new Error(`窗口焦点锁操作超时 ${timeoutMs}ms`));
          }, timeoutMs);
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

export async function waitForTabComplete(tabId, timeoutMs = 15000, { waitForReloadStart = false, beforeWait = null } = {}) {
  const checkNow = async () => {
    const t = await chrome.tabs.get(tabId);
    return t;
  };

  if (!waitForReloadStart && typeof beforeWait !== 'function') {
    const immediate = await checkNow();
    if (immediate && immediate.status === 'complete' && !immediate.discarded) {
      return immediate;
    }
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let endTimer = null;
    let hasOnUpdated = false;
    let hasOnRemoved = false;
    let sawLoading = !waitForReloadStart;
    let startAt = 0;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      if (hasOnUpdated && chrome.tabs.onUpdated && chrome.tabs.onUpdated.removeListener) {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      }
      if (hasOnRemoved && chrome.tabs.onRemoved && chrome.tabs.onRemoved.removeListener) {
        chrome.tabs.onRemoved.removeListener(onRemoved);
      }
    };

    const done = (err, tab) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(tab);
    };

    const canResolveComplete = (t) => {
      if (!t || t.status !== 'complete' || t.discarded) return false;
      if (sawLoading) return true;
      return startAt > 0 && Date.now() - startAt >= 250 && !t.frozen;
    };

    let inspecting = false;
    const inspect = async () => {
      if (settled || inspecting) return;
      inspecting = true;
      try {
        const t = await checkNow();
        if (!t) {
          done(new Error(`标签页 ${tabId} 不存在`));
          return;
        }
        if (t.status === 'loading') {
          sawLoading = true;
        } else if (canResolveComplete(t)) {
          done(null, t);
        }
      } catch (e) {
        done(e);
      } finally {
        inspecting = false;
      }
    };

    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId || settled) return;
      const status = (changeInfo && changeInfo.status) || (tab && tab.status);
      const discarded = changeInfo && changeInfo.discarded !== undefined ? changeInfo.discarded : tab && tab.discarded;
      const frozen = changeInfo && changeInfo.frozen !== undefined ? changeInfo.frozen : tab && tab.frozen;
      if (status === 'loading') {
        sawLoading = true;
        return;
      }
      if (status === 'complete' && !discarded) {
        if (sawLoading || (startAt > 0 && Date.now() - startAt >= 250 && !frozen)) {
          done(null, tab || { id: tabId, status: 'complete', discarded: false });
        }
      }
    };

    const onRemoved = (removedId) => {
      if (removedId === tabId) {
        done(new Error(`标签页 ${tabId} 在 reload 唤醒期间被关闭`));
      }
    };

    if (chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener) {
      hasOnUpdated = true;
      chrome.tabs.onUpdated.addListener(onUpdated);
    }
    if (chrome.tabs.onRemoved && chrome.tabs.onRemoved.addListener) {
      hasOnRemoved = true;
      chrome.tabs.onRemoved.addListener(onRemoved);
    }

    endTimer = setTimeout(() => done(new Error(`等待标签页 ${tabId} reload 完成超时 (${timeoutMs}ms)`)), timeoutMs);

    const startPolling = () => {
      if (settled) return;
      startAt = Date.now();
      pollTimer = setInterval(inspect, 150);
      if (!waitForReloadStart) inspect();
    };

    if (typeof beforeWait === 'function') {
      Promise.resolve()
        .then(() => beforeWait())
        .then(startPolling, (e) => done(e));
    } else {
      startPolling();
    }
  });
}

export async function reloadAndWaitForComplete(tabId, timeoutMs = 15000) {
  return await waitForTabComplete(tabId, timeoutMs, {
    waitForReloadStart: true,
    beforeWait: () => chrome.tabs.reload(tabId),
  });
}

export async function ensureTabAwake(tabId, { wake = false, timeoutMs = 15000 } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab) throw new Error(`找不到标签页: ${tabId}`);

  if (tab.discarded === true) {
    if (wake !== true) {
      const err = new Error(
        `[TAB_DISCARDED] Tab ${tabId} 已被浏览器回收休眠 (discarded=true)；默认快速失败。传 wake=true（CLI --wake）可自动 reload 唤醒`,
      );
      err.code = 'TAB_DISCARDED';
      err.data = {
        code: 'TAB_DISCARDED',
        tabId,
        discarded: true,
        frozen: !!tab.frozen,
        autoDiscardable: tab.autoDiscardable !== undefined ? !!tab.autoDiscardable : true,
        hint: '标签页渲染进程已被回收 (discarded)。请传入 wake: true（CLI 用 --wake）自动 reload 唤醒后再试。',
      };
      throw err;
    }
    const reloadBudgetMs = Math.max(5000, Math.min(20000, Number(timeoutMs) || 15000));
    await reloadAndWaitForComplete(tabId, reloadBudgetMs);
    return { woke: true, method: 'reload', wasDiscarded: true, wasFrozen: !!tab.frozen };
  }

  if (tab.frozen === true) {
    const wakeResult = await withWindowFocusLock(
      tabId,
      async (_switched, abortState) => {
        if (abortState?.aborted) return { thawed: false };
        let cur = await chrome.tabs.get(tabId);
        if (cur && cur.discarded) return { thawed: false, becameDiscarded: true };
        if (cur && cur.frozen) {
          if (abortState?.aborted) return { thawed: false };
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
        }
        const delays = [0, 25, 50, 100, 100, 100, 125];
        for (const d of delays) {
          if (abortState?.aborted) return { thawed: false };
          if (d > 0) await sleep(d);
          if (abortState?.aborted) return { thawed: false };
          cur = await chrome.tabs.get(tabId);
          if (cur && cur.discarded) {
            return { thawed: false, becameDiscarded: true };
          }
          if (!cur || !cur.frozen) {
            return { thawed: true };
          }
        }
        return { thawed: false };
      },
      { restoreFocus: true, timeoutMs: 5000 },
    );

    if (wakeResult && wakeResult.becameDiscarded) {
      if (wake !== true) {
        const err = new Error(
          `[TAB_DISCARDED] Tab ${tabId} 在唤醒过程中被浏览器回收 (discarded)；请传入 wake: true（CLI 用 --wake）自动 reload 后重试`,
        );
        err.code = 'TAB_DISCARDED';
        err.data = {
          code: 'TAB_DISCARDED',
          tabId,
          discarded: true,
          frozen: false,
          autoDiscardable: tab.autoDiscardable !== undefined ? !!tab.autoDiscardable : true,
          hint: '标签页在唤醒途中被回收 (discarded)。请传入 wake: true（CLI 用 --wake）自动 reload 唤醒后再试。',
        };
        throw err;
      }
      const reloadBudgetMs = Math.max(5000, Math.min(20000, Number(timeoutMs) || 15000));
      await reloadAndWaitForComplete(tabId, reloadBudgetMs);
      return { woke: true, method: 'reload', wasDiscarded: true, wasFrozen: true };
    }

    if (wakeResult && wakeResult.thawed) {
      return { woke: true, method: 'focus-lock', wasDiscarded: false, wasFrozen: true };
    }

    if (wake === true) {
      const reloadBudgetMs = Math.max(5000, Math.min(20000, Number(timeoutMs) || 15000));
      await reloadAndWaitForComplete(tabId, reloadBudgetMs);
      return { woke: true, method: 'reload', wasDiscarded: false, wasFrozen: true };
    }

    const err = new Error(
      `[TAB_FROZEN] Tab ${tabId} 仍处于 frozen 状态，焦点唤醒未解除；可稍后重试或传 wake: true 强制 reload`,
    );
    err.code = 'TAB_FROZEN';
    err.data = {
      code: 'TAB_FROZEN',
      tabId,
      frozen: true,
      discarded: false,
      hint: '标签页仍处于 frozen 状态，焦点唤醒未解除；可稍后重试或传 wake: true 强制 reload。',
    };
    throw err;
  }

  return { woke: false, wasDiscarded: false, wasFrozen: false };
}

const tabOriginPaths = new Map();
const tabGroupLocks = new Map(); // "${windowId}:${title}" -> tail Promise (prevents duplicate groups on concurrent claim)

function enqueueTabGroupOp(lockKey, fn) {
  const prev = tabGroupLocks.get(lockKey) || Promise.resolve();
  const cur = prev.then(fn, fn);
  const cleanup = cur.then(
    () => {
      if (tabGroupLocks.get(lockKey) === cleanup) tabGroupLocks.delete(lockKey);
    },
    () => {
      if (tabGroupLocks.get(lockKey) === cleanup) tabGroupLocks.delete(lockKey);
    },
  );
  tabGroupLocks.set(lockKey, cleanup);
  return cur;
}

function extractOriginPath(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl || '').split('#')[0].split('?')[0];
  }
}

export function registerTabListeners({ onRemoved } = {}) {
  if (chrome?.tabs?.onRemoved?.addListener) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      tabOriginPaths.delete(tabId);
      clearTabState(tabId);
      tabMuteLocks.delete(tabId);
      if (typeof onRemoved === 'function') {
        onRemoved(tabId);
      }
    });
  }
  if (chrome?.tabs?.onUpdated?.addListener) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (!changeInfo) return;
      if (changeInfo.status === 'loading') {
        snapshotRefs.delete(tabId);
        snapshotCache.delete(tabId);
      } else if (changeInfo.url) {
        // 忽略仅 #hash 或同路径 query replaceState 变更，避免 SPA 局部更新误清空句柄与增量基线
        const nextOriginPath = extractOriginPath(changeInfo.url);
        const prevOriginPath = tabOriginPaths.get(tabId);
        tabOriginPaths.set(tabId, nextOriginPath);
        if (prevOriginPath && prevOriginPath !== nextOriginPath) {
          snapshotRefs.delete(tabId);
          snapshotCache.delete(tabId);
        }
      }
    });
  }
}

export async function handleTabRpc(method, params) {
  switch (method) {
    case 'tabs.list':
      return await listTabs();

    case 'tab.resolveActive': {
      const tabId = await resolveTabId('active');
      return { tabId };
    }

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
        return {
          id: t ? t.id : 0,
          windowId: t ? t.windowId : win ? win.id : 0,
          url: t ? t.url : targetUrl,
          title: t ? t.title : '',
          createdWindow: true,
        };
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

    case 'tab.group': {
      if (!chrome?.tabs?.group) {
        return { grouped: false, unsupported: true, reason: 'chrome.tabs.group API unavailable' };
      }
      const rawIds = Array.isArray(params.tabIds)
        ? params.tabIds
        : params.tabId != null
          ? [params.tabId]
          : [];
      const ids = [];
      for (const raw of rawIds) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
      }
      if (!ids.length) throw new Error('tab.group 需要有效的 tabId 或 tabIds');

      let windowId = params.windowId != null ? Number(params.windowId) : null;
      if (!Number.isInteger(windowId) || windowId <= 0) {
        const firstTab = await chrome.tabs.get(ids[0]);
        windowId = firstTab?.windowId ?? null;
      }

      const finalTitle =
        params.title !== undefined || params.label !== undefined || params.agentId !== undefined
          ? buildAgentGroupTitle({ title: params.title, label: params.label, agentId: params.agentId })
          : '';
      const hasExplicitColor = typeof params.color === 'string' && TAB_GROUP_COLOR_SET.has(params.color.trim().toLowerCase());
      const finalColor = normalizeGroupColor(params.color, finalTitle || params.agentId || '');

      const lockKey = `${windowId ?? 'any'}:${finalTitle || '__anon__'}`;
      return await enqueueTabGroupOp(lockKey, async () => {
        let targetGroupId = params.groupId != null && Number(params.groupId) >= 0 ? Number(params.groupId) : null;
        let reused = false;

        if (targetGroupId == null && params.reuseByTitle !== false && finalTitle && chrome?.tabGroups?.query) {
          try {
            const queryObj = windowId != null ? { windowId, title: finalTitle } : { title: finalTitle };
            const existing = await chrome.tabGroups.query(queryObj);
            if (Array.isArray(existing) && existing.length > 0 && existing[0]?.id != null) {
              targetGroupId = existing[0].id;
              reused = true;
            }
          } catch {
            /* fallback to creating new group */
          }
        }

        let groupId;
        if (targetGroupId != null) {
          try {
            groupId = await chrome.tabs.group({ groupId: targetGroupId, tabIds: ids });
          } catch (e) {
            if (params.groupId != null) throw e;
            reused = false;
            groupId = await chrome.tabs.group({ tabIds: ids });
          }
        } else {
          groupId = await chrome.tabs.group({ tabIds: ids });
        }

        if (chrome?.tabGroups?.update) {
          const updateProps = {};
          if (!reused || params.title !== undefined) {
            if (finalTitle) updateProps.title = finalTitle;
          }
          if (!reused || hasExplicitColor) {
            if (finalColor) updateProps.color = finalColor;
          }
          if (params.collapsed !== undefined) {
            updateProps.collapsed = !!params.collapsed;
          }
          if (Object.keys(updateProps).length > 0) {
            await chrome.tabGroups.update(groupId, updateProps).catch(() => {});
          }
        }

        return {
          grouped: true,
          groupId,
          title: finalTitle || undefined,
          color: finalColor,
          ...(params.collapsed !== undefined ? { collapsed: !!params.collapsed } : {}),
          tabIds: ids,
          reused,
        };
      });
    }

    case 'tab.ungroup': {
      if (!chrome?.tabs?.ungroup) {
        return { ungrouped: false, unsupported: true, count: 0, tabIds: [] };
      }
      const rawIds = Array.isArray(params.tabIds)
        ? params.tabIds
        : params.tabId != null
          ? [params.tabId]
          : [];
      const ids = [];
      for (const raw of rawIds) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
      }
      if (!ids.length) throw new Error('tab.ungroup 需要有效的 tabId 或 tabIds');

      const ungrouped = [];
      try {
        await chrome.tabs.ungroup(ids.length === 1 ? ids[0] : ids);
        ungrouped.push(...ids);
      } catch {
        for (const id of ids) {
          try {
            await chrome.tabs.ungroup(id);
            ungrouped.push(id);
          } catch {
            /* tab may already be ungrouped or closed */
          }
        }
      }
      return { ungrouped: true, tabIds: ungrouped, count: ungrouped.length };
    }

    case 'tab.groups': {
      if (!chrome?.tabGroups?.query) {
        return { count: 0, groups: [], unsupported: true };
      }
      const q = {};
      if (params.windowId != null && Number.isInteger(Number(params.windowId))) q.windowId = Number(params.windowId);
      if (typeof params.title === 'string' && params.title.trim()) q.title = params.title.trim();
      if (typeof params.color === 'string' && TAB_GROUP_COLOR_SET.has(params.color.trim().toLowerCase())) {
        q.color = params.color.trim().toLowerCase();
      }
      const [groups, allTabs] = await Promise.all([
        chrome.tabGroups.query(q),
        chrome.tabs.query({}).catch(() => []),
      ]);
      const tabsByGroup = new Map();
      for (const t of allTabs || []) {
        if (t && t.groupId != null && t.groupId >= 0) {
          if (!tabsByGroup.has(t.groupId)) tabsByGroup.set(t.groupId, []);
          tabsByGroup.get(t.groupId).push(t.id);
        }
      }
      const list = (groups || []).map((g) => ({
        id: g.id,
        windowId: g.windowId,
        title: g.title || '',
        color: g.color || 'grey',
        collapsed: !!g.collapsed,
        tabIds: tabsByGroup.get(g.id) || [],
      }));
      return { count: list.length, groups: list };
    }

    case 'nav.history': {
      const op = params.op;
      if (op === 'back' || op === 'forward') {
        try {
          if (op === 'back') await chrome.tabs.goBack(params.tabId);
          else await chrome.tabs.goForward(params.tabId);
          return { ok: true, op };
        } catch (err) {
          // Chromium History Manipulation Intervention 会导致 chrome.tabs.goBack 跳过无用户手势的 Page.navigate 历史项；
          // 回退至 CDP Page.getNavigationHistory + Page.navigateToHistoryEntry 精准跳转相邻历史条目
          try {
            await ensureDomain(params.tabId, 'Page');
            const hist = await cdp(params.tabId, 'Page.getNavigationHistory', {});
            const entries = Array.isArray(hist?.entries) ? hist.entries : [];
            const curIdx = Number(hist?.currentIndex);
            const targetIdx = op === 'back' ? curIdx - 1 : curIdx + 1;
            if (Number.isInteger(curIdx) && targetIdx >= 0 && targetIdx < entries.length && entries[targetIdx]?.id != null) {
              await cdp(params.tabId, 'Page.navigateToHistoryEntry', { entryId: entries[targetIdx].id });
              return { ok: true, op, via: 'cdp-history' };
            }
          } catch {
            /* fall through and rethrow original error */
          }
          throw err;
        }
      }
      if (op === 'reload') {
        await chrome.tabs.reload(params.tabId, { bypassCache: !!params.ignoreCache });
        return { ok: true, op, bypassCache: !!params.ignoreCache };
      }
      throw new Error(`未知 nav.history 操作: ${op}`);
    }

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
