// src/media.js — 静默网页音频嗅探、下载与安全清理（零 chrome.* 顶层调用）

import {
  tabMuteLocks,
  pendingAudioRenames,
  pendingDirectAudioByUrl,
  pendingDirectAudioById,
} from './state.js';
import { sleep, safeMatches } from './utils.js';
import { ensureTabAwake } from './tabs.js';

export const MEDIA_METHODS = new Set([
  'audio.capture',
  'capture_page_audio',
  'audio.cleanup',
  'cleanup_downloaded_audio',
]);

const MIME_TO_AUDIO_EXT = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aac': 'aac',
  'audio/x-aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/webm': 'weba',
  'video/webm': 'weba',
};

export function extFromMimeOrUrl(mime, url) {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_AUDIO_EXT[cleanMime]) return MIME_TO_AUDIO_EXT[cleanMime];
  const m = String(url || '').match(/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)(\?|#|$)/i);
  if (m) return m[1].toLowerCase();
  return 'mp3';
}

export function buildTargetAudioFilename(hint, mime, url) {
  const ext = extFromMimeOrUrl(mime, url);
  if (hint && typeof hint === 'string') {
    const parts = hint.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
    let base = parts.length ? parts[parts.length - 1] : '';
    base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
    if (base) {
      if (!/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)$/i.test(base)) {
        base = `${base}.${ext}`;
      }
      return `agent_edge_audio/${base}`;
    }
  }
  return `agent_edge_audio/${Date.now()}.${ext}`;
}

export function isValidAgentAudioPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  const segs = p.split(/[\\/]+/);
  if (segs.includes('..')) return false;
  return /(?:^|[\\/])agent_edge_audio[\\/]/i.test(p);
}

export function normPathCmp(p) {
  return String(p || '').replace(/[\\/]+/g, '/').toLowerCase();
}

export function registerMediaListeners() {
  if (chrome?.downloads?.onDeterminingFilename?.addListener) {
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
      const hay = `${item.filename || ''} ${item.url || ''}`;
      const m = hay.match(/__agent_edge_audio_([a-z0-9]+)/i);
      if (m) {
        const entry = pendingAudioRenames.get(m[1]);
        if (!entry) return;
        try {
          suggest({ filename: entry.targetFilename, conflictAction: 'uniquify' });
        } catch {
          /* ignore */
        }
        if (typeof entry.resolveDownloadId === 'function') {
          entry.resolveDownloadId(item.id);
        }
        return;
      }

      let directEntry = pendingDirectAudioById.get(item.id);
      if (!directEntry && (!item.byExtensionId || item.byExtensionId === chrome.runtime.id)) {
        const urlQueue =
          (item.url && pendingDirectAudioByUrl.get(item.url)) ||
          (item.finalUrl && pendingDirectAudioByUrl.get(item.finalUrl));
        if (urlQueue && urlQueue.length) {
          directEntry = urlQueue[0];
        }
      }
      if (directEntry && directEntry.targetFilename) {
        try {
          suggest({ filename: directEntry.targetFilename, conflictAction: 'uniquify' });
        } catch {
          /* ignore */
        }
      }
    });
  }
}

/* ----------------------------------------------- 注入页面的自包含函数 (100% 独立) */

export async function pageAudioSniffFunc(opts) {
  const { triggerPlay = true, waitMs = 450, selector = null } = opts || {};
  const AUDIO_EXT_RE = /\.(mp3|m4a|wav|aac|ogg|opus|flac|weba)(\?|#|$)/i;
  const candidates = [];
  const seenUrls = new Set();
  const discoveredMedia = new Set();

  function addCandidate(url, source, mime) {
    const u = String(url || '').trim();
    if (!u || u === 'about:blank') return;
    const key = `${source}::${u}`;
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    candidates.push({ url: u, source, ...(mime ? { mime: String(mime) } : {}) });
  }

  function silenceMedia(el) {
    try {
      el.muted = true;
      el.defaultMuted = true;
      el.volume = 0;
    } catch {
      /* ignore */
    }
  }

  function scanMediaRoots(root, depth) {
    if (!root || depth > 12) return;
    const mediaEls = root.querySelectorAll ? root.querySelectorAll('audio,video') : [];
    for (let i = 0; i < mediaEls.length; i++) {
      const m = mediaEls[i];
      discoveredMedia.add(m);
      silenceMedia(m);
      const sources = [];
      if (m.currentSrc) sources.push({ u: m.currentSrc, t: '' });
      if (m.src) sources.push({ u: m.src, t: '' });
      const attrSrc = m.getAttribute && m.getAttribute('src');
      if (attrSrc) {
        try {
          sources.push({ u: new URL(attrSrc, location.href).href, t: '' });
        } catch {
          sources.push({ u: attrSrc, t: '' });
        }
      }
      const childSources = m.querySelectorAll ? m.querySelectorAll('source') : [];
      for (let j = 0; j < childSources.length; j++) {
        const s = childSources[j];
        const su = s.src || s.getAttribute('src') || '';
        if (su) {
          try {
            sources.push({ u: new URL(su, location.href).href, t: s.type || '' });
          } catch {
            sources.push({ u: su, t: s.type || '' });
          }
        }
      }
      for (const item of sources) {
        addCandidate(item.u, 'media-element', item.t);
      }
    }
    const allEls = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < allEls.length; i++) {
      if (allEls[i].shadowRoot) scanMediaRoots(allEls[i].shadowRoot, depth + 1);
    }
  }

  function scanPerformance() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return;
    const entries = performance.getEntriesByType('resource') || [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const name = String(e.name || '');
      const initType = String(e.initiatorType || '').toLowerCase();
      const ct = String(e.contentType || '');
      if (AUDIO_EXT_RE.test(name) || initType === 'audio' || initType === 'media' || /^audio\//i.test(ct)) {
        addCandidate(name, 'performance', ct);
      }
    }
  }

  function findDeepSelector(root, sel, depth) {
    if (!root || depth > 12) return null;
    try {
      const hit = root.querySelector(sel);
      if (hit) return hit;
    } catch {
      return null;
    }
    const allEls = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < allEls.length; i++) {
      if (allEls[i].shadowRoot) {
        const s = findDeepSelector(allEls[i].shadowRoot, sel, depth + 1);
        if (s) return s;
      }
    }
    return null;
  }

  scanMediaRoots(document, 0);
  scanPerformance();

  let needsTrigger = false;
  if (triggerPlay !== false) {
    if (candidates.length === 0) {
      needsTrigger = true;
    } else {
      for (const m of discoveredMedia) {
        if (!m.currentSrc && !m.src) {
          needsTrigger = true;
          break;
        }
      }
    }
  }

  if (needsTrigger) {
    const hookedMedia = new Set();
    const origPlay = window.__agentOrigMediaPlay || HTMLMediaElement.prototype.play;
    window.__agentOrigMediaPlay = origPlay;
    window.__agentHookedMedia = hookedMedia;
    try {
      HTMLMediaElement.prototype.play = function () {
        try {
          this.muted = true;
          this.defaultMuted = true;
          this.volume = 0;
          hookedMedia.add(this);
          const u = this.currentSrc || this.src || (this.getAttribute && this.getAttribute('src')) || '';
          if (u) addCandidate(u, 'play-hook', '');
        } catch {
          /* ignore */
        }
        try {
          const ret = origPlay.apply(this, arguments);
          if (ret && typeof ret.catch === 'function') ret.catch(() => {});
          return ret;
        } catch {
          return Promise.resolve();
        }
      };

      for (const m of discoveredMedia) {
        silenceMedia(m);
        try {
          const p = m.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          /* ignore */
        }
      }

      if (selector) {
        const targetEl = findDeepSelector(document, selector, 0);
        if (targetEl) {
          if (targetEl.tagName === 'AUDIO' || targetEl.tagName === 'VIDEO') {
            silenceMedia(targetEl);
            try {
              const p = targetEl.play();
              if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
              /* ignore */
            }
          } else if (typeof targetEl.click === 'function') {
            try {
              targetEl.click();
            } catch {
              /* ignore */
            }
          }
        }
      } else if (candidates.length === 0) {
        const btnSels = ['[aria-label*="play" i]', '[title*="播放"]', '[title*="play" i]', '.play-btn', 'button[class*="play" i]'];
        for (const bs of btnSels) {
          const btn = findDeepSelector(document, bs, 0);
          if (btn && typeof btn.click === 'function') {
            try {
              btn.click();
              break;
            } catch {
              /* ignore */
            }
          }
        }
      }

      await new Promise((r) => setTimeout(r, waitMs));
    } finally {
      HTMLMediaElement.prototype.play = origPlay;
      for (const m of discoveredMedia) {
        try {
          silenceMedia(m);
          m.pause();
        } catch {
          /* ignore */
        }
      }
      for (const hm of hookedMedia) {
        try {
          silenceMedia(hm);
          const u = hm.currentSrc || hm.src || '';
          if (u) addCandidate(u, 'play-hook', '');
          hm.pause();
        } catch {
          /* ignore */
        }
      }
    }
    scanMediaRoots(document, 0);
    scanPerformance();
  }

  return {
    url: location.href,
    candidates,
  };
}

export function pageAudioCleanupPlaybackFunc() {
  try {
    if (window.__agentOrigMediaPlay && HTMLMediaElement.prototype.play !== window.__agentOrigMediaPlay) {
      HTMLMediaElement.prototype.play = window.__agentOrigMediaPlay;
    }
  } catch {
    /* ignore */
  }
  function pauseRoot(root, depth) {
    if (!root || depth > 12) return;
    const media = root.querySelectorAll ? root.querySelectorAll('audio,video') : [];
    for (let i = 0; i < media.length; i++) {
      try {
        media[i].muted = true;
        media[i].volume = 0;
        media[i].pause();
      } catch {
        /* ignore */
      }
    }
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) pauseRoot(all[i].shadowRoot, depth + 1);
    }
  }
  pauseRoot(document, 0);
  if (window.__agentHookedMedia) {
    for (const m of window.__agentHookedMedia) {
      try {
        m.muted = true;
        m.volume = 0;
        m.pause();
      } catch {
        /* ignore */
      }
    }
  }
  return { cleaned: true };
}

export async function pageAudioBlobDownloadFunc(url, tempDownloadName, token) {
  const resp = await fetch(url, { credentials: 'include' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const blob = await resp.blob();
  if (!blob || blob.size === 0) throw new Error('Empty audio blob');
  const objUrl = URL.createObjectURL(blob);
  window.__agentAudioBlobs = window.__agentAudioBlobs || {};
  window.__agentAudioBlobs[token] = objUrl;
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = tempDownloadName;
  a.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
  return {
    mime: blob.type || resp.headers.get('content-type') || '',
    size: blob.size,
  };
}

export function pageAudioRevokeBlobFunc(token) {
  try {
    if (window.__agentAudioBlobs && window.__agentAudioBlobs[token]) {
      URL.revokeObjectURL(window.__agentAudioBlobs[token]);
      delete window.__agentAudioBlobs[token];
    }
  } catch {
    /* ignore */
  }
}

/* --------------------------------------------------------------- 下载与捕获 */

export async function waitForDownloadCompletion(downloadId, timeoutMs) {
  const checkNow = async () => {
    const list = await chrome.downloads.search({ id: downloadId }).catch(() => []);
    return list && list[0] ? list[0] : null;
  };
  const immediate = await checkNow();
  if (immediate && immediate.state === 'complete') return immediate;
  if (immediate && immediate.state === 'interrupted') {
    throw new Error(`下载中断: ${immediate.error || 'INTERRUPTED'}`);
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let endTimer = null;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (endTimer) clearTimeout(endTimer);
      chrome.downloads.onChanged.removeListener(onChanged);
    };

    const done = (err, item) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(item);
    };

    const inspect = async () => {
      const it = await checkNow();
      if (!it) return;
      if (it.state === 'complete') done(null, it);
      else if (it.state === 'interrupted') done(new Error(`下载中断: ${it.error || 'INTERRUPTED'}`));
    };

    const onChanged = (delta) => {
      if (!delta || delta.id !== downloadId) return;
      if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        inspect();
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);
    pollTimer = setInterval(inspect, 250);
    endTimer = setTimeout(() => done(new Error(`音频下载超时 ${timeoutMs}ms`)), timeoutMs);
    inspect();
  });
}

export async function downloadViaFrameFetch(tabId, candidate, targetFilename, timeoutMs) {
  const token = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const ext = extFromMimeOrUrl(candidate.mime, candidate.url);
  const tempDownloadName = `__agent_edge_audio_${token}.${ext}`;

  let resolveDownloadId;
  const downloadIdPromise = new Promise((resolve) => {
    resolveDownloadId = resolve;
  });
  pendingAudioRenames.set(token, { targetFilename, resolveDownloadId });

  const t0 = Date.now();
  try {
    const execRes = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [candidate.frameId] },
      world: 'MAIN',
      func: pageAudioBlobDownloadFunc,
      args: [candidate.url, tempDownloadName, token],
    });
    const info = execRes && execRes[0] ? execRes[0].result : null;
    if (!info) throw new Error('frame fetch 返回为空');

    const rem = Math.max(1000, timeoutMs - (Date.now() - t0));
    let dlId = await Promise.race([
      downloadIdPromise,
      (async () => {
        const deadline = Date.now() + Math.min(rem, 8000);
        while (Date.now() < deadline) {
          const found = await chrome.downloads.search({ query: [tempDownloadName] }).catch(() => []);
          const hit = found.find((d) => String(d.filename || '').includes(tempDownloadName));
          if (hit) return hit.id;
          await sleep(150);
        }
        return null;
      })(),
    ]);
    if (dlId == null) throw new Error('未能捕获帧内音频下载任务');

    const leftMs = Math.max(1000, timeoutMs - (Date.now() - t0));
    const item = await waitForDownloadCompletion(dlId, leftMs);
    return { item, mime: info.mime || item.mime || candidate.mime || '', size: info.size || item.fileSize || 0 };
  } finally {
    pendingAudioRenames.delete(token);
    await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [candidate.frameId] },
        world: 'MAIN',
        func: pageAudioRevokeBlobFunc,
        args: [token],
      })
      .catch(() => {});
  }
}

export async function capturePageAudio(params) {
  const tabId = params.tabId;
  const allFrames = params.allFrames !== false;
  const triggerPlay = params.triggerPlay !== false;
  const waitMs = Math.max(100, Math.min(3000, Number(params.waitMs ?? 450)));
  const timeoutMs = Math.max(1000, Math.min(120000, Number(params.timeoutMs ?? 30000)));
  const selector = params.selector || null;
  const urlPattern = params.urlPattern || null;
  const filenameHint = params.filename || null;

  await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs });

  let lock = tabMuteLocks.get(tabId);
  if (!lock) {
    const tab = await chrome.tabs.get(tabId);
    const wasMuted = !!(tab.mutedInfo && tab.mutedInfo.muted);
    lock = { count: 1, wasMuted };
    tabMuteLocks.set(tabId, lock);
    if (!wasMuted) {
      await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
    }
  } else {
    lock.count++;
  }

  try {
    const frameResults = await chrome.scripting.executeScript({
      target: allFrames ? { tabId, allFrames: true } : { tabId },
      world: 'MAIN',
      func: pageAudioSniffFunc,
      args: [{ triggerPlay, waitMs, selector }],
    });

    const sourceRank = { 'media-element': 0, 'play-hook': 1, performance: 2 };
    const byUrl = new Map();
    for (const r of frameResults || []) {
      if (!r || !r.result || !Array.isArray(r.result.candidates)) continue;
      const fid = r.frameId ?? 0;
      const furl = r.result.url || '';
      for (const c of r.result.candidates) {
        if (!c || !c.url) continue;
        if (urlPattern && !safeMatches(c.url, urlPattern)) continue;
        const existing = byUrl.get(c.url);
        const rank = sourceRank[c.source] ?? 9;
        if (!existing || rank < (sourceRank[existing.source] ?? 9)) {
          byUrl.set(c.url, {
            url: c.url,
            source: c.source,
            ...(c.mime ? { mime: c.mime } : {}),
            frameId: fid,
            frameUrl: furl,
          });
        }
      }
    }

    const candidates = Array.from(byUrl.values()).sort(
      (a, b) => (sourceRank[a.source] ?? 9) - (sourceRank[b.source] ?? 9),
    );
    if (!candidates.length) {
      throw new Error('未在页面或 iframe 中检测到音频资源');
    }

    let lastErr = null;
    for (const cand of candidates) {
      const targetFilename = buildTargetAudioFilename(filenameHint, cand.mime, cand.url);
      const isBlobOrData = /^(blob|data):/i.test(cand.url);
      let item = null;
      let resolvedMime = cand.mime || '';
      let finalSource = cand.source;
      let fallbackSize = 0;

      if (!isBlobOrData) {
        const directEntry = { targetFilename, createdAt: Date.now() };
        let urlQueue = pendingDirectAudioByUrl.get(cand.url);
        if (!urlQueue) {
          urlQueue = [];
          pendingDirectAudioByUrl.set(cand.url, urlQueue);
        }
        urlQueue.push(directEntry);
        let dlId = null;
        try {
          dlId = await chrome.downloads.download({
            url: cand.url,
            filename: targetFilename,
            saveAs: false,
            conflictAction: 'uniquify',
          });
          pendingDirectAudioById.set(dlId, { targetFilename, url: cand.url });
          item = await waitForDownloadCompletion(dlId, timeoutMs);
          resolvedMime = item.mime || resolvedMime;
        } catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          if (/SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|NETWORK_FAILED|403|401|INTERRUPTED/i.test(msg)) {
            item = null;
          } else {
            continue;
          }
        } finally {
          if (dlId != null) pendingDirectAudioById.delete(dlId);
          const idx = urlQueue.indexOf(directEntry);
          if (idx >= 0) urlQueue.splice(idx, 1);
          if (urlQueue.length === 0 && pendingDirectAudioByUrl.get(cand.url) === urlQueue) {
            pendingDirectAudioByUrl.delete(cand.url);
          }
        }
      }

      if (!item) {
        try {
          const fb = await downloadViaFrameFetch(tabId, cand, targetFilename, timeoutMs);
          item = fb.item;
          resolvedMime = fb.mime || resolvedMime;
          fallbackSize = fb.size || 0;
          finalSource = isBlobOrData ? 'blob-fetch' : 'frame-fetch';
        } catch (e) {
          lastErr = e;
          continue;
        }
      }

      const filePath = item.filename || '';
      if (!filePath || filePath.includes('\0') || filePath.split(/[\\/]+/).includes('..')) {
        throw new Error(`下载文件路径非法: ${filePath}`);
      }
      let needsRelocate = false;
      if (!isValidAgentAudioPath(filePath)) {
        needsRelocate = true;
        await chrome.downloads.erase({ id: item.id }).catch(() => {});
      }
      return {
        success: true,
        filePath,
        audioUrl: cand.url,
        downloadId: item.id,
        mime: resolvedMime || `audio/${extFromMimeOrUrl(resolvedMime, cand.url)}`,
        fileSize: Number(item.fileSize > 0 ? item.fileSize : item.totalBytes > 0 ? item.totalBytes : item.bytesReceived || fallbackSize || 0),
        source: finalSource,
        frameUrl: cand.frameUrl,
        frameId: cand.frameId,
        ...(needsRelocate ? { needsRelocate: true, targetFilename } : {}),
        candidates: candidates.map(({ url, source, mime, frameId, frameUrl }) => ({
          url,
          source,
          ...(mime ? { mime } : {}),
          frameId,
          frameUrl,
        })),
      };
    }

    throw lastErr || new Error('所有候选音频均下载失败');
  } finally {
    try {
      await chrome.scripting
        .executeScript({
          target: allFrames ? { tabId, allFrames: true } : { tabId },
          world: 'MAIN',
          func: pageAudioCleanupPlaybackFunc,
        })
        .catch(() => {});
    } finally {
      lock.count--;
      if (lock.count <= 0) {
        tabMuteLocks.delete(tabId);
        if (!lock.wasMuted) {
          await chrome.tabs.update(tabId, { muted: false }).catch(() => {});
        }
      }
    }
  }
}

export async function cleanupDownloadedAudio(params) {
  const { filePath = null, filePaths = null, downloadId = null, all = false } = params || {};
  const reqPaths = [];
  if (filePath != null) reqPaths.push(String(filePath));
  if (Array.isArray(filePaths)) {
    for (const p of filePaths) {
      if (p != null) reqPaths.push(String(p));
    }
  }
  if (!reqPaths.length && downloadId == null && all !== true) {
    throw new Error('audio.cleanup 需要 filePath、filePaths、downloadId 或 all: true');
  }
  for (const p of reqPaths) {
    if (!isValidAgentAudioPath(p)) {
      throw new Error(`禁止清理 agent_edge_audio 目录以外的路径: ${p}`);
    }
  }

  const allItems = await chrome.downloads.search({ limit: 0 });
  const matched = [];
  const seenIds = new Set();

  if (downloadId != null) {
    const idNum = Number(downloadId);
    const byId = allItems.filter((it) => it.id === idNum);
    for (const it of byId) {
      if (!isValidAgentAudioPath(it.filename || '')) {
        throw new Error(`禁止清理 agent_edge_audio 目录以外的下载项 (downloadId=${idNum}): ${it.filename || ''}`);
      }
      if (!seenIds.has(it.id)) {
        seenIds.add(it.id);
        matched.push(it);
      }
    }
  }

  if (reqPaths.length) {
    const cmpSet = new Set(reqPaths.map(normPathCmp));
    for (const it of allItems) {
      if (!it.filename) continue;
      if (cmpSet.has(normPathCmp(it.filename))) {
        if (!isValidAgentAudioPath(it.filename)) {
          throw new Error(`禁止清理 agent_edge_audio 目录以外的文件: ${it.filename}`);
        }
        if (!seenIds.has(it.id)) {
          seenIds.add(it.id);
          matched.push(it);
        }
      }
    }
  }

  if (all === true) {
    for (const it of allItems) {
      if (it.filename && isValidAgentAudioPath(it.filename) && !seenIds.has(it.id)) {
        seenIds.add(it.id);
        matched.push(it);
      }
    }
  }

  const removedPaths = [];
  const erasedDownloadIds = [];
  for (const it of matched) {
    if (it.exists) {
      await chrome.downloads.removeFile(it.id).catch(() => {});
    }
    await chrome.downloads.erase({ id: it.id }).catch(() => {});
    if (it.filename) removedPaths.push(it.filename);
    erasedDownloadIds.push(it.id);
  }

  return { removedPaths, erasedDownloadIds };
}

export async function handleMediaRpc(method, params) {
  switch (method) {
    case 'audio.capture':
    case 'capture_page_audio':
      return await capturePageAudio(params);

    case 'audio.cleanup':
    case 'cleanup_downloaded_audio':
      return await cleanupDownloadedAudio(params);

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
