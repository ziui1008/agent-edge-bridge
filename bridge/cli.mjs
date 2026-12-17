#!/usr/bin/env node
// cli.mjs — `npx agent-edge-bridge` 零克隆分发统一入口（v2.2.1-beta）
//
// 用法：
//   npx agent-edge-bridge init [--yes] [--dir <path>] [--client <antigravity|claude-code|cursor|codex|windsurf|all|none>] [--browser <edge|chrome|both>] [--mode <npx|local>] [--no-service] [--dry-run]
//   npx -y agent-edge-bridge mcp
//   npx agent-edge-bridge wizard [--client <...>] [--browser <edge|chrome|both>] [--mode <npx|local>] [--dry-run]
//   npx agent-edge-bridge pack-extension [--out <file.zip>] [--check]
//   npx agent-edge-bridge <start|stop|restart|health|doctor|trace|token|service|tabs|...>  (委托给 ctl.mjs)

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ensureLocalTokenFile, getStateDir } from './auth.mjs';
import { packExtension } from './pack-extension.mjs';
import { installService } from './service.mjs';
import {
  SUPPORTED_CLIENTS,
  applyClientConfig,
  detectInstalledBrowsers,
  exportUnpackedExtension,
  getClientConfigSpec,
} from './wizard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function argOf(args, flag, def = '') {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return def;
}

function parseBrowserSelection(raw, detected) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'both' || v === 'all') return ['edge', 'chrome'];
  if (v === 'edge') return ['edge'];
  if (v === 'chrome') return ['chrome'];
  const out = [];
  if (detected.edge) out.push('edge');
  if (detected.chrome) out.push('chrome');
  return out.length ? out : ['edge'];
}

function parseClientSelection(raw, home) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v || v === 'auto') {
    const found = SUPPORTED_CLIENTS.filter((c) => {
      const spec = getClientConfigSpec(c, home);
      return existsSync(spec.path) || existsSync(dirname(spec.path));
    });
    return found.length ? found : ['antigravity'];
  }
  if (v === 'none') return [];
  if (v === 'all') return [...SUPPORTED_CLIENTS];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function runInit(args) {
  const yes = args.includes('--yes') || args.includes('-y');
  const dryRun = args.includes('--dry-run');
  const noService = args.includes('--no-service');
  const asJson = args.includes('--json');
  const home = argOf(args, '--home', homedir());
  const stateDir = getStateDir(home);
  const extTargetDir = argOf(args, '--dir', join(stateDir, 'extension'));
  const mode = argOf(args, '--mode', 'npx') === 'local' ? 'local' : 'npx';
  const detected = detectInstalledBrowsers();

  let browserFlag = argOf(args, '--browser', '');
  let clientFlag = argOf(args, '--client', '');

  if (!yes && !asJson && process.stdin.isTTY && !browserFlag && !clientFlag) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const defBrowser = detected.edge && detected.chrome ? 'both' : detected.chrome && !detected.edge ? 'chrome' : 'edge';
      const bAns = (await rl.question(`目标浏览器 [edge / chrome / both] (默认 ${defBrowser}): `)).trim();
      browserFlag = bAns || defBrowser;
      const cAns = (await rl.question(`配置 MCP 客户端 [${SUPPORTED_CLIENTS.join(',')} / all / auto / none] (默认 auto): `)).trim();
      clientFlag = cAns || 'auto';
    } finally {
      rl.close();
    }
  }

  const browsers = parseBrowserSelection(browserFlag, detected);
  const clients = parseClientSelection(clientFlag, home);

  const extRes = exportUnpackedExtension({
    sourceDir: join(ROOT, 'extension'),
    targetDir: extTargetDir,
    dryRun,
  });

  const tokenPath = join(stateDir, 'token');
  const tokenRes = dryRun
    ? { path: tokenPath, created: !existsSync(tokenPath), dryRun: true }
    : (() => {
        const t = ensureLocalTokenFile(tokenPath);
        return { path: t.path, created: t.created, length: t.token.length };
      })();

  let durableBridgeDir = HERE;
  // npx 临时缓存目录容易被清理，安装自启服务或写入 --mode local 配置前先将 bridge/ 持久化复制到 ~/.agent-edge-bridge/bridge
  if (!dryRun && /[\\/]_npx[\\/]/i.test(HERE) && (!noService || mode === 'local')) {
    const targetBridgeDir = join(stateDir, 'bridge');
    mkdirSync(targetBridgeDir, { recursive: true });
    for (const name of readdirSync(HERE)) {
      if (/\.(log|err|pid)(\.\d+)?$/i.test(name)) continue;
      const srcFile = join(HERE, name);
      try {
        copyFileSync(srcFile, join(targetBridgeDir, name));
      } catch {
        /* skip subdirectories if any */
      }
    }
    durableBridgeDir = targetBridgeDir;
  }

  const clientResults = [];
  for (const client of clients) {
    clientResults.push(
      applyClientConfig({
        client,
        home,
        browsers,
        mode,
        mcpScriptPath: join(durableBridgeDir, 'mcp-server.mjs'),
        dryRun,
      }),
    );
  }

  let serviceRes = { skipped: true };
  if (!noService && !dryRun) {
    try {
      serviceRes = installService({
        home,
        bridgeDir: durableBridgeDir,
        preferBrowser: browsers.includes('edge') ? 'edge' : 'chrome',
      });
    } catch (e) {
      serviceRes = { ok: false, error: String(e?.message || e) };
    }
  }

  const summary = {
    ok: true,
    dryRun,
    detectedBrowsers: detected,
    selectedBrowsers: browsers,
    extension: extRes,
    token: tokenRes,
    clients: clientResults,
    service: serviceRes,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`\nAgent Edge Bridge v${extRes.version} 初始化${dryRun ? '（Dry-Run 预览）' : '完成'}\n`);
  console.log(`  1. 解压缩扩展目录 : ${extRes.targetDir}`);
  console.log(`  2. 本机安全令牌   : ${tokenRes.path} (${tokenRes.created ? '已新建' : '已复用'})`);
  console.log(`  3. 目标浏览器     : ${browsers.join(', ')}`);
  if (clientResults.length) {
    console.log('  4. MCP 客户端配置 :');
    for (const c of clientResults) {
      console.log(`     - ${c.label}: ${c.path} [${c.servers.join(', ')}]${c.backupPath ? ` (已备份 .bak)` : ''}`);
    }
  } else {
    console.log('  4. MCP 客户端配置 : 已跳过');
  }
  if (serviceRes.skipped) {
    console.log('  5. 开机自启守护   : 已跳过 (--no-service / --dry-run)');
  } else if (serviceRes.ok) {
    console.log(`  5. 开机自启守护   : 已安装 (${serviceRes.manager}: ${serviceRes.name})`);
  } else {
    console.log(`  5. 开机自启守护   : 安装失败 (${serviceRes.error})`);
  }

  console.log('\n下一步：');
  if (browsers.includes('edge')) console.log(`  - 在 Edge 打开 edge://extensions/ → 开启「开发人员模式」→「加载解压缩的扩展」选择:\n      ${extRes.targetDir}`);
  if (browsers.includes('chrome')) console.log(`  - 在 Chrome 打开 chrome://extensions/ → 开启「开发者模式」→「加载已解压的扩展程序」选择:\n      ${extRes.targetDir}`);
  console.log('  - 运行 `npx agent-edge-bridge doctor`（或 `edge-ctl doctor`）验证全链路健康状态。\n');
}

function runWizard(args) {
  const dryRun = args.includes('--dry-run');
  const asJson = args.includes('--json');
  const home = argOf(args, '--home', homedir());
  const mode = argOf(args, '--mode', 'npx') === 'local' ? 'local' : 'npx';
  const detected = detectInstalledBrowsers();
  const browsers = parseBrowserSelection(argOf(args, '--browser', ''), detected);
  const clients = parseClientSelection(argOf(args, '--client', 'auto'), home);
  const results = clients.map((client) =>
    applyClientConfig({
      client,
      home,
      browsers,
      mode,
      mcpScriptPath: join(HERE, 'mcp-server.mjs'),
      dryRun,
    }),
  );
  if (asJson) {
    console.log(JSON.stringify({ ok: true, dryRun, browsers, results }, null, 2));
    return;
  }
  for (const r of results) {
    console.log(`[${dryRun ? 'DRY-RUN' : 'OK'}] ${r.label} -> ${r.path} (${r.servers.join(', ')})`);
    if (dryRun && r.preview) console.log(r.preview);
  }
}

function printHelp() {
  console.log(`Agent Edge Bridge CLI (v2.2.1-beta)

用法：
  agent-edge-bridge init [选项]          一键导出扩展、生成本机令牌、配置 MCP 客户端与开机自启
  agent-edge-bridge mcp                  以 Stdio 模式启动 MCP Server（供 MCP 客户端直接调用）
  agent-edge-bridge wizard [选项]        单独运行多客户端 MCP 配置向导（Antigravity/Claude Code/Cursor/Codex/Windsurf）
  agent-edge-bridge pack-extension       打包商店合规 MV3 扩展 ZIP 与 SHA256SUMS.txt
  agent-edge-bridge <edge-ctl 子命令>    直接透传给 edge-ctl（如 doctor / health / tabs / service / token / trace）

init / wizard 常用选项：
  --yes, -y                              非交互模式接受默认配置
  --client <list|all|auto|none>          指定客户端：${SUPPORTED_CLIENTS.join(',')}
  --browser <edge|chrome|both>           指定目标浏览器（默认自动探测）
  --mode <npx|local>                     MCP 启动方式（默认 npx）
  --dir <path>                           解压缩扩展导出目录（默认 ~/.agent-edge-bridge/extension）
  --no-service                           跳过开机自启守护安装
  --dry-run                              仅预览变更，不写入磁盘
  --json                                 以 JSON 输出结果
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    // 直接同进程导入 mcp-server.mjs，保持 Stdio 零额外输出、零多余进程开销
    await import('./mcp-server.mjs');
    return;
  }

  if (cmd === 'init') {
    await runInit(args.slice(1));
    return;
  }

  if (cmd === 'wizard') {
    runWizard(args.slice(1));
    return;
  }

  if (cmd === 'pack-extension') {
    const rest = args.slice(1);
    const res = packExtension({
      checkOnly: rest.includes('--check'),
      ...(argOf(rest, '--out', '') ? { outFile: argOf(rest, '--out', '') } : {}),
      ...(argOf(rest, '--extension', '') ? { extensionDir: argOf(rest, '--extension', '') } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  // 其余命令统一委托给 ctl.mjs
  const r = spawnSync(process.execPath, [join(HERE, 'ctl.mjs'), ...args], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

main().catch((err) => {
  console.error('✗', err?.message || err);
  process.exit(1);
});
