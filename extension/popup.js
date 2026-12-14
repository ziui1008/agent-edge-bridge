// popup.js — v2.0.1 扩展实时状态看板（主备/租约/鉴权模式/令牌配对/近况错误/一键摘除调试条）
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

async function fetchBridgeHealth(wsUrl) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1200);
  try {
    const r = await fetch(deriveHttpHealthUrl(wsUrl), { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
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
    $('state').textContent = on ? '已连接' : '未连接';
    $('state').className = 'v ' + (on ? 'ok' : 'bad');
    $('ws').textContent = st.wsUrl || '—';
    if (!wsInputInitialized && st.wsUrl) {
      $('wsInput').value = st.wsUrl;
      wsInputInitialized = true;
    }

    const health = await fetchBridgeHealth(st.wsUrl);
    const selfExt =
      health && Array.isArray(health.extensions)
        ? health.extensions.find((e) => e && e.clientId === st.clientId)
        : null;

    const browserTag = selfExt && selfExt.browser ? selfExt.browser : '';
    $('ver').textContent = `${st.version || '—'}${browserTag ? ` · ${browserTag}` : ''}${st.clientId ? ` (${st.clientId})` : ''}`;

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
    } else if (health && health.ok) {
      const isPrimary = selfExt ? !!selfExt.isPrimary : health.extension?.clientId === st.clientId;
      $('roleBadge').textContent = isPrimary ? 'Primary' : 'Standby';
      $('roleBadge').className = 'badge ' + (isPrimary ? 'primary' : 'standby');
      const authTag = health.authMode ? ` · ${health.authMode}` : '';
      $('bridgeInfo').textContent = `v${health.version || '?'}${authTag} · ${health.memoryRssMB ?? '?'} MB · RPC ${health.rpcCount ?? 0}`;
      $('leases').textContent = `${health.activeLeases ?? 0} 租约 / ${health.extensionCount ?? 1} 端`;
    } else {
      $('roleBadge').textContent = '已连接';
      $('roleBadge').className = 'badge primary';
      $('bridgeInfo').textContent = '在线（/health 不可达）';
      $('leases').textContent = '—';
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
