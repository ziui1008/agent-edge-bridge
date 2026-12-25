// src/snapshot.js — Snapshot 3.0（增量 diff / 语义 locator / 嵌套 Shadow DOM / 虚拟滚动 / ARIA）与轻量 DOM 读取/等待（零 chrome.* 顶层调用）

import {
  snapshotRefs,
  snapshotCache,
  setSnapshotRefs,
  setSnapshotCache,
  persistSnapshotSession,
  hydrateSnapshotSession,
} from './state.js';
import { execLight, execLightFrame, execLightFrames, sleep, parseBoundedInt } from './utils.js';
import { ensureTabAwake } from './tabs.js';

export const SNAPSHOT_METHODS = new Set([
  'dom.read',
  'dom.snapshot',
  'dom.unmark',
  'dom.resolveRef',
  'dom.locate',
  'dom.locateText',
  'dom.wait',
  'page.fetch',
  'storage.get',
  'storage.set',
]);

/* ----------------------------------------------------- Snapshot 3.0 增量 Diff */

export function computeElementKey(item) {
  if (!item || typeof item !== 'object') return '';
  const framePart = item.frameId ?? 0;
  const shadowPart =
    Array.isArray(item.shadowPath) && item.shadowPath.length
      ? item.shadowPath.join('>')
      : item.inShadow
        ? 'shadow'
        : '';
  return `${framePart}|${shadowPart}|${item.tag || ''}|${item.role || ''}|${item.selector || ''}`;
}

export function computeElementFingerprint(item) {
  if (!item || typeof item !== 'object') return '';
  return JSON.stringify([
    item.text ?? '',
    item.name ?? '',
    item.label ?? '',
    item.placeholder ?? '',
    item.value ?? '',
    item.checked ?? null,
    item.disabled ?? null,
    item.expanded ?? null,
    item.selected ?? null,
    !!item.inViewport,
  ]);
}

const GEOM_DIFF_TOLERANCE_PX = 3;
const GEOM_DIFF_FIELDS = new Set(['x', 'y', 'w', 'h']);

function computeStructuralKey(item) {
  if (!item || typeof item !== 'object') return '';
  const framePart = item.frameId ?? 0;
  const shadowPart =
    Array.isArray(item.shadowPath) && item.shadowPath.length
      ? item.shadowPath.join('>')
      : item.inShadow
        ? 'shadow'
        : '';
  const sel = String(item.selector || '').replace(/:nth-of-type\(\d+\)/g, ':nth-of-type(*)');
  return `${framePart}|${shadowPart}|${item.tag || ''}|${item.role || ''}|${sel}`;
}

function computeSemanticIdentity(item) {
  if (!item || typeof item !== 'object') return '';
  const text = item.text ?? '';
  const name = item.name ?? '';
  const label = item.label ?? '';
  const placeholder = item.placeholder ?? '';
  if (!text && !name && !label && !placeholder) return '';
  return JSON.stringify([text, name, label, placeholder]);
}

function buildItemsIndex(items) {
  const itemsByKey = new Map();
  const itemsByBase = new Map();
  const dupCounts = new Map();
  for (const item of items || []) {
    const base = computeElementKey(item);
    const n = dupCounts.get(base) || 0;
    dupCounts.set(base, n + 1);
    const key = n === 0 ? base : `${base}#${n}`;
    const entry = {
      item,
      fp: computeElementFingerprint(item),
      semKey: computeSemanticIdentity(item),
    };
    itemsByKey.set(key, entry);
    const bucketKey = computeStructuralKey(item);
    let bucket = itemsByBase.get(bucketKey);
    if (!bucket) {
      bucket = [];
      itemsByBase.set(bucketKey, bucket);
    }
    bucket.push(entry);
  }
  return { itemsByKey, itemsByBase };
}

function isGeomChanged(prevItem, curItem) {
  return (
    Math.abs((Number(prevItem.x) || 0) - (Number(curItem.x) || 0)) > GEOM_DIFF_TOLERANCE_PX ||
    Math.abs((Number(prevItem.y) || 0) - (Number(curItem.y) || 0)) > GEOM_DIFF_TOLERANCE_PX ||
    Math.abs((Number(prevItem.w) || 0) - (Number(curItem.w) || 0)) > GEOM_DIFF_TOLERANCE_PX ||
    Math.abs((Number(prevItem.h) || 0) - (Number(curItem.h) || 0)) > GEOM_DIFF_TOLERANCE_PX
  );
}

function diffEntryPair(prevEntry, curEntry) {
  const geomChanged = isGeomChanged(prevEntry.item, curEntry.item);
  if (prevEntry.fp === curEntry.fp && !geomChanged) return null;
  const changedFields = [];
  for (const f of DIFF_COMPARE_FIELDS) {
    if (GEOM_DIFF_FIELDS.has(f)) {
      if (Math.abs((Number(prevEntry.item[f]) || 0) - (Number(curEntry.item[f]) || 0)) > GEOM_DIFF_TOLERANCE_PX) {
        changedFields.push(f);
      }
    } else if (prevEntry.item[f] !== curEntry.item[f]) {
      changedFields.push(f);
    }
  }
  return { ...curEntry.item, changedFields };
}

function toRemovedSummary(p) {
  return {
    ref: p.ref,
    tag: p.tag,
    ...(p.role ? { role: p.role } : {}),
    ...(p.text ? { text: p.text } : {}),
    selector: p.selector,
  };
}

function matchDuplicateBucket(prevBucket, curBucket, added, changed, removed) {
  const pLen = prevBucket.length;
  const cLen = curBucket.length;
  const prevUsed = new Uint8Array(pLen);
  const curMatch = new Int32Array(cLen).fill(-1);

  const prevByFp = new Map();
  for (let pi = 0; pi < pLen; pi++) {
    const fp = prevBucket[pi].fp;
    let list = prevByFp.get(fp);
    if (!list) {
      list = [];
      prevByFp.set(fp, list);
    }
    list.push(pi);
  }

  // Pass 1: exact fingerprint + geometry within tolerance (prefer exact selector match first)
  for (let ci = 0; ci < cLen; ci++) {
    const cands = prevByFp.get(curBucket[ci].fp);
    if (!cands) continue;
    let fallbackPi = -1;
    for (let j = 0; j < cands.length; j++) {
      const pi = cands[j];
      if (prevUsed[pi]) continue;
      if (!isGeomChanged(prevBucket[pi].item, curBucket[ci].item)) {
        if (prevBucket[pi].item.selector === curBucket[ci].item.selector) {
          fallbackPi = pi;
          break;
        }
        if (fallbackPi === -1) fallbackPi = pi;
      }
    }
    if (fallbackPi !== -1) {
      prevUsed[fallbackPi] = 1;
      curMatch[ci] = fallbackPi;
    }
  }

  // Pass 2: exact fingerprint with geometry shift (e.g. list item inserted/deleted above)
  const fpCursor = new Map();
  for (let ci = 0; ci < cLen; ci++) {
    if (curMatch[ci] !== -1) continue;
    const fp = curBucket[ci].fp;
    const cands = prevByFp.get(fp);
    if (!cands) continue;
    let cursor = fpCursor.get(fp) || 0;
    while (cursor < cands.length && prevUsed[cands[cursor]]) cursor++;
    if (cursor < cands.length) {
      const pi = cands[cursor];
      prevUsed[pi] = 1;
      curMatch[ci] = pi;
      fpCursor.set(fp, cursor + 1);
    } else {
      fpCursor.set(fp, cands.length);
    }
  }

  // Pass 3: same non-empty semantic identity (text/name/label/placeholder) for state toggles/value edits
  const prevBySem = new Map();
  for (let pi = 0; pi < pLen; pi++) {
    if (prevUsed[pi]) continue;
    const sk = prevBucket[pi].semKey;
    if (!sk) continue;
    let list = prevBySem.get(sk);
    if (!list) {
      list = [];
      prevBySem.set(sk, list);
    }
    list.push(pi);
  }
  const semCursor = new Map();
  for (let ci = 0; ci < cLen; ci++) {
    if (curMatch[ci] !== -1) continue;
    const sk = curBucket[ci].semKey;
    if (!sk) continue;
    const cands = prevBySem.get(sk);
    if (!cands) continue;
    let cursor = semCursor.get(sk) || 0;
    while (cursor < cands.length && prevUsed[cands[cursor]]) cursor++;
    if (cursor < cands.length) {
      const pi = cands[cursor];
      prevUsed[pi] = 1;
      curMatch[ci] = pi;
      semCursor.set(sk, cursor + 1);
    } else {
      semCursor.set(sk, cands.length);
    }
  }

  // Pass 4: positional pairing for remaining unmatched slots (in-place text rewrites)
  const remPrev = [];
  const remCur = [];
  for (let pi = 0; pi < pLen; pi++) {
    if (!prevUsed[pi]) remPrev.push(pi);
  }
  for (let ci = 0; ci < cLen; ci++) {
    if (curMatch[ci] === -1) remCur.push(ci);
  }
  const pairCount = Math.min(remPrev.length, remCur.length);
  for (let k = 0; k < pairCount; k++) {
    const pi = remPrev[k];
    const ci = remCur[k];
    prevUsed[pi] = 1;
    curMatch[ci] = pi;
  }

  // Single DOM-order emission pass
  let unchanged = 0;
  for (let ci = 0; ci < cLen; ci++) {
    const pi = curMatch[ci];
    if (pi === -1) {
      added.push(curBucket[ci].item);
    } else {
      const diffItem = diffEntryPair(prevBucket[pi], curBucket[ci]);
      if (diffItem) changed.push(diffItem);
      else unchanged++;
    }
  }
  for (let pi = 0; pi < pLen; pi++) {
    if (!prevUsed[pi]) {
      removed.push(toRemovedSummary(prevBucket[pi].item));
    }
  }
  return unchanged;
}

const DIFF_COMPARE_FIELDS = [
  'text',
  'name',
  'label',
  'placeholder',
  'value',
  'checked',
  'disabled',
  'expanded',
  'selected',
  'inViewport',
  'x',
  'y',
  'w',
  'h',
];

export function computeSnapshotDiff(prevSnapOrEntry, curSnap) {
  const curItems = Array.isArray(curSnap?.items) ? curSnap.items : [];
  const curUrl = curSnap?.url || '';
  const curRoot = curSnap?.rootSelector ?? null;
  const curVp = !!curSnap?.viewportOnly;
  const curFilter = curSnap?.filter || '';
  const curLocKey = curSnap?.locatorKey || (curSnap?.locator ? JSON.stringify(curSnap.locator) : '');
  const curMaxItems = curSnap?.maxItems != null ? Number(curSnap.maxItems) : null;
  const curIncludeFrames = curSnap?.includeFrames !== undefined ? !!curSnap.includeFrames : null;
  const { itemsByKey: curMap, itemsByBase: curBuckets } = buildItemsIndex(curItems);

  const cacheEntry = {
    url: curUrl,
    rootSelector: curRoot,
    viewportOnly: curVp,
    filter: curFilter,
    locatorKey: curLocKey,
    maxItems: curMaxItems,
    includeFrames: curIncludeFrames,
    ts: Date.now(),
    itemsByKey: curMap,
    itemsByBase: curBuckets,
  };

  let prevBuckets = null;
  let baselineMatches = false;
  let baselineReason = 'no-cache';
  const changedParams = [];
  if (prevSnapOrEntry && typeof prevSnapOrEntry === 'object') {
    const prevUrl = prevSnapOrEntry.url || '';
    const prevRoot = prevSnapOrEntry.rootSelector ?? null;
    const prevVp = !!prevSnapOrEntry.viewportOnly;
    const prevFilter = prevSnapOrEntry.filter || '';
    const prevLocKey =
      prevSnapOrEntry.locatorKey || (prevSnapOrEntry.locator ? JSON.stringify(prevSnapOrEntry.locator) : '');
    const prevMaxItems = prevSnapOrEntry.maxItems != null ? Number(prevSnapOrEntry.maxItems) : null;
    const prevIncludeFrames = prevSnapOrEntry.includeFrames !== undefined ? (prevSnapOrEntry.includeFrames === null ? null : !!prevSnapOrEntry.includeFrames) : null;
    if (prevUrl !== curUrl) changedParams.push('url');
    if (prevRoot !== curRoot) changedParams.push('rootSelector');
    if (prevVp !== curVp) changedParams.push('viewportOnly');
    if (prevFilter !== curFilter) changedParams.push('filter');
    if (prevLocKey !== curLocKey) changedParams.push('locator');
    if (prevMaxItems !== null && curMaxItems !== null && prevMaxItems !== curMaxItems) changedParams.push('maxItems');
    if (prevIncludeFrames !== null && curIncludeFrames !== null && prevIncludeFrames !== curIncludeFrames) changedParams.push('includeFrames');
    baselineMatches = changedParams.length === 0;
    if (baselineMatches) {
      if (prevSnapOrEntry.itemsByBase instanceof Map) {
        prevBuckets = prevSnapOrEntry.itemsByBase;
      } else if (prevSnapOrEntry.itemsByKey instanceof Map) {
        prevBuckets = buildItemsIndex([...prevSnapOrEntry.itemsByKey.values()].map((v) => v.item)).itemsByBase;
      } else if (Array.isArray(prevSnapOrEntry.items)) {
        prevBuckets = buildItemsIndex(prevSnapOrEntry.items).itemsByBase;
      }
    } else {
      baselineReason = 'params-changed';
    }
  }

  if (!baselineMatches || !prevBuckets) {
    return {
      baseline: true,
      baselineReason,
      ...(changedParams.length ? { changedParams } : {}),
      unchangedCount: 0,
      stats: {
        total: curItems.length,
        added: curItems.length,
        changed: 0,
        removed: 0,
        unchanged: 0,
        savedItems: 0,
      },
      added: curItems,
      changed: [],
      removed: [],
      _cacheEntry: cacheEntry,
    };
  }

  const added = [];
  const changed = [];
  const removed = [];
  let unchangedCount = 0;

  for (const [base, curBucket] of curBuckets.entries()) {
    const prevBucket = prevBuckets.get(base);
    if (!prevBucket || prevBucket.length === 0) {
      for (const curEntry of curBucket) added.push(curEntry.item);
    } else if (prevBucket.length === 1 && curBucket.length === 1) {
      const diffItem = diffEntryPair(prevBucket[0], curBucket[0]);
      if (diffItem) changed.push(diffItem);
      else unchangedCount++;
    } else {
      unchangedCount += matchDuplicateBucket(prevBucket, curBucket, added, changed, removed);
    }
  }

  for (const [base, prevBucket] of prevBuckets.entries()) {
    if (!curBuckets.has(base)) {
      for (const prevEntry of prevBucket) {
        removed.push(toRemovedSummary(prevEntry.item));
      }
    }
  }

  return {
    baseline: false,
    unchangedCount,
    stats: {
      total: curItems.length,
      added: added.length,
      changed: changed.length,
      removed: removed.length,
      unchanged: unchangedCount,
      savedItems: unchangedCount,
    },
    added,
    changed,
    removed,
    _cacheEntry: cacheEntry,
  };
}

export function matchCrossOriginIframeRect(childUrl, crossOriginIframes, pageUrl) {
  if (!Array.isArray(crossOriginIframes) || !crossOriginIframes.length) return { left: 0, top: 0, matched: false };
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
      return { left: fr.left || 0, top: fr.top || 0, matched: true };
    }
  }
  for (const fr of crossOriginIframes) {
    if (!fr || !fr.src) continue;
    const raw = fr.src.toLowerCase();
    if (target.includes(raw) || raw.includes(target)) {
      return { left: fr.left || 0, top: fr.top || 0, matched: true };
    }
  }
  if (crossOriginIframes.length === 1) {
    return { left: crossOriginIframes[0].left || 0, top: crossOriginIframes[0].top || 0, matched: true };
  }
  return { left: 0, top: 0, matched: false };
}

/* ----------------------------------------------- 注入页面的自包含函数 (100% 独立) */

export function pageReadFunc(selector, maxChars) {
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
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch (err) {
      return { ...base, found: false, invalidSelector: true, error: String((err && err.message) || err || 'invalid selector') };
    }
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

export function pageSnapshotFunc(maxItems, viewportOnly, filterText, drawMarks, rootSelector, locator) {
  const MAX_DEPTH = 12;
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
      const cec = el.childElementCount;
      if (cec === 0) {
        raw = el.textContent || '';
      } else if (cec === 1 && el.firstElementChild && el.firstElementChild.childElementCount === 0 && !SKIP_SUBTREE[el.firstElementChild.tagName]) {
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

  const sibTagCache = new WeakMap();
  const labelForCache = new WeakMap();

  function getLabelForMap(scope) {
    if (!scope || !scope.querySelectorAll) return null;
    let map = labelForCache.get(scope);
    if (map) return map;
    map = new Map();
    try {
      const labels = scope.querySelectorAll('label');
      for (let i = 0; i < labels.length; i++) {
        const l = labels[i];
        const f = l.getAttribute && l.getAttribute('for');
        if (f && !map.has(f)) {
          const t = String(l.textContent || '').replace(/\s+/g, ' ').trim();
          if (t) map.set(f, t.slice(0, 80));
        }
      }
    } catch {
      /* ignore */
    }
    labelForCache.set(scope, map);
    return map;
  }

  function getSameTagSiblingInfo(parent, el) {
    if (!parent || !el) return null;
    let byTag = sibTagCache.get(parent);
    if (!byTag) {
      byTag = new Map();
      const kids = parent.children;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (!c || c.nodeType !== 1) continue;
          let info = byTag.get(c.tagName);
          if (!info) {
            info = { count: 0, indexByEl: new Map() };
            byTag.set(c.tagName, info);
          }
          info.count++;
          info.indexByEl.set(c, info.count);
        }
      } else {
        const lists = new Map();
        for (let c = parent.lastElementChild; c; c = c.previousElementSibling) {
          let arr = lists.get(c.tagName);
          if (!arr) {
            arr = [];
            lists.set(c.tagName, arr);
          }
          arr.push(c);
        }
        for (const [tn, arr] of lists.entries()) {
          const indexByEl = new Map();
          const count = arr.length;
          for (let i = 0; i < count; i++) {
            indexByEl.set(arr[count - 1 - i], i + 1);
          }
          byTag.set(tn, { count, indexByEl });
        }
      }
      sibTagCache.set(parent, byTag);
    }
    const info = byTag.get(el.tagName);
    if (!info) return null;
    return { count: info.count, nth: info.indexByEl.get(el) || 1 };
  }

  function uniqueSelector(el, rootDoc) {
    const scope = rootDoc || document;
    if (el.id) {
      const sel = '#' + cssEscapeIdent(el.id);
      if (scope === document) {
        if (scope.getElementById && scope.getElementById(el.id) === el) return sel;
      } else if (scope.querySelector && isUniqueMatch(scope, sel, el)) {
        return sel;
      }
    }
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) {
      const sel = `${tag}[name="${String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria.length <= 60) {
      const sel = `${tag}[aria-label="${String(aria).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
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
      const sibInfo = getSameTagSiblingInfo(cur.parentElement || cur.parentNode, cur);
      if (sibInfo && sibInfo.count > 1) {
        parts.unshift(`${t}:nth-of-type(${sibInfo.nth})`);
      } else {
        parts.unshift(t);
      }
      cur = cur.parentElement;
      if (!cur || cur.nodeType !== 1 || cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
    }
    return parts.join(' > ');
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
    if (el.isContentEditable) return 'textbox';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce !== null && ce !== undefined) {
      const ceNorm = String(ce).trim().toLowerCase();
      if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') return 'textbox';
    }
    return '';
  }

  function collectLabelText(labelEl) {
    let out = '';
    let visited = 0;
    const stack = [];
    const kids = labelEl.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    while (stack.length && visited < 256 && out.length < 320) {
      const n = stack.pop();
      visited++;
      if (n.nodeType === 3) {
        out += n.nodeValue || '';
      } else if (n.nodeType === 1) {
        const tn = n.tagName;
        if (tn === 'INPUT' || tn === 'TEXTAREA' || tn === 'SELECT' || SKIP_SUBTREE[tn]) continue;
        const c = n.childNodes || [];
        for (let i = c.length - 1; i >= 0; i--) stack.push(c[i]);
      }
    }
    return out.replace(/\s+/g, ' ').trim();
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
          if (scope.getElementById) refEl = scope.getElementById(id);
          else if (scope.querySelector) refEl = scope.querySelector('#' + cssEscapeIdent(id));
        } catch {
          /* ignore */
        }
        if (!refEl && scope !== document) {
          try {
            refEl = document.getElementById && document.getElementById(id);
          } catch {
            /* ignore */
          }
        }
        if (refEl) {
          const t = norm(refEl.textContent);
          if (t) parts.push(t);
        }
      }
      if (parts.length) return parts.join(' ').slice(0, 80);
    }
    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel).slice(0, 80);
    if (el.labels && el.labels.length > 0) {
      const t = collectLabelText(el.labels[0]);
      if (t) return t.slice(0, 80);
    }
    if (el.id) {
      const sMap = getLabelForMap(scope);
      const hit = (sMap && sMap.get(el.id)) || (scope !== document && getLabelForMap(document)?.get(el.id));
      if (hit) return hit;
    }
    let anc = null;
    if (typeof el.closest === 'function') {
      anc = el.closest('label');
    } else {
      let p = el.parentElement;
      while (p) {
        if (p.tagName === 'LABEL') {
          anc = p;
          break;
        }
        p = p.parentElement;
      }
    }
    if (anc) {
      const t = collectLabelText(anc);
      if (t) return t.slice(0, 80);
    }
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && norm(ph)) return norm(ph).slice(0, 80);
    const title = el.getAttribute && el.getAttribute('title');
    if (title && norm(title)) return norm(title).slice(0, 80);
    const alt = el.getAttribute && el.getAttribute('alt');
    if (alt && norm(alt)) return norm(alt).slice(0, 80);
    return '';
  }

  function getAccessibleName(el, rootDoc, rawText, assocLabel) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return (assocLabel || rawText || '').slice(0, 80);
    }
    return (assocLabel || rawText || '').slice(0, 80);
  }

  function readAriaStates(el) {
    const ariaExp = el.getAttribute && el.getAttribute('aria-expanded');
    const expanded = ariaExp === 'true' ? true : ariaExp === 'false' ? false : undefined;
    const ariaChk = el.getAttribute && el.getAttribute('aria-checked');
    const checked =
      typeof el.checked === 'boolean'
        ? el.checked
        : ariaChk === 'true'
          ? true
          : ariaChk === 'false'
            ? false
            : ariaChk === 'mixed'
              ? 'mixed'
              : undefined;
    const disabled = !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true') || undefined;
    const ariaSel = el.getAttribute && el.getAttribute('aria-selected');
    const selected =
      ariaSel === 'true'
        ? true
        : ariaSel === 'false'
          ? false
          : typeof el.selected === 'boolean' && el.tagName === 'OPTION'
            ? el.selected
            : undefined;
    return { expanded, checked, disabled, selected };
  }

  function matchText(actual, expected, exact) {
    const a = String(actual || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const e = String(expected || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return exact ? a === e : a.includes(e);
  }

  function matchesLocator(role, accName, assocLabel, rawText, loc) {
    if (!loc || typeof loc !== 'object') return true;
    const exact = !!loc.exact;
    if (loc.role != null && loc.role !== '') {
      if (String(role || '').toLowerCase() !== String(loc.role).trim().toLowerCase()) return false;
    }
    if (loc.label != null && loc.label !== '') {
      if (!assocLabel || !matchText(assocLabel, loc.label, exact)) return false;
    }
    if (loc.name != null && loc.name !== '') {
      if (!accName || !matchText(accName, loc.name, exact)) return false;
    }
    if (loc.text != null && loc.text !== '') {
      if (!rawText || !matchText(rawText, loc.text, exact)) return false;
    }
    return true;
  }

  const hasLocator =
    locator &&
    typeof locator === 'object' &&
    (locator.role != null || locator.name != null || locator.label != null || locator.text != null);

  const interactiveSel =
    'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="textbox"],[role="combobox"],[role="listbox"],[role="searchbox"],[role="switch"],[onclick],[tabindex],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
  const inViewEntries = [];
  const offViewEntries = [];
  const scrollContainers = [];
  const scrollContainerSet = new Set();
  let totalFound = 0;
  let frameCount = 0;
  let hasCrossOriginFrames = false;
  const crossOriginIframes = [];
  const visitedRoots = new Set();
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';

  const INLINE_SCROLL_SKIP = {
    HTML: 1, BODY: 1, SPAN: 1, A: 1, P: 1, B: 1, I: 1, EM: 1, STRONG: 1, SMALL: 1,
    IMG: 1, BR: 1, HR: 1, LABEL: 1, INPUT: 1, BUTTON: 1, CODE: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    TD: 1, TH: 1, TR: 1, THEAD: 1, TBODY: 1, TFOOT: 1, CAPTION: 1, COLGROUP: 1, COL: 1,
    LI: 1, DT: 1, DD: 1, OPTION: 1, OPTGROUP: 1, IFRAME: 1, VIDEO: 1, AUDIO: 1, CANVAS: 1, PICTURE: 1, SOURCE: 1, TRACK: 1, OBJECT: 1, EMBED: 1,
    FIGCAPTION: 1, LEGEND: 1, SUMMARY: 1, SVG: 1, PATH: 1, G: 1, USE: 1, CIRCLE: 1, RECT: 1, LINE: 1, POLYGON: 1,
  };
  const MAX_WALK_NODES = 15000;
  const WALK_BUDGET_MS = 220;
  const MAX_SCROLL_PROBES = 1200;
  const walkStartedAt = Date.now();
  let walkedNodes = 0;
  let scrollProbes = 0;

  function maybeRecordScrollContainer(node, win, root) {
    if (!node || node.nodeType !== 1 || scrollContainers.length >= 10 || scrollProbes >= MAX_SCROLL_PROBES || scrollContainerSet.has(node)) return;
    if (INLINE_SCROLL_SKIP[node.tagName]) return;
    if (node.childElementCount === 0) return;
    scrollProbes++;
    const sh = Number(node.scrollHeight || 0);
    const ch = Number(node.clientHeight || 0);
    const roleAttr = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase();
    const cls = typeof node.className === 'string' ? node.className : '';
    const isVirtualized =
      roleAttr === 'grid' ||
      roleAttr === 'listbox' ||
      roleAttr === 'table' ||
      (node.hasAttribute && node.hasAttribute('data-virtual')) ||
      /virtual|recycle|infinite-scroll|el-table__body-wrapper|ant-table-body/i.test(cls);
    const isScrollable = sh > ch + 20;
    if (!isScrollable && !isVirtualized) return;
    let oy = '';
    try {
      oy = String((win.getComputedStyle && win.getComputedStyle(node)?.overflowY) || '').toLowerCase();
    } catch {
      oy = '';
    }
    if (!isVirtualized && oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return;
    scrollContainerSet.add(node);
    const st = Math.round(Number(node.scrollTop || 0));
    const progressPct = sh > ch ? Math.min(100, Math.max(0, Math.round((st / (sh - ch)) * 100))) : 0;
    scrollContainers.push({
      el: node,
      selector: uniqueSelector(node, root),
      scrollTop: st,
      scrollHeight: Math.round(sh),
      clientHeight: Math.round(ch),
      progressPct,
      isVirtualized: !!isVirtualized,
    });
  }

  function walkRoot(root, win, offX, offY, inFrame, inShadow, shadowPath, depth) {
    if (!root || depth > MAX_DEPTH || visitedRoots.has(root)) return;
    visitedRoots.add(root);

    // 1) 直接由 C++ querySelectorAll 筛出交互节点
    if (inViewEntries.length < maxItems) {
      const matches = root.querySelectorAll ? root.querySelectorAll(interactiveSel) : [];
      totalFound += matches.length;
      for (let i = 0; i < matches.length; i++) {
        const el = matches[i];
        if (el.id === '__agent_som_overlay') continue;
        if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;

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
        } else if (win && win.getComputedStyle) {
          const style = win.getComputedStyle(el);
          if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue;
        }

        const role = getImplicitRole(el);
        if (hasLocator && locator.role != null && locator.role !== '') {
          if (String(role || '').toLowerCase() !== String(locator.role).trim().toLowerCase()) continue;
        }
        const rawText = fastText(el);
        const placeholder = (el.getAttribute && el.getAttribute('placeholder')) || '';
        const assocLabel = getAssociatedLabel(el, root);
        const accName = getAccessibleName(el, root, rawText, assocLabel);

        if (filterLower) {
          const matchHay = `${el.tagName} ${role} ${rawText} ${assocLabel} ${placeholder}`.toLowerCase();
          if (!matchHay.includes(filterLower)) continue;
        }
        if (hasLocator && !matchesLocator(role, accName, assocLabel, rawText, locator)) continue;

        const aria = readAriaStates(el);
        const item = {
          tag: el.tagName.toLowerCase(),
          ...(role ? { role } : {}),
          ...(el.getAttribute && el.getAttribute('type') ? { type: el.getAttribute('type') } : {}),
          ...(rawText ? { text: rawText } : {}),
          ...(accName ? { name: accName } : {}),
          ...(assocLabel ? { label: assocLabel } : {}),
          ...(placeholder ? { placeholder } : {}),
          ...('value' in el && el.tagName !== 'BUTTON' && String(el.value ?? '').slice(0, 40)
            ? { value: String(el.value ?? '').slice(0, 40) }
            : {}),
          ...(aria.checked !== undefined ? { checked: aria.checked } : {}),
          ...(aria.disabled !== undefined ? { disabled: aria.disabled } : {}),
          ...(aria.expanded !== undefined ? { expanded: aria.expanded } : {}),
          ...(aria.selected !== undefined ? { selected: aria.selected } : {}),
          inViewport,
          ...(inFrame ? { inFrame: true } : {}),
          ...(inShadow ? { inShadow: true } : {}),
          ...(shadowPath.length ? { shadowPath: shadowPath.slice() } : {}),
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
    }

    // 2) 穿透 Shadow DOM 与同源 iframe，并收集滚动容器
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      if (++walkedNodes > MAX_WALK_NODES || (walkedNodes % 256 === 0 && Date.now() - walkStartedAt > WALK_BUDGET_MS)) {
        break;
      }
      const node = stack.pop();
      maybeRecordScrollContainer(node, win, root);
      if (node.shadowRoot) {
        const hostSel = uniqueSelector(node, root);
        walkRoot(node.shadowRoot, win, offX, offY, inFrame, true, shadowPath.concat(hostSel), depth + 1);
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
        const cs = win.getComputedStyle ? win.getComputedStyle(node) : null;
        if ((!cs || (cs.display !== 'none' && cs.visibility !== 'hidden')) && ir.width >= 2 && ir.height >= 2) {
          const bl = cs ? parseFloat(cs.borderLeftWidth) || 0 : 0;
          const bt = cs ? parseFloat(cs.borderTopWidth) || 0 : 0;
          const pl = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
          const pt = cs ? parseFloat(cs.paddingTop) || 0 : 0;
          const nextOffX = offX + ir.left + bl + pl;
          const nextOffY = offY + ir.top + bt + pt;
          if (!crossOrigin && cdoc && cwin) {
            frameCount++;
            walkRoot(cdoc, cwin, nextOffX, nextOffY, true, inShadow, [], depth + 1);
          } else {
            hasCrossOriginFrames = true;
            crossOriginIframes.push({
              src: (node.getAttribute && node.getAttribute('src')) || node.src || '',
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

  walkRoot(startRoot, window, 0, 0, false, false, [], 0);

  function isInsideScrollContainer(el) {
    if (!scrollContainers.length) return false;
    for (let i = 0; i < scrollContainers.length; i++) {
      const scEl = scrollContainers[i].el;
      if (scEl !== el && typeof scEl.contains === 'function' && scEl.contains(el)) return true;
    }
    let p = el.parentElement || (typeof el.getRootNode === 'function' ? el.getRootNode()?.host : null);
    let hops = 0;
    while (p && hops++ < 64) {
      if (scrollContainerSet.has(p)) return true;
      p = p.parentElement || (typeof p.getRootNode === 'function' ? p.getRootNode()?.host : null);
    }
    return false;
  }

  const winners = (viewportOnly ? inViewEntries : inViewEntries.concat(offViewEntries)).slice(0, maxItems);
  const items = new Array(winners.length);
  for (let i = 0; i < winners.length; i++) {
    const { item, el, root } = winners[i];
    item.selector = uniqueSelector(el, root);
    if (isInsideScrollContainer(el)) {
      item.inScrollContainer = true;
    }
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

  const out = {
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
  if (scrollContainers.length > 0) {
    out.scrollContainers = scrollContainers.map(({ el: _el, ...rest }) => rest);
  }
  return out;
}

export function pageDrawMarksFunc(items) {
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

export function pageSnapshotChildFrameFunc(maxItems, viewportOnly, filterText, locator) {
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

  const MAX_DEPTH = 12;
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
      const cec = el.childElementCount;
      if (cec === 0) raw = el.textContent || '';
      else if (cec === 1 && el.firstElementChild && el.firstElementChild.childElementCount === 0 && !SKIP_SUBTREE[el.firstElementChild.tagName]) raw = el.textContent || '';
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
        if (scope.getElementById && scope.getElementById(el.id) === el) return sel;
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
    if (el.isContentEditable) return 'textbox';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce !== null && ce !== undefined) {
      const ceNorm = String(ce).trim().toLowerCase();
      if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') return 'textbox';
    }
    return '';
  }
  function collectLabelText(labelEl) {
    let out = '';
    let visited = 0;
    const stack = [];
    const kids = labelEl.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    while (stack.length && visited < 256 && out.length < 320) {
      const n = stack.pop();
      visited++;
      if (n.nodeType === 3) out += n.nodeValue || '';
      else if (n.nodeType === 1) {
        const tn = n.tagName;
        if (tn === 'INPUT' || tn === 'TEXTAREA' || tn === 'SELECT' || SKIP_SUBTREE[tn]) continue;
        const c = n.childNodes || [];
        for (let i = c.length - 1; i >= 0; i--) stack.push(c[i]);
      }
    }
    return out.replace(/\s+/g, ' ').trim();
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
          if (scope.getElementById) refEl = scope.getElementById(id);
          else if (scope.querySelector) refEl = scope.querySelector('#' + cssEscapeIdent(id));
        } catch {
          /* ignore */
        }
        if (!refEl && scope !== document) {
          try {
            refEl = document.getElementById && document.getElementById(id);
          } catch {
            /* ignore */
          }
        }
        if (refEl) {
          const t = norm(refEl.textContent);
          if (t) parts.push(t);
        }
      }
      if (parts.length) return parts.join(' ').slice(0, 80);
    }
    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel).slice(0, 80);
    if (el.id) {
      try {
        const sel = 'label[for="' + cssEscapeIdent(el.id) + '"]';
        const lbl =
          (scope.querySelector && scope.querySelector(sel)) ||
          (scope !== document && document.querySelector && document.querySelector(sel));
        if (lbl) {
          const t = norm(lbl.textContent);
          if (t) return t.slice(0, 80);
        }
      } catch {
        /* ignore */
      }
    }
    let anc = null;
    if (typeof el.closest === 'function') {
      anc = el.closest('label');
    } else {
      let p = el.parentElement;
      while (p) {
        if (p.tagName === 'LABEL') {
          anc = p;
          break;
        }
        p = p.parentElement;
      }
    }
    if (anc) {
      const t = collectLabelText(anc);
      if (t) return t.slice(0, 80);
    }
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && norm(ph)) return norm(ph).slice(0, 80);
    const title = el.getAttribute && el.getAttribute('title');
    if (title && norm(title)) return norm(title).slice(0, 80);
    const alt = el.getAttribute && el.getAttribute('alt');
    if (alt && norm(alt)) return norm(alt).slice(0, 80);
    return '';
  }
  function readAriaStates(el) {
    const ariaExp = el.getAttribute && el.getAttribute('aria-expanded');
    const expanded = ariaExp === 'true' ? true : ariaExp === 'false' ? false : undefined;
    const ariaChk = el.getAttribute && el.getAttribute('aria-checked');
    const checked =
      typeof el.checked === 'boolean'
        ? el.checked
        : ariaChk === 'true'
          ? true
          : ariaChk === 'false'
            ? false
            : ariaChk === 'mixed'
              ? 'mixed'
              : undefined;
    const disabled = !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true') || undefined;
    const ariaSel = el.getAttribute && el.getAttribute('aria-selected');
    const selected =
      ariaSel === 'true'
        ? true
        : ariaSel === 'false'
          ? false
          : typeof el.selected === 'boolean' && el.tagName === 'OPTION'
            ? el.selected
            : undefined;
    return { expanded, checked, disabled, selected };
  }
  function matchText(actual, expected, exact) {
    const a = String(actual || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const e = String(expected || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return exact ? a === e : a.includes(e);
  }
  function matchesLocator(role, accName, assocLabel, rawText, loc) {
    if (!loc || typeof loc !== 'object') return true;
    const exact = !!loc.exact;
    if (loc.role != null && loc.role !== '') {
      if (String(role || '').toLowerCase() !== String(loc.role).trim().toLowerCase()) return false;
    }
    if (loc.label != null && loc.label !== '') {
      if (!assocLabel || !matchText(assocLabel, loc.label, exact)) return false;
    }
    if (loc.name != null && loc.name !== '') {
      if (!accName || !matchText(accName, loc.name, exact)) return false;
    }
    if (loc.text != null && loc.text !== '') {
      if (!rawText || !matchText(rawText, loc.text, exact)) return false;
    }
    return true;
  }

  const hasLocator =
    locator &&
    typeof locator === 'object' &&
    (locator.role != null || locator.name != null || locator.label != null || locator.text != null);

  const interactiveSel =
    'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="textbox"],[role="combobox"],[role="listbox"],[role="searchbox"],[role="switch"],[onclick],[tabindex],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';
  const entries = [];
  const scrollContainers = [];
  const scrollContainerSet = new Set();
  const visitedRoots = new Set();
  let totalFound = 0;

  function maybeRecordScrollContainer(node, root) {
    if (!node || node.nodeType !== 1 || scrollContainers.length >= 10 || scrollContainerSet.has(node)) return;
    if (node.tagName === 'HTML' || node.tagName === 'BODY') return;
    const sh = Number(node.scrollHeight || 0);
    const ch = Number(node.clientHeight || 0);
    const roleAttr = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase();
    const cls = String(node.className || '');
    const isVirtualized =
      roleAttr === 'grid' ||
      roleAttr === 'listbox' ||
      roleAttr === 'table' ||
      (node.hasAttribute && node.hasAttribute('data-virtual')) ||
      /virtual|recycle|infinite-scroll|el-table__body-wrapper|ant-table-body/i.test(cls);
    const isScrollable = sh > ch + 20;
    if (!isScrollable && !isVirtualized) return;
    let oy = '';
    try {
      oy = String((window.getComputedStyle && window.getComputedStyle(node)?.overflowY) || '').toLowerCase();
    } catch {
      oy = '';
    }
    if (!isVirtualized && oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return;
    scrollContainerSet.add(node);
    const st = Math.round(Number(node.scrollTop || 0));
    const progressPct = sh > ch ? Math.min(100, Math.max(0, Math.round((st / (sh - ch)) * 100))) : 0;
    scrollContainers.push({
      el: node,
      selector: uniqueSelector(node, root),
      scrollTop: st,
      scrollHeight: Math.round(sh),
      clientHeight: Math.round(ch),
      progressPct,
      isVirtualized: !!isVirtualized,
    });
  }

  function walkChild(root, inShadow, shadowPath, depth) {
    if (!root || depth > MAX_DEPTH || visitedRoots.has(root)) return;
    visitedRoots.add(root);
    if (entries.length < maxItems) {
      const matches = root.querySelectorAll ? root.querySelectorAll(interactiveSel) : [];
      totalFound += matches.length;
      for (let i = 0; i < matches.length; i++) {
        if (entries.length >= maxItems) break;
        const el = matches[i];
        if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (hasCheckVisibility) {
          if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        } else if (window.getComputedStyle) {
          const st = window.getComputedStyle(el);
          if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) continue;
        }
        const role = getImplicitRole(el);
        if (hasLocator && locator.role != null && locator.role !== '') {
          if (String(role || '').toLowerCase() !== String(locator.role).trim().toLowerCase()) continue;
        }
        const rawText = fastText(el);
        const placeholder = (el.getAttribute && el.getAttribute('placeholder')) || '';
        const assocLabel = getAssociatedLabel(el, root);
        const accName = (assocLabel || rawText || '').slice(0, 80);

        if (filterLower) {
          const matchHay = `${el.tagName} ${role} ${rawText} ${assocLabel} ${placeholder}`.toLowerCase();
          if (!matchHay.includes(filterLower)) continue;
        }
        if (hasLocator && !matchesLocator(role, accName, assocLabel, rawText, locator)) continue;

        const aria = readAriaStates(el);
        entries.push({
          el,
          item: {
            tag: el.tagName.toLowerCase(),
            ...(role ? { role } : {}),
            ...(el.getAttribute && el.getAttribute('type') ? { type: el.getAttribute('type') } : {}),
            ...(rawText ? { text: rawText } : {}),
            ...(accName ? { name: accName } : {}),
            ...(assocLabel ? { label: assocLabel } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...('value' in el && el.tagName !== 'BUTTON' && String(el.value ?? '').slice(0, 40)
              ? { value: String(el.value ?? '').slice(0, 40) }
              : {}),
            ...(aria.checked !== undefined ? { checked: aria.checked } : {}),
            ...(aria.disabled !== undefined ? { disabled: aria.disabled } : {}),
            ...(aria.expanded !== undefined ? { expanded: aria.expanded } : {}),
            ...(aria.selected !== undefined ? { selected: aria.selected } : {}),
            inViewport: true,
            inFrame: true,
            crossOriginFrame: true,
            ...(inShadow ? { inShadow: true } : {}),
            ...(shadowPath.length ? { shadowPath: shadowPath.slice() } : {}),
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
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      maybeRecordScrollContainer(node, root);
      if (node.shadowRoot) {
        const hostSel = uniqueSelector(node, root);
        walkChild(node.shadowRoot, true, shadowPath.concat(hostSel), depth + 1);
      }
      if (node.tagName === 'IFRAME') continue;
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
  }

  walkChild(document, false, [], 0);
  const items = entries.map((e) => {
    if (scrollContainers.length) {
      let inside = false;
      for (let i = 0; i < scrollContainers.length; i++) {
        const scEl = scrollContainers[i].el;
        if (scEl !== e.el && typeof scEl.contains === 'function' && scEl.contains(e.el)) {
          inside = true;
          break;
        }
      }
      if (!inside) {
        let p = e.el.parentElement;
        while (p) {
          if (scrollContainerSet.has(p)) {
            inside = true;
            break;
          }
          p = p.parentElement;
        }
      }
      if (inside) e.item.inScrollContainer = true;
    }
    return e.item;
  });

  const out = {
    skipped: false,
    url: location.href,
    totalFound,
    items,
  };
  if (scrollContainers.length > 0) {
    out.scrollContainers = scrollContainers.map(({ el: _el, ...rest }) => rest);
  }
  return out;
}

export function pageGetIframeOffsetFunc(frameUrl, scrollIntoViewFirst) {
  const MAX_DEPTH = 12;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };
  const iframes = [];
  const visitedRoots = new Set();
  function collectIframes(root, win, offX, offY, depth) {
    if (!root || depth > MAX_DEPTH || visitedRoots.has(root)) return;
    visitedRoots.add(root);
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
    if (!startNode) return;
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
      const rawSrc = (entry.node.getAttribute && entry.node.getAttribute('src')) || entry.node.src || '';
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
        const rawSrc = (entry.node.getAttribute && entry.node.getAttribute('src')) || entry.node.src || '';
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

export function pageUnmarkFunc() {
  const ov = document.getElementById('__agent_som_overlay');
  if (ov) {
    ov.remove();
    return { removed: true };
  }
  return { removed: false };
}

export function pageLocateFunc(target, mode, clear, locator) {
  const MAX_DEPTH = 12;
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
        if (scope.getElementById && scope.getElementById(el.id) === el) return sel;
      } else if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) {
      const sel = `${tag}[name="${String(name).replace(/"/g, '\\"')}"]`;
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
      parts.unshift(prevCnt > 0 ? `${t}:nth-of-type(${prevCnt + 1})` : t);
      cur = cur.parentElement;
      if (!cur || cur.nodeType !== 1 || cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
    }
    return parts.join(' > ');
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
    if (el.isContentEditable) return 'textbox';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce !== null && ce !== undefined) {
      const ceNorm = String(ce).trim().toLowerCase();
      if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') return 'textbox';
    }
    return '';
  }

  function collectLabelText(labelEl) {
    let out = '';
    let visited = 0;
    const stack = [];
    const kids = labelEl.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    while (stack.length && visited < 256 && out.length < 320) {
      const n = stack.pop();
      visited++;
      if (n.nodeType === 3) out += n.nodeValue || '';
      else if (n.nodeType === 1) {
        const tn = n.tagName;
        if (tn === 'INPUT' || tn === 'TEXTAREA' || tn === 'SELECT' || SKIP_SUBTREE[tn]) continue;
        const c = n.childNodes || [];
        for (let i = c.length - 1; i >= 0; i--) stack.push(c[i]);
      }
    }
    return out.replace(/\s+/g, ' ').trim();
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
          if (scope.getElementById) refEl = scope.getElementById(id);
          else if (scope.querySelector) refEl = scope.querySelector('#' + cssEscapeIdent(id));
        } catch {
          /* ignore */
        }
        if (!refEl && scope !== document) {
          try {
            refEl = document.getElementById && document.getElementById(id);
          } catch {
            /* ignore */
          }
        }
        if (refEl && norm(refEl.textContent)) parts.push(norm(refEl.textContent));
      }
      if (parts.length) return parts.join(' ');
    }
    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel);
    if (el.id) {
      try {
        const sel = 'label[for="' + cssEscapeIdent(el.id) + '"]';
        const lbl =
          (scope.querySelector && scope.querySelector(sel)) ||
          (scope !== document && document.querySelector && document.querySelector(sel));
        if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
      } catch {
        /* ignore */
      }
    }
    let anc = null;
    if (typeof el.closest === 'function') {
      anc = el.closest('label');
    } else {
      let p = el.parentElement;
      while (p) {
        if (p.tagName === 'LABEL') {
          anc = p;
          break;
        }
        p = p.parentElement;
      }
    }
    if (anc) {
      const t = collectLabelText(anc);
      if (t) return t;
    }
    return (
      norm(el.getAttribute && el.getAttribute('placeholder')) ||
      norm(el.getAttribute && el.getAttribute('title')) ||
      norm(el.getAttribute && el.getAttribute('alt')) ||
      ''
    );
  }

  function fastText(el) {
    const tag = el.tagName;
    let raw = '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      raw = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || el.value || '';
    } else if (tag === 'SELECT') {
      raw =
        (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) ||
        (el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '') ||
        '';
    } else {
      raw = el.textContent || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
    }
    return String(raw).replace(/\s+/g, ' ').trim();
  }

  function isVisible(el, win) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    if (win && win.getComputedStyle) {
      const st = win.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    }
    return true;
  }

  function resolveChain(root, win, parts, idx, offX, offY, inFrame, inShadow, shadowPath, frameChain) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        const hit = root.querySelector(sel);
        if (hit) return { el: hit, root, win, offX, offY, inFrame, inShadow, shadowPath, frameChain };
      } catch {
        /* ignore */
      }
      return null;
    }
    let hosts = [];
    try {
      hosts = root.querySelectorAll(sel);
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i++) {
      const h = hosts[i];
      if (h && h.shadowRoot) {
        const r = resolveChain(
          h.shadowRoot,
          win,
          parts,
          idx + 1,
          offX,
          offY,
          inFrame,
          true,
          shadowPath.concat(sel),
          frameChain,
        );
        if (r) return r;
      }
    }
    return null;
  }

  let rawSel = typeof target === 'string' ? target : target && typeof target === 'object' ? target.selector || '' : '';
  const explicitShadowPath =
    target && typeof target === 'object' && Array.isArray(target.shadowPath) ? target.shadowPath.filter(Boolean) : [];
  let chainParts = null;
  if (rawSel && rawSel.includes('>>>')) {
    chainParts = rawSel.split(/\s*>>>\s*/).filter(Boolean);
  } else if (explicitShadowPath.length && rawSel) {
    chainParts = explicitShadowPath.concat(rawSel);
  }

  const visitedRoots = new Set();
  function findDeep(root, win, offX, offY, inFrame, inShadow, shadowPath, depth, frameChain) {
    if (!root || depth > MAX_DEPTH || visitedRoots.has(root)) return null;
    visitedRoots.add(root);
    if (chainParts) {
      const ch = resolveChain(root, win, chainParts, 0, offX, offY, inFrame, inShadow, shadowPath, frameChain);
      if (ch) return ch;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return { el: hit, root, win, offX, offY, inFrame, inShadow, shadowPath, frameChain };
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
      const node = stack.pop();
      if (node.shadowRoot) {
        const hostSel = uniqueSelector(node, root);
        const s = findDeep(
          node.shadowRoot,
          win,
          offX,
          offY,
          inFrame,
          true,
          shadowPath.concat(hostSel),
          depth + 1,
          frameChain,
        );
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
            const s = findDeep(
              cdoc,
              cwin,
              offX + ir.left + bl + pl,
              offY + ir.top + bt + pt,
              true,
              inShadow,
              [],
              depth + 1,
              nextChain,
            );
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
    const visSet = new Set();

    function scan(root, win, offX, offY, inFrame, inShadow, shadowPath, depth, frameChain) {
      if (!root || depth > MAX_DEPTH || visSet.has(root)) return;
      visSet.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
      const needRole = loc.role != null && loc.role !== '';
      const wantRole = needRole ? String(loc.role).trim().toLowerCase() : '';
      const needLabel = loc.label != null && loc.label !== '';
      const needName = loc.name != null && loc.name !== '';
      const needText = loc.text != null && loc.text !== '';
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (el.id === '__agent_som_overlay') continue;
        if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;
        if (needRole && getImplicitRole(el) !== wantRole) continue;
        const txt = needText || needName ? fastText(el) : '';
        if (needText && (!txt || !normCmp(txt, loc.text))) continue;
        const lbl = needLabel || needName ? getAssociatedLabel(el, root) : '';
        if (needLabel && (!lbl || !normCmp(lbl, loc.label))) continue;
        const accName = lbl || txt;
        if (needName && (!accName || !normCmp(accName, loc.name))) continue;
        if (!isVisible(el, win)) continue;
        matches.push({ el, root, win, offX, offY, inFrame, inShadow, shadowPath, frameChain });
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
        if (node.shadowRoot) {
          const hostSel = uniqueSelector(node, root);
          scan(node.shadowRoot, win, offX, offY, inFrame, true, shadowPath.concat(hostSel), depth + 1, frameChain);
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
              scan(
                cdoc,
                cwin,
                offX + ir.left + bl + pl,
                offY + ir.top + bt + pt,
                true,
                inShadow,
                [],
                depth + 1,
                frameChain.concat({ node, win }),
              );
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
    scan(document, window, 0, 0, false, false, [], 0, []);
    return matches[nth] || null;
  }

  let found = null;
  if (rawSel) {
    found = findDeep(document, window, 0, 0, false, false, [], 0, []);
  }
  if (!found && locator && typeof locator === 'object') {
    found = findByLocator(locator);
  }
  if (!found) return null;

  const { el, root, inFrame, inShadow, shadowPath, frameChain } = found;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }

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
      const ownerWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const proto =
        el.tagName === 'TEXTAREA'
          ? (ownerWin.HTMLTextAreaElement || HTMLTextAreaElement).prototype
          : (ownerWin.HTMLInputElement || HTMLInputElement).prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, '');
      else el.value = '';
      const EvCtor = ownerWin.Event || Event;
      el.dispatchEvent(new EvCtor('input', { bubbles: true }));
    }
  }
  let isDisabled = el.disabled === true;
  if (!isDisabled && typeof el.matches === 'function') {
    try {
      isDisabled = el.matches(':disabled');
    } catch {
      /* ignore */
    }
  }
  return {
    cx: Math.round(left + r.width / 2),
    cy: Math.round(top + r.height / 2),
    w: Math.round(r.width),
    h: Math.round(r.height),
    inFrame,
    inShadow,
    ...(isDisabled ? { disabled: true } : {}),
    selector: uniqueSelector(el, root),
    ...(shadowPath && shadowPath.length ? { shadowPath } : {}),
    ...(window !== window.top ? { frameUrl: location.href } : {}),
    ...(mode === 'fillPrep' ? { focused, isNativeInput } : {}),
  };
}

export function pageLocateTextFunc(needle, exact) {
  const MAX_DEPTH = 12;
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
        if (scope.getElementById && scope.getElementById(el.id) === el) return sel;
      } else if (scope.querySelector && isUniqueMatch(scope, sel, el)) return sel;
    }
    const name = el.getAttribute && el.getAttribute('name');
    const tag = el.tagName.toLowerCase();
    if (name) {
      const sel = `${tag}[name="${String(name).replace(/"/g, '\\"')}"]`;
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

  const candSel = 'a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,span,div';
  const hasCheckVisibility = typeof Element !== 'undefined' && typeof Element.prototype.checkVisibility === 'function';
  const visitedRoots = new Set();
  let best = null;

  function scanRoot(root, win, inFrame, inShadow, shadowPath, depth, frameChain) {
    if (!root || depth > MAX_DEPTH || visitedRoots.has(root)) return;
    visitedRoots.add(root);
    const cands = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      if (el.id === '__agent_som_overlay') continue;
      const raw = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || el.value || el.textContent || '';
      const t = norm(raw);
      if (!t) continue;
      const matched = exact ? t === target : t.includes(target);
      if (!matched) continue;
      if (best && t.length > best.len) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (hasCheckVisibility) {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      } else if (win.getComputedStyle) {
        const st = win.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) continue;
      }
      const area = r.width * r.height;
      if (!best || t.length < best.len || (t.length === best.len && area < best.area)) {
        best = { el, root, len: t.length, area, text: t, inFrame, inShadow, shadowPath, frameChain };
      }
    }

    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        const hostSel = uniqueSelector(node, root);
        scanRoot(node.shadowRoot, win, inFrame, true, shadowPath.concat(hostSel), depth + 1, frameChain);
      }
      if (node.tagName === 'IFRAME') {
        try {
          const cdoc = node.contentDocument;
          const cwin = node.contentWindow;
          if (cdoc && cwin) {
            const ir = node.getBoundingClientRect();
            const cs = win.getComputedStyle(node);
            if (cs.display !== 'none' && cs.visibility !== 'hidden' && ir.width >= 2 && ir.height >= 2) {
              scanRoot(cdoc, cwin, true, inShadow, [], depth + 1, frameChain.concat({ node, win }));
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

  scanRoot(document, window, false, false, [], 0, []);
  if (!best) return null;

  try {
    best.el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }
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
    selector: uniqueSelector(best.el, best.root),
    inFrame: best.inFrame,
    inShadow: best.inShadow,
    ...(best.shadowPath && best.shadowPath.length ? { shadowPath: best.shadowPath } : {}),
    ...(window !== window.top ? { frameUrl: location.href } : {}),
  };
}

export async function pageWaitFunc(opts) {
  const MAX_DEPTH = 12;
  const { selector = null, shadowPath = null, locator = null, hidden = false, text = null, url = null, anyOf = null } = opts || {};
  const branches = Array.isArray(anyOf) ? anyOf.filter((c) => c && typeof c === 'object').slice(0, 10) : null;
  const hasAnyOf = !!(branches && branches.length > 0);
  const timeoutMs = Math.max(100, Math.min(60000, Number(opts?.timeoutMs || 15000)));
  const t0 = Date.now();
  let tries = 0;
  const SKIP_SUBTREE = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, MATH: 1, HEAD: 1, OPTION: 1, OPTGROUP: 1 };

  function compileUrlRe(rawUrl) {
    if (!rawUrl) return null;
    try {
      return new RegExp(rawUrl, 'i');
    } catch {
      return null;
    }
  }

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
    if (el.isContentEditable) return 'textbox';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce !== null && ce !== undefined) {
      const ceNorm = String(ce).trim().toLowerCase();
      if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') return 'textbox';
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

  function buildChainParts(sel, spRaw) {
    const sp = Array.isArray(spRaw) ? spRaw.filter(Boolean) : [];
    if (sel && sel.includes('>>>')) return sel.split(/\s*>>>\s*/).filter(Boolean);
    if (sp.length && sel) return sp.concat(sel);
    return null;
  }

  function deepQuery(root, sel, chainParts, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, chainParts, 0);
      if (hit) return hit;
    } else if (sel) {
      try {
        const hit = root.querySelector(sel);
        if (hit) return hit;
      } catch {
        return null;
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        const s = deepQuery(node.shadowRoot, sel, chainParts, depth + 1, vis);
        if (s) return s;
      }
      if (node.tagName === 'IFRAME') {
        try {
          if (node.contentDocument) {
            const s = deepQuery(node.contentDocument, sel, chainParts, depth + 1, vis);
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

  function findLocatorEl(loc, { requireVisible = false } = {}) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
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
        if (requireVisible && !isElementVisible(el)) continue;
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

  const compileCond = (c) => ({
    raw: c,
    selector: c.selector || null,
    chainParts: buildChainParts(c.selector || null, c.shadowPath || null),
    locator: c.locator && typeof c.locator === 'object' ? c.locator : null,
    hidden: !!c.hidden,
    text: c.text || null,
    url: c.url || null,
    urlRe: compileUrlRe(c.url || null),
  });
  const compiledBranches = hasAnyOf ? branches.map(compileCond) : [compileCond({ selector, shadowPath, locator, hidden, text, url })];

  function evalCond(c) {
    let checkedAny = false;
    if (c.selector) {
      checkedAny = true;
      const el = deepQuery(document, c.selector, c.chainParts, 0, new Set());
      const ok = c.hidden ? !el || !isElementVisible(el) : !!el;
      if (!ok) return false;
    }
    if (c.locator) {
      checkedAny = true;
      const visEl = findLocatorEl(c.locator, { requireVisible: true });
      const ok = c.hidden ? !visEl : !!visEl;
      if (!ok) return false;
    }
    if (c.text) {
      checkedAny = true;
      const bodyText = document.body ? document.body.textContent : document.documentElement?.textContent || '';
      if (!bodyText.includes(c.text)) return false;
    }
    if (c.url) {
      checkedAny = true;
      const ok = c.urlRe ? c.urlRe.test(location.href) : location.href.toLowerCase().includes(String(c.url).toLowerCase());
      if (!ok) return false;
    }
    return checkedAny;
  }

  function check() {
    tries++;
    for (let i = 0; i < compiledBranches.length; i++) {
      if (evalCond(compiledBranches[i])) {
        return { matched: true, matchedIndex: i, matchedCondition: compiledBranches[i].raw };
      }
    }
    return null;
  }

  const firstHit = check();
  if (firstHit) {
    return hasAnyOf
      ? { ok: true, value: true, matchedIndex: firstHit.matchedIndex, matchedCondition: firstHit.matchedCondition, ms: Date.now() - t0, tries }
      : { ok: true, value: true, ms: Date.now() - t0, tries };
  }

  const watchDom = compiledBranches.some((c) => c.selector || c.locator || c.text);
  const watchAttrs = compiledBranches.some((c) => c.selector || c.locator);
  const watchText = compiledBranches.some((c) => c.text);

  return await new Promise((resolve) => {
    let done = false;
    let obs = null;
    let pollTimer = null;
    let endTimer = null;

    let mutThrottle = null;
    const finish = (hit) => {
      if (done) return;
      done = true;
      if (mutThrottle) clearTimeout(mutThrottle);
      if (obs) {
        try {
          obs.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (pollTimer) clearTimeout(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      const ok = !!hit;
      resolve(
        hasAnyOf
          ? {
              ok,
              value: ok,
              matchedIndex: hit ? hit.matchedIndex : -1,
              ...(hit ? { matchedCondition: hit.matchedCondition } : {}),
              ms: Date.now() - t0,
              tries,
            }
          : { ok, value: ok, ms: Date.now() - t0, tries },
      );
    };

    const tick = () => {
      if (done) return;
      const hit = check();
      if (hit) finish(hit);
    };
    const onMut = () => {
      if (done || mutThrottle) return;
      mutThrottle = setTimeout(() => {
        mutThrottle = null;
        tick();
      }, 50);
    };

    if (typeof MutationObserver !== 'undefined' && document.documentElement && watchDom) {
      obs = new MutationObserver(onMut);
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: watchAttrs,
        characterData: watchText,
      });
    }
    let pollStep = 0;
    const schedulePoll = () => {
      if (done) return;
      const delay = pollStep < 3 ? 30 : pollStep < 8 ? 60 : 120;
      pollStep++;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        tick();
        if (!done) schedulePoll();
      }, delay);
    };
    schedulePoll();
    endTimer = setTimeout(() => finish(null), timeoutMs);
  });
}

export async function pageWaitInteractiveFunc(target, locator, timeoutMs) {
  const MAX_DEPTH = 12;
  const t0 = Date.now();
  let tries = 0;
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
    if (el.isContentEditable) return 'textbox';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce !== null && ce !== undefined) {
      const ceNorm = String(ce).trim().toLowerCase();
      if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') return 'textbox';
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
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    if (win && win.getComputedStyle) {
      const st = win.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    }
    return true;
  }
  function isDisabled(el) {
    return !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
  }
  function resolveChain(root, win, parts, idx) {
    if (!root || idx >= parts.length) return null;
    const sel = parts[idx];
    if (idx === parts.length - 1) {
      try {
        const hit = root.querySelector(sel);
        return hit ? { el: hit, win } : null;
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
        const r = resolveChain(hosts[i].shadowRoot, win, parts, idx + 1);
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

  function findDeep(root, win, depth, vis) {
    if (!root || depth > MAX_DEPTH || vis.has(root)) return null;
    vis.add(root);
    if (chainParts) {
      const hit = resolveChain(root, win, chainParts, 0);
      if (hit) return hit;
    } else if (rawSel) {
      try {
        const hit = root.querySelector(rawSel);
        if (hit) return { el: hit, win };
      } catch {
        return null;
      }
    }
    const startNode = root.nodeType === 9 && root.body ? root.body : root;
    if (!startNode) return null;
    const stack = [];
    for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
      if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
    }
    while (stack.length) {
      const node = stack.pop();
      if (node.shadowRoot) {
        const s = findDeep(node.shadowRoot, win, depth + 1, vis);
        if (s) return s;
      }
      if (node.tagName === 'IFRAME') {
        try {
          if (node.contentDocument && node.contentWindow) {
            const s = findDeep(node.contentDocument, node.contentWindow, depth + 1, vis);
            if (s) return s;
          }
        } catch {}
        continue;
      }
      for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
    }
    return null;
  }

  function findLocatorSinglePass(loc) {
    const exact = !!loc.exact;
    const nth = Number.isInteger(loc.nth) && loc.nth >= 0 ? loc.nth : 0;
    const normCmp = (a, b) => {
      const sa = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const sb = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return exact ? sa === sb : sa.includes(sb);
    };
    const needRole = loc.role != null && loc.role !== '';
    const wantRole = needRole ? String(loc.role).trim().toLowerCase() : '';
    const needLabel = loc.label != null && loc.label !== '';
    const needName = loc.name != null && loc.name !== '';
    const needText = loc.text != null && loc.text !== '';
    const candSel =
      needText && !needRole && !needLabel
        ? 'a[href],button,input,textarea,select,[role],[onclick],[tabindex],[contenteditable],label,summary,span,div,h1,h2,h3,h4,li'
        : 'a[href],button,input,textarea,select,[role],[onclick],[tabindex],[contenteditable]';
    const visibleMatches = [];
    let firstHidden = null;
    const vis = new Set();
    function scan(root, win, depth) {
      if (!root || depth > MAX_DEPTH || vis.has(root)) return;
      vis.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll(candSel) : [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (needRole && getImplicitRole(el) !== wantRole) continue;
        const txt =
          needText || needName
            ? String(
                el.textContent ||
                  el.value ||
                  (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) ||
                  '',
              )
                .replace(/\s+/g, ' ')
                .trim()
            : '';
        if (needText && (!txt || !normCmp(txt, loc.text))) continue;
        const lbl = needLabel || needName ? getAssociatedLabel(el, root) : '';
        if (needLabel && (!lbl || !normCmp(lbl, loc.label))) continue;
        const accName = lbl || txt;
        if (needName && (!accName || !normCmp(accName, loc.name))) continue;
        if (isVisible(el, win)) {
          visibleMatches.push({ el, win });
          if (visibleMatches.length > nth) return;
        } else if (!firstHidden) {
          firstHidden = { el, win };
        }
      }
      const startNode = root.nodeType === 9 && root.body ? root.body : root;
      if (!startNode) return;
      const stack = [];
      for (let c = startNode.lastElementChild; c; c = c.previousElementSibling) {
        if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
      }
      while (stack.length && visibleMatches.length <= nth) {
        const node = stack.pop();
        if (node.shadowRoot) scan(node.shadowRoot, win, depth + 1);
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument && node.contentWindow) scan(node.contentDocument, node.contentWindow, depth + 1);
          } catch {}
          continue;
        }
        for (let c = node.lastElementChild; c; c = c.previousElementSibling) {
          if (!SKIP_SUBTREE[c.tagName]) stack.push(c);
        }
      }
    }
    scan(document, window, 0);
    return { hit: visibleMatches[nth] || null, hasHidden: !!firstHidden };
  }

  function probe() {
    tries++;
    let hit = rawSel ? findDeep(document, window, 0, new Set()) : null;
    if (!hit && locator && typeof locator === 'object') {
      const res = findLocatorSinglePass(locator);
      if (!res.hit) {
        return res.hasHidden ? { ready: false, found: true, reason: 'hidden' } : { ready: false, found: false, reason: 'not_found' };
      }
      hit = res.hit;
    }
    if (!hit) return { ready: false, found: false, reason: 'not_found' };
    if (!isVisible(hit.el, hit.win)) return { ready: false, found: true, reason: 'hidden' };
    if (isDisabled(hit.el)) return { ready: false, found: true, reason: 'disabled' };
    return { ready: true, found: true };
  }

  const first = probe();
  if (first.ready || !timeoutMs || timeoutMs <= 0) {
    return { ...first, ms: Date.now() - t0, tries };
  }

  return await new Promise((resolve) => {
    let done = false;
    let obs = null;
    let pollTimer = null;
    let endTimer = null;
    let mutThrottle = null;
    let lastState = first;

    const finish = (st) => {
      if (done) return;
      done = true;
      if (mutThrottle) clearTimeout(mutThrottle);
      if (obs) {
        try {
          obs.disconnect();
        } catch {}
      }
      if (pollTimer) clearInterval(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      resolve({ ...st, ms: Date.now() - t0, tries });
    };

    const tick = () => {
      if (done) return;
      lastState = probe();
      if (lastState.ready) finish(lastState);
    };
    const onMut = () => {
      if (done || mutThrottle) return;
      mutThrottle = setTimeout(() => {
        mutThrottle = null;
        tick();
      }, 50);
    };

    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      obs = new MutationObserver(onMut);
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    }
    pollTimer = setInterval(tick, 100);
    endTimer = setTimeout(() => finish(lastState), timeoutMs);
  });
}

export async function waitForInteractive(
  tabId,
  { selector = null, shadowPath = null, locator = null, autoWaitMs = 1000, frameId = null, allFrames = true } = {},
) {
  const waitMs = Math.max(0, Math.min(30000, Number(autoWaitMs)));
  if (waitMs === 0 || (!selector && !locator)) {
    return { ready: true, skipped: true };
  }
  const target = shadowPath && shadowPath.length && selector ? { selector, shadowPath } : selector || null;

  // 0ms fast-path probe（仅在真正 ready === true 时短路跨帧探测，避免 frame 0 隐藏节点屏蔽子 iframe 可见节点）
  const first = await execLightFrames(tabId, pageWaitInteractiveFunc, [target, locator || null, 0], {
    world: 'MAIN',
    frameId,
    allFrames,
    matchPredicate: (r) => !!(r && r.ready),
  });
  if (first && first.ready) return first;
  if (waitMs <= 0) {
    const reason = (first && first.reason) || 'not_found';
    throw new Error(`元素不可交互 (${reason}): ${selector || JSON.stringify(locator)}`);
  }

  // 单帧等待（仅当调用方显式限定单帧，或明确关闭 allFrames）
  if (frameId != null || allFrames === false) {
    const targetFrame = frameId;
    const waited =
      targetFrame != null
        ? await execLightFrame(tabId, targetFrame, pageWaitInteractiveFunc, [target, locator || null, waitMs], 'MAIN')
        : await execLight(tabId, pageWaitInteractiveFunc, [target, locator || null, waitMs], 'MAIN');
    if (waited && waited.ready) return waited;
    const reason = (waited && waited.reason) || (first && first.reason) || 'timeout';
    throw new Error(`等待元素可交互超时 ${waitMs}ms (${reason}): ${selector || JSON.stringify(locator)}`);
  }

  // 跨帧轮询等待（单次 allFrames 扫描 + 渐进退避避免高频 IPC 风暴）
  const deadline = Date.now() + waitMs;
  let last = first;
  let pollDelay = 90;
  while (Date.now() < deadline) {
    await sleep(pollDelay);
    pollDelay = Math.min(220, Math.round(pollDelay * 1.4));
    last = await execLightFrames(tabId, pageWaitInteractiveFunc, [target, locator || null, 0], {
      world: 'MAIN',
      frameId: null,
      allFrames: true,
      singlePass: true,
      matchPredicate: (r) => !!(r && r.ready),
    });
    if (last && last.ready) return last;
  }
  const reason = (last && last.reason) || 'not_found';
  throw new Error(`等待元素可交互超时 ${waitMs}ms (${reason}): ${selector || JSON.stringify(locator)}`);
}

export function pageEnsureScrollFunc(x, y) {
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  let curX = x;
  let curY = y;
  if (curY < 0 || curY >= vh || curX < 0 || curX >= vw) {
    const prevX = window.scrollX;
    const prevY = window.scrollY;
    const targetTop = Math.max(0, prevY + curY - Math.round(vh / 2));
    const targetLeft = Math.max(0, prevX + curX - Math.round(vw / 2));
    window.scrollTo(targetLeft, targetTop);
    const dx = window.scrollX - prevX;
    const dy = window.scrollY - prevY;
    curX -= dx;
    curY -= dy;
  }
  return { x: Math.round(curX), y: Math.round(curY), inViewport: true };
}

export async function pageFetchFunc(url, method, headers, body, maxChars) {
  try {
    const safeMax = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.trunc(Number(maxChars)) : 8000;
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
      truncated: text.length > safeMax,
      body: text.slice(0, safeMax),
    };
  } catch (err) {
    return {
      __execError: true,
      name: String((err && err.name) || 'Error'),
      message: String((err && err.message) || err || 'fetch failed'),
    };
  }
}

export function pageStorageGetFunc(area, key, includeValues, maxKeys) {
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

export function pageStorageSetFunc(area, key, value) {
  try {
    const store = area === 'session' ? window.sessionStorage : window.localStorage;
    if (value === null) {
      store.removeItem(String(key));
      return { area: area === 'session' ? 'session' : 'local', key: String(key), removed: true };
    }
    store.setItem(String(key), String(value));
    return { area: area === 'session' ? 'session' : 'local', key: String(key), length: String(value).length };
  } catch (err) {
    return {
      __execError: true,
      name: String((err && err.name) || 'Error'),
      message: String((err && err.message) || err || 'storage.set failed'),
    };
  }
}

/* --------------------------------------------------------------- RPC 处理器 */

export async function handleSnapshotRpc(method, params) {
  await ensureTabAwake(params.tabId, { wake: !!params.wake, timeoutMs: params.timeoutMs });

  switch (method) {
    case 'dom.read': {
      const selector = params.selector || null;
      const maxChars = parseBoundedInt(params.maxChars, {
        defaultVal: 4000,
        min: 100,
        max: 200000,
        zeroAsDefault: true,
        strict: true,
        name: 'maxChars',
      });
      const includeFrames = params.includeFrames !== false;
      if (!includeFrames) {
        return await execLight(params.tabId, pageReadFunc, [selector, maxChars]);
      }

      if (selector) {
        const mainRes = await execLight(params.tabId, pageReadFunc, [selector, maxChars]);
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

      // 单次 allFrames 注入同时取回主帧与子帧，彻底消除主帧 innerText 重复回流
      const allRes = await chrome.scripting
        .executeScript({
          target: { tabId: params.tabId, allFrames: true },
          world: 'ISOLATED',
          func: pageReadFunc,
          args: [null, maxChars],
        })
        .catch(() => []);
      if (!allRes.length) {
        return await execLight(params.tabId, pageReadFunc, [null, maxChars]);
      }

      let mainRes = null;
      const childFrames = [];
      for (const r of allRes) {
        if (!r || !r.result) continue;
        if (r.frameId === 0) {
          mainRes = r.result;
          continue;
        }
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
      childFrames.sort((a, b) => a.frameId - b.frameId);
      if (!childFrames.length) {
        return mainRes || (await execLight(params.tabId, pageReadFunc, [null, maxChars]));
      }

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
      const maxItems = parseBoundedInt(params.max, {
        defaultVal: 80,
        min: 1,
        max: 500,
        zeroAsDefault: true,
        strict: true,
        name: 'max',
      });
      const viewportOnly = !!params.viewportOnly;
      const filterText = params.filter || '';
      const drawMarks = !!params.drawMarks;
      const rootSelector = params.rootSelector || null;
      const includeFrames = params.includeFrames !== false;
      const locator = params.locator || null;
      const diff = !!params.diff;

      const snap = await execLight(params.tabId, pageSnapshotFunc, [
        maxItems,
        viewportOnly,
        filterText,
        includeFrames ? false : drawMarks,
        rootSelector,
        locator,
      ]);

      if (snap && includeFrames && snap.hasCrossOriginFrames) {
        const childResults = await chrome.scripting
          .executeScript({
            target: { tabId: params.tabId, allFrames: true },
            world: 'ISOLATED',
            func: pageSnapshotChildFrameFunc,
            args: [maxItems, viewportOnly, filterText, locator],
          })
          .catch(() => []);
        const vh = snap.viewport ? snap.viewport.h : 0;
        const vw = snap.viewport ? snap.viewport.w : 0;
        const extraInView = [];
        const extraOffView = [];
        let extraFrameCount = 0;
        let extraTotal = 0;
        const mergedScrollContainers = Array.isArray(snap.scrollContainers) ? snap.scrollContainers.slice() : [];

        for (const r of childResults) {
          if (!r || r.frameId === 0 || !r.result || r.result.skipped) continue;
          const off = matchCrossOriginIframeRect(r.result.url, snap.crossOriginIframes, snap.url);
          if (rootSelector && !off.matched) continue;
          extraFrameCount++;
          extraTotal += Number(r.result.totalFound || 0);
          if (Array.isArray(r.result.scrollContainers)) {
            for (const sc of r.result.scrollContainers) {
              if (mergedScrollContainers.length >= 10) break;
              mergedScrollContainers.push({ ...sc, frameId: r.frameId });
            }
          }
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
        if (mergedScrollContainers.length > 0) {
          snap.scrollContainers = mergedScrollContainers;
        }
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

      if (snap) {
        const locatorKey = locator ? JSON.stringify(locator) : '';
        const snapMeta = {
          ...snap,
          rootSelector,
          viewportOnly,
          filter: filterText,
          locatorKey,
          maxItems,
          includeFrames,
        };
        if (diff) {
          if (!snapshotCache.has(params.tabId)) {
            await hydrateSnapshotSession(params.tabId);
          }
          const prevEntry = snapshotCache.get(params.tabId) || null;
          const diffOut = computeSnapshotDiff(prevEntry, snapMeta);
          setSnapshotCache(params.tabId, diffOut._cacheEntry);
          persistSnapshotSession(params.tabId);
          const { items: _omitted, ...meta } = snap;
          return {
            ...meta,
            diff: true,
            baseline: diffOut.baseline,
            ...(diffOut.baseline && diffOut.baselineReason ? { baselineReason: diffOut.baselineReason } : {}),
            ...(diffOut.baseline && Array.isArray(diffOut.changedParams) && diffOut.changedParams.length
              ? { changedParams: diffOut.changedParams }
              : {}),
            unchangedCount: diffOut.unchangedCount,
            stats: diffOut.stats,
            added: diffOut.added,
            changed: diffOut.changed,
            removed: diffOut.removed,
          };
        }
        // 非 diff 快照同样回填基线缓存，保证紧随其后的 diff=true 能直接命中增量比较
        setSnapshotCache(params.tabId, computeSnapshotDiff(null, snapMeta)._cacheEntry);
        persistSnapshotSession(params.tabId);
      }
      return snap;
    }

    case 'dom.unmark':
      return await execLight(params.tabId, pageUnmarkFunc, []);

    case 'dom.resolveRef': {
      const raw = String(params.ref || '').trim();
      const key = /^\d+$/.test(raw) ? `e${raw}` : raw;
      if (!snapshotRefs.has(params.tabId)) {
        await hydrateSnapshotSession(params.tabId);
      }
      const map = snapshotRefs.get(params.tabId);
      const item = map ? map.get(key) : null;
      if (!item) throw new Error(`找不到元素句柄 ${raw}，请先运行 snapshot`);
      if (params.ensureVisible && !item.inViewport) {
        const locateTarget =
          item.shadowPath && item.shadowPath.length && item.selector
            ? { selector: item.selector, shadowPath: item.shadowPath }
            : item.selector;
        if (item.frameId != null && item.frameId !== 0) {
          const off = await execLight(params.tabId, pageGetIframeOffsetFunc, [item.frameUrl || null, true], 'ISOLATED');
          const offX = off && off.matched ? off.offX : item.frameOffset ? item.frameOffset.left : 0;
          const offY = off && off.matched ? off.offY : item.frameOffset ? item.frameOffset.top : 0;
          if (locateTarget) {
            const loc = await execLightFrame(params.tabId, item.frameId, pageLocateFunc, [locateTarget, 'locate', false, null], 'ISOLATED');
            if (loc) {
              item.x = Math.round(loc.cx + offX);
              item.y = Math.round(loc.cy + offY);
              item.frameOffset = { left: offX, top: offY };
              item.inViewport = true;
              return item;
            }
          }
        }
        if (locateTarget) {
          const loc = await execLight(params.tabId, pageLocateFunc, [locateTarget, 'locate', false, null]);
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

    case 'dom.locate': {
      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const allFrames = params.allFrames !== false;
      const frameId = params.frameId ?? null;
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
          frameId,
          allFrames,
        }).catch(() => null);
      }
      let match;
      if (frameId != null || allFrames) {
        match = await execLightFrames(params.tabId, pageLocateFunc, [target, 'locate', false, params.locator || null], {
          world: 'MAIN',
          frameId,
          allFrames,
        });
      } else {
        match = await execLight(params.tabId, pageLocateFunc, [target, 'locate', false, params.locator || null], 'MAIN');
      }
      if (match && match.frameId != null && match.frameId !== 0) {
        const off = await execLight(params.tabId, pageGetIframeOffsetFunc, [match.frameUrl || null, true], 'ISOLATED').catch(() => null);
        if (off && off.matched) {
          match = {
            ...match,
            cx: match.cx + off.offX,
            cy: match.cy + off.offY,
            frameOffset: { left: off.offX, top: off.offY },
            ...(match.rect
              ? {
                  rect: {
                    ...match.rect,
                    x: match.rect.x + off.offX,
                    y: match.rect.y + off.offY,
                    ...(match.rect.cx != null ? { cx: match.rect.cx + off.offX } : {}),
                    ...(match.rect.cy != null ? { cy: match.rect.cy + off.offY } : {}),
                  },
                }
              : {}),
          };
        }
      }
      return match;
    }

    case 'dom.locateText': {
      const autoWaitMs = params.autoWaitMs != null ? Math.max(0, Math.min(30000, Number(params.autoWaitMs))) : 1000;
      const allFrames = params.allFrames !== false;
      const frameId = params.frameId ?? null;
      const probeOnce = async () => {
        if (frameId != null) {
          const r = await execLightFrame(params.tabId, frameId, pageLocateTextFunc, [params.text, !!params.exact], 'MAIN');
          if (r && Number(frameId) !== 0) {
            return { ...r, frameId: Number(frameId), inFrame: true };
          }
          return r;
        }
        if (allFrames) {
          return await execLightFrames(params.tabId, pageLocateTextFunc, [params.text, !!params.exact], {
            world: 'MAIN',
            frameId: null,
            allFrames: true,
          });
        }
        return await execLight(params.tabId, pageLocateTextFunc, [params.text, !!params.exact], 'MAIN');
      };

      let match = await probeOnce();
      if (!match && autoWaitMs > 0) {
        const deadline = Date.now() + autoWaitMs;
        while (Date.now() < deadline) {
          await sleep(80);
          match = await probeOnce();
          if (match) break;
        }
      }
      if (match && match.frameId != null && match.frameId !== 0) {
        const off = await execLight(params.tabId, pageGetIframeOffsetFunc, [match.frameUrl || null, true], 'ISOLATED').catch(() => null);
        if (off && off.matched) {
          match = {
            ...match,
            cx: match.cx + off.offX,
            cy: match.cy + off.offY,
            frameOffset: { left: off.offX, top: off.offY },
            ...(match.rect
              ? {
                  rect: {
                    ...match.rect,
                    x: match.rect.x + off.offX,
                    y: match.rect.y + off.offY,
                    ...(match.rect.cx != null ? { cx: match.rect.cx + off.offX } : {}),
                    ...(match.rect.cy != null ? { cy: match.rect.cy + off.offY } : {}),
                  },
                }
              : {}),
          };
        }
      }
      return match;
    }

    case 'dom.wait': {
      const totalTimeoutMs = parseBoundedInt(params.timeoutMs, {
        defaultVal: 15000,
        min: 100,
        max: 120000,
        strict: true,
        name: 'timeoutMs',
      });
      const startTs = Date.now();
      const deadline = startTs + totalTimeoutMs;
      const baseSpec = {
        selector: params.selector || null,
        shadowPath: params.shadowPath || null,
        locator: params.locator || null,
        hidden: !!params.hidden,
        text: params.text || null,
        url: params.url || null,
        anyOf: Array.isArray(params.anyOf) ? params.anyOf.slice(0, 10) : null,
      };
      const isTransientNavErr = (err) => {
        const m = String((err && err.message) || err || '');
        return /Frame with ID \d+ was removed|Cannot access contents|Receiving end does not exist|tab was navigated|back\/forward cache|Execution context was destroyed|The frame was removed|__dom_wait_slice_timeout__/i.test(
          m,
        );
      };
      const anyOfDefault = baseSpec.anyOf && baseSpec.anyOf.length ? { value: false, matchedIndex: -1 } : { value: false };
      let totalTries = 0;
      let lastRes = null;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            ...anyOfDefault,
            ...(lastRes && typeof lastRes === 'object' ? lastRes : {}),
            ok: false,
            timedOut: true,
            ms: Date.now() - startTs,
            ...(totalTries ? { tries: totalTries } : {}),
          };
        }
        // 分片执行避免导航/重载切帧瞬间 executeScript 永久挂起
        const sliceMs = Math.min(remaining, 800);
        try {
          let guardTimer = null;
          const res = await Promise.race([
            execLight(params.tabId, pageWaitFunc, [{ ...baseSpec, timeoutMs: sliceMs }], 'ISOLATED'),
            new Promise((_, reject) => {
              guardTimer = setTimeout(() => reject(new Error('__dom_wait_slice_timeout__')), sliceMs + 600);
            }),
          ]).finally(() => {
            if (guardTimer) clearTimeout(guardTimer);
          });
          if (res && typeof res === 'object') {
            totalTries += Number(res.tries || 1);
            lastRes = res;
            if (res.ok === true) {
              return { ...res, ms: Date.now() - startTs, tries: totalTries };
            }
            if (Date.now() >= deadline) {
              return { ...anyOfDefault, ...res, ok: false, ms: Date.now() - startTs, tries: totalTries };
            }
            await sleep(Math.min(80, Math.max(10, deadline - Date.now())));
            continue;
          }
          // 导航切帧瞬间 executeScript 可能返回 null，预算内短暂等待重试
          if (Date.now() >= deadline) {
            return { ...anyOfDefault, ok: false, timedOut: true, ms: Date.now() - startTs };
          }
          await sleep(100);
        } catch (err) {
          if (err && String(err.message) === '__dom_wait_slice_timeout__') {
            if (Date.now() >= deadline) {
              return {
                ...anyOfDefault,
                ...(lastRes && typeof lastRes === 'object' ? lastRes : {}),
                ok: false,
                timedOut: true,
                ms: Date.now() - startTs,
                ...(totalTries ? { tries: totalTries } : {}),
              };
            }
            await sleep(100);
            continue;
          }
          if (!isTransientNavErr(err) || Date.now() >= deadline) throw err;
          await sleep(100);
        }
      }
    }

    case 'page.fetch': {
      const rawUrl = String(params.url || '').trim();
      if (!rawUrl || /[\x00-\x1f\x7f]/.test(rawUrl)) {
        throw new Error('BAD_REQUEST: page.fetch url 不能为空或包含控制字符');
      }
      if (/^https?:\/\//i.test(rawUrl)) {
        try {
          new URL(rawUrl);
        } catch {
          throw new Error(`BAD_REQUEST: page.fetch URL 格式非法: ${rawUrl}`);
        }
      } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) || rawUrl.includes('://')) {
        throw new Error(`UNSUPPORTED_URL_SCHEME: page.fetch 仅支持 http/https 或相对路径 URL（拒绝: ${rawUrl.slice(0, 80)}）`);
      }
      const maxChars = parseBoundedInt(params.maxChars, {
        defaultVal: 8000,
        min: 1,
        max: 16_000_000,
        nonPositiveAsDefault: true,
        strict: true,
        name: 'maxChars',
      });
      const r = await execLight(
        params.tabId,
        pageFetchFunc,
        [rawUrl, params.method || 'GET', params.headers || null, params.body ?? null, maxChars],
        'MAIN',
      );
      if (!r) throw new Error('page.fetch 执行失败（网络请求被拦截或页面拒绝执行）');
      if (r.__execError) throw new Error(`page.fetch failed (${r.name || 'Error'}): ${r.message || 'unknown error'}`);
      return r;
    }

    case 'storage.get':
      return await execLight(
        params.tabId,
        pageStorageGetFunc,
        [params.area || 'local', params.key ?? null, !!params.includeValues, parseBoundedInt(params.maxKeys, { defaultVal: 100, min: 0, max: 1000, zeroAsDefault: true, name: 'maxKeys' })],
        'MAIN',
      );

    case 'storage.set': {
      const r = await execLight(
        params.tabId,
        pageStorageSetFunc,
        [params.area || 'local', params.key, params.value ?? null],
        'MAIN',
      );
      if (!r) throw new Error('QUOTA_EXCEEDED: storage.set 执行失败（可能超出存储配额或受限页面）');
      if (r.__execError) {
        const full = `${r.name || ''} ${r.message || ''}`;
        if (/quota|exceed/i.test(full)) {
          throw new Error(`QUOTA_EXCEEDED: ${r.message || r.name || 'storage quota exceeded'}`);
        }
        throw new Error(`storage.set failed (${r.name || 'Error'}): ${r.message || 'unknown error'}`);
      }
      return r;
    }

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
