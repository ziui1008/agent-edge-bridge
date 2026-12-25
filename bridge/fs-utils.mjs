// fs-utils.mjs — 跨平台（含 Windows 杀毒锁与跨卷 EXDEV）原子文件移动辅助（零依赖 v2.3.0）

import { copyFileSync, existsSync, renameSync, unlinkSync } from 'node:fs';

const RETRYABLE_MOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(2000, Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      /* busy fallback if SharedArrayBuffer is unavailable */
    }
  }
}

/**
 * 健壮同步移动文件：
 * - 遇到 Windows 杀毒软件/索引器导致的瞬时 EBUSY/EPERM/EACCES 时指数退避重试
 * - 遇到跨盘符/跨挂载点 EXDEV 时自动降级为 copyFileSync + unlinkSync
 */
export function safeMoveFileSync(
  src,
  dest,
  {
    retries = 4,
    baseDelayMs = 40,
    fsOps = null,
    sleepFn = sleepSyncMs,
  } = {},
) {
  const doRename = fsOps?.renameSync || renameSync;
  const doCopy = fsOps?.copyFileSync || copyFileSync;
  const doUnlink = fsOps?.unlinkSync || unlinkSync;
  const doExists = fsOps?.existsSync || existsSync;
  const maxRetries = Math.max(0, Math.min(10, Number(retries) || 0));
  const baseMs = Math.max(1, Number(baseDelayMs) || 40);

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      doRename(src, dest);
      return { moved: true, method: 'rename', attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || '');
      if (code === 'EXDEV') {
        doCopy(src, dest);
        let unlinked = false;
        for (let u = 0; u <= Math.min(2, maxRetries); u++) {
          try {
            doUnlink(src);
            unlinked = true;
            break;
          } catch (unlinkErr) {
            const uCode = String(unlinkErr?.code || '');
            if (uCode === 'ENOENT') {
              unlinked = true;
              break;
            }
            if (u < Math.min(2, maxRetries) && RETRYABLE_MOVE_CODES.has(uCode)) {
              sleepFn(baseMs * Math.pow(2, u));
              continue;
            }
            // 目标文件已经完整复制，若无法删除旧文件尽量避免双份静默损坏
            if (!doExists(dest)) throw unlinkErr;
            break;
          }
        }
        return { moved: true, method: 'copy+unlink', attempts: attempt + 1, sourceUnlinked: unlinked };
      }
      if (attempt < maxRetries && RETRYABLE_MOVE_CODES.has(code)) {
        sleepFn(baseMs * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
