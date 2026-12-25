#!/usr/bin/env node
// verify-release.mjs — Agent Edge Bridge 发布不变量一键校验脚本（零依赖 v2.3.1）
//
// 校验清单：
//   1. 全模块版本号一致性（package.json / manifest.json / state.js / bridge.mjs / mcp-server.mjs / ctl.mjs / cli.mjs）
//   2. manifest.json version 严格 1-4 段数字合规
//   3. bridge/*.mjs 与 extension/**/*.js 全量 node --check 语法校验
//   4. 行尾与编码不变量（start-bridge.sh 纯 LF，所有 *.ps1 保留 UTF-8 BOM）
//   5. 隐私与本地绝对路径扫描（0 命中）
//   6. 扩展打包合规自检（pack-extension.mjs --check）
//   7. 可选 --mirror <dir>：校验 runtime 与目标镜像仓库的字节级 SHA256 一致性
//   8. 可选 --with-test：顺带执行 npm test

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packExtension } from './pack-extension.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function walkFiles(dir, { skipDirs = new Set(['node_modules', '.git', 'dist', 'store-submission']) } = {}) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (cur) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (skipDirs.has(ent.name)) continue;
        walk(join(cur, ent.name));
      } else if (ent.isFile()) {
        out.push(join(cur, ent.name));
      }
    }
  };
  walk(dir);
  out.sort();
  return out;
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function isRuntimeSyncFile(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  if (/\.(log|err|pid)(\.\d+)?$/i.test(norm)) return false;
  if (norm === 'package-lock.json') return false;
  return norm.startsWith('bridge/') || norm.startsWith('extension/') || norm === 'package.json';
}

export function runReleaseVerification({ rootDir = ROOT, mirrorDir = '', withTest = false } = {}) {
  const absRoot = resolve(rootDir);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: String(detail || '') });

  // 1. 版本一致性检查
  const pkgPath = join(absRoot, 'package.json');
  const manifestPath = join(absRoot, 'extension', 'manifest.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const expectedVer = String(pkg.version || '').trim();
  const manifestNumOk = /^\d+(?:\.\d+){0,3}$/.test(String(manifest.version || ''));
  const manifestDisplay = String(manifest.version_name || manifest.version || '').trim();
  add('manifest_numeric_version', manifestNumOk, `manifest.version=${manifest.version}`);

  const versionSources = [
    ['manifest', manifestDisplay],
    ['extension/src/state.js', (readFileSync(join(absRoot, 'extension', 'src', 'state.js'), 'utf8').match(/export const VERSION = '([^']+)'/) || [])[1] || ''],
    ['bridge/bridge.mjs', (readFileSync(join(absRoot, 'bridge', 'bridge.mjs'), 'utf8').match(/const VERSION = '([^']+)'/) || [])[1] || ''],
    ['bridge/mcp-server.mjs', (readFileSync(join(absRoot, 'bridge', 'mcp-server.mjs'), 'utf8').match(/SERVER_INFO\s*=\s*\{[^}]*version:\s*'([^']+)'/) || [])[1] || ''],
    ['bridge/ctl.mjs', (readFileSync(join(absRoot, 'bridge', 'ctl.mjs'), 'utf8').match(/Agent Edge Bridge CLI \(v([^)]+)\)/) || [])[1] || ''],
    ['bridge/cli.mjs', (readFileSync(join(absRoot, 'bridge', 'cli.mjs'), 'utf8').match(/Agent Edge Bridge CLI \(v([^)]+)\)/) || [])[1] || ''],
  ];
  const mismatches = versionSources.filter(([, v]) => v !== expectedVer).map(([k, v]) => `${k}=${v || '(missing)'}`);
  add('version_consistency', !!expectedVer && mismatches.length === 0, mismatches.length ? `expected ${expectedVer}, mismatch: ${mismatches.join(', ')}` : `all ${versionSources.length + 1} files == ${expectedVer}`);

  // 2. JS/MJS 语法检查
  const jsFiles = [
    ...walkFiles(join(absRoot, 'bridge')),
    ...walkFiles(join(absRoot, 'extension')),
  ].filter((f) => {
    const ext = extname(f).toLowerCase();
    return ext === '.mjs' || ext === '.js';
  });
  const syntaxFails = [];
  for (const f of jsFiles) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) {
      syntaxFails.push(`${relative(absRoot, f)}: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
    }
  }
  add('js_syntax', syntaxFails.length === 0, syntaxFails.length ? syntaxFails.join('; ') : `${jsFiles.length} JS/MJS files passed node --check`);

  // 3. start-bridge.sh 纯 LF 与 .ps1 UTF-8 BOM 检查
  const shPath = join(absRoot, 'bridge', 'start-bridge.sh');
  const shBuf = existsSync(shPath) ? readFileSync(shPath) : null;
  const shHasCr = shBuf ? shBuf.includes(0x0d) : true;
  add('start_bridge_sh_lf', !!shBuf && !shHasCr, !shBuf ? 'start-bridge.sh missing' : shHasCr ? 'CRLF detected in bridge/start-bridge.sh' : 'pure LF verified');

  const ps1Candidates = [
    join(absRoot, 'bridge', 'start-bridge.ps1'),
    join(absRoot, 'bridge', 'install-autostart.ps1'),
    ...(existsSync(join(absRoot, 'install.ps1')) ? [join(absRoot, 'install.ps1')] : []),
  ];
  const badBom = [];
  for (const p of ps1Candidates) {
    if (!existsSync(p)) {
      badBom.push(`${relative(absRoot, p)} (missing)`);
      continue;
    }
    const b = readFileSync(p);
    if (!(b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf)) {
      badBom.push(relative(absRoot, p));
    }
  }
  add('ps1_utf8_bom', badBom.length === 0, badBom.length ? `missing UTF-8 BOM: ${badBom.join(', ')}` : `${ps1Candidates.length} .ps1 files carry UTF-8 BOM`);

  // 4. 隐私与个人本地绝对路径扫描
  const privacyPatterns = [
    new RegExp('[A-Za-z]:\\\\Users\\\\(?!<|your|example|demo\\b|user\\b|name\\b)[A-Za-z0-9._-]{2,}', 'i'),
    new RegExp('/Users/(?!<|your|example|demo\\b|user\\b|name\\b)[A-Za-z0-9._-]{2,}'),
    new RegExp('[A-Za-z]:\\\\Files\\\\', 'i'),
  ];
  const scanExts = new Set(['.js', '.mjs', '.json', '.md', '.ps1', '.sh', '.html', '.css', '.yml', '.yaml']);
  const allScanFiles = walkFiles(absRoot).filter((f) => {
    const rel = relative(absRoot, f).replace(/\\/g, '/');
    if (/\.(log|err|pid)(\.\d+)?$/i.test(rel)) return false;
    return scanExts.has(extname(f).toLowerCase());
  });
  const privacyHits = [];
  for (const f of allScanFiles) {
    const rel = relative(absRoot, f).replace(/\\/g, '/');
    const lines = readFileSync(f, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const re of privacyPatterns) {
        if (re.test(lines[i])) {
          privacyHits.push(`${rel}:${i + 1}`);
          break;
        }
      }
    }
  }
  add('privacy_scan', privacyHits.length === 0, privacyHits.length ? `hits: ${privacyHits.slice(0, 10).join(', ')}` : `0 hits across ${allScanFiles.length} files`);

  // 5. 扩展打包合规自检
  let packOk = false;
  let packDetail = '';
  try {
    const packRes = packExtension({ extensionDir: join(absRoot, 'extension'), checkOnly: true });
    packOk = packRes.ok === true && packRes.version === expectedVer;
    packDetail = `v${packRes.version} (${packRes.fileCount} files, ${packRes.zipBytes} B)`;
  } catch (e) {
    packDetail = String(e?.message || e);
  }
  add('pack_extension_check', packOk, packDetail);

  // 6. 可选镜像 SHA256 一致性检查
  if (mirrorDir) {
    const absMirror = resolve(mirrorDir);
    const srcFiles = walkFiles(absRoot)
      .map((f) => relative(absRoot, f).replace(/\\/g, '/'))
      .filter(isRuntimeSyncFile);
    const diffs = [];
    for (const rel of srcFiles) {
      const dst = join(absMirror, rel);
      if (!existsSync(dst)) {
        diffs.push(`missing:${rel}`);
      } else if (sha256File(join(absRoot, rel)) !== sha256File(dst)) {
        diffs.push(`diff:${rel}`);
      }
    }
    add('mirror_sha256_sync', diffs.length === 0, diffs.length ? diffs.slice(0, 10).join(', ') : `${srcFiles.length}/${srcFiles.length} files byte-identical`);
  }

  // 7. 可选全量 selftest
  if (withTest) {
    const testRun = spawnSync(process.execPath, [join(absRoot, 'bridge', 'selftest.mjs')], {
      cwd: absRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    const lastLine = String(testRun.stdout || testRun.stderr || '').trim().split(/\r?\n/).pop() || '';
    add('selftest', testRun.status === 0, lastLine || `exit=${testRun.status}`);
  }

  const failed = checks.filter((c) => !c.ok);
  return {
    ok: failed.length === 0,
    version: expectedVer,
    passed: checks.length - failed.length,
    total: checks.length,
    checks,
  };
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const withTest = args.includes('--with-test');
  const mirrorIdx = args.indexOf('--mirror');
  const mirrorDir = mirrorIdx >= 0 && args[mirrorIdx + 1] ? args[mirrorIdx + 1] : '';
  const rootIdx = args.indexOf('--root');
  const rootDir = rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1] : ROOT;

  const report = runReleaseVerification({ rootDir, mirrorDir, withTest });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Agent Edge Bridge Release Verification (v${report.version}) — ${report.ok ? 'PASS' : 'FAIL'} (${report.passed}/${report.total})`);
    for (const c of report.checks) {
      console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
