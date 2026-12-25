// auth.mjs — 本地安全令牌与扩展白名单管理（零依赖 v2.3.1）
//
// 负责在用户目录 ~/.agent-edge-bridge/token 生成/读取/轮换仅当前用户可读的本地密钥，
// 并提供常量时间比对，供 bridge.mjs / client.mjs / ctl.mjs / mcp-server.mjs 共享。

import { spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const tightenedWinPaths = new Set();
const sleepSyncBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms) {
  try {
    Atomics.wait(sleepSyncBuf, 0, 0, Math.max(1, Number(ms) || 10));
  } catch {
    /* ignore */
  }
}

export const STATE_DIR_NAME = '.agent-edge-bridge';

export function getStateDir(customHome) {
  if (process.env.AGENT_EDGE_BRIDGE_HOME && !customHome) {
    return resolve(process.env.AGENT_EDGE_BRIDGE_HOME);
  }
  return resolve(customHome || homedir(), STATE_DIR_NAME);
}

export function getDefaultTokenPath(customHome) {
  if (process.env.BRIDGE_TOKEN_FILE && !customHome) {
    return resolve(process.env.BRIDGE_TOKEN_FILE);
  }
  return join(getStateDir(customHome), 'token');
}

function tightenPermissions(dirPath, filePath, { force = false } = {}) {
  if (process.platform === 'win32') {
    if (!filePath || !existsSync(filePath)) return;
    const key = resolve(filePath).toLowerCase();
    if (!force && tightenedWinPaths.has(key)) return;
    try {
      const uname = userInfo().username;
      const domain = String(process.env.USERDOMAIN || '').trim();
      const userSpec = domain ? `${domain}\\${uname}` : uname;
      const r = spawnSync(
        'icacls',
        [filePath, '/inheritance:r', '/grant:r', '*S-1-5-18:(F)', '*S-1-5-32-544:(F)', `${userSpec}:(F)`],
        { stdio: 'ignore', windowsHide: true, timeout: 3000 },
      );
      if (r.status === 0) tightenedWinPaths.add(key);
    } catch {
      /* best-effort on restricted Windows environments */
    }
    return;
  }
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    /* ignore */
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
}

export function generateToken() {
  return randomBytes(32).toString('hex');
}

export function writeTokenFileAtomic(filePath, token) {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const content = `${String(token).trim()}\n`;
  const tmp = `${abs}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    tightenPermissions(dir, tmp);
    try {
      renameSync(tmp, abs);
      renamed = true;
    } catch {
      writeFileSync(abs, content, { encoding: 'utf8', mode: 0o600 });
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  tightenPermissions(dir, abs, { force: true });
  return abs;
}

export function ensureLocalTokenFile(filePath = getDefaultTokenPath()) {
  const abs = resolve(filePath);
  const readExisting = () => {
    try {
      const existing = readFileSync(abs, 'utf8').trim();
      if (existing.length >= 16) {
        tightenPermissions(dirname(abs), abs);
        return existing;
      }
    } catch {
      /* ignore */
    }
    return '';
  };

  const first = readExisting();
  if (first) {
    return { token: first, path: abs, created: false };
  }

  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken();
  try {
    // 原子排他创建，防止并发启动双进程各自写入不同令牌导致 401
    writeFileSync(abs, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    tightenPermissions(dir, abs, { force: true });
    return { token, path: abs, created: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      for (let attempt = 0; attempt < 3; attempt++) {
        const winner = readExisting();
        if (winner) {
          return { token: winner, path: abs, created: false };
        }
        if (attempt < 2) sleepSyncMs(20);
      }
    }
    writeTokenFileAtomic(abs, token);
    return { token, path: abs, created: true };
  }
}

export function rotateLocalToken(filePath = getDefaultTokenPath()) {
  const abs = resolve(filePath);
  const token = generateToken();
  writeTokenFileAtomic(abs, token);
  return { token, path: abs, rotated: true };
}

export function readLocalToken({ tokenFile = getDefaultTokenPath(), ignoreEnv = false, ignoreFile = false } = {}) {
  if (!ignoreEnv) {
    const envTok = String(process.env.BRIDGE_TOKEN || '').trim();
    if (envTok) {
      return { token: envTok, source: 'env', path: null };
    }
  }
  if (!ignoreFile && process.env.BRIDGE_NO_TOKEN_FILE !== '1') {
    const abs = resolve(tokenFile);
    if (existsSync(abs)) {
      try {
        const fileTok = readFileSync(abs, 'utf8').trim();
        if (fileTok) {
          return { token: fileTok, source: 'file', path: abs };
        }
      } catch {
        /* ignore */
      }
    }
  }
  return { token: '', source: 'none', path: resolve(tokenFile) };
}

export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function inspectTokenFile(filePath = getDefaultTokenPath()) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    return { exists: false, path: abs, modeOk: false, length: 0 };
  }
  try {
    const st = statSync(abs);
    const content = readFileSync(abs, 'utf8').trim();
    const modeOctal = process.platform === 'win32' ? null : (st.mode & 0o777).toString(8).padStart(3, '0');
    const modeOk = process.platform === 'win32' ? true : (st.mode & 0o077) === 0;
    return {
      exists: true,
      path: abs,
      length: content.length,
      modeOctal,
      modeOk,
    };
  } catch (e) {
    return { exists: false, path: abs, modeOk: false, length: 0, error: String(e?.message || e) };
  }
}

export const EXTENSION_ID_RE = /^[a-p]{32}$/;

export function normalizeExtensionId(raw) {
  const id = String(raw || '').trim().toLowerCase();
  return EXTENSION_ID_RE.test(id) ? id : '';
}

export function getDefaultAllowedExtensionsPath(customHome) {
  if (process.env.BRIDGE_ALLOW_EXT_FILE && !customHome) {
    return resolve(process.env.BRIDGE_ALLOW_EXT_FILE);
  }
  return join(getStateDir(customHome), 'allowed-extensions.json');
}

export function readAllowedExtensionsFile(filePath = getDefaultAllowedExtensionsPath()) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    return { path: abs, exists: false, allowedIds: [], tofu: false, updatedAt: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'));
    const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.allowedIds) ? parsed.allowedIds : [];
    const seen = new Set();
    for (const item of rawList) {
      const id = normalizeExtensionId(item);
      if (id) seen.add(id);
    }
    return {
      path: abs,
      exists: true,
      allowedIds: [...seen],
      tofu: !Array.isArray(parsed) && parsed?.tofu === true,
      updatedAt: !Array.isArray(parsed) && typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch (e) {
    return {
      path: abs,
      exists: true,
      allowedIds: [],
      tofu: false,
      updatedAt: null,
      error: String(e?.message || e),
    };
  }
}

export function writeAllowedExtensionsAtomic(filePath = getDefaultAllowedExtensionsPath(), { allowedIds = [], tofu = false } = {}) {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dedup = [];
  const seen = new Set();
  for (const item of Array.isArray(allowedIds) ? allowedIds : []) {
    const id = normalizeExtensionId(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      dedup.push(id);
    }
  }
  const payload = {
    version: 1,
    tofu: !!tofu,
    allowedIds: dedup,
    updatedAt: new Date().toISOString(),
  };
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tmp = `${abs}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    tightenPermissions(dir, tmp);
    try {
      renameSync(tmp, abs);
      renamed = true;
    } catch {
      writeFileSync(abs, content, { encoding: 'utf8', mode: 0o600 });
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  tightenPermissions(dir, abs);
  return { path: abs, ...payload };
}

export function mutateAllowedExtensions(filePath = getDefaultAllowedExtensionsPath(), { add = [], remove = [], clear = false, tofu } = {}) {
  const cur = readAllowedExtensionsFile(filePath);
  const next = new Set(clear ? [] : cur.allowedIds);
  const invalid = [];
  for (const item of Array.isArray(add) ? add : [add].filter(Boolean)) {
    const id = normalizeExtensionId(item);
    if (!id) invalid.push(String(item));
    else next.add(id);
  }
  if (invalid.length) {
    throw new Error(`非法扩展 ID（需为 32 位 a-p 小写字母）: ${invalid.join(', ')}`);
  }
  for (const item of Array.isArray(remove) ? remove : [remove].filter(Boolean)) {
    const id = normalizeExtensionId(item);
    if (id) next.delete(id);
  }
  const nextTofu = typeof tofu === 'boolean' ? tofu : cur.tofu;
  return writeAllowedExtensionsAtomic(filePath, { allowedIds: [...next], tofu: nextTofu });
}
