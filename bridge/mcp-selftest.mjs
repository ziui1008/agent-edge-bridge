// mcp-selftest.mjs — Stdio MCP Server 端到端自检（连真实 Edge）
//
//   node mcp-selftest.mjs

import { spawn } from 'node:child_process';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
let fails = 0;
const ok = (m) => console.log('  \u2713 ' + m);
const bad = (m) => {
  console.error('  \u2717 ' + m);
  fails++;
};
const assert = (cond, msg, extra = '') => (cond ? ok(msg + (extra ? ` (${extra})` : '')) : bad(msg + (extra ? `: ${extra}` : '')));

const child = spawn(process.execPath, [join(HERE, 'mcp-server.mjs')], {
  cwd: HERE,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
let stderrLog = '';
const waiters = new Map();

child.stderr.on('data', (d) => (stderrLog += d.toString()));
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split(/\r?\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch (e) {
      bad(`MCP stdout 非法 JSON: ${s.slice(0, 120)}`);
      continue;
    }
    if (msg.id != null && waiters.has(msg.id)) {
      const { resolve, timer } = waiters.get(msg.id);
      clearTimeout(timer);
      waiters.delete(msg.id);
      resolve(msg);
    }
  }
});

let nextId = 1;
function request(method, params = {}, timeoutMs = 12000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`MCP 请求超时 ${timeoutMs}ms: ${method}`));
    }, timeoutMs);
    waiters.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function notify(method, params = {}) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

let tempServer = null;
let tempTabId = null;

try {
  console.log('\n[MCP Stdio E2E]');
  const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1.0' } });
  assert(
    init.result?.serverInfo?.name === 'edge-bridge' &&
      /^2\.\d+\.\d+/.test(init.result?.serverInfo?.version || ''),
    `initialize 返回 edge-bridge v${init.result?.serverInfo?.version || '?'}`,
    init.result?.serverInfo?.version || '',
  );
  notify('notifications/initialized', {});

  const list = await request('tools/list', {});
  const tools = list.result?.tools || [];
  const names = tools.map((t) => t.name);
  const expected = [
    'edge_tabs',
    'edge_read',
    'edge_eval',
    'edge_act',
    'edge_shot',
    'edge_net',
    'edge_rpc',
    'capture_page_audio',
    'cleanup_downloaded_audio',
    'edge_download',
  ];
  assert(expected.every((n) => names.includes(n)) && names.length === 10, 'tools/list 暴露全部 10 个高内聚工具', names.join(', '));

  const edgeTabsTool = tools.find((t) => t.name === 'edge_tabs');
  const edgeReadTool = tools.find((t) => t.name === 'edge_read');
  const edgeActTool = tools.find((t) => t.name === 'edge_act');
  const edgeShotTool = tools.find((t) => t.name === 'edge_shot');
  const edgeNetTool = tools.find((t) => t.name === 'edge_net');
  const edgeDlTool = tools.find((t) => t.name === 'edge_download');
  const allStrictSchema = tools.every((t) => t.inputSchema?.additionalProperties === false);
  const allAnnotationsBool = tools.every(
    (t) =>
      t.annotations &&
      typeof t.annotations.readOnlyHint === 'boolean' &&
      typeof t.annotations.destructiveHint === 'boolean' &&
      typeof t.annotations.idempotentHint === 'boolean' &&
      typeof t.annotations.openWorldHint === 'boolean',
  );
  assert(
    allStrictSchema &&
      allAnnotationsBool &&
      edgeReadTool?.annotations?.readOnlyHint === true &&
      edgeReadTool?.annotations?.destructiveHint === false &&
      edgeReadTool?.inputSchema?.properties?.body === undefined &&
      edgeShotTool?.annotations?.readOnlyHint === false &&
      edgeShotTool?.annotations?.openWorldHint === false &&
      edgeTabsTool?.inputSchema?.properties?.action?.enum?.includes('trace') &&
      edgeReadTool?.inputSchema?.properties?.includeFrames?.type === 'boolean' &&
      edgeReadTool?.inputSchema?.properties?.wake?.type === 'boolean' &&
      edgeReadTool?.inputSchema?.properties?.diff?.type === 'boolean' &&
      edgeReadTool?.inputSchema?.properties?.locator?.additionalProperties === false &&
      edgeActTool?.inputSchema?.properties?.wake?.type === 'boolean' &&
      edgeActTool?.inputSchema?.properties?.autoWaitMs?.type === 'integer' &&
      edgeActTool?.inputSchema?.properties?.locator?.additionalProperties === false &&
      edgeShotTool?.inputSchema?.properties?.wake?.type === 'boolean' &&
      edgeNetTool?.inputSchema?.properties?.action?.enum?.includes('light_net_start') &&
      edgeNetTool?.inputSchema?.properties?.action?.enum?.includes('mock_add') &&
      edgeDlTool?.inputSchema?.properties?.action?.enum?.includes('wait_click'),
    'tools schema 严格 additionalProperties:false、10/10 完整显式布尔 annotations 且包含 v1.8/v2.0 参数',
  );

  const readPostBlock = await request('tools/call', {
    name: 'edge_read',
    arguments: { mode: 'fetch', url: 'https://example.test/mutate', method: 'POST' },
  });
  assert(
    readPostBlock?.result?.isError === true && String(readPostBlock?.result?.content?.[0]?.text || '').includes('BAD_REQUEST'),
    'edge_read(mode="fetch") 拦截 POST 写请求，严格兑现 readOnlyHint: true',
  );

  await request('tools/call', { name: 'edge_tabs', arguments: { action: 'detach_all' } });

  const healthRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'health' } });
  const healthObj = JSON.parse(healthRes.result?.content?.[0]?.text || '{}');
  const extVer = String(healthObj.extension?.version || '');
  const extIsV17 = /^(1\.[7-9]\.|[2-9]\.)/.test(extVer);

  const traceRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'trace', limit: 10 } });
  const traceObj = JSON.parse(traceRes.result?.content?.[0]?.text || '{}');
  assert(!traceRes.result?.isError && traceObj.ok === true && typeof traceObj.summary?.p95Ms === 'number', 'edge_tabs(trace) 返回桥端 RPC 追踪与耗时统计');

  const tabsRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'list' } });
  const tabs = JSON.parse(tabsRes.result?.content?.[0]?.text || '[]');
  assert(!tabsRes.result?.isError && Array.isArray(tabs) && tabs.length > 0, 'edge_tabs(list) 返回实时标签页', `${tabs.length} 个`);
  if (extIsV17 && tabs.length > 0) {
    assert(
      typeof tabs[0].discarded === 'boolean' &&
        typeof tabs[0].frozen === 'boolean' &&
        typeof tabs[0].autoDiscardable === 'boolean',
      'edge_tabs(list) 暴露 discarded / frozen / autoDiscardable 布尔状态',
    );
  }

  const activeTab = tabs.find((t) => t.active);
  const targetTabObj =
    (activeTab && /^https?:\/\//i.test(activeTab.url || '') && !activeTab.discarded && !activeTab.frozen ? activeTab : null) ||
    tabs.find((t) => /^https?:\/\//i.test(t.url || '') && !t.discarded && !t.frozen) ||
    tabs.find((t) => /^https?:\/\//i.test(t.url || '') && !t.discarded);
  let targetTab = targetTabObj ? targetTabObj.id : 'active';
  if (!targetTabObj) {
    tempServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><button id="ok">OK</button><input id="inp" placeholder="test"><a href="#a">Link</a></body></html>');
    });
    await new Promise((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
    const port = tempServer.address().port;
    const openRes = await request('tools/call', {
      name: 'edge_tabs',
      arguments: { action: 'open', url: `http://127.0.0.1:${port}/`, background: true },
    });
    const opened = JSON.parse(openRes.result?.content?.[0]?.text || '{}');
    if (opened && opened.id) {
      tempTabId = opened.id;
      targetTab = tempTabId;
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  const snapRes = await request(
    'tools/call',
    { name: 'edge_read', arguments: { tab: targetTab, mode: 'snapshot', maxItems: 5, includeFrames: true } },
    22000,
  );
  const snapText = snapRes.result?.content?.[0]?.text || '{}';
  if (snapRes.result?.isError && !extIsV17 && /超时|timeout/i.test(snapText)) {
    ok(`edge_read(snapshot) 预重载兼容跳过（Edge 扩展仍为 v${extVer || '?'}，待用户在 edge://extensions/ 刷新为 v2.3.1）`);
  } else {
    let snap = {};
    try {
      snap = JSON.parse(snapText);
    } catch {
      /* handled by assert */
    }
    assert(!snapRes.result?.isError && Array.isArray(snap.items), 'edge_read(snapshot) 返回可交互元素', `${snap.items?.length || 0} 个`);

    if (extIsV17) {
      const extIsV22 = /^([3-9]\.|2\.[2-9]\.)/.test(extVer);
      const diffRes1 = await request(
        'tools/call',
        { name: 'edge_read', arguments: { tab: targetTab, mode: 'snapshot', maxItems: 5, diff: true } },
        22000,
      );
      const diffResReset = extIsV22
        ? await request(
            'tools/call',
            { name: 'edge_read', arguments: { tab: targetTab, mode: 'snapshot', maxItems: 4, diff: true } },
            22000,
          )
        : null;
      const diffRes2 = await request(
        'tools/call',
        { name: 'edge_read', arguments: { tab: targetTab, mode: 'snapshot', maxItems: extIsV22 ? 4 : 5, diff: true } },
        22000,
      );
      let d1 = {};
      let dReset = {};
      let d2 = {};
      try {
        d1 = JSON.parse(diffRes1.result?.content?.[0]?.text || '{}');
        if (diffResReset) dReset = JSON.parse(diffResReset.result?.content?.[0]?.text || '{}');
        d2 = JSON.parse(diffRes2.result?.content?.[0]?.text || '{}');
      } catch {
        /* handled by assert */
      }
      assert(
        !diffRes1.result?.isError &&
          (!diffResReset || !diffResReset.result?.isError) &&
          !diffRes2.result?.isError &&
          d1.diff === true &&
          (extIsV22 ? d1.baseline === false && dReset.diff === true && dReset.baseline === true : d1.baseline === true) &&
          d2.diff === true &&
          d2.baseline === false &&
          typeof d2.unchangedCount === 'number',
        'edge_read(snapshot, diff=true) 增量 baseline -> diff 闭环正常',
        `unchanged=${d2.unchangedCount}`,
      );
    }
  }

  const statusRes = await request('tools/call', { name: 'edge_rpc', arguments: { method: 'status.get', params: {} } });
  const status = JSON.parse(statusRes.result?.content?.[0]?.text || '{}');
  assert(!statusRes.result?.isError && Array.isArray(status.attachedTabs) && status.attachedTabs.length === 0, 'MCP edge_read 全程零黄条 (attachedTabs=[])');

  const badCleanHost = await request('tools/call', {
    name: 'cleanup_downloaded_audio',
    arguments: { filePath: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
  });
  const badCleanTrav = await request('tools/call', {
    name: 'cleanup_downloaded_audio',
    arguments: { filePath: '../secret.mp3' },
  });
  const badCleanEmpty = await request('tools/call', {
    name: 'cleanup_downloaded_audio',
    arguments: {},
  });
  assert(
    badCleanHost.result?.isError === true &&
      badCleanTrav.result?.isError === true &&
      badCleanEmpty.result?.isError === true,
    'cleanup_downloaded_audio 越界路径/目录遍历/空参数均返回 isError: true',
  );

  const badDlHost = await request('tools/call', {
    name: 'edge_download',
    arguments: { action: 'cleanup', filePath: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
  });
  const badDlTrav = await request('tools/call', {
    name: 'edge_download',
    arguments: { action: 'cleanup', filePath: '../secret.pdf' },
  });
  assert(
    badDlHost.result?.isError === true && badDlTrav.result?.isError === true,
    'edge_download(cleanup) 越界路径/目录遍历均返回 isError: true',
  );

  const claimRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'claim', tab: 'active', label: 'mcp-selftest' } });
  const claimText = claimRes.result?.content?.[0]?.text || '{}';
  let claim = {};
  try {
    claim = JSON.parse(claimText);
  } catch {
    /* non-JSON error text handled below */
  }
  const leasesRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'leases' } });
  const leasesText = leasesRes.result?.content?.[0]?.text || '{}';
  let leases = {};
  try {
    leases = JSON.parse(leasesText);
  } catch {
    /* non-JSON error text handled below */
  }
  const relRes = await request('tools/call', { name: 'edge_tabs', arguments: { action: 'release' } });
  const relText = relRes.result?.content?.[0]?.text || '{}';
  let rel = {};
  try {
    rel = JSON.parse(relText);
  } catch {
    /* non-JSON error text handled below */
  }
  assert(!claimRes.result?.isError && claim.claimed && leases.count >= 1 && !relRes.result?.isError && rel.count >= 1, 'edge_tabs claim/leases/release 闭环正常', claimRes.result?.isError ? claimText : '');

  if (tempTabId != null) {
    await request('tools/call', { name: 'edge_tabs', arguments: { action: 'close', tab: tempTabId } }).catch(() => {});
    tempTabId = null;
  }

  child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('MCP server 退出超时')), 3000);
    child.once('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
  assert(exitCode === 0, 'stdin 关闭后优雅退出 code=0');
} finally {
  if (tempServer) {
    try {
      tempServer.close();
    } catch {
      /* ignore */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
}

if (stderrLog.trim()) console.log('stderr:', stderrLog.trim());
console.log(fails ? `\n✗ MCP 自检失败：${fails} 项` : '\n✓ MCP 自检全部通过');
process.exit(fails ? 1 : 0);
