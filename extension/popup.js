// popup.js — 显示扩展侧连接状态，支持重连、一键摘除调试条与改桥地址
const $ = (id) => document.getElementById(id);

let wsInputInitialized = false;

async function refresh() {
  let st = null;
  try {
    st = await chrome.runtime.sendMessage({ type: 'status.get' });
  } catch {
    /* service worker 可能刚被回收 */
  }

  if (!st || typeof st !== 'object') {
    $('state').textContent = '未知（service worker 未响应）';
    $('state').className = 'v bad';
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
  $('ver').textContent = st.version ? `${st.version}${st.clientId ? ` (${st.clientId})` : ''}` : '—';
  const att = Array.isArray(st.attachedTabs) ? st.attachedTabs : [];
  $('att').textContent = att.length ? att.join(', ') : '无';
  if (st.lastError) {
    $('err').hidden = false;
    $('err').textContent = st.lastError;
  } else {
    $('err').hidden = true;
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

refresh();
setInterval(refresh, 1500);
