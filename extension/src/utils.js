// src/utils.js — 通用日志、休眠、正则与轻量 scripting 执行封装（零 chrome.* 顶层调用）

export const log = (...a) => console.log('[agent-bridge]', ...a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseBoundedInt(
  raw,
  { defaultVal, min, max, zeroAsDefault = false, nonPositiveAsDefault = false, strict = false, name = 'param' } = {},
) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    if (strict) {
      throw new Error(`BAD_REQUEST: 参数 ${name} 必须为有效数字（收到 ${JSON.stringify(raw)}）`);
    }
    return defaultVal;
  }
  if (zeroAsDefault && n === 0) return defaultVal;
  if (nonPositiveAsDefault && n <= 0) return defaultVal;
  const iv = Math.trunc(n);
  return Math.max(min, Math.min(max, iv));
}

export function safeMatches(text, pattern) {
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return String(text || '').toLowerCase().includes(String(pattern || '').toLowerCase());
  }
}

export function globToRegexSource(glob) {
  let out = '';
  const s = String(glob ?? '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else if (/[.+^${}()|[\]\\]/.test(ch)) out += '\\' + ch;
    else out += ch;
  }
  return out;
}

export function compileUrlPattern(pattern, patternType = 'auto') {
  const raw = String(pattern ?? '').trim();
  if (!raw) throw new Error('INVALID_PATTERN: urlPattern 不能为空');
  const mode = String(patternType || 'auto').trim().toLowerCase();
  if (mode !== 'auto' && mode !== 'glob' && mode !== 'regex') {
    throw new Error(`INVALID_PATTERN: 不支持的 patternType "${patternType}"（仅允许 auto | glob | regex）`);
  }
  if (mode === 'glob') {
    return { regex: new RegExp(globToRegexSource(raw), 'i'), patternType: 'glob' };
  }
  if (mode === 'regex') {
    try {
      return { regex: new RegExp(raw, 'i'), patternType: 'regex' };
    } catch (e) {
      throw new Error(`INVALID_PATTERN: 无效的正则表达式 "${raw}": ${e?.message || e}`);
    }
  }
  // auto 模式：检测典型 glob 写法（如 *api/data.json*、https://*.example.com/* 中前无 . / ] / ) / \ 的孤立 *）
  const looksLikeGlob = /(?:^|[^.\])\\])\*+/.test(raw) && !/(?:^\^|\$$|\(\?|\[[^\]]+\]|\\[dwsb])/.test(raw);
  if (looksLikeGlob) {
    return { regex: new RegExp(globToRegexSource(raw), 'i'), patternType: 'glob' };
  }
  try {
    return { regex: new RegExp(raw, 'i'), patternType: 'regex' };
  } catch (e) {
    // 含通配符 * 或 ? 但不是合法正则（例如 *foo*）自动转为 glob；其他语法错误（如 [unclosed）直接报错，不静默兜底
    if (/[*?]/.test(raw)) {
      return { regex: new RegExp(globToRegexSource(raw), 'i'), patternType: 'glob' };
    }
    throw new Error(`INVALID_PATTERN: 无效的 urlPattern "${raw}": ${e?.message || e}`);
  }
}

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export async function execLight(tabId, func, args, world = 'ISOLATED') {
  const res = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func,
    args,
  });
  return res && res[0] ? res[0].result : null;
}

export async function execLightFrame(tabId, frameId, func, args, world = 'ISOLATED') {
  const res = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [Number(frameId)] },
    world,
    func,
    args,
  });
  return res && res[0] ? res[0].result : null;
}

export async function execLightFrames(tabId, func, args, { world = 'MAIN', frameId = null, allFrames = true, singlePass = false, matchPredicate = null } = {}) {
  const isHit =
    typeof matchPredicate === 'function'
      ? matchPredicate
      : (r) => r && r.found !== false && r.notFound !== true;
  if (frameId != null) {
    const fid = Number(frameId);
    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [fid] },
      world,
      func,
      args,
    });
    const out = res && res[0] ? res[0].result : null;
    if (out && fid !== 0 && isHit(out)) {
      return { ...out, frameId: fid, inFrame: true };
    }
    return out;
  }

  if (singlePass && allFrames !== false) {
    const allRes = await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        world,
        func,
        args,
      })
      .catch(() => []);
    let mainRes = null;
    for (const entry of allRes) {
      if (!entry || !entry.result) continue;
      if (entry.frameId === 0) {
        mainRes = entry.result;
        if (isHit(mainRes)) return mainRes;
      }
    }
    for (const entry of allRes) {
      if (!entry || entry.frameId === 0 || !entry.result) continue;
      const r = entry.result;
      if (isHit(r)) {
        return { ...r, frameId: entry.frameId, inFrame: true };
      }
    }
    return mainRes;
  }

  const mainRes = await execLight(tabId, func, args, world);
  if (isHit(mainRes)) {
    return mainRes;
  }
  if (allFrames === false) return mainRes;

  const allRes = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      world,
      func,
      args,
    })
    .catch(() => []);
  for (const entry of allRes) {
    if (!entry || entry.frameId === 0 || !entry.result) continue;
    const r = entry.result;
    if (isHit(r)) {
      return { ...r, frameId: entry.frameId, inFrame: true };
    }
  }
  return mainRes;
}
