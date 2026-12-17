// smoke.mjs — 对真实 Edge 浏览器跑一遍端到端关键路径（v2.2.1-beta）
//
//   node smoke.mjs [tabId | --tab <tabId>] [--require-audio]

import { existsSync } from 'node:fs';
import {
  ensureReady,
  listTabs,
  ev,
  domRead,
  snapshot,
  shot,
  clip,
  click,
  scroll,
  domClick,
  fill,
  capturePageAudio,
  cleanupDownloadedAudio,
  waitFor,
  rpc,
  detach,
  pageFetch,
  storageGet,
  netStart,
  netList,
  netStop,
  lightNetStart,
  lightNetList,
  lightNetStop,
  mockAdd,
  mockList,
  mockClear,
  trace,
  downloadCleanup,
  consoleStart,
  consoleList,
  consoleStop,
  dialogStatus,
  printPdf,
  die,
} from './client.mjs';

const log = (...a) => console.log(...a);
let fail = 0;
const check = (name, ok, extra = '') => {
  log(`${ok ? '  ✓' : '  ✗'} ${name}${extra ? ' ' + extra : ''}`);
  if (!ok) fail++;
};

const main = async () => {
  const args = process.argv.slice(2);
  let argTabId = 0;
  let requireAudio = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tab' && args[i + 1]) {
      argTabId = Number(args[++i]);
    } else if (args[i].startsWith('--tab=')) {
      argTabId = Number(args[i].slice(6));
    } else if (args[i] === '--require-audio') {
      requireAudio = true;
    } else if (/^\d+$/.test(args[i])) {
      argTabId = Number(args[i]);
    }
  }

  const h = await ensureReady({ autoStart: true, waitSec: 6 });
  const extVer = h.extension?.version || '?';
  const verAtLeast = (v, maj, min) => {
    const m = String(v || '').match(/^(\d+)\.(\d+)/);
    if (!m) return false;
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a > maj || (a === maj && b >= min);
  };
  const extModern = verAtLeast(extVer, 1, 3);
  const extV16Plus = verAtLeast(extVer, 1, 6);
  const extV17 = verAtLeast(extVer, 1, 7);
  const extV18Plus = verAtLeast(extVer, 1, 8);
  check('桥在线', h.ok === true && h.version === '2.2.1-beta' && /^2\./.test(h.version || ''), `bridge v${h.version} node ${h.node}`);
  check('扩展已连接', h.extensionConnected === true, `ext v${extVer}${h.extensionCount > 1 ? ` (共${h.extensionCount}实例)` : ''}`);

  const tabs = await listTabs();
  check('能列 tab', Array.isArray(tabs) && tabs.length > 0, `${tabs.length} 个`);
  if (extV17 && tabs.length > 0) {
    check(
      'tabs.list 暴露 discarded/frozen/autoDiscardable',
      typeof tabs[0].discarded === 'boolean' &&
        typeof tabs[0].frozen === 'boolean' &&
        typeof tabs[0].autoDiscardable === 'boolean',
    );
  }

  let tabId = argTabId;
  if (!tabId) {
    const httpTab = tabs.find((t) => /^https?:/.test(t.url || '') && t.active) || tabs.find((t) => /^https?:/.test(t.url || ''));
    if (!httpTab) die('没有可用的 http(s) 标签页，请先在 Edge 打开一个普通网页');
    tabId = httpTab.id;
  }
  log(`\n  目标 tab: ${tabId}\n`);

  // 1) 无黄条只读通道 + Snapshot 2.0（含跨 iframe）
  let preReloadScriptingFrozen = false;
  try {
    const rd = await domRead(tabId, { maxChars: 400, includeFrames: true });
    const nativeLight = !rd._fallback;
    check('domRead 只读探测 (includeFrames)', typeof rd?.title === 'string', `${nativeLight ? '原生 scripting 无黄条' : '兼容降级'}${rd?.frameCount ? `, frames=${rd.frameCount}` : ''}`);

    const snap = await snapshot(tabId, { max: 20, includeFrames: true });
    check('domSnapshot 元素扫描 (includeFrames)', Array.isArray(snap?.items) && snap.items.length > 0, `${snap?.items?.length || 0} 个元素 (frames=${snap?.frameCount || 0}, ref=${snap?.items?.[0]?.ref || 'none'})`);
    if (extV17) {
      const extV22 = /^([3-9]\.|2\.[2-9]\.)/.test(extVer);
      const sd1 = await snapshot(tabId, { max: 20, diff: true });
      const sdReset = extV22 ? await snapshot(tabId, { max: 19, diff: true }) : null;
      const sd2 = await snapshot(tabId, { max: extV22 ? 19 : 20, diff: true });
      check(
        'Snapshot 3.0 增量 diff 模式',
        sd1?.diff === true &&
          (extV22 ? sd1?.baseline === false && sdReset?.diff === true && sdReset?.baseline === true : sd1?.baseline === true) &&
          sd2?.diff === true &&
          sd2?.baseline === false &&
          typeof sd2?.unchangedCount === 'number',
        `unchanged=${sd2?.unchangedCount ?? '?'} saved=${sd2?.stats?.savedItems ?? '?'}`,
      );
    }
  } catch (e) {
    if (!extV17 && /超时|timeout/i.test(String(e?.message || e))) {
      preReloadScriptingFrozen = true;
      log(`  [提示] Edge 扩展当前仍为 v${extVer}（磁盘 manifest 已更新至 2.2.1-beta），chrome.scripting 需在 edge://extensions/ 点击刷新 🔄 后恢复。`);
    } else {
      throw e;
    }
  }

  if (extModern && !preReloadScriptingFrozen) {
    const st = await storageGet(tabId, { maxKeys: 10 });
    check('storageGet 无黄条只读', typeof st?.total === 'number', `localStorage keys=${st?.total}`);

    const fRes = await pageFetch(tabId, '/', { maxChars: 300 });
    check('pageFetch 同源请求无黄条', typeof fRes?.status === 'number' && fRes.status > 0, `HTTP ${fRes?.status}`);

    // 确认以上只读操作全程没有附着 debugger（零黄条）
    const stBeforeAttach = await rpc('status.get', {});
    check('只读全链路零黄条验证', Array.isArray(stBeforeAttach.attachedTabs) && stBeforeAttach.attachedTabs.length === 0);

    // v1.8+ 零黄条 light_net 轻嗅探验证
    if (extV18Plus) {
      const lnStart = await lightNetStart(tabId, { max: 50 });
      await pageFetch(tabId, '/', { maxChars: 120 });
      const lnList = await lightNetList(tabId, { limit: 10 });
      await lightNetStop(tabId, { clear: true });
      const stAfterLight = await rpc('status.get', {});
      check(
        'light_net 零黄条 Fetch 轻嗅探',
        lnStart?.zeroYellowBar === true && lnList?.count >= 1 && Array.isArray(stAfterLight.attachedTabs) && stAfterLight.attachedTabs.length === 0,
        `captured=${lnList?.count || 0}`,
      );
    }
  }

  // 2) 并发 RPC 碰撞测试
  const [e1, e2] = await Promise.all([ev(tabId, '1+1'), ev(tabId, 'document.title')]);
  check('并发 Runtime.evaluate 无冲突', e1 === 2 && typeof e2 === 'string', JSON.stringify(String(e2).slice(0, 30)));

  // 3) 连续 5 次截图耗时测试
  const shotTimes = [];
  let allFast = true;
  let lastKb = 0;
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const buf = await clip(tabId, { x: 0, y: 0, width: 400, height: 220, scale: 1.5 });
    const dt = Date.now() - t0;
    shotTimes.push(dt);
    lastKb = Math.round(buf.length / 1024);
    const limit = i < 2 ? 3000 : 1500;
    if (buf.length < 500 || dt >= limit) allFast = false;
  }
  check('连续 5 次裁剪截图无 20s 卡顿（引子加速）', allFast, `[${shotTimes.join('ms, ')}ms] ~${lastKb}KB`);

  // 4) 点击 & 轮询
  const tc = Date.now();
  await click(tabId, 2, 2, { settle: 0 });
  const clickMs = Date.now() - tc;
  check('点击（无 mouseMoved）', clickMs < 800, `${clickMs}ms`);

  const w = await waitFor(async () => (await ev(tabId, '1')) === 1, { timeoutMs: 3000, intervalMs: 100 });
  check('细粒度轮询', w.ok === true, `${w.ms}ms / ${w.tries} 次`);

  if (extModern && !preReloadScriptingFrozen) {
    // 5) Set-of-Mark 标号截图 + 自动清除覆盖层
    const marked = await shot(tabId, { format: 'jpeg', quality: 80, mark: true, markMax: 15 });
    const overlayLeft = await ev(tabId, "!!document.querySelector('[id$=\"_som_overlay\"]')");
    check('Set-of-Mark 标号截图与自动清理', marked.buf.length > 1000 && Array.isArray(marked.marks) && !overlayLeft, `marks=${marked.marks?.length || 0}`);

    // 6) 网络/Console 抓包 + Dialog 状态 + PDF 导出
    await netStart(tabId, { max: 50 });
    await consoleStart(tabId, { max: 50 });
    await ev(tabId, "console.log('agent-smoke-log'); fetch('/').catch(()=>{})");
    await waitFor(async () => {
      const nl = await netList(tabId, { limit: 10 });
      const cl = await consoleList(tabId, { limit: 10 });
      return nl.count > 0 && cl.count > 0;
    }, { timeoutMs: 4000, intervalMs: 80 });
    const nl = await netList(tabId, { limit: 20 });
    const cl = await consoleList(tabId, { limit: 20 });
    await netStop(tabId);
    await consoleStop(tabId);
    check('网络/Console 缓冲捕获', nl.count > 0 && cl.items.some((x) => x.text.includes('agent-smoke-log')), `net=${nl.count} console=${cl.count}`);

    const dlg = await dialogStatus(tabId);
    check('dialogStatus 弹窗状态', dlg && 'autoMode' in dlg);

    const pdfBuf = await printPdf(tabId, { pageRanges: '1' });
    check('Page.printToPDF 导出', pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-', `${Math.round(pdfBuf.length / 1024)}KB`);

    const scr = await scroll(tabId, 20, { mode: 'dom' });
    await scroll(tabId, -20, { mode: 'dom' });
    check('dom 模式安全滚动', scr && scr.scrolled === true && scr.via === 'dom');

    const dc = await domClick(tabId, 'body');
    check('domClick 零黄条点击', dc && dc.clicked === true && dc.via === 'dom');

    if (extV16Plus) {
      // 7) v1.6.0 Vue/React 兼容 dom.fill 测试（使用临时沙盒输入框并在 finally 清理）
      await ev(
        tabId,
        `(() => {
          let el = document.getElementById('__agent_smoke_fill_test');
          if (!el) {
            el = document.createElement('input');
            el.id = '__agent_smoke_fill_test';
            el.type = 'text';
            el.style.cssText = 'position:fixed;left:4px;top:4px;width:40px;height:20px;opacity:0.01;z-index:2147483647;';
            window.__agentSmokeFillEvents = [];
            el.addEventListener('input', () => window.__agentSmokeFillEvents.push('input'));
            el.addEventListener('change', () => window.__agentSmokeFillEvents.push('change'));
            document.body.appendChild(el);
          }
          return true;
        })()`,
      );
      try {
        const fillRes = await fill(tabId, '#__agent_smoke_fill_test', 'v16-smoke-ok');
        const fillCheck = await ev(
          tabId,
          `(() => {
            const el = document.getElementById('__agent_smoke_fill_test');
            return el ? { value: el.value, events: window.__agentSmokeFillEvents || [] } : null;
          })()`,
        );
        check(
          'dom.fill Vue/React 兼容输入 (无黄条)',
          fillRes?.filled === true &&
            fillRes?.via === 'dom' &&
            fillCheck?.value === 'v16-smoke-ok' &&
            fillCheck?.events?.includes('input') &&
            fillCheck?.events?.includes('change'),
          `via=${fillRes?.via || '?'} events=${JSON.stringify(fillCheck?.events || [])}`,
        );
      } finally {
        await ev(tabId, `(() => { document.getElementById('__agent_smoke_fill_test')?.remove(); delete window.__agentSmokeFillEvents; })()`).catch(() => {});
      }

      // 8) v1.6.0 静默音频提取 + 严格隔离清理
      try {
        const cap = await capturePageAudio(tabId, { allFrames: true, triggerPlay: true, waitMs: 450, timeoutMs: 30000 });
        const noBase64 = cap && !('base64' in cap) && !('data' in cap);
        const fileExists = !!(cap?.filePath && existsSync(cap.filePath));
        check(
          'capturePageAudio 静默捕获本地音频',
          cap?.success === true && typeof cap.filePath === 'string' && noBase64 && fileExists,
          `source=${cap?.source || '?'} size=${cap?.fileSize || 0}B`,
        );
        if (cap?.filePath) {
          const cln = await cleanupDownloadedAudio({ filePath: cap.filePath, downloadId: cap.downloadId });
          check(
            'cleanupDownloadedAudio 清理下载音频',
            cln?.success === true && cln.count >= 1 && !existsSync(cap.filePath),
            `deleted=${cln?.count || 0}`,
          );
        }
      } catch (e) {
        const msg = String(e?.message || e || '');
        if (!requireAudio && /未在页面或 iframe 中检测到音频资源/.test(msg)) {
          log(`  [跳过] 当前 tab(${tabId}) 未检测到音频资源（可用 --tab <音频页tabId> 验证真实音频捕获）`);
        } else {
          check('capturePageAudio 静默捕获本地音频', false, msg);
        }
      }

      let badCleanRejected = false;
      try {
        await cleanupDownloadedAudio({ filePath: '../bad.mp3' });
      } catch (e) {
        badCleanRejected = /403|拒绝|禁止|\.\./.test(String(e?.message || e || ''));
      }
      check('cleanupDownloadedAudio 越界路径拦截', badCleanRejected);

      if (extV18Plus) {
        const mAdd = await mockAdd(tabId, { urlPattern: '/__agent_smoke_mock__', json: { mocked: true, v: 18 }, status: 200 });
        const mHit = await ev(tabId, "fetch('/__agent_smoke_mock__').then(r => r.json()).catch(e => ({ err: String(e) }))");
        const mList = await mockList(tabId);
        await mockClear(tabId);
        check(
          'CDP Fetch Mock 请求拦截与 JSON 注入',
          mAdd?.added === true && mHit?.mocked === true && mHit?.v === 18 && mList?.rules?.[0]?.hits >= 1,
          `hits=${mList?.rules?.[0]?.hits || 0}`,
        );

        const tr = await trace({ limit: 10 });
        check('GET /trace 桥端追踪指标', tr?.ok === true && tr.summary?.count > 0, `p50=${tr.summary?.p50Ms}ms p95=${tr.summary?.p95Ms}ms`);

        let badDlRejected = false;
        try {
          await downloadCleanup({ filePath: '../bad.pdf' });
        } catch (e) {
          badDlRejected = /403|拒绝|禁止|\.\./.test(String(e?.message || e || ''));
        }
        check('downloadCleanup 越界路径拦截', badDlRejected);
      }
    } else {
      log(`\n  [提示] Edge 当前运行扩展 v${extVer}；在 edge://extensions/ 点一下「Agent Edge Bridge」刷新 🔄 即可激活 v2.2.1-beta 全部新特性。`);
    }
  } else {
    log('\n  [提示] Edge 当前运行扩展 v' + extVer + '；在 edge://extensions/ 点一下「Agent Edge Bridge」刷新 🔄 即可激活 v2.2.1-beta 全部新特性。');
  }

  await detach(tabId).catch(() => {});
  const detAll = await rpc('tab.detachAll', {}).then(() => true, () => false);
  check('tab.detachAll 能力', detAll, detAll ? '已支持' : '不支持');

  log(`\n${fail ? `✗ ${fail} 项失败` : '✓ 全部通过'}\n`);
  process.exit(fail ? 1 : 0);
};

main().catch((e) => {
  console.error('✗ 异常:', e.message);
  process.exit(1);
});
