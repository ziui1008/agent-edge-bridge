// src/network.js — 零黄条页面级 Fetch/XHR 轻嗅探（v1.8.0，不挂 chrome.debugger，零 chrome.* 顶层调用）

import { execLight, safeMatches } from './utils.js';
import { ensureTabAwake } from './tabs.js';

export const LIGHT_NET_METHODS = new Set([
  'net.lightStart',
  'net.lightStop',
  'net.lightList',
]);

function pageLightNetInstallFunc(opts) {
  const max = Math.max(10, Math.min(500, Number(opts.max || 200)));
  const maxBodyChars = Math.max(200, Math.min(32000, Number(opts.maxBodyChars || 4000)));
  const includeStatic = opts.includeStatic === true;
  const urlPattern = opts.filter ? String(opts.filter) : '';
  const staticRe = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|css|map)(?:\?|#|$)/i;

  const key = '__agentEdgeLightNet';
  let st = window[key];
  if (!st) {
    st = {
      enabled: false,
      installed: false,
      seq: 0,
      items: [],
      max,
      maxBodyChars,
      includeStatic,
      urlPattern,
      origFetch: window.fetch ? window.fetch.bind(window) : null,
      origFetchRaw: window.fetch || null,
      origXhrOpen: XMLHttpRequest.prototype.open,
      origXhrSend: XMLHttpRequest.prototype.send,
    };
    window[key] = st;
  }

  st.max = max;
  st.maxBodyChars = maxBodyChars;
  st.includeStatic = includeStatic;
  st.urlPattern = urlPattern;
  if (opts.clear !== false) {
    st.items = [];
  }

  const shouldCapture = (url) => {
    const s = String(url || '');
    if (!s) return false;
    if (!st.includeStatic && staticRe.test(s)) return false;
    if (st.urlPattern) {
      try {
        if (!new RegExp(st.urlPattern, 'i').test(s)) return false;
      } catch {
        if (!s.toLowerCase().includes(st.urlPattern.toLowerCase())) return false;
      }
    }
    return true;
  };

  const pushItem = (item) => {
    st.items.push(item);
    while (st.items.length > st.max) st.items.shift();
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

  if (!st.installed) {
    st.installed = true;

    if (typeof st.origFetchRaw === 'function') {
      window.fetch = function agentEdgeLightFetch(input, init) {
        if (!st.enabled) return st.origFetchRaw.apply(this, arguments);
        const rawUrl = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : String(input || '');
        const url = resolveUrl(rawUrl);
        if (!shouldCapture(url)) return st.origFetchRaw.apply(this, arguments);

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

        const p = st.origFetchRaw.apply(this, arguments);
        Promise.resolve(p).then(
          (res) => {
            entry.durationMs = Date.now() - t0;
            try {
              entry.status = res.status;
              entry.ok = res.ok;
              const ct = res.headers ? res.headers.get('content-type') || '' : '';
              entry.contentType = ct.slice(0, 120);
              if (/json|text|xml|javascript|form-urlencoded/i.test(ct) || !ct) {
                res
                  .clone()
                  .text()
                  .then((txt) => {
                    entry.resBody = String(txt || '').slice(0, st.maxBodyChars);
                  })
                  .catch(() => {});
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
    }

    XMLHttpRequest.prototype.open = function agentEdgeLightXhrOpen(method, url) {
      try {
        this.__aeLightMeta = {
          method: String(method || 'GET').toUpperCase(),
          url: resolveUrl(url),
        };
      } catch {
        /* ignore */
      }
      return st.origXhrOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function agentEdgeLightXhrSend(body) {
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
              if (raw != null) entry.resBody = String(raw).slice(0, st.maxBodyChars);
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
      return st.origXhrSend.apply(this, arguments);
    };
  }

  st.enabled = true;
  return { capturing: true, zeroYellowBar: true, max: st.max, maxBodyChars: st.maxBodyChars, includeStatic: st.includeStatic };
}

function pageLightNetStopFunc(opts) {
  const st = window.__agentEdgeLightNet;
  if (!st) return { capturing: false, zeroYellowBar: true, count: 0 };
  st.enabled = false;
  if (st.installed) {
    try {
      if (st.origFetchRaw) window.fetch = st.origFetchRaw;
      if (st.origXhrOpen) XMLHttpRequest.prototype.open = st.origXhrOpen;
      if (st.origXhrSend) XMLHttpRequest.prototype.send = st.origXhrSend;
    } catch {
      /* ignore */
    }
    st.installed = false;
  }
  const count = Array.isArray(st.items) ? st.items.length : 0;
  if (opts && opts.clear === true) st.items = [];
  return { capturing: false, zeroYellowBar: true, count };
}

function pageLightNetReadFunc(opts) {
  const st = window.__agentEdgeLightNet;
  if (!st) return { capturing: false, zeroYellowBar: true, count: 0, items: [] };
  const raw = Array.isArray(st.items) ? st.items.slice() : [];
  if (opts && opts.clear === true) st.items = [];
  return { capturing: !!st.enabled, zeroYellowBar: true, items: raw };
}

export async function handleLightNetRpc(method, params) {
  const tabId = params.tabId;
  await ensureTabAwake(tabId, { wake: params.wake === true });

  switch (method) {
    case 'net.lightStart': {
      const r = await execLight(
        tabId,
        pageLightNetInstallFunc,
        [
          {
            max: params.max || 200,
            maxBodyChars: params.maxBodyChars || 4000,
            includeStatic: params.includeStatic === true,
            filter: params.filter || '',
            clear: params.clear !== false,
          },
        ],
        'MAIN',
      );
      return { tabId, ...(r || { capturing: true, zeroYellowBar: true }) };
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
      const limit = Math.max(1, Math.min(500, Number(params.limit || 100)));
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
        items: sliced,
      };
    }

    default:
      throw new Error(`unknown light network method: ${method}`);
  }
}
