// src/network.js — 零黄条页面级 Fetch/XHR 轻嗅探（v1.8.0，不挂 chrome.debugger，零 chrome.* 顶层调用）

import { execLight, safeMatches, parseBoundedInt } from './utils.js';
import { ensureTabAwake } from './tabs.js';

export const LIGHT_NET_METHODS = new Set([
  'net.lightStart',
  'net.lightStop',
  'net.lightList',
]);

export function pageLightNetInstallFunc(opts) {
  const rawMax = Number(opts.max);
  const rawBody = Number(opts.maxBodyChars);
  const rawTotal = Number(opts.maxTotalChars);
  const max = Math.max(10, Math.min(500, Number.isFinite(rawMax) && rawMax > 0 ? Math.trunc(rawMax) : 200));
  const maxBodyChars = Math.max(200, Math.min(32000, Number.isFinite(rawBody) && rawBody > 0 ? Math.trunc(rawBody) : 4000));
  const maxTotalChars = Math.max(16384, Math.min(8000000, Number.isFinite(rawTotal) && rawTotal > 0 ? Math.trunc(rawTotal) : 2000000));
  const includeStatic = opts.includeStatic === true;
  const urlPattern = opts.filter ? String(opts.filter) : '';
  const staticRe = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|css|map)(?:\?|#|$)/i;

  const key = '__agentEdgeLightNet';
  let st = window[key];
  if (!st) {
    st = {
      enabled: false,
      fetchInstalled: false,
      xhrOpenInstalled: false,
      xhrSendInstalled: false,
      seq: 0,
      items: [],
      head: 0,
      max,
      maxBodyChars,
      maxTotalChars,
      totalChars: 0,
      evictedByBudget: 0,
      includeStatic,
      urlPattern,
      urlRegex: null,
      urlPatternLower: '',
      origFetchRaw: null,
      wrappedFetch: null,
      origXhrOpen: null,
      origXhrSend: null,
      wrappedXhrOpen: null,
      wrappedXhrSend: null,
    };
    window[key] = st;
  }

  st.max = max;
  st.maxBodyChars = maxBodyChars;
  st.maxTotalChars = maxTotalChars;
  st.includeStatic = includeStatic;
  st.urlPattern = urlPattern;
  st.urlPatternLower = urlPattern.toLowerCase();
  st.urlRegex = null;
  if (urlPattern) {
    try {
      st.urlRegex = new RegExp(urlPattern, 'i');
    } catch {
      st.urlRegex = null;
    }
  }
  if (opts.clear !== false) {
    st.items = [];
    st.head = 0;
    st.totalChars = 0;
    st.evictedByBudget = 0;
  }

  const estimateItemChars = (item) => {
    if (!item) return 0;
    return (
      (item.url ? item.url.length : 0) +
      (item.reqBody ? item.reqBody.length : 0) +
      (item.resBody ? item.resBody.length : 0) +
      (item.error ? item.error.length : 0) +
      128
    );
  };

  const enforceBudgets = () => {
    let head = st.head || 0;
    while (st.items.length - head > st.max) {
      const old = st.items[head];
      if (old) st.totalChars = Math.max(0, (st.totalChars || 0) - (old.__chars || estimateItemChars(old)));
      st.items[head] = undefined;
      head++;
    }
    while ((st.totalChars || 0) > st.maxTotalChars && st.items.length - head > 1) {
      const old = st.items[head];
      if (old) st.totalChars = Math.max(0, (st.totalChars || 0) - (old.__chars || estimateItemChars(old)));
      st.items[head] = undefined;
      head++;
      st.evictedByBudget = (st.evictedByBudget || 0) + 1;
    }
    if (head >= 64 && head * 2 >= st.items.length) {
      st.items = st.items.slice(head);
      head = 0;
    }
    st.head = head;
  };
  if (opts.clear === false) enforceBudgets();

  const pushItem = (item) => {
    const cost = estimateItemChars(item);
    Object.defineProperty(item, '__chars', { value: cost, writable: true, enumerable: false, configurable: true });
    st.items.push(item);
    st.totalChars = (st.totalChars || 0) + cost;
    enforceBudgets();
  };

  const updateItemBody = (item, field, value) => {
    item[field] = value;
    const prevCost = item.__chars || 0;
    const nextCost = estimateItemChars(item);
    item.__chars = nextCost;
    // 仅当条目仍在活动环形窗口内时累计预算，防止已淘汰条目的异步回调污染 totalChars
    const head = st.head || 0;
    let active = false;
    for (let i = st.items.length - 1; i >= head; i--) {
      if (st.items[i] === item) {
        active = true;
        break;
      }
    }
    if (active) {
      st.totalChars = Math.max(0, (st.totalChars || 0) + (nextCost - prevCost));
      enforceBudgets();
    }
  };

  const shouldCapture = (url) => {
    const s = String(url || '');
    if (!s) return false;
    if (!st.includeStatic && staticRe.test(s)) return false;
    if (st.urlPattern) {
      if (st.urlRegex) {
        if (!st.urlRegex.test(s)) return false;
      } else if (!s.toLowerCase().includes(st.urlPatternLower)) {
        return false;
      }
    }
    return true;
  };

  const previewBody = (body) => {
    if (body == null) return null;
    try {
      if (typeof body === 'string') return body.slice(0, st.maxBodyChars);
      if (body instanceof URLSearchParams) return body.toString().slice(0, st.maxBodyChars);
      if (body instanceof FormData) {
        const parts = [];
        for (const [k, v] of body.entries()) {
          parts.push(`${k}=${typeof v === 'string' ? v.slice(0, 120) : '[File]'}`);
          if (parts.length >= 30) break;
        }
        return parts.join('&').slice(0, st.maxBodyChars);
      }
      if (body instanceof Blob) return `[Blob size=${body.size} type=${body.type || ''}]`;
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        return `[Binary bytes=${body.byteLength}]`;
      }
      return String(body).slice(0, st.maxBodyChars);
    } catch {
      return '[Unreadable body]';
    }
  };

  const resolveUrl = (raw) => {
    try {
      return new URL(String(raw || ''), location.href).href;
    } catch {
      return String(raw || '');
    }
  };

  if (!st.fetchInstalled && typeof window.fetch === 'function' && window.fetch !== st.wrappedFetch) {
    const origFetchRaw = window.fetch;
    st.origFetchRaw = origFetchRaw;
    st.fetchInstalled = true;
    const wrappedFetch = function agentEdgeLightFetch(input, init) {
      if (!st.enabled) return origFetchRaw.apply(this, arguments);
      const rawUrl = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : String(input || '');
      const url = resolveUrl(rawUrl);
      if (!shouldCapture(url)) return origFetchRaw.apply(this, arguments);

      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const t0 = Date.now();
      const entry = {
        id: ++st.seq,
        kind: 'fetch',
        method,
        url,
        status: null,
        ok: null,
        durationMs: null,
        ts: t0,
        contentType: '',
        reqBody: init && init.body !== undefined ? previewBody(init.body) : null,
        resBody: null,
        error: null,
      };
      pushItem(entry);

      const p = origFetchRaw.apply(this, arguments);
      Promise.resolve(p).then(
        (res) => {
          entry.durationMs = Date.now() - t0;
          try {
            entry.status = res.status;
            entry.ok = res.ok;
            const ct = res.headers ? res.headers.get('content-type') || '' : '';
            entry.contentType = ct.slice(0, 120);
            const cl = Number(res.headers ? res.headers.get('content-length') || '' : '');
            const isSse = /text\/event-stream/i.test(ct);
            const tooLarge = Number.isFinite(cl) && cl > 2 * 1024 * 1024;
            if (!isSse && !tooLarge && (/json|text|xml|javascript|form-urlencoded/i.test(ct) || !ct)) {
              const cloned = res.clone();
              if (cloned.body && typeof cloned.body.getReader === 'function') {
                const reader = cloned.body.getReader();
                const decoder = new TextDecoder('utf-8', { fatal: false });
                const maxBytes = st.maxBodyChars * 4;
                let gotBytes = 0;
                let acc = '';
                (async () => {
                  try {
                    while (acc.length < st.maxBodyChars && gotBytes < maxBytes) {
                      const { done, value } = await reader.read();
                      if (done) break;
                      if (value) {
                        gotBytes += value.byteLength;
                        acc += decoder.decode(value, { stream: true });
                      }
                    }
                    acc += decoder.decode();
                    updateItemBody(entry, 'resBody', acc.slice(0, st.maxBodyChars));
                  } catch {
                    /* ignore stream read error */
                  } finally {
                    reader.cancel().catch(() => {});
                  }
                })();
              } else {
                cloned
                  .text()
                  .then((txt) => {
                    updateItemBody(entry, 'resBody', String(txt || '').slice(0, st.maxBodyChars));
                  })
                  .catch(() => {});
              }
            }
          } catch {
            /* opaque or cors response */
          }
        },
        (err) => {
          entry.durationMs = Date.now() - t0;
          entry.ok = false;
          entry.error = String((err && err.message) || err || 'fetch failed').slice(0, 240);
        },
      );
      return p;
    };
    st.wrappedFetch = wrappedFetch;
    window.fetch = wrappedFetch;
  }

  if (!st.xhrOpenInstalled && XMLHttpRequest.prototype.open !== st.wrappedXhrOpen) {
    const origXhrOpen = XMLHttpRequest.prototype.open;
    st.origXhrOpen = origXhrOpen;
    st.xhrOpenInstalled = true;
    const wrappedXhrOpen = function agentEdgeLightXhrOpen(method, url) {
      try {
        this.__aeLightMeta = {
          method: String(method || 'GET').toUpperCase(),
          url: resolveUrl(url),
        };
      } catch {
        /* ignore */
      }
      return origXhrOpen.apply(this, arguments);
    };
    st.wrappedXhrOpen = wrappedXhrOpen;
    XMLHttpRequest.prototype.open = wrappedXhrOpen;
  }

  if (!st.xhrSendInstalled && XMLHttpRequest.prototype.send !== st.wrappedXhrSend) {
    const origXhrSend = XMLHttpRequest.prototype.send;
    st.origXhrSend = origXhrSend;
    st.xhrSendInstalled = true;
    const wrappedXhrSend = function agentEdgeLightXhrSend(body) {
      if (st.enabled && this.__aeLightMeta && shouldCapture(this.__aeLightMeta.url)) {
        const meta = this.__aeLightMeta;
        const t0 = Date.now();
        const entry = {
          id: ++st.seq,
          kind: 'xhr',
          method: meta.method,
          url: meta.url,
          status: null,
          ok: null,
          durationMs: null,
          ts: t0,
          contentType: '',
          reqBody: previewBody(body),
          resBody: null,
          error: null,
        };
        pushItem(entry);
        const onDone = (errMsg = null) => {
          if (entry.durationMs != null) return;
          entry.durationMs = Date.now() - t0;
          try {
            entry.status = this.status;
            entry.ok = this.status >= 200 && this.status < 400;
            entry.contentType = String(this.getResponseHeader('content-type') || '').slice(0, 120);
            if (!errMsg && (!this.responseType || this.responseType === 'text' || this.responseType === 'json')) {
              const raw = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
              if (raw != null) updateItemBody(entry, 'resBody', String(raw).slice(0, st.maxBodyChars));
            }
          } catch {
            /* ignore */
          }
          if (errMsg) {
            entry.ok = false;
            entry.error = errMsg;
          }
        };
        this.addEventListener('load', () => onDone(null), { once: true });
        this.addEventListener('error', () => onDone('xhr error'), { once: true });
        this.addEventListener('timeout', () => onDone('xhr timeout'), { once: true });
        this.addEventListener('abort', () => onDone('xhr abort'), { once: true });
      }
      return origXhrSend.apply(this, arguments);
    };
    st.wrappedXhrSend = wrappedXhrSend;
    XMLHttpRequest.prototype.send = wrappedXhrSend;
  }

  st.enabled = true;
  return {
    capturing: true,
    zeroYellowBar: true,
    max: st.max,
    maxBodyChars: st.maxBodyChars,
    maxTotalChars: st.maxTotalChars,
    includeStatic: st.includeStatic,
  };
}

function pageLightNetStopFunc(opts) {
  const st = window.__agentEdgeLightNet;
  if (!st) return { capturing: false, zeroYellowBar: true, count: 0 };
  st.enabled = false;
  try {
    if (st.fetchInstalled && st.origFetchRaw && window.fetch === st.wrappedFetch) {
      window.fetch = st.origFetchRaw;
      st.fetchInstalled = false;
      st.wrappedFetch = null;
      st.origFetchRaw = null;
    }
    if (st.xhrOpenInstalled && st.origXhrOpen && XMLHttpRequest.prototype.open === st.wrappedXhrOpen) {
      XMLHttpRequest.prototype.open = st.origXhrOpen;
      st.xhrOpenInstalled = false;
      st.wrappedXhrOpen = null;
      st.origXhrOpen = null;
    }
    if (st.xhrSendInstalled && st.origXhrSend && XMLHttpRequest.prototype.send === st.wrappedXhrSend) {
      XMLHttpRequest.prototype.send = st.origXhrSend;
      st.xhrSendInstalled = false;
      st.wrappedXhrSend = null;
      st.origXhrSend = null;
    }
  } catch {
    /* keep individual flags accurate */
  }
  const count = Array.isArray(st.items) ? Math.max(0, st.items.length - (st.head || 0)) : 0;
  if (opts && opts.clear === true) {
    st.items = [];
    st.head = 0;
    st.totalChars = 0;
    st.evictedByBudget = 0;
  }
  return { capturing: false, zeroYellowBar: true, count };
}

export function pageLightNetReadFunc(opts) {
  const st = window.__agentEdgeLightNet;
  if (!st) return { capturing: false, zeroYellowBar: true, count: 0, items: [], totalChars: 0, maxTotalChars: 2000000, evictedByBudget: 0 };
  const head = st.head || 0;
  const raw = Array.isArray(st.items) ? st.items.slice(head) : [];
  const totalChars = st.totalChars || 0;
  const maxTotalChars = st.maxTotalChars || 2000000;
  const evictedByBudget = st.evictedByBudget || 0;
  if (opts && opts.clear === true) {
    st.items = [];
    st.head = 0;
    st.totalChars = 0;
    st.evictedByBudget = 0;
  }
  return { capturing: !!st.enabled, zeroYellowBar: true, items: raw, totalChars, maxTotalChars, evictedByBudget };
}

export async function handleLightNetRpc(method, params) {
  const tabId = params.tabId;
  await ensureTabAwake(tabId, { wake: params.wake === true });

  switch (method) {
    case 'net.lightStart': {
      const max = parseBoundedInt(params.max, { defaultVal: 200, min: 10, max: 500, strict: true, name: 'max' });
      const maxBodyChars = parseBoundedInt(params.maxBodyChars, {
        defaultVal: 4000,
        min: 200,
        max: 32000,
        strict: true,
        name: 'maxBodyChars',
      });
      const maxTotalChars = parseBoundedInt(params.maxTotalChars, {
        defaultVal: 2000000,
        min: 16384,
        max: 8000000,
        strict: true,
        name: 'maxTotalChars',
      });
      const r = await execLight(
        tabId,
        pageLightNetInstallFunc,
        [
          {
            max,
            maxBodyChars,
            maxTotalChars,
            includeStatic: params.includeStatic === true,
            filter: params.filter || '',
            clear: params.clear !== false,
          },
        ],
        'MAIN',
      );
      return {
        tabId,
        ...(r || { capturing: true, zeroYellowBar: true, max, maxBodyChars, maxTotalChars, includeStatic: params.includeStatic === true }),
      };
    }

    case 'net.lightStop': {
      const r = await execLight(tabId, pageLightNetStopFunc, [{ clear: params.clear === true }], 'MAIN');
      return { tabId, ...(r || { capturing: false, zeroYellowBar: true, count: 0 }) };
    }

    case 'net.lightList': {
      const r = (await execLight(tabId, pageLightNetReadFunc, [{ clear: params.clear === true }], 'MAIN')) || {
        capturing: false,
        zeroYellowBar: true,
        items: [],
      };
      let items = Array.isArray(r.items) ? r.items : [];
      if (params.filter) {
        items = items.filter((x) => safeMatches(x.url, params.filter));
      }
      if (params.method) {
        const m = String(params.method).toUpperCase();
        items = items.filter((x) => String(x.method || '').toUpperCase() === m);
      }
      if (params.kind) {
        const k = String(params.kind).toLowerCase();
        items = items.filter((x) => String(x.kind || '').toLowerCase() === k);
      }
      const limit = parseBoundedInt(params.limit, { defaultVal: 100, min: 1, max: 500, zeroAsDefault: true, name: 'limit' });
      const sliced = items.slice(-limit).map((it) =>
        params.includeBodies === false
          ? {
              id: it.id,
              kind: it.kind,
              method: it.method,
              url: it.url,
              status: it.status,
              ok: it.ok,
              durationMs: it.durationMs,
              ts: it.ts,
              contentType: it.contentType,
              ...(it.error ? { error: it.error } : {}),
            }
          : it,
      );
      return {
        tabId,
        capturing: !!r.capturing,
        zeroYellowBar: true,
        count: sliced.length,
        totalMatched: items.length,
        totalChars: r.totalChars || 0,
        maxTotalChars: r.maxTotalChars || 2000000,
        evictedByBudget: r.evictedByBudget || 0,
        items: sliced,
      };
    }

    default:
      throw new Error(`unknown light network method: ${method}`);
  }
}
