// popup.js — v2.3.0 扩展实时状态看板（主备/租约/鉴权模式/令牌配对/AI 标签组开关/零黄条动作录制导出 steps[]）
const $ = (id) => document.getElementById(id);

let wsInputInitialized = false;
let refreshing = false;
let autoTabGroupPending = false;
let cachedBridgeToken = null;
let initialHealthChecked = false;
let recFlashTimer = null;

function showRecMsg(text, isError = false) {
  const el = $('recMsg');
  if (!el) return;
  if (recFlashTimer) clearTimeout(recFlashTimer);
  el.hidden = !text;
  el.textContent = text || '';
  el.style.color = isError ? '#c22b2b' : '#128a3d';
  if (text) {
    recFlashTimer = setTimeout(() => {
      el.hidden = true;
    }, 3500);
  }
}

function renderRecorder(rec) {
  if (!rec || typeof rec !== 'object') return;
  const active = !!rec.active;
  const steps = Array.isArray(rec.steps) ? rec.steps : [];
  const count = Number(rec.count ?? steps.length) || 0;
  const dot = $('recDot');
  if (dot) dot.hidden = !active;
  const countEl = $('recCount');
  if (countEl) countEl.textContent = active ? `录制中 · ${count} 步` : `${count} 步`;
  const toggleBtn = $('recToggle');
  if (toggleBtn) {
    toggleBtn.textContent = active ? '停止录制' : '开始录制';
    toggleBtn.className = active ? 'rec-active' : '';
  }
  const hasSteps = count > 0;
  if ($('recCopyMcp')) $('recCopyMcp').disabled = !hasSteps;
  if ($('recCopyBatch')) $('recCopyBatch').disabled = !hasSteps;
  if ($('recUndo')) $('recUndo').disabled = !hasSteps;
  if ($('recClear')) $('recClear').disabled = !hasSteps;

  const ul = $('recList');
  if (ul) {
    ul.hidden = !hasSteps;
    ul.textContent = '';
    for (const s of steps.slice(-12)) {
      const li = document.createElement('li');
      li.textContent = `${s.idx}. ${s.summary || s.action}`;
      li.title = li.textContent;
      ul.appendChild(li);
    }
    ul.scrollTop = ul.scrollHeight;
  }
}

function deriveHttpHealthUrl(wsUrl) {
  try {
    const u = new URL(wsUrl || 'ws://127.0.0.1:9223');
    const scheme = u.protocol === 'wss:' ? 'https:' : 'http:';
    const wsPort = Number(u.port || (u.protocol === 'wss:' ? 443 : 9223));
    const httpPort = wsPort + 1;
    return `${scheme}//${u.hostname}:${httpPort}/health`;
  } catch {
    return 'http://127.0.0.1:9224/health';
  }
}

function fmtAgo(ts) {
  if (!ts) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  return `${Math.round(sec / 60)}m ago`;
}

async function fetchBridgeHealth(wsUrl, token = '') {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1200);
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const r = await fetch(deriveHttpHealthUrl(wsUrl), { signal: ctrl.signal, cache: 'no-store', ...(headers ? { headers } : {}) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function readStoredBridgeToken({ force = false } = {}) {
  if (!force && cachedBridgeToken !== null) return cachedBridgeToken;
  try {
    const data = await chrome.storage.local.get(['bridgeToken']);
    cachedBridgeToken = typeof data?.bridgeToken === 'string' ? data.bridgeToken.trim() : '';
    return cachedBridgeToken;
  } catch {
    return '';
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    let st = null;
    try {
      st = await chrome.runtime.sendMessage({ type: 'status.get' });
    } catch {
      /* service worker 可能刚被回收 */
    }

    if (!st || typeof st !== 'object') {
      $('state').textContent = '未知（service worker 未响应）';
      $('state').className = 'v bad';
      $('roleBadge').textContent = '离线';
      $('roleBadge').className = 'badge offline';
      return;
    }

    const on = st.connected === true;
    const wsSummary = st.bridgeSummary && typeof st.bridgeSummary === 'object' ? st.bridgeSummary : null;
    const isPendingApproval = on && (st.authState === 'pending_approval' || wsSummary?.status === 'pending_approval');
    $('state').textContent = !on ? '未连接' : isPendingApproval ? '已连接（待配对授权）' : '已连接';
    $('state').className = 'v ' + (!on ? 'bad' : isPendingApproval ? '' : 'ok');
    $('ws').textContent = st.wsUrl || '—';
    if (!wsInputInitialized && st.wsUrl) {
      $('wsInput').value = st.wsUrl;
      wsInputInitialized = true;
    }
    const groupToggle = $('autoTabGroupToggle');
    if (groupToggle && !autoTabGroupPending) {
      groupToggle.checked = !!st.autoTabGroup;
    }
    if (st.recorder && typeof st.recorder === 'object') {
      renderRecorder(st.recorder);
    } else {
      try {
        const rec = await chrome.runtime.sendMessage({ type: 'recorder.status' });
        if (rec && rec.ok) renderRecorder(rec);
      } catch {
        /* ignore */
      }
    }

    const needHttpHealth =
      !initialHealthChecked || !on || !wsSummary || !st.authState || st.authState === 'unknown' || !!st.hasToken;
    const storedToken = needHttpHealth
      ? await readStoredBridgeToken({ force: !!st.hasToken && !cachedBridgeToken })
      : '';
    const health = needHttpHealth ? await fetchBridgeHealth(st.wsUrl, storedToken) : null;
    initialHealthChecked = true;
    const hasFullHealth = !!(health && health.ok && !health.authRequired && Array.isArray(health.extensions));
    const selfExt = hasFullHealth
      ? health.extensions.find((e) => e && e.clientId === st.clientId)
      : null;

    const browserTag = (selfExt && selfExt.browser) || (wsSummary && wsSummary.browser && wsSummary.browser !== 'unknown' ? wsSummary.browser : '');
    $('ver').textContent = `${st.version || '—'}${browserTag ? ` · ${browserTag}` : ''}${st.clientId ? ` (${st.clientId})` : ''}`;

    const pairingBox = $('pairingBox');
    if (isPendingApproval) {
      const extId = st.extId || wsSummary?.extId || '';
      $('roleBadge').textContent = '待配对';
      $('roleBadge').className = 'badge pending';
      const authTag = wsSummary?.authMode ? ` · ${wsSummary.authMode}` : '';
      $('bridgeInfo').textContent = `v${wsSummary?.version || health?.version || '?'}${authTag} · 隔离配对态`;
      $('leases').textContent = '未授权（已隔离）';
      if (pairingBox) {
        pairingBox.hidden = false;
        pairingBox.textContent = '';
        const line1 = document.createElement('div');
        line1.textContent = `首次连接需授权${extId ? `（扩展 ID: ${extId}）` : ''}：`;
        const line2 = document.createElement('div');
        line2.textContent = '1) 终端运行：';
        const cmd = document.createElement('code');
        cmd.textContent = 'edge-ctl allow-ext pin-connected';
        line2.appendChild(cmd);
        const line3 = document.createElement('div');
        line3.textContent = '2) 或展开下方粘贴 edge-ctl token show 令牌配对';
        pairingBox.appendChild(line1);
        pairingBox.appendChild(line2);
        pairingBox.appendChild(line3);
      }
    } else {
      if (pairingBox) pairingBox.hidden = true;
      if (!on) {
        $('roleBadge').textContent = '离线';
        $('roleBadge').className = 'badge offline';
        if (health && health.ok && health.authMode === 'strict') {
          $('bridgeInfo').textContent = `v${health.version || '?'} · strict 鉴权（请配对令牌）`;
        } else if (health && health.ok) {
          $('bridgeInfo').textContent = `v${health.version || '?'} 在线（WS 未连上）`;
        } else {
          $('bridgeInfo').textContent = '未连接';
        }
        $('leases').textContent = '—';
      } else if (hasFullHealth || wsSummary) {
        const src = hasFullHealth ? health : wsSummary;
        const isPrimary = hasFullHealth
          ? (selfExt ? !!selfExt.isPrimary : health.extension?.clientId === st.clientId)
          : !!wsSummary.isPrimary;
        $('roleBadge').textContent = isPrimary ? 'Primary' : 'Standby';
        $('roleBadge').className = 'badge ' + (isPrimary ? 'primary' : 'standby');
        const authTag = src.authMode ? ` · ${src.authMode}` : '';
        $('bridgeInfo').textContent = `v${src.version || '?'}${authTag} · ${src.memoryRssMB ?? '?'} MB · RPC ${src.rpcCount ?? 0}`;
        $('leases').textContent = `${src.activeLeases ?? 0} 租约 / ${src.extensionCount ?? 1} 端`;
      } else if (health && health.ok) {
        $('roleBadge').textContent = '已连接';
        $('roleBadge').className = 'badge primary';
        const authTag = health.authMode ? ` · ${health.authMode}` : '';
        $('bridgeInfo').textContent = `v${health.version || '?'}${authTag} · 在线`;
        $('leases').textContent = '—';
      } else {
        $('roleBadge').textContent = '已连接';
        $('roleBadge').className = 'badge primary';
        $('bridgeInfo').textContent = '在线（/health 不可达）';
        $('leases').textContent = '—';
      }
    }

    const att = Array.isArray(st.attachedTabs) ? st.attachedTabs : [];
    $('att').textContent = att.length ? `${att.length} 个 (${att.join(', ')})` : '无（零黄条）';

    const strictHint =
      !on && health && health.ok && health.authMode === 'strict'
        ? '桥处于 strict 鉴权模式：请运行 edge-ctl token show 并在下方配对本机令牌。'
        : '';
    if (strictHint || st.lastError) {
      $('err').hidden = false;
      $('err').textContent = strictHint || st.lastError;
    } else {
      $('err').hidden = true;
    }

    const errs = Array.isArray(st.recentErrors) ? st.recentErrors : [];
    if (errs.length) {
      $('recentErrBox').hidden = false;
      $('recentErrCount').textContent = String(errs.length);
      $('recentErrList').textContent = '';
      for (const item of errs.slice(0, 5)) {
        const li = document.createElement('li');
        const meta = document.createElement('div');
        meta.className = 'err-meta';
        meta.textContent = `${item.method || 'rpc'} · ${fmtAgo(item.ts)}`;
        const msg = document.createElement('div');
        msg.textContent = item.error || '';
        li.appendChild(meta);
        li.appendChild(msg);
        $('recentErrList').appendChild(li);
      }
    } else {
      $('recentErrBox').hidden = true;
    }
  } finally {
    refreshing = false;
  }
}

$('reconnect').addEventListener('click', async () => {
  $('state').textContent = '重连中…';
  try {
    await chrome.runtime.sendMessage({ type: 'reconnect' });
  } catch {
    /* ignore */
  }
  setTimeout(refresh, 700);
});

$('detachAll').addEventListener('click', async () => {
  $('att').textContent = '断开中…';
  try {
    await chrome.runtime.sendMessage({ type: 'detachAll' });
  } catch {
    /* ignore */
  }
  setTimeout(refresh, 250);
});

$('saveWs').addEventListener('click', async () => {
  const val = $('wsInput').value.trim();
  if (!/^wss?:\/\//i.test(val)) return;
  try {
    await chrome.runtime.sendMessage({ type: 'setWsUrl', wsUrl: val });
  } catch {
    /* ignore */
  }
  setTimeout(refresh, 700);
});

$('saveToken').addEventListener('click', async () => {
  const val = $('tokenInput').value.trim();
  try {
    await chrome.runtime.sendMessage({ type: 'setToken', token: val });
    cachedBridgeToken = val;
    $('tokenInput').value = '';
    $('tokenInput').placeholder = val ? '已保存并重新配对' : '已清除令牌';
  } catch {
    /* ignore */
  }
  setTimeout(refresh, 700);
});

$('autoTabGroupToggle')?.addEventListener('change', async (ev) => {
  const enabled = !!ev.target.checked;
  autoTabGroupPending = true;
  try {
    await chrome.runtime.sendMessage({ type: 'setAutoTabGroup', enabled });
  } catch {
    /* ignore */
  } finally {
    autoTabGroupPending = false;
  }
});

$('recToggle')?.addEventListener('click', async () => {
  const isRecording = $('recToggle').className.includes('rec-active');
  try {
    const res = await chrome.runtime.sendMessage({ type: isRecording ? 'recorder.stop' : 'recorder.start' });
    if (res && res.ok) {
      renderRecorder(res);
      showRecMsg(isRecording ? `已停止录制（共 ${res.count} 步）` : '已开始录制当前标签页（零黄条）');
    } else {
      showRecMsg((res && res.error) || '录制操作失败', true);
    }
  } catch (e) {
    showRecMsg(String((e && e.message) || e), true);
  }
});

async function copyRecordedFormat(format, label) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'recorder.export', format });
    if (!res || !res.ok || !res.json) {
      showRecMsg((res && res.error) || '导出失败', true);
      return;
    }
    await navigator.clipboard.writeText(res.json);
    showRecMsg(`已复制 ${res.count} 步（${label}）到剪贴板`);
  } catch (e) {
    showRecMsg(`复制失败: ${String((e && e.message) || e)}`, true);
  }
}

$('recCopyMcp')?.addEventListener('click', () => copyRecordedFormat('mcp', 'MCP edge_act steps[]'));
$('recCopyBatch')?.addEventListener('click', () => copyRecordedFormat('batch', 'CLI edge-ctl batch'));

$('recUndo')?.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'recorder.removeLast' });
    if (res && res.ok) renderRecorder(res);
  } catch {
    /* ignore */
  }
});

$('recClear')?.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'recorder.clear' });
    if (res && res.ok) {
      renderRecorder(res);
      showRecMsg('已清空录制步骤');
    }
  } catch {
    /* ignore */
  }
});

refresh();
const refreshTimer = setInterval(refresh, 2000);
window.addEventListener('unload', () => clearInterval(refreshTimer));
