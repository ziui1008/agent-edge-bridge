// popup.js — v2.2.1-beta 扩展实时状态看板（主备/租约/鉴权模式/令牌配对/近况错误/一键摘除调试条）
const $ = (id) => document.getElementById(id);

let wsInputInitialized = false;
let refreshing = false;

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

async function readStoredBridgeToken() {
  try {
    const data = await chrome.storage.local.get(['bridgeToken']);
    return typeof data?.bridgeToken === 'string' ? data.bridgeToken.trim() : '';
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

    const storedToken = await readStoredBridgeToken();
    const health = await fetchBridgeHealth(st.wsUrl, storedToken);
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
    $('tokenInput').value = '';
    $('tokenInput').placeholder = val ? '已保存并重新配对' : '已清除令牌';
  } catch {
    /* ignore */
  }
  setTimeout(refresh, 700);
});

refresh();
const refreshTimer = setInterval(refresh, 2000);
window.addEventListener('unload', () => clearInterval(refreshTimer));
