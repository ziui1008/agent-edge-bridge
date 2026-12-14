// auth.mjs — 本地安全令牌管理（零依赖 v2.0.0）
//
// 负责在用户目录 ~/.agent-edge-bridge/token 生成/读取/轮换仅当前用户可读的本地密钥，
// 并提供常量时间比对，供 bridge.mjs / client.mjs / ctl.mjs / mcp-server.mjs 共享。

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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

function tightenPermissions(dirPath, filePath) {
  if (process.platform === 'win32') return;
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
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${String(token).trim()}\n`, { encoding: 'utf8', mode: 0o600 });
  tightenPermissions(dir, tmp);
  try {
    renameSync(tmp, abs);
  } catch {
    writeFileSync(abs, `${String(token).trim()}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
  tightenPermissions(dir, abs);
  return abs;
}

export function ensureLocalTokenFile(filePath = getDefaultTokenPath()) {
  const abs = resolve(filePath);
  if (existsSync(abs)) {
    try {
      const existing = readFileSync(abs, 'utf8').trim();
      if (existing.length >= 16) {
        tightenPermissions(dirname(abs), abs);
        return { token: existing, path: abs, created: false };
      }
    } catch {
      /* regenerate if unreadable */
    }
  }
  const token = generateToken();
  writeTokenFileAtomic(abs, token);
  return { token, path: abs, created: true };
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
