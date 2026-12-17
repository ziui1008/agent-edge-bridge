// service.mjs — 跨平台用户级守护进程管理（零依赖 v2.2.1-beta）
//
// 统一支持：
//   - Windows: 计划任务 Agent-Edge-Bridge（wscript.exe + bridge-hidden.vbs，免管理员无黑框）
//   - macOS:   launchd LaunchAgent (~/Library/LaunchAgents/io.github.ziui1008.agent-edge-bridge.plist)
//   - Linux:   systemd --user (~/.config/systemd/user/agent-edge-bridge.service)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStateDir } from './auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const WIN_TASK_NAME = 'Agent-Edge-Bridge';
export const MAC_LABEL = 'io.github.ziui1008.agent-edge-bridge';
export const LINUX_SERVICE_NAME = 'agent-edge-bridge.service';

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function systemdQuote(s) {
  const str = String(s);
  if (/^[A-Za-z0-9_./:@=-]+$/.test(str)) return str;
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function getServiceDescriptor({
  platform = process.platform,
  home = homedir(),
  nodePath = process.execPath,
  bridgeDir = HERE,
  wsPort = 9223,
  httpPort = 9224,
  preferBrowser = 'edge',
  authMode = 'dual',
} = {}) {
  const absBridgeDir = resolve(bridgeDir);
  const bridgeEntry = join(absBridgeDir, 'bridge.mjs');
  const logDir = join(getStateDir(home), 'logs');
  const logFile = join(logDir, 'bridge.log');
  const errFile = join(logDir, 'bridge.log.err');

  const extraArgs = [
    '--port',
    String(wsPort),
    '--http',
    String(httpPort),
    '--prefer-browser',
    String(preferBrowser || 'edge'),
    '--log',
    logFile,
  ];
  if (authMode === 'strict') extraArgs.push('--strict-auth');
  else if (authMode === 'none' || authMode === 'compat-v1-no-auth') extraArgs.push('--compat-v1-no-auth');

  if (platform === 'darwin') {
    const plistPath = join(home, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
    // 传 --no-stdout-log 避免同时被 --log 轮转写入和 StandardOutPath 重定向双写
    const programArgs = [nodePath, bridgeEntry, ...extraArgs, '--no-stdout-log'];
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${xmlEscape(MAC_LABEL)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      ...programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`),
      '  </array>',
      '  <key>WorkingDirectory</key>',
      `  <string>${xmlEscape(absBridgeDir)}</string>`,
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <dict>',
      '    <key>SuccessfulExit</key>',
      '    <false/>',
      '  </dict>',
      '  <key>ThrottleInterval</key>',
      '  <integer>5</integer>',
      '  <key>StandardOutPath</key>',
      `  <string>${xmlEscape(logFile)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${xmlEscape(errFile)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    return { platform, manager: 'launchd', name: MAC_LABEL, path: plistPath, logDir, logFile, errFile, content };
  }

  if (platform === 'linux') {
    const unitPath = join(home, '.config', 'systemd', 'user', LINUX_SERVICE_NAME);
    const execLine = [nodePath, bridgeEntry, ...extraArgs].map(systemdQuote).join(' ');
    const content = [
      '[Unit]',
      'Description=Agent Edge Bridge Local Browser Control Daemon',
      'After=network.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${systemdQuote(absBridgeDir)}`,
      `ExecStart=${execLine}`,
      'Restart=on-failure',
      'RestartSec=3',
      'Environment=NODE_ENV=production',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return { platform, manager: 'systemd-user', name: LINUX_SERVICE_NAME, path: unitPath, logDir, logFile, errFile, content };
  }

  // Default: win32
  const vbsPath = join(absBridgeDir, 'bridge-hidden.vbs');
  const ps1Path = join(absBridgeDir, 'install-autostart.ps1');
  const vbsArgs = [`"${vbsPath}"`, '--port', String(wsPort), '--http', String(httpPort)];
  if (preferBrowser) vbsArgs.push('--prefer-browser', String(preferBrowser));
  if (authMode === 'strict') vbsArgs.push('--strict-auth');
  else if (authMode === 'none') vbsArgs.push('--compat-v1-no-auth');
  const content = JSON.stringify(
    {
      taskName: WIN_TASK_NAME,
      execute: 'wscript.exe',
      argument: vbsArgs.join(' '),
      workingDirectory: absBridgeDir,
      installerScript: ps1Path,
      trigger: 'AtLogOn (Current User, Limited)',
      wsPort,
      httpPort,
      preferBrowser,
      authMode,
    },
    null,
    2,
  );
  return {
    platform: 'win32',
    manager: 'schtasks',
    name: WIN_TASK_NAME,
    path: ps1Path,
    vbsPath,
    logDir,
    logFile,
    errFile,
    content,
  };
}

export function getServiceStatus(opts = {}) {
  const desc = getServiceDescriptor(opts);
  if (desc.platform === 'win32') {
    const r = spawnSync('schtasks', ['/Query', '/TN', WIN_TASK_NAME, '/FO', 'LIST'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const installed = r.status === 0;
    const raw = (r.stdout || r.stderr || '').trim();
    const running = installed && /Running|正在运行/i.test(raw);
    return {
      ok: true,
      platform: 'win32',
      manager: 'schtasks',
      name: WIN_TASK_NAME,
      installed,
      running,
      detail: installed ? `计划任务 ${WIN_TASK_NAME} 已注册` : `计划任务 ${WIN_TASK_NAME} 未安装`,
    };
  }

  if (desc.platform === 'darwin') {
    const installed = existsSync(desc.path);
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    const r = spawnSync('launchctl', ['list', MAC_LABEL], { encoding: 'utf8', timeout: 5000 });
    const running = r.status === 0;
    return {
      ok: true,
      platform: 'darwin',
      manager: 'launchd',
      name: MAC_LABEL,
      path: desc.path,
      installed,
      running,
      detail: installed ? `LaunchAgent ${MAC_LABEL} (${running ? '已加载' : '已写入未加载'}, uid=${uid})` : 'LaunchAgent 未安装',
    };
  }

  // linux
  const installed = existsSync(desc.path);
  const r = spawnSync('systemctl', ['--user', 'is-active', LINUX_SERVICE_NAME], { encoding: 'utf8', timeout: 5000 });
  const state = (r.stdout || '').trim();
  const running = r.status === 0 && state === 'active';
  return {
    ok: true,
    platform: 'linux',
    manager: 'systemd-user',
    name: LINUX_SERVICE_NAME,
    path: desc.path,
    installed,
    running,
    detail: installed ? `systemd --user ${LINUX_SERVICE_NAME} (${state || 'inactive'})` : 'systemd --user 服务未安装',
  };
}

export function installService(opts = {}) {
  const desc = getServiceDescriptor(opts);
  if (desc.platform === 'win32') {
    if (!existsSync(desc.path)) {
      throw new Error(`找不到 Windows 自启安装脚本: ${desc.path}`);
    }
    const psArgs = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      desc.path,
      '-Port',
      String(opts.wsPort || 9223),
      '-Http',
      String(opts.httpPort || 9224),
    ];
    if (opts.preferBrowser) psArgs.push('-PreferBrowser', String(opts.preferBrowser));
    if (opts.authMode) psArgs.push('-AuthMode', String(opts.authMode));
    const r = spawnSync('powershell', psArgs, { encoding: 'utf8', timeout: 25000, windowsHide: true });
    if (r.status !== 0) {
      throw new Error(`Windows 计划任务注册失败: ${(r.stderr || r.stdout || '').trim()}`);
    }
    return {
      ok: true,
      installed: true,
      platform: 'win32',
      manager: 'schtasks',
      name: WIN_TASK_NAME,
      output: (r.stdout || '').trim(),
    };
  }

  mkdirSync(dirname(desc.path), { recursive: true });
  mkdirSync(desc.logDir, { recursive: true });
  writeFileSync(desc.path, desc.content, 'utf8');

  if (desc.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    const domain = uid ? `gui/${uid}` : '';
    if (domain) {
      spawnSync('launchctl', ['bootout', domain, desc.path], { encoding: 'utf8', timeout: 5000 });
      const boot = spawnSync('launchctl', ['bootstrap', domain, desc.path], { encoding: 'utf8', timeout: 8000 });
      if (boot.status !== 0) {
        const legacy = spawnSync('launchctl', ['load', '-w', desc.path], { encoding: 'utf8', timeout: 8000 });
        if (legacy.status !== 0) {
          throw new Error(`launchctl 加载失败: ${(boot.stderr || legacy.stderr || '').trim()}`);
        }
      }
    }
    return { ok: true, installed: true, platform: 'darwin', manager: 'launchd', name: MAC_LABEL, path: desc.path };
  }

  // linux
  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8', timeout: 8000 });
  if (reload.status !== 0) {
    throw new Error(`systemctl --user daemon-reload 失败: ${(reload.stderr || '').trim()}`);
  }
  const en = spawnSync('systemctl', ['--user', 'enable', '--now', LINUX_SERVICE_NAME], { encoding: 'utf8', timeout: 10000 });
  if (en.status !== 0) {
    throw new Error(`systemctl --user enable --now 失败: ${(en.stderr || '').trim()}`);
  }
  return { ok: true, installed: true, platform: 'linux', manager: 'systemd-user', name: LINUX_SERVICE_NAME, path: desc.path };
}

export function uninstallService(opts = {}) {
  const desc = getServiceDescriptor(opts);
  if (desc.platform === 'win32') {
    if (existsSync(desc.path)) {
      const r = spawnSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', desc.path, '-Uninstall', '-Http', String(opts.httpPort || 9224)],
        { encoding: 'utf8', timeout: 20000, windowsHide: true },
      );
      if (r.status !== 0) {
        throw new Error(`Windows 计划任务卸载失败: ${(r.stderr || r.stdout || '').trim()}`);
      }
      return { ok: true, uninstalled: true, platform: 'win32', manager: 'schtasks', name: WIN_TASK_NAME, output: (r.stdout || '').trim() };
    }
    spawnSync('schtasks', ['/Delete', '/TN', WIN_TASK_NAME, '/F'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return { ok: true, uninstalled: true, platform: 'win32', manager: 'schtasks', name: WIN_TASK_NAME };
  }

  if (desc.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    if (uid) spawnSync('launchctl', ['bootout', `gui/${uid}`, desc.path], { encoding: 'utf8', timeout: 5000 });
    else spawnSync('launchctl', ['unload', '-w', desc.path], { encoding: 'utf8', timeout: 5000 });
    if (existsSync(desc.path)) unlinkSync(desc.path);
    return { ok: true, uninstalled: true, platform: 'darwin', manager: 'launchd', name: MAC_LABEL, path: desc.path };
  }

  spawnSync('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE_NAME], { encoding: 'utf8', timeout: 8000 });
  if (existsSync(desc.path)) unlinkSync(desc.path);
  spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8', timeout: 8000 });
  return { ok: true, uninstalled: true, platform: 'linux', manager: 'systemd-user', name: LINUX_SERVICE_NAME, path: desc.path };
}
