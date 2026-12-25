#!/usr/bin/env node
// ctl.mjs — Agent Edge Bridge 超级命令行客户端（v2.3.0）
//
// 支持 <tabId> | --active | --url <regex> 与双浏览器复合租约 (--agent / --browser)
// 支持 zero-bar 只读 / Snapshot 3.0 / 休眠唤醒 (--wake) / 无黄条抓包 & CDP Mock / 通用下载 & HLS / service / token / trace & doctor

import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureLocalTokenFile,
  getDefaultAllowedExtensionsPath,
  getDefaultTokenPath,
  inspectTokenFile,
  mutateAllowedExtensions,
  readAllowedExtensionsFile,
  readLocalToken,
  rotateLocalToken,
} from './auth.mjs';
import { getServiceDescriptor, getServiceStatus, installService, uninstallService } from './service.mjs';
import {
  sleep,
  die,
  rpc,
  health,
  getAllowExt,
  updateAllowExt,
  v2Health,
  trace,
  ensureReady,
  startBridgeDetached,
  shutdownBridge,
  closeHttpPool,
  listTabs,
  resolveTab,
  evaluate,
  domRead,
  snapshot,
  shot,
  printPdf,
  focus,
  hover,
  hoverRef,
  hoverSelector,
  click,
  clickRef,
  clickSelector,
  clickText,
  domClick,
  typeText,
  fill,
  fillRef,
  selectOption,
  uploadFiles,
  drag,
  press,
  scroll,
  navigate,
  goBack,
  goForward,
  reload,
  netStart,
  netStop,
  netList,
  netBody,
  lightNetStart,
  lightNetStop,
  lightNetList,
  mockAdd,
  mockList,
  mockClear,
  consoleStart,
  consoleStop,
  consoleList,
  pageFetch,
  dialogConfig,
  dialogStatus,
  dialogHandle,
  storageGet,
  storageSet,
  cookiesGet,
  createTabAt,
  claimTab,
  releaseTab,
  renewLease,
  listLeases,
  groupTabs,
  ungroupTabs,
  listTabGroups,
  recorderStart,
  recorderStop,
  recorderStatus,
  recorderExport,
  recorderClear,
  setDefaultAgentId,
  setDefaultClientId,
  setDefaultBrowser,
  closeTabs,
  closeBlankTabs,
  detach,
  detachAll,
  waitFor,
  waitDom,
  capturePageAudio,
  cleanupDownloadedAudio,
  downloadStart,
  downloadWaitClick,
  downloadList,
  downloadCleanup,
} from './client.mjs';

const CTL_HERE = dirname(fileURLToPath(import.meta.url));

const rawArgs = process.argv.slice(2);
let leadingAgent = '';
let leadingBrowser = '';
let leadingClient = '';
const normArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (!normArgs.length && a === '--agent' && rawArgs[i + 1]) {
    leadingAgent = rawArgs[++i];
  } else if (!normArgs.length && a.startsWith('--agent=')) {
    leadingAgent = a.slice(8);
  } else if (!normArgs.length && a === '--browser' && rawArgs[i + 1]) {
    leadingBrowser = rawArgs[++i];
  } else if (!normArgs.length && a.startsWith('--browser=')) {
    leadingBrowser = a.slice(10);
  } else if (!normArgs.length && a === '--client' && rawArgs[i + 1]) {
    leadingClient = rawArgs[++i];
  } else if (!normArgs.length && a.startsWith('--client=')) {
    leadingClient = a.slice(9);
  } else {
    normArgs.push(a);
  }
}
const cmd = normArgs[0];
const rest = normArgs.slice(1);

const VALUE_FLAGS = new Set([
  'url', 'sel', 'root', 'ref', 'text', 'js', 'clip', 'scale', 'quality', 'max', 'timeout',
  'x', 'y', 'dx', 'file', 'f', 'filter', 'type', 'level', 'limit', 'method',
  'body', 'headers', 'value', 'label', 'target-label', 'index', 'area', 'key', 'prompt',
  'steps', 'duration', 'ranges', 'mark-max', 'domain', 'hidden', 'button',
  'agent', 'browser', 'client', 'ttl', 'mode', 'wait', 'pattern', 'download-id', 'filename', 'frame',
  'locator', 'role', 'name', 'auto-wait', 'status', 'json-body', 'error-reason', 'rule-id', 'kind', 'max-body', 'remux-format', 'max-segments',
  'platform', 'port', 'http', 'prefer-browser', 'auth-mode', 'click-count',
  'pattern-type', 'mock-action', 'action', 'request-headers', 'override-url', 'override-method', 'rich-mode',
  'from-sel', 'to-sel', 'from-ref', 'to-ref', 'any-of', 'shadow-path',
  'group-title', 'group-color', 'group-id', 'title', 'color', 'out',
]);

function parseArgs(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--') && VALUE_FLAGS.has(key)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-f') {
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) flags.f = args[++i];
      else flags.f = true;
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function optStrFlag(flags, key, { allowEmpty = false } = {}) {
  const v = flags[key];
  if (v === undefined) return null;
  if (typeof v !== 'string') die(`参数 --${key} 缺少值`);
  if (!allowEmpty && !v.trim()) die(`参数 --${key} 不能为空`);
  return v;
}

function optNumFlag(flags, key, { integer = false, min = null } = {}) {
  const v = flags[key];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !v.trim()) die(`参数 --${key} 缺少有效数字值`);
  const s = v.trim();
  if (integer && !/^-?\d+$/.test(s)) die(`参数 --${key} 必须为整数: ${v}`);
  const n = Number(s);
  if (!Number.isFinite(n)) die(`参数 --${key} 不是有效数字: ${v}`);
  if (integer && !Number.isSafeInteger(n)) die(`参数 --${key} 超出安全整数范围: ${v}`);
  if (min !== null && n < min) die(`参数 --${key} 不能小于 ${min}: ${v}`);
  return n;
}

function readStdin() {
  return readFileSync(0, 'utf8');
}

function parseJsonOrKvArgs(args, flags) {
  if (flags.f || flags.file) return JSON.parse(readFileSync(flags.f || flags.file, 'utf8'));
  if (flags.stdin) return JSON.parse(readStdin());
  if (!args.length) return {};
  if (args.length === 1 && args[0].trim().startsWith('{')) return JSON.parse(args[0]);
  if (args.every((a) => a.includes('='))) {
    const out = {};
    for (const a of args) {
      const idx = a.indexOf('=');
      const k = a.slice(0, idx);
      const raw = a.slice(idx + 1);
      if (raw === 'true') out[k] = true;
      else if (raw === 'false') out[k] = false;
      else if (raw === 'null') out[k] = null;
      else if (/^-?\d+(\.\d+)?$/.test(raw)) out[k] = Number(raw);
      else out[k] = raw;
    }
    return out;
  }
  return JSON.parse(args.join(' '));
}

async function resolveTabFromArgs(pos, flags, { urlFlagIsParam = false } = {}) {
  if (flags.active) return { tabId: await resolveTab('--active'), restPos: pos };
  if (pos.length && /^\d+$/.test(pos[0])) {
    return { tabId: Number(pos[0]), restPos: pos.slice(1) };
  }
  if (!urlFlagIsParam && flags.url) return { tabId: await resolveTab(`url:${flags.url}`), restPos: pos };
  if (!pos.length) die('缺少 <tabId>（可用数字 ID、--active 或 --url <regex>）');
  const tabId = await resolveTab(pos[0]);
  return { tabId, restPos: pos.slice(1) };
}

function parseClipStr(s) {
  const p = String(s).split(',').map((n) => Number(n.trim()));
  if (p.length < 4 || p.slice(0, 4).some((n) => !Number.isFinite(n))) {
    die('无效 --clip，格式应为 x,y,w,h[,scale]');
  }
  return { x: p[0], y: p[1], width: p[2], height: p[3], ...(p[4] ? { scale: p[4] } : {}) };
}

function buildLocatorFromFlags(flags, { allowLabel = true } = {}) {
  let loc = null;
  if (flags.locator !== undefined) {
    const raw = optStrFlag(flags, 'locator');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      die(`参数 --locator JSON 解析失败: ${e.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      die('参数 --locator 必须为 JSON 对象');
    }
    loc = { ...parsed };
  }
  const role = flags.role !== undefined ? optStrFlag(flags, 'role') : null;
  const name = flags.name !== undefined ? optStrFlag(flags, 'name', { allowEmpty: true }) : null;
  const targetLabel = flags['target-label'] !== undefined ? optStrFlag(flags, 'target-label', { allowEmpty: true }) : null;
  const label = allowLabel && flags.label !== undefined ? optStrFlag(flags, 'label', { allowEmpty: true }) : null;
  const exact = !!flags.exact;
  if (role || name != null || targetLabel != null || label != null || (loc && exact)) {
    loc = loc || {};
    if (role) loc.role = role;
    if (name != null) loc.name = name;
    if (targetLabel != null) loc.label = targetLabel;
    else if (label != null && loc.label == null) loc.label = label;
    if (exact) loc.exact = true;
  }
  return loc;
}

async function waitStep(tabId, { sel, selector, hidden, text, url, js, locator, shadowPath, anyOf, wake, timeout, timeoutMs: rawTimeoutMs }) {
  const effectiveSel = sel || selector || null;
  const timeoutMs = Number(rawTimeoutMs ?? timeout ?? 15000);
  const effAnyOf = Array.isArray(anyOf) && anyOf.length ? anyOf : null;
  let w;
  if (!js && (effectiveSel || text || url || locator || effAnyOf)) {
    w = await waitDom(tabId, {
      selector: effectiveSel,
      hidden: !!hidden,
      text: text || null,
      url: url || null,
      locator: locator || null,
      shadowPath: shadowPath || null,
      anyOf: effAnyOf,
      wake: !!wake,
      timeoutMs,
    });
  } else {
    w = await waitFor(async () => {
      if (js) return await evaluate(tabId, js).then((r) => r.value);
      return false;
    }, { timeoutMs, intervalMs: 120 });
  }
  if (!w.ok) throw new Error(`wait 超时 (${w.ms}ms, ${w.tries} 次)`);
  return w;
}

async function runStep(step) {
  const op = step.op || step.cmd || step.action;
  const tabId = step.tabId ? Number(step.tabId) : await resolveTab(step.tab || '--active');
  const wake = !!step.wake;
  const autoWaitMs = step.autoWaitMs !== undefined ? Number(step.autoWaitMs) : undefined;
  const locator = step.locator ?? null;
  const shadowPath = Array.isArray(step.shadowPath) ? step.shadowPath : null;
  switch (op) {
    case 'nav':
      return await navigate(tabId, step.url);
    case 'back':
      return await goBack(tabId);
    case 'forward':
      return await goForward(tabId);
    case 'reload':
      return await reload(tabId, { ignoreCache: !!step.ignoreCache });
    case 'wait':
      return await waitStep(tabId, step);
    case 'click':
      return await click(tabId, Number(step.x), Number(step.y), {
        hover: !!step.hover,
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(step.sel || step.selector ? { selector: step.sel || step.selector } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click-ref':
    case 'click_ref':
      return await clickRef(tabId, step.ref, {
        hover: !!step.hover,
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click-sel':
    case 'click_sel':
      return await clickSelector(tabId, step.sel || step.selector || null, {
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click-text':
    case 'click_text':
      return await clickText(tabId, step.text, {
        exact: !!step.exact,
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'fill':
      return await fill(tabId, step.sel || step.selector || null, step.text ?? '', {
        clear: step.clear !== false,
        ...(step.richMode ? { richMode: step.richMode } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'fill-ref':
    case 'fill_ref':
      return await fillRef(tabId, step.ref, step.text ?? '', {
        clear: step.clear !== false,
        ...(step.richMode ? { richMode: step.richMode } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'select':
      return await selectOption(tabId, step.sel || step.selector || null, {
        value: step.value ?? null,
        label: step.label ?? null,
        index: step.index ?? null,
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'upload':
      return await uploadFiles(tabId, step.sel || step.selector || null, step.files, {
        ...(shadowPath ? { shadowPath } : {}),
        ...(locator ? { locator } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'drag': {
      const hasElemDrag = !!(step.fromSelector || step.toSelector || step.fromRef || step.toRef || step.fromLocator || step.toLocator);
      if (hasElemDrag) {
        return await drag(tabId, {
          ...(step.fromX != null ? { fromX: step.fromX } : {}),
          ...(step.fromY != null ? { fromY: step.fromY } : {}),
          ...(step.toX != null ? { toX: step.toX } : {}),
          ...(step.toY != null ? { toY: step.toY } : {}),
          ...(step.fromSelector ? { fromSelector: step.fromSelector } : {}),
          ...(step.toSelector ? { toSelector: step.toSelector } : {}),
          ...(step.fromRef ? { fromRef: step.fromRef } : {}),
          ...(step.toRef ? { toRef: step.toRef } : {}),
          ...(step.fromLocator ? { fromLocator: step.fromLocator } : {}),
          ...(step.toLocator ? { toLocator: step.toLocator } : {}),
          ...(Array.isArray(step.fromShadowPath) ? { fromShadowPath: step.fromShadowPath } : {}),
          ...(Array.isArray(step.toShadowPath) ? { toShadowPath: step.toShadowPath } : {}),
          ...(step.steps != null ? { steps: step.steps } : {}),
          ...(step.durationMs != null ? { durationMs: step.durationMs } : {}),
          ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
          ...(wake ? { wake: true } : {}),
        });
      }
      return await drag(tabId, step.fromX, step.fromY, step.toX, step.toY, { steps: step.steps, durationMs: step.durationMs, ...(wake ? { wake: true } : {}) });
    }
    case 'type':
      return await typeText(tabId, String(step.text ?? ''), {
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
      });
    case 'press':
      return await press(tabId, step.key, {
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
      });
    case 'scroll':
      return await scroll(tabId, Number(step.dy ?? 400), {
        x: Number(step.x ?? 400),
        y: Number(step.y ?? 400),
        dx: Number(step.dx ?? 0),
        mode: step.mode || 'auto',
        selector: step.sel || step.selector || null,
        ...(wake ? { wake: true } : {}),
      });
    case 'dom-click':
    case 'dom_click':
      return await domClick(tabId, step.sel || step.selector || null, {
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'eval': {
      const r = await evaluate(tabId, step.js || step.expression);
      if ('err' in r) throw new Error(r.err);
      return r.value;
    }
    case 'read':
      return await domRead(tabId, {
        selector: step.sel || step.selector || null,
        maxChars: Number(step.max || 4000),
        includeFrames: step.includeFrames !== false,
        ...(wake ? { wake: true } : {}),
      });
    case 'snapshot':
      return await snapshot(tabId, {
        max: Number(step.max || 80),
        viewportOnly: !!step.viewportOnly,
        filter: step.filter || '',
        includeFrames: step.includeFrames !== false,
        ...(step.diff ? { diff: true } : {}),
        ...(locator ? { locator } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'capture-audio':
    case 'audio-capture':
      return await capturePageAudio(tabId, {
        allFrames: step.allFrames !== false,
        triggerPlay: step.triggerPlay !== false,
        waitMs: step.waitMs ?? 450,
        timeoutMs: step.timeoutMs ?? 30000,
        selector: step.sel || step.selector || null,
        urlPattern: step.urlPattern || null,
        filename: step.filename || null,
        ...(wake ? { wake: true } : {}),
      });
    case 'fetch':
      return await pageFetch(tabId, step.url, {
        method: step.method,
        headers: step.headers,
        body: step.body,
        maxChars: step.maxChars,
        ...(wake ? { wake: true } : {}),
      });
    case 'dialog':
      return step.autoMode !== undefined
        ? await dialogConfig(tabId, { autoMode: step.autoMode, promptText: step.promptText })
        : await dialogHandle(tabId, { accept: step.accept !== false, promptText: step.promptText });
    case 'shot': {
      const out = step.out || `edge-shot-${tabId}.png`;
      const { buf, meta, marks } = await shot(tabId, {
        format: step.format || (out.endsWith('.jpg') || out.endsWith('.jpeg') ? 'jpeg' : 'png'),
        quality: Number(step.quality || 90),
        fullPage: !!step.fullPage,
        selector: step.sel || step.selector || null,
        scale: Number(step.scale || 1.5),
        mark: !!step.mark,
        ...(wake ? { wake: true } : {}),
      });
      writeFileSync(out, buf);
      return { out, bytes: buf.length, ...meta, ...(marks ? { marks } : {}) };
    }
    case 'pdf': {
      const out = step.out || `edge-page-${tabId}.pdf`;
      const buf = await printPdf(tabId, { landscape: !!step.landscape, printBackground: step.printBackground !== false, pageRanges: step.pageRanges || '' });
      writeFileSync(out, buf);
      return { out, bytes: buf.length };
    }
    case 'sleep':
      await sleep(Number(step.ms || 300));
      return { slept: Number(step.ms || 300) };
    case 'detach':
      return await detach(tabId);
    default:
      throw new Error(`batch 不支持的操作: ${op}`);
  }
}

const { pos, flags } = parseArgs(rest);
if (flags.agent || leadingAgent) setDefaultAgentId(String(flags.agent || leadingAgent));
if (flags.browser || leadingBrowser) {
  const br = flags.browser !== undefined ? optStrFlag(flags, 'browser') : leadingBrowser;
  setDefaultBrowser(br);
}
if (flags.client || leadingClient) {
  const cid = flags.client !== undefined ? optStrFlag(flags, 'client') : leadingClient;
  setDefaultClientId(cid);
}

const cmds = {
  async health() {
    if (flags.ensure) {
      console.log(JSON.stringify(await ensureReady({ autoStart: true }), null, 2));
      return;
    }
    try {
      console.log(JSON.stringify(await health(), null, 2));
    } catch {
      console.log(JSON.stringify({ ok: false, running: false, error: 'bridge offline' }, null, 2));
      process.exitCode = 1;
    }
  },

  async trace() {
    const res = await trace({
      limit: flags.limit != null ? Number(flags.limit) : 50,
      onlyErrors: !!flags.errors,
      method: flags.method ? String(flags.method) : '',
      browser: flags.browser ? String(flags.browser) : leadingBrowser || '',
      clientId: flags.client ? String(flags.client) : leadingClient || '',
      clear: !!flags.clear,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async token() {
    const sub = pos[0] || 'status';
    const tokenPath = flags.file ? resolve(String(flags.file)) : getDefaultTokenPath();
    if (sub === 'path') {
      console.log(tokenPath);
      return;
    }
    if (sub === 'show') {
      const info = readLocalToken({ tokenFile: tokenPath });
      if (!info.token) die(`未找到可用令牌（请先启动桥或运行 edge-ctl token rotate）`);
      console.log(flags.json ? JSON.stringify(info, null, 2) : info.token);
      return;
    }
    if (sub === 'ensure') {
      const res = ensureLocalTokenFile(tokenPath);
      console.log(JSON.stringify({ ok: true, path: res.path, created: res.created, length: res.token.length }, null, 2));
      return;
    }
    if (sub === 'rotate') {
      const res = rotateLocalToken(tokenPath);
      console.log(JSON.stringify({ ok: true, rotated: true, path: res.path, length: res.token.length, note: '请运行 edge-ctl restart 使桥加载新令牌' }, null, 2));
      return;
    }
    const st = inspectTokenFile(tokenPath);
    console.log(JSON.stringify({ ok: st.exists && st.modeOk, ...st }, null, 2));
  },

  async 'allow-ext'() {
    const sub = pos[0] || 'list';
    const customFile = flags.file ? resolve(String(flags.file)) : null;
    const allowFilePath = customFile || getDefaultAllowedExtensionsPath();
    const useLiveBridge = !customFile;

    if (sub === 'path') {
      console.log(allowFilePath);
      return;
    }

    if (sub === 'list' || sub === 'status') {
      if (useLiveBridge) {
        try {
          const live = await getAllowExt();
          console.log(JSON.stringify({ ...live, live: true }, null, 2));
          return;
        } catch {
          /* bridge offline -> read file directly */
        }
      }
      const local = readAllowedExtensionsFile(allowFilePath);
      console.log(JSON.stringify({ ok: !local.error, live: false, ...local }, null, 2));
      return;
    }

    if (sub === 'add' || sub === 'remove' || sub === 'clear' || sub === 'pin-connected' || sub === 'tofu') {
      const ids = pos.slice(1);
      if ((sub === 'add' || sub === 'remove') && !ids.length) {
        die(`用法: edge-ctl allow-ext ${sub} <32位扩展ID...> [--file <path>]`);
      }
      let tofuVal;
      if (sub === 'tofu') {
        const mode = String(pos[1] || '').trim().toLowerCase();
        if (mode === 'on' || mode === 'true' || mode === '1' || mode === 'enable') tofuVal = true;
        else if (mode === 'off' || mode === 'false' || mode === '0' || mode === 'disable') tofuVal = false;
        else die('用法: edge-ctl allow-ext tofu <on|off> [--file <path>]');
      }
      if (sub === 'pin-connected') {
        if (!useLiveBridge) die('pin-connected 需要连接运行中的本地桥，不能同时传 --file');
        const res = await updateAllowExt({ pinConnected: true });
        console.log(JSON.stringify({ ...res, live: true }, null, 2));
        return;
      }
      if (useLiveBridge) {
        try {
          const res = await updateAllowExt({
            ...(sub === 'add' ? { add: ids } : {}),
            ...(sub === 'remove' ? { remove: ids } : {}),
            ...(sub === 'clear' ? { clear: true } : {}),
            ...(sub === 'tofu' ? { tofu: tofuVal } : {}),
          });
          console.log(JSON.stringify({ ...res, live: true }, null, 2));
          return;
        } catch (err) {
          if (err?.code === 'BAD_REQUEST' || /非法扩展 ID/.test(String(err?.message || ''))) throw err;
          /* bridge offline -> mutate local file */
        }
      }
      const saved = mutateAllowedExtensions(allowFilePath, {
        ...(sub === 'add' ? { add: ids } : {}),
        ...(sub === 'remove' ? { remove: ids } : {}),
        ...(sub === 'clear' ? { clear: true } : {}),
        ...(sub === 'tofu' ? { tofu: tofuVal } : {}),
      });
      console.log(JSON.stringify({ ok: true, live: false, ...saved }, null, 2));
      return;
    }

    die('用法: edge-ctl allow-ext <list|path|add <id...>|remove <id...>|pin-connected|tofu <on|off>|clear> [--file <path>]');
  },

  async service() {
    const sub = pos[0] || 'status';
    const platform = flags.platform ? String(flags.platform) : process.platform;
    const opts = {
      platform,
      bridgeDir: CTL_HERE,
      ...(flags.port ? { wsPort: Number(flags.port) } : {}),
      ...(flags.http ? { httpPort: Number(flags.http) } : {}),
      ...(flags['prefer-browser'] ? { preferBrowser: String(flags['prefer-browser']) } : {}),
      ...(flags['auth-mode'] ? { authMode: String(flags['auth-mode']) } : {}),
    };
    if (sub === 'status') {
      const res = getServiceStatus(opts);
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === 'install') {
      const res = installService(opts);
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === 'uninstall') {
      const res = uninstallService(opts);
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === 'render') {
      const desc = getServiceDescriptor(opts);
      console.log(flags.json ? JSON.stringify(desc, null, 2) : desc.content);
    } else {
      die('用法: edge-ctl service <install|status|uninstall|render> [--platform win32|darwin|linux] [--json]');
    }
  },

  async doctor() {
    const checks = [];
    const push = (name, status, detail, fix = '') => checks.push({ name, status, detail, ...(fix ? { fix } : {}) });

    const major = Number(process.versions.node.split('.')[0] || 0);
    push('node_runtime', major >= 18 ? 'pass' : 'fail', `Node ${process.version}`, major < 18 ? '请升级至 Node.js >= 18' : '');

    let manifestVer = null;
    const manifestPath = resolve(CTL_HERE, '..', 'extension', 'manifest.json');
    if (existsSync(manifestPath)) {
      try {
        const mf = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifestVer = mf.version_name || mf.version || null;
        push('extension_manifest', 'pass', `manifest.json v${manifestVer || '?'} (${manifestPath})`);
      } catch (e) {
        push('extension_manifest', 'fail', `无法解析 manifest.json: ${e.message}`);
      }
    } else {
      push('extension_manifest', 'warn', `未找到同级扩展目录: ${manifestPath}`);
    }

    const tokSt = inspectTokenFile();
    if (tokSt.exists && tokSt.modeOk) {
      push('local_auth_token', 'pass', `${tokSt.path} (${tokSt.length} chars${tokSt.modeOctal ? `, mode ${tokSt.modeOctal}` : ''})`);
    } else if (tokSt.exists && !tokSt.modeOk) {
      push('local_auth_token', 'warn', `${tokSt.path} 权限过宽 (mode ${tokSt.modeOctal})`, `运行 chmod 600 ${tokSt.path}`);
    } else {
      push('local_auth_token', 'info', `${tokSt.path} 尚未生成（桥接 v2.3.0 首次启动时自动创建）`);
    }

    let h = null;
    try {
      h = await health();
      const bridgeMismatch = !!(h && h.ok && manifestVer && h.version && h.version !== manifestVer);
      push(
        'bridge_service',
        !h || !h.ok ? 'fail' : bridgeMismatch ? 'warn' : 'pass',
        `v${h.version} pid=${h.pid} ws=${h.wsPort} http=${h.httpPort} auth=${h.authMode || 'v1'} rss=${h.memoryRssMB}MB uptime=${h.uptimeSec}s${bridgeMismatch ? `（磁盘版本为 v${manifestVer}）` : ''}`,
        bridgeMismatch ? '运行 edge-ctl restart 重启本地桥以加载最新版本' : '',
      );
      if (h && Array.isArray(h.apiVersions) && h.apiVersions.includes('v2')) {
        try {
          const v2h = await v2Health();
          push('api_v2_auth', v2h?.ok ? 'pass' : 'fail', `/v2/health 鉴权通道正常 (requestId=${v2h.requestId}, authMode=${v2h.meta?.authMode})`);
        } catch (e) {
          push('api_v2_auth', 'warn', `/v2/health 校验未通过: ${e.message}`, '确认桥接与客户端使用同一本机令牌文件或运行 edge-ctl restart');
        }
      }
    } catch {
      push('bridge_service', 'fail', '本地桥未运行或不可达', '运行 edge-ctl start 或 edge-ctl service install');
    }

    if (h && h.ok) {
      const exts = Array.isArray(h.extensions) ? h.extensions : [];
      const pendingExts = Array.isArray(h.pendingExtensions) ? h.pendingExtensions : [];
      if (!exts.length) {
        if (pendingExts.length) {
          const pDesc = pendingExts.map((e) => `${e.browser || 'unknown'}[${e.extId || e.clientId || '?'}]`).join(', ');
          push(
            'extensions_connected',
            'warn',
            `检测到 ${pendingExts.length} 个待配对扩展处于隔离态: ${pDesc}`,
            '运行 edge-ctl allow-ext pin-connected 一键放行，或在扩展 Popup 粘贴 edge-ctl token show 令牌',
          );
        } else {
          push('extensions_connected', 'fail', '无在线扩展连接', '在 Edge/Chrome 扩展页确认 Agent Edge Bridge 已启用并刷新');
        }
      } else {
        const desc = exts.map((e) => `${e.browser || 'unknown'}[${e.clientId || '?'}] v${e.version || '?'}${e.isPrimary ? '(primary)' : '(standby)'}`).join(', ');
        const mismatched = manifestVer ? exts.filter((e) => e.version && e.version !== manifestVer) : [];
        if (mismatched.length) {
          push(
            'extensions_connected',
            'warn',
            `已连接 ${exts.length} 个扩展但版本未对齐磁盘 v${manifestVer}: ${desc}`,
            '在 edge://extensions/ 与 chrome://extensions/ 点击刷新 🔄 激活最新版本',
          );
        } else if (pendingExts.length) {
          const pDesc = pendingExts.map((e) => `${e.browser || 'unknown'}[${e.extId || e.clientId || '?'}]`).join(', ');
          push(
            'extensions_connected',
            'warn',
            `已授权 ${exts.length} 个扩展 (${desc})；另有 ${pendingExts.length} 个待配对扩展 (${pDesc})`,
            '若该扩展为你本人浏览器实例，可运行 edge-ctl allow-ext pin-connected 放行',
          );
        } else {
          push('extensions_connected', 'pass', `已连接 ${exts.length} 个扩展: ${desc}`);
        }
      }
    }

    const svc = getServiceStatus({ bridgeDir: CTL_HERE });
    push(
      'autostart_service',
      svc.installed ? 'pass' : 'warn',
      svc.detail,
      svc.installed ? '' : '可运行 edge-ctl service install 注册当前平台开机自启',
    );

    for (const sub of ['agent_edge_audio', 'agent_edge_downloads']) {
      const dir = resolve(homedir(), 'Downloads', sub);
      if (existsSync(dir)) {
        try {
          const st = lstatSync(dir);
          if (st.isSymbolicLink()) {
            push(`dir_${sub}`, 'fail', `${dir} 为符号链接（安全校验将拒绝写入与清理）`, `请移除符号链接并改用常规目录 ${dir}`);
          } else {
            push(`dir_${sub}`, 'pass', `${dir} 正常`);
          }
        } catch (e) {
          push(`dir_${sub}`, 'warn', `无法检查 ${dir}: ${e.message}`);
        }
      } else {
        push(`dir_${sub}`, 'pass', `${dir} 尚未创建（首次捕获/下载时按需创建）`);
      }
    }

    const ff = spawnSync('ffmpeg', ['-version'], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
    if (!ff.error && ff.status === 0) {
      const firstLine = String(ff.stdout || '').split(/\r?\n/)[0] || 'available';
      push('optional_ffmpeg', 'pass', `可选 ffmpeg 可用 (${firstLine.slice(0, 60)})`);
    } else {
      push('optional_ffmpeg', 'info', '未安装可选 ffmpeg（HLS 捕获将零依赖输出原生 .ts/.aac，不影响核心功能）');
    }

    const mcpPath = resolve(homedir(), '.gemini', 'config', 'mcp_config.json');
    if (existsSync(mcpPath)) {
      try {
        const cfg = JSON.parse(readFileSync(mcpPath, 'utf8'));
        const servers = cfg.mcpServers || {};
        const hasEdge = !!servers['edge-bridge'];
        const hasChrome = !!servers['chrome-bridge'];
        const edgeBrowser = servers['edge-bridge']?.env?.BRIDGE_BROWSER || '';
        const chromeBrowser = servers['chrome-bridge']?.env?.BRIDGE_BROWSER || servers['chrome-bridge']?.env?.BRIDGE_CLIENT_ID || '';
        if (hasEdge && hasChrome && !edgeBrowser) {
          push('mcp_config', 'warn', `已注册 edge-bridge 与 chrome-bridge，但 edge-bridge 未显式配置 BRIDGE_BROWSER`, '建议为 edge-bridge 添加 env.BRIDGE_BROWSER="edge"');
        } else {
          push('mcp_config', 'pass', `mcp_config.json 已配置 (edge-bridge=${hasEdge ? edgeBrowser || 'default' : 'none'}, chrome-bridge=${hasChrome ? chromeBrowser || 'default' : 'none'})`);
        }
      } catch (e) {
        push('mcp_config', 'warn', `mcp_config.json 解析失败: ${e.message}`);
      }
    }

    const failCount = checks.filter((c) => c.status === 'fail').length;
    const warnCount = checks.filter((c) => c.status === 'warn').length;
    const report = { ok: failCount === 0, failCount, warnCount, checks };
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const icon = { pass: '✓', warn: '!', fail: '✗', info: 'i' };
      console.log(`Agent Edge Bridge Doctor (v2.3.0) — ${failCount === 0 ? '健康' : `发现 ${failCount} 项异常`}`);
      for (const c of checks) {
        console.log(`  [${icon[c.status] || '?'}] ${c.name}: ${c.detail}`);
        if (c.fix) console.log(`      -> 建议: ${c.fix}`);
      }
    }
    if (failCount > 0) process.exitCode = 1;
  },

  async start() {
    try {
      const cur = await health();
      console.log(JSON.stringify({ alreadyRunning: true, ...cur }, null, 2));
      return;
    } catch {
      /* start new */
    }
    const h = await startBridgeDetached({ waitSec: 6 });
    if (!h) die('启动桥超时');
    console.log(JSON.stringify(h, null, 2));
  },

  async stop() {
    console.log(JSON.stringify(await shutdownBridge(), null, 2));
  },

  async restart() {
    try {
      await shutdownBridge();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await sleep(80);
        try {
          await health();
        } catch {
          break;
        }
      }
    } catch {
      /* not running */
    }
    const h = await startBridgeDetached({ waitSec: 6 });
    if (!h) die('重启桥失败');
    console.log(JSON.stringify(h, null, 2));
  },

  async tabs() {
    await ensureReady({ autoStart: true });
    const tabs = await listTabs();
    if (flags.json) {
      console.log(JSON.stringify(tabs, null, 2));
      return;
    }
    for (const t of tabs) {
      const leaseTag = t.leasedBy ? ` [leased:${t.leasedBy}]` : '';
      const stateTag = [t.discarded ? 'discarded' : '', t.frozen ? 'frozen' : ''].filter(Boolean).join(',');
      const stateStr = stateTag ? ` [${stateTag}]` : '';
      console.log(`${String(t.id).padStart(10)}  ${t.active ? '*' : ' '}  ${(t.title || '').slice(0, 48)}${leaseTag}${stateStr}`);
      console.log(`              ${t.url}`);
    }
  },

  async claim() {
    await ensureReady({ autoStart: true });
    const agentId = flags.agent ? String(flags.agent) : leadingAgent || `cli-${process.pid}`;
    let tabId = null;
    if (flags.active) tabId = 'active';
    else if (pos[0] && /^\d+$/.test(pos[0])) tabId = Number(pos[0]);
    const url = flags.url || (pos[0] && !/^\d+$/.test(pos[0]) ? pos[0] : null);
    if (!tabId && !url) die('用法: edge-ctl claim <tabId | --url <url> | --active> [--agent id] [--ttl ms] [--label name] [--group|--no-group] [--group-title t] [--group-color c] [--collapsed] [--force]');
    const groupFlag = flags['no-group'] ? false : flags.group ? true : undefined;
    const res = await claimTab({
      tabId,
      url,
      active: !!flags.fg,
      agentId,
      ttlMs: flags.ttl != null ? Number(flags.ttl) : null,
      force: !!flags.force,
      label: flags.label || '',
      ...(groupFlag !== undefined ? { group: groupFlag } : {}),
      ...(flags['group-title'] ? { groupTitle: optStrFlag(flags, 'group-title') } : {}),
      ...(flags['group-color'] ? { groupColor: optStrFlag(flags, 'group-color') } : {}),
      ...(flags.collapsed !== undefined ? { collapsed: !!flags.collapsed } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async release() {
    await ensureReady({ autoStart: true });
    const effAgent = flags.agent ? String(flags.agent) : leadingAgent || '';
    const hasExplicitTarget = pos.length > 0 || !!flags.active || !!flags.url;
    if (hasExplicitTarget && flags.all) {
      die('release 不能同时指定目标标签页与 --all');
    }
    let tabId = null;
    if (hasExplicitTarget) {
      tabId = (await resolveTabFromArgs(pos, flags)).tabId;
    } else if (!flags.all && !effAgent && !flags.force) {
      die('用法: edge-ctl release <tabId | --active | --url <regex> | --all> [--agent id] [--close] [--no-ungroup] [--force]');
    }
    const res = await releaseTab({
      tabId,
      agentId: effAgent,
      all: !!flags.all || !hasExplicitTarget,
      close: !!flags.close,
      force: !!flags.force,
      ...(flags['no-ungroup'] ? { ungroup: false } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async group() {
    await ensureReady({ autoStart: true });
    const numIds = pos.filter((x) => /^\d+$/.test(x)).map(Number);
    let tabId = null;
    if (!numIds.length) {
      tabId = (await resolveTabFromArgs(pos, flags)).tabId;
    }
    const res = await groupTabs({
      ...(numIds.length ? { tabIds: numIds } : { tabId }),
      ...(flags['group-id'] != null ? { groupId: optNumFlag(flags, 'group-id', { integer: true, min: 0 }) } : {}),
      ...(flags.title || flags['group-title'] ? { title: optStrFlag(flags, flags.title ? 'title' : 'group-title') } : {}),
      ...(flags.label ? { label: optStrFlag(flags, 'label') } : {}),
      ...(flags.agent || leadingAgent ? { agentId: String(flags.agent || leadingAgent) } : {}),
      ...(flags.color || flags['group-color'] ? { color: optStrFlag(flags, flags.color ? 'color' : 'group-color') } : {}),
      ...(flags.collapsed !== undefined ? { collapsed: !!flags.collapsed } : {}),
      reuseByTitle: !flags['no-reuse'],
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async ungroup() {
    await ensureReady({ autoStart: true });
    const numIds = pos.filter((x) => /^\d+$/.test(x)).map(Number);
    let tabId = null;
    if (!numIds.length) {
      tabId = (await resolveTabFromArgs(pos, flags)).tabId;
    }
    const res = await ungroupTabs(numIds.length ? { tabIds: numIds } : { tabId });
    console.log(JSON.stringify(res, null, 2));
  },

  async groups() {
    await ensureReady({ autoStart: true });
    const res = await listTabGroups({
      ...(flags.title ? { title: optStrFlag(flags, 'title') } : {}),
      ...(flags.color ? { color: optStrFlag(flags, 'color') } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async record() {
    await ensureReady({ autoStart: true });
    const sub = String(pos[0] || 'status').toLowerCase();
    if (sub === 'start') {
      const restPos = pos.slice(1);
      let tabId = 'active';
      if (restPos.length || flags.url || flags.active) {
        tabId = (await resolveTabFromArgs(restPos, flags)).tabId;
      }
      const res = await recorderStart({ tabId, reset: !flags.append, includeStartNav: !flags['no-nav'] });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'stop') {
      console.log(JSON.stringify(await recorderStop(), null, 2));
      return;
    }
    if (sub === 'clear') {
      console.log(JSON.stringify(await recorderClear(), null, 2));
      return;
    }
    if (sub === 'export') {
      const fmt = flags.format ? optStrFlag(flags, 'format') : 'mcp';
      const res = await recorderExport({ format: fmt });
      if (flags.out) {
        const outPath = optStrFlag(flags, 'out');
        writeFileSync(outPath, res.json + '\n', 'utf8');
        console.log(JSON.stringify({ ok: true, format: res.format, count: res.count, out: outPath }, null, 2));
      } else if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.json);
      }
      return;
    }
    if (sub === 'status') {
      console.log(JSON.stringify(await recorderStatus(), null, 2));
      return;
    }
    die('用法: edge-ctl record <start [tab] [--append] [--no-nav] | stop | status | export [--format mcp|batch] [--out file.json] | clear>');
  },

  async renew() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    const res = await renewLease({
      tabId,
      agentId: flags.agent ? String(flags.agent) : leadingAgent || '',
      ttlMs: flags.ttl != null ? Number(flags.ttl) : null,
      force: !!flags.force,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async leases() {
    await ensureReady({ autoStart: true });
    console.log(JSON.stringify(await listLeases({ agentId: flags.agent ? String(flags.agent) : leadingAgent || '' }), null, 2));
  },

  async open() {
    await ensureReady({ autoStart: true });
    const url = pos[0];
    if (!url) die('用法: edge-ctl open <url> [--bg]');
    const id = await createTabAt(url, { active: !flags.bg });
    console.log(JSON.stringify({ id, url }));
  },

  async close() {
    await ensureReady({ autoStart: true });
    if (flags.blanks) {
      const closed = await closeBlankTabs();
      console.log(JSON.stringify({ closed, count: closed.length }));
      return;
    }
    const ids = pos.map(Number).filter(Boolean);
    if (!ids.length) die('用法: edge-ctl close <tabId...> | --blanks');
    console.log(JSON.stringify(await closeTabs(ids)));
  },

  async activate() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    console.log(JSON.stringify(await rpc('tab.activate', { tabId })));
  },

  async focus() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    await focus(tabId);
    console.log(JSON.stringify({ focused: true, tabId }));
  },

  async detach() {
    await ensureReady({ autoStart: true });
    if (flags.all) {
      console.log(JSON.stringify(await detachAll()));
      return;
    }
    const { tabId } = await resolveTabFromArgs(pos, flags);
    console.log(JSON.stringify(await detach(tabId)));
  },

  async back() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    console.log(JSON.stringify(await goBack(tabId)));
  },

  async forward() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    console.log(JSON.stringify(await goForward(tabId)));
  },

  async reload() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    console.log(JSON.stringify(await reload(tabId, { ignoreCache: !!flags.hard })));
  },

  async read() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    const res = await domRead(tabId, {
      selector: optStrFlag(flags, 'sel'),
      maxChars: optNumFlag(flags, 'max', { integer: true, min: 1 }) ?? 4000,
      includeFrames: !flags['no-frames'],
      wake: !!flags.wake,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async snapshot() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const snap = await snapshot(tabId, {
      max: optNumFlag(flags, 'max', { integer: true, min: 1 }) ?? 80,
      viewportOnly: !!flags.viewport,
      filter: optStrFlag(flags, 'filter', { allowEmpty: true }) ?? '',
      rootSelector: optStrFlag(flags, 'root'),
      includeFrames: !flags['no-frames'],
      diff: !!flags.diff,
      ...(locator ? { locator } : {}),
      wake: !!flags.wake,
    });
    if (flags.json) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    const formatSnapItem = (it, prefix = '') => {
      const refTag = it.ref || `e${it.idx}`;
      const label = [it.tag, it.role && `role=${it.role}`, it.type && `type=${it.type}`].filter(Boolean).join(' ');
      const desc = it.text || it.name || it.label || it.placeholder || it.value || '';
      const flagsStr = [
        it.inFrame ? 'iframe' : '',
        it.inShadow ? 'shadow' : '',
        it.inScrollContainer ? 'scroll' : '',
        it.inViewport ? '' : 'offscreen',
        it.disabled ? 'disabled' : '',
        it.checked !== undefined ? (it.checked === 'mixed' ? 'checked=mixed' : it.checked ? 'checked' : 'unchecked') : '',
        it.expanded !== undefined ? `expanded=${it.expanded}` : '',
        it.selected !== undefined ? `selected=${it.selected}` : '',
      ].filter(Boolean).join(',');
      const changedStr = Array.isArray(it.changedFields) && it.changedFields.length ? ` ~(${it.changedFields.join(',')})` : '';
      console.log(`${prefix}[${refTag}] ${label} ${desc ? JSON.stringify(desc) : ''} (${it.x},${it.y}) ${it.selector}${changedStr}${flagsStr ? ` [${flagsStr}]` : ''}`);
    };
    console.log(`${snap.title || ''} | ${snap.url || ''}`);
    if (snap.diff === true) {
      const vp = snap.viewport ? `${snap.viewport.w}x${snap.viewport.h}` : '-';
      const stats = snap.stats || {};
      const added = Array.isArray(snap.added) ? snap.added : [];
      const changed = Array.isArray(snap.changed) ? snap.changed : [];
      const removed = Array.isArray(snap.removed) ? snap.removed : [];
      const unchanged = snap.unchangedCount ?? stats.unchanged ?? 0;
      console.log(
        `viewport ${vp} dpr=${snap.dpr ?? '-'} frames=${snap.frameCount || 0} | diff baseline=${!!snap.baseline} +${added.length} ~${changed.length} -${removed.length} unchanged=${unchanged} total=${stats.total ?? (added.length + changed.length + unchanged)}`,
      );
      for (const it of added) formatSnapItem(it, '[+] ');
      for (const it of changed) formatSnapItem(it, '[~] ');
      for (const it of removed) {
        const refTag = it.ref || '?';
        const label = [it.tag, it.role && `role=${it.role}`].filter(Boolean).join(' ');
        const desc = it.text ? JSON.stringify(it.text) : '';
        console.log(`[-] [${refTag}] ${label} ${desc} ${it.selector || ''}`.trimEnd());
      }
      if (Array.isArray(snap.scrollContainers) && snap.scrollContainers.length) {
        console.log(`scrollContainers (${snap.scrollContainers.length}): ${snap.scrollContainers.map((c) => `${c.selector}(${c.progressPct ?? 0}%${c.isVirtualized ? ',virtual' : ''})`).join(', ')}`);
      }
      return;
    }
    const items = Array.isArray(snap.items) ? snap.items : [];
    console.log(`viewport ${snap.viewport.w}x${snap.viewport.h} dpr=${snap.dpr} frames=${snap.frameCount || 0} | items=${items.length}/${snap.totalFound}`);
    for (const it of items) formatSnapItem(it);
    if (Array.isArray(snap.scrollContainers) && snap.scrollContainers.length) {
      console.log(`scrollContainers (${snap.scrollContainers.length}): ${snap.scrollContainers.map((c) => `${c.selector}(${c.progressPct ?? 0}%${c.isVirtualized ? ',virtual' : ''})`).join(', ')}`);
    }
  },

  async eval() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    let expr = '';
    if (flags.f || flags.file) expr = readFileSync(flags.f || flags.file, 'utf8');
    else if (flags.stdin) expr = readStdin();
    else expr = restPos.join(' ');
    if (!expr.trim()) die('用法: edge-ctl eval <tab> "<js>" | -f <file.js> | --stdin');
    const r = await evaluate(tabId, expr);
    if ('err' in r) die(r.err);
    console.log(typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2));
  },

  async nav() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const url = restPos[0];
    if (!url) die('用法: edge-ctl nav <tab> "<url>"');
    console.log(JSON.stringify(await navigate(tabId, url)));
  },

  async hover() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const x = Number(restPos[0]);
    const y = Number(restPos[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) die('用法: edge-ctl hover <tab> <x> <y>');
    console.log(JSON.stringify(await hover(tabId, x, y)));
  },

  async 'hover-ref'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const ref = restPos[0];
    if (!ref) die('用法: edge-ctl hover-ref <tab> <e1|1>');
    console.log(JSON.stringify(await hoverRef(tabId, ref)));
  },

  async 'hover-sel'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const sel = optStrFlag(flags, 'sel') || (locator ? (restPos[0] || null) : restPos.join(' '));
    if (!sel && !locator) die('用法: edge-ctl hover-sel <tab> "<css>" | --role <r> --name <n> [--auto-wait ms] [--wake]');
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await hoverSelector(tabId, sel, {
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async click() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const x = Number(restPos[0]);
    const y = Number(restPos[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) die('用法: edge-ctl click <tab> <x> <y> [--hover] [--right|--double] [--wake]');
    const button = flags.right ? 'right' : flags.middle ? 'middle' : (flags.button || 'left');
    const clickCount = flags.double ? 2 : Number(flags['click-count'] || 1);
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await click(tabId, x, y, {
      hover: !!flags.hover,
      button,
      clickCount,
      ...(flags.strict ? { strict: true } : {}),
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async 'click-ref'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const ref = restPos[0];
    if (!ref) die('用法: edge-ctl click-ref <tab> <e1|1> [--hover] [--right|--double] [--strict] [--auto-wait ms] [--wake]');
    const button = flags.right ? 'right' : flags.middle ? 'middle' : (flags.button || 'left');
    const clickCount = flags.double ? 2 : Number(flags['click-count'] || 1);
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await clickRef(tabId, ref, {
      hover: !!flags.hover,
      button,
      clickCount,
      ...(flags.strict ? { strict: true } : {}),
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async 'click-sel'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const sel = optStrFlag(flags, 'sel') || (locator ? (restPos[0] || null) : restPos.join(' '));
    if (!sel && !locator) die('用法: edge-ctl click-sel <tab> "<css>" | --role <r> --name <n> [--hover] [--right|--double] [--strict] [--auto-wait ms] [--wake]');
    const button = flags.right ? 'right' : flags.middle ? 'middle' : (flags.button || 'left');
    const clickCount = flags.double ? 2 : Number(flags['click-count'] || 1);
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await clickSelector(tabId, sel, {
      hover: !!flags.hover,
      button,
      clickCount,
      ...(flags.strict ? { strict: true } : {}),
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async 'click-text'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const text = flags.text || restPos.join(' ');
    if (!text) die('用法: edge-ctl click-text <tab> "<文本>" [--exact] [--right|--double] [--strict] [--auto-wait ms] [--wake]');
    const button = flags.right ? 'right' : flags.middle ? 'middle' : (flags.button || 'left');
    const clickCount = flags.double ? 2 : Number(flags['click-count'] || 1);
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await clickText(tabId, text, {
      exact: !!flags.exact,
      hover: !!flags.hover,
      button,
      clickCount,
      ...(flags.strict ? { strict: true } : {}),
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async 'dom-click'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const sel = optStrFlag(flags, 'sel') || (locator ? (restPos[0] || null) : restPos.join(' '));
    if (!sel && !locator) die('用法: edge-ctl dom-click <tab> "<css>" | --role <r> --name <n> [--frame <id>] [--no-frames] [--auto-wait ms] [--wake]');
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await domClick(tabId, sel, {
      frameId: optNumFlag(flags, 'frame', { integer: true, min: 0 }),
      allFrames: !flags['no-frames'],
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async type() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const text = restPos.join(' ');
    if (text == null) die('用法: edge-ctl type <tab> "<text>" [--no-auto-focus]');
    console.log(JSON.stringify(await typeText(tabId, text, {
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
    })));
  },

  async fill() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const explicitSel = optStrFlag(flags, 'sel');
    let sel = explicitSel;
    let text;
    if (explicitSel) {
      text = flags.text !== undefined ? optStrFlag(flags, 'text', { allowEmpty: true }) : restPos.join(' ');
    } else if (locator) {
      sel = null;
      text = flags.text !== undefined ? optStrFlag(flags, 'text', { allowEmpty: true }) : restPos.join(' ');
    } else {
      sel = restPos[0];
      text = flags.text !== undefined ? optStrFlag(flags, 'text', { allowEmpty: true }) : restPos.slice(1).join(' ');
    }
    if (!sel && !locator) die('用法: edge-ctl fill <tab> "<css>" "<text>" | --role <r> --name <n> "<text>" [--no-clear] [--frame <id>] [--no-frames] [--auto-wait ms] [--wake]');
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await fill(tabId, sel, text, {
      clear: !flags['no-clear'],
      ...(flags['rich-mode'] ? { richMode: optStrFlag(flags, 'rich-mode') } : {}),
      frameId: optNumFlag(flags, 'frame', { integer: true, min: 0 }),
      allFrames: !flags['no-frames'],
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async 'fill-ref'() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const ref = restPos[0];
    const text = flags.text !== undefined ? optStrFlag(flags, 'text', { allowEmpty: true }) : restPos.slice(1).join(' ');
    if (!ref) die('用法: edge-ctl fill-ref <tab> <e1|1> "<text>" [--no-clear] [--rich-mode text|html] [--auto-wait ms] [--wake]');
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await fillRef(tabId, ref, text, {
      clear: !flags['no-clear'],
      ...(flags['rich-mode'] ? { richMode: optStrFlag(flags, 'rich-mode') } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    })));
  },

  async select() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: false });
    const sel = optStrFlag(flags, 'sel') || (locator ? (restPos[0] || null) : restPos[0]);
    if (!sel && !locator) die('用法: edge-ctl select <tab> "<css>" | --target-label <lbl> --value <v> | --label <文本> | --index <n> [--frame <id>] [--no-frames] [--auto-wait ms] [--wake]');
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    const res = await selectOption(tabId, sel, {
      value: optStrFlag(flags, 'value', { allowEmpty: true }),
      label: optStrFlag(flags, 'label', { allowEmpty: true }),
      index: optNumFlag(flags, 'index', { integer: true, min: 0 }),
      frameId: optNumFlag(flags, 'frame', { integer: true, min: 0 }),
      allFrames: !flags['no-frames'],
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      wake: !!flags.wake,
    });
    console.log(JSON.stringify(res));
  },

  async upload() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    const shadowPath = flags['shadow-path']
      ? String(flags['shadow-path']).split(/\s*>>>\s*/).map((s) => s.trim()).filter(Boolean)
      : null;
    const sel = flags.sel || (locator ? null : restPos[0]);
    const files = flags.sel || locator ? restPos : restPos.slice(1);
    if ((!sel && !locator) || !files.length) {
      die('用法: edge-ctl upload <tab> "<input[type=file]>" <file1> [file2...] [--shadow-path "host1>>>host2"] [--label <lbl>] [--auto-wait ms] [--wake]');
    }
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    console.log(JSON.stringify(await uploadFiles(tabId, sel, files, {
      ...(shadowPath && shadowPath.length ? { shadowPath } : {}),
      ...(locator ? { locator } : {}),
      ...(autoWaitMs != null ? { autoWaitMs } : {}),
      allFrames: !flags['no-frames'],
      wake: !!flags.wake,
    })));
  },

  async drag() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const fromSelector = optStrFlag(flags, 'from-sel');
    const toSelector = optStrFlag(flags, 'to-sel');
    const fromRef = optStrFlag(flags, 'from-ref');
    const toRef = optStrFlag(flags, 'to-ref');
    const steps = Number(flags.steps || 10);
    const durationMs = Number(flags.duration || 240);
    const autoWaitMs = optNumFlag(flags, 'auto-wait', { integer: true, min: 0 });
    if (fromSelector || toSelector || fromRef || toRef) {
      console.log(JSON.stringify(await drag(tabId, {
        ...(fromSelector ? { fromSelector } : {}),
        ...(toSelector ? { toSelector } : {}),
        ...(fromRef ? { fromRef } : {}),
        ...(toRef ? { toRef } : {}),
        steps,
        durationMs,
        ...(autoWaitMs != null ? { autoWaitMs } : {}),
        wake: !!flags.wake,
      })));
      return;
    }
    const [fx, fy, tx, ty] = restPos.map(Number);
    if (![fx, fy, tx, ty].every(Number.isFinite)) {
      die('用法: edge-ctl drag <tab> <fromX> <fromY> <toX> <toY> | --from-sel <css> --to-sel <css> | --from-ref <e1> --to-ref <e2> [--steps 10] [--duration 240] [--wake]');
    }
    console.log(JSON.stringify(await drag(tabId, fx, fy, tx, ty, { steps, durationMs, wake: !!flags.wake })));
  },

  async press() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const key = restPos[0];
    if (!key) die('用法: edge-ctl press <tab> <key> [--no-auto-focus]  (如 Enter / Tab / Control+A)');
    console.log(JSON.stringify(await press(tabId, key, {
      ...(flags['no-auto-focus'] ? { autoFocus: false } : flags['auto-focus'] ? { autoFocus: true } : {}),
    })));
  },

  async scroll() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const dy = Number(restPos[0] ?? 400);
    console.log(
      JSON.stringify(
        await scroll(tabId, dy, {
          x: Number(flags.x ?? 400),
          y: Number(flags.y ?? 400),
          dx: Number(flags.dx ?? 0),
          mode: flags.mode || 'auto',
          selector: flags.sel || null,
          wake: !!flags.wake,
        }),
      ),
    );
  },

  async wait() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags, { urlFlagIsParam: true });
    const locator = buildLocatorFromFlags(flags, { allowLabel: true });
    let anyOf = null;
    if (flags['any-of']) {
      try {
        const parsed = JSON.parse(String(flags['any-of']));
        if (!Array.isArray(parsed) || !parsed.length) {
          die('--any-of 必须是非空 JSON 对象数组，例如: [{"selector":"#ok"},{"text":"保存成功"}]');
        }
        const validKeys = ['selector', 'shadowPath', 'locator', 'hidden', 'text', 'url'];
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            die(`--any-of 第 ${i + 1} 项必须是对象（不能是字符串/基础类型），例如: [{"text":"保存成功"},{"selector":"#ok"}]`);
          }
          if (!validKeys.some((k) => item[k] !== undefined && item[k] !== null && item[k] !== '')) {
            die(`--any-of 第 ${i + 1} 项缺少有效条件字段（支持: ${validKeys.join(' | ')}），例如: [{"text":"保存成功"}]`);
          }
        }
        anyOf = parsed;
      } catch (e) {
        die(`--any-of JSON 解析失败: ${e.message}`);
      }
    }
    if (!flags.sel && !flags.hidden && !flags.text && !flags.url && !flags.js && !locator && !anyOf) {
      die('用法: edge-ctl wait <tab> --sel|--hidden|--text|--url|--js|--role/--name|--any-of "<条件>" [--timeout ms] [--wake]');
    }
    console.log(JSON.stringify(await waitStep(tabId, {
      sel: flags.sel || (typeof flags.hidden === 'string' ? flags.hidden : null),
      hidden: !!flags.hidden,
      text: flags.text,
      url: flags.url,
      js: flags.js,
      locator,
      anyOf,
      wake: !!flags.wake,
      timeout: flags.timeout || 15000,
    })));
  },

  async cookies() {
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags, { urlFlagIsParam: true });
    console.log(JSON.stringify(await cookiesGet(tabId, { url: flags.url || null, domain: flags.domain || null, all: !!flags.all }), null, 2));
  },

  async shot() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const format = flags.jpeg ? 'jpeg' : flags.png ? 'png' : (restPos[0] && /\.(jpe?g)$/i.test(restPos[0]) ? 'jpeg' : 'png');
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const out = restPos[0] || `edge-shot-${tabId}.${ext}`;
    const clipRect = flags.clip ? parseClipStr(flags.clip) : null;
    const { buf, meta, marks } = await shot(tabId, {
      format,
      quality: Number(flags.quality || 90),
      fullPage: !!flags.full,
      clipRect,
      scale: Number(flags.scale || 1.5),
      selector: flags.sel || null,
      ref: flags.ref || null,
      mark: !!flags.mark,
      markMax: Number(flags['mark-max'] || 60),
      filter: flags.filter || '',
      autoFocus: !flags['no-auto-focus'],
      restoreFocus: !flags['no-restore'],
      wake: !!flags.wake,
    });
    writeFileSync(out, buf);
    console.log(`${out}  (${(buf.length / 1024).toFixed(0)} KB, ${JSON.stringify(meta)})`);
    if (marks && marks.length) {
      for (const m of marks) {
        console.log(`  [${m.ref}] ${m.tag}${m.role ? ` role=${m.role}` : ''} ${m.text ? JSON.stringify(m.text) : ''} (${m.x},${m.y})${m.inFrame ? ' [iframe]' : ''}`);
      }
    }
  },

  async pdf() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const out = restPos[0] || `edge-page-${tabId}.pdf`;
    const buf = await printPdf(tabId, {
      landscape: !!flags.landscape,
      printBackground: !flags['no-bg'],
      pageRanges: flags.ranges || '',
      scale: flags.scale ? Number(flags.scale) : 1,
    });
    writeFileSync(out, buf);
    console.log(`${out}  (${(buf.length / 1024).toFixed(0)} KB)`);
  },

  async net() {
    await ensureReady({ autoStart: true });
    const sub = pos[0];
    const tabArgs = pos.slice(1);
    const { tabId, restPos } = await resolveTabFromArgs(tabArgs, flags);
    if (sub === 'start') {
      console.log(JSON.stringify(await netStart(tabId, { max: Number(flags.max || 200) })));
    } else if (sub === 'stop') {
      console.log(JSON.stringify(await netStop(tabId)));
    } else if (sub === 'list') {
      console.log(JSON.stringify(await netList(tabId, { filter: flags.filter || '', type: flags.type || '', limit: Number(flags.limit || 100), clear: !!flags.clear }), null, 2));
    } else if (sub === 'body') {
      const requestId = restPos[0];
      if (!requestId) die('用法: edge-ctl net body <tab> <requestId> [--max N]');
      console.log(JSON.stringify(await netBody(tabId, requestId, { maxChars: Number(flags.max || 16000) }), null, 2));
    } else if (sub === 'light-start') {
      console.log(
        JSON.stringify(
          await lightNetStart(tabId, {
            max: Number(flags.max || 200),
            maxBodyChars: Number(flags['max-body'] || 4000),
            includeStatic: !!flags['include-static'],
            filter: flags.filter || '',
            clear: !flags['no-clear'],
            wake: !!flags.wake,
          }),
          null,
          2,
        ),
      );
    } else if (sub === 'light-stop') {
      console.log(JSON.stringify(await lightNetStop(tabId, { clear: !!flags.clear, wake: !!flags.wake }), null, 2));
    } else if (sub === 'light-list') {
      console.log(
        JSON.stringify(
          await lightNetList(tabId, {
            filter: flags.filter || '',
            method: flags.method || '',
            kind: flags.kind || '',
            limit: Number(flags.limit || 100),
            clear: !!flags.clear,
            includeBodies: !flags['no-bodies'],
            wake: !!flags.wake,
          }),
          null,
          2,
        ),
      );
    } else {
      die('用法: edge-ctl net <start|stop|list|body|light-start|light-stop|light-list> <tab> [参数]');
    }
  },

  async mock() {
    await ensureReady({ autoStart: true });
    const sub = pos[0];
    const tabArgs = pos.slice(1);
    const { tabId, restPos } = await resolveTabFromArgs(tabArgs, flags);
    if (sub === 'add') {
      const urlPattern = flags.pattern || restPos[0] || '';
      if (!urlPattern) die('用法: edge-ctl mock add <tab> <urlPattern> [--pattern-type auto|glob|regex] [--action fulfill|fail|continue] [--status 200] [--body "..."] [--json-body "..."] [--request-headers "..."] [--override-url "..."] [--override-method POST] [--block] [--method GET]');
      const headers = flags.headers ? JSON.parse(flags.headers) : null;
      const requestHeaders = flags['request-headers'] ? JSON.parse(flags['request-headers']) : null;
      const jsonVal = flags['json-body'] !== undefined ? JSON.parse(String(flags['json-body'])) : undefined;
      console.log(
        JSON.stringify(
          await mockAdd(tabId, {
            urlPattern,
            patternType: flags['pattern-type'] || '',
            method: flags.method || '',
            action: flags['mock-action'] || flags.action || '',
            status: flags.status != null ? Number(flags.status) : undefined,
            headers,
            ...(flags.body !== undefined ? { body: String(flags.body) } : {}),
            ...(jsonVal !== undefined ? { json: jsonVal } : {}),
            block: !!flags.block,
            errorReason: flags['error-reason'] || '',
            ...(requestHeaders ? { requestHeaders } : {}),
            overrideUrl: flags['override-url'] || '',
            overrideMethod: flags['override-method'] || '',
          }),
          null,
          2,
        ),
      );
    } else if (sub === 'list') {
      console.log(JSON.stringify(await mockList(tabId), null, 2));
    } else if (sub === 'clear') {
      console.log(JSON.stringify(await mockClear(tabId, { ruleId: flags['rule-id'] || restPos[0] || null }), null, 2));
    } else {
      die('用法: edge-ctl mock <add|list|clear> <tab> [参数]');
    }
  },

  async download() {
    const sub = pos[0];
    const restArgs = pos.slice(1);
    if (sub === 'start') {
      await ensureReady({ autoStart: true });
      const url = flags.url || restArgs[0];
      if (!url) die('用法: edge-ctl download start <url> [--filename <name>] [--timeout <ms>]');
      const res = await downloadStart({
        url,
        ...(flags.filename ? { filename: String(flags.filename) } : {}),
        ...(flags.timeout ? { timeoutMs: optNumFlag(flags, 'timeout', { integer: true, min: 1000 }) } : {}),
        wake: !!flags.wake,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === 'wait-click') {
      await ensureReady({ autoStart: true });
      const { tabId, restPos } = await resolveTabFromArgs(restArgs, flags);
      const selector = flags.sel || restPos[0] || null;
      const res = await downloadWaitClick({
        tabId,
        ...(selector ? { selector } : {}),
        ...(flags.pattern ? { urlPattern: String(flags.pattern) } : {}),
        ...(flags.filename ? { filename: String(flags.filename) } : {}),
        ...(flags.timeout ? { timeoutMs: optNumFlag(flags, 'timeout', { integer: true, min: 1000 }) } : {}),
        wake: !!flags.wake,
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === 'list') {
      await ensureReady({ autoStart: true });
      console.log(JSON.stringify(await downloadList({ limit: Number(flags.limit || 50) }), null, 2));
    } else if (sub === 'cleanup') {
      const filePaths = [...restArgs];
      if (flags.file !== undefined) {
        const f = optStrFlag(flags, 'file');
        if (f) filePaths.push(f);
      }
      let downloadId = null;
      if (flags['download-id'] !== undefined) {
        const rawId = optStrFlag(flags, 'download-id');
        if (!/^\d+$/.test(rawId.trim())) die(`参数 --download-id 必须为正整数: ${rawId}`);
        const parsed = Number(rawId.trim());
        if (!Number.isSafeInteger(parsed) || parsed <= 0) die(`参数 --download-id 必须为正整数: ${rawId}`);
        downloadId = parsed;
      }
      const all = !!flags.all;
      if (!filePaths.length && downloadId == null && !all) {
        die('用法: edge-ctl download cleanup [<filePath...>] [--file <path>] [--download-id <id>] [--all]');
      }
      if (downloadId != null) {
        await ensureReady({ autoStart: true });
      } else {
        try {
          await health();
        } catch {
          const h = await startBridgeDetached({ waitSec: 6 });
          if (!h) die('启动桥失败');
        }
      }
      const res = await downloadCleanup({
        ...(filePaths.length === 1 ? { filePath: filePaths[0] } : {}),
        ...(filePaths.length > 1 ? { filePaths } : {}),
        ...(downloadId != null ? { downloadId } : {}),
        all,
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      die('用法: edge-ctl download <start|wait-click|list|cleanup> [参数]');
    }
  },

  async console() {
    await ensureReady({ autoStart: true });
    const sub = pos[0];
    const tabArgs = pos.slice(1);
    const { tabId } = await resolveTabFromArgs(tabArgs, flags);
    if (sub === 'start') {
      console.log(JSON.stringify(await consoleStart(tabId, { max: Number(flags.max || 200) })));
    } else if (sub === 'stop') {
      console.log(JSON.stringify(await consoleStop(tabId)));
    } else if (sub === 'list') {
      console.log(JSON.stringify(await consoleList(tabId, { level: flags.level || '', limit: Number(flags.limit || 100), clear: !!flags.clear }), null, 2));
    } else {
      die('用法: edge-ctl console <start|stop|list> <tab> [--level error|warn|log]');
    }
  },

  async fetch() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const url = restPos[0];
    if (!url) die('用法: edge-ctl fetch <tab> <url> [--method POST] [--body "..."] [--max N] [--wake]');
    const headers = flags.headers ? JSON.parse(flags.headers) : null;
    console.log(JSON.stringify(await pageFetch(tabId, url, { method: flags.method || 'GET', headers, body: flags.body ?? null, maxChars: Number(flags.max || 8000), wake: !!flags.wake }), null, 2));
  },

  async dialog() {
    await ensureReady({ autoStart: true });
    const sub = pos[0];
    const { tabId } = await resolveTabFromArgs(pos.slice(1), flags);
    if (sub === 'auto') {
      const mode = flags.dismiss ? 'dismiss' : flags.off ? null : 'accept';
      console.log(JSON.stringify(await dialogConfig(tabId, { autoMode: mode, promptText: flags.prompt || '' })));
    } else if (sub === 'status') {
      console.log(JSON.stringify(await dialogStatus(tabId), null, 2));
    } else if (sub === 'accept') {
      console.log(JSON.stringify(await dialogHandle(tabId, { accept: true, ...(flags.prompt !== undefined ? { promptText: flags.prompt } : {}) })));
    } else if (sub === 'dismiss') {
      console.log(JSON.stringify(await dialogHandle(tabId, { accept: false })));
    } else {
      die('用法: edge-ctl dialog <auto|status|accept|dismiss> <tab> [--dismiss|--off] [--prompt "..."]');
    }
  },

  async storage() {
    await ensureReady({ autoStart: true });
    const sub = pos[0];
    const { tabId, restPos } = await resolveTabFromArgs(pos.slice(1), flags);
    const area = flags.session ? 'session' : flags.area === 'session' ? 'session' : 'local';
    if (sub === 'get') {
      const key = flags.key ?? restPos[0] ?? null;
      console.log(JSON.stringify(await storageGet(tabId, { area, key, includeValues: !!flags.values, maxKeys: Number(flags.max || 100), wake: !!flags.wake }), null, 2));
    } else if (sub === 'set') {
      const key = restPos[0];
      const value = restPos.length > 1 ? restPos.slice(1).join(' ') : null;
      if (!key) die('用法: edge-ctl storage set <tab> <key> [value] [--session] [--wake]（省略 value 即删除）');
      console.log(JSON.stringify(await storageSet(tabId, { area, key, value, wake: !!flags.wake }), null, 2));
    } else {
      die('用法: edge-ctl storage <get|set> <tab> ... [--session] [--values] [--wake]');
    }
  },

  async batch() {
    await ensureReady({ autoStart: true });
    const src = flags.stdin ? readStdin() : readFileSync(flags.f || flags.file || pos[0], 'utf8');
    const steps = JSON.parse(src);
    if (!Array.isArray(steps)) {
      die('batch 输入必须是顶层 JSON 数组（每步自带 tab/tabId 与 op 字段，例如: [{"tab":123,"op":"fill","sel":"#email","text":"hi"}]；注意与 MCP edge_act 的 {tab,steps} 对象格式不同）');
    }
    const results = [];
    for (let i = 0; i < steps.length; i++) {
      const r = await runStep(steps[i]);
      results.push({ step: i + 1, op: steps[i].op || steps[i].cmd || steps[i].action, ok: true, result: r });
    }
    console.log(JSON.stringify(results, null, 2));
  },

  async rpc() {
    await ensureReady({ autoStart: true });
    const method = pos[0];
    if (!method) die("用法: edge-ctl rpc <method> '<json>' | key=val | -f file.json | --stdin");
    const params = parseJsonOrKvArgs(pos.slice(1), flags);
    console.log(JSON.stringify(await rpc(method, params), null, 2));
  },

  async cdp() {
    await ensureReady({ autoStart: true });
    const { tabId, restPos } = await resolveTabFromArgs(pos, flags);
    const method = restPos[0];
    if (!method) die("用法: edge-ctl cdp <tab> <Method> '<json>' | key=val | -f file.json | --stdin");
    const params = parseJsonOrKvArgs(restPos.slice(1), flags);
    console.log(JSON.stringify(await rpc('cdp', { tabId, method, params }, 60000), null, 2));
  },

  async 'capture-audio'() {
    const waitMs = optNumFlag(flags, 'wait', { min: 0 }) ?? 450;
    const timeoutMs = optNumFlag(flags, 'timeout', { min: 1 }) ?? 30000;
    const selector = optStrFlag(flags, 'sel');
    const urlPattern = optStrFlag(flags, 'pattern');
    const filename = optStrFlag(flags, 'filename');
    await ensureReady({ autoStart: true });
    const { tabId } = await resolveTabFromArgs(pos, flags);
    const res = await capturePageAudio(tabId, {
      allFrames: !flags['no-frames'],
      triggerPlay: !flags['no-trigger'],
      waitMs,
      timeoutMs,
      selector,
      urlPattern,
      filename,
      ...(flags.remux ? { remux: true, remuxFormat: flags['remux-format'] ? optStrFlag(flags, 'remux-format') : 'mp4' } : {}),
      ...(flags['max-segments'] !== undefined ? { maxSegments: optNumFlag(flags, 'max-segments', { integer: true, min: 1 }) } : {}),
      wake: !!flags.wake,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async 'audio-capture'() {
    return await cmds['capture-audio']();
  },

  async 'cleanup-audio'() {
    const filePaths = [...pos];
    const fileFlag = optStrFlag(flags, 'file');
    if (fileFlag) filePaths.push(fileFlag);
    const fFlag = optStrFlag(flags, 'f');
    if (fFlag) filePaths.push(fFlag);

    let downloadId = null;
    if (flags['download-id'] !== undefined) {
      const rawId = flags['download-id'];
      if (typeof rawId !== 'string' || !/^\d+$/.test(rawId.trim())) {
        die(`参数 --download-id 必须为正整数: ${String(rawId)}`);
      }
      const parsed = Number(rawId.trim());
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        die(`参数 --download-id 必须为大于 0 的安全整数: ${rawId}`);
      }
      downloadId = parsed;
    }

    const all = !!flags.all;
    if (!filePaths.length && downloadId == null && !all) {
      die('用法: edge-ctl cleanup-audio [<filePath...>] [--file <path>] [--download-id <id>] [--all] [--json]');
    }
    if (downloadId != null) {
      await ensureReady({ autoStart: true });
    } else {
      try {
        await health();
      } catch {
        const h = await startBridgeDetached({ waitSec: 6 });
        if (!h) die('启动桥失败');
      }
    }
    const res = await cleanupDownloadedAudio({
      ...(filePaths.length === 1 ? { filePath: filePaths[0] } : {}),
      ...(filePaths.length > 1 ? { filePaths } : {}),
      ...(downloadId != null ? { downloadId } : {}),
      all,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  async 'audio-cleanup'() {
    return await cmds['cleanup-audio']();
  },
};

const fn = cmds[cmd];
if (!fn) {
  console.log(`Agent Edge Bridge CLI (v2.3.0) — 用法: edge-ctl [--browser edge|chrome] [--client <id>] [--agent <id>] <命令> [参数]

标签页参数 <tab> 支持: <tabId> | --active | --url <regex>  （支持 --browser <edge|chrome> / --client <id> 路由与 --agent <id> 并发租约）

生命周期、诊断、守护、令牌与历史:
  health [--ensure] | doctor [--json] | trace [--limit N] [--errors] [--method <m>] [--clear]
  service <install|status|uninstall|render> [--platform win32|darwin|linux] [--json]
  token [status|show|path|ensure|rotate] [--json] | allow-ext [list|add <id>|remove <id>|pin-connected|tofu on|off|clear]
  start | stop | restart | tabs [--json] | open <url> [--bg] | close <id...> | --blanks
  claim <tabId | --url <url>> --agent <id> [--ttl ms] [--label name] [--group|--no-group] [--group-title t] [--group-color c] | release [tabId] --agent <id> [--close] [--no-ungroup] | leases
  group <tabId...> [--title t] [--color c] [--collapsed] | ungroup <tabId...> | groups [--title t] [--color c]
  record <start [tab] | stop | status | export [--format mcp|batch] [--out f.json] | clear>
  activate <tab> | focus <tab> | detach <tab> | --all
  back <tab> | forward <tab> | reload <tab> [--hard]

无黄条只读 & Snapshot 3.0 (diff / locator / Shadow DOM / 虚拟列表 / 唤醒):
  read <tab> [--sel <css>] [--max N] [--no-frames] [--wake]
  snapshot <tab> [--viewport] [--root <css>] [--filter <kw>] [--max N] [--diff] [--role <r> --name <n> --label <l> --exact] [--no-frames] [--wake] [--json]
  fetch <tab> <url> [--method POST] [--body "..."] [--wake]
  storage <get|set> <tab> [key] [val] [--session] [--values] [--wake]
  cookies <tab> [--domain <d>] [--all]

交互与表单 (支持 --role/--name/--label/--locator/--auto-wait/--wake 自愈):
  eval <tab> "<js>" | -f <f> | --stdin
  nav <tab> <url> | wait <tab> --sel|--hidden|--text|--url|--js|--role/--name "<条件>" [--wake]
  hover <tab> <x> <y> | hover-ref <tab> <e1> | hover-sel <tab> ["<css>"|--role <r>] [--auto-wait ms] [--wake]
  click <tab> <x> <y> | click-ref <tab> <e1> | click-sel <tab> ["<css>"|--role <r>] | click-text <tab> "<文本>" [--right|--double] | dom-click <tab> ["<css>"|--role <r>]
  fill <tab> ["<css>"|--role <r> --name <n>] "<文本>" [--no-clear] [--auto-wait ms] [--wake] | fill-ref <tab> <e1> "<文本>" | type <tab> "<文本>" | press <tab> <key>
  select <tab> ["<css>"|--target-label <l>] --value|--label|--index [--auto-wait ms] [--wake] | upload <tab> "<css>" <files...>
  drag <tab> <x1> <y1> <x2> <y2> | scroll <tab> <dy> [--mode auto|dom|wheel] [--sel "<css>"] [--wake]
  dialog <auto|status|accept|dismiss> <tab> [--dismiss|--off] [--prompt "..."]

音频/HLS 提取与通用文件下载（隔离目录）:
  capture-audio <tab> [--no-frames] [--no-trigger] [--wait <ms>] [--timeout <ms>] [--sel <css>] [--pattern <re>] [--filename <name>] [--remux] [--remux-format mp4|mp3|m4a] [--wake] [--json]
  cleanup-audio [<filePath...>] [--file <path>] [--download-id <id>] [--all] [--json]
  download <start <url> | wait-click <tab> [sel] | list | cleanup [<path...>] [--download-id <id>] [--all]>

截图 / PDF / 抓包 / Mock / 批量:
  shot <tab> [out] [--mark] [--ref <e1>|--sel|--clip|--full|--png|--jpeg|--scale] [--wake]
  pdf <tab> [out.pdf] [--landscape] [--ranges "1-2"]
  net <start|stop|list|light-start|light-stop|light-list> <tab> [--filter <re>] [--type XHR] | net body <tab> <requestId> [--max N]
  mock <add|list|clear> <tab> [<pattern>] [--status 200] [--body "..."] [--json-body "..."] [--block]
  console <start|stop|list> <tab> [--level error]
  batch <steps.json | --stdin>
  rpc / cdp`);
  process.exit(1);
}

fn().then(
  () => {
    closeHttpPool();
    process.exit(0);
  },
  (e) => {
    closeHttpPool();
    console.error('错误:', e.message);
    if (e?.code) console.error('错误码:', e.code, typeof e.retryable === 'boolean' ? (e.retryable ? '(retryable)' : '(non-retryable)') : '');
    const hint = e?.hint || e?.details?.hint;
    if (hint && !String(e.message || '').includes(hint)) {
      console.error('提示:', hint);
    }
    process.exit(1);
  },
);
