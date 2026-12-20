// src/cdp.js — chrome.debugger 会话管理、Network/Console/Dialog 捕获与 CDP RPC（零 chrome.* 顶层调用）

import {
  attached,
  attaching,
  getTabGeneration,
  enabledDomains,
  enablingDomains,
  netState,
  mockState,
  consoleState,
  dialogState,
  dialogWaiters,
  focusEmulationRefCount,
  clearTabState,
} from './state.js';
import { safeMatches, compileUrlPattern, utf8ToBase64, parseBoundedInt } from './utils.js';

export const CDP_METHODS = new Set([
  'tab.attach',
  'tab.detach',
  'tab.detachAll',
  'cdp',
  'eval',
  'nav',
  'page.pdf',
  'cookies.get',
  'net.start',
  'net.stop',
  'net.list',
  'net.body',
  'mock.add',
  'mock.list',
  'mock.clear',
  'console.start',
  'console.stop',
  'console.list',
  'dialog.config',
  'dialog.status',
  'dialog.handle',
]);

export async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  if (attaching.has(tabId)) return await attaching.get(tabId);

  const gen = getTabGeneration(tabId);
  const p = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      if (getTabGeneration(tabId) !== gen) {
        // 附着期间收到 detach/关闭事件，立即回滚避免脏状态
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error(`Tab ${tabId} debugger detached during attach`);
      }
      attached.add(tabId);
      const curEmu = focusEmulationRefCount.get(tabId);
      if (curEmu && curEmu.gen !== gen) focusEmulationRefCount.delete(tabId);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/already attached/i.test(msg)) {
        try {
          // Chromium 无论 DevTools 占用还是本扩展 SW 休眠重启后重附都会抛 "Another debugger is already attached"，
          // 用轻量只读探针确认当前扩展是否真正持有该调试会话
          await chrome.debugger.sendCommand({ tabId }, 'Browser.getVersion', {});
          if (getTabGeneration(tabId) !== gen) {
            throw new Error(`Tab ${tabId} debugger detached during attach`);
          }
          attached.add(tabId);
          const curEmu = focusEmulationRefCount.get(tabId);
          if (curEmu && curEmu.gen !== gen) focusEmulationRefCount.delete(tabId);
          return;
        } catch (probeErr) {
          const pMsg = String((probeErr && probeErr.message) || probeErr);
          if (/detached during attach/i.test(pMsg)) throw probeErr;
          throw new Error(`Tab ${tabId} 已被其他调试器占用（例如已打开 DevTools），请先关闭 DevTools 后重试`);
        }
      }
      throw e;
    } finally {
      if (attaching.get(tabId) === p) attaching.delete(tabId);
    }
  })();

  attaching.set(tabId, p);
  return await p;
}

export async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/not attached|detached|target closed/i.test(msg)) {
      clearTabState(tabId, { keepRefs: true });
    }
    throw e;
  }
}

export async function ensureDomain(tabId, domain, enableParams = {}, { forceReenable = false } = {}) {
  await ensureAttached(tabId);
  const gen = getTabGeneration(tabId);
  let set = enabledDomains.get(tabId);
  if (!set) {
    set = new Set();
    enabledDomains.set(tabId, set);
  }
  if (!forceReenable && set.has(domain)) return;

  const key = `${tabId}:${domain}`;
  if (!forceReenable && enablingDomains.has(key)) return await enablingDomains.get(key);

  const p = (async () => {
    try {
      let cur = enabledDomains.get(tabId);
      if (!forceReenable && cur && cur.has(domain)) return;
      try {
        await chrome.debugger.sendCommand({ tabId }, `${domain}.enable`, enableParams);
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/not attached|detached|target closed/i.test(msg)) {
          clearTabState(tabId, { keepRefs: true });
        }
        throw e;
      }
      if (getTabGeneration(tabId) !== gen) {
        throw new Error(`Tab ${tabId} debugger detached during ${domain}.enable`);
      }
      cur = enabledDomains.get(tabId);
      if (!cur) {
        cur = new Set();
        enabledDomains.set(tabId, cur);
      }
      cur.add(domain);
    } finally {
      if (enablingDomains.get(key) === p) enablingDomains.delete(key);
    }
  })();

  enablingDomains.set(key, p);
  return await p;
}

export async function detachAllTabs() {
  const targets = await chrome.debugger.getTargets();
  const ids = new Set(attached);
  for (const t of targets) {
    if (t.attached && t.tabId != null) ids.add(t.tabId);
  }
  const detached = [];
  for (const tabId of ids) {
    try {
      await chrome.debugger.detach({ tabId });
      detached.push(tabId);
    } catch {
      /* already detached */
    }
    clearTabState(tabId, { keepRefs: true });
  }
  return { detached, count: detached.length };
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'set-cookie' || lk === 'cookie' || lk === 'authorization') {
      out[k] = '[redacted]';
    } else {
      out[k] = String(v).slice(0, 200);
    }
  }
  return out;
}

function formatRemoteObject(arg) {
  if (!arg || typeof arg !== 'object') return String(arg);
  if ('value' in arg) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.unserializableValue) return arg.unserializableValue;
  if (arg.description) return arg.description;
  return `[${arg.type || 'object'}]`;
}

export function registerDebuggerListeners() {
  if (!chrome?.debugger) return;

  if (chrome.debugger.onEvent && chrome.debugger.onEvent.addListener) {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source && source.tabId;
      if (tabId == null) return;

      // 1) 网络抓包缓冲
      const ns = netState.get(tabId);
      if (ns && ns.enabled) {
        if (method === 'Network.requestWillBeSent') {
          const entry = {
            requestId: params.requestId,
            url: params.request?.url || '',
            method: params.request?.method || 'GET',
            type: params.type || 'Other',
            ts: Date.now(),
            status: null,
            statusText: '',
            mimeType: '',
            failed: false,
          };
          ns.byId.set(entry.requestId, entry);
          ns.items.push(entry);
          let head = ns.head || 0;
          while (ns.items.length - head > ns.max) {
            const old = ns.items[head];
            ns.items[head] = undefined;
            head++;
            // 仅当 byId 仍指向被淘汰对象时删除，避免重定向复用同 requestId 时误删新条目
            if (old && ns.byId.get(old.requestId) === old) ns.byId.delete(old.requestId);
          }
          if (head >= ns.max && head * 2 >= ns.items.length) {
            ns.items = ns.items.slice(head);
            head = 0;
          }
          ns.head = head;
        } else if (method === 'Network.responseReceived') {
          const entry = ns.byId.get(params.requestId);
          if (entry && params.response) {
            entry.status = params.response.status;
            entry.statusText = params.response.statusText || '';
            entry.mimeType = params.response.mimeType || '';
            entry.headers = sanitizeHeaders(params.response.headers);
          }
        } else if (method === 'Network.loadingFailed') {
          const entry = ns.byId.get(params.requestId);
          if (entry) {
            entry.failed = true;
            entry.errorText = params.errorText || 'failed';
          }
        }
      }

      // 2) Console / 异常缓冲（O(1) 游标淘汰，避免高频日志下 Array.shift() 退化为 O(N²)）
      const cs = consoleState.get(tabId);
      if (cs && cs.enabled) {
        if (method === 'Runtime.consoleAPICalled') {
          const text = (params.args || []).map(formatRemoteObject).join(' ').slice(0, 1000);
          cs.items.push({ kind: 'console', level: params.type || 'log', text, ts: Date.now() });
          let head = cs.head || 0;
          while (cs.items.length - head > cs.max) {
            cs.items[head] = undefined;
            head++;
          }
          if (head >= cs.max && head * 2 >= cs.items.length) {
            cs.items = cs.items.slice(head);
            head = 0;
          }
          cs.head = head;
        } else if (method === 'Runtime.exceptionThrown') {
          const det = params.exceptionDetails || {};
          const msg = det.exception?.description || det.text || 'uncaught exception';
          cs.items.push({ kind: 'exception', level: 'error', text: String(msg).slice(0, 1000), ts: Date.now() });
          let head = cs.head || 0;
          while (cs.items.length - head > cs.max) {
            cs.items[head] = undefined;
            head++;
          }
          if (head >= cs.max && head * 2 >= cs.items.length) {
            cs.items = cs.items.slice(head);
            head = 0;
          }
          cs.head = head;
        }
      }

      // 3) 原生弹窗拦截
      if (method === 'Page.javascriptDialogOpening') {
        let ds = dialogState.get(tabId);
        if (!ds) {
          ds = { autoMode: null, promptText: '', pending: null, history: [] };
          dialogState.set(tabId, ds);
        }
        const info = {
          type: params.type || 'alert',
          message: params.message || '',
          defaultPrompt: params.defaultPrompt || '',
          url: params.url || '',
          ts: Date.now(),
        };
        ds.pending = info;
        ds.history.push(info);
        if (ds.history.length > 50) ds.history.shift();
        const waiters = dialogWaiters.get(tabId);
        if (waiters && waiters.size) {
          for (const notify of [...waiters]) {
            try {
              notify(info);
            } catch {
              /* ignore */
            }
          }
        }
        if (ds.autoMode === 'accept' || ds.autoMode === 'dismiss') {
          const accept = ds.autoMode === 'accept';
          chrome.debugger
            .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
              accept,
              ...(accept && info.type === 'prompt' ? { promptText: ds.promptText || info.defaultPrompt || '' } : {}),
            })
            .then(() => {
              if (ds.pending === info) ds.pending = null;
            })
            .catch(() => {});
        }
      } else if (method === 'Page.javascriptDialogClosed') {
        const ds = dialogState.get(tabId);
        if (ds) ds.pending = null;
      }

      // 4) CDP Fetch 请求拦截与 Mock（任意分支失败强制回退 continueRequest，绝不挂死标签页）
      if (method === 'Fetch.requestPaused') {
        const requestId = params.requestId;
        const fallbackContinue = () =>
          chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId }).catch(() => {});
        try {
          const reqUrl = params.request?.url || '';
          const reqMethod = String(params.request?.method || 'GET').toUpperCase();
          const ms = mockState.get(tabId);
          let matched = null;
          if (ms && ms.enabled && Array.isArray(ms.rules)) {
            for (const rule of ms.rules) {
              if (rule.method && rule.method !== reqMethod) continue;
              const hit = rule.compiledRe ? rule.compiledRe.test(reqUrl) : safeMatches(reqUrl, rule.urlPattern);
              if (!hit) continue;
              matched = rule;
              break;
            }
          }
          if (!matched) {
            fallbackContinue();
          } else {
            matched.hits = (matched.hits || 0) + 1;
            if (matched.action === 'fail') {
              chrome.debugger
                .sendCommand({ tabId }, 'Fetch.failRequest', {
                  requestId,
                  errorReason: matched.errorReason || 'BlockedByClient',
                })
                .catch(fallbackContinue);
            } else if (matched.action === 'continue') {
              const hasReqHeaders = !!(matched.requestHeaders && Object.keys(matched.requestHeaders).length > 0);
              let headers;
              if (hasReqHeaders) {
                const headerMap = new Map();
                for (const [name, value] of Object.entries(params.request?.headers || {})) {
                  headerMap.set(name.toLowerCase(), { name, value: String(value) });
                }
                for (const [name, value] of Object.entries(matched.requestHeaders)) {
                  headerMap.set(name.toLowerCase(), { name, value: String(value) });
                }
                headers = [...headerMap.values()];
              }
              chrome.debugger
                .sendCommand({ tabId }, 'Fetch.continueRequest', {
                  requestId,
                  ...(headers ? { headers } : {}),
                  ...(matched.overrideUrl ? { url: matched.overrideUrl } : {}),
                  ...(matched.overrideMethod ? { method: matched.overrideMethod } : {}),
                })
                .catch(fallbackContinue);
            } else {
              const responseHeaders =
                matched._responseHeaders ||
                Object.entries(matched.headers || {}).map(([name, value]) => ({
                  name,
                  value: String(value),
                }));
              const responseCode = matched._responseCode ?? (Number.isInteger(Number(matched.status)) && Number(matched.status) >= 100 && Number(matched.status) <= 599 ? Number(matched.status) : 200);
              const bodyB64 = matched._bodyB64 ?? (matched.isBase64 ? String(matched.body || '') : utf8ToBase64(matched.body ?? ''));
              chrome.debugger
                .sendCommand({ tabId }, 'Fetch.fulfillRequest', {
                  requestId,
                  responseCode,
                  responseHeaders,
                  body: bodyB64,
                })
                .catch(fallbackContinue);
            }
          }
        } catch {
          fallbackContinue();
        }
      }
    });
  }

  if (chrome.debugger.onDetach && chrome.debugger.onDetach.addListener) {
    chrome.debugger.onDetach.addListener((source) => {
      if (source && source.tabId != null) clearTabState(source.tabId, { keepRefs: true });
    });
  }
}

export async function handleCdpRpc(method, params) {
  switch (method) {
    case 'tab.attach':
      await ensureAttached(params.tabId);
      return { attached: true, tabId: params.tabId };

    case 'tab.detach':
      try {
        await chrome.debugger.detach({ tabId: params.tabId });
      } catch {
        /* already gone */
      }
      clearTabState(params.tabId, { keepRefs: true });
      return { attached: false, tabId: params.tabId };

    case 'tab.detachAll':
      return await detachAllTabs();

    case 'cdp':
      return await cdp(params.tabId, params.method, params.params || {});

    case 'eval': {
      const r = await cdp(params.tabId, 'Runtime.evaluate', {
        expression: params.expression,
        returnByValue: true,
        awaitPromise: params.awaitPromise !== false,
        userGesture: params.userGesture !== false,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval threw');
      }
      return r.result?.value !== undefined ? r.result.value : (r.result?.description ?? null);
    }

    case 'nav': {
      const rawUrl = String(params.url || '').trim();
      if (!rawUrl) throw new Error('BAD_REQUEST: nav 需要提供非空 url');
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new Error(`BAD_REQUEST: nav url 非法: ${rawUrl}`);
      }
      const proto = parsedUrl.protocol.toLowerCase();
      if (proto === 'javascript:' || proto === 'vbscript:' || proto === 'file:') {
        throw new Error(`UNSUPPORTED_URL_SCHEME: nav 禁止导航至危险协议 (${proto})`);
      }
      await ensureDomain(params.tabId, 'Page');
      const navRes = await cdp(params.tabId, 'Page.navigate', { url: rawUrl });
      if (navRes && navRes.errorText) {
        throw new Error(`NAVIGATION_ERROR: 导航失败 (${navRes.errorText})`);
      }
      return navRes;
    }

    case 'page.pdf': {
      await ensureDomain(params.tabId, 'Page');
      const r = await cdp(params.tabId, 'Page.printToPDF', {
        landscape: !!params.landscape,
        printBackground: params.printBackground !== false,
        ...(params.pageRanges ? { pageRanges: String(params.pageRanges) } : {}),
        ...(params.scale ? { scale: Number(params.scale) } : {}),
      });
      return { data: r.data };
    }

    case 'cookies.get': {
      await ensureDomain(params.tabId, 'Network');
      let cookies;
      if (params.all === true) {
        const r = await cdp(params.tabId, 'Network.getAllCookies', {});
        cookies = r.cookies || [];
      } else {
        let urls;
        if (params.url) {
          urls = [params.url];
        } else {
          const tab = await chrome.tabs.get(params.tabId);
          if (tab && tab.url && /^https?:/i.test(tab.url)) urls = [tab.url];
        }
        const r = urls
          ? await cdp(params.tabId, 'Network.getCookies', { urls })
          : await cdp(params.tabId, 'Network.getAllCookies', {});
        cookies = r.cookies || [];
      }
      if (params.domain) {
        const d = String(params.domain).toLowerCase();
        cookies = cookies.filter((c) => String(c.domain || '').toLowerCase().includes(d));
      }
      return cookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        expires: c.expires,
        session: c.session,
      }));
    }

    case 'net.start': {
      const max = parseBoundedInt(params.max, { defaultVal: 200, min: 10, max: 1000, strict: true, name: 'max' });
      await ensureDomain(
        params.tabId,
        'Network',
        {
          maxTotalBufferSize: 16 * 1024 * 1024,
          maxResourceBufferSize: 4 * 1024 * 1024,
        },
        { forceReenable: true },
      );
      netState.set(params.tabId, { enabled: true, max, items: [], head: 0, byId: new Map() });
      return { capturing: true, tabId: params.tabId, max };
    }

    case 'net.stop': {
      const ns = netState.get(params.tabId);
      if (ns) ns.enabled = false;
      const set = enabledDomains.get(params.tabId);
      if (set && set.has('Network')) {
        set.delete('Network');
        await cdp(params.tabId, 'Network.disable', {}).catch(() => {});
      }
      return { capturing: false, tabId: params.tabId };
    }

    case 'net.list': {
      const ns = netState.get(params.tabId);
      if (!ns) return { capturing: false, items: [] };
      let items = ns.head ? ns.items.slice(ns.head) : ns.items;
      if (params.filter) {
        items = items.filter((x) => safeMatches(x.url, params.filter));
      }
      if (params.type) {
        const tp = String(params.type).toLowerCase();
        items = items.filter((x) => String(x.type || '').toLowerCase() === tp);
      }
      if (params.clear) {
        const out = items.slice();
        ns.items = [];
        ns.head = 0;
        ns.byId.clear();
        return { capturing: ns.enabled, count: out.length, items: out };
      }
      const limit = parseBoundedInt(params.limit, { defaultVal: 100, min: 1, max: 1000, zeroAsDefault: true, name: 'limit' });
      return { capturing: ns.enabled, count: items.length, items: items.slice(-limit) };
    }

    case 'net.body': {
      const maxChars = parseBoundedInt(params.maxChars, {
        defaultVal: 16000,
        min: 1,
        max: 16_000_000,
        nonPositiveAsDefault: true,
        name: 'maxChars',
      });
      const r = await cdp(params.tabId, 'Network.getResponseBody', { requestId: params.requestId });
      const body = String(r.body || '');
      return {
        requestId: params.requestId,
        base64Encoded: !!r.base64Encoded,
        length: body.length,
        truncated: body.length > maxChars,
        body: body.slice(0, maxChars),
      };
    }

    case 'mock.add': {
      const urlPattern = String(params.urlPattern || params.pattern || '').trim();
      if (!urlPattern) throw new Error('INVALID_PATTERN: mock.add 需要提供 urlPattern');
      const compiled = compileUrlPattern(urlPattern, params.patternType || 'auto');
      await ensureDomain(params.tabId, 'Fetch', { patterns: [{ urlPattern: '*' }] });
      let ms = mockState.get(params.tabId);
      if (!ms) {
        ms = { enabled: true, nextRuleId: 1, rules: [] };
        mockState.set(params.tabId, ms);
      }
      if (ms.rules.length >= 100) {
        throw new Error('mock.add 规则数已达上限 (100)，请先清理旧规则');
      }
      ms.enabled = true;

      let action = String(params.mockAction || params.action || '').trim().toLowerCase();
      if (!action || !['fulfill', 'fail', 'continue'].includes(action)) {
        const hasRespHeaders = params.headers && typeof params.headers === 'object' && Object.keys(params.headers).length > 0;
        const hasContinueMods = !!(params.requestHeaders || params.overrideUrl || params.overrideMethod);
        if (params.block === true || params.errorReason) action = 'fail';
        else if (hasContinueMods && params.body === undefined && params.json === undefined && params.status === undefined && !hasRespHeaders) {
          action = 'continue';
        } else {
          action = 'fulfill';
        }
      }

      const headers = { ...(params.headers && typeof params.headers === 'object' ? params.headers : {}) };
      let body = params.body;
      let isBase64 = params.isBase64 === true;
      if (params.json !== undefined) {
        body = typeof params.json === 'string' ? params.json : JSON.stringify(params.json);
        isBase64 = false;
        const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
        if (!hasCt) headers['Content-Type'] = 'application/json; charset=utf-8';
      } else if (body === undefined && action === 'fulfill') {
        body = '';
      }

      let statusCode = 200;
      if (params.status !== undefined && params.status !== null && params.status !== '') {
        const sNum = Number(params.status);
        if (!Number.isInteger(sNum) || sNum < 100 || sNum > 599) {
          throw new Error(`BAD_REQUEST: mock.add status 必须是 100-599 的整数（收到 ${JSON.stringify(params.status)}）`);
        }
        statusCode = sNum;
      }

      const preEncodedHeaders = Object.entries(headers || {}).map(([name, value]) => ({
        name,
        value: String(value),
      }));
      const preEncodedBodyB64 = action === 'fulfill' ? (isBase64 ? String(body || '') : utf8ToBase64(body ?? '')) : '';
      const rule = {
        id: `m${ms.nextRuleId++}`,
        urlPattern,
        patternType: compiled.patternType,
        compiledRe: compiled.regex,
        method: params.method ? String(params.method).toUpperCase() : '',
        action,
        status: statusCode,
        headers,
        body,
        isBase64,
        _responseCode: statusCode,
        _responseHeaders: preEncodedHeaders,
        _bodyB64: preEncodedBodyB64,
        errorReason: params.errorReason ? String(params.errorReason) : 'BlockedByClient',
        requestHeaders: params.requestHeaders && typeof params.requestHeaders === 'object' ? { ...params.requestHeaders } : null,
        ...(params.overrideUrl ? { overrideUrl: String(params.overrideUrl) } : {}),
        ...(params.overrideMethod ? { overrideMethod: String(params.overrideMethod).toUpperCase() } : {}),
        hits: 0,
        createdAt: Date.now(),
      };
      ms.rules.push(rule);
      return {
        added: true,
        tabId: params.tabId,
        rule: {
          id: rule.id,
          urlPattern: rule.urlPattern,
          patternType: rule.patternType,
          method: rule.method || '*',
          action: rule.action,
          status: rule.action === 'fulfill' ? rule.status : undefined,
          errorReason: rule.action === 'fail' ? rule.errorReason : undefined,
          hits: rule.hits,
        },
        count: ms.rules.length,
      };
    }

    case 'mock.list': {
      const ms = mockState.get(params.tabId);
      if (!ms || !ms.rules.length) return { tabId: params.tabId, enabled: false, count: 0, rules: [] };
      return {
        tabId: params.tabId,
        enabled: !!ms.enabled,
        count: ms.rules.length,
        rules: ms.rules.map((r) => ({
          id: r.id,
          urlPattern: r.urlPattern,
          patternType: r.patternType || 'regex',
          method: r.method || '*',
          action: r.action,
          status: r.action === 'fulfill' ? r.status : undefined,
          errorReason: r.action === 'fail' ? r.errorReason : undefined,
          hits: r.hits || 0,
          ...(r.hits ? {} : { neverMatched: true }),
        })),
      };
    }

    case 'mock.clear': {
      const ms = mockState.get(params.tabId);
      const ruleId = params.ruleId ? String(params.ruleId).trim() : '';
      let removed = 0;
      if (ms) {
        if (ruleId) {
          const before = ms.rules.length;
          ms.rules = ms.rules.filter((r) => r.id !== ruleId);
          removed = before - ms.rules.length;
        } else {
          removed = ms.rules.length;
          ms.rules = [];
        }
        if (!ms.rules.length) {
          ms.enabled = false;
          mockState.delete(params.tabId);
          const set = enabledDomains.get(params.tabId);
          if (set && set.has('Fetch')) {
            set.delete('Fetch');
            await cdp(params.tabId, 'Fetch.disable', {}).catch(() => {});
          }
        }
      }
      return { tabId: params.tabId, cleared: true, removed, remaining: ms ? ms.rules.length : 0 };
    }

    case 'console.start': {
      const max = parseBoundedInt(params.max, { defaultVal: 200, min: 10, max: 1000, strict: true, name: 'max' });
      await ensureDomain(params.tabId, 'Runtime');
      consoleState.set(params.tabId, { enabled: true, max, items: [], head: 0 });
      return { capturing: true, tabId: params.tabId, max };
    }

    case 'console.stop': {
      const cs = consoleState.get(params.tabId);
      if (cs) cs.enabled = false;
      const set = enabledDomains.get(params.tabId);
      if (set && set.has('Runtime')) {
        set.delete('Runtime');
        await cdp(params.tabId, 'Runtime.disable', {}).catch(() => {});
      }
      return { capturing: false, tabId: params.tabId };
    }

    case 'console.list': {
      const cs = consoleState.get(params.tabId);
      if (!cs) return { capturing: false, items: [] };
      let items = cs.head ? cs.items.slice(cs.head) : cs.items;
      if (params.level) {
        const lv = String(params.level).toLowerCase();
        items = items.filter((x) => String(x.level || '').toLowerCase() === lv);
      }
      if (params.clear) {
        const out = items.slice();
        cs.items = [];
        cs.head = 0;
        return { capturing: cs.enabled, count: out.length, items: out };
      }
      const limit = parseBoundedInt(params.limit, { defaultVal: 100, min: 1, max: 1000, zeroAsDefault: true, name: 'limit' });
      return { capturing: cs.enabled, count: items.length, items: items.slice(-limit) };
    }

    case 'dialog.config': {
      await ensureDomain(params.tabId, 'Page');
      let ds = dialogState.get(params.tabId);
      if (!ds) {
        ds = { autoMode: null, promptText: '', pending: null, history: [] };
        dialogState.set(params.tabId, ds);
      }
      if (params.autoMode !== undefined) {
        ds.autoMode = params.autoMode === 'accept' || params.autoMode === 'dismiss' ? params.autoMode : null;
      }
      if (params.promptText !== undefined) ds.promptText = String(params.promptText || '');
      return { configured: true, autoMode: ds.autoMode, pending: ds.pending };
    }

    case 'dialog.status': {
      const ds = dialogState.get(params.tabId);
      return ds
        ? { autoMode: ds.autoMode, pending: ds.pending, history: ds.history }
        : { autoMode: null, pending: null, history: [] };
    }

    case 'dialog.handle': {
      await ensureDomain(params.tabId, 'Page');
      const accept = params.accept !== false;
      await cdp(params.tabId, 'Page.handleJavaScriptDialog', {
        accept,
        ...(accept && params.promptText !== undefined ? { promptText: String(params.promptText) } : {}),
      });
      const ds = dialogState.get(params.tabId);
      if (ds) ds.pending = null;
      return { handled: true, accept };
    }

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
