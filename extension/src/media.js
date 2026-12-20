// src/media.js — 静默网页音频/HLS流媒体嗅探、通用文件下载跟踪与隔离目录清理（v1.8.0，零 chrome.* 顶层调用）

import {
  tabMuteLocks,
  pendingAudioRenames,
  pendingDirectAudioByUrl,
  pendingDirectAudioById,
  pendingDownloadRenames,
  pendingDirectDownloadByUrl,
  pendingDirectDownloadById,
  pendingClickDownloadWatchers,
} from './state.js';
import { sleep, safeMatches, execLightFrames } from './utils.js';
import { ensureTabAwake } from './tabs.js';

export const MEDIA_METHODS = new Set([
  'audio.capture',
  'capture_page_audio',
  'audio.cleanup',
  'cleanup_downloaded_audio',
  'download.start',
  'download.waitClick',
  'download.list',
  'download.cleanup',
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
  'video/mp2t': 'ts',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'audio/x-mpegurl': 'm3u8',
};

export function extFromMimeOrUrl(mime, url) {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_AUDIO_EXT[cleanMime]) return MIME_TO_AUDIO_EXT[cleanMime];
  const m = String(url || '').match(/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba|m3u8|ts|mp4)(\?|#|$)/i);
  if (m) return m[1].toLowerCase();
  return 'mp3';
}

export function sanitizeLeafFilename(raw, fallbackName = '') {
  const s = String(raw || '');
  const parts = s.split(/[\\/]+/).filter((seg) => seg && seg !== '.' && seg !== '..');
  let base = parts.length ? parts[parts.length - 1] : '';
  base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!base && fallbackName) return fallbackName;
  return base.slice(0, 180) || `file-${Date.now()}`;
}

export function buildTargetDownloadFilename(hint, fallbackLeaf = '', url = '') {
  if (hint && typeof hint === 'string') {
    const clean = sanitizeLeafFilename(hint, '');
    if (clean) return `agent_edge_downloads/${clean}`;
  }
  if (fallbackLeaf) {
    const clean = sanitizeLeafFilename(fallbackLeaf, '');
    if (clean) return `agent_edge_downloads/${clean}`;
  }
  try {
    const u = new URL(String(url || ''));
    const seg = decodeURIComponent((u.pathname || '').split('/').filter(Boolean).pop() || '');
    const clean = sanitizeLeafFilename(seg, '');
    if (clean) return `agent_edge_downloads/${clean}`;
  } catch {
    /* ignore */
  }
  return `agent_edge_downloads/download-${Date.now()}.bin`;
}

export function isValidConfinedSubdirPath(p, subdirName) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  const segs = p.split(/[\\/]+/);
  if (segs.includes('..')) return false;
  const re = new RegExp(`(?:^|[\\\\/])${subdirName}[\\\\/]`, 'i');
  return re.test(p);
}

export function isValidAgentDownloadPath(p) {
  return isValidConfinedSubdirPath(p, 'agent_edge_downloads');
}

export function buildTargetAudioFilename(hint, mime, url, forcedExt = '') {
  const ext = forcedExt || extFromMimeOrUrl(mime, url);
  if (hint && typeof hint === 'string') {
    const parts = hint.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
    let base = parts.length ? parts[parts.length - 1] : '';
    base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
    if (base) {
      if (!/\.(mp3|m4a|wav|aac|ogg|opus|flac|weba|ts|mp4)$/i.test(base)) {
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
      const m = hay.match(/__agent_edge_audio_([a-z0-9]+)(?:\.([a-z0-9]{1,6}))?/i);
      if (m) {
        const entry = pendingAudioRenames.get(m[1]);
        if (!entry) return;
        let finalTarget = entry.targetFilename;
        if (m[2] && typeof finalTarget === 'string') {
          const realExt = m[2].toLowerCase();
          if (/\.[a-z0-9]{1,6}$/i.test(finalTarget) && !finalTarget.toLowerCase().endsWith(`.${realExt}`)) {
            finalTarget = finalTarget.replace(/\.[a-z0-9]{1,6}$/i, `.${realExt}`);
            entry.targetFilename = finalTarget;
          }
        }
        try {
          suggest({ filename: finalTarget, conflictAction: 'uniquify' });
        } catch {
          /* ignore */
        }
        if (typeof entry.resolveDownloadId === 'function') {
          entry.resolveDownloadId(item.id);
        }
        return;
      }

      const mDl = hay.match(/__agent_edge_dl_([a-z0-9]+)/i);
      if (mDl) {
        const entry = pendingDownloadRenames.get(mDl[1]);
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

      let directEntry = pendingDirectAudioById.get(item.id) || pendingDirectDownloadById.get(item.id);
      if (!directEntry && (!item.byExtensionId || item.byExtensionId === chrome.runtime.id)) {
        const audioQueue =
          (item.url && pendingDirectAudioByUrl.get(item.url)) ||
          (item.finalUrl && pendingDirectAudioByUrl.get(item.finalUrl));
        if (audioQueue && audioQueue.length) {
          directEntry = audioQueue.shift();
          if (audioQueue.length === 0) {
            if (item.url && pendingDirectAudioByUrl.get(item.url) === audioQueue) pendingDirectAudioByUrl.delete(item.url);
            if (item.finalUrl && pendingDirectAudioByUrl.get(item.finalUrl) === audioQueue) pendingDirectAudioByUrl.delete(item.finalUrl);
          }
          if (directEntry && item.id != null) pendingDirectAudioById.set(item.id, directEntry);
        } else {
          const dlQueue =
            (item.url && pendingDirectDownloadByUrl.get(item.url)) ||
            (item.finalUrl && pendingDirectDownloadByUrl.get(item.finalUrl));
          if (dlQueue && dlQueue.length) {
            directEntry = dlQueue.shift();
            if (dlQueue.length === 0) {
              if (item.url && pendingDirectDownloadByUrl.get(item.url) === dlQueue) pendingDirectDownloadByUrl.delete(item.url);
              if (item.finalUrl && pendingDirectDownloadByUrl.get(item.finalUrl) === dlQueue) pendingDirectDownloadByUrl.delete(item.finalUrl);
            }
            if (directEntry && item.id != null) pendingDirectDownloadById.set(item.id, directEntry);
          }
        }
      }
      if (directEntry && directEntry.targetFilename) {
        try {
          suggest({ filename: directEntry.targetFilename, conflictAction: 'uniquify' });
        } catch {
          /* ignore */
        }
        return;
      }

      if (pendingClickDownloadWatchers.size > 0) {
        for (const [wid, watcher] of [...pendingClickDownloadWatchers.entries()]) {
          if (watcher.urlPattern && !safeMatches(item.finalUrl || item.url || '', watcher.urlPattern)) {
            continue;
          }
          pendingClickDownloadWatchers.delete(wid);
          const targetFilename = buildTargetDownloadFilename(watcher.filename, item.filename || '', item.finalUrl || item.url || '');
          try {
            suggest({ filename: targetFilename, conflictAction: 'uniquify' });
          } catch {
            /* ignore */
          }
          if (typeof watcher.resolve === 'function') {
            watcher.resolve({ downloadId: item.id, targetFilename, url: item.finalUrl || item.url || '' });
          }
          return;
        }
      }
    });
  }
}

/* ----------------------------------------------- 注入页面的自包含函数 (100% 独立) */

export async function pageAudioSniffFunc(opts) {
  const { triggerPlay = true, waitMs = 450, selector = null } = opts || {};
  const AUDIO_EXT_RE = /\.(mp3|m4a|wav|aac|ogg|opus|flac|weba|m3u8)(\?|#|$)/i;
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
      if (AUDIO_EXT_RE.test(name) || initType === 'audio' || initType === 'media' || /^audio\//i.test(ct) || /mpegurl/i.test(ct)) {
        addCandidate(name, /\.m3u8(\?|#|$)/i.test(name) || /mpegurl/i.test(ct) ? 'hls' : 'performance', ct);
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
  const MAX_BYTES = 256 * 1024 * 1024;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = ctrl ? setTimeout(() => ctrl.abort(), 60_000) : null;
  try {
    const resp = await fetch(url, { credentials: 'include', ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const cl = Number(resp.headers.get('content-length') || 0);
    if (Number.isFinite(cl) && cl > MAX_BYTES) throw new Error(`Audio exceeds max limit (${MAX_BYTES} bytes)`);
    const blob = await resp.blob();
    if (!blob || blob.size === 0) throw new Error('Empty audio blob');
    if (blob.size > MAX_BYTES) throw new Error(`Audio exceeds max limit (${MAX_BYTES} bytes)`);
    const objUrl = URL.createObjectURL(blob);
    window.__agentAudioBlobs = window.__agentAudioBlobs || {};
    window.__agentAudioBlobs[token] = objUrl;
    setTimeout(() => {
      try {
        if (window.__agentAudioBlobs && window.__agentAudioBlobs[token] === objUrl) {
          URL.revokeObjectURL(objUrl);
          delete window.__agentAudioBlobs[token];
        }
      } catch {
        /* ignore */
      }
    }, 60_000);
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
  } finally {
    if (t) clearTimeout(t);
  }
}

export async function pageHlsAssembleDownloadFunc(m3u8Url, token, opts) {
  const maxSegments = Math.max(1, Math.min(1000, Number((opts && opts.maxSegments) || 300)));
  const concurrency = Math.max(1, Math.min(6, Number((opts && opts.concurrency) || 4)));
  const maxTotalBytes = Math.max(8 * 1024 * 1024, Math.min(256 * 1024 * 1024, Number((opts && opts.maxTotalBytes) || 200 * 1024 * 1024)));

  function resolveRel(rel, base) {
    try {
      return new URL(rel, base).href;
    } catch {
      return rel;
    }
  }

  function parseAttrs(line) {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
    let m;
    while ((m = re.exec(line)) !== null) {
      out[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4];
    }
    return out;
  }

  function hexToBytes(hexStr) {
    const clean = String(hexStr || '').replace(/^0x/i, '').padStart(32, '0');
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return out;
  }

  function seqToIv(seq) {
    const iv = new Uint8Array(16);
    let n = Number(seq) || 0;
    for (let i = 15; i >= 8; i--) {
      iv[i] = n & 0xff;
      n = Math.floor(n / 256);
    }
    return iv;
  }

  async function fetchText(u) {
    const r = await fetch(u, { credentials: 'include' });
    if (!r.ok) throw new Error(`HTTP ${r.status} fetching playlist: ${u}`);
    return { text: await r.text(), finalUrl: r.url || u };
  }

  try {
    let cur = await fetchText(m3u8Url);
    let lines = cur.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    const hasStreamInf = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
    const audioMediaLine = lines.find((l) => l.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(l) && /URI="/i.test(l));
    if (audioMediaLine) {
      const attrs = parseAttrs(audioMediaLine);
      if (attrs.URI) {
        cur = await fetchText(resolveRel(attrs.URI, cur.finalUrl));
        lines = cur.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      }
    } else if (hasStreamInf) {
      let bestUrl = null;
      let bestBw = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
          const attrs = parseAttrs(lines[i]);
          const bw = Number(attrs.BANDWIDTH || 0);
          const nextUri = lines[i + 1] && !lines[i + 1].startsWith('#') ? lines[i + 1] : null;
          if (nextUri && bw >= bestBw) {
            bestBw = bw;
            bestUrl = resolveRel(nextUri, cur.finalUrl);
          }
        }
      }
      if (bestUrl) {
        cur = await fetchText(bestUrl);
        lines = cur.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      }
    }

    let mediaSeq = 0;
    let currentKey = null;
    let initMapUrl = null;
    let nextByteRange = null;
    let lastByteRangeEnd = 0;
    const segments = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSeq = Number(line.split(':')[1] || 0) || 0;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttrs(line);
        const method = String(attrs.METHOD || 'NONE').toUpperCase();
        if (method === 'NONE') {
          currentKey = null;
        } else if (method === 'AES-128' && attrs.URI) {
          currentKey = { method, uri: resolveRel(attrs.URI, cur.finalUrl), ivHex: attrs.IV || null };
        } else {
          return { ok: false, error: `不支持的 HLS 加密方式: ${method}` };
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttrs(line);
        if (attrs.URI) initMapUrl = resolveRel(attrs.URI, cur.finalUrl);
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const rawRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
        const [lenStr, offStr] = rawRange.split('@');
        const len = Number(lenStr);
        const start = offStr != null && offStr !== '' ? Number(offStr) : lastByteRangeEnd;
        if (Number.isFinite(len) && len > 0 && Number.isFinite(start) && start >= 0) {
          const end = start + len - 1;
          nextByteRange = `bytes=${start}-${end}`;
          lastByteRangeEnd = end + 1;
        }
      } else if (!line.startsWith('#')) {
        segments.push({
          url: resolveRel(line, cur.finalUrl),
          seq: mediaSeq + segments.length,
          key: currentKey ? { ...currentKey } : null,
          byteRange: nextByteRange,
        });
        nextByteRange = null;
        if (segments.length >= maxSegments) break;
      }
    }

    if (!segments.length) {
      return { ok: false, error: 'm3u8 播放列表中未解析到任何分片' };
    }

    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const hlsTimeoutMs = Math.max(5000, Number(opts && opts.timeoutMs) || 60000);
    const hlsTimer = ac ? setTimeout(() => { try { ac.abort(); } catch {} }, hlsTimeoutMs) : null;
    let aborted = false;

    const cryptoKeyCache = new Map();
    async function getCryptoKey(uri) {
      if (cryptoKeyCache.has(uri)) return cryptoKeyCache.get(uri);
      const r = await fetch(uri, { credentials: 'include', ...(ac ? { signal: ac.signal } : {}) });
      if (!r.ok) throw new Error(`HTTP ${r.status} fetching HLS key`);
      const keyBytes = await r.arrayBuffer();
      const imported = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
      cryptoKeyCache.set(uri, imported);
      return imported;
    }

    const parts = new Array(segments.length);
    let initBuf = null;
    let encrypted = false;
    try {
      if (initMapUrl) {
        const rInit = await fetch(initMapUrl, { credentials: 'include', ...(ac ? { signal: ac.signal } : {}) });
        if (!rInit.ok) throw new Error(`HTTP ${rInit.status} fetching HLS init map`);
        initBuf = new Uint8Array(await rInit.arrayBuffer());
      }

      let cursor = 0;
      let totalBytes = initBuf ? initBuf.byteLength : 0;
      async function worker() {
        while (!aborted && cursor < segments.length) {
          const idx = cursor++;
          const seg = segments[idx];
          try {
            const headers = seg.byteRange ? { Range: seg.byteRange } : undefined;
            const r = await fetch(seg.url, {
              credentials: 'include',
              ...(headers ? { headers } : {}),
              ...(ac ? { signal: ac.signal } : {}),
            });
            if (aborted) return;
            if (!r.ok) throw new Error(`HTTP ${r.status} fetching segment #${idx}`);
            let buf = await r.arrayBuffer();
            if (aborted) return;
            if (seg.key && seg.key.method === 'AES-128') {
              encrypted = true;
              const ck = await getCryptoKey(seg.key.uri);
              const iv = seg.key.ivHex ? hexToBytes(seg.key.ivHex) : seqToIv(seg.seq);
              buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, buf);
            }
            totalBytes += buf.byteLength;
            if (totalBytes > maxTotalBytes) {
              throw new Error(`HLS 拼装体积超过安全上限 (${Math.round(maxTotalBytes / (1024 * 1024))}MB)，已中止以防页面 OOM`);
            }
            parts[idx] = new Uint8Array(buf);
          } catch (workerErr) {
            aborted = true;
            if (ac) {
              try {
                ac.abort();
              } catch {
                /* ignore */
              }
            }
            throw workerErr;
          }
        }
      }
      const workers = [];
      for (let w = 0; w < Math.min(concurrency, segments.length); w++) workers.push(worker());
      await Promise.all(workers);
    } finally {
      if (hlsTimer) clearTimeout(hlsTimer);
    }

    const allParts = initBuf ? [initBuf, ...parts] : parts;
    const firstUrl = segments[0].url;
    const outExt = initBuf ? 'mp4' : /\.aac(\?|#|$)/i.test(firstUrl) ? 'aac' : 'ts';
    const outMime = outExt === 'mp4' ? 'video/mp4' : outExt === 'aac' ? 'audio/aac' : 'video/mp2t';
    const blob = new Blob(allParts, { type: outMime });
    // 立即释放分片数组引用以降低渲染进程峰值内存
    parts.length = 0;
    initBuf = null;

    const objUrl = URL.createObjectURL(blob);
    window.__agentAudioBlobs = window.__agentAudioBlobs || {};
    window.__agentAudioBlobs[token] = objUrl;
    setTimeout(() => {
      try {
        if (window.__agentAudioBlobs && window.__agentAudioBlobs[token] === objUrl) {
          URL.revokeObjectURL(objUrl);
          delete window.__agentAudioBlobs[token];
        }
      } catch {
        /* ignore */
      }
    }, 60_000);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = `__agent_edge_audio_${token}.${outExt}`;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
      } catch {
        /* ignore */
      }
    }, 100);
    return { ok: true, size: blob.size, mime: outMime, ext: outExt, segmentCount: segments.length, encrypted };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function pageGenericBlobDownloadFunc(url, token, extHint) {
  const MAX_BYTES = 256 * 1024 * 1024;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = ctrl ? setTimeout(() => ctrl.abort(), 60_000) : null;
  try {
    const resp = await fetch(url, { credentials: 'include', ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const cl = Number(resp.headers.get('content-length') || 0);
    if (Number.isFinite(cl) && cl > MAX_BYTES) return { ok: false, error: `File exceeds max limit (${MAX_BYTES} bytes)` };
    const blob = await resp.blob();
    if (blob.size > MAX_BYTES) return { ok: false, error: `File exceeds max limit (${MAX_BYTES} bytes)` };
    const objUrl = URL.createObjectURL(blob);
    window.__agentEdgeDownloadBlobs = window.__agentEdgeDownloadBlobs || {};
    window.__agentEdgeDownloadBlobs[token] = objUrl;
    setTimeout(() => {
      try {
        if (window.__agentEdgeDownloadBlobs && window.__agentEdgeDownloadBlobs[token] === objUrl) {
          URL.revokeObjectURL(objUrl);
          delete window.__agentEdgeDownloadBlobs[token];
        }
      } catch {
        /* ignore */
      }
    }, 60_000);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = `__agent_edge_dl_${token}.${extHint || 'bin'}`;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
      } catch {
        /* ignore */
      }
    }, 100);
    return { ok: true, size: blob.size, mime: blob.type || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (t) clearTimeout(t);
  }
}

export function pageGenericRevokeBlobFunc(token) {
  try {
    if (window.__agentEdgeDownloadBlobs && window.__agentEdgeDownloadBlobs[token]) {
      URL.revokeObjectURL(window.__agentEdgeDownloadBlobs[token]);
      delete window.__agentEdgeDownloadBlobs[token];
    }
  } catch {
    /* ignore */
  }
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
    let pollCancelled = false;
    downloadIdPromise.finally(() => {
      pollCancelled = true;
    });
    let dlId = await Promise.race([
      downloadIdPromise,
      (async () => {
        const deadline = Date.now() + Math.min(rem, 8000);
        while (!pollCancelled && Date.now() < deadline) {
          const found = await chrome.downloads.search({ query: [tempDownloadName] }).catch(() => []);
          if (pollCancelled) return null;
          const hit = found.find((d) => String(d.filename || '').includes(tempDownloadName));
          if (hit) return hit.id;
          await sleep(150);
        }
        return null;
      })(),
    ]);
    pollCancelled = true;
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

async function downloadViaHlsAssembly(tabId, candidate, filenameHint, timeoutMs, params = {}) {
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const initialTarget = buildTargetAudioFilename(filenameHint, 'video/mp2t', candidate.url, 'ts');

  let resolveDownloadId;
  let rejectDownloadId;
  let dlStartTimer = null;
  const downloadIdPromise = new Promise((resolve, reject) => {
    resolveDownloadId = (id) => {
      if (dlStartTimer) {
        clearTimeout(dlStartTimer);
        dlStartTimer = null;
      }
      resolve(id);
    };
    rejectDownloadId = reject;
  });
  downloadIdPromise.catch(() => {});

  const renameEntry = { targetFilename: initialTarget, resolveDownloadId };
  pendingAudioRenames.set(token, renameEntry);
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [candidate.frameId ?? 0] },
      world: 'MAIN',
      func: pageHlsAssembleDownloadFunc,
      args: [candidate.url, token, { maxSegments: params.maxSegments || 300, concurrency: params.concurrency || 4, timeoutMs }],
    });
    const r = res && res[0] ? res[0].result : null;
    if (!r || !r.ok) {
      throw new Error((r && r.error) || 'HLS 分片拼装下载失败');
    }
    if (r.ext) {
      renameEntry.targetFilename = buildTargetAudioFilename(filenameHint, r.mime, candidate.url, r.ext);
    }
    dlStartTimer = setTimeout(() => {
      pendingAudioRenames.delete(token);
      rejectDownloadId(new Error(`等待 HLS 分片拼装下载开始超时 (${timeoutMs}ms)`));
    }, Math.min(timeoutMs, 15000));
    const downloadId = await downloadIdPromise;
    const item = await waitForDownloadCompletion(downloadId, timeoutMs);
    return {
      item,
      mime: r.mime || item.mime || 'video/mp2t',
      size: r.size || item.fileSize || 0,
      segmentCount: r.segmentCount || 0,
      encrypted: !!r.encrypted,
      ext: r.ext || 'ts',
      targetFilename: renameEntry.targetFilename,
    };
  } finally {
    if (dlStartTimer) clearTimeout(dlStartTimer);
    pendingAudioRenames.delete(token);
    chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [candidate.frameId ?? 0] },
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

    const sourceRank = { 'media-element': 0, 'play-hook': 1, hls: 2, performance: 3 };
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
      const isHls = /\.m3u8(\?|#|$)/i.test(cand.url) || /mpegurl/i.test(cand.mime || '') || cand.source === 'hls';
      let targetFilename = buildTargetAudioFilename(filenameHint, cand.mime, cand.url);
      const isBlobOrData = /^(blob|data):/i.test(cand.url);
      let item = null;
      let resolvedMime = cand.mime || '';
      let finalSource = cand.source;
      let fallbackSize = 0;
      let hlsMeta = null;

      if (isHls) {
        try {
          const hlsRes = await downloadViaHlsAssembly(tabId, cand, filenameHint, timeoutMs, params);
          item = hlsRes.item;
          resolvedMime = hlsRes.mime || resolvedMime;
          fallbackSize = hlsRes.size || 0;
          targetFilename = hlsRes.targetFilename || targetFilename;
          finalSource = 'hls-assembly';
          hlsMeta = {
            hls: true,
            segmentCount: hlsRes.segmentCount,
            encrypted: hlsRes.encrypted,
            ...(params.remux ? { remuxRequested: true, remuxFormat: String(params.remuxFormat || 'mp4') } : {}),
          };
        } catch (e) {
          lastErr = e;
          continue;
        }
      } else if (!isBlobOrData) {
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
        ...(hlsMeta || {}),
        ...(params.remux ? { remuxRequested: true, remuxFormat: String(params.remuxFormat || 'mp4') } : {}),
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

  const allItems =
    downloadId != null && !reqPaths.length && all !== true
      ? await chrome.downloads.search({ id: Number(downloadId) })
      : await chrome.downloads.search({ filenameRegex: 'agent_edge_audio', orderBy: ['-startTime'], limit: 0 });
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

export async function startGeneralDownload(params) {
  const url = String(params.url || '').trim();
  if (!url) throw new Error('download.start 需要提供 url');
  let schemeOk = false;
  if (/^(?:blob|data):/i.test(url)) {
    schemeOk = true;
  } else {
    try {
      const parsed = new URL(url);
      schemeOk = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      schemeOk = false;
    }
  }
  if (!schemeOk) {
    throw new Error(`UNSUPPORTED_URL_SCHEME: download.start 仅允许 http/https/blob/data 协议，已拒绝: ${url.slice(0, 80)}`);
  }
  const tabId = params.tabId != null ? params.tabId : null;
  const timeoutMs = Math.max(1000, Math.min(180000, Number(params.timeoutMs ?? 60000)));
  const filenameHint = params.filename || null;
  const targetFilename = buildTargetDownloadFilename(filenameHint, '', url);
  const isBlobOrData = /^(blob|data):/i.test(url);

  let item = null;
  let fallbackSize = 0;
  let resolvedMime = '';

  if (!isBlobOrData) {
    const directEntry = { targetFilename, subdir: 'agent_edge_downloads', createdAt: Date.now() };
    let urlQueue = pendingDirectDownloadByUrl.get(url);
    if (!urlQueue) {
      urlQueue = [];
      pendingDirectDownloadByUrl.set(url, urlQueue);
    }
    urlQueue.push(directEntry);
    let dlId = null;
    try {
      dlId = await chrome.downloads.download({
        url,
        filename: targetFilename,
        saveAs: false,
        conflictAction: 'uniquify',
      });
      pendingDirectDownloadById.set(dlId, { targetFilename, subdir: 'agent_edge_downloads', url });
      item = await waitForDownloadCompletion(dlId, timeoutMs);
      resolvedMime = item.mime || '';
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (tabId != null && /SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|NETWORK_FAILED|403|401|INTERRUPTED/i.test(msg)) {
        item = null;
      } else {
        throw e;
      }
    } finally {
      if (dlId != null) pendingDirectDownloadById.delete(dlId);
      const idx = urlQueue.indexOf(directEntry);
      if (idx >= 0) urlQueue.splice(idx, 1);
      if (urlQueue.length === 0 && pendingDirectDownloadByUrl.get(url) === urlQueue) {
        pendingDirectDownloadByUrl.delete(url);
      }
    }
  }

  if (!item) {
    if (tabId == null) throw new Error('download.start 帧内回退下载需要提供 tabId');
    await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs });
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const extMatch = targetFilename.match(/\.([a-z0-9]{1,8})$/i);
    const extHint = extMatch ? extMatch[1].toLowerCase() : 'bin';
    let resolveDownloadId;
    let rejectDownloadId;
    let dlTimer = null;
    const dlIdPromise = new Promise((resolve, reject) => {
      resolveDownloadId = (id) => {
        if (dlTimer) {
          clearTimeout(dlTimer);
          dlTimer = null;
        }
        resolve(id);
      };
      rejectDownloadId = reject;
    });
    dlIdPromise.catch(() => {});
    pendingDownloadRenames.set(token, { targetFilename, subdir: 'agent_edge_downloads', resolveDownloadId });
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [Number(params.frameId || 0)] },
        world: 'MAIN',
        func: pageGenericBlobDownloadFunc,
        args: [url, token, extHint],
      });
      const r = res && res[0] ? res[0].result : null;
      if (!r || !r.ok) throw new Error((r && r.error) || '帧内回退下载失败');
      fallbackSize = r.size || 0;
      resolvedMime = r.mime || '';
      dlTimer = setTimeout(() => {
        pendingDownloadRenames.delete(token);
        rejectDownloadId(new Error(`等待帧内回退下载开始超时 (${timeoutMs}ms)`));
      }, Math.min(timeoutMs, 15000));
      const dlId = await dlIdPromise;
      item = await waitForDownloadCompletion(dlId, timeoutMs);
    } finally {
      if (dlTimer) clearTimeout(dlTimer);
      pendingDownloadRenames.delete(token);
      chrome.scripting
        .executeScript({
          target: { tabId, frameIds: [Number(params.frameId || 0)] },
          world: 'MAIN',
          func: pageGenericRevokeBlobFunc,
          args: [token],
        })
        .catch(() => {});
    }
  }

  const filePath = item.filename || '';
  if (!filePath || filePath.includes('\0') || filePath.split(/[\\/]+/).includes('..')) {
    throw new Error(`下载文件路径非法: ${filePath}`);
  }
  let needsRelocate = false;
  if (!isValidAgentDownloadPath(filePath)) {
    needsRelocate = true;
    await chrome.downloads.erase({ id: item.id }).catch(() => {});
  }
  return {
    success: true,
    filePath,
    url: item.finalUrl || item.url || url,
    downloadId: item.id,
    mime: resolvedMime || item.mime || 'application/octet-stream',
    fileSize: Number(item.fileSize > 0 ? item.fileSize : item.totalBytes > 0 ? item.totalBytes : item.bytesReceived || fallbackSize || 0),
    subdir: 'agent_edge_downloads',
    ...(needsRelocate ? { needsRelocate: true, targetFilename } : {}),
  };
}

function pageClickForDownloadFunc(selector) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    /* ignore */
  }
  el.click();
  return { found: true, tag: el.tagName.toLowerCase() };
}

export async function waitClickDownload(params) {
  const tabId = params.tabId != null ? params.tabId : null;
  const timeoutMs = Math.max(1000, Math.min(180000, Number(params.timeoutMs ?? 30000)));
  const selector = params.selector ? String(params.selector).trim() : '';
  const urlPattern = params.urlPattern ? String(params.urlPattern).trim() : '';
  const filenameHint = params.filename || null;

  const watcherId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let watcherEntry;
  const startedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingClickDownloadWatchers.delete(watcherId);
      reject(new Error(`等待触发文件下载超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    watcherEntry = {
      subdir: 'agent_edge_downloads',
      filename: filenameHint,
      urlPattern,
      timer,
      createdAt: Date.now(),
      resolve: (info) => {
        clearTimeout(timer);
        resolve(info);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    };
    pendingClickDownloadWatchers.set(watcherId, watcherEntry);
  });

  try {
    if (selector) {
      if (tabId == null) throw new Error('download.waitClick 指定 selector 时需要提供 tabId');
      await ensureTabAwake(tabId, { wake: !!params.wake, timeoutMs });
      const clicked = await execLightFrames(tabId, pageClickForDownloadFunc, [selector], {
        world: 'MAIN',
        frameId: params.frameId != null ? Number(params.frameId) : null,
        allFrames: params.allFrames !== false,
      });
      if (!clicked || clicked.found === false) {
        throw new Error(`未找到触发下载的元素: ${selector}`);
      }
    }

    const started = await startedPromise;
    const item = await waitForDownloadCompletion(started.downloadId, timeoutMs);
    const filePath = item.filename || '';
    if (!filePath || filePath.includes('\0') || filePath.split(/[\\/]+/).includes('..')) {
      throw new Error(`下载文件路径非法: ${filePath}`);
    }
    let needsRelocate = false;
    if (!isValidAgentDownloadPath(filePath)) {
      needsRelocate = true;
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
    }
    return {
      success: true,
      filePath,
      url: item.finalUrl || item.url || started.url || '',
      downloadId: item.id,
      mime: item.mime || 'application/octet-stream',
      fileSize: Number(item.fileSize > 0 ? item.fileSize : item.totalBytes > 0 ? item.totalBytes : item.bytesReceived || 0),
      subdir: 'agent_edge_downloads',
      ...(needsRelocate ? { needsRelocate: true, targetFilename: started.targetFilename } : {}),
    };
  } finally {
    if (pendingClickDownloadWatchers.has(watcherId)) {
      clearTimeout(watcherEntry.timer);
      pendingClickDownloadWatchers.delete(watcherId);
    }
  }
}

export async function listGeneralDownloads(params = {}) {
  const limit = Math.max(1, Math.min(200, Number(params.limit || 50)));
  const allItems = await chrome.downloads.search({ filenameRegex: 'agent_edge_downloads', orderBy: ['-startTime'], limit: 0 });
  const matched = allItems
    .filter((it) => it && it.filename && isValidAgentDownloadPath(it.filename))
    .slice(0, limit)
    .map((it) => ({
      downloadId: it.id,
      filePath: it.filename,
      url: it.finalUrl || it.url || '',
      mime: it.mime || '',
      fileSize: Number(it.fileSize > 0 ? it.fileSize : it.totalBytes || 0),
      state: it.state || '',
      exists: !!it.exists,
      startTime: it.startTime || '',
    }));
  return { count: matched.length, subdir: 'agent_edge_downloads', items: matched };
}

export async function cleanupGeneralDownloads(params) {
  const { filePath = null, filePaths = null, downloadId = null, all = false } = params || {};
  const reqPaths = [];
  if (filePath != null) reqPaths.push(String(filePath));
  if (Array.isArray(filePaths)) {
    for (const p of filePaths) {
      if (p != null) reqPaths.push(String(p));
    }
  }
  if (!reqPaths.length && downloadId == null && all !== true) {
    throw new Error('download.cleanup 需要 filePath、filePaths、downloadId 或 all: true');
  }
  for (const p of reqPaths) {
    if (!isValidAgentDownloadPath(p)) {
      throw new Error(`禁止清理 agent_edge_downloads 目录以外的路径: ${p}`);
    }
  }

  const allItems =
    downloadId != null && !reqPaths.length && all !== true
      ? await chrome.downloads.search({ id: Number(downloadId) })
      : await chrome.downloads.search({ filenameRegex: 'agent_edge_downloads', orderBy: ['-startTime'], limit: 0 });
  const matched = [];
  const seenIds = new Set();

  if (downloadId != null) {
    const idNum = Number(downloadId);
    for (const it of allItems) {
      if (it.id !== idNum) continue;
      if (!isValidAgentDownloadPath(it.filename || '')) {
        throw new Error(`禁止清理 agent_edge_downloads 目录以外的下载项 (downloadId=${idNum}): ${it.filename || ''}`);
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
        if (!isValidAgentDownloadPath(it.filename)) {
          throw new Error(`禁止清理 agent_edge_downloads 目录以外的文件: ${it.filename}`);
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
      if (it.filename && isValidAgentDownloadPath(it.filename) && !seenIds.has(it.id)) {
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

    case 'download.start':
      return await startGeneralDownload(params);

    case 'download.waitClick':
      return await waitClickDownload(params);

    case 'download.list':
      return await listGeneralDownloads(params);

    case 'download.cleanup':
      return await cleanupGeneralDownloads(params);

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
