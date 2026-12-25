// src/recorder.js — Popup 轻量动作录制引擎（零黄条 ISOLATED world 监听 → 导出 MCP steps[] & CLI batch；零 chrome.* 顶层调用）

import { resolveTabId } from './tabs.js';

export const RECORDER_METHODS = new Set([
  'recorder.start',
  'recorder.stop',
  'recorder.status',
  'recorder.export',
  'recorder.clear',
]);

const SESSION_KEY = 'ae_recorder_state';
const MAX_RECORDED_STEPS = 200;
const MAX_SESSION_CHARS = 128 * 1024;
const RESTRICTED_URL_RE = /^(?:chrome|edge|about|chrome-extension|extension|devtools|view-source):/i;
const STORE_URL_RE = /^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)\b/i;

export const recorderState = {
  hydrated: false,
  active: false,
  tabId: null,
  startedAt: 0,
  startUrl: '',
  lastUrl: '',
  steps: [],
};

let hydratePromise = null;
let persistInFlight = false;
let persistDirty = false;
let persistWaiters = [];

function getSessionStorage() {
  return typeof chrome !== 'undefined' && chrome?.storage?.session ? chrome.storage.session : null;
}

function updateRecorderBadge(active) {
  try {
    if (!chrome?.action?.setBadgeText) return;
    chrome.action.setBadgeText({ text: active ? 'REC' : '' }).catch?.(() => {});
    if (active && chrome.action.setBadgeBackgroundColor) {
      chrome.action.setBadgeBackgroundColor({ color: '#d92b2b' }).catch?.(() => {});
    }
  } catch {
    /* ignore */
  }
}

export async function hydrateRecorderSession() {
  if (recorderState.hydrated) return recorderState;
  if (hydratePromise) return await hydratePromise;
  const p = (async () => {
    const storage = getSessionStorage();
    if (!storage) {
      recorderState.hydrated = true;
      return recorderState;
    }
    try {
      const wrap = await storage.get(SESSION_KEY);
      const saved = wrap && wrap[SESSION_KEY];
      if (saved && typeof saved === 'object') {
        recorderState.active = !!saved.active;
        recorderState.tabId = Number.isInteger(saved.tabId) ? saved.tabId : null;
        recorderState.startedAt = Number(saved.startedAt) || 0;
        recorderState.startUrl = String(saved.startUrl || '');
        recorderState.lastUrl = String(saved.lastUrl || '');
        recorderState.steps = Array.isArray(saved.steps) ? saved.steps.slice(0, MAX_RECORDED_STEPS) : [];
        if (recorderState.active) updateRecorderBadge(true);
      }
      recorderState.hydrated = true;
    } catch {
      recorderState.hydrated = true;
    } finally {
      if (hydratePromise === p) hydratePromise = null;
    }
    return recorderState;
  })();
  hydratePromise = p;
  return await p;
}

async function writeRecorderSnapshotNow(storage) {
  let steps = recorderState.steps.slice(0, MAX_RECORDED_STEPS);
  const makeSnap = (list) => ({
    active: !!recorderState.active,
    tabId: recorderState.tabId,
    startedAt: recorderState.startedAt,
    startUrl: recorderState.startUrl,
    lastUrl: recorderState.lastUrl,
    steps: list,
  });
  let snapshot = makeSnap(steps);
  try {
    while (steps.length > 1 && JSON.stringify(snapshot).length > MAX_SESSION_CHARS) {
      steps = steps.slice(Math.max(1, Math.floor(steps.length / 4)));
      snapshot = makeSnap(steps);
    }
    await storage.set({ [SESSION_KEY]: snapshot });
    return true;
  } catch {
    return false;
  }
}

export function persistRecorderSession() {
  const storage = getSessionStorage();
  if (!storage) return Promise.resolve(false);
  return new Promise((resolve) => {
    persistWaiters.push(resolve);
    persistDirty = true;
    if (persistInFlight) return;
    persistInFlight = true;
    (async () => {
      let lastOk = true;
      try {
        while (persistDirty) {
          persistDirty = false;
          const batchWaiters = persistWaiters;
          persistWaiters = [];
          lastOk = await writeRecorderSnapshotNow(storage);
          if (!persistDirty) {
            for (const w of batchWaiters) w(lastOk);
          } else {
            // 新写入到达：让本批等待者顺延至最新快照落盘后再统一返回，保证强持久语义
            persistWaiters = batchWaiters.concat(persistWaiters);
          }
        }
      } finally {
        persistInFlight = false;
        const leftover = persistWaiters;
        persistWaiters = [];
        for (const w of leftover) w(lastOk);
      }
    })();
  });
}

/* --------------------------------------------------- 纯函数：归一化 / 合并 / 导出 */

function sanitizeLocator(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  if (typeof raw.role === 'string' && raw.role.trim()) out.role = raw.role.trim().slice(0, 40);
  if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.trim().slice(0, 80);
  if (typeof raw.label === 'string' && raw.label.trim()) out.label = raw.label.trim().slice(0, 80);
  if (typeof raw.text === 'string' && raw.text.trim()) out.text = raw.text.trim().slice(0, 80);
  if (raw.exact === true) out.exact = true;
  if (Number.isInteger(raw.nth) && raw.nth > 0) out.nth = raw.nth;
  return Object.keys(out).length ? out : null;
}

function hasStrongSemanticLocator(loc) {
  if (!loc || typeof loc !== 'object') return false;
  return !!(loc.label || loc.name || (loc.role && loc.text));
}

function summarizeStep(step) {
  const target =
    step.locator?.label ||
    step.locator?.name ||
    step.locator?.text ||
    step.selector ||
    '';
  const shortTarget = target.length > 26 ? `${target.slice(0, 25)}…` : target;
  switch (step.action) {
    case 'nav': {
      let hostPath = step.url || '';
      try {
        const u = new URL(step.url);
        hostPath = `${u.host}${u.pathname}`;
      } catch {
        /* keep raw */
      }
      return `打开 ${hostPath.length > 34 ? `${hostPath.slice(0, 33)}…` : hostPath}`;
    }
    case 'fill': {
      const val = step.redacted ? '***（密码已脱敏）' : String(step.text || '');
      const shortVal = val.length > 18 ? `${val.slice(0, 17)}…` : val;
      return `输入 ${shortTarget || '输入框'} = "${shortVal}"`;
    }
    case 'select': {
      const choice = step.label || step.value || '';
      return `选择 ${shortTarget || '下拉框'} → "${choice.slice(0, 18)}"`;
    }
    case 'press':
      return `按键 ${step.key || ''}`;
    case 'dom_click':
    default:
      return `点击 ${shortTarget || '元素'}`;
  }
}

export function normalizeRecordedEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const action = String(raw.action || '').trim();
  if (!['nav', 'dom_click', 'fill', 'select', 'press'].includes(action)) return null;

  const ts = Number(raw.ts) || Date.now();
  if (action === 'nav') {
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const step = { ts, action: 'nav', url };
    step.summary = summarizeStep(step);
    return step;
  }

  if (action === 'press') {
    const key = String(raw.key || '').trim();
    if (!key) return null;
    const step = { ts, action: 'press', key };
    step.summary = summarizeStep(step);
    return step;
  }

  const selector = typeof raw.selector === 'string' && raw.selector.trim() ? raw.selector.trim().slice(0, 240) : '';
  const shadowPath = Array.isArray(raw.shadowPath)
    ? raw.shadowPath.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12)
    : [];
  const locator = sanitizeLocator(raw.locator);
  if (!selector && !locator) return null;

  const base = {
    ts,
    action,
    ...(locator ? { locator } : {}),
    ...(selector ? { selector } : {}),
    ...(shadowPath.length ? { shadowPath } : {}),
  };

  if (action === 'fill') {
    const isPassword =
      raw.isPassword === true ||
      String(raw.inputType || '').toLowerCase() === 'password' ||
      raw.redacted === true;
    const text = isPassword ? '<PASSWORD_REDACTED>' : String(raw.text ?? '').slice(0, 2000);
    const step = {
      ...base,
      text,
      ...(isPassword ? { redacted: true } : {}),
    };
    step.summary = summarizeStep(step);
    return step;
  }

  if (action === 'select') {
    const value = raw.value != null ? String(raw.value) : '';
    const label = raw.label != null ? String(raw.label).trim() : '';
    if (!value && !label) return null;
    const step = {
      ...base,
      ...(label ? { label } : {}),
      ...(value ? { value } : {}),
    };
    step.summary = summarizeStep(step);
    return step;
  }

  const step = { ...base };
  step.summary = summarizeStep(step);
  return step;
}

function stepTargetKey(step) {
  if (!step) return '';
  const sh = Array.isArray(step.shadowPath) ? step.shadowPath.join('>>>') : '';
  return `${sh}|${step.selector || ''}|${step.locator ? JSON.stringify(step.locator) : ''}`;
}

export function appendRecordedStep(steps, rawEvent, maxSteps = MAX_RECORDED_STEPS) {
  const normalized = normalizeRecordedEvent(rawEvent);
  if (!normalized) return { appended: false, coalesced: false, count: steps.length };

  const last = steps.length ? steps[steps.length - 1] : null;

  if (normalized.action === 'nav') {
    if (last && last.action === 'nav' && last.url === normalized.url) {
      return { appended: false, coalesced: true, count: steps.length };
    }
  }

  if (normalized.action === 'fill' && last) {
    const sameTarget = stepTargetKey(last) === stepTargetKey(normalized);
    if (last.action === 'fill' && sameTarget) {
      steps[steps.length - 1] = normalized;
      return { appended: true, coalesced: true, count: steps.length };
    }
    if (last.action === 'dom_click' && sameTarget && normalized.ts - last.ts <= 3000) {
      steps[steps.length - 1] = normalized;
      return { appended: true, coalesced: true, count: steps.length };
    }
  }

  if (normalized.action === 'select' && last) {
    const sameTarget = stepTargetKey(last) === stepTargetKey(normalized);
    if ((last.action === 'select' || last.action === 'dom_click') && sameTarget && normalized.ts - last.ts <= 3000) {
      steps[steps.length - 1] = normalized;
      return { appended: true, coalesced: true, count: steps.length };
    }
  }

  if (steps.length >= maxSteps) {
    steps.shift();
  }
  steps.push(normalized);
  return { appended: true, coalesced: false, count: steps.length };
}

function toCleanStepPayload(step, { forCli = false } = {}) {
  const hasShadow = Array.isArray(step.shadowPath) && step.shadowPath.length > 0;
  const preferLocator = hasStrongSemanticLocator(step.locator) && !hasShadow;
  const targetFields = preferLocator
    ? { locator: step.locator }
    : {
        ...(step.selector ? { selector: step.selector } : {}),
        ...(hasShadow ? { shadowPath: step.shadowPath } : {}),
        ...(!step.selector && step.locator ? { locator: step.locator } : {}),
      };

  const opKey = forCli ? 'op' : 'action';
  switch (step.action) {
    case 'nav':
      return { [opKey]: 'nav', url: step.url };
    case 'fill':
      return { [opKey]: 'fill', ...targetFields, text: step.text ?? '' };
    case 'select':
      return {
        [opKey]: 'select',
        ...targetFields,
        ...(step.label ? { label: step.label } : { value: step.value ?? '' }),
      };
    case 'press':
      return { [opKey]: 'press', key: step.key };
    case 'dom_click':
    default:
      return { [opKey]: 'dom_click', ...targetFields };
  }
}

export function exportStepsAsMcp(steps, { tabId = null } = {}) {
  const list = Array.isArray(steps) ? steps.map((s) => toCleanStepPayload(s, { forCli: false })) : [];
  return {
    tab: Number.isInteger(tabId) && tabId > 0 ? tabId : 'active',
    steps: list,
  };
}

export function exportStepsAsCliBatch(steps, { tabId = null } = {}) {
  const tab = Number.isInteger(tabId) && tabId > 0 ? tabId : 'active';
  return (Array.isArray(steps) ? steps : []).map((s) => ({
    tab,
    ...toCleanStepPayload(s, { forCli: true }),
  }));
}

/* ------------------------------------------- 注入页内零黄条监听（ISOLATED world） */

function pageInstallRecorderFunc() {
  if (window.__AEB_RECORDER_ACTIVE__) return { installed: true, alreadyActive: true };
  window.__AEB_RECORDER_ACTIVE__ = true;

  const esc = (s) => {
    try {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    } catch {
      /* fallback */
    }
    return String(s).replace(/([^\w-])/g, '\\$1');
  };

  const isRandomId = (id) => {
    if (!id || id.length > 48) return true;
    if (/^:r[0-9a-z]+:$/i.test(id)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return true;
    if (/\d{6,}/.test(id)) return true;
    return false;
  };

  const localSelector = (el, root) => {
    if (!el || el.nodeType !== 1) return '';
    const scope = root || document;
    if (el.id && !isRandomId(el.id)) {
      try {
        if (scope.querySelectorAll(`#${esc(el.id)}`).length === 1) return `#${esc(el.id)}`;
      } catch {
        /* ignore */
      }
    }
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-cy');
    if (testId && testId.length <= 60) {
      const attr = el.hasAttribute('data-testid')
        ? 'data-testid'
        : el.hasAttribute('data-test-id')
          ? 'data-test-id'
          : 'data-cy';
      const sel = `[${attr}="${testId.replace(/"/g, '\\"')}"]`;
      try {
        if (scope.querySelectorAll(sel).length === 1) return sel;
      } catch {
        /* ignore */
      }
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && nameAttr.length <= 60) {
      const sel = `${el.tagName.toLowerCase()}[name="${nameAttr.replace(/"/g, '\\"')}"]`;
      try {
        if (scope.querySelectorAll(sel).length === 1) return sel;
      } catch {
        /* ignore */
      }
    }

    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== scope && cur !== document.body && depth < 4) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && !isRandomId(cur.id)) {
        parts.unshift(`#${esc(cur.id)}`);
        break;
      }
      const parent = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const sameTagSibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      if (sameTagSibs.length > 1) {
        parts.unshift(`${tag}:nth-of-type(${sameTagSibs.indexOf(cur) + 1})`);
      } else {
        parts.unshift(tag);
      }
      cur = parent;
      depth++;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  };

  const getShadowPath = (el) => {
    const hosts = [];
    let root = el.getRootNode ? el.getRootNode() : document;
    let guard = 0;
    while (root && root instanceof ShadowRoot && root.host && guard < 12) {
      const host = root.host;
      const parentRoot = host.getRootNode ? host.getRootNode() : document;
      hosts.unshift(localSelector(host, parentRoot));
      root = parentRoot;
      guard++;
    }
    return hosts;
  };

  const inferRole = (el) => {
    const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return '';
  };

  const getAccessibleLabel = (el) => {
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    if (ariaLabel) return ariaLabel;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const root = el.getRootNode ? el.getRootNode() : document;
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => root.getElementById?.(id)?.textContent?.trim() || document.getElementById(id)?.textContent?.trim() || '')
        .filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${esc(el.id)}"]`);
        if (lbl && lbl.textContent) return lbl.textContent.trim();
      } catch {
        /* ignore */
      }
    }
    const parentLabel = el.closest?.('label');
    if (parentLabel) {
      // 零克隆浅层文本扫描（避免在大型表单包裹 <label> 上触发整棵子树 cloneNode）
      const parts = [];
      let totalLen = 0;
      let visited = 0;
      const skipTags = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'SCRIPT', 'STYLE']);
      const stack = [parentLabel];
      while (stack.length && visited < 64 && totalLen < 160) {
        const node = stack.pop();
        visited++;
        if (node.nodeType === 3) {
          const s = (node.nodeValue || '').trim();
          if (s) {
            parts.push(s);
            totalLen += s.length + 1;
          }
        } else if (node.nodeType === 1 && !skipTags.has(node.tagName)) {
          const kids = node.childNodes;
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
      }
      const txt = parts.join(' ').trim();
      if (txt) return txt;
    }
    const placeholder = (el.getAttribute('placeholder') || '').trim();
    if (placeholder) return placeholder;
    return '';
  };

  const buildTargetInfo = (el) => {
    const root = el.getRootNode ? el.getRootNode() : document;
    const selector = localSelector(el, root);
    const shadowPath = getShadowPath(el);
    const role = inferRole(el);
    const label = getAccessibleLabel(el).replace(/\s+/g, ' ').trim().slice(0, 80);
    const ownText = (el.tagName === 'INPUT' ? el.value || '' : el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const locator = {};
    if (role) locator.role = role;
    const isField = role === 'textbox' || role === 'searchbox' || role === 'combobox';
    if (isField && label) {
      locator.label = label;
    } else if (!isField) {
      const name = label || ownText || (el.getAttribute('title') || '').trim().slice(0, 80);
      if (name) {
        locator.name = name;
        locator.exact = true;
      }
    }
    return {
      selector,
      ...(shadowPath.length ? { shadowPath } : {}),
      ...(Object.keys(locator).length ? { locator } : {}),
    };
  };

  const isTextEditable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (el.isContentEditable) return true;
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color'].includes(t);
    }
    return false;
  };

  const isSensitiveInput = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (String(el.type || '').toLowerCase() === 'password') return true;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    if (/\b(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/.test(ac)) return true;
    const hint = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
    return /(?:^|[\s._-])(?:passwd|password|pwd|passcode|cvv|cvc|otp|totp|pin|secret|apikey|api_key|access_token|auth_token|token)(?:$|[\s._-])/i.test(hint);
  };

  const emit = (event) => {
    try {
      chrome.runtime.sendMessage({ type: 'recorder.event', event: { ...event, ts: Date.now() } }).catch?.(() => {});
    } catch {
      /* extension context invalidated */
    }
  };

  const findClickable = (start) => {
    let cur = start;
    for (let i = 0; i < 6 && cur && cur.nodeType === 1; i++) {
      const tag = cur.tagName.toLowerCase();
      const role = (cur.getAttribute('role') || '').toLowerCase();
      if (
        tag === 'button' ||
        tag === 'a' ||
        tag === 'summary' ||
        tag === 'input' ||
        tag === 'select' ||
        tag === 'textarea' ||
        ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option'].includes(role)
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return start;
  };

  const pendingInputs = new WeakMap();
  const pendingTimers = new Set();

  const clearPendingForEl = (el) => {
    const t = pendingInputs.get(el);
    if (t) {
      clearTimeout(t);
      pendingTimers.delete(t);
      pendingInputs.delete(el);
      return true;
    }
    return false;
  };

  const flushEditable = (el) => {
    clearPendingForEl(el);
    if (!window.__AEB_RECORDER_ACTIVE__) return;
    const sensitive = isSensitiveInput(el);
    const val = el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value ?? '');
    emit({
      action: 'fill',
      ...buildTargetInfo(el),
      inputType: el.type || (el.isContentEditable ? 'contenteditable' : el.tagName.toLowerCase()),
      isPassword: sensitive,
      text: sensitive ? '<PASSWORD_REDACTED>' : String(val),
    });
  };

  const onClick = (ev) => {
    if (!ev.isTrusted) return;
    const rawTarget = (typeof ev.composedPath === 'function' && ev.composedPath()[0]) || ev.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;
    const el = findClickable(rawTarget);
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === 'SELECT' || isTextEditable(el)) return;
    emit({
      action: 'dom_click',
      ...buildTargetInfo(el),
    });
  };

  const onInput = (ev) => {
    if (!ev.isTrusted) return;
    const el = (typeof ev.composedPath === 'function' && ev.composedPath()[0]) || ev.target;
    if (!isTextEditable(el)) return;
    clearPendingForEl(el);
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      flushEditable(el);
    }, 220);
    pendingTimers.add(timer);
    pendingInputs.set(el, timer);
  };

  const onBlur = (ev) => {
    if (!ev.isTrusted) return;
    const el = (typeof ev.composedPath === 'function' && ev.composedPath()[0]) || ev.target;
    if (el && isTextEditable(el) && pendingInputs.has(el)) {
      flushEditable(el);
    }
  };

  const onChange = (ev) => {
    if (!ev.isTrusted) return;
    const el = (typeof ev.composedPath === 'function' && ev.composedPath()[0]) || ev.target;
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      emit({
        action: 'select',
        ...buildTargetInfo(el),
        value: el.value ?? '',
        label: opt ? (opt.textContent || '').trim() : '',
      });
      return;
    }
    if (isTextEditable(el)) {
      flushEditable(el);
    }
  };

  const onKeyDown = (ev) => {
    if (!ev.isTrusted) return;
    if (ev.key !== 'Enter' && ev.key !== 'Escape') return;
    const el = (typeof ev.composedPath === 'function' && ev.composedPath()[0]) || ev.target;
    if (el && isTextEditable(el) && ev.key === 'Enter' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) {
      flushEditable(el);
      emit({ action: 'press', key: 'Enter' });
    } else if (ev.key === 'Escape') {
      emit({ action: 'press', key: 'Escape' });
    }
  };

  document.addEventListener('click', onClick, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('blur', onBlur, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('keydown', onKeyDown, true);

  window.__AEB_RECORDER_STOP__ = () => {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('input', onInput, true);
    document.removeEventListener('blur', onBlur, true);
    document.removeEventListener('change', onChange, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.__AEB_RECORDER_ACTIVE__ = false;
    delete window.__AEB_RECORDER_STOP__;
  };

  return { installed: true, alreadyActive: false };
}

function pageUninstallRecorderFunc() {
  if (typeof window.__AEB_RECORDER_STOP__ === 'function') {
    window.__AEB_RECORDER_STOP__();
    return { stopped: true };
  }
  window.__AEB_RECORDER_ACTIVE__ = false;
  return { stopped: false };
}

async function injectRecorderIntoTab(tabId) {
  if (!chrome?.scripting?.executeScript) return false;
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    world: 'ISOLATED',
    func: pageInstallRecorderFunc,
  });
  return true;
}

async function uninstallRecorderFromTab(tabId) {
  if (!chrome?.scripting?.executeScript || !Number.isInteger(tabId)) return;
  await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: false },
      world: 'ISOLATED',
      func: pageUninstallRecorderFunc,
    })
    .catch(() => {});
}

export async function getRecorderStatus() {
  await hydrateRecorderSession();
  return {
    active: !!recorderState.active,
    tabId: recorderState.tabId,
    startedAt: recorderState.startedAt,
    startUrl: recorderState.startUrl,
    count: recorderState.steps.length,
    steps: recorderState.steps.map((s, idx) => ({
      idx: idx + 1,
      action: s.action,
      summary: s.summary || summarizeStep(s),
      ...(s.redacted ? { redacted: true } : {}),
    })),
  };
}

export async function startRecording({ tabId = 'active', reset = true, includeStartNav = true } = {}) {
  await hydrateRecorderSession();
  const resolvedId = await resolveTabId(tabId);
  const tab = await chrome.tabs.get(resolvedId);
  const url = String(tab?.url || '');
  if (!url || RESTRICTED_URL_RE.test(url) || STORE_URL_RE.test(url)) {
    throw new Error('当前页面为浏览器内置页或扩展商店页，无法录制；请切换到普通 http/https 网页后再开始录制');
  }

  await injectRecorderIntoTab(resolvedId);

  if (recorderState.active && recorderState.tabId && recorderState.tabId !== resolvedId) {
    await uninstallRecorderFromTab(recorderState.tabId);
  }

  if (reset) {
    recorderState.steps = [];
  }
  recorderState.active = true;
  recorderState.tabId = resolvedId;
  recorderState.startedAt = Date.now();
  recorderState.startUrl = url;
  recorderState.lastUrl = url;

  if (includeStartNav && /^https?:\/\//i.test(url)) {
    appendRecordedStep(recorderState.steps, { action: 'nav', url, ts: recorderState.startedAt });
  }

  updateRecorderBadge(true);
  await persistRecorderSession();
  return await getRecorderStatus();
}

export async function stopRecording() {
  await hydrateRecorderSession();
  const prevTabId = recorderState.tabId;
  recorderState.active = false;
  updateRecorderBadge(false);
  if (prevTabId) {
    await uninstallRecorderFromTab(prevTabId);
  }
  await persistRecorderSession();
  return await getRecorderStatus();
}

export async function clearRecording() {
  await hydrateRecorderSession();
  recorderState.steps = [];
  await persistRecorderSession();
  return await getRecorderStatus();
}

export async function removeLastRecordedStep() {
  await hydrateRecorderSession();
  if (recorderState.steps.length > 0) {
    recorderState.steps.pop();
    await persistRecorderSession();
  }
  return await getRecorderStatus();
}

export async function exportRecording({ format = 'mcp', tabId = null } = {}) {
  await hydrateRecorderSession();
  const targetTab = tabId != null ? Number(tabId) : recorderState.tabId;
  if (format === 'batch' || format === 'cli') {
    const batch = exportStepsAsCliBatch(recorderState.steps, { tabId: targetTab });
    return {
      format: 'batch',
      count: batch.length,
      payload: batch,
      json: JSON.stringify(batch, null, 2),
    };
  }
  const mcp = exportStepsAsMcp(recorderState.steps, { tabId: targetTab });
  return {
    format: 'mcp',
    count: mcp.steps.length,
    payload: mcp,
    json: JSON.stringify(mcp, null, 2),
  };
}

export async function handleRecorderPageEvent(event, senderTabId = null) {
  await hydrateRecorderSession();
  if (!recorderState.active) return { ignored: true };
  if (senderTabId != null && recorderState.tabId != null && Number(senderTabId) !== Number(recorderState.tabId)) {
    return { ignored: true };
  }
  const res = appendRecordedStep(recorderState.steps, event);
  if (res.appended) {
    await persistRecorderSession();
  }
  return res;
}

export function registerRecorderListeners() {
  if (chrome?.tabs?.onUpdated?.addListener) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (recorderState.hydrated && !recorderState.active) return;
      hydrateRecorderSession()
        .then(async () => {
          if (!recorderState.active || tabId !== recorderState.tabId) return;
          const nextUrl = String(changeInfo?.url || tab?.url || '');
          if (changeInfo?.url && /^https?:\/\//i.test(changeInfo.url) && changeInfo.url !== recorderState.lastUrl) {
            recorderState.lastUrl = changeInfo.url;
            appendRecordedStep(recorderState.steps, { action: 'nav', url: changeInfo.url, ts: Date.now() });
            await persistRecorderSession();
          }
          if (changeInfo?.status === 'complete' && nextUrl && !RESTRICTED_URL_RE.test(nextUrl) && !STORE_URL_RE.test(nextUrl)) {
            await injectRecorderIntoTab(tabId).catch(() => {});
          }
        })
        .catch(() => {});
    });
  }

  if (chrome?.tabs?.onRemoved?.addListener) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      if (recorderState.hydrated && !recorderState.active && recorderState.tabId !== tabId) return;
      hydrateRecorderSession()
        .then(async () => {
          if (tabId === recorderState.tabId) {
            const wasActive = recorderState.active;
            recorderState.active = false;
            recorderState.tabId = null;
            if (wasActive) updateRecorderBadge(false);
            await persistRecorderSession();
          }
        })
        .catch(() => {});
    });
  }
}

export async function handleRecorderRpc(method, params = {}) {
  switch (method) {
    case 'recorder.start':
      return await startRecording({
        tabId: params.tabId ?? 'active',
        reset: params.reset !== false,
        includeStartNav: params.includeStartNav !== false,
      });
    case 'recorder.stop':
      return await stopRecording();
    case 'recorder.status':
      return await getRecorderStatus();
    case 'recorder.clear':
      return await clearRecording();
    case 'recorder.export':
      return await exportRecording({
        format: params.format === 'batch' || params.format === 'cli' ? 'batch' : 'mcp',
        tabId: params.tabId ?? null,
      });
    default:
      throw new Error(`unknown method: ${method}`);
  }
}
