// src/actions.js — R5 动作引擎自愈（autoWaitMs / CDP↔DOM 智能回退）、后台连截稳态 captureWithPrimer 与交互 RPC（零 chrome.* 顶层调用）

import { attached, shotState, dialogWaiters, snapshotRefs, focusEmulationRefCount, getTabGeneration } from './state.js';
import { sleep, execLight, execLightFrame, execLightFrames } from './utils.js';
import { cdp, ensureAttached, ensureDomain } from './cdp.js';
import { withWindowFocusLock, ensureTabAwake } from './tabs.js';
import { pageGetIframeOffsetFunc, pageLocateFunc, waitForInteractive } from './snapshot.js';

/**
 * 在不抢占用户 OS 窗口焦点的前提下，通过 CDP Emulation.setFocusEmulationEnabled
 * 激活目标页面的渲染合成与输入分发，根治 Edge/Chrome 后台窗口 Input.dispatchMouseEvent 挂死。
 * 使用按 tabId 引用计数：嵌套或重叠调用复用同一模拟态，仅在 0->1 开启、1->0 关闭，消除重复往返与过早失焦。
 */
export async function withFocusEmulation(tabId, fn) {
  let emulated = false;
  let entry = focusEmulationRefCount.get(tabId);
  if (entry) {
    entry.count++;
    emulated = await entry.enablePromise;
    if (!emulated) {
      entry.count--;
      if (entry.count <= 0 && focusEmulationRefCount.get(tabId) === entry) {
        focusEmulationRefCount.delete(tabId);
      }
    }
  } else {
    entry = { count: 1, gen: getTabGeneration(tabId), enablePromise: null };
    entry.enablePromise = cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true })
      .then(() => true)
      .catch(() => false);
    focusEmulationRefCount.set(tabId, entry);
    emulated = await entry.enablePromise;
    if (!emulated) {
      entry.count--;
      if (entry.count <= 0 && focusEmulationRefCount.get(tabId) === entry) {
        focusEmulationRefCount.delete(tabId);
      }
    }
  }
  try {
    return await fn(emulated);
  } finally {
    if (emulated) {
      entry.count--;
      // 仅当当前 entry 仍是活动代际且 debugger 仍附着时关闭模拟态，避免卸载竞态误关新会话或意外重挂黄条
      if (entry.count <= 0 && focusEmulationRefCount.get(tabId) === entry) {
        focusEmulationRefCount.delete(tabId);
        if (attached.has(tabId)) {
          await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
        }
      }
    }
  }
}

async function isTabWindowMinimized(tab) {
  if (!tab || tab.windowId == null || !chrome?.windows?.get) return false;
  try {
    const win = await chrome.windows.get(tab.windowId);
    return !!(win && win.state === 'minimized');
  } catch {
    return false;
  }
}

export const ACTION_METHODS = new Set([
  'dom.fillPrep',
  'dom.fill',
  'dom.select',
  'dom.click',
  'hover',
  'click',
  'drag',
  'file.upload',
  'type',
  'press',
  'keys',
  'scroll',
  'screenshot',
]);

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

export function parseKeyCombo(combo) {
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

/* ------------------------------------------- R5 后台连截稳态 captureWithPrimer */

export async function captureWithPrimer(tabId, captureParams, { primerMs = 220, timeoutMs = 12000 } = {}) {
  let st = shotState.get(tabId);
  if (!st) {
    st = { lastSuccessAt: 0, pendingDrain: null, consecutiveSlow: 0 };
    shotState.set(tabId, st);
  }

  if (st.pendingDrain) {
    await Promise.race([st.pendingDrain, sleep(25)]);
  }

  const now = Date.now();
  const warm = st.lastSuccessAt > 0 && now - st.lastSuccessAt < 4000 && st.consecutiveSlow === 0;
  const effectivePrimerMs = warm ? Math.max(primerMs, 180) : primerMs;

  const t0 = Date.now();
  let err1 = null;
  let p1Settled = false;
  let drainAssigned = false;
  let succeeded = false;
  let raceTimer = null;

  const p1 = cdp(tabId, 'Page.captureScreenshot', captureParams)
    .catch((e) => {
      err1 = e;
      return null;
    })
    .finally(() => {
      p1Settled = true;
    });

  try {
    const first = await Promise.race([
      p1.then((r) => (r && r.data ? { ok: true, res: r } : { ok: false, failed: true })),
      sleep(effectivePrimerMs).then(() => ({ ok: false, timedOut: true })),
    ]);
    if (first.ok) {
      succeeded = true;
      st.lastSuccessAt = Date.now();
      return first.res;
    }
    if (first.failed) {
      throw err1 || new Error('captureScreenshot failed');
    }

    let err2 = null;
    const p2 = cdp(tabId, 'Page.captureScreenshot', captureParams).catch((e) => {
      err2 = e;
      return null;
    });

    const prevDrain = st.pendingDrain;
    const drainRef = Promise.allSettled([prevDrain, p1, p2].filter(Boolean)).finally(() => {
      const cur = shotState.get(tabId);
      if (cur && cur.pendingDrain === drainRef) cur.pendingDrain = null;
    });
    st.pendingDrain = drainRef;
    drainAssigned = true;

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

    const winRes = await Promise.race([
      firstValid,
      new Promise((_, reject) => {
        raceTimer = setTimeout(() => reject(new Error(`captureWithPrimer 超时 ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    // 赢家帧已返回时不再阻塞等待败者收尾，由后台 drainRef 异步自清 pendingDrain，消除每次引子加速额外的 150ms 尾延迟
    succeeded = true;
    st.lastSuccessAt = Date.now();
    return winRes;
  } finally {
    if (raceTimer) clearTimeout(raceTimer);
    if (!drainAssigned && !p1Settled) {
      const prevDrain = st.pendingDrain;
      const drainRef = Promise.allSettled([prevDrain, p1].filter(Boolean)).finally(() => {
        const cur = shotState.get(tabId);
        if (cur && cur.pendingDrain === drainRef) cur.pendingDrain = null;
      });
      st.pendingDrain = drainRef;
    }
    const elapsed = Date.now() - t0;
    if (succeeded && elapsed <= Math.max(effectivePrimerMs, 600)) {
      st.consecutiveSlow = 0;
    } else if (!succeeded || elapsed > Math.max(effectivePrimerMs, 600)) {
      st.consecutiveSlow = Math.min(20, (st.consecutiveSlow || 0) + 1);
    }
  }
}

/* ----------------------------------------------- 注入页面的自包含函数 (100% 独立) */

export function pageSelectFunc(target, value, label, index, locator) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function getImplicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    if (el.tagName === 'SELECT') {
      const size = Number((el.getAttribute && el.getAttribute('size')) || 0);
      return el.multiple || size > 1 ? 'listbox' : 'combobox';
    }
    return '';
  }
  function getAssociatedLabel(el, rootDoc) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const scope = rootDoc || document;
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        if (!id) continue;
        let refEl = null;
        try {
          refEl = (scope.getElementById && scope.getElementById(id)) || (scope.querySelector && scope.querySelector('#' + cssEscapeIdent(id)));
        } catch {}
        if (refEl && norm(refEl.textContent)) parts.push(norm(refEl.textContent));
      }
      if (parts.length) return parts.join(' ');
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && norm(aria)) return norm(aria);
    if (el.id) {
      try {
        const lbl = scope.querySelector && scope.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
        if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
      } catch {}
    }
    const anc = typeof el.closest === 'function' ? el.closest('label') : null;
    if (anc && norm(anc.textContent)) return norm(anc.textContent);
    return norm((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title'))) || '');
  }
  function resolveChain(root, win, parts, idx, inFrame, inShadow) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        const hit = root.querySelector(sel);
        return hit ? { el: hit, win, inFrame, inShadow } : null;
      } catch {
        return null;
      }
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && hosts[i].shadowRoot) {
        const r = resolveChain(hosts[i].shadowRoot, win, parts, idx + 1, inFrame, true);
        if (r) return r;
      }
    }
    return null;
  }

  const rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const sp = target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  const chainParts =
    rawSel && rawSel.includes('>>>')
      ? rawSel.split(/\s*>>>\s*/).filter(Boolean)
      : sp.length && rawSel
        ? sp.concat(rawSel)
        : null;

  function findSelect(root, win, inFrame, inShadow, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, win, chainParts, 0, inFrame, inShadow);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return { el: hit, win, inFrame, inShadow };
      } catch {
        /* ignore */
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findSelect(el.shadowRoot, win, inFrame, true, depth + 1, vis);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findSelect(el.contentDocument, el.contentWindow, true, inShadow, depth + 1, vis);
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

  function findSelectByLocator(loc) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
    };
    const matches = [];
    const vis = new Set();
    function scan(root, win, inFrame, inShadow, depth) {
      if (!root || depth > MAX_DEPTH || vis.has(root)) return;
      vis.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll('select') : [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const role = getImplicitRole(el);
        if (loc.role != null && loc.role !== '' && role !== String(loc.role).trim().toLowerCase()) continue;
        const lbl = getAssociatedLabel(el, root);
        if (loc.label != null && loc.label !== '' && (!lbl || !normCmp(lbl, loc.label))) continue;
        const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        const accName = lbl || txt;
        if (loc.name != null && loc.name !== '' && (!accName || !normCmp(accName, loc.name))) continue;
        if (loc.text != null && loc.text !== '' && (!txt || !normCmp(txt, loc.text))) continue;
        matches.push({ el, win, inFrame, inShadow });
        if (matches.length > nth) return;
      }
      const startNode = root.nodeType === 9 && root.body ? root.body : root;
      if (!startNode) return;
      const stack = [];
      for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
      while (stack.length && matches.length <= nth) {
        const node = stack.pop();
        if (node.shadowRoot) scan(node.shadowRoot, win, inFrame, true, depth + 1);
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument && node.contentWindow) scan(node.contentDocument, node.contentWindow, true, inShadow, depth + 1);
          } catch {}
          continue;
        }
        for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
          if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
        }
      }
    }
    scan(document, window, window !== window.top, false, 0);
    return matches[nth] || null;
  }

  let found = rawSel ? findSelect(document, window, window !== window.top, false, 0, new Set()) : null;
  if (!found && locator && typeof locator === 'object') {
    found = findSelectByLocator(locator);
  }
  if (!found || !found.el || found.el.tagName !== 'SELECT') {
    return { ok: false, notFound: true, error: `找不到 <select> 元素: ${rawSel || JSON.stringify(locator)}` };
  }
  const { el: sel, win, inFrame, inShadow } = found;
  const opts = Array.from(sel.options);
  let targetIdx = -1;
  let fuzzy = false;
  if (index != null && Number.isInteger(index) && index >= 0 && index < opts.length) {
    targetIdx = index;
  } else if (value != null) {
    targetIdx = opts.findIndex((o) => o.value === String(value));
  } else if (label != null) {
    const lb = String(label).trim();
    const lbLower = lb.toLowerCase();
    // 精确匹配优先（避免 AAA X 压过 AAA），其次忽略大小写精确，最后才模糊包含兜底
    targetIdx = opts.findIndex((o) => o.text.trim() === lb);
    if (targetIdx < 0) {
      targetIdx = opts.findIndex((o) => o.text.trim().toLowerCase() === lbLower);
    }
    if (targetIdx < 0) {
      targetIdx = opts.findIndex((o) => o.text.trim().includes(lb));
      if (targetIdx >= 0) fuzzy = true;
    }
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
  // 若存在重复 value 的 <option>，setter 会回弹到第一个同值项，需二次恢复精确索引
  if (sel.selectedIndex !== targetIdx) {
    sel.selectedIndex = targetIdx;
  }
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
    matchedIndex: targetIdx,
    fuzzy,
    value: nextValue,
    label: opts[targetIdx].text.trim(),
    ...(inFrame ? { inFrame: true } : {}),
    ...(inShadow ? { inShadow: true } : {}),
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

export function pageScrollFunc(dx, dy, target) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  const rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const sp = target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  const chainParts =
    rawSel && rawSel.includes('>>>')
      ? rawSel.split(/\s*>>>\s*/).filter(Boolean)
      : sp.length && rawSel
        ? sp.concat(rawSel)
        : null;

  function resolveChain(root, parts, idx) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        return root.querySelector(sel);
      } catch {
        return null;
      }
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && hosts[i].shadowRoot) {
        const r = resolveChain(hosts[i].shadowRoot, parts, idx + 1);
        if (r) return r;
      }
    }
    return null;
  }

  function findEl(root, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, chainParts, 0);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return hit;
      } catch {
        /* ignore */
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findEl(el.shadowRoot, depth + 1, vis);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) {
            const s = findEl(el.contentDocument, depth + 1, vis);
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

  if (rawSel) {
    const el = findEl(document, 0, new Set());
    if (!el) return { scrolled: false, via: 'dom', error: `找不到滚动容器: ${rawSel}` };
    if (typeof el.scrollBy === 'function') el.scrollBy(dx, dy);
    else {
      el.scrollLeft += dx;
      el.scrollTop += dy;
    }
    return { scrolled: true, via: 'dom', selector: rawSel, scrollTop: Math.round(el.scrollTop || 0), scrollLeft: Math.round(el.scrollLeft || 0) };
  }
  window.scrollBy(dx, dy);
  return { scrolled: true, via: 'dom', x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
}

export function pageDomClickFunc(target, locator) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function getImplicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    const tag = el.tagName;
    if (tag === 'BUTTON') return 'button';
    if (tag === 'A' && el.hasAttribute && el.hasAttribute('href')) return 'link';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') {
      const size = Number((el.getAttribute && el.getAttribute('size')) || 0);
      return el.multiple || size > 1 ? 'listbox' : 'combobox';
    }
    if (tag === 'INPUT') {
      const tp = String(el.type || 'text').toLowerCase();
      if (tp === 'button' || tp === 'submit' || tp === 'reset' || tp === 'image') return 'button';
      if (tp === 'checkbox') return 'checkbox';
      if (tp === 'radio') return 'radio';
      if (tp === 'search') return 'searchbox';
      if (tp === 'number') return 'spinbutton';
      if (tp !== 'hidden') return 'textbox';
    }
    return '';
  }
  function getAssociatedLabel(el, rootDoc) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const scope = rootDoc || document;
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        if (!id) continue;
        let refEl = null;
        try {
          refEl = (scope.getElementById && scope.getElementById(id)) || (scope.querySelector && scope.querySelector('#' + cssEscapeIdent(id)));
        } catch {}
        if (refEl && norm(refEl.textContent)) parts.push(norm(refEl.textContent));
      }
      if (parts.length) return parts.join(' ');
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && norm(aria)) return norm(aria);
    if (el.id) {
      try {
        const lbl = scope.querySelector && scope.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
        if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
      } catch {}
    }
    const anc = typeof el.closest === 'function' ? el.closest('label') : null;
    if (anc && norm(anc.textContent)) return norm(anc.textContent);
    return norm((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title'))) || '');
  }
  function isVisible(el, win) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (win && win.getComputedStyle) {
      const st = win.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    }
    return true;
  }
  function resolveChain(root, win, parts, idx, inFrame, inShadow) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        const hit = root.querySelector(sel);
        return hit ? { el: hit, win, inFrame, inShadow } : null;
      } catch {
        return null;
      }
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && hosts[i].shadowRoot) {
        const r = resolveChain(hosts[i].shadowRoot, win, parts, idx + 1, inFrame, true);
        if (r) return r;
      }
    }
    return null;
  }

  const rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const sp = target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  const chainParts =
    rawSel && rawSel.includes('>>>')
      ? rawSel.split(/\s*>>>\s*/).filter(Boolean)
      : sp.length && rawSel
        ? sp.concat(rawSel)
        : null;

  function findDeep(root, win, inFrame, inShadow, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, win, chainParts, 0, inFrame, inShadow);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return { el: hit, win, inFrame, inShadow };
      } catch {
        /* ignore */
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findDeep(el.shadowRoot, win, inFrame, true, depth + 1, vis);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findDeep(el.contentDocument, el.contentWindow, true, inShadow, depth + 1, vis);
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

  function findByLocator(loc) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
    };
    const candSel =
      loc.text && !loc.role && !loc.label
        ? 'a[href],button,input,textarea,select,[role],[onclick],[tabindex],label,summary,span,div,h1,h2,h3,h4,li'
        : 'a[href],button,input,textarea,select,[role],[onclick],[tabindex]';
    const matches = [];
    const vis = new Set();
    function scan(root, win, inFrame, inShadow, depth) {
      if (!root || depth > MAX_DEPTH || vis.has(root)) return;
      vis.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!isVisible(el, win)) continue;
        if (loc.role != null && loc.role !== '' && getImplicitRole(el) !== String(loc.role).trim().toLowerCase()) continue;
        const lbl = getAssociatedLabel(el, root);
        if (loc.label != null && loc.label !== '' && (!lbl || !normCmp(lbl, loc.label))) continue;
        const txt = String(el.textContent || el.value || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '')
          .replace(/\s+/g, ' ')
          .trim();
        const accName = lbl || txt;
        if (loc.name != null && loc.name !== '' && (!accName || !normCmp(accName, loc.name))) continue;
        if (loc.text != null && loc.text !== '' && (!txt || !normCmp(txt, loc.text))) continue;
        matches.push({ el, win, inFrame, inShadow });
        if (matches.length > nth) return;
      }
      const startNode = root.nodeType === 9 && root.body ? root.body : root;
      if (!startNode) return;
      const stack = [];
      for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
      while (stack.length && matches.length <= nth) {
        const node = stack.pop();
        if (node.shadowRoot) scan(node.shadowRoot, win, inFrame, true, depth + 1);
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument && node.contentWindow) scan(node.contentDocument, node.contentWindow, true, inShadow, depth + 1);
          } catch {}
          continue;
        }
        for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
          if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
        }
      }
    }
    scan(document, window, window !== window.top, false, 0);
    return matches[nth] || null;
  }

  let found = rawSel ? findDeep(document, window, window !== window.top, false, 0, new Set()) : null;
  if (!found && locator && typeof locator === 'object') {
    found = findByLocator(locator);
  }
  if (!found) return { clicked: false, notFound: true };
  const { el, win, inFrame, inShadow } = found;
  let elDisabled = el.disabled === true;
  if (!elDisabled && typeof el.matches === 'function') {
    try {
      elDisabled = el.matches(':disabled');
    } catch {
      /* ignore */
    }
  }
  if (elDisabled) {
    return { clicked: false, disabled: true, reason: 'disabled', tag: el.tagName.toLowerCase() };
  }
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
  const text = String(el.innerText || el.textContent || (el.getAttribute && el.getAttribute('aria-label')) || el.value || '')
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

export function pageDomClickAtFunc(x, y) {
  let root = document;
  let win = window;
  let cx = x;
  let cy = y;
  let inFrame = false;
  let inShadow = false;
  let el = null;

  for (let depth = 0; depth < 12; depth++) {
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
  let elDisabled = el.disabled === true;
  if (!elDisabled && typeof el.matches === 'function') {
    try {
      elDisabled = el.matches(':disabled');
    } catch {
      /* ignore */
    }
  }
  if (elDisabled) {
    return { clicked: false, disabled: true, reason: 'disabled', tag: el.tagName.toLowerCase() };
  }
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

export function pageCheckOcclusionFunc(px, py, target, locator) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function getImplicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    const tag = el.tagName;
    if (tag === 'BUTTON') return 'button';
    if (tag === 'A' && el.hasAttribute && el.hasAttribute('href')) return 'link';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'INPUT') {
      const tp = String(el.type || 'text').toLowerCase();
      if (tp === 'button' || tp === 'submit' || tp === 'reset' || tp === 'image') return 'button';
      if (tp === 'checkbox') return 'checkbox';
      if (tp === 'radio') return 'radio';
      if (tp !== 'hidden') return 'textbox';
    }
    return '';
  }
  function getAssociatedLabel(el, rootDoc) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const scope = rootDoc || document;
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && norm(aria)) return norm(aria);
    if (el.id) {
      try {
        const lbl = scope.querySelector && scope.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
        if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
      } catch {}
    }
    const anc = typeof el.closest === 'function' ? el.closest('label') : null;
    if (anc && norm(anc.textContent)) return norm(anc.textContent);
    return norm((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title'))) || '');
  }
  function resolveChain(root, parts, idx) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        return root.querySelector(sel);
      } catch {
        return null;
      }
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && hosts[i].shadowRoot) {
        const r = resolveChain(hosts[i].shadowRoot, parts, idx + 1);
        if (r) return r;
      }
    }
    return null;
  }

  const rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const sp = target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  const chainParts =
    rawSel && rawSel.includes('>>>')
      ? rawSel.split(/\s*>>>\s*/).filter(Boolean)
      : sp.length && rawSel
        ? sp.concat(rawSel)
        : null;

  function findTargetEl(root, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, chainParts, 0);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return hit;
      } catch {}
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const n = stack.pop();
      if (n.shadowRoot) {
        const s = findTargetEl(n.shadowRoot, depth + 1, vis);
        if (s) return s;
      }
      if (n.tagName === 'IFRAME') {
        try {
          if (n.contentDocument) {
            const s = findTargetEl(n.contentDocument, depth + 1, vis);
            if (s) return s;
          }
        } catch {}
        continue;
      }
      for (let c = n.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  function findByLoc(loc) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
    };
    const isElVisible = (el) => {
      try {
        const w = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const r = el.getBoundingClientRect();
        if (!r || r.width < 1 || r.height < 1) return false;
        const cs = w.getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        return true;
      } catch {
        return true;
      }
    };
    const isTextOnly = loc.text != null && loc.text !== '' && !loc.role && !loc.label;
    const candSel = isTextOnly
      ? 'a[href],button,input,textarea,select,[role],[onclick],[tabindex],[contenteditable],label,summary,span,div,h1,h2,h3,h4,li'
      : 'a[href],button,input,textarea,select,[role],[onclick],[tabindex],[contenteditable]';
    const matches = [];
    const vis = new Set();
    function scan(root, depth) {
      if (!root || depth > MAX_DEPTH || vis.has(root)) return;
      vis.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!isElVisible(el)) continue;
        if (loc.role != null && loc.role !== '' && getImplicitRole(el) !== String(loc.role).trim().toLowerCase()) continue;
        const lbl = getAssociatedLabel(el, root);
        if (loc.label != null && loc.label !== '' && (!lbl || !normCmp(lbl, loc.label))) continue;
        const txt = String(
          el.textContent || el.value || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '',
        )
          .replace(/\s+/g, ' ')
          .trim();
        const accName = lbl || txt;
        if (loc.name != null && loc.name !== '' && (!accName || !normCmp(accName, loc.name))) continue;
        if (loc.text != null && loc.text !== '' && (!txt || !normCmp(txt, loc.text))) continue;
        matches.push(el);
        if (matches.length > nth) return;
      }
      const startNode = root.nodeType === 9 && root.body ? root.body : root;
      if (!startNode) return;
      const stack = [];
      for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
      while (stack.length && matches.length <= nth) {
        const node = stack.pop();
        if (node.shadowRoot) scan(node.shadowRoot, depth + 1);
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument) scan(node.contentDocument, depth + 1);
          } catch {}
          continue;
        }
        for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
          if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
        }
      }
    }
    scan(document, 0);
    return matches[nth] || null;
  }

  let targetEl = rawSel ? findTargetEl(document, 0, new Set()) : null;
  if (!targetEl && locator && typeof locator === 'object') {
    targetEl = findByLoc(locator);
  }
  if (!targetEl) return { checked: false, occluded: false };

  let root = document;
  let win = window;
  let cx = px;
  let cy = py;
  let hitEl = null;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const hit = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null;
    if (!hit || hit === hitEl) break;
    hitEl = hit;
    if (hitEl.tagName === 'IFRAME') {
      try {
        if (hitEl.contentDocument && hitEl.contentWindow) {
          const ir = hitEl.getBoundingClientRect();
          const cs = win.getComputedStyle(hitEl);
          cx -= ir.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
          cy -= ir.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
          root = hitEl.contentDocument;
          win = hitEl.contentWindow;
          continue;
        }
      } catch {}
      break;
    }
    if (hitEl.shadowRoot && typeof hitEl.shadowRoot.elementFromPoint === 'function') {
      const sub = hitEl.shadowRoot.elementFromPoint(cx, cy);
      if (sub && sub !== hitEl) {
        root = hitEl.shadowRoot;
        continue;
      }
    }
    break;
  }

  if (!hitEl) return { checked: false, occluded: false };
  const sameOrRelated =
    hitEl === targetEl ||
    (typeof targetEl.contains === 'function' && targetEl.contains(hitEl)) ||
    (typeof hitEl.contains === 'function' && hitEl.contains(targetEl)) ||
    (hitEl.control && hitEl.control === targetEl);

  return {
    checked: true,
    occluded: !sameOrRelated,
    hitTag: hitEl.tagName ? hitEl.tagName.toLowerCase() : '',
  };
}

export function pageCheckIframeHostOcclusionFunc(px, py) {
  if (typeof document.elementFromPoint !== 'function') return { checked: false, occluded: false };
  let root = document;
  let hit = null;
  for (let depth = 0; depth < 12; depth++) {
    const cur = root.elementFromPoint ? root.elementFromPoint(px, py) : null;
    if (!cur || cur === hit) break;
    hit = cur;
    if (hit.tagName === 'IFRAME') {
      return { checked: true, occluded: false, hitTag: 'iframe' };
    }
    if (hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const sub = hit.shadowRoot.elementFromPoint(px, py);
      if (sub && sub !== hit) {
        root = hit.shadowRoot;
        continue;
      }
    }
    break;
  }
  if (!hit) return { checked: false, occluded: false };
  return { checked: true, occluded: hit.tagName !== 'IFRAME', hitTag: hit.tagName ? hit.tagName.toLowerCase() : '' };
}

export function pageDomFillFunc(target, text, clear, locator, richMode = 'text', verifyOnly = false) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  function cssEscapeIdent(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function getImplicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const tp = String(el.type || 'text').toLowerCase();
      if (tp === 'search') return 'searchbox';
      if (tp === 'number') return 'spinbutton';
      if (tp === 'button' || tp === 'submit' || tp === 'reset' || tp === 'image') return 'button';
      if (tp === 'checkbox') return 'checkbox';
      if (tp === 'radio') return 'radio';
      if (tp !== 'hidden') return 'textbox';
    }
    if (tag === 'BUTTON') return 'button';
    if (tag === 'A' && el.hasAttribute && el.hasAttribute('href')) return 'link';
    if (tag === 'SELECT') return 'combobox';
    return '';
  }
  function getAssociatedLabel(el, rootDoc) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const scope = rootDoc || document;
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        if (!id) continue;
        let refEl = null;
        try {
          refEl = (scope.getElementById && scope.getElementById(id)) || (scope.querySelector && scope.querySelector('#' + cssEscapeIdent(id)));
        } catch {}
        if (refEl && norm(refEl.textContent)) parts.push(norm(refEl.textContent));
      }
      if (parts.length) return parts.join(' ');
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && norm(aria)) return norm(aria);
    if (el.id) {
      try {
        const lbl = scope.querySelector && scope.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
        if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
      } catch {}
    }
    const anc = typeof el.closest === 'function' ? el.closest('label') : null;
    if (anc && norm(anc.textContent)) return norm(anc.textContent);
    return norm((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title'))) || '');
  }
  function isVisible(el, win) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (win && win.getComputedStyle) {
      const st = win.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    }
    return true;
  }
  function resolveChain(root, win, parts, idx, offX, offY, inFrame, inShadow, frameChain) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        const hit = root.querySelector(sel);
        return hit ? { el: hit, win, inFrame, inShadow, frameChain } : null;
      } catch {
        return null;
      }
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && hosts[i].shadowRoot) {
        const r = resolveChain(hosts[i].shadowRoot, win, parts, idx + 1, offX, offY, inFrame, true, frameChain);
        if (r) return r;
      }
    }
    return null;
  }

  const rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const sp = target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  const chainParts =
    rawSel && rawSel.includes('>>>')
      ? rawSel.split(/\s*>>>\s*/).filter(Boolean)
      : sp.length && rawSel
        ? sp.concat(rawSel)
        : null;

  function findDeep(root, win, inFrame, inShadow, depth, frameChain, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, win, chainParts, 0, 0, 0, inFrame, inShadow, frameChain);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return { el: hit, win, inFrame, inShadow, frameChain };
      } catch {
        /* ignore */
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const el = stack.pop();
      if (el.shadowRoot) {
        const s = findDeep(el.shadowRoot, win, inFrame, true, depth + 1, frameChain, vis);
        if (s) return s;
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument && el.contentWindow) {
            const s = findDeep(el.contentDocument, el.contentWindow, true, inShadow, depth + 1, frameChain.concat({ node: el, win }), vis);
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

  function findByLocator(loc) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
    };
    const candSel = 'input,textarea,[contenteditable],[role="textbox"],[role="searchbox"],[role="spinbutton"],[tabindex]';
    const matches = [];
    const vis = new Set();
    function scan(root, win, inFrame, inShadow, depth, frameChain) {
      if (!root || depth > MAX_DEPTH || vis.has(root)) return;
      vis.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!isVisible(el, win)) continue;
        if (loc.role != null && loc.role !== '' && getImplicitRole(el) !== String(loc.role).trim().toLowerCase()) continue;
        const lbl = getAssociatedLabel(el, root);
        if (loc.label != null && loc.label !== '' && (!lbl || !normCmp(lbl, loc.label))) continue;
        const txt = String(el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
        const accName = lbl || txt;
        if (loc.name != null && loc.name !== '' && (!accName || !normCmp(accName, loc.name))) continue;
        if (loc.text != null && loc.text !== '' && (!txt || !normCmp(txt, loc.text))) continue;
        matches.push({ el, win, inFrame, inShadow, frameChain });
        if (matches.length > nth) return;
      }
      const startNode = root.nodeType === 9 && root.body ? root.body : root;
      if (!startNode) return;
      const stack = [];
      for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
      while (stack.length && matches.length <= nth) {
        const node = stack.pop();
        if (node.shadowRoot) scan(node.shadowRoot, win, inFrame, true, depth + 1, frameChain);
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument && node.contentWindow) {
              scan(node.contentDocument, node.contentWindow, true, inShadow, depth + 1, frameChain.concat({ node, win }));
            }
          } catch {}
          continue;
        }
        for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
          if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
        }
      }
    }
    scan(document, window, window !== window.top, false, 0, []);
    return matches[nth] || null;
  }

  let found = rawSel ? findDeep(document, window, window !== window.top, false, 0, [], new Set()) : null;
  if (!found && locator && typeof locator === 'object') {
    found = findByLocator(locator);
  }
  if (!found) return { found: false, notFound: true };
  const { el, win, inFrame, inShadow, frameChain } = found;
  const tag = el.tagName.toLowerCase();
  const strText = String(text ?? '');
  try {
    const r = el.getBoundingClientRect();
    const vh = (win && win.innerHeight) || 0;
    const vw = (win && win.innerWidth) || 0;
    const outside = r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw;
    if (outside) {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
  } catch {
    /* ignore */
  }

  function computeFallbackCoords() {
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
      cx: Math.round(r.left + offX + r.width / 2),
      cy: Math.round(r.top + offY + r.height / 2),
    };
  }

  function isCustomEditor(node) {
    const customSel = '.ProseMirror,.ql-editor,.CodeMirror,.monaco-editor,.ace_editor,.tox-edit-area,[data-slate-editor="true"]';
    if (typeof node.matches === 'function') {
      try {
        if (node.matches(customSel)) return true;
      } catch {}
    }
    if (typeof node.closest === 'function') {
      try {
        if (node.closest(customSel)) return true;
      } catch {}
    }
    const cls = String(node.className || '');
    if (/\b(ProseMirror|ql-editor|CodeMirror|monaco-editor|ace_editor|tox-edit-area)\b/.test(cls)) return true;
    if (node.getAttribute && node.getAttribute('data-slate-editor') === 'true') return true;
    return false;
  }

  const nonTextInput = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden']);
  const isNativeText =
    el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !nonTextInput.has(String(el.type || 'text').toLowerCase()));

  if (verifyOnly === true) {
    const curVal = isNativeText ? String(el.value ?? '') : String(el.textContent ?? '');
    return {
      found: true,
      tag,
      value: curVal,
      length: curVal.length,
      readOnly: !!el.readOnly,
      disabled: !!el.disabled,
      maxLength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      isContentEditable: !!el.isContentEditable,
      isNativeText,
    };
  }

  if (isCustomEditor(el)) {
    const { cx, cy } = computeFallbackCoords();
    return {
      found: true,
      editable: false,
      reason: 'custom_editor_detected',
      cx,
      cy,
      tag,
      inFrame: !!inFrame,
      inShadow: !!inShadow,
      ...(window !== window.top ? { frameUrl: location.href } : {}),
    };
  }

  if (isNativeText) {
    if (el.disabled === true) {
      return {
        found: true,
        filled: false,
        disabled: true,
        reason: 'disabled',
        tag,
        length: String(el.value ?? '').length,
        inFrame: !!inFrame,
        inShadow: !!inShadow,
        ...(window !== window.top ? { frameUrl: location.href } : {}),
      };
    }
    if (el.readOnly === true) {
      return {
        found: true,
        filled: false,
        readOnly: true,
        reason: 'readonly',
        tag,
        length: String(el.value ?? '').length,
        inFrame: !!inFrame,
        inShadow: !!inShadow,
        ...(window !== window.top ? { frameUrl: location.href } : {}),
      };
    }
    try {
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.dispatchEvent(new win.FocusEvent('focus', { bubbles: false, composed: true }));
      el.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true, composed: true }));
    } catch {
      /* ignore */
    }
    const prevValue = String(el.value ?? '');
    const targetVal = clear !== false ? strText : prevValue + strText;
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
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
    if (String(el.value ?? '') !== targetVal) {
      const { cx, cy } = computeFallbackCoords();
      return {
        found: true,
        editable: false,
        reason: 'dom_write_rejected',
        cx,
        cy,
        tag,
        inFrame: !!inFrame,
        inShadow: !!inShadow,
        ...(window !== window.top ? { frameUrl: location.href } : {}),
      };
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
    const hadRichText = !!(el.children && el.children.length > 0) || !!(el.querySelector && el.querySelector('*'));
    const useHtml = String(richMode || 'text').toLowerCase() === 'html';
    const prevText = String(el.textContent ?? '');
    const prevHtml = String(el.innerHTML ?? '');
    const targetVal = clear !== false ? strText : prevText + strText;
    if (useHtml) {
      el.innerHTML = clear !== false ? strText : prevHtml + strText;
    } else {
      el.textContent = targetVal;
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
    if (!useHtml && String(el.textContent ?? '') !== targetVal) {
      const { cx, cy } = computeFallbackCoords();
      return {
        found: true,
        editable: false,
        reason: 'dom_write_rejected',
        cx,
        cy,
        tag,
        inFrame: !!inFrame,
        inShadow: !!inShadow,
        ...(window !== window.top ? { frameUrl: location.href } : {}),
      };
    }
    const richTextLost = !useHtml && hadRichText;
    return {
      found: true,
      filled: true,
      via: 'dom-contenteditable',
      tag,
      length: useHtml ? String(el.innerHTML ?? '').length : targetVal.length,
      ...(richTextLost ? { richTextLost: true } : {}),
      ...(useHtml ? { richMode: 'html' } : {}),
      inFrame: !!inFrame,
      inShadow: !!inShadow,
      ...(window !== window.top ? { frameUrl: location.href } : {}),
    };
  }

  const { cx, cy } = computeFallbackCoords();
  return {
    found: true,
    editable: false,
    reason: 'non_standard_element',
    cx,
    cy,
    tag,
    inFrame: !!inFrame,
    inShadow: !!inShadow,
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

/* --------------------------------------------------------------- RPC 处理器 */

export async function handleActionRpc(method, params) {
  switch (method) {
    case 'dom.fillPrep': {
      await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      const target =
        params.shadowPath && params.shadowPath.length && params.selector
          ? { selector: params.selector, shadowPath: params.shadowPath }
          : params.selector || null;
      return await execLight(params.tabId, pageLocateFunc, [target, 'fillPrep', params.clear !== false, params.locator || null], 'MAIN');
    }

    case 'dom.fill': {
      if (!params.selector && !params.locator) throw new Error('dom.fill 需要 selector 或 locator');
      await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      const text = String(params.text ?? '');
      const clear = params.clear !== false;
      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const target =
        params.shadowPath && params.shadowPath.length && params.selector
          ? { selector: params.selector, shadowPath: params.shadowPath }
          : params.selector || null;

      if (autoWaitMs > 0) {
        await waitForInteractive(params.tabId, {
          selector: params.selector || null,
          shadowPath: params.shadowPath || null,
          locator: params.locator || null,
          autoWaitMs,
          frameId: params.frameId ?? null,
          allFrames: params.allFrames !== false,
        });
      }

      const richMode = params.richMode || 'text';
      const res = await execLightFrames(params.tabId, pageDomFillFunc, [target, text, clear, params.locator || null, richMode], {
        world: 'MAIN',
        frameId: params.frameId ?? null,
        allFrames: params.allFrames !== false,
      });
      if (!res || res.found === false || res.notFound === true) {
        throw new Error(`找不到元素: ${params.selector || JSON.stringify(params.locator)}`);
      }
      if (res.filled === false && res.editable !== false) {
        return {
          filled: false,
          reason: res.reason || 'not_editable',
          via: 'dom',
          tag: res.tag,
          length: res.length ?? 0,
          inFrame: !!res.inFrame,
          inShadow: !!res.inShadow,
          ...(res.frameId != null ? { frameId: res.frameId } : {}),
          ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
        };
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
        const doCdpFill = async (_switched, abortState) => {
          if (abortState?.aborted) throw new Error('dom.fill CDP 焦点锁已超时中止');
          await withFocusEmulation(params.tabId, async () => {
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
            if (abortState?.aborted) throw new Error('dom.fill CDP 焦点锁已超时中止');
            if (clear !== false) {
              await cdp(params.tabId, 'Input.dispatchKeyEvent', {
                type: 'keyDown',
                key: 'a',
                code: 'KeyA',
                windowsVirtualKeyCode: 65,
                nativeVirtualKeyCode: 65,
                modifiers: 2,
              });
              await cdp(params.tabId, 'Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'a',
                code: 'KeyA',
                windowsVirtualKeyCode: 65,
                nativeVirtualKeyCode: 65,
                modifiers: 2,
              });
              await cdp(params.tabId, 'Input.dispatchKeyEvent', {
                type: 'keyDown',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
                nativeVirtualKeyCode: 8,
                modifiers: 0,
              });
              await cdp(params.tabId, 'Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
                nativeVirtualKeyCode: 8,
                modifiers: 0,
              });
            }
            if (text) {
              await cdp(params.tabId, 'Input.insertText', { text });
            }
          });
        };
        const t = await chrome.tabs.get(params.tabId).catch(() => null);
        if (t && !t.active) {
          await withWindowFocusLock(params.tabId, doCdpFill, { restoreFocus: true, timeoutMs: 12000 });
        } else {
          await doCdpFill();
        }
        // 回读校验实际值，防止 readonly / type=number 非法值 / 顽固受控框被拒写后误报 filled: true
        const after = await execLightFrames(
          params.tabId,
          pageDomFillFunc,
          [target, text, clear, params.locator || null, richMode, true],
          {
            world: 'MAIN',
            frameId: res.frameId ?? params.frameId ?? null,
            allFrames: params.allFrames !== false,
          },
        ).catch(() => null);
        if (after && after.found && (after.isNativeText || after.isContentEditable)) {
          const actual = String(after.value ?? '');
          const truncatedByMaxLen =
            clear !== false &&
            after.maxLength > 0 &&
            text.length > after.maxLength &&
            actual === text.slice(0, after.maxLength);
          const matched = clear !== false ? actual === text || truncatedByMaxLen : text === '' || actual.includes(text);
          if (!matched) {
            return {
              filled: false,
              reason: after.readOnly ? 'readonly' : after.disabled ? 'disabled' : 'value_not_updated',
              via: 'cdp',
              fallbackReason: res.reason || 'non_standard_element',
              tag: res.tag,
              length: actual.length,
              actualLength: actual.length,
              inFrame: !!res.inFrame,
              inShadow: !!res.inShadow,
              ...(res.frameId != null ? { frameId: res.frameId } : {}),
              ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
            };
          }
          return {
            filled: true,
            via: 'cdp',
            fallbackReason: res.reason || 'non_standard_element',
            tag: res.tag,
            length: actual.length,
            ...(truncatedByMaxLen ? { truncated: true } : {}),
            inFrame: !!res.inFrame,
            inShadow: !!res.inShadow,
            ...(res.frameId != null ? { frameId: res.frameId } : {}),
            ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
          };
        }
        return {
          filled: true,
          via: 'cdp',
          fallbackReason: res.reason || 'non_standard_element',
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
        ...(res.richTextLost ? { richTextLost: true } : {}),
        ...(res.richMode ? { richMode: res.richMode } : {}),
        inFrame: !!res.inFrame,
        inShadow: !!res.inShadow,
        ...(res.frameId != null ? { frameId: res.frameId } : {}),
        ...(res.frameUrl ? { frameUrl: res.frameUrl } : {}),
      };
    }

    case 'dom.select': {
      await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const target =
        params.shadowPath && params.shadowPath.length && params.selector
          ? { selector: params.selector, shadowPath: params.shadowPath }
          : params.selector || null;

      if (autoWaitMs > 0 && (params.selector || params.locator)) {
        await waitForInteractive(params.tabId, {
          selector: params.selector || null,
          shadowPath: params.shadowPath || null,
          locator: params.locator || null,
          autoWaitMs,
          frameId: params.frameId ?? null,
          allFrames: params.allFrames !== false,
        });
      }

      const res = await execLightFrames(
        params.tabId,
        pageSelectFunc,
        [target, params.value ?? null, params.label ?? null, params.index ?? null, params.locator || null],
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
      if (!params.selector && !params.locator) throw new Error('dom.click 需要 selector 或 locator');
      await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const target =
        params.shadowPath && params.shadowPath.length && params.selector
          ? { selector: params.selector, shadowPath: params.shadowPath }
          : params.selector || null;

      if (autoWaitMs > 0) {
        await waitForInteractive(params.tabId, {
          selector: params.selector || null,
          shadowPath: params.shadowPath || null,
          locator: params.locator || null,
          autoWaitMs,
          frameId: params.frameId ?? null,
          allFrames: params.allFrames !== false,
        });
      }

      const res = await execLightFrames(params.tabId, pageDomClickFunc, [target, params.locator || null], {
        world: 'MAIN',
        frameId: params.frameId ?? null,
        allFrames: params.allFrames !== false,
      });
      if (res && res.disabled) {
        throw new Error(`ELEMENT_DISABLED: 目标元素处于 disabled 状态，无法点击 (${params.selector || JSON.stringify(params.locator)})`);
      }
      if (!res || !res.clicked) throw new Error(`找不到元素: ${params.selector || JSON.stringify(params.locator)}`);
      return { ...res, via: res.via || 'dom', trusted: false };
    }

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
          async (switched, abortState) => {
            if (abortState?.aborted) throw new Error('screenshot 焦点锁已超时中止');
            const r = await captureWithPrimer(params.tabId, captureParams, { primerMs, timeoutMs: 12000 });
            return { data: r.data, format, switchedFocus: switched };
          },
          { restoreFocus: params.restoreFocus !== false, timeoutMs: 16000 },
        );
      }

      try {
        const r = await captureWithPrimer(params.tabId, captureParams, {
          primerMs,
          timeoutMs: params.fullPage ? 3200 : 2200,
        });
        return { data: r.data, format, switchedFocus: false };
      } catch (e) {
        if (/target closed|no tab/i.test(String((e && e.message) || e))) throw e;
        return await withWindowFocusLock(
          params.tabId,
          async (switched, abortState) => {
            if (abortState?.aborted) throw new Error('screenshot 焦点锁已超时中止');
            const r = await captureWithPrimer(params.tabId, captureParams, { primerMs, timeoutMs: 12000 });
            return { data: r.data, format, switchedFocus: switched };
          },
          { restoreFocus: params.restoreFocus !== false, timeoutMs: 16000 },
        );
      }
    }

    case 'hover': {
      const px = Math.round(params.x);
      const py = Math.round(params.y);
      const runHoverCdp = async (_switched, abortState) => {
        if (abortState?.aborted) throw new Error('hover 焦点锁已超时中止');
        await cdp(params.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, buttons: 0 });
        return { hovered: true, x: px, y: py };
      };
      // 优先使用无焦点模拟，零闪屏、毫秒级穿透后台窗口
      return await withFocusEmulation(params.tabId, async (emulated) => {
        if (emulated) return await runHoverCdp(false, null);
        const t = await chrome.tabs.get(params.tabId).catch(() => null);
        const needFocus = t && (!t.active || (await isTabWindowMinimized(t)));
        if (needFocus && params.autoFocus !== false) {
          return await withWindowFocusLock(params.tabId, runHoverCdp, {
            restoreFocus: params.restoreFocus !== false,
            timeoutMs: 12000,
          });
        }
        return await runHoverCdp(false, null);
      });
    }

    case 'click': {
      const {
        tabId,
        x,
        y,
        button = 'left',
        clickCount = 1,
        hover = false,
        holdMs = 0,
        mode = 'auto',
        autoFocus,
        strict = false,
        allowDomFallback,
        selector = null,
        shadowPath = null,
        locator = null,
        frameId = null,
        frameOffset = null,
        cdpTimeoutMs = 2500,
      } = params;
      const disallowFallback = strict === true || allowDomFallback === false;

      if (mode === 'dom' || mode === 'auto' || selector || locator || shadowPath) {
        await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      }

      const target =
        shadowPath && shadowPath.length && selector
          ? { selector, shadowPath }
          : selector || null;

      let px = x != null ? Math.round(x) : null;
      let py = y != null ? Math.round(y) : null;
      let resolvedFrameId = frameId;
      let resolvedFrameOffset = frameOffset;

      if ((px == null || py == null) && (selector || locator)) {
        const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
        if (autoWaitMs > 0) {
          await waitForInteractive(tabId, {
            selector,
            shadowPath,
            locator,
            autoWaitMs,
            frameId: resolvedFrameId ?? null,
            allFrames: true,
          });
        }
        const loc = await execLightFrames(tabId, pageLocateFunc, [target, 'locate', false, locator || null], {
          world: 'MAIN',
          frameId: resolvedFrameId ?? null,
          allFrames: true,
        });
        if (!loc) throw new Error(`找不到元素: ${selector || JSON.stringify(locator)}`);
        if (loc.disabled) {
          throw new Error(`ELEMENT_DISABLED: 目标元素处于 disabled 状态，无法点击 (${selector || JSON.stringify(locator)})`);
        }
        px = loc.cx;
        py = loc.cy;
        if (loc.frameId != null && loc.frameId !== 0) {
          resolvedFrameId = loc.frameId;
          const off = await execLight(tabId, pageGetIframeOffsetFunc, [loc.frameUrl || null, true], 'ISOLATED').catch(() => null);
          if (off && off.matched) {
            resolvedFrameOffset = { left: off.offX, top: off.offY };
            px += off.offX;
            py += off.offY;
          }
        }
      }

      const downButtons = button === 'left' ? 1 : button === 'right' ? 2 : 4;
      const runRawCdp = async (cdpState = null, focusAbort = null) => {
        if ((cdpState && cdpState.aborted) || focusAbort?.aborted) throw new Error('CDP click aborted');
        // 先完成 debugger 附着再检查中断标志，避免超时后滞后附着补发第二次点击
        await ensureAttached(tabId);
        if ((cdpState && cdpState.aborted) || focusAbort?.aborted) throw new Error('CDP click aborted');
        // 确保 Page 域已启用以接收 Page.javascriptDialogOpening（命中缓存时零开销）
        await ensureDomain(tabId, 'Page').catch(() => {});
        if ((cdpState && cdpState.aborted) || focusAbort?.aborted) throw new Error('CDP click aborted');
        let emulatedForHover = false;
        if (hover) {
          try {
            await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
            emulatedForHover = true;
          } catch {
            emulatedForHover = false;
          }
        }
        try {
          if (hover) {
            await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, buttons: 0 });
          }
          if ((cdpState && cdpState.aborted) || focusAbort?.aborted) throw new Error('CDP click aborted');
          // 发送 mousePressed 前置位 pressed=true，杜绝超时后 catch 分支并发触发 DOM 二次点击
          if (cdpState) cdpState.pressed = true;
          await cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: px,
            y: py,
            button,
            clickCount,
            buttons: downButtons,
          });
          if (holdMs > 0) await sleep(holdMs);
          if (cdpState) {
            if (cdpState.released) return { clicked: true, via: 'cdp', trusted: true, x: px, y: py, hovered: hover };
            cdpState.released = true;
          }
          await cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: px,
            y: py,
            button,
            clickCount,
            buttons: 0,
          });
          return { clicked: true, via: 'cdp', trusted: true, x: px, y: py, hovered: hover };
        } finally {
          if (emulatedForHover) {
            await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
          }
        }
      };

      const getFrameOff = async () => {
        if (resolvedFrameOffset) return resolvedFrameOffset;
        const off = await execLight(tabId, pageGetIframeOffsetFunc, [null, false], 'ISOLATED').catch(() => null);
        if (off && off.matched) {
          resolvedFrameOffset = { left: off.offX, top: off.offY };
          return resolvedFrameOffset;
        }
        return { left: 0, top: 0 };
      };

      const checkOcclusion = async () => {
        if (!selector && !shadowPath && !locator && !(resolvedFrameId != null && resolvedFrameId !== 0)) {
          return { checked: false, occluded: false };
        }
        if (resolvedFrameId != null && resolvedFrameId !== 0) {
          const off = await getFrameOff();
          const topHost = await execLight(tabId, pageCheckIframeHostOcclusionFunc, [px, py], 'MAIN').catch(() => null);
          if (topHost && topHost.checked && topHost.occluded) {
            return { checked: true, occluded: true };
          }
          if (selector || shadowPath || locator) {
            const localOcc = await execLightFrame(
              tabId,
              resolvedFrameId,
              pageCheckOcclusionFunc,
              [px - off.left, py - off.top, target, locator || null],
              'MAIN',
            ).catch(() => null);
            if (localOcc && localOcc.checked && localOcc.occluded) {
              return { checked: true, occluded: true };
            }
            return { checked: !!(localOcc && localOcc.checked) || !!(topHost && topHost.checked), occluded: false };
          }
          return { checked: !!(topHost && topHost.checked), occluded: false };
        }
        const occ = await execLight(tabId, pageCheckOcclusionFunc, [px, py, target, locator || null], 'MAIN').catch(() => null);
        return occ || { checked: false, occluded: false };
      };

      const tryDomFallback = async (reason) => {
        if (selector || locator) {
          const domRes = await execLightFrames(tabId, pageDomClickFunc, [target, locator || null], {
            world: 'MAIN',
            frameId: resolvedFrameId ?? null,
            allFrames: true,
          }).catch(() => null);
          if (domRes && domRes.clicked) {
            return { ...domRes, via: 'dom-fallback', trusted: false, fallbackReason: reason };
          }
        }
        if (px != null && py != null) {
          if (resolvedFrameId != null && resolvedFrameId !== 0) {
            const off = await getFrameOff();
            const atRes = await execLightFrame(
              tabId,
              resolvedFrameId,
              pageDomClickAtFunc,
              [px - off.left, py - off.top],
              'MAIN',
            ).catch(() => null);
            if (atRes && atRes.clicked) {
              return { ...atRes, x: px, y: py, frameId: resolvedFrameId, inFrame: true, via: 'dom-fallback', trusted: false, fallbackReason: reason };
            }
          } else {
            const atRes = await execLight(tabId, pageDomClickAtFunc, [px, py], 'MAIN').catch(() => null);
            if (atRes && atRes.clicked) {
              return { ...atRes, via: 'dom-fallback', trusted: false, fallbackReason: reason };
            }
          }
        }
        return null;
      };

      const runCdpWithDialogRace = async (cdpState, focusAbort, boundMs = null) => {
        let timer = null;
        let timedOut = false;
        let dialogListener = null;
        let dialogOpened = null;
        const dialogPromise = new Promise((resolveDialog) => {
          dialogListener = (info) => {
            dialogOpened = info;
            if (cdpState) {
              cdpState.aborted = true;
              cdpState.released = true;
            }
            resolveDialog({
              clicked: true,
              via: 'cdp',
              trusted: true,
              x: px,
              y: py,
              hovered: hover,
              dialog: { type: info.type, message: info.message },
            });
          };
          let set = dialogWaiters.get(tabId);
          if (!set) {
            set = new Set();
            dialogWaiters.set(tabId, set);
          }
          set.add(dialogListener);
        });

        const rawPromise = runRawCdp(cdpState, focusAbort);
        rawPromise.catch(() => {});
        const racers = [rawPromise, dialogPromise];
        if (boundMs != null) {
          racers.push(
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                if (cdpState) cdpState.aborted = true;
                reject(new Error(`CDP click 超时 ${boundMs}ms`));
              }, boundMs);
            }),
          );
        }

        try {
          return await Promise.race(racers);
        } catch (err) {
          if (dialogOpened) {
            return {
              clicked: true,
              via: 'cdp',
              trusted: true,
              x: px,
              y: py,
              hovered: hover,
              dialog: { type: dialogOpened.type, message: dialogOpened.message },
            };
          }
          err._timedOut = timedOut;
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
          if (dialogListener) {
            const set = dialogWaiters.get(tabId);
            if (set) {
              set.delete(dialogListener);
              if (set.size === 0) dialogWaiters.delete(tabId);
            }
          }
        }
      };

      const runCdpWithPolicy = async (_switched = false, focusAbort = null) => {
        if (focusAbort?.aborted) throw new Error('CDP click 焦点锁已超时中止');
        const canFallback = !disallowFallback && mode === 'auto' && button === 'left' && clickCount === 1 && !hover;
        if ((canFallback || disallowFallback) && (selector || shadowPath || locator)) {
          const occ = await checkOcclusion();
          if (focusAbort?.aborted) throw new Error('CDP click 焦点锁已超时中止');
          if (occ && occ.checked && occ.occluded) {
            if (disallowFallback) {
              return { clicked: false, trusted: false, reason: 'occluded', occluder: occ.hitTag || null };
            }
            const fb = await tryDomFallback('cdp_occluded');
            if (fb) return fb;
          }
        }

        if (!canFallback) {
          const strictState = { pressed: false, released: false, aborted: false };
          return await runCdpWithDialogRace(strictState, focusAbort, null);
        }

        const boundMs = Math.max(200, Number(cdpTimeoutMs) || 2500);
        const cdpState = { pressed: false, released: false, aborted: false };
        try {
          return await runCdpWithDialogRace(cdpState, focusAbort, boundMs);
        } catch (err) {
          // 若 mousePressed 已发出：以 released 标志互斥补发一次 mouseReleased，且绝不触发 DOM 二次点击
          if (cdpState.pressed) {
            if (!cdpState.released) {
              cdpState.released = true;
              cdp(tabId, 'Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: px,
                y: py,
                button,
                clickCount,
                buttons: 0,
              }).catch(() => {});
            }
            throw err;
          }
          if (focusAbort?.aborted) throw err;
          const fb = await tryDomFallback(err?._timedOut ? 'cdp_timeout' : 'cdp_error');
          if (fb) return fb;
          throw err;
        }
      };

      if (mode === 'dom') {
        if (selector || locator) {
          const res = await execLightFrames(tabId, pageDomClickFunc, [target, locator || null], {
            world: 'MAIN',
            frameId: resolvedFrameId ?? null,
            allFrames: true,
          });
          if (res && res.disabled) throw new Error(`ELEMENT_DISABLED: 目标元素处于 disabled 状态，无法点击 (${selector || JSON.stringify(locator)})`);
          if (!res || !res.clicked) throw new Error(`找不到元素: ${selector || JSON.stringify(locator)}`);
          return { ...res, via: res.via || 'dom', trusted: false };
        }
        if (resolvedFrameId != null && resolvedFrameId !== 0) {
          const off = await getFrameOff();
          const res = await execLightFrame(tabId, resolvedFrameId, pageDomClickAtFunc, [px - off.left, py - off.top], 'MAIN');
          if (res && res.disabled) throw new Error(`ELEMENT_DISABLED: 坐标 (${px}, ${py}) 命中的元素处于 disabled 状态`);
          if (!res || !res.clicked) throw new Error(`坐标 (${px}, ${py}) 未命中可点击元素`);
          return { ...res, x: px, y: py, frameId: resolvedFrameId, inFrame: true, via: res.via || 'dom-bg', trusted: false };
        }
        const res = await execLight(tabId, pageDomClickAtFunc, [px, py], 'MAIN');
        if (res && res.disabled) throw new Error(`ELEMENT_DISABLED: 坐标 (${px}, ${py}) 命中的元素处于 disabled 状态`);
        if (!res || !res.clicked) throw new Error(`坐标 (${px}, ${py}) 未命中可点击元素`);
        return { ...res, via: res.via || 'dom-bg', trusted: false };
      }

      const t = await chrome.tabs.get(tabId).catch(() => null);
      const isBg = !!t && !t.active;
      if (!isBg) {
        return await runCdpWithPolicy();
      }

      if (disallowFallback || mode === 'cdp' || autoFocus === true || button !== 'left' || clickCount > 1 || hover) {
        return await withWindowFocusLock(tabId, runCdpWithPolicy, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 15000,
        });
      }

      if (selector || shadowPath || locator || (resolvedFrameId != null && resolvedFrameId !== 0)) {
        const occ = await checkOcclusion();
        if (occ && occ.checked && occ.occluded) {
          const fb = await tryDomFallback('cdp_occluded');
          if (fb) return fb;
        }
      }

      if (resolvedFrameId != null && resolvedFrameId !== 0) {
        if (selector || locator) {
          const domRes = await execLightFrame(tabId, resolvedFrameId, pageDomClickFunc, [target, locator || null], 'MAIN').catch(() => null);
          if (domRes && domRes.disabled) throw new Error(`ELEMENT_DISABLED: 目标元素处于 disabled 状态，无法点击 (${selector || JSON.stringify(locator)})`);
          if (domRes && domRes.clicked) {
            return { ...domRes, frameId: resolvedFrameId, inFrame: true, via: 'dom-bg', trusted: false };
          }
        }
        const off = await getFrameOff();
        const domRes = await execLightFrame(
          tabId,
          resolvedFrameId,
          pageDomClickAtFunc,
          [px - off.left, py - off.top],
          'MAIN',
        ).catch(() => null);
        if (domRes && domRes.disabled) throw new Error(`ELEMENT_DISABLED: 坐标 (${px}, ${py}) 命中的元素处于 disabled 状态`);
        if (domRes && domRes.clicked) {
          return { ...domRes, x: px, y: py, frameId: resolvedFrameId, inFrame: true, via: domRes.via || 'dom-bg', trusted: false };
        }
      } else {
        const domRes = await execLight(tabId, pageDomClickAtFunc, [px, py], 'MAIN').catch(() => null);
        if (domRes && domRes.disabled) throw new Error(`ELEMENT_DISABLED: 坐标 (${px}, ${py}) 命中的元素处于 disabled 状态`);
        if (domRes && domRes.clicked) return { ...domRes, via: domRes.via || 'dom-bg', trusted: false };
      }

      return await withWindowFocusLock(tabId, runCdpWithPolicy, {
        restoreFocus: params.restoreFocus !== false,
        timeoutMs: 15000,
      });
    }

    case 'drag': {
      const {
        tabId,
        fromX,
        fromY,
        toX,
        toY,
        fromSelector = null,
        toSelector = null,
        fromRef = null,
        toRef = null,
        fromLocator = null,
        toLocator = null,
        fromShadowPath = null,
        toShadowPath = null,
        frameId = null,
        allFrames = true,
        steps = 10,
        durationMs = 240,
      } = params;

      await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });

      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const resolveDragPoint = async (role, spec) => {
        if (spec.ref) {
          const raw = String(spec.ref).trim();
          const key = /^\d+$/.test(raw) ? `e${raw}` : raw;
          const refMap = snapshotRefs.get(tabId);
          const item = refMap ? refMap.get(key) : null;
          if (!item) throw new Error(`找不到 drag ${role} 元素句柄 ${raw}，请先运行 snapshot`);
          let cx = item.x;
          let cy = item.y;
          const locateTarget =
            item.shadowPath && item.shadowPath.length && item.selector
              ? { selector: item.selector, shadowPath: item.shadowPath }
              : item.selector || null;
          if (locateTarget) {
            if (item.frameId != null && item.frameId !== 0) {
              const off = await execLight(tabId, pageGetIframeOffsetFunc, [item.frameUrl || null, true], 'ISOLATED').catch(() => null);
              const offX = off && off.matched ? off.offX : item.frameOffset ? item.frameOffset.left : 0;
              const offY = off && off.matched ? off.offY : item.frameOffset ? item.frameOffset.top : 0;
              const loc = await execLightFrame(tabId, item.frameId, pageLocateFunc, [locateTarget, 'locate', false, null], 'MAIN').catch(() => null);
              if (loc) {
                cx = Math.round(loc.cx + offX);
                cy = Math.round(loc.cy + offY);
              }
            } else {
              const loc = await execLight(tabId, pageLocateFunc, [locateTarget, 'locate', false, null], 'MAIN').catch(() => null);
              if (loc) {
                cx = loc.cx;
                cy = loc.cy;
              }
            }
          }
          return { x: Math.round(cx), y: Math.round(cy), meta: { ref: key, inFrame: !!item.inFrame, inShadow: !!item.inShadow }, elementDriven: true };
        }
        if (spec.selector || spec.locator) {
          const sp = Array.isArray(spec.shadowPath) ? spec.shadowPath.filter(Boolean) : null;
          const target = sp && sp.length && spec.selector ? { selector: spec.selector, shadowPath: sp } : spec.selector || null;
          if (autoWaitMs > 0) {
            await waitForInteractive(tabId, {
              selector: spec.selector || null,
              shadowPath: sp,
              locator: spec.locator || null,
              autoWaitMs,
              frameId,
              allFrames: allFrames !== false,
            }).catch(() => null);
          }
          const loc = await execLightFrames(tabId, pageLocateFunc, [target, 'locate', false, spec.locator || null], {
            world: 'MAIN',
            frameId,
            allFrames: allFrames !== false,
          });
          if (!loc) throw new Error(`找不到 drag ${role} 元素: ${spec.selector || JSON.stringify(spec.locator)}`);
          let cx = loc.cx;
          let cy = loc.cy;
          if (loc.frameId != null && loc.frameId !== 0) {
            const off = await execLight(tabId, pageGetIframeOffsetFunc, [loc.frameUrl || null, true], 'ISOLATED').catch(() => null);
            if (off && off.matched) {
              cx += off.offX;
              cy += off.offY;
            }
          }
          return {
            x: Math.round(cx),
            y: Math.round(cy),
            meta: {
              ...(spec.selector ? { selector: spec.selector } : {}),
              ...(spec.locator ? { locator: spec.locator } : {}),
              inFrame: !!(loc.frameId != null && loc.frameId !== 0),
              inShadow: !!loc.inShadow,
            },
            elementDriven: true,
          };
        }
        const nx = Number(spec.x);
        const ny = Number(spec.y);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
          throw new Error(`drag 需要 ${role} 坐标或 ${role}Selector/${role}Ref/${role}Locator`);
        }
        return { x: Math.round(nx), y: Math.round(ny), meta: null, elementDriven: false };
      };

      const fromEp = await resolveDragPoint('from', {
        ref: fromRef,
        selector: fromSelector,
        shadowPath: fromShadowPath,
        locator: fromLocator,
        x: fromX,
        y: fromY,
      });
      const readScroll = () =>
        execLight(tabId, () => ({ x: window.scrollX || 0, y: window.scrollY || 0 }), [], 'ISOLATED').catch(() => ({ x: 0, y: 0 }));
      const scrollAfterFrom = fromEp.elementDriven ? await readScroll() : null;
      const toEp = await resolveDragPoint('to', {
        ref: toRef,
        selector: toSelector,
        shadowPath: toShadowPath,
        locator: toLocator,
        x: toX,
        y: toY,
      });
      let sx = fromEp.x;
      let sy = fromEp.y;
      let ex = toEp.x;
      let ey = toEp.y;
      if (fromEp.elementDriven && toEp.elementDriven && scrollAfterFrom) {
        const scrollAfterTo = await readScroll();
        const sdx = Math.round(scrollAfterTo.x - scrollAfterFrom.x);
        const sdy = Math.round(scrollAfterTo.y - scrollAfterFrom.y);
        if (sdx || sdy) {
          sx -= sdx;
          sy -= sdy;
        }
      }
      const n = Math.max(2, Math.min(40, Number(steps) || 10));
      const stepDelay = Math.max(5, Math.round((Number(durationMs) || 240) / n));

      // 前置视口可见性检查 + 自动滚入可见区（按真实 scroll 增量校准），杜绝视口外坐标静默返回 dragged: true 假成功
      const vp = await execLight(
        tabId,
        (x, y) => {
          const vw = window.innerWidth || 0;
          const vh = window.innerHeight || 0;
          if (vw <= 0 || vh <= 0) return { vw, vh, x, y, dx: 0, dy: 0 };
          let curX = x;
          let curY = y;
          let dx = 0;
          let dy = 0;
          if (curX < 0 || curY < 0 || curX > vw || curY > vh) {
            const prevX = window.scrollX;
            const prevY = window.scrollY;
            window.scrollTo(Math.max(0, prevX + curX - Math.round(vw / 2)), Math.max(0, prevY + curY - Math.round(vh / 2)));
            dx = window.scrollX - prevX;
            dy = window.scrollY - prevY;
            curX -= dx;
            curY -= dy;
          }
          return { vw, vh, x: Math.round(curX), y: Math.round(curY), dx: Math.round(dx), dy: Math.round(dy) };
        },
        [sx, sy],
        'ISOLATED',
      ).catch(() => null);
      if (vp && vp.vw > 0 && vp.vh > 0) {
        if (vp.dx || vp.dy) {
          sx = vp.x;
          sy = vp.y;
          ex -= vp.dx;
          ey -= vp.dy;
        }
        if (sx < 0 || sy < 0 || sx > vp.vw || sy > vp.vh) {
          throw new Error(`NOT_VISIBLE: drag 起点 (${sx}, ${sy}) 超出当前视口 (${vp.vw}x${vp.vh}) 且无法滚入可见区域`);
        }
      }

      const doDrag = async (switched = false, abortState = null) => {
        if (abortState?.aborted) throw new Error('drag 焦点锁已超时中止');
        await ensureAttached(tabId);
        if (switched) await sleep(40);
        let pressed = false;
        let released = false;
        let lastX = sx;
        let lastY = sy;
        try {
          if (abortState?.aborted) throw new Error('drag 焦点锁已超时中止');
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, buttons: 0 });
          if (abortState?.aborted) throw new Error('drag 焦点锁已超时中止');
          pressed = true;
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1, buttons: 1 });
          for (let i = 1; i <= n; i++) {
            if (abortState?.aborted) throw new Error('drag 焦点锁已超时中止');
            const t = i / n;
            const cx = Math.round(sx + (ex - sx) * t);
            const cy = Math.round(sy + (ey - sy) * t);
            await sleep(stepDelay);
            lastX = cx;
            lastY = cy;
            await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'left', buttons: 1 });
          }
          released = true;
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: 'left', clickCount: 1, buttons: 0 });
          return {
            dragged: true,
            trusted: true,
            from: [sx, sy],
            to: [ex, ey],
            ...(fromEp.meta ? { fromTarget: fromEp.meta } : {}),
            ...(toEp.meta ? { toTarget: toEp.meta } : {}),
          };
        } finally {
          if (pressed && !released) {
            await cdp(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: lastX,
              y: lastY,
              button: 'left',
              clickCount: 1,
              buttons: 0,
            }).catch(() => {});
          }
        }
      };

      // 优先使用 CDP FocusEmulation：无需抢占用户窗口焦点即可在后台标签页 30~50ms 精准完成完整拖拽
      return await withFocusEmulation(tabId, async (emulated) => {
        if (emulated) return await doDrag(false, null);
        const t = await chrome.tabs.get(tabId).catch(() => null);
        const needFocus = t && (!t.active || (await isTabWindowMinimized(t)));
        if (needFocus && params.autoFocus !== false) {
          return await withWindowFocusLock(tabId, doDrag, {
            restoreFocus: params.restoreFocus !== false,
            timeoutMs: 20000,
          });
        }
        return await doDrag(false, null);
      });
    }

    case 'file.upload': {
      const { tabId, selector = null, files, shadowPath = null, locator = null, allFrames = true } = params;
      if ((!selector && !locator) || !Array.isArray(files) || !files.length) {
        throw new Error('file.upload 需要 selector（或 locator）和非空 files[] 路径数组');
      }
      await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
      await ensureDomain(tabId, 'DOM');
      await ensureDomain(tabId, 'Runtime');
      await ensureDomain(tabId, 'Page');

      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const lookupSpec = {
        selector: selector || null,
        shadowPath: Array.isArray(shadowPath) ? shadowPath.filter(Boolean) : null,
        locator: locator && typeof locator === 'object' ? locator : null,
      };
      const lookupExpr = `((spec) => {
        const MAX_DEPTH = 12;
        const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1 };
        const sel = spec.selector;
        const sp = Array.isArray(spec.shadowPath) ? spec.shadowPath : [];
        const loc = spec.locator;
        const chain = sel && sel.includes('>>>') ? sel.split(/\\s*>>>\\s*/).filter(Boolean) : (sp.length && sel ? sp.concat(sel) : null);
        function resolveChain(root, parts, idx) {
          if (!root || idx >= parts.length) return null;
          const part = parts[idx];
          if (idx === parts.length - 1) {
            try { return root.querySelector(part); } catch { return null; }
          }
          let hosts = [];
          try { hosts = root.querySelectorAll(part); } catch { hosts = []; }
          for (let i = 0; i < hosts.length; i++) {
            if (hosts[i] && hosts[i].shadowRoot) {
              const hit = resolveChain(hosts[i].shadowRoot, parts, idx + 1);
              if (hit) return hit;
            }
          }
          return null;
        }
        function norm(s) { return String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); }
        function getLabel(el, root) {
          const aria = el.getAttribute && el.getAttribute('aria-label');
          if (aria && norm(aria)) return aria;
          if (el.id) {
            try {
              const l = (root || document).querySelector('label[for="' + (CSS.escape ? CSS.escape(el.id) : el.id) + '"]');
              if (l && norm(l.textContent)) return l.textContent;
            } catch {}
          }
          const anc = typeof el.closest === 'function' ? el.closest('label') : null;
          if (anc && norm(anc.textContent)) return anc.textContent;
          return (el.getAttribute && (el.getAttribute('title') || el.getAttribute('name'))) || '';
        }
        function matchLoc(el, root) {
          if (!loc) return false;
          const exact = !!loc.exact;
          const cmp = (a, b) => exact ? norm(a) === norm(b) : norm(a).includes(norm(b));
          const lbl = getLabel(el, root);
          const txt = el.textContent || lbl || '';
          if (loc.label && !cmp(lbl, loc.label)) return false;
          if (loc.name && !cmp(lbl || txt, loc.name)) return false;
          if (loc.text && !cmp(txt, loc.text)) return false;
          return true;
        }
        const vis = new Set();
        const locMatches = [];
        const nth = loc && Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
        function search(root, depth) {
          if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
          vis.add(root);
          if (chain) {
            const hit = resolveChain(root, chain, 0);
            if (hit) return hit;
          } else if (sel) {
            try {
              const hit = root.querySelector(sel);
              if (hit) return hit;
            } catch {}
          } else if (loc) {
            const list = root.querySelectorAll ? root.querySelectorAll('input[type="file"]') : [];
            for (let i = 0; i < list.length; i++) {
              if (matchLoc(list[i], root)) {
                locMatches.push(list[i]);
                if (locMatches.length > nth) return locMatches[nth];
              }
            }
          }
          const start = root.nodeType === 9 && root.body ? root.body : root;
          if (!start) return null;
          const stack = [];
          for (let c = start.lastElementChild; c; c = c.previousElementSibling) {
            if (!SKIP[c.tagName]) stack.push(c);
          }
          while (stack.length) {
            const node = stack.pop();
            if (node.shadowRoot) {
              const s = search(node.shadowRoot, depth + 1);
              if (s) return s;
            }
            if (node.tagName === 'IFRAME') {
              try {
                if (node.contentDocument) {
                  const s = search(node.contentDocument, depth + 1);
                  if (s) return s;
                }
              } catch {}
              continue;
            }
            for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
              if (!SKIP[c.tagName]) stack.push(c);
            }
          }
          return null;
        }
        return search(document, 0);
      })(${JSON.stringify(lookupSpec)})`;

      const findTargetObject = async () => {
        const mainEval = await cdp(tabId, 'Runtime.evaluate', {
          expression: lookupExpr,
          returnByValue: false,
          silent: true,
        }).catch(() => null);
        if (mainEval?.result?.objectId) {
          return { objectId: mainEval.result.objectId, inFrame: false, frameUrl: '' };
        }
        if (allFrames !== false) {
          const treeRes = await cdp(tabId, 'Page.getFrameTree', {}).catch(() => null);
          const childFrames = [];
          const collect = (node, isRoot) => {
            if (!node) return;
            if (!isRoot && node.frame?.id) childFrames.push(node.frame);
            if (Array.isArray(node.childFrames)) {
              for (const cf of node.childFrames) collect(cf, false);
            }
          };
          collect(treeRes?.frameTree, true);
          for (const f of childFrames) {
            const world = await cdp(tabId, 'Page.createIsolatedWorld', {
              frameId: f.id,
              worldName: 'aeb_file_upload',
              grantUniveralAccess: false,
            }).catch(() => null);
            if (!world?.executionContextId) continue;
            const subEval = await cdp(tabId, 'Runtime.evaluate', {
              expression: lookupExpr,
              contextId: world.executionContextId,
              returnByValue: false,
              silent: true,
            }).catch(() => null);
            if (subEval?.result?.objectId) {
              return { objectId: subEval.result.objectId, inFrame: true, frameUrl: f.url || '' };
            }
          }
        }
        return null;
      };

      let found = await findTargetObject();
      if (!found && autoWaitMs > 0) {
        const deadline = Date.now() + autoWaitMs;
        while (Date.now() < deadline) {
          await sleep(80);
          found = await findTargetObject();
          if (found) break;
        }
      }
      if (!found) {
        // 兼容极简 mock CDP 测试环境回退一次传统 DOM.querySelector
        if (selector && !shadowPath && !locator) {
          const doc = await cdp(tabId, 'DOM.getDocument', { depth: 1, pierce: true }).catch(() => null);
          const q = doc?.root?.nodeId ? await cdp(tabId, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector }).catch(() => null) : null;
          if (q?.nodeId) {
            await cdp(tabId, 'DOM.setFileInputFiles', { nodeId: q.nodeId, files });
            return { uploaded: true, selector, filesCount: files.length };
          }
        }
        throw new Error(`找不到文件输入框: ${selector || JSON.stringify(locator)}`);
      }

      try {
        const metaRes = await cdp(tabId, 'Runtime.callFunctionOn', {
          objectId: found.objectId,
          functionDeclaration: 'function() { return { inShadow: !!(this && typeof this.getRootNode === "function" && this.getRootNode() instanceof ShadowRoot) }; }',
          returnByValue: true,
          silent: true,
        }).catch(() => null);
        const inShadow = !!metaRes?.result?.value?.inShadow;

        const desc = await cdp(tabId, 'DOM.describeNode', { objectId: found.objectId }).catch(() => null);
        const backendNodeId = desc?.node?.backendNodeId;
        if (backendNodeId) {
          await cdp(tabId, 'DOM.setFileInputFiles', { backendNodeId, files });
        } else {
          const reqNode = await cdp(tabId, 'DOM.requestNode', { objectId: found.objectId });
          if (!reqNode?.nodeId) throw new Error(`无法解析文件输入框节点: ${selector || JSON.stringify(locator)}`);
          await cdp(tabId, 'DOM.setFileInputFiles', { nodeId: reqNode.nodeId, files });
        }
        return {
          uploaded: true,
          selector: selector || null,
          ...(locator ? { locator } : {}),
          ...(inShadow ? { inShadow: true } : {}),
          ...(found.inFrame ? { inFrame: true, frameUrl: found.frameUrl } : {}),
          filesCount: files.length,
        };
      } finally {
        await cdp(tabId, 'Runtime.releaseObject', { objectId: found.objectId }).catch(() => {});
      }
    }

    case 'type': {
      const inspectFocus = async () => {
        return await execLight(
          params.tabId,
          () => {
            let el = document.activeElement;
            while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
            const tag = el && el.tagName ? el.tagName.toLowerCase() : '';
            const nonText = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden']);
            const isEditable = !!(
              el &&
              ((el.tagName === 'TEXTAREA' && !el.disabled && !el.readOnly) ||
                (el.tagName === 'INPUT' && !nonText.has(String(el.type || 'text').toLowerCase()) && !el.disabled && !el.readOnly) ||
                el.isContentEditable)
            );
            return { activeTag: tag, focusedEditable: isEditable, hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : true };
          },
          [],
          'MAIN',
        ).catch(() => null);
      };
      const runType = async (switched = false, abortState = null) => {
        if (abortState?.aborted) throw new Error('type 焦点锁已超时中止');
        return await withFocusEmulation(params.tabId, async (emulated) => {
          const focusInfo = await inspectFocus();
          await cdp(params.tabId, 'Input.insertText', { text: params.text });
          const noEditableFocus = !!(focusInfo && !focusInfo.focusedEditable);
          return {
            typed: noEditableFocus ? 0 : params.text.length,
            ...(noEditableFocus ? { warning: 'no_editable_focus', focusedEditable: false } : focusInfo ? { focusedEditable: true } : {}),
            ...(focusInfo && focusInfo.activeTag ? { activeTag: focusInfo.activeTag } : {}),
            ...(emulated ? { focusEmulated: true } : {}),
            ...(switched ? { activated: true } : {}),
          };
        });
      };
      const t = await chrome.tabs.get(params.tabId).catch(() => null);
      if (t && !t.active) {
        if (params.autoFocus === false) {
          throw new Error('TAB_NOT_ACTIVE: 目标标签页未激活，type 无法向后台页发送真实键盘输入，请先 activate tab');
        }
        return await withWindowFocusLock(params.tabId, runType, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 15000,
        });
      }
      return await runType();
    }

    case 'press': {
      const spec = parseKeyCombo(params.key);
      const runPress = async (switched = false, abortState = null) => {
        if (abortState?.aborted) throw new Error('press 焦点锁已超时中止');
        return await withFocusEmulation(params.tabId, async (emulated) => {
          await cdp(params.tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
          await cdp(params.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...spec });
          return {
            pressed: params.key,
            trusted: true,
            ...(emulated ? { focusEmulated: true } : {}),
            ...(switched ? { activated: true } : {}),
          };
        });
      };
      const t = await chrome.tabs.get(params.tabId).catch(() => null);
      if (t && !t.active) {
        if (params.autoFocus === false) {
          throw new Error('TAB_NOT_ACTIVE: 目标标签页未激活，press 无法向后台页发送真实按键，请先 activate tab');
        }
        return await withWindowFocusLock(params.tabId, runPress, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 15000,
        });
      }
      return await runPress();
    }

    case 'keys': {
      const list = params.specs || params.keys || [];
      const runKeys = async (switched = false, abortState = null) => {
        return await withFocusEmulation(params.tabId, async (emulated) => {
          for (const k of list) {
            if (abortState?.aborted) throw new Error('keys 焦点锁已超时中止');
            await cdp(params.tabId, 'Input.dispatchKeyEvent', k);
          }
          return {
            sent: list.length,
            trusted: true,
            ...(emulated ? { focusEmulated: true } : {}),
            ...(switched ? { activated: true } : {}),
          };
        });
      };
      const t = await chrome.tabs.get(params.tabId).catch(() => null);
      if (t && !t.active) {
        if (params.autoFocus === false) {
          throw new Error('TAB_NOT_ACTIVE: 目标标签页未激活，keys 无法向后台页发送真实按键，请先 activate tab');
        }
        return await withWindowFocusLock(params.tabId, runKeys, {
          restoreFocus: params.restoreFocus !== false,
          timeoutMs: 15000,
        });
      }
      return await runKeys();
    }

    case 'scroll': {
      const deltaX = params.deltaX ?? params.dx ?? 0;
      const deltaY = params.deltaY ?? params.dy ?? 0;
      const mode = params.mode || 'auto';
      const selector = params.selector || null;
      const target =
        params.shadowPath && params.shadowPath.length && selector
          ? { selector, shadowPath: params.shadowPath }
          : selector || null;

      if (mode === 'dom' || selector) {
        await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
        const r = selector
          ? await execLightFrames(params.tabId, pageScrollFunc, [deltaX, deltaY, target], {
              world: 'MAIN',
              frameId: params.frameId ?? null,
              allFrames: params.allFrames !== false,
              matchPredicate: (res) => !!(res && res.scrolled !== false),
            })
          : await execLight(params.tabId, pageScrollFunc, [deltaX, deltaY, null], 'MAIN');
        if (r && r.scrolled === false) throw new Error(r.error || 'scroll 失败');
        return r || { scrolled: true, via: 'dom', deltaX, deltaY };
      }

      if (mode === 'auto') {
        const t = await chrome.tabs.get(params.tabId).catch(() => null);
        if (!t || !t.active || t.discarded || t.frozen) {
          await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });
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

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
