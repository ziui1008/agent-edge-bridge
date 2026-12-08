// smoke.mjs — 对真实 Edge 浏览器跑一遍端到端关键路径（v1.5.0）
//
//   node smoke.mjs [tabId]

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
  waitFor,
  rpc,
  detach,
  pageFetch,
  storageGet,
  netStart,
  netList,
  netStop,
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
  const h = await ensureReady({ autoStart: true, waitSec: 6 });
  const extVer = h.extension?.version || '?';
  const extModern = /^1\.[345]\./.test(extVer);
  check('桥在线', h.ok === true && /^1\.5\./.test(h.version || ''), `bridge v${h.version} node ${h.node}`);
  check('扩展已连接', h.extensionConnected === true, `ext v${extVer}${h.extensionCount > 1 ? ` (共${h.extensionCount}实例)` : ''}`);

  const tabs = await listTabs();
  check('能列 tab', Array.isArray(tabs) && tabs.length > 0, `${tabs.length} 个`);

  let tabId = Number(process.argv[2]);
  if (!tabId) {
    const httpTab = tabs.find((t) => /^https?:/.test(t.url || '') && t.active) || tabs.find((t) => /^https?:/.test(t.url || ''));
    if (!httpTab) die('没有可用的 http(s) 标签页，请先在 Edge 打开一个普通网页');
    tabId = httpTab.id;
  }
  log(`\n  目标 tab: ${tabId}\n`);

  // 1) 无黄条只读通道 + Snapshot 2.0
  const rd = await domRead(tabId, { maxChars: 200 });
  const nativeLight = !rd._fallback;
  check('domRead 只读探测', typeof rd?.title === 'string', nativeLight ? '原生 scripting 无黄条' : '兼容降级');

  const snap = await snapshot(tabId, { max: 20 });
  check('domSnapshot 元素扫描', Array.isArray(snap?.items) && snap.items.length > 0, `${snap?.items?.length || 0} 个元素 (frames=${snap?.frameCount || 0}, ref=${snap?.items?.[0]?.ref || 'none'})`);

  if (extModern) {
    const st = await storageGet(tabId, { maxKeys: 10 });
    check('storageGet 无黄条只读', typeof st?.total === 'number', `localStorage keys=${st?.total}`);

    const fRes = await pageFetch(tabId, '/', { maxChars: 300 });
    check('pageFetch 同源请求无黄条', typeof fRes?.status === 'number' && fRes.status > 0, `HTTP ${fRes?.status}`);

    // 确认以上只读操作全程没有附着 debugger（零黄条）
    const stBeforeAttach = await rpc('status.get', {});
    check('只读全链路零黄条验证', Array.isArray(stBeforeAttach.attachedTabs) && stBeforeAttach.attachedTabs.length === 0);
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

  if (extModern) {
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
  } else {
    log('\n  [提示] Edge 当前运行扩展 v' + extVer + '；在 edge://extensions/ 点一下「Agent Edge Bridge」刷新 🔄 即可激活 v1.3.0 全部新特性。');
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
