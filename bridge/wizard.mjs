// wizard.mjs — 多客户端 MCP 自动探测与安全配置向导（零依赖 v2.2.1-beta）
//
// 支持客户端：
//   - antigravity  (~/.gemini/config/mcp_config.json)
//   - claude-code  (~/.claude.json)
//   - cursor       (~/.cursor/mcp.json)
//   - codex        (~/.codex/config.toml)
//   - windsurf     (~/.codeium/windsurf/mcp_config.json)

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStateDir } from './auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

export const SUPPORTED_CLIENTS = ['antigravity', 'claude-code', 'cursor', 'codex', 'windsurf'];

export function detectInstalledBrowsers(platform = process.platform) {
  const candidates =
    platform === 'win32'
      ? {
          edge: [
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ],
          chrome: [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ],
        }
      : platform === 'darwin'
        ? {
            edge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
            chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
          }
        : {
            edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'],
            chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
          };

  const found = { edge: null, chrome: null };
  for (const [browser, paths] of Object.entries(candidates)) {
    for (const p of paths) {
      if (p && existsSync(p)) {
        found[browser] = p;
        break;
      }
    }
  }
  return found;
}

export function getClientConfigSpec(client, home = homedir()) {
  switch (client) {
    case 'antigravity':
      return { id: 'antigravity', label: 'Antigravity', format: 'json', rootKey: 'mcpServers', path: join(home, '.gemini', 'config', 'mcp_config.json') };
    case 'claude-code':
      return { id: 'claude-code', label: 'Claude Code', format: 'json', rootKey: 'mcpServers', path: join(home, '.claude.json') };
    case 'cursor':
      return { id: 'cursor', label: 'Cursor', format: 'json', rootKey: 'mcpServers', path: join(home, '.cursor', 'mcp.json') };
    case 'codex':
      return { id: 'codex', label: 'Codex CLI', format: 'toml', rootKey: 'mcp_servers', path: join(home, '.codex', 'config.toml') };
    case 'windsurf':
      return { id: 'windsurf', label: 'Windsurf', format: 'json', rootKey: 'mcpServers', path: join(home, '.codeium', 'windsurf', 'mcp_config.json') };
    default:
      throw new Error(`不支持的客户端类型: ${client}（支持: ${SUPPORTED_CLIENTS.join(', ')}）`);
  }
}

export function buildServerEntries({
  browsers = ['edge'],
  mode = 'npx',
  mcpScriptPath = join(HERE, 'mcp-server.mjs'),
  nodePath = 'node',
} = {}) {
  const list = Array.isArray(browsers) && browsers.length ? browsers : ['edge'];
  const entries = {};
  for (const b of list) {
    const norm = b === 'chrome' ? 'chrome' : 'edge';
    const serverName = norm === 'chrome' ? 'chrome-bridge' : 'edge-bridge';
    if (mode === 'local') {
      entries[serverName] = {
        command: nodePath,
        args: [resolve(mcpScriptPath)],
        env: { BRIDGE_BROWSER: norm },
      };
    } else {
      entries[serverName] = {
        command: 'npx',
        args: ['-y', 'agent-edge-bridge', 'mcp'],
        env: { BRIDGE_BROWSER: norm },
      };
    }
  }
  return entries;
}

function tomlString(v) {
  return JSON.stringify(String(v));
}

export function mergeTomlMcpServers(existingContent, serverEntries) {
  let content = String(existingContent || '');
  for (const [name, cfg] of Object.entries(serverEntries)) {
    const header = `[mcp_servers.${name}]`;
    const envHeader = `[mcp_servers.${name}.env]`;
    // Remove existing blocks for this server cleanly before appending updated block
    const removeSection = (text, serverName, isEnv) => {
      const escName = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const keyPart = `(?:${escName}|"${escName}"|'${escName}')`;
      const suffix = isEnv ? '\\.(?:env|"env"|\'env\')' : '';
      const re = new RegExp(`(^|\\r?\\n)[ \\t]*\\[mcp_servers\\.${keyPart}${suffix}\\][ \\t]*(?:#[^\\r\\n]*)?(?=\\r?\\n|$)[\\s\\S]*?(?=\\r?\\n[ \\t]*\\[|$)`, 'g');
      return text.replace(re, '');
    };
    content = removeSection(content, name, true);
    content = removeSection(content, name, false);

    const lines = [
      header,
      `command = ${tomlString(cfg.command)}`,
      `args = [${(cfg.args || []).map(tomlString).join(', ')}]`,
    ];
    if (cfg.env && Object.keys(cfg.env).length > 0) {
      lines.push('', envHeader);
      for (const [k, v] of Object.entries(cfg.env)) {
        lines.push(`${k} = ${tomlString(v)}`);
      }
    }
    const trimmed = content.trimEnd();
    content = trimmed ? `${trimmed}\n\n${lines.join('\n')}\n` : `${lines.join('\n')}\n`;
  }
  return content;
}

export function mergeJsonMcpServers(existingContent, rootKey, serverEntries) {
  let parsed = {};
  const trimmed = String(existingContent || '').trim();
  if (trimmed) {
    parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('现有配置文件根节点不是 JSON 对象');
    }
  }
  if (!parsed[rootKey] || typeof parsed[rootKey] !== 'object' || Array.isArray(parsed[rootKey])) {
    parsed[rootKey] = {};
  }
  for (const [name, cfg] of Object.entries(serverEntries)) {
    parsed[rootKey][name] = cfg;
  }
  return JSON.stringify(parsed, null, 2) + '\n';
}

export function applyClientConfig({
  client,
  home = homedir(),
  browsers = ['edge'],
  mode = 'npx',
  mcpScriptPath = join(HERE, 'mcp-server.mjs'),
  nodePath = 'node',
  dryRun = false,
} = {}) {
  const spec = getClientConfigSpec(client, home);
  const serverEntries = buildServerEntries({ browsers, mode, mcpScriptPath, nodePath });
  const existed = existsSync(spec.path);
  const existingContent = existed ? readFileSync(spec.path, 'utf8') : '';

  const nextContent =
    spec.format === 'toml'
      ? mergeTomlMcpServers(existingContent, serverEntries)
      : mergeJsonMcpServers(existingContent, spec.rootKey, serverEntries);

  let backupPath = null;
  if (!dryRun) {
    mkdirSync(dirname(spec.path), { recursive: true });
    if (existed) {
      backupPath = `${spec.path}.bak`;
      copyFileSync(spec.path, backupPath);
    }
    writeFileSync(spec.path, nextContent, 'utf8');
  }

  return {
    ok: true,
    client: spec.id,
    label: spec.label,
    path: spec.path,
    format: spec.format,
    existed,
    backupPath,
    dryRun,
    servers: Object.keys(serverEntries),
    preview: dryRun ? nextContent : undefined,
  };
}

export function exportUnpackedExtension({
  sourceDir = join(ROOT, 'extension'),
  targetDir = join(getStateDir(), 'extension'),
  dryRun = false,
} = {}) {
  const src = resolve(sourceDir);
  const dst = resolve(targetDir);
  if (!existsSync(join(src, 'manifest.json'))) {
    throw new Error(`找不到源扩展目录: ${src}`);
  }
  const manifest = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8'));
  if (!dryRun && src !== dst) {
    mkdirSync(dirname(dst), { recursive: true });
    if (existsSync(dst)) {
      rmSync(dst, { recursive: true, force: true });
    }
    cpSync(src, dst, { recursive: true });
  }
  return {
    ok: true,
    sourceDir: src,
    targetDir: dst,
    version: manifest.version_name || manifest.version,
    dryRun,
  };
}
