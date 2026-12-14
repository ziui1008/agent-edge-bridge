// src/utils.js — 通用日志、休眠、正则与轻量 scripting 执行封装（零 chrome.* 顶层调用）

export const log = (...a) => console.log('[agent-bridge]', ...a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function safeMatches(text, pattern) {
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return String(text || '').toLowerCase().includes(String(pattern || '').toLowerCase());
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

export async function execLightFrames(tabId, func, args, { world = 'MAIN', frameId = null, allFrames = true, singlePass = false } = {}) {
  if (frameId != null) {
    const fid = Number(frameId);
    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [fid] },
      world,
      func,
      args,
    });
    const out = res && res[0] ? res[0].result : null;
    if (out && fid !== 0 && out.found !== false && out.notFound !== true) {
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
        if (mainRes.found !== false && mainRes.notFound !== true) return mainRes;
      }
    }
    for (const entry of allRes) {
      if (!entry || entry.frameId === 0 || !entry.result) continue;
      const r = entry.result;
      if (r.found !== false && r.notFound !== true) {
        return { ...r, frameId: entry.frameId, inFrame: true };
      }
    }
    return mainRes;
  }

  const mainRes = await execLight(tabId, func, args, world);
  if (mainRes && mainRes.found !== false && mainRes.notFound !== true) {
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
    if (r.found !== false && r.notFound !== true) {
      return { ...r, frameId: entry.frameId, inFrame: true };
    }
  }
  return mainRes;
}
