// selftest.mjs — 协议与安全回归测试（无需真实浏览器）
//
//   node selftest.mjs                # 自动在隔离端口起停测试桥并跑全套 12 项用例
//   node selftest.mjs <http> <ws>    # 也可针对外部已启动的测试桥运行协议测试

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const ok = (m) => console.log('  \u2713 ' + m);
const bad = (m) => {
  console.error('  \u2717 ' + m);
  fails++;
};
const assert = (cond, msg, extra = '') => (cond ? ok(msg + (extra ? ` (${extra})` : '')) : bad(msg + (extra ? `: ${extra}` : '')));

/* --------------------------------------------------------- 帧编解码 */

function frame(opcode, payload, { fin = true, mask = true } = {}) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const head = [(fin ? 0x80 : 0) | opcode];
  const m = mask ? 0x80 : 0;
  if (p.length < 126) head.push(m | p.length);
  else if (p.length < 65536) head.push(m | 126);
  else head.push(m | 127);
  const h = Buffer.from(head);
  let ext = Buffer.alloc(0);
  if (p.length >= 126 && p.length < 65536) {
    ext = Buffer.alloc(2);
    ext.writeUInt16BE(p.length, 0);
  } else if (p.length >= 65536) {
    ext = Buffer.alloc(8);
    ext.writeBigUInt64BE(BigInt(p.length), 0);
  }
  if (!mask) return Buffer.concat([h, ext, p]);
  const key = randomBytes(4);
  const masked = Buffer.from(p);
  for (let i = 0; i < masked.length; i++) masked[i] ^= key[i & 3];
  return Buffer.concat([h, ext, key, masked]);
}

function makeParser() {
  const st = { buf: Buffer.alloc(0), frag: [], fragOp: 0 };
  return (chunk, onFrame) => {
    st.buf = st.buf.length ? Buffer.concat([st.buf, chunk]) : chunk;
    for (;;) {
      const b = st.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < off + 2) return;
        len = b.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (b.length < off + 8) return;
        len = Number(b.readBigUInt64BE(off));
        off += 8;
      }
      let key = null;
      if (masked) {
        if (b.length < off + 4) return;
        key = b.subarray(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (key) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      st.buf = b.subarray(off + len);

      if (opcode === 0x0) {
        st.frag.push(payload);
        if (!fin) continue;
        const full = Buffer.concat(st.frag);
        const op = st.fragOp;
        st.frag = [];
        st.fragOp = 0;
        onFrame({ opcode: op, payload: full });
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          st.fragOp = opcode;
          st.frag = [payload];
          continue;
        }
        onFrame({ opcode, payload });
        continue;
      }
      onFrame({ opcode, payload });
    }
  };
}

function toValidExtOrigin(origin) {
  if (typeof origin !== 'string') return origin;
  const m = origin.match(/^(chrome-extension|extension):\/\/([^/]+)$/i);
  if (!m) return origin;
  const host = m[2];
  if (/^[a-p]{32}$/i.test(host)) return origin;
  const hex = createHash('sha256').update(host).digest('hex').slice(0, 32);
  let id32 = '';
  for (let i = 0; i < 32; i++) {
    id32 += String.fromCharCode(97 + parseInt(hex[i], 16));
  }
  return `${m[1]}://${id32}`;
}

function getTestLocalToken() {
  try {
    if (typeof TEST_TOKEN_FILE === 'string' && existsSync(TEST_TOKEN_FILE)) {
      return readFileSync(TEST_TOKEN_FILE, 'utf8').trim();
    }
  } catch {}
  return '';
}

function httpReq(port, method, path, { headers = {}, body = null, noAuth = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization' || k.toLowerCase() === 'x-bridge-token');
    const autoTok = !noAuth && !hasAuth && (port === 19224 || port === 19226 || port === 19232) ? getTestLocalToken() : '';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: {
          ...(autoTok ? { authorization: `Bearer ${autoTok}` } : {}),
          ...(payload ? { 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function wsHandshake(wsPort, { origin = null, path = '/', rawOrigin = false, extraHeaders = {} } = {}) {
  const effectiveOrigin = origin != null && !rawOrigin ? toValidExtOrigin(origin) : origin;
  const key = randomBytes(16).toString('base64');
  const sock = connect(wsPort, '127.0.0.1');
  const parse = makeParser();
  const inbox = [];
  let onMsgHandler = null;
  let deliveredIdx = 0;

  const head = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 6000);
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${wsPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (effectiveOrigin != null) lines.push(`Origin: ${effectiveOrigin}`);
      for (const [hk, hv] of Object.entries(extraHeaders || {})) {
        if (hv != null) lines.push(`${hk}: ${hv}`);
      }
      lines.push('', '');
      sock.write(lines.join('\r\n'));
    });

    const onFirst = (chunk) => {
      const s = chunk.toString('latin1');
      const idx = s.indexOf('\r\n\r\n');
      if (idx < 0) return;
      sock.removeListener('data', onFirst);
      clearTimeout(timer);
      const h = s.slice(0, idx);
      if (/^HTTP\/1\.1 101/.test(h)) {
        const dispatch = (f) => {
          inbox.push(f);
          if (onMsgHandler) {
            deliveredIdx = inbox.length;
            onMsgHandler(f);
          }
        };
        sock.on('data', (c) => parse(c, dispatch));
        const rest = chunk.subarray(idx + 4);
        if (rest.length) parse(rest, dispatch);
      }
      resolve({ head: h, key });
    };
    sock.on('data', onFirst);
  });

  return {
    sock,
    inbox,
    head: head.head,
    expectedAccept: createHash('sha1').update(head.key + GUID).digest('base64'),
    setOnFrame(fn) {
      onMsgHandler = fn;
      while (onMsgHandler && deliveredIdx < inbox.length) {
        onMsgHandler(inbox[deliveredIdx++]);
      }
    },
    sendJson(o) {
      sock.write(frame(0x1, JSON.stringify(o)));
    },
  };
}

function attachFakeExtHandler(client, label = 'default') {
  let nextFakeTabId = 100;
  const fakeTabs = [{ id: 1, active: true, windowId: 1, url: 'https://selftest.local/' }];
  client.setOnFrame((f) => {
    if (f.opcode !== 0x1) return;
    let msg;
    try {
      msg = JSON.parse(f.payload.toString());
    } catch {
      return;
    }
    if (msg.type === 'ping') {
      client.sendJson({ type: 'pong', t: Date.now() });
      return;
    }
    if (!msg.method) return;
    if (msg.method === 'no.such.method') {
      client.sendJson({ id: msg.id, ok: false, error: 'unknown method: ' + msg.method });
    } else if (msg.method === 'hang.forever') {
      // 故意不回复，用于测试断连立刻失败
    } else if (msg.method === 'whoami') {
      client.sendJson({ id: msg.id, ok: true, result: { who: label } });
    } else if (msg.method === 'echo.len') {
      const s = String(msg.params?.data || '');
      client.sendJson({ id: msg.id, ok: true, result: { len: s.length, head: s.slice(0, 8), tail: s.slice(-8) } });
    } else if (msg.method === 'tab.create') {
      const id = ++nextFakeTabId;
      const tab = { id, active: !!msg.params?.active, windowId: 1, url: msg.params?.url || 'about:blank' };
      fakeTabs.push(tab);
      client.sendJson({ id: msg.id, ok: true, result: tab });
    } else if (msg.method === 'tab.keepAwake') {
      client.sendJson({
        id: msg.id,
        ok: true,
        result: { tabId: msg.params?.tabId, keepAwake: !!msg.params?.keepAwake, autoDiscardable: !msg.params?.keepAwake },
      });
    } else if (msg.method === 'tab.close') {
      const ids = new Set(Array.isArray(msg.params?.tabIds) ? msg.params.tabIds : msg.params?.tabId != null ? [msg.params.tabId] : []);
      for (let i = fakeTabs.length - 1; i >= 0; i--) {
        if (ids.has(fakeTabs[i].id)) fakeTabs.splice(i, 1);
      }
      client.sendJson({ id: msg.id, ok: true, result: { closed: [...ids], count: ids.size } });
    } else if (msg.params?.delayMs > 0) {
      const t0 = Date.now();
      setTimeout(() => {
        client.sendJson({
          id: msg.id,
          ok: true,
          result: { method: msg.method, tabId: msg.params?.tabId, t0, t1: Date.now(), tag: msg.params?.tag || null },
        });
      }, Number(msg.params.delayMs));
    } else if (msg.method === 'audio.capture' || msg.method === 'capture_page_audio') {
      const filePath = msg.params?.mockFilePath || join(homedir(), 'Downloads', 'agent_edge_audio', 'mock-capture.mp3');
      client.sendJson({
        id: msg.id,
        ok: true,
        result: {
          success: true,
          filePath,
          audioUrl: 'https://selftest.local/media/sample.mp3',
          downloadId: Number(msg.params?.mockDownloadId || 8801),
          mime: 'audio/mpeg',
          fileSize: 2048,
          source: 'media-element',
          frameUrl: 'https://selftest.local/',
          frameId: 0,
          ...(msg.params?.mockNeedsRelocate ? { needsRelocate: true } : {}),
          ...(msg.params?.mockTargetFilename ? { targetFilename: msg.params.mockTargetFilename } : {}),
          candidates: [
            {
              url: 'https://selftest.local/media/sample.mp3',
              source: 'media-element',
              mime: 'audio/mpeg',
              frameId: 0,
              frameUrl: 'https://selftest.local/',
            },
          ],
        },
      });
    } else if (msg.method === 'audio.cleanup' || msg.method === 'cleanup_downloaded_audio') {
      if (label === 'audio-fallback' && msg.params?.downloadId == null) {
        client.sendJson({ id: msg.id, ok: false, error: 'unknown method: ' + msg.method });
      } else {
        client.sendJson({
          id: msg.id,
          ok: true,
          result: {
            removedPaths: [],
            erasedDownloadIds: msg.params?.downloadId != null ? [Number(msg.params.downloadId)] : [],
          },
        });
      }
    } else if (msg.method === 'tabs.list') {
      client.sendJson({ id: msg.id, ok: true, result: fakeTabs.map((t) => ({ ...t })) });
    } else {
      client.sendJson({ id: msg.id, ok: true, result: { method: msg.method, tabId: msg.params?.tabId ?? 1, ok: true } });
    }
  });
}

const TEST_STATE_DIR = join(tmpdir(), `aeb-selftest-state-${process.pid}-${Date.now()}`);
const TEST_TOKEN_FILE = join(TEST_STATE_DIR, 'token');
process.env.BRIDGE_TOKEN_FILE = TEST_TOKEN_FILE;

async function spawnBridge(wsPort, httpPort, extraArgs = [], extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (!('BRIDGE_TOKEN_FILE' in extraEnv) && !('BRIDGE_TOKEN' in extraEnv)) {
    env.BRIDGE_TOKEN_FILE = TEST_TOKEN_FILE;
  }
  const child = spawn(process.execPath, [join(HERE, 'bridge.mjs'), '--port', String(wsPort), '--http', String(httpPort), '--no-pid', ...extraArgs], {
    cwd: HERE,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  for (let i = 0; i < 40; i++) {
    try {
      const r = await httpReq(httpPort, 'GET', '/health');
      if (r.status === 200) return { child, getLogs: () => logs };
    } catch {
      /* wait */
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error(`测试桥启动失败:\n${logs}`);
}

/* --------------------------------------------------------------- 主测试 */

const extHttp = process.argv[2] ? Number(process.argv[2]) : null;
const extWs = process.argv[3] ? Number(process.argv[3]) : null;

const strictBridge = extHttp ? null : await spawnBridge(19225, 19226);
const mainBridge = extHttp ? null : await spawnBridge(19223, 19224, ['--compat-open-dual']);

try {
  const HTTP_PORT = extHttp || 19224;
  const WS_PORT = extWs || 19223;

  if (strictBridge) {
    console.log('\n[1] 严格安全校验测试');
    const rNoOrigin = await wsHandshake(19225);
    assert(/^HTTP\/1\.1 403/.test(rNoOrigin.head), 'WS 拒绝无 Origin 连接', rNoOrigin.head.split('\r\n')[0]);
    rNoOrigin.sock.destroy();

    const rEvilOrigin = await wsHandshake(19225, { origin: 'https://evil.example' });
    assert(/^HTTP\/1\.1 403/.test(rEvilOrigin.head), 'WS 拒绝网页 Origin 连接', rEvilOrigin.head.split('\r\n')[0]);
    rEvilOrigin.sock.destroy();

    const rExtOrigin = await wsHandshake(19225, { origin: 'chrome-extension://testext123' });
    assert(/^HTTP\/1\.1 101/.test(rExtOrigin.head), 'WS 放行 chrome-extension:// Origin');
    rExtOrigin.sock.destroy();

    const httpEvilOrigin = await httpReq(19226, 'POST', '/rpc', {
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: { method: 'tabs.list' },
    });
    assert(httpEvilOrigin.status === 403, 'HTTP 拒绝网页 Origin 跨站请求', `status=${httpEvilOrigin.status}`);

    const httpBadCt = await httpReq(19226, 'POST', '/rpc', {
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ method: 'tabs.list' }),
    });
    assert(httpBadCt.status === 415, 'HTTP /rpc 拒绝 text/plain 防 no-cors 简单请求', `status=${httpBadCt.status}`);

    const httpBadHost = await httpReq(19226, 'GET', '/health', {
      headers: { host: 'evil.example:19226' },
    });
    assert(httpBadHost.status === 403, 'HTTP 拒绝伪造 Host 防 DNS Rebinding', `status=${httpBadHost.status}`);
  }

  console.log('\n[2] 协议往返与生命周期测试');
  const c1 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://selftest' });
  attachFakeExtHandler(c1);
  assert(/^HTTP\/1\.1 101/.test(c1.head), 'WS 握手 101');
  assert(c1.head.includes(c1.expectedAccept), 'Sec-WebSocket-Accept 正确');

  c1.sendJson({ type: 'hello', version: '1.2.0-selftest', clientId: 'test1', ua: 'selftest' });
  await sleep(150);

  const PKG_VERSION = JSON.parse(readFileSync(resolve(HERE, '..', 'package.json'), 'utf8')).version;
  let h = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(h.extensionConnected === true && h.version === PKG_VERSION, `health 在线且版本为 ${PKG_VERSION}`);

  const rpcCall = async (method, params = {}, timeoutMs = 8000, waitConnectMs = 0, clientId = '', agentId = '', browser = '') => {
    const r = await httpReq(HTTP_PORT, 'POST', '/rpc', {
      headers: { 'content-type': 'application/json', ...(agentId ? { 'x-agent-id': agentId } : {}) },
      body: {
        method,
        params,
        timeoutMs,
        waitConnectMs,
        ...(clientId ? { clientId } : {}),
        ...(browser ? { browser } : {}),
        ...(agentId ? { agentId } : {}),
      },
    });
    return { status: r.status, ...JSON.parse(r.text) };
  };

  const r1 = await rpcCall('tabs.list');
  assert(r1.ok && Array.isArray(r1.result) && r1.result[0]?.url === 'https://selftest.local/', 'RPC 往返正确');

  const r2 = await rpcCall('no.such.method');
  assert(r2.ok === false && /unknown method/.test(r2.error || ''), 'ok:false 错误透传正确');

  const beforePong = c1.inbox.filter((f) => f.opcode === 0xa).length;
  c1.sock.write(frame(0x9, 'hi'));
  await sleep(150);
  const afterPong = c1.inbox.filter((f) => f.opcode === 0xa).length;
  assert(afterPong > beforePong, 'WS ping -> pong');

  // 分片帧拼装
  const fragPayload = JSON.stringify({ type: 'hello', ua: 'fragtest', version: 'frag' });
  const bufFrag = Buffer.from(fragPayload, 'utf8');
  const half = Math.floor(bufFrag.length / 2);
  c1.sock.write(frame(0x1, bufFrag.subarray(0, half), { fin: false }));
  c1.sock.write(frame(0x0, bufFrag.subarray(half), { fin: true }));
  await sleep(150);
  h = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(h.extension && h.extension.ua === 'fragtest', '分片帧拼装正确');

  // 70KB 超长帧
  const big = 'x'.repeat(70000);
  c1.sendJson({ type: 'hello', ua: 'big:' + big.length, version: 'big', pad: big });
  await sleep(250);
  h = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(h.extension && String(h.extension.ua || '').startsWith('big:70000'), '70KB 超长帧（64位长度）解析正常');

  // 2MB 掩码大帧往返（验证 O(N) 分块队列 + 32位 >>> 0 XOR 字节级完整性）
  const big2m = 'ABCD1234'.repeat(262144); // 2,097,152 bytes
  const rBig = await rpcCall('echo.len', { data: big2m }, 10000);
  assert(rBig.ok && rBig.result?.len === 2097152 && rBig.result?.head === 'ABCD1234' && rBig.result?.tail === 'ABCD1234', '2MB 掩码大帧往返完整性校验通过');

  // 优雅 OP.CLOSE 帧：挂起中的 RPC 应立刻失败
  const tClose0 = Date.now();
  const pendingPromise = rpcCall('hang.forever', {}, 15000);
  await sleep(100);
  c1.sock.write(frame(0x8, Buffer.alloc(0)));
  const rGraceful = await pendingPromise;
  const dtGraceful = Date.now() - tClose0;
  assert(rGraceful.ok === false && dtGraceful < 1500, 'OP.CLOSE 优雅断开后在飞 RPC 立即失败', `${dtGraceful}ms`);

  await sleep(100);
  h = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(h.extensionConnected === false, 'OP.CLOSE 后 health 立刻变为 disconnected');
  c1.sock.destroy();

  // waitConnectMs：先发 RPC，300ms 后扩展连上
  const waitRpcPromise = rpcCall('tabs.list', {}, 5000, 3000);
  await sleep(300);
  const c2 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://selftest' });
  attachFakeExtHandler(c2);
  c2.sendJson({ type: 'hello', version: '1.2.0-selftest', clientId: 'test2', ua: 'selftest2' });
  const rWait = await waitRpcPromise;
  assert(rWait.ok === true && rWait.result[0]?.url === 'https://selftest.local/', 'waitConnectMs 等扩展重连后自动完成 RPC');

  // 暴力 destroy 断开也立即失败
  const tKill0 = Date.now();
  const pHang2 = rpcCall('hang.forever', {}, 15000);
  await sleep(100);
  c2.sock.destroy();
  const rKill = await pHang2;
  const dtKill = Date.now() - tKill0;
  assert(rKill.ok === false && dtKill < 1500, '暴力 destroy 断开后在飞 RPC 立即失败', `${dtKill}ms`);

  console.log('\n[3] 边界加固回归测试（多 Profile 零震荡主备切换 + 日志轮转）');
  const p1 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://profile-a' });
  attachFakeExtHandler(p1, 'profA');
  p1.sendJson({ type: 'hello', version: '1.2.1-test', clientId: 'profA', ua: 'edgeA' });
  await sleep(120);

  const p2 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://profile-b' });
  attachFakeExtHandler(p2, 'profB');
  p2.sendJson({ type: 'hello', version: '1.2.1-test', clientId: 'profB', ua: 'edgeB' });
  await sleep(250);

  const hMulti = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(hMulti.extensionCount === 2 && hMulti.multiProfileDetected === true, '双 Profile 共存零互踢 (extensionCount=2)');

  const whoDefault = await rpcCall('whoami');
  const whoB = await rpcCall('whoami', {}, 5000, 0, 'profB');
  assert(whoDefault.result?.who === 'profA' && whoB.result?.who === 'profB', '默认走主连接 profA，可按 clientId 路由到 profB');

  // 关闭主连接 p1 -> 备连接 p2 秒级晋升为主连接
  p1.sock.write(frame(0x8, Buffer.alloc(0)));
  await sleep(150);
  p1.sock.destroy();

  const hAfterFailover = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  const whoAfter = await rpcCall('whoami');
  assert(
    hAfterFailover.extensionConnected === true && hAfterFailover.extensionCount === 1 && !hAfterFailover.multiProfileDetected && whoAfter.result?.who === 'profB',
    '主连接断开后备用 profB 秒级晋升为主连接',
  );
  p2.sock.destroy();
  await sleep(100);

  // 日志轮转测试（阈值 400B）
  const tmpLog = join(tmpdir(), `edge-bridge-rot-${Date.now()}.log`);
  let rotBridge = null;
  try {
    rotBridge = await spawnBridge(19227, 19228, ['--log', tmpLog, '--max-log-bytes', '400', '--compat-open-dual']);
    for (let i = 0; i < 6; i++) {
      const c = await wsHandshake(19227, { origin: 'chrome-extension://rot' });
      c.sendJson({ type: 'hello', version: '1.2.1', clientId: 'rot' + i, ua: 'rotation-test-' + 'x'.repeat(40) });
      await sleep(40);
      c.sock.destroy();
    }
    await sleep(150);
    const hasBackup = existsSync(`${tmpLog}.1`);
    const curSize = existsSync(tmpLog) ? statSync(tmpLog).size : 0;
    assert(hasBackup && curSize < 1200, '日志超阈值自动轮转为 .1 且当前日志体积受控', `cur=${curSize}B`);
  } finally {
    if (rotBridge) rotBridge.child.kill('SIGKILL');
    for (const f of [tmpLog, `${tmpLog}.1`, `${tmpLog}.err`, `${tmpLog}.err.1`]) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  console.log('\n[4] HTTP Keep-Alive 连接复用与池化测试');
  const kaExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://keepalive-test' });
  attachFakeExtHandler(kaExt, 'ka');
  kaExt.sendJson({ type: 'hello', version: '1.3.1', clientId: 'ka', ua: 'keepalive-test' });
  await sleep(100);

  const kaHdrRes = await httpReq(HTTP_PORT, 'GET', '/health');
  const kaBefore = JSON.parse(kaHdrRes.text);
  assert(
    String(kaHdrRes.headers['keep-alive'] || '').includes('timeout=65'),
    'HTTP 响应包含 keep-alive: timeout=65',
    String(kaHdrRes.headers['keep-alive'] || ''),
  );

  // 通过子进程加载 client.mjs（指向测试端口）跑 30 次顺序 + 10 次并发 RPC，验证连接复用
  const clientUrl = new URL('./client.mjs', import.meta.url).href;
  const kaChildOut = await new Promise((resolve, reject) => {
    const script = `
      import { rpc, closeHttpPool } from ${JSON.stringify(clientUrl)};
      for (let i = 0; i < 30; i++) await rpc('tabs.list');
      await Promise.all(Array.from({ length: 10 }, () => rpc('tabs.list')));
      closeHttpPool();
      console.log('OK_40');
    `;
    const ch = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: HERE,
      env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    ch.stdout.on('data', (d) => (out += d.toString()));
    ch.stderr.on('data', (d) => (err += d.toString()));
    ch.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
  const kaAfter = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  const dReqs = (kaAfter.httpRequests || 0) - (kaBefore.httpRequests || 0);
  const dConns = (kaAfter.httpConnections || 0) - (kaBefore.httpConnections || 0);
  assert(
    kaChildOut === 'OK_40' && dReqs >= 41 && dConns <= 12,
    'client.mjs Keep-Alive 池复用 TCP 连接完成 40 次顺序+并发 RPC',
    `dReqs=${dReqs}, dConns=${dConns}`,
  );
  kaExt.sock.destroy();
  await sleep(80);

  console.log('\n[5] 安全鉴权与健壮性测试 (v1.4.0)');
  const hObs = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(
    typeof hObs.memoryRssMB === 'number' &&
      typeof hObs.pendingRpcs === 'number' &&
      typeof hObs.rpcCount === 'number' &&
      typeof hObs.httpConnections === 'number' &&
      typeof hObs.httpRequests === 'number',
    'health 暴露资源与观测指标',
    `rss=${hObs.memoryRssMB}MB, rpcs=${hObs.rpcCount}`,
  );

  let tokBridge = null;
  try {
    tokBridge = await spawnBridge(19229, 19230, [], { BRIDGE_TOKEN: 'test-secret-140' });

    // v2.2.3: 默认禁用 WS ?token=（需 --allow-query-token），且 strict 模式无鉴权 hello 会被 4001 踢出
    const wsQueryRejected = await wsHandshake(19229, { origin: 'chrome-extension://toktest', path: '/?token=test-secret-140' });
    assert(/^HTTP\/1\.1 403/.test(wsQueryRejected.head), 'Token 模式默认拒绝 WS ?token= (403)');
    wsQueryRejected.sock.destroy();

    const wsNoTok = await wsHandshake(19229, { origin: 'chrome-extension://toktest' });
    let wsNoTokClosedCode = 0;
    wsNoTok.setOnFrame((f) => {
      if (f.opcode === 0x8 && f.payload.length >= 2) wsNoTokClosedCode = f.payload.readUInt16BE(0);
    });
    wsNoTok.sendJson({ type: 'hello', version: '2.2.3', clientId: 'unauthed-strict', ua: 'toktest' });
    await sleep(100);
    assert(wsNoTokClosedCode === 4001, 'Strict 模式无鉴权 hello 返回 4001 关闭', `code=${wsNoTokClosedCode}`);
    wsNoTok.sock.destroy();

    // 首帧 auth.challenge + HMAC-SHA256 零 URL 泄露鉴权通过
    const wsOkTok = await wsHandshake(19229, { origin: 'chrome-extension://toktest' });
    let challengeNonce = '';
    wsOkTok.setOnFrame((f) => {
      if (f.opcode !== 0x1) return;
      try {
        const m = JSON.parse(f.payload.toString('utf8'));
        if (m.type === 'auth.challenge' && m.nonce) challengeNonce = m.nonce;
      } catch {}
    });
    await sleep(60);
    attachFakeExtHandler(wsOkTok, 'tok');
    const authProof = createHmac('sha256', 'test-secret-140').update(challengeNonce).digest('hex');
    wsOkTok.sendJson({ type: 'hello', version: '2.2.3', clientId: 'tok', ua: 'toktest', authProof });
    assert(/^HTTP\/1\.1 101/.test(wsOkTok.head) && !!challengeNonce, 'Token 模式 WS 首帧 Challenge-Response HMAC 鉴权通过 (101)');
    await sleep(100);

    const tabsNoTok = await httpReq(19230, 'GET', '/tabs');
    const shotNoTok = await httpReq(19230, 'GET', '/shot?tabId=1');
    const rpcNoTok = await httpReq(19230, 'POST', '/rpc', { headers: { 'content-type': 'application/json' }, body: { method: 'tabs.list' } });
    const sdNoTok = await httpReq(19230, 'POST', '/shutdown', { headers: { 'content-type': 'application/json' }, body: {} });
    const tabsNoTokJson = JSON.parse(tabsNoTok.text || '{}');
    assert(
      tabsNoTok.status === 401 &&
        shotNoTok.status === 401 &&
        rpcNoTok.status === 401 &&
        sdNoTok.status === 401 &&
        tabsNoTokJson.code === 'UNAUTHORIZED' &&
        tabsNoTokJson.retryable === false &&
        typeof tabsNoTokJson.hint === 'string',
      'Token 模式 /tabs /shot /rpc /shutdown 全端点未鉴权返回 401 且 v1 含 code/retryable/hint',
    );

    const tabsOk = await httpReq(19230, 'GET', '/tabs', { headers: { authorization: 'Bearer test-secret-140' } });
    const rpcOk = await httpReq(19230, 'POST', '/rpc', {
      headers: { authorization: 'Bearer test-secret-140', 'content-type': 'application/json' },
      body: { method: 'tabs.list' },
    });
    assert(tabsOk.status === 200 && rpcOk.status === 200, 'Token 模式 Bearer 鉴权访问 /tabs 与 /rpc 返回 200');
    wsOkTok.sock.destroy();
  } finally {
    if (tokBridge) tokBridge.child.kill('SIGKILL');
  }

  console.log('\n[6] 同窗口多 Agent 租约隔离与同 Tab 写串行测试 (v1.5.0)');
  const maExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://multi-agent-test' });
  attachFakeExtHandler(maExt, 'ma');
  maExt.sendJson({ type: 'hello', version: '1.5.0', clientId: 'ma', ua: 'multi-agent-test' });
  await sleep(120);

  const claimA = await rpcCall('tab.claim', { url: 'https://agent-a.local/', label: 'worker-A' }, 5000, 0, '', 'agentA');
  const claimB = await rpcCall('tab.claim', { url: 'https://agent-b.local/', label: 'worker-B' }, 5000, 0, '', 'agentB');
  const tabA = claimA.result?.tabId;
  const tabB = claimB.result?.tabId;
  assert(
    claimA.ok && claimA.result?.created && tabA > 1 && claimB.ok && claimB.result?.created && tabB > tabA,
    'tab.claim(url) 为不同 Agent 后台分配并锁定独立 tabId',
    `tabA=${tabA}, tabB=${tabB}`,
  );

  const maTabs = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/tabs')).text);
  const entryA = (maTabs.tabs || []).find((t) => t.id === tabA);
  const maHealth = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(
    entryA?.leasedBy === 'agentA' && maHealth.activeLeases >= 2,
    'tabs.list 标注 leasedBy 且 health 暴露 activeLeases',
    `leasedBy=${entryA?.leasedBy}, activeLeases=${maHealth.activeLeases}`,
  );

  const stealClick = await rpcCall('click', { tabId: tabA, x: 10, y: 10 }, 5000, 0, '', 'agentB');
  const stealClose = await rpcCall('tab.close', { tabIds: [tabA] }, 5000, 0, '', 'agentB');
  const anonSnap = await rpcCall('dom.snapshot', { tabId: tabA }, 5000, 0, '', '');
  assert(
    stealClick.status === 409 && stealClose.status === 409 && anonSnap.status === 409,
    '跨 Agent 或匿名越权操作已锁定 Tab 返回 409 拦截',
  );

  const sharedRead = await rpcCall('dom.read', { tabId: tabA, allowSharedRead: true }, 5000, 0, '', 'agentB');
  assert(sharedRead.ok === true, '显式 allowSharedRead=true 的跨 Agent 只读放行');

  // 同 Tab 写串行性验证（2 次 130ms click 必须严格首尾不相交）
  const [same1, same2] = await Promise.all([
    rpcCall('click', { tabId: tabA, x: 10, y: 10, delayMs: 130, tag: 's1' }, 5000, 0, '', 'agentA'),
    rpcCall('click', { tabId: tabA, x: 20, y: 20, delayMs: 130, tag: 's2' }, 5000, 0, '', 'agentA'),
  ]);
  const sameNonOverlap =
    same1.ok &&
    same2.ok &&
    (same1.result.t1 <= same2.result.t0 + 2 || same2.result.t1 <= same1.result.t0 + 2);
  assert(
    sameNonOverlap,
    '同 Tab 并发写操作自动严格串行排队',
    `s1=[${same1.result?.t0},${same1.result?.t1}], s2=[${same2.result?.t0},${same2.result?.t1}]`,
  );

  // 跨 Tab 并发性验证（tabA 与 tabB 各 150ms click 必须真并行：时间区间重叠且总耗时远低于串行下界）
  const tPar0 = Date.now();
  const [parA, parB] = await Promise.all([
    rpcCall('click', { tabId: tabA, x: 10, y: 10, delayMs: 150, tag: 'pA' }, 5000, 0, '', 'agentA'),
    rpcCall('click', { tabId: tabB, x: 10, y: 10, delayMs: 150, tag: 'pB' }, 5000, 0, '', 'agentB'),
  ]);
  const parMs = Date.now() - tPar0;
  const parOverlapped =
    parA.ok &&
    parB.ok &&
    Math.max(parA.result.t0, parB.result.t0) < Math.min(parA.result.t1, parB.result.t1);
  assert(
    parOverlapped && parMs < 295,
    '不同 Tab 跨 Agent 写操作 100% 真并行',
    `${parMs}ms (< 300ms 串行下界)`,
  );

  // TTL 到期自动失效 + tab.removed 事件自动清租约
  const shortClaim = await rpcCall('tab.claim', { tabId: tabB, ttlMs: 1200, force: true }, 5000, 0, '', 'agentTemp');
  assert(shortClaim.ok === true, 'force=true 支持强行接管并设置短 TTL');
  await sleep(1300);
  const afterTtl = await rpcCall('click', { tabId: tabB, x: 1, y: 1 }, 5000, 0, '', 'agentB');
  assert(afterTtl.ok === true, '租约 TTL 过期后自动释放');

  // 验证扩展侧 tab.removed 推送立即清理租约
  await rpcCall('tab.claim', { tabId: tabB }, 5000, 0, '', 'agentB');
  maExt.sendJson({ type: 'tab.removed', tabId: tabB });
  await sleep(80);
  const leasesAfterRemove = await rpcCall('tab.leases', {}, 5000);
  assert(
    !(leasesAfterRemove.result?.leases || []).some((l) => l.tabId === tabB),
    'tab.removed 事件即时清理对应租约',
  );

  const relA = await rpcCall('tab.release', { close: true }, 5000, 0, '', 'agentA');
  const leasesEnd = await rpcCall('tab.leases', {}, 5000);
  assert(
    relA.ok && relA.result?.closed === true && relA.result?.count === 1 && leasesEnd.result?.count === 0,
    'tab.release(close=true) 释放并关闭专属标签页',
  );

  maExt.sock.destroy();
  await sleep(80);

  console.log('\n[7] v1.6.0 音频路由、路径隔离清理与 dom.fill/audio.capture 串行测试');
  const audioExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://audio-v16-test' });
  attachFakeExtHandler(audioExt, 'audio-fallback');
  audioExt.sendJson({ type: 'hello', version: '1.6.0', clientId: 'audio-v16', ua: 'audio-v16-test' });
  await sleep(120);

  const audioDir = resolve(homedir(), 'Downloads', 'agent_edge_audio');
  const audioDirExistedBefore = existsSync(audioDir);
  const customRoot = join(tmpdir(), `agent-edge-audio-test-${Date.now()}-${process.pid}`);
  const customAudioDir = join(customRoot, 'agent_edge_audio');
  const customAudioFile = join(customAudioDir, 'captured-custom.mp3');
  const tempAudioFile = join(audioDir, `selftest-${Date.now()}-${process.pid}.mp3`);
  const ctlGuardFile = join(audioDir, `selftest-ctl-guard-${Date.now()}-${process.pid}.mp3`);
  const symlinkTarget = join(tmpdir(), `agent-edge-sym-target-${Date.now()}-${process.pid}.mp3`);
  const symlinkInAudio = join(audioDir, `selftest-sym-${Date.now()}-${process.pid}.mp3`);

  try {
    mkdirSync(audioDir, { recursive: true });
    mkdirSync(customAudioDir, { recursive: true });
    writeFileSync(customAudioFile, Buffer.from('ID3-custom-selftest'));
    writeFileSync(tempAudioFile, Buffer.from('ID3-selftest-audio'));
    writeFileSync(symlinkTarget, Buffer.from('do-not-delete'));

    // 7.1) 登记前 customAudioDir 越界应返回 403；经 audio.capture 路由登记后才允许清理（且不返回 Base64）
    const preRegReject = await rpcCall('audio.cleanup', { filePath: customAudioFile });
    assert(preRegReject.status === 403 && preRegReject.ok === false, '未登记的自定义目录音频路径被 audio.cleanup 403 拦截');

    const capRes1 = await rpcCall('audio.capture', { tabId: 1, mockFilePath: customAudioFile, mockDownloadId: 9001 });
    const capRes2 = await rpcCall('capture_page_audio', { tabId: 1, mockFilePath: tempAudioFile, mockDownloadId: 9002 });
    const noBase64 =
      !('base64' in (capRes1.result || {})) &&
      !('data' in (capRes1.result || {})) &&
      !('base64' in (capRes2.result || {})) &&
      !('data' in (capRes2.result || {}));
    assert(
      capRes1.ok &&
        capRes1.result?.filePath === customAudioFile &&
        capRes2.ok &&
        capRes2.result?.filePath === tempAudioFile &&
        noBase64,
      'audio.capture / capture_page_audio 路由并登记 capturedAudioFiles 且不返回 Base64',
    );

    // 7.1b) 扩展落到根目录时由 bridge.mjs 原子重定位至 agent_edge_audio/ 且支持 downloadId 清理
    const strayFile = join(customRoot, 'stray-download.mp3');
    writeFileSync(strayFile, Buffer.from('ID3-stray-relocate'));
    const capReloc = await rpcCall('audio.capture', {
      tabId: 1,
      mockFilePath: strayFile,
      mockNeedsRelocate: true,
      mockTargetFilename: 'agent_edge_audio/relocated-test.mp3',
      mockDownloadId: 9999,
    });
    const expectedRelocPath = join(customRoot, 'agent_edge_audio', 'relocated-test.mp3');
    const cleanRelocById = await rpcCall('audio.cleanup', { downloadId: 9999 });
    assert(
      capReloc.ok &&
        capReloc.result?.relocated === true &&
        capReloc.result?.filePath === expectedRelocPath &&
        !('needsRelocate' in (capReloc.result || {})) &&
        !('targetFilename' in (capReloc.result || {})) &&
        !existsSync(strayFile) &&
        cleanRelocById.ok &&
        cleanRelocById.result?.count === 1 &&
        !existsSync(expectedRelocPath),
      'needsRelocate=true 时原子移入 agent_edge_audio/ 且支持按 downloadId 清理已移入文件',
    );

    // 7.2) 参数缺失 (400) 与路径越界/遍历/空字节拒绝 (403)
    const cleanMissing = await rpcCall('audio.cleanup', {});
    const cleanTrav1 = await rpcCall('audio.cleanup', { filePath: '../secret.mp3' });
    const cleanTrav2 = await rpcCall('cleanup_downloaded_audio', { filePath: join(audioDir, '..', 'secret.mp3') });
    const cleanTravArr = await rpcCall('audio.cleanup', { filePaths: ['good.mp3', '..\\escape.mp3'] });
    const cleanOutScope = await rpcCall('cleanup_downloaded_audio', {
      filePath: process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/passwd',
    });
    const cleanSubdir = await rpcCall('audio.cleanup', { filePath: join(audioDir, 'nested', 'bad.mp3') });
    const cleanNull = await rpcCall('audio.cleanup', { filePath: 'bad\0.mp3' });
    assert(cleanMissing.status === 400, 'audio.cleanup 缺少参数返回 400');
    assert(
      cleanTrav1.status === 403 &&
        cleanTrav2.status === 403 &&
        cleanTravArr.status === 403 &&
        cleanOutScope.status === 403 &&
        cleanSubdir.status === 403 &&
        cleanNull.status === 403,
      'audio.cleanup / cleanup_downloaded_audio 严格拦截 .. 遍历、越界路径、子目录与空字节 (403)',
    );

    // 7.3) 符号链接安全校验（若当前 Windows 权限不允许创建 symlink 则安全跳过）
    let symlinkCreated = false;
    try {
      symlinkSync(symlinkTarget, symlinkInAudio);
      symlinkCreated = true;
    } catch {
      ok('跳过 symlink 创建用例（当前环境无创建符号链接权限）');
    }
    if (symlinkCreated) {
      const cleanSym = await rpcCall('audio.cleanup', { filePath: symlinkInAudio });
      assert(cleanSym.status === 403 && existsSync(symlinkTarget), 'audio.cleanup 拒绝清理符号链接且不触碰目标文件 (403)');
    }

    // 7.4) 合法临时音频通过 unlinkSync 回退清理（包含 ~/Downloads/agent_edge_audio 与已登记自定义目录）
    const cleanValid = await rpcCall('cleanup_downloaded_audio', { filePath: tempAudioFile });
    const cleanCustom = await rpcCall('audio.cleanup', { filePath: customAudioFile });
    const cleanById = await rpcCall('audio.cleanup', { downloadId: 9001 });
    assert(
      cleanValid.ok &&
        cleanValid.result?.success === true &&
        cleanValid.result?.count === 1 &&
        !existsSync(tempAudioFile) &&
        cleanCustom.ok &&
        !existsSync(customAudioFile) &&
        cleanById.ok &&
        Array.isArray(cleanById.result?.erasedDownloadIds) &&
        cleanById.result.erasedDownloadIds.includes(9001),
      '合法音频文件通过 unlinkSync 回退与 downloadId 清理成功',
    );

    // 7.5) dom.fill 与 audio.capture/capture_page_audio 同 Tab 严格写串行
    const [fill1, fill2] = await Promise.all([
      rpcCall('dom.fill', { tabId: 1, selector: '#a', text: 'one', delayMs: 130, tag: 'f1' }),
      rpcCall('dom.fill', { tabId: 1, selector: '#b', text: 'two', delayMs: 130, tag: 'f2' }),
    ]);
    assert(
      fill1.ok &&
        fill2.ok &&
        (fill1.result.t1 <= fill2.result.t0 + 2 || fill2.result.t1 <= fill1.result.t0 + 2),
      'dom.fill 同 Tab 并发调用严格串行排队',
      `f1=[${fill1.result?.t0},${fill1.result?.t1}], f2=[${fill2.result?.t0},${fill2.result?.t1}]`,
    );

    const [capSer1, capSer2] = await Promise.all([
      rpcCall('audio.capture', { tabId: 1, delayMs: 130, tag: 'ac1' }),
      rpcCall('capture_page_audio', { tabId: 1, delayMs: 130, tag: 'ac2' }),
    ]);
    assert(
      capSer1.ok &&
        capSer2.ok &&
        (capSer1.result.t1 <= capSer2.result.t0 + 2 || capSer2.result.t1 <= capSer1.result.t0 + 2),
      'audio.capture / capture_page_audio 同 Tab 并发调用严格串行排队',
      `ac1=[${capSer1.result?.t0},${capSer1.result?.t1}], ac2=[${capSer2.result?.t0},${capSer2.result?.t1}]`,
    );

    // 7.6) ctl.mjs cleanup-audio 参数校验回归（缺失值 / 非法整数 / 粘连 --all 不得误删文件）
    writeFileSync(ctlGuardFile, Buffer.from('ID3-ctl-guard'));
    const runCtl = (ctlArgs) =>
      new Promise((resolvePromise, rejectPromise) => {
        const ch = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...ctlArgs], {
          cwd: HERE,
          env: {
            ...process.env,
            BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`,
            BRIDGE_WS_PORT: String(WS_PORT),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        ch.stdout.on('data', (d) => (out += d.toString()));
        ch.stderr.on('data', (d) => (err += d.toString()));
        const timer = setTimeout(() => {
          ch.kill('SIGKILL');
          rejectPromise(new Error(`ctl.mjs 超时: ${ctlArgs.join(' ')}`));
        }, 5000);
        ch.on('exit', (code) => {
          clearTimeout(timer);
          resolvePromise({ code, out, err });
        });
      });

    const ctlMissingId = await runCtl(['cleanup-audio', '--download-id']);
    assert(ctlMissingId.code === 1, 'ctl cleanup-audio --download-id 缺参退出 code=1', `code=${ctlMissingId.code}`);

    const ctlIdBeforeAll = await runCtl(['cleanup-audio', '--download-id', '--all']);
    assert(
      ctlIdBeforeAll.code === 1 && existsSync(ctlGuardFile),
      'ctl cleanup-audio --download-id --all 退出 code=1 且未触发全删',
      `code=${ctlIdBeforeAll.code}`,
    );

    const ctlBadIdWithAll = await runCtl(['cleanup-audio', '--download-id', 'abc', '--all']);
    assert(
      ctlBadIdWithAll.code === 1 && existsSync(ctlGuardFile),
      'ctl cleanup-audio --download-id abc --all 退出 code=1 且 agent_edge_audio 临时文件完好',
      `code=${ctlBadIdWithAll.code}`,
    );

    const ctlFileBeforeAll = await runCtl(['cleanup-audio', '--file', '--all']);
    assert(
      ctlFileBeforeAll.code === 1 && existsSync(ctlGuardFile),
      'ctl cleanup-audio --file --all 退出 code=1 且未触发全删',
      `code=${ctlFileBeforeAll.code}`,
    );
  } finally {
    audioExt.sock.destroy();
    await sleep(60);
    for (const f of [tempAudioFile, ctlGuardFile, customAudioFile, symlinkInAudio, symlinkTarget]) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(customRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (!audioDirExistedBefore) {
      try {
        rmSync(audioDir, { recursive: false });
      } catch {
        /* ignore if non-empty */
      }
    }
  }

  console.log('\n[8] 双浏览器（Edge / Chrome）确定性路由与隔离回归');
  const chExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://chrome-real' });
  attachFakeExtHandler(chExt, 'chrome-inst');
  const chromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  const edgeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
  let edExt = null;
  let edExt2 = null;
  let noPrefBridge = null;
  try {
    // 1) Chrome 先连成为 primary
    chExt.sendJson({ type: 'hello', version: '1.6.0', clientId: 'cid-chrome', ua: chromeUa });
    await sleep(120);
    const hChromeOnly = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
    assert(
      hChromeOnly.preferredBrowser === 'edge' &&
        hChromeOnly.extensionCount === 1 &&
        hChromeOnly.extensions?.[0]?.browser === 'chrome' &&
        hChromeOnly.extensions?.[0]?.isPrimary === true &&
        hChromeOnly.extensions?.[0]?.ua === chromeUa,
      '仅 Chrome 在线时 Chrome 为 primary 且 /health 暴露 browser/ua',
    );

    // 2) Edge 后连自动晋升为 primary，不踢掉 Chrome
    edExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://edge-real' });
    attachFakeExtHandler(edExt, 'edge-inst');
    edExt.sendJson({ type: 'hello', version: '1.6.0', clientId: 'cid-edge', ua: edgeUa });
    await sleep(150);

    const hDual = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
    const edgeInfo = (hDual.extensions || []).find((e) => e.clientId === 'cid-edge');
    const chromeInfo = (hDual.extensions || []).find((e) => e.clientId === 'cid-chrome');
    assert(
      hDual.extensionCount === 2 &&
        hDual.multiProfileDetected === true &&
        edgeInfo?.browser === 'edge' &&
        edgeInfo?.isPrimary === true &&
        chromeInfo?.browser === 'chrome' &&
        chromeInfo?.isPrimary === false,
      'Edge 后连自动晋升 primary，Chrome 保持在线 standby',
    );

    // 3) 默认走 Edge；browser=chrome 走 Chrome；clientId 优先于 browser
    const rDef = await rpcCall('whoami');
    const rCh = await rpcCall('whoami', {}, 5000, 0, '', '', 'chrome');
    const rEd = await rpcCall('whoami', {}, 5000, 0, '', '', 'edge');
    const rOverride = await rpcCall('whoami', {}, 5000, 0, 'cid-chrome', '', 'edge');
    assert(
      rDef.ok && rDef.result?.who === 'edge-inst' && rCh.ok && rCh.result?.who === 'chrome-inst' && rEd.ok && rEd.result?.who === 'edge-inst' && rOverride.ok && rOverride.result?.who === 'chrome-inst',
      '默认路由到 Edge，browser=chrome 路由到 Chrome，显式 clientId 覆盖 browser',
    );

    // 4) GET /tabs?browser=chrome & 离线浏览器绝不串台
    const tabsCh = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/tabs?browser=chrome')).text);
    const rMissingBr = await rpcCall('whoami', {}, 5000, 0, '', '', 'firefox');
    assert(
      tabsCh.ok === true && Array.isArray(tabsCh.tabs) && rMissingBr.ok === false && /browser=firefox/.test(rMissingBr.error || ''),
      'GET /tabs?browser=chrome 成功且未知/离线 browser 拒绝串台',
      rMissingBr.error || '',
    );

    // 5) 跨浏览器 tab.removed 不误删另一个浏览器的同号 tabId 租约
    const edgeClaim = await rpcCall('tab.claim', { tabId: 7777 }, 5000, 0, '', 'edgeAgent', 'edge');
    chExt.sendJson({ type: 'tab.removed', tabId: 7777 });
    await sleep(80);
    const leasesAfterChromeClose = await rpcCall('tab.leases', {}, 5000);
    assert(
      edgeClaim.ok && leasesAfterChromeClose.result?.leases?.some((l) => l.tabId === 7777 && l.clientId === 'cid-edge'),
      'Chrome 触发 tab.removed 不误删 Edge 同号 tabId 租约',
    );
    edExt.sendJson({ type: 'tab.removed', tabId: 7777 });
    await sleep(80);
    const leasesAfterEdgeClose = await rpcCall('tab.leases', {}, 5000);
    assert(
      !leasesAfterEdgeClose.result?.leases?.some((l) => l.tabId === 7777),
      'Edge 自身触发 tab.removed 正常释放租约',
    );

    // 6) Edge 断开 -> Chrome 秒级晋升；Edge 重连 -> Edge 再次夺回 primary
    edExt.sock.destroy();
    await sleep(150);
    const rWhileEdgeDown = await rpcCall('whoami');
    const rEdgeDownExplicit = await rpcCall('whoami', {}, 5000, 0, '', '', 'edge');
    assert(
      rWhileEdgeDown.ok && rWhileEdgeDown.result?.who === 'chrome-inst' && rEdgeDownExplicit.ok === false && /browser=edge/.test(rEdgeDownExplicit.error || ''),
      'Edge 离线后 Chrome 晋升 primary，显式 browser=edge 报错不串台',
    );

    // 验证 waitConnectMs 等待目标 browser 重连
    const waitEdgePromise = rpcCall('whoami', {}, 5000, 3000, '', '', 'edge');
    await sleep(180);
    edExt2 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://edge-real' });
    attachFakeExtHandler(edExt2, 'edge-inst-2');
    edExt2.sendJson({ type: 'hello', version: '1.6.0', clientId: 'cid-edge', ua: edgeUa });
    const rReclaimed = await waitEdgePromise;
    const rDefAfterReclaim = await rpcCall('whoami');
    assert(
      rReclaimed.ok && rReclaimed.result?.who === 'edge-inst-2' && rDefAfterReclaim.ok && rDefAfterReclaim.result?.who === 'edge-inst-2',
      'Edge 重连唤醒 waitConnectMs 并重新夺回 primary',
    );

    // 7) CLI --browser 标志透传回归
    const ctlEnv = { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`, BRIDGE_WS_PORT: String(WS_PORT) };
    const runCtlRoute = (args) =>
      new Promise((resolveRun) => {
        const child = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...args], {
          cwd: HERE,
          env: ctlEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('exit', (code) => resolveRun({ code, stdout, stderr }));
      });
    const ctlCh = await runCtlRoute(['--browser', 'chrome', 'rpc', 'whoami']);
    const ctlEd = await runCtlRoute(['rpc', 'whoami', '--browser', 'edge']);
    assert(
      ctlCh.code === 0 && ctlCh.stdout.includes('chrome-inst') && ctlEd.code === 0 && ctlEd.stdout.includes('edge-inst-2'),
      'ctl --browser chrome / --browser edge（前置与后置写法）路由正确',
    );

    // 8) --prefer-browser none 保持严格先来先得
    noPrefBridge = await spawnBridge(19231, 19232, ['--prefer-browser', 'none', '--compat-open-dual']);
    const npCh = await wsHandshake(19231, { origin: 'chrome-extension://np-ch' });
    attachFakeExtHandler(npCh, 'np-chrome');
    npCh.sendJson({ type: 'hello', version: '1.6.0', clientId: 'np-ch', ua: chromeUa });
    await sleep(100);
    const npEd = await wsHandshake(19231, { origin: 'chrome-extension://np-ed' });
    attachFakeExtHandler(npEd, 'np-edge');
    npEd.sendJson({ type: 'hello', version: '1.6.0', clientId: 'np-ed', ua: edgeUa });
    await sleep(120);
    const npWho = JSON.parse(
      (await httpReq(19232, 'POST', '/rpc', { headers: { 'content-type': 'application/json' }, body: { method: 'whoami', params: {} } })).text,
    );
    assert(npWho.ok && npWho.result?.who === 'np-chrome', '--prefer-browser none 保持严格先来先得不自动抢占');
    npCh.sock.destroy();
    npEd.sock.destroy();
  } finally {
    chExt.sock.destroy();
    if (edExt) edExt.sock.destroy();
    if (edExt2) edExt2.sock.destroy();
    if (noPrefBridge) noPrefBridge.child.kill('SIGKILL');
    await sleep(60);
  }

  console.log('\n[9] R2 MV3 ESM 模块化拆分与 R3 分级智能唤醒测试');
  {
    const syntaxRes = spawnSync(process.execPath, ['--check', join(HERE, '../extension/background.js')], {
      cwd: HERE,
      encoding: 'utf8',
    });
    assert(syntaxRes.status === 0, 'background.js 入口语法校验通过 (node --check)');

    let importChromeTouches = 0;
    const mockListeners = {
      tabsOnUpdated: new Set(),
      tabsOnRemoved: new Set(),
      dbgOnEvent: new Set(),
      dbgOnDetach: new Set(),
      dlOnDetermining: new Set(),
      dlOnChanged: new Set(),
    };
    const mockState = {
      tabs: new Map(),
      execHandler: async () => [],
      cdpHandler: async () => ({}),
      attachHandler: null,
      reloadCalls: [],
      updateCalls: [],
      attachedSet: new Set(),
    };

    const makeMockChrome = () => ({
      runtime: {
        id: 'mock-ext-id',
        getManifest: () => ({ version: '2.2.2' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      alarms: {
        create: () => {},
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        query: async (q = {}) => {
          let list = [...mockState.tabs.values()].map((t) => ({ ...t }));
          if (q.windowId != null) list = list.filter((t) => t.windowId === q.windowId);
          if (q.active != null) list = list.filter((t) => !!t.active === !!q.active);
          return list;
        },
        get: async (tabId) => {
          const t = mockState.tabs.get(tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          return { ...t };
        },
        update: async (tabId, patch = {}) => {
          mockState.updateCalls.push({ tabId, patch: { ...patch } });
          const t = mockState.tabs.get(tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          if (patch.active === true) {
            for (const other of mockState.tabs.values()) {
              if (other.windowId === t.windowId) other.active = other.id === tabId;
            }
            if (t.thawOnFocus) t.frozen = false;
          }
          if (patch.autoDiscardable !== undefined) t.autoDiscardable = !!patch.autoDiscardable;
          if (patch.muted !== undefined) t.mutedInfo = { muted: !!patch.muted };
          return { ...t };
        },
        reload: async (tabId) => {
          mockState.reloadCalls.push(tabId);
          const t = mockState.tabs.get(tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          if (t.onReload) await t.onReload(t);
        },
        create: async (opts = {}) => ({ id: 999, windowId: 1, url: opts.url || 'about:blank', title: '' }),
        remove: async (tabId) => {
          mockState.tabs.delete(tabId);
          for (const fn of mockListeners.tabsOnRemoved) fn(tabId);
        },
        onUpdated: {
          addListener: (fn) => mockListeners.tabsOnUpdated.add(fn),
          removeListener: (fn) => mockListeners.tabsOnUpdated.delete(fn),
        },
        onRemoved: {
          addListener: (fn) => mockListeners.tabsOnRemoved.add(fn),
          removeListener: (fn) => mockListeners.tabsOnRemoved.delete(fn),
        },
      },
      windows: {
        create: async () => ({ id: 1, tabs: [{ id: 999, windowId: 1 }] }),
      },
      scripting: {
        executeScript: async (opts) => await mockState.execHandler(opts),
      },
      debugger: {
        attach: async ({ tabId }) => {
          if (mockState.attachHandler) {
            await mockState.attachHandler(tabId);
          }
          mockState.attachedSet.add(tabId);
        },
        detach: async ({ tabId }) => {
          mockState.attachedSet.delete(tabId);
        },
        getTargets: async () => [...mockState.attachedSet].map((tabId) => ({ tabId, attached: true })),
        sendCommand: async ({ tabId }, method, params) => await mockState.cdpHandler(tabId, method, params),
        onEvent: { addListener: (fn) => mockListeners.dbgOnEvent.add(fn) },
        onDetach: { addListener: (fn) => mockListeners.dbgOnDetach.add(fn) },
      },
      downloads: {
        search: async () => [],
        download: async () => 1,
        removeFile: async () => {},
        erase: async () => {},
        onDeterminingFilename: { addListener: (fn) => mockListeners.dlOnDetermining.add(fn) },
        onChanged: {
          addListener: (fn) => mockListeners.dlOnChanged.add(fn),
          removeListener: (fn) => mockListeners.dlOnChanged.delete(fn),
        },
      },
    });

    const prevChrome = globalThis.chrome;
    const rawChrome = makeMockChrome();
    globalThis.chrome = new Proxy(rawChrome, {
      get(target, prop) {
        importChromeTouches++;
        return target[prop];
      },
    });

    try {
      const stateMod = await import('../extension/src/state.js');
      const utilsMod = await import('../extension/src/utils.js');
      const wsMod = await import('../extension/src/ws-client.js');
      const cdpMod = await import('../extension/src/cdp.js');
      const tabsMod = await import('../extension/src/tabs.js');
      const snapMod = await import('../extension/src/snapshot.js');
      const actMod = await import('../extension/src/actions.js');
      const mediaMod = await import('../extension/src/media.js');
      const netMod = await import('../extension/src/network.js');

      assert(
        stateMod.VERSION === PKG_VERSION &&
          typeof utilsMod.execLight === 'function' &&
          typeof utilsMod.utf8ToBase64 === 'function' &&
          typeof wsMod.connect === 'function' &&
          typeof cdpMod.cdp === 'function' &&
          typeof tabsMod.ensureTabAwake === 'function' &&
          typeof snapMod.computeSnapshotDiff === 'function' &&
          typeof actMod.captureWithPrimer === 'function' &&
          typeof mediaMod.capturePageAudio === 'function' &&
          typeof mediaMod.startGeneralDownload === 'function' &&
          typeof netMod.handleLightNetRpc === 'function' &&
          importChromeTouches === 0,
        '全部 9 个 extension/src/*.js ESM 模块零环依赖导入成功且顶层零 chrome.* 调用',
      );

      globalThis.chrome = rawChrome;

      // 9.1 listTabs() 规范化布尔字段
      mockState.tabs.clear();
      mockState.tabs.set(10, { id: 10, windowId: 1, active: true, title: 'Active', url: 'https://a.test', status: 'complete', discarded: 0, frozen: undefined });
      mockState.tabs.set(20, { id: 20, windowId: 1, active: false, title: 'Frozen', url: 'https://b.test', status: 'complete', discarded: 0, frozen: 1, autoDiscardable: false, thawOnFocus: true });
      const listed = await tabsMod.listTabs();
      const t10 = listed.find((t) => t.id === 10);
      const t20 = listed.find((t) => t.id === 20);
      assert(
        t10?.discarded === false &&
          t10?.frozen === false &&
          t10?.autoDiscardable === true &&
          t20?.discarded === false &&
          t20?.frozen === true &&
          t20?.autoDiscardable === false,
        'listTabs() 暴露标准化布尔字段 discarded / frozen / autoDiscardable',
      );

      // 9.2 frozen 标签页通过 withWindowFocusLock 无损唤醒（不 reload 并恢复原焦点）
      mockState.tabs.get(20).frozen = true;
      mockState.reloadCalls = [];
      mockState.updateCalls = [];
      mockState.execHandler = async () => [{ frameId: 0, result: { title: 'Frozen', url: 'https://b.test', text: 'ok' } }];
      const frozenRead = await snapMod.handleSnapshotRpc('dom.read', { tabId: 20, includeFrames: false });
      assert(
        frozenRead?.text === 'ok' &&
          mockState.reloadCalls.length === 0 &&
          mockState.tabs.get(20)?.frozen === false &&
          mockState.tabs.get(10)?.active === true &&
          mockState.updateCalls.some((c) => c.tabId === 20 && c.patch.active === true) &&
          mockState.updateCalls.some((c) => c.tabId === 10 && c.patch.active === true),
        'frozen 标签页通过焦点锁无损唤醒、不触发 reload 且恢复原焦点',
      );

      // 9.3 discarded 默认 <200ms 快速失败 (TAB_DISCARDED) + 3 跳错误传播 (ws-client -> bridge -> client)
      mockState.tabs.set(21, { id: 21, windowId: 1, active: false, title: 'Discarded', url: 'https://c.test', status: 'unloaded', discarded: true, frozen: false, autoDiscardable: true });
      mockState.reloadCalls = [];
      const tDisc0 = Date.now();
      let discErr = null;
      try {
        await snapMod.handleSnapshotRpc('dom.read', { tabId: 21, includeFrames: false });
      } catch (e) {
        discErr = e;
      }
      const dtDisc = Date.now() - tDisc0;
      assert(
        discErr?.code === 'TAB_DISCARDED' &&
          discErr?.data?.discarded === true &&
          dtDisc < 200 &&
          mockState.reloadCalls.length === 0,
        'discarded 标签页默认快速失败返回 TAB_DISCARDED 且未 reload',
        `${dtDisc}ms`,
      );

      const discExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://disc-3hop' });
      discExt.setOnFrame((f) => {
        if (f.opcode !== 0x1) return;
        let msg;
        try {
          msg = JSON.parse(f.payload.toString());
        } catch {
          return;
        }
        if (msg.type === 'ping') {
          discExt.sendJson({ type: 'pong', t: Date.now() });
          return;
        }
        if (msg.method === 'dom.read' && msg.params?.tabId === 21) {
          discExt.sendJson({
            id: msg.id,
            ok: false,
            error: discErr.message,
            errorCode: discErr.code,
            errorData: discErr.data,
          });
        } else if (msg.params?.delayMs > 0) {
          const t0 = Date.now();
          setTimeout(() => {
            discExt.sendJson({ id: msg.id, ok: true, result: { method: msg.method, tabId: msg.params?.tabId, t0, t1: Date.now() } });
          }, Number(msg.params.delayMs));
        } else if (msg.method) {
          discExt.sendJson({ id: msg.id, ok: true, result: { ok: true, method: msg.method } });
        }
      });
      discExt.sendJson({ type: 'hello', version: '1.7.0', clientId: 'disc-3hop', ua: 'selftest' });
      await sleep(100);

      const hopHttp = await httpReq(HTTP_PORT, 'POST', '/rpc', {
        headers: { 'content-type': 'application/json' },
        body: { method: 'dom.read', params: { tabId: 21 } },
      });
      const hopBody = JSON.parse(hopHttp.text);
      const clientUrlStr = new URL('./client.mjs', import.meta.url).href;
      const hopClientOut = await new Promise((resolvePromise, rejectPromise) => {
        const script = `
          import { domRead, closeHttpPool } from ${JSON.stringify(clientUrlStr)};
          try {
            await domRead(21);
            console.log(JSON.stringify({ threw: false }));
          } catch (e) {
            console.log(JSON.stringify({ threw: true, code: e.code, details: e.details, msg: e.message }));
          } finally {
            closeHttpPool();
          }
        `;
        const ch = spawn(process.execPath, ['--input-type=module', '-e', script], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        ch.stdout.on('data', (d) => (out += d.toString()));
        ch.stderr.on('data', (d) => (err += d.toString()));
        ch.on('exit', (code) => (code === 0 ? resolvePromise(JSON.parse(out.trim())) : rejectPromise(new Error(err || `exit ${code}`))));
      });
      assert(
        hopHttp.status === 500 &&
          hopBody.code === 'TAB_DISCARDED' &&
          hopBody.details?.discarded === true &&
          hopClientOut.threw === true &&
          hopClientOut.code === 'TAB_DISCARDED' &&
          hopClientOut.details?.discarded === true,
        'TAB_DISCARDED code 与 details 经 ws-client -> bridge(HTTP 500) -> client.mjs 三跳透传完整',
      );

      // 9.4 wake: true reload 成功 + onRemoved 中止
      mockState.tabs.set(21, {
        id: 21,
        windowId: 1,
        active: false,
        title: 'Discarded',
        url: 'https://c.test',
        status: 'unloaded',
        discarded: true,
        frozen: false,
        onReload: (t) => {
          t.discarded = false;
          t.status = 'loading';
          setTimeout(() => {
            t.status = 'complete';
            for (const fn of mockListeners.tabsOnUpdated) fn(t.id, { status: 'complete', discarded: false }, { ...t });
          }, 30);
        },
      });
      const wokeRes = await tabsMod.ensureTabAwake(21, { wake: true, timeoutMs: 3000 });
      assert(
        wokeRes?.woke === true && wokeRes?.method === 'reload' && wokeRes?.wasDiscarded === true,
        'discarded 标签页传 wake: true 自动 reload 并等待 complete 唤醒',
      );

      mockState.tabs.set(22, {
        id: 22,
        windowId: 1,
        active: false,
        title: 'Closing',
        url: 'https://d.test',
        status: 'unloaded',
        discarded: true,
        frozen: false,
        onReload: (t) => {
          t.status = 'loading';
          setTimeout(() => {
            mockState.tabs.delete(t.id);
            for (const fn of mockListeners.tabsOnRemoved) fn(t.id);
          }, 30);
        },
      });
      let abortErr = null;
      try {
        await tabsMod.ensureTabAwake(22, { wake: true, timeoutMs: 3000 });
      } catch (e) {
        abortErr = e;
      }
      assert(abortErr && /关闭/.test(abortErr.message), 'wake reload 期间标签页关闭触发 onRemoved 立即中止');

      // 9.4b frozen 标签页在 500ms 焦点唤醒未解冻后触发 reload，不得在 reload 前置 complete 态提前返回
      let frozenReloadStartedAt = 0;
      let frozenReloadFinishedAt = 0;
      mockState.tabs.set(23, {
        id: 23,
        windowId: 1,
        active: false,
        title: 'StubbornFrozen',
        url: 'https://e.test',
        status: 'complete',
        discarded: false,
        frozen: true,
        thawOnFocus: false,
        onReload: (t) => {
          frozenReloadStartedAt = Date.now();
          setTimeout(() => {
            t.status = 'loading';
            for (const fn of mockListeners.tabsOnUpdated) fn(t.id, { status: 'loading' }, { ...t });
          }, 40);
          setTimeout(() => {
            t.frozen = false;
            t.status = 'complete';
            frozenReloadFinishedAt = Date.now();
            for (const fn of mockListeners.tabsOnUpdated) fn(t.id, { status: 'complete', frozen: false }, { ...t });
          }, 95);
        },
      });
      const frozenWakeReloadRes = await tabsMod.ensureTabAwake(23, { wake: true, timeoutMs: 3000 });
      assert(
        frozenWakeReloadRes?.woke === true &&
          frozenWakeReloadRes?.method === 'reload' &&
          frozenWakeReloadRes?.wasFrozen === true &&
          mockState.tabs.get(23)?.frozen === false &&
          frozenReloadStartedAt > 0 &&
          frozenReloadFinishedAt >= frozenReloadStartedAt + 80,
        'frozen 标签页降级 reload 不在预置 complete 态提前结束而严格等待 loading->complete',
      );

      // 9.5 bridge.mjs allowSharedRead + wake 409 拦截 & wake 串行化
      await rpcCall('tab.claim', { tabId: 301 }, 5000, 0, '', 'wakeOwner');
      const sharedOk = await rpcCall('dom.read', { tabId: 301, allowSharedRead: true }, 5000, 0, '', 'wakeGuest');
      const sharedWakeBlock = await rpcCall('dom.read', { tabId: 301, allowSharedRead: true, wake: true }, 5000, 0, '', 'wakeGuest');
      const [wSer1, wSer2] = await Promise.all([
        rpcCall('dom.read', { tabId: 301, wake: true, delayMs: 120 }, 5000, 0, '', 'wakeOwner'),
        rpcCall('dom.read', { tabId: 301, wake: true, delayMs: 120 }, 5000, 0, '', 'wakeOwner'),
      ]);
      await rpcCall('tab.release', { tabId: 301 }, 5000, 0, '', 'wakeOwner');
      assert(
        sharedOk.ok === true &&
          sharedWakeBlock.status === 409 &&
          wSer1.ok &&
          wSer2.ok &&
          wSer1.result.t1 <= wSer2.result.t0 + 2,
        'bridge 拦截 allowSharedRead+wake (409) 并对 wake=true 只读请求自动串行排队',
      );
      discExt.sock.destroy();
      await sleep(60);

      // 9.6 client.mjs wake: true 自动提升 timeoutMs >= 30000
      const capturedRpcs = [];
      const mockTimeoutSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (req.url === '/rpc') {
            const parsed = JSON.parse(raw);
            capturedRpcs.push(parsed);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise((r) => mockTimeoutSrv.listen(0, '127.0.0.1', r));
      const mockSrvPort = mockTimeoutSrv.address().port;
      try {
        await new Promise((resolvePromise, rejectPromise) => {
          const script = `
            import { domRead, snapshot, fill, closeHttpPool } from ${JSON.stringify(clientUrlStr)};
            await domRead(1, { wake: false });
            await domRead(1, { wake: true });
            await snapshot(1, { wake: true });
            await fill(1, '#x', 'v', { wake: true });
            closeHttpPool();
          `;
          const ch = spawn(process.execPath, ['--input-type=module', '-e', script], {
            cwd: HERE,
            env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${mockSrvPort}` },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let err = '';
          ch.stderr.on('data', (d) => (err += d.toString()));
          ch.on('exit', (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(err || `exit ${code}`))));
        });
        assert(
          capturedRpcs.length === 4 &&
            capturedRpcs[0].timeoutMs === 15000 &&
            capturedRpcs[1].timeoutMs >= 30000 &&
            capturedRpcs[1].params.wake === true &&
            capturedRpcs[2].timeoutMs >= 30000 &&
            capturedRpcs[3].timeoutMs >= 30000,
          'client.mjs 传 wake: true 时自动将 RPC timeoutMs 提升至 >=30000ms',
        );
      } finally {
        mockTimeoutSrv.close();
      }

      console.log('\n[10] R4 Snapshot 3.0 (增量 Diff / Shadow DOM / 虚拟列表 / ARIA / 语义 Locator)');
      // 10.1 computeSnapshotDiff 增量比对与基线重置
      const d1 = snapMod.computeSnapshotDiff(null, {
        url: 'https://s.test/p1',
        viewportOnly: false,
        filter: '',
        locatorKey: '',
        items: [
          { ref: 'e1', tag: 'button', role: 'button', text: 'Keep', x: 10, y: 10, w: 50, h: 20, inViewport: true, selector: '#keep' },
          { ref: 'e2', tag: 'button', role: 'button', text: 'Save', disabled: false, x: 20, y: 40, w: 50, h: 20, inViewport: true, selector: '#save' },
          { ref: 'e3', tag: 'a', role: 'link', text: 'Old', x: 20, y: 80, w: 50, h: 20, inViewport: true, selector: '#old' },
        ],
      });
      const d2 = snapMod.computeSnapshotDiff(d1._cacheEntry, {
        url: 'https://s.test/p1',
        viewportOnly: false,
        filter: '',
        locatorKey: '',
        items: [
          { ref: 'e1', tag: 'button', role: 'button', text: 'Keep', x: 10, y: 10, w: 50, h: 20, inViewport: true, selector: '#keep' },
          { ref: 'e2', tag: 'button', role: 'button', text: 'Saving...', disabled: true, x: 20, y: 40, w: 50, h: 20, inViewport: true, selector: '#save' },
          { ref: 'e3', tag: 'input', role: 'textbox', text: '', placeholder: 'New', x: 20, y: 120, w: 120, h: 24, inViewport: true, selector: '#new' },
        ],
      });
      const dResetUrl = snapMod.computeSnapshotDiff(d2._cacheEntry, { url: 'https://s.test/p2', viewportOnly: false, filter: '', locatorKey: '', items: [] });
      const dResetVp = snapMod.computeSnapshotDiff(d2._cacheEntry, { url: 'https://s.test/p1', viewportOnly: true, filter: '', locatorKey: '', items: [] });
      const dResetFilter = snapMod.computeSnapshotDiff(d2._cacheEntry, { url: 'https://s.test/p1', viewportOnly: false, filter: 'save', locatorKey: '', items: [] });
      const dResetLoc = snapMod.computeSnapshotDiff(d2._cacheEntry, { url: 'https://s.test/p1', viewportOnly: false, filter: '', locatorKey: '{"role":"button"}', items: [] });
      assert(
        d1.baseline === true &&
          d1.added.length === 3 &&
          d1.stats.savedItems === 0 &&
          d2.baseline === false &&
          d2.unchangedCount === 1 &&
          d2.stats.savedItems === 1 &&
          d2.added.length === 1 &&
          d2.added[0].selector === '#new' &&
          d2.changed.length === 1 &&
          d2.changed[0].changedFields.includes('text') &&
          d2.changed[0].changedFields.includes('disabled') &&
          d2.removed.length === 1 &&
          d2.removed[0].selector === '#old' &&
          dResetUrl.baseline === true &&
          dResetVp.baseline === true &&
          dResetFilter.baseline === true &&
          dResetLoc.baseline === true,
        'computeSnapshotDiff 增量 added/changed/removed/savedItems 与 URL/viewport/filter/locator 重置正确',
      );

      // 10.2 轻量 Mock DOM 验证 pageSnapshotFunc, pageSnapshotChildFrameFunc, pageLocateFunc
      function createMockDom() {
        function splitSelectors(sel) {
          return String(sel || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        function matchSimple(el, part) {
          if (!el || el.nodeType !== 1) return false;
          let rest = part.trim();
          let nthExpected = null;
          const nthMatch = rest.match(/:nth-of-type\((\d+)\)$/);
          if (nthMatch) {
            nthExpected = Number(nthMatch[1]);
            rest = rest.slice(0, nthMatch.index);
          }
          const attrMatches = [];
          rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_m, k, v1, v2, v3) => {
            attrMatches.push({ k: k.trim(), v: v1 ?? v2 ?? v3 ?? null });
            return '';
          });
          let idExpected = null;
          rest = rest.replace(/#([\w-]+)/g, (_m, id) => {
            idExpected = id;
            return '';
          });
          const clsExpected = [];
          rest = rest.replace(/\.([\w-]+)/g, (_m, cls) => {
            clsExpected.push(cls);
            return '';
          });
          const tagExpected = rest.trim().toUpperCase();
          if (tagExpected && tagExpected !== '*' && el.tagName !== tagExpected) return false;
          if (idExpected && el.id !== idExpected) return false;
          if (clsExpected.length) {
            const clsList = String(el.className || '').split(/\s+/).filter(Boolean);
            if (!clsExpected.every((c) => clsList.includes(c))) return false;
          }
          for (const a of attrMatches) {
            const has = el.hasAttribute(a.k);
            if (!has) return false;
            if (a.v != null && String(el.getAttribute(a.k)) !== a.v) return false;
          }
          if (nthExpected != null) {
            let idx = 1;
            let sib = el.previousElementSibling;
            while (sib) {
              if (sib.tagName === el.tagName) idx++;
              sib = sib.previousElementSibling;
            }
            if (idx !== nthExpected) return false;
          }
          return true;
        }
        function matchChain(el, chainStr) {
          const tokens = chainStr
            .replace(/\s*>\s*/g, ' > ')
            .trim()
            .split(/\s+/);
          let ti = tokens.length - 1;
          if (!matchSimple(el, tokens[ti])) return false;
          ti--;
          let cur = el;
          while (ti >= 0) {
            if (tokens[ti] === '>') {
              ti--;
              cur = cur.parentElement;
              if (!cur || !matchSimple(cur, tokens[ti])) return false;
              ti--;
            } else {
              let p = cur.parentElement;
              while (p && !matchSimple(p, tokens[ti])) p = p.parentElement;
              if (!p) return false;
              cur = p;
              ti--;
            }
          }
          return true;
        }
        function queryAllInRoot(root, selectorStr) {
          const sels = splitSelectors(selectorStr);
          const out = [];
          const seen = new Set();
          function walk(node) {
            for (const c of node._children || []) {
              if (c.nodeType === 1) {
                for (const s of sels) {
                  if (!seen.has(c) && matchChain(c, s)) {
                    seen.add(c);
                    out.push(c);
                    break;
                  }
                }
                walk(c);
              }
            }
          }
          walk(root);
          return out;
        }
        class MockText {
          constructor(text) {
            this.nodeType = 3;
            this.nodeValue = text;
          }
        }
        class MockRoot {
          constructor(nodeType = 11) {
            this.nodeType = nodeType;
            this._children = [];
            this.activeElement = null;
          }
          get lastElementChild() {
            for (let i = this._children.length - 1; i >= 0; i--) {
              if (this._children[i].nodeType === 1) return this._children[i];
            }
            return null;
          }
          get lastChild() {
            return this._children[this._children.length - 1] || null;
          }
          appendChild(node) {
            this._children.push(node);
            return node;
          }
          querySelectorAll(sel) {
            return queryAllInRoot(this, sel);
          }
          querySelector(sel) {
            return queryAllInRoot(this, sel)[0] || null;
          }
          getElementById(id) {
            return queryAllInRoot(this, `#${id}`)[0] || null;
          }
        }
        class MockEl {
          constructor(tag, opts = {}) {
            this.nodeType = 1;
            this.tagName = tag.toUpperCase();
            this._attrs = { ...(opts.attrs || {}) };
            if (opts.id) this._attrs.id = opts.id;
            if (opts.className) this._attrs.class = opts.className;
            if (opts.type) this._attrs.type = opts.type;
            if (opts.name) this._attrs.name = opts.name;
            this._children = [];
            this.parentElement = null;
            this.shadowRoot = null;
            this._rect = opts.rect || { left: 10, top: 10, width: 100, height: 28 };
            this._style = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible', ...(opts.style || {}) };
            this._value = opts.value ?? '';
            this.disabled = !!opts.disabled;
            this.checked = opts.checked;
            this.selected = opts.selected;
            this.multiple = !!opts.multiple;
            this.isContentEditable = !!opts.isContentEditable;
            this.scrollHeight = opts.scrollHeight || 0;
            this.clientHeight = opts.clientHeight || 0;
            this.scrollTop = opts.scrollTop || 0;
            this.scrollLeft = 0;
            this._rejectWrite = !!opts.rejectWrite;
            if (opts.text) this.appendChild(new MockText(opts.text));
          }
          get id() {
            return this._attrs.id || '';
          }
          set id(v) {
            this._attrs.id = v;
          }
          get className() {
            return this._attrs.class || '';
          }
          set className(v) {
            this._attrs.class = v;
          }
          get type() {
            return this._attrs.type || '';
          }
          get value() {
            return this._value;
          }
          set value(v) {
            if (!this._rejectWrite) this._value = String(v);
          }
          get attributes() {
            return Object.entries(this._attrs).map(([name, value]) => ({ name, value: String(value) }));
          }
          get childNodes() {
            return this._children;
          }
          get childElementCount() {
            return this._children.filter((c) => c.nodeType === 1).length;
          }
          get lastChild() {
            return this._children[this._children.length - 1] || null;
          }
          get previousSibling() {
            const p = this.parentElement;
            if (!p) return null;
            const i = p._children.indexOf(this);
            return i > 0 ? p._children[i - 1] : null;
          }
          get lastElementChild() {
            for (let i = this._children.length - 1; i >= 0; i--) {
              if (this._children[i].nodeType === 1) return this._children[i];
            }
            return null;
          }
          get previousElementSibling() {
            const p = this.parentElement;
            if (!p) return null;
            for (let i = p._children.indexOf(this) - 1; i >= 0; i--) {
              if (p._children[i].nodeType === 1) return p._children[i];
            }
            return null;
          }
          get nextElementSibling() {
            const p = this.parentElement;
            if (!p) return null;
            for (let i = p._children.indexOf(this) + 1; i < p._children.length; i++) {
              if (p._children[i].nodeType === 1) return p._children[i];
            }
            return null;
          }
          get textContent() {
            return this._children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
          }
          set textContent(v) {
            if (!this._rejectWrite) this._children = [new MockText(String(v))];
          }
          appendChild(child) {
            if (child.nodeType === 1) child.parentElement = this;
            this._children.push(child);
            return child;
          }
          attachShadow() {
            this.shadowRoot = new MockRoot(11);
            this.shadowRoot.host = this;
            return this.shadowRoot;
          }
          getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(this._attrs, k) ? String(this._attrs[k]) : null;
          }
          hasAttribute(k) {
            return Object.prototype.hasOwnProperty.call(this._attrs, k);
          }
          setAttribute(k, v) {
            this._attrs[k] = String(v);
          }
          getBoundingClientRect() {
            const r = this._rect;
            return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
          }
          checkVisibility() {
            return this._style.display !== 'none' && this._style.visibility !== 'hidden' && this._style.opacity !== '0';
          }
          matches(sel) {
            return splitSelectors(sel).some((s) => matchChain(this, s));
          }
          closest(sel) {
            let cur = this;
            while (cur && cur.nodeType === 1) {
              if (cur.matches(sel)) return cur;
              cur = cur.parentElement;
            }
            return null;
          }
          contains(other) {
            let cur = other;
            while (cur) {
              if (cur === this) return true;
              cur = cur.parentElement;
            }
            return false;
          }
          querySelectorAll(sel) {
            return queryAllInRoot(this, sel);
          }
          querySelector(sel) {
            return queryAllInRoot(this, sel)[0] || null;
          }
          focus() {
            if (this._rootDoc) this._rootDoc.activeElement = this;
          }
          blur() {}
          scrollIntoView() {}
          dispatchEvent() {
            return true;
          }
        }

        const doc = new MockRoot(9);
        doc.title = 'MockApp';
        doc.visibilityState = 'visible';
        const html = new MockEl('html');
        const body = new MockEl('body');
        html.appendChild(body);
        doc.appendChild(html);
        doc.body = body;
        doc.documentElement = html;

        // 1) 关联 label + textbox + aria 状态按钮
        const lbl = new MockEl('label', { attrs: { for: 'email-inp' }, text: 'Work Email' });
        const emailInp = new MockEl('input', { id: 'email-inp', type: 'text', rect: { left: 20, top: 20, width: 180, height: 28 } });
        const toggleBtn = new MockEl('button', {
          id: 'menu-btn',
          text: 'Menu',
          attrs: { 'aria-expanded': 'true', 'aria-selected': 'false' },
          rect: { left: 20, top: 60, width: 90, height: 28 },
        });
        const chk = new MockEl('div', {
          id: 'tri-chk',
          text: 'Agree',
          attrs: { role: 'checkbox', 'aria-checked': 'mixed', 'aria-disabled': 'true' },
          rect: { left: 20, top: 100, width: 90, height: 24 },
        });
        body.appendChild(lbl);
        body.appendChild(emailInp);
        body.appendChild(toggleBtn);
        body.appendChild(chk);

        // 2) 虚拟滚动容器 + 容器内按钮
        const vlist = new MockEl('div', {
          id: 'vlist',
          attrs: { role: 'grid' },
          style: { overflowY: 'auto' },
          scrollHeight: 2000,
          clientHeight: 200,
          scrollTop: 500,
          rect: { left: 10, top: 140, width: 300, height: 200 },
        });
        const vBtn = new MockEl('button', { text: 'Row 42', rect: { left: 20, top: 160, width: 80, height: 24 } });
        vlist.appendChild(vBtn);
        body.appendChild(vlist);

        // 3) 2 个同名 Shadow Host 消歧 + depth=6 深层嵌套 Shadow DOM
        const card1 = new MockEl('my-card');
        card1.attachShadow().appendChild(new MockEl('button', { text: 'Card1 Btn', rect: { left: 40, top: 360, width: 80, height: 24 } }));
        const card2 = new MockEl('my-card');
        card2.attachShadow().appendChild(new MockEl('button', { text: 'Card2 Btn', rect: { left: 240, top: 360, width: 80, height: 24 } }));
        body.appendChild(card1);
        body.appendChild(card2);

        let curHostParent = body;
        for (let d = 1; d <= 6; d++) {
          const host = new MockEl(`deep-host-${d}`);
          curHostParent.appendChild(host);
          const sr = host.attachShadow();
          if (d === 6) {
            sr.appendChild(new MockEl('button', { id: 'deep-btn', text: 'Deep6', rect: { left: 360, top: 360, width: 80, height: 24 } }));
          } else {
            curHostParent = sr;
          }
        }

        // 4) 自定义编辑器 ql-editor + 拒绝写入的受控 input
        const ql = new MockEl('div', { id: 'rich', className: 'ql-editor', isContentEditable: true, rect: { left: 20, top: 410, width: 200, height: 60 } });
        const lockedInp = new MockEl('input', { id: 'masked', type: 'text', value: 'MASKED', rejectWrite: true, rect: { left: 20, top: 480, width: 150, height: 28 } });
        body.appendChild(ql);
        body.appendChild(lockedInp);

        const win = {
          innerWidth: 1280,
          innerHeight: 720,
          devicePixelRatio: 1,
          scrollX: 0,
          scrollY: 0,
          location: { href: 'https://mock.test/' },
          getComputedStyle: (el) => el._style || { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible' },
          Event: class {
            constructor(t) {
              this.type = t;
            }
          },
          InputEvent: class {
            constructor(t) {
              this.type = t;
            }
          },
          FocusEvent: class {
            constructor(t) {
              this.type = t;
            }
          },
        };
        win.top = win;
        win.parent = win;
        return { doc, win, MockEl, MockRoot };
      }

      const prevWin = globalThis.window;
      const prevDoc = globalThis.document;
      const prevLoc = globalThis.location;
      const prevEv = globalThis.Event;
      try {
        const { doc, win, MockEl, MockRoot } = createMockDom();
        globalThis.window = win;
        globalThis.document = doc;
        globalThis.location = win.location;
        globalThis.Event = win.Event;

        const snapRes = snapMod.pageSnapshotFunc(50, false, '', false, null, null);
        const deepItem = snapRes.items.find((it) => it.text === 'Deep6');
        const c1Btn = snapRes.items.find((it) => it.text === 'Card1 Btn');
        const c2Btn = snapRes.items.find((it) => it.text === 'Card2 Btn');
        const rowBtn = snapRes.items.find((it) => it.text === 'Row 42');
        const emailItem = snapRes.items.find((it) => it.label === 'Work Email');
        const menuItem = snapRes.items.find((it) => it.text === 'Menu');
        const chkItem = snapRes.items.find((it) => it.text === 'Agree');

        const c2Loc = snapMod.pageLocateFunc({ selector: c2Btn.selector, shadowPath: c2Btn.shadowPath }, 'locate', false, null);
        const emailSnap = snapMod.pageSnapshotFunc(50, false, '', false, null, { role: 'textbox', name: 'Work Email', label: 'Work Email' });
        const emailLoc = snapMod.pageLocateFunc(null, 'locate', false, { role: 'textbox', label: 'Work Email' });

        // 跨源子帧 pageSnapshotChildFrameFunc 验证
        const childDoc = new MockRoot(9);
        const childBody = new MockEl('body');
        const childHtml = new MockEl('html');
        childHtml.appendChild(childBody);
        childDoc.appendChild(childHtml);
        childDoc.body = childBody;
        childDoc.documentElement = childHtml;
        childBody.appendChild(new MockEl('button', { text: 'Frame Submit', attrs: { 'aria-expanded': 'false' }, rect: { left: 15, top: 15, width: 90, height: 28 } }));
        const childWin = {
          ...win,
          top: {},
          parent: {},
          frameElement: null,
          location: { href: 'https://child.other.test/embed' },
        };
        globalThis.window = childWin;
        globalThis.document = childDoc;
        globalThis.location = childWin.location;
        const childSnap = snapMod.pageSnapshotChildFrameFunc(20, false, '', { role: 'button', name: 'Frame Submit' });

        assert(
          deepItem?.inShadow === true &&
            deepItem?.shadowPath?.length === 6 &&
            c1Btn?.shadowPath?.[0] === 'my-card:nth-of-type(1)' &&
            c2Btn?.shadowPath?.[0] === 'my-card:nth-of-type(2)' &&
            c2Loc?.cx === c2Btn?.x &&
            snapRes.scrollContainers?.length === 1 &&
            snapRes.scrollContainers[0].isVirtualized === true &&
            rowBtn?.inScrollContainer === true &&
            menuItem?.expanded === true &&
            menuItem?.selected === false &&
            chkItem?.checked === 'mixed' &&
            chkItem?.disabled === true &&
            emailItem?.role === 'textbox' &&
            emailSnap.items.length === 1 &&
            emailLoc?.cx === emailItem?.x &&
            childSnap.skipped === false &&
            childSnap.items.length === 1 &&
            childSnap.items[0].expanded === false &&
            childSnap.items[0].crossOriginFrame === true,
          'Snapshot 3.0 Mock DOM 覆盖 depth=6 Shadow DOM、同名宿主 shadowPath 消歧、虚拟滚动、ARIA、语义 locator 与跨源子帧',
        );

        // 10.3 dom.locate / dom.locateText 跨域 iframe + autoWaitMs 与 clickSelector/hoverSelector 不二次叠加偏移
        let locateWaitCalls = 0;
        let locateAllFramesSeen = false;
        let waitInteractiveAllFramesTries = 0;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageWaitInteractiveFunc') {
            locateWaitCalls++;
            if (opts.target?.allFrames) {
              waitInteractiveAllFramesTries++;
              if (waitInteractiveAllFramesTries >= 2) {
                return [{ frameId: 7, result: { ready: true, found: true } }];
              }
              return [];
            }
            return [{ frameId: 0, result: { ready: false, found: false, reason: 'not_found' } }];
          }
          if (fnName === 'pageLocateFunc') {
            if (opts.target?.allFrames) {
              locateAllFramesSeen = true;
              return [{ frameId: 7, result: { cx: 25, cy: 15, w: 60, h: 20, selector: '#cf-btn', url: 'https://cf.test/' } }];
            }
            return [{ frameId: 0, result: null }];
          }
          if (fnName === 'pageGetIframeOffsetFunc') {
            return [{ frameId: 0, result: { matched: true, offX: 100, offY: 200 } }];
          }
          return [{ frameId: 0, result: null }];
        };
        const domLocRes = await snapMod.handleSnapshotRpc('dom.locate', { tabId: 10, selector: '#cf-btn' });

        const waitCallsBeforeZero = locateWaitCalls;
        await snapMod.handleSnapshotRpc('dom.locate', { tabId: 10, selector: '#missing', autoWaitMs: 0 });
        const waitCallsSkippedOnZero = locateWaitCalls === waitCallsBeforeZero;

        let locateTextTries = 0;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageLocateTextFunc') {
            if (opts.target?.allFrames) {
              locateTextTries++;
              if (locateTextTries >= 2) {
                return [{ frameId: 7, result: { cx: 30, cy: 40, matched: 'Async Frame', selector: '#async-txt', frameUrl: 'https://cf.test/' } }];
              }
              return [];
            }
            return [{ frameId: 0, result: null }];
          }
          if (fnName === 'pageGetIframeOffsetFunc') {
            return [{ frameId: 0, result: { matched: true, offX: 100, offY: 200 } }];
          }
          return [{ frameId: 0, result: null }];
        };
        const domLocTextRes = await snapMod.handleSnapshotRpc('dom.locateText', { tabId: 10, text: 'Async Frame', autoWaitMs: 350 });

        const selClientCalls = [];
        const mockSelSrv = http.createServer((req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            if (req.url === '/rpc') {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              selClientCalls.push(body);
              let result = { ok: true };
              if (body.method === 'dom.locate') {
                result = {
                  cx: 125,
                  cy: 215,
                  w: 60,
                  h: 20,
                  frameId: 7,
                  inFrame: true,
                  frameOffset: { left: 100, top: 200 },
                  selector: '#cf-btn',
                };
              } else if (body.method === 'click') {
                result = { clicked: true, via: 'dom-bg', x: body.params.x, y: body.params.y };
              } else if (body.method === 'hover') {
                result = { hovered: true, x: body.params.x, y: body.params.y };
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: true, result }));
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          });
        });
        await new Promise((r) => mockSelSrv.listen(0, '127.0.0.1', r));
        const selPort = mockSelSrv.address().port;
        try {
          await new Promise((resolvePromise, rejectPromise) => {
            const script = `
              import { clickSelector, hoverSelector, closeHttpPool } from ${JSON.stringify(clientUrlStr)};
              await clickSelector(1, '#cf-btn');
              await hoverSelector(1, '#cf-btn');
              closeHttpPool();
            `;
            const ch = spawn(process.execPath, ['--input-type=module', '-e', script], {
              cwd: HERE,
              env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${selPort}` },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let err = '';
            ch.stderr.on('data', (d) => (err += d.toString()));
            ch.on('exit', (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(err || `exit ${code}`))));
          });
        } finally {
          mockSelSrv.close();
        }
        const locRpcForClick = selClientCalls[0];
        const clickRpc = selClientCalls[1];
        const hoverRpc = selClientCalls[3];
        assert(
          locateAllFramesSeen &&
            domLocRes?.cx === 125 &&
            domLocRes?.cy === 215 &&
            domLocRes?.frameId === 7 &&
            domLocRes?.frameOffset?.left === 100 &&
            waitCallsSkippedOnZero &&
            locateTextTries >= 2 &&
            domLocTextRes?.cx === 130 &&
            domLocTextRes?.cy === 240 &&
            domLocTextRes?.frameOffset?.top === 200 &&
            locRpcForClick?.params?.allFrames === true &&
            locRpcForClick?.params?.autoWaitMs === 1000 &&
            clickRpc?.method === 'click' &&
            clickRpc?.params?.x === 125 &&
            clickRpc?.params?.y === 215 &&
            clickRpc?.params?.frameOffset?.left === 100 &&
            hoverRpc?.method === 'hover' &&
            hoverRpc?.params?.x === 125 &&
            hoverRpc?.params?.y === 215,
          'dom.locate/locateText 默认 allFrames+autoWaitMs 与视口偏移换算正确，clickSelector/hoverSelector 不二次叠加 frameOffset',
        );

        console.log('\n[11] R5 动作引擎自愈 (autoWaitMs / fallback) 与 captureWithPrimer 连截稳态测试');
        // 11.1 autoWaitMs: 0 快速失败 vs 300ms 等待元素显隐/启用转变
        globalThis.window = win;
        globalThis.document = doc;
        globalThis.location = win.location;
        const delayedBtn = new MockEl('button', {
          id: 'delayed-btn',
          text: 'Go',
          disabled: true,
          style: { display: 'none', visibility: 'hidden', opacity: '0' },
          rect: { left: 20, top: 520, width: 80, height: 28 },
        });
        doc.body.appendChild(delayedBtn);
        const fastFailRes = await snapMod.pageWaitInteractiveFunc('#delayed-btn', null, 0);
        setTimeout(() => {
          delayedBtn._style = { display: 'block', visibility: 'visible', opacity: '1' };
          delayedBtn.disabled = false;
        }, 70);
        const waitOkRes = await snapMod.pageWaitInteractiveFunc('#delayed-btn', null, 350);
        assert(
          fastFailRes.ready === false && fastFailRes.reason === 'hidden' && waitOkRes.ready === true && waitOkRes.ms >= 50,
          'autoWaitMs 0 快速失败 (hidden) 与 350ms 等待可见且非 disabled 自动就绪',
          `waitMs=${waitOkRes.ms}ms`,
        );

        // 11.2 dom.fill 自定义编辑器 (ql-editor) 与写入拒绝 (dom_write_rejected) 回退 CDP
        const qlRes = actMod.pageDomFillFunc('#rich', 'hello', true, null);
        const rejRes = actMod.pageDomFillFunc('#masked', '1234', true, null);
        const cdpFillCalls = [];
        mockState.execHandler = async () => [{ frameId: 0, result: rejRes }];
        mockState.cdpHandler = async (_tid, m, p) => {
          cdpFillCalls.push({ m, p });
          return {};
        };
        const fillFallbackOut = await actMod.handleActionRpc('dom.fill', { tabId: 10, selector: '#masked', text: '1234', autoWaitMs: 0 });
        assert(
          qlRes.editable === false &&
            qlRes.reason === 'custom_editor_detected' &&
            rejRes.editable === false &&
            rejRes.reason === 'dom_write_rejected' &&
            fillFallbackOut.filled === true &&
            fillFallbackOut.via === 'cdp' &&
            fillFallbackOut.fallbackReason === 'dom_write_rejected' &&
            cdpFillCalls.some((c) => c.m === 'Input.insertText' && c.p.text === '1234'),
          'dom.fill 自定义编辑器 (ql-editor) 与写入拒绝自动降级 CDP 并标注 via/fallbackReason',
        );

        // 11.3 click 遮挡 (cdp_occluded)、attach 超时安全回退 (cdp_timeout) 与 mousePressed 超时防双提交
        let cdpClickInvoked = false;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: true, hitTag: 'div' } }];
          if (fnName === 'pageDomClickFunc') return [{ frameId: 0, result: { clicked: true, via: 'dom', tag: 'button' } }];
          return [{ frameId: 0, result: null }];
        };
        mockState.cdpHandler = async () => {
          cdpClickInvoked = true;
          return {};
        };
        const clickOccOut = await actMod.handleActionRpc('click', { tabId: 10, x: 50, y: 50, selector: '#delayed-btn', mode: 'auto', autoWaitMs: 0 });

        // 11.3a 场景 A：debugger.attach 挂起 >220ms（mousePressed 从未送出）→ 安全回退 dom-fallback (cdp_timeout)
        stateMod.clearTabState(10, { keepRefs: true });
        mockState.attachedSet.delete(10);
        let attachTimeoutCdpSent = false;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: false } }];
          if (fnName === 'pageDomClickFunc') return [{ frameId: 0, result: { clicked: true, via: 'dom', tag: 'button' } }];
          return [{ frameId: 0, result: null }];
        };
        mockState.attachHandler = async () => {
          await sleep(280);
        };
        mockState.cdpHandler = async () => {
          attachTimeoutCdpSent = true;
          return {};
        };
        const clickAttachTimeoutOut = await actMod.handleActionRpc('click', {
          tabId: 10,
          x: 50,
          y: 50,
          selector: '#delayed-btn',
          mode: 'auto',
          autoWaitMs: 0,
          cdpTimeoutMs: 220,
        });
        await sleep(90);
        mockState.attachHandler = null;
        stateMod.clearTabState(10, { keepRefs: true });
        mockState.attachedSet.delete(10);
        assert(
          !cdpClickInvoked &&
            !attachTimeoutCdpSent &&
            clickOccOut.clicked === true &&
            clickOccOut.via === 'dom-fallback' &&
            clickOccOut.fallbackReason === 'cdp_occluded' &&
            clickAttachTimeoutOut.clicked === true &&
            clickAttachTimeoutOut.via === 'dom-fallback' &&
            clickAttachTimeoutOut.fallbackReason === 'cdp_timeout',
          'click 遮挡与 attach 阶段 CDP 超时均安全回退 dom-fallback 且滞后 attach 不二次发 CDP',
        );

        // 11.3b-pre 场景 B：mousePressed 挂起 >220ms → 严防双提交（不调 DOM fallback）、仅补发 1 次 mouseReleased 并抛超时
        let pressedDomFallbackCalled = false;
        let mouseReleasedCount = 0;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: false } }];
          if (fnName === 'pageDomClickFunc' || fnName === 'pageDomClickAtFunc') {
            pressedDomFallbackCalled = true;
            return [{ frameId: 0, result: { clicked: true, via: 'dom', tag: 'button' } }];
          }
          return [{ frameId: 0, result: null }];
        };
        mockState.cdpHandler = async (_tid, m, p) => {
          if (m === 'Input.dispatchMouseEvent' && p?.type === 'mousePressed') {
            return await new Promise(() => {});
          }
          if (m === 'Input.dispatchMouseEvent' && p?.type === 'mouseReleased') {
            mouseReleasedCount++;
            return {};
          }
          return {};
        };
        let pressedTimeoutErr = null;
        try {
          await actMod.handleActionRpc('click', {
            tabId: 10,
            x: 50,
            y: 50,
            selector: '#delayed-btn',
            mode: 'auto',
            autoWaitMs: 0,
            cdpTimeoutMs: 220,
          });
        } catch (e) {
          pressedTimeoutErr = e;
        }
        await sleep(30);
        mockState.cdpHandler = async () => ({});
        assert(
          pressedTimeoutErr &&
            /CDP click 超时/.test(String(pressedTimeoutErr.message)) &&
            !pressedDomFallbackCalled &&
            mouseReleasedCount === 1,
          'click mousePressed 卡死超时拒绝 DOM 回退（防双提交）并仅补发 1 次 mouseReleased',
        );

        // 11.3b 后台标签页 click (mode=auto): 遮挡走 dom-fallback，跨域 iframe 仅在子帧内点击而不误击顶层 host
        mockState.tabs.set(11, { id: 11, windowId: 1, active: false, title: 'Bg', url: 'https://bg.test', status: 'complete', discarded: false, frozen: false });
        let bgClickAtTopCalled = false;
        let bgUpdateCountBefore = mockState.updateCalls.length;
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: true, hitTag: 'div' } }];
          if (fnName === 'pageDomClickFunc') return [{ frameId: 0, result: { clicked: true, via: 'dom', tag: 'button' } }];
          if (fnName === 'pageDomClickAtFunc') {
            bgClickAtTopCalled = true;
            return [{ frameId: 0, result: { clicked: true, via: 'dom-bg' } }];
          }
          return [{ frameId: 0, result: null }];
        };
        const bgOccRes = await actMod.handleActionRpc('click', {
          tabId: 11,
          x: 50,
          y: 60,
          selector: '#bg-btn',
          mode: 'auto',
          autoWaitMs: 0,
        });

        const bgIframeExecLog = [];
        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          bgIframeExecLog.push({ fnName, target: opts.target, args: opts.args });
          if (fnName === 'pageCheckIframeHostOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: false, hitTag: 'iframe' } }];
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 7, result: { checked: true, occluded: false, hitTag: 'button' } }];
          if (fnName === 'pageDomClickFunc') return [{ frameId: 7, result: { clicked: true, via: 'dom', tag: 'button' } }];
          if (fnName === 'pageDomClickAtFunc') return [{ frameId: 7, result: { clicked: true, via: 'dom-bg', tag: 'button' } }];
          return [{ frameId: 0, result: null }];
        };
        const bgFrameSelRes = await actMod.handleActionRpc('click', {
          tabId: 11,
          x: 125,
          y: 215,
          selector: '#cf-btn',
          frameId: 7,
          frameOffset: { left: 100, top: 200 },
          mode: 'auto',
          autoWaitMs: 0,
        });
        const bgFrameAtRes = await actMod.handleActionRpc('click', {
          tabId: 11,
          x: 125,
          y: 215,
          frameId: 7,
          frameOffset: { left: 100, top: 200 },
          mode: 'auto',
          autoWaitMs: 0,
        });
        const noTopClickAtInFrame = !bgIframeExecLog.some((e) => e.fnName === 'pageDomClickAtFunc' && !e.target?.frameIds);
        const frameSelClickHitFrame7 = bgIframeExecLog.some((e) => e.fnName === 'pageDomClickFunc' && e.target?.frameIds?.[0] === 7);
        const frameAtClickLocalCoords = bgIframeExecLog.some(
          (e) => e.fnName === 'pageDomClickAtFunc' && e.target?.frameIds?.[0] === 7 && e.args?.[0] === 25 && e.args?.[1] === 15,
        );
        assert(
          !bgClickAtTopCalled &&
            mockState.updateCalls.length === bgUpdateCountBefore &&
            bgOccRes.clicked === true &&
            bgOccRes.via === 'dom-fallback' &&
            bgOccRes.fallbackReason === 'cdp_occluded' &&
            noTopClickAtInFrame &&
            frameSelClickHitFrame7 &&
            frameAtClickLocalCoords &&
            bgFrameSelRes.clicked === true &&
            bgFrameSelRes.via === 'dom-bg' &&
            bgFrameSelRes.frameId === 7 &&
            bgFrameAtRes.clicked === true &&
            bgFrameAtRes.via === 'dom-bg' &&
            bgFrameAtRes.frameId === 7,
          '后台标签页 click (mode=auto) 遮挡回退 dom-fallback 且跨域 iframe 仅在子帧局部坐标点击而不误击顶层 host',
        );

        // 11.4 captureWithPrimer 5 连截无 1500ms 尖刺 + 超时不泄漏 pendingDrain + clearTabState 清理 shotState
        let shotSeq = 0;
        mockState.attachedSet.add(701);
        mockState.cdpHandler = async (_tid, m) => {
          if (m !== 'Page.captureScreenshot') return {};
          const seq = ++shotSeq;
          const delay = seq === 1 ? 180 : seq === 2 ? 20 : 40;
          await sleep(delay);
          return { data: `FRAME_${seq}` };
        };
        const burstTimes = [];
        const burstResults = [];
        for (let i = 0; i < 5; i++) {
          const bt0 = Date.now();
          const r = await actMod.captureWithPrimer(701, { format: 'png' }, { primerMs: 80, timeoutMs: 1500 });
          burstTimes.push(Date.now() - bt0);
          burstResults.push(r.data);
        }
        await sleep(160);
        const st701 = stateMod.shotState.get(701);
        stateMod.clearTabState(701);
        const st701Cleared = !stateMod.shotState.has(701);

        // 超时后 pendingDrain 不泄漏且完成后自清
        mockState.attachedSet.add(702);
        mockState.cdpHandler = async (_tid, m) => {
          if (m !== 'Page.captureScreenshot') return {};
          await sleep(140);
          return { data: 'SLOW' };
        };
        let capTimedOut = false;
        try {
          await actMod.captureWithPrimer(702, { format: 'png' }, { primerMs: 20, timeoutMs: 35 });
        } catch {
          capTimedOut = true;
        }
        const drainHeldOnTimeout = !!stateMod.shotState.get(702)?.pendingDrain;
        await sleep(170);
        const drainClearedAfterSettle = stateMod.shotState.get(702)?.pendingDrain === null;
        stateMod.clearTabState(702);

        assert(
          burstResults.length === 5 &&
            burstTimes.every((t) => t < 500) &&
            st701?.pendingDrain === null &&
            st701?.consecutiveSlow === 0 &&
            st701Cleared &&
            capTimedOut &&
            drainHeldOnTimeout &&
            drainClearedAfterSettle,
          'captureWithPrimer 5 连截平稳无尖刺、超时 pendingDrain 零泄漏且 clearTabState 清理 shotState',
          `[${burstTimes.join('ms,')}ms]`,
        );
      } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        globalThis.location = prevLoc;
        globalThis.Event = prevEv;
      }
    } finally {
      globalThis.chrome = prevChrome;
    }
  }

  console.log('\n[12] CLI & MCP 离线 Schema/参数解析验证');
  {
    // 12.1 MCP server stdio initialize + tools/list v1.7.0 schema 校验
    const mcpChild = spawn(process.execPath, [join(HERE, 'mcp-server.mjs')], {
      cwd: HERE,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let mcpBuf = '';
    const mcpWaiters = new Map();
    mcpChild.stdout.on('data', (chunk) => {
      mcpBuf += chunk.toString('utf8');
      const lines = mcpBuf.split(/\r?\n/);
      mcpBuf = lines.pop() ?? '';
      for (const line of lines) {
        const s = line.trim();
        if (!s) continue;
        const msg = JSON.parse(s);
        if (msg.id != null && mcpWaiters.has(msg.id)) {
          const { resolve: resFn, timer } = mcpWaiters.get(msg.id);
          clearTimeout(timer);
          mcpWaiters.delete(msg.id);
          resFn(msg);
        }
      }
    });
    let mcpSeq = 1;
    const mcpReq = (method, params = {}) =>
      new Promise((resolvePromise, rejectPromise) => {
        const id = mcpSeq++;
        const timer = setTimeout(() => {
          mcpWaiters.delete(id);
          rejectPromise(new Error(`MCP 超时: ${method}`));
        }, 5000);
        mcpWaiters.set(id, { resolve: resolvePromise, timer });
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    try {
      const init = await mcpReq('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'offline-test', version: '1.0' } });
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
      const list = await mcpReq('tools/list', {});
      const tools = list.result?.tools || [];
      const tTabs = tools.find((t) => t.name === 'edge_tabs');
      const tRead = tools.find((t) => t.name === 'edge_read');
      const tAct = tools.find((t) => t.name === 'edge_act');
      const tShot = tools.find((t) => t.name === 'edge_shot');
      const tNet = tools.find((t) => t.name === 'edge_net');
      const tAudio = tools.find((t) => t.name === 'capture_page_audio');
      const tCleanAudio = tools.find((t) => t.name === 'cleanup_downloaded_audio');
      const tDl = tools.find((t) => t.name === 'edge_download');
      const allStrict = tools.every((t) => t.inputSchema?.additionalProperties === false);
      const allAnnotationsValid = tools.every(
        (t) =>
          t.annotations &&
          typeof t.annotations.readOnlyHint === 'boolean' &&
          typeof t.annotations.destructiveHint === 'boolean' &&
          typeof t.annotations.idempotentHint === 'boolean' &&
          typeof t.annotations.openWorldHint === 'boolean',
      );
      const readPostBlocked = await mcpReq('tools/call', {
        name: 'edge_read',
        arguments: { mode: 'fetch', url: 'https://example.test/api', method: 'POST', body: '{"x":1}' },
      });
      const readPostText = readPostBlocked?.result?.content?.[0]?.text || '';
      mcpChild.stdin.end();
      const mcpExit = await new Promise((r) => mcpChild.once('exit', r));
      assert(
        init.result?.serverInfo?.version === PKG_VERSION &&
          tools.length === 10 &&
          allStrict &&
          allAnnotationsValid &&
          tRead?.annotations?.readOnlyHint === true &&
          tRead?.annotations?.destructiveHint === false &&
          tRead?.annotations?.idempotentHint === true &&
          tRead?.annotations?.openWorldHint === true &&
          tRead?.inputSchema?.properties?.body === undefined &&
          Array.isArray(tRead?.inputSchema?.properties?.method?.enum) &&
          tRead.inputSchema.properties.method.enum.join(',') === 'GET,HEAD' &&
          readPostBlocked?.result?.isError === true &&
          readPostText.includes('BAD_REQUEST') &&
          tShot?.annotations?.readOnlyHint === false &&
          tShot?.annotations?.destructiveHint === true &&
          tShot?.annotations?.idempotentHint === true &&
          tShot?.annotations?.openWorldHint === false &&
          tAudio?.annotations?.destructiveHint === false &&
          tCleanAudio?.annotations?.destructiveHint === true &&
          tCleanAudio?.annotations?.idempotentHint === true &&
          tCleanAudio?.annotations?.openWorldHint === false &&
          tTabs?.inputSchema?.properties?.action?.enum?.includes('trace') &&
          tRead?.inputSchema?.properties?.wake?.type === 'boolean' &&
          tRead?.inputSchema?.properties?.diff?.type === 'boolean' &&
          tRead?.inputSchema?.properties?.locator?.additionalProperties === false &&
          tAct?.inputSchema?.properties?.wake?.type === 'boolean' &&
          tAct?.inputSchema?.properties?.autoWaitMs?.type === 'integer' &&
          tAct?.inputSchema?.properties?.locator?.additionalProperties === false &&
          tShot?.inputSchema?.properties?.wake?.type === 'boolean' &&
          tNet?.inputSchema?.properties?.action?.enum?.includes('light_net_start') &&
          tNet?.inputSchema?.properties?.action?.enum?.includes('mock_add') &&
          tAudio?.inputSchema?.properties?.remux?.type === 'boolean' &&
          tDl?.inputSchema?.properties?.action?.enum?.includes('wait_click') &&
          mcpExit === 0,
        'mcp-server.mjs 离线暴露 v2.2.2 / 10 工具 / additionalProperties:false / 10/10 完整显式布尔 annotations 与 edge_read 只读 fetch 守卫',
      );
    } finally {
      try {
        mcpChild.kill('SIGKILL');
      } catch {}
    }

    // 12.2 ctl.mjs 对接模拟桥验证 --wake / --diff / --locator / --auto-wait 与现有参数不冲突
    const ctlCalls = [];
    const mockCliBridge = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, version: '2.2.1', extensionConnected: true }));
          return;
        }
        if (req.url === '/rpc') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          ctlCalls.push(body);
          let result = { ok: true };
          if (body.method === 'dom.snapshot' && body.params?.diff) {
            result = {
              title: 'DiffPage',
              url: 'https://diff.test/',
              viewport: { w: 1280, h: 720 },
              dpr: 1,
              frameCount: 0,
              diff: true,
              baseline: false,
              unchangedCount: 5,
              stats: { total: 7, added: 1, changed: 1, removed: 0, unchanged: 5, savedItems: 5 },
              added: [{ ref: 'e1', tag: 'button', role: 'button', text: 'NewBtn', x: 10, y: 20, selector: '#new', inViewport: true }],
              changed: [{ ref: 'e2', tag: 'input', role: 'textbox', value: 'hi', changedFields: ['value'], x: 30, y: 40, selector: '#inp', inViewport: true }],
              removed: [{ ref: 'e9', tag: 'a', role: 'link', text: 'Old', selector: '#old' }],
            };
          } else if (body.method === 'dom.fill') {
            result = { filled: true, via: 'dom' };
          } else if (body.method === 'dom.select') {
            result = { ok: true, value: 'cn', label: 'China' };
          } else if (body.method === 'audio.capture') {
            result = { success: true, filePath: 'mock.mp3' };
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockCliBridge.listen(0, '127.0.0.1', r));
    const cliPort = mockCliBridge.address().port;
    const runCtlMock = (ctlArgs) =>
      new Promise((resolvePromise, rejectPromise) => {
        const ch = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...ctlArgs], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${cliPort}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        ch.stdout.on('data', (d) => (out += d.toString()));
        ch.stderr.on('data', (d) => (err += d.toString()));
        const timer = setTimeout(() => {
          ch.kill('SIGKILL');
          rejectPromise(new Error(`ctl 超时: ${ctlArgs.join(' ')}`));
        }, 5000);
        ch.on('exit', (code) => {
          clearTimeout(timer);
          resolvePromise({ code, out, err });
        });
      });
    try {
      const rDiff = await runCtlMock(['snapshot', '1', '--diff']);
      const rReadWake = await runCtlMock(['read', '1', '--wake']);
      const rFillLoc = await runCtlMock(['fill', '1', '--role', 'textbox', '--name', 'Email', '--auto-wait', '250', '--wake', 'a@b.com']);
      const rSnapLoc = await runCtlMock(['snapshot', '1', '--locator', '{"role":"button","text":"Go"}', '--exact', '--json']);
      const rSelect = await runCtlMock(['select', '1', '--target-label', 'Country', '--label', 'China', '--auto-wait', '400']);
      const rAudio = await runCtlMock(['capture-audio', '1', '--wait', '600', '--wake']);

      const cDiff = ctlCalls.find((c) => c.method === 'dom.snapshot' && c.params?.diff);
      const cRead = ctlCalls.find((c) => c.method === 'dom.read');
      const cFill = ctlCalls.find((c) => c.method === 'dom.fill');
      const cSnapLoc = ctlCalls.find((c) => c.method === 'dom.snapshot' && c.params?.locator);
      const cSelect = ctlCalls.find((c) => c.method === 'dom.select');
      const cAudio = ctlCalls.find((c) => c.method === 'audio.capture');

      assert(
        rDiff.code === 0 &&
          rDiff.out.includes('diff baseline=false') &&
          rDiff.out.includes('[+] [e1]') &&
          rDiff.out.includes('[~] [e2]') &&
          rDiff.out.includes('[-] [e9]') &&
          cDiff?.params?.diff === true &&
          rReadWake.code === 0 &&
          cRead?.params?.wake === true &&
          cRead?.timeoutMs >= 30000 &&
          rFillLoc.code === 0 &&
          cFill?.params?.locator?.role === 'textbox' &&
          cFill?.params?.locator?.name === 'Email' &&
          cFill?.params?.text === 'a@b.com' &&
          cFill?.params?.autoWaitMs === 250 &&
          cFill?.params?.wake === true &&
          rSnapLoc.code === 0 &&
          cSnapLoc?.params?.locator?.role === 'button' &&
          cSnapLoc?.params?.locator?.exact === true &&
          rSelect.code === 0 &&
          cSelect?.params?.locator?.label === 'Country' &&
          cSelect?.params?.label === 'China' &&
          cSelect?.params?.autoWaitMs === 400 &&
          rAudio.code === 0 &&
          cAudio?.params?.waitMs === 600 &&
          cAudio?.params?.wake === true,
        'ctl.mjs --diff 非 JSON 格式化无崩溃且 --wake/--locator/--auto-wait 与 select --label / capture-audio --wait 互不冲突',
      );
    } finally {
      mockCliBridge.close();
    }
  }

  // =========================================================================
  // [13] v1.8.0 可观测性 (/trace & doctor)、通用下载隔离、无黄条抓包与 CDP Fetch Mock 回归
  // =========================================================================
  console.log('\n[13] v1.8.0 /trace、通用下载目录隔离、无黄条轻嗅探、CDP Mock 与 doctor 回归');
  {
    const trAll = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/trace?limit=50')).text);
    const trErr = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/trace?onlyErrors=1&limit=20')).text);
    assert(
      trAll.ok === true &&
        trAll.version === PKG_VERSION &&
        trAll.summary?.count > 0 &&
        typeof trAll.summary?.p50Ms === 'number' &&
        typeof trAll.summary?.p95Ms === 'number' &&
        Array.isArray(trAll.items) &&
        trErr.ok === true &&
        trErr.items.every((it) => it.ok === false),
      'GET /trace 返回环形追踪、p50/p95 统计与 onlyErrors 过滤',
      `count=${trAll.summary?.count}, errors=${trAll.summary?.errors}, p95=${trAll.summary?.p95Ms}ms`,
    );

    const dlDir = join(homedir(), 'Downloads', 'agent_edge_downloads');
    const dlDirExistedBefore = existsSync(dlDir);
    const dlCustomRoot = join(tmpdir(), `agent-edge-dl-custom-${Date.now()}`);
    const dlCustomRelocSrc = join(dlCustomRoot, 'report-raw.pdf');
    const dlTempFile = join(dlDir, `selftest-dl-${Date.now()}.txt`);
    const dlSymlinkTarget = join(tmpdir(), `agent-edge-dl-sym-target-${Date.now()}.txt`);
    const dlSymlinkInDir = join(dlDir, `selftest-dl-sym-${Date.now()}.txt`);
    mkdirSync(dlDir, { recursive: true });
    mkdirSync(dlCustomRoot, { recursive: true });
    writeFileSync(dlCustomRelocSrc, 'PDF-MOCK', 'utf8');
    writeFileSync(dlTempFile, 'DL-TEMP', 'utf8');
    writeFileSync(dlSymlinkTarget, 'KEEP-SAFE', 'utf8');

    const v18Ext = await wsHandshake(WS_PORT, { origin: 'chrome-extension://v18-ext' });
    v18Ext.setOnFrame((f) => {
      if (f.opcode !== 0x1) return;
      let msg;
      try {
        msg = JSON.parse(f.payload.toString());
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        v18Ext.sendJson({ type: 'pong', t: Date.now() });
        return;
      }
      if (!msg.method) return;
      if (msg.method === 'download.start') {
        v18Ext.sendJson({
          id: msg.id,
          ok: true,
          result: {
            success: true,
            filePath: msg.params?.mockFilePath || dlTempFile,
            url: msg.params?.url || 'https://example.test/report.pdf',
            downloadId: Number(msg.params?.mockDownloadId || 7101),
            mime: 'application/pdf',
            fileSize: 8,
            subdir: 'agent_edge_downloads',
            ...(msg.params?.mockNeedsRelocate ? { needsRelocate: true, targetFilename: msg.params?.mockTargetFilename || 'agent_edge_downloads/report.pdf' } : {}),
          },
        });
      } else if (msg.method === 'download.cleanup') {
        v18Ext.sendJson({
          id: msg.id,
          ok: true,
          result: {
            removedPaths: [],
            erasedDownloadIds: msg.params?.downloadId != null ? [Number(msg.params.downloadId)] : [],
          },
        });
      } else if (msg.method === 'net.lightStart' || msg.method === 'net.lightStop' || msg.method === 'net.lightList') {
        v18Ext.sendJson({ id: msg.id, ok: true, result: { zeroYellowBar: true, method: msg.method, items: [] } });
      } else if (msg.method === 'mock.add' || msg.method === 'mock.list' || msg.method === 'mock.clear') {
        v18Ext.sendJson({ id: msg.id, ok: true, result: { method: msg.method, count: msg.method === 'mock.add' ? 1 : 0 } });
      } else {
        v18Ext.sendJson({ id: msg.id, ok: true, result: { ok: true } });
      }
    });
    v18Ext.sendJson({ type: 'hello', version: '2.2.1', clientId: 'v18-ext', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
    await sleep(120);

    try {
      const dlReloc = await rpcCall('download.start', {
        url: 'https://example.test/report.pdf',
        mockFilePath: dlCustomRelocSrc,
        mockDownloadId: 7102,
        mockNeedsRelocate: true,
        mockTargetFilename: 'agent_edge_downloads/report-reloc.pdf',
      });
      const movedPath = dlReloc.result?.filePath || '';
      const dlCleanById = await rpcCall('download.cleanup', { downloadId: 7102 });
      assert(
        dlReloc.ok &&
          dlReloc.result?.relocated === true &&
          movedPath.toLowerCase().includes('agent_edge_downloads') &&
          !existsSync(dlCustomRelocSrc) &&
          dlCleanById.ok &&
          dlCleanById.result?.count === 1 &&
          !existsSync(movedPath),
        'download.start needsRelocate=true 原子移入 agent_edge_downloads/ 且按 downloadId 清理成功',
      );

      const dlMissing = await rpcCall('download.cleanup', {});
      const dlTrav = await rpcCall('download.cleanup', { filePath: '../escape.pdf' });
      const dlHost = await rpcCall('download.cleanup', {
        filePath: process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts',
      });
      const dlSubdir = await rpcCall('download.cleanup', { filePath: join(dlDir, 'nested', 'x.pdf') });
      const dlNull = await rpcCall('download.cleanup', { filePath: 'bad\0.pdf' });
      assert(
        dlMissing.status === 400 &&
          dlTrav.status === 403 &&
          dlHost.status === 403 &&
          dlSubdir.status === 403 &&
          dlNull.status === 403,
        'download.cleanup 严格拦截缺参(400)及 ../越界/子目录/空字节(403)',
      );

      let dlSymCreated = false;
      try {
        symlinkSync(dlSymlinkTarget, dlSymlinkInDir);
        dlSymCreated = true;
      } catch {
        /* symlink privilege optional */
      }
      if (dlSymCreated) {
        const dlSym = await rpcCall('download.cleanup', { filePath: dlSymlinkInDir });
        assert(dlSym.status === 403 && existsSync(dlSymlinkTarget), 'download.cleanup 拒绝清理符号链接且不触碰目标文件 (403)');
      }

      const dlCleanValid = await rpcCall('download.cleanup', { filePath: dlTempFile });
      assert(dlCleanValid.ok && dlCleanValid.result?.count === 1 && !existsSync(dlTempFile), 'download.cleanup 正常清理 agent_edge_downloads 内文件');

      const mediaMod = await import('../extension/src/media.js');
      const utilsMod = await import('../extension/src/utils.js');
      const cdpMod = await import('../extension/src/cdp.js');
      const stateMod = await import('../extension/src/state.js');
      assert(
        mediaMod.extFromMimeOrUrl('application/vnd.apple.mpegurl', 'https://a.test/x') === 'm3u8' &&
          mediaMod.buildTargetDownloadFilename('../evil/report.pdf', '', '').startsWith('agent_edge_downloads/report.pdf') &&
          mediaMod.isValidAgentDownloadPath('E:\\Download\\agent_edge_downloads\\a.pdf') === true &&
          mediaMod.isValidAgentDownloadPath('E:\\Download\\other\\a.pdf') === false &&
          Buffer.from(utilsMod.utf8ToBase64('你好v1.8'), 'base64').toString('utf8') === '你好v1.8',
        'media.js HLS/通用下载路径规范化与 utils.js UTF-8 Base64 编码正确',
      );

      const prevChrome = globalThis.chrome;
      const sentCmds = [];
      let evtListener = null;
      globalThis.chrome = {
        debugger: {
          attach: async () => {},
          detach: async () => {},
          getTargets: async () => [],
          sendCommand: async (target, method, params) => {
            sentCmds.push({ tabId: target.tabId, method, params });
            return {};
          },
          onEvent: { addListener: (fn) => { evtListener = fn; } },
          onDetach: { addListener: () => {} },
        },
      };
      try {
        cdpMod.registerDebuggerListeners();
        const rAdd1 = await cdpMod.handleCdpRpc('mock.add', { tabId: 88, urlPattern: '/api/user', json: { ok: true, v: 18 }, status: 201 });
        const rAdd2 = await cdpMod.handleCdpRpc('mock.add', { tabId: 88, urlPattern: '/ads/', block: true });
        evtListener({ tabId: 88 }, 'Fetch.requestPaused', { requestId: 'req-1', request: { url: 'https://t.local/api/user', method: 'GET', headers: {} } });
        evtListener({ tabId: 88 }, 'Fetch.requestPaused', { requestId: 'req-2', request: { url: 'https://t.local/ads/banner.js', method: 'GET', headers: {} } });
        evtListener({ tabId: 88 }, 'Fetch.requestPaused', { requestId: 'req-3', request: { url: 'https://t.local/other', method: 'GET', headers: {} } });
        const rList = await cdpMod.handleCdpRpc('mock.list', { tabId: 88 });
        const rClear = await cdpMod.handleCdpRpc('mock.clear', { tabId: 88 });
        const fulfillCmd = sentCmds.find((c) => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'req-1');
        const failCmd = sentCmds.find((c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-2');
        const contCmd = sentCmds.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-3');
        const disableCmd = sentCmds.find((c) => c.method === 'Fetch.disable' && c.tabId === 88);
        assert(
          rAdd1.added &&
            rAdd2.added &&
            fulfillCmd?.params?.responseCode === 201 &&
            Buffer.from(fulfillCmd.params.body, 'base64').toString('utf8') === '{"ok":true,"v":18}' &&
            failCmd?.params?.errorReason === 'BlockedByClient' &&
            !!contCmd &&
            rList.count === 2 &&
            rList.rules[0].hits === 1 &&
            rClear.cleared &&
            rClear.remaining === 0 &&
            !!disableCmd,
          'cdp.js Fetch Mock (fulfill JSON / fail block / continue fallback / hits 统计 / clear 禁用 Fetch) 全链路通过',
        );
      } finally {
        stateMod.clearTabState(88);
        globalThis.chrome = prevChrome;
      }

      const runCtlV18 = (args) =>
        new Promise((resolveRun) => {
          const ch = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...args], {
            cwd: HERE,
            env: {
              ...process.env,
              BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`,
              BRIDGE_WS_PORT: String(WS_PORT),
              BRIDGE_TOKEN_FILE: TEST_TOKEN_FILE,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          ch.stdout.on('data', (d) => (out += d.toString()));
          ch.stderr.on('data', (d) => (err += d.toString()));
          ch.on('exit', (code) => resolveRun({ code, out, err }));
        });
      const rDoc = await runCtlV18(['doctor', '--json']);
      const docObj = JSON.parse(rDoc.out || '{}');
      const rTr = await runCtlV18(['trace', '--limit', '10']);
      const trObj = JSON.parse(rTr.out || '{}');
      assert(
        rDoc.code === 0 &&
          docObj.ok === true &&
          Array.isArray(docObj.checks) &&
          docObj.checks.some((c) => c.name === 'bridge_service' && c.status === 'pass') &&
          rTr.code === 0 &&
          trObj.ok === true &&
          typeof trObj.summary?.p95Ms === 'number',
        'ctl.mjs doctor --json 与 trace 命令执行正常',
      );
    } finally {
      v18Ext.sock.destroy();
      await sleep(60);
      for (const f of [dlTempFile, dlCustomRelocSrc, dlSymlinkInDir, dlSymlinkTarget]) {
        try {
          rmSync(f, { force: true });
        } catch {}
      }
      try {
        rmSync(dlCustomRoot, { recursive: true, force: true });
      } catch {}
      if (!dlDirExistedBefore) {
        try {
          rmSync(dlDir, { recursive: false });
        } catch {}
      }
    }
  }

  // [14] v2.0.0 双轨 /v2/* 协议、自动本机令牌、复合租约命名空间、三端守护、多客户端向导与商店打包回归
  if (mainBridge) {
    console.log('\n[14] v2.0.0 /v2 协议双轨兼容、复合租约、跨平台守护、多客户端向导与商店打包回归');

    // 14.1 自动令牌文件与 dual 模式下 /v2 强制鉴权 vs v1 兼容头
    const authMod = await import('./auth.mjs');
    const tokInfo = authMod.inspectTokenFile(TEST_TOKEN_FILE);
    const localTok = existsSync(TEST_TOKEN_FILE) ? readFileSync(TEST_TOKEN_FILE, 'utf8').trim() : '';
    assert(
      tokInfo.exists && tokInfo.modeOk && localTok.length === 64 && authMod.timingSafeTokenEqual(localTok, localTok) && !authMod.timingSafeTokenEqual(localTok, 'wrong'),
      'bridge 首次启动自动生成 64 位本机令牌文件且权限合规',
      `len=${localTok.length}`,
    );

    const v1H = await httpReq(HTTP_PORT, 'GET', '/health');
    const v1HJson = JSON.parse(v1H.text);
    assert(
      v1H.status === 200 &&
        v1H.headers['x-bridge-api-version'] === 'v1' &&
        /v2/i.test(String(v1H.headers['x-bridge-deprecation'] || '')) &&
        v1HJson.authMode === 'dual' &&
        v1HJson.tokenEnabled === true &&
        Array.isArray(v1HJson.apiVersions) &&
        v1HJson.apiVersions.includes('v2'),
      'v1 /health 保持向后兼容并附带 X-Bridge-API-Version / X-Bridge-Deprecation 与 dual 元数据',
    );

    const v2NoAuth = await httpReq(HTTP_PORT, 'GET', '/v2/health', { noAuth: true });
    const v2NoAuthJ = JSON.parse(v2NoAuth.text);
    const v2BadAuth = await httpReq(HTTP_PORT, 'GET', '/v2/health', { headers: { authorization: 'Bearer wrong-token' } });
    const v1BadAuth = await httpReq(HTTP_PORT, 'GET', '/tabs', { headers: { authorization: 'Bearer wrong-token' } });
    assert(
      v2NoAuth.status === 401 &&
        v2NoAuthJ.ok === false &&
        v2NoAuthJ.apiVersion === 'v2' &&
        v2NoAuthJ.error?.code === 'UNAUTHORIZED' &&
        !!v2NoAuthJ.requestId &&
        v2BadAuth.status === 401 &&
        v1BadAuth.status === 401,
      '/v2/* 强制 Bearer 令牌返回规范 401 信封，且 v1 亦拒绝伪造错误令牌',
    );

    const v2AuthedH = await httpReq(HTTP_PORT, 'GET', '/v2/health', { headers: { authorization: `Bearer ${localTok}` } });
    const v2AuthedHJ = JSON.parse(v2AuthedH.text);
    const v2TraceRes = await httpReq(HTTP_PORT, 'GET', '/v2/trace?limit=5', { headers: { authorization: `Bearer ${localTok}` } });
    const v2TraceJ = JSON.parse(v2TraceRes.text);
    assert(
      v2AuthedH.status === 200 &&
        v2AuthedH.headers['x-bridge-api-version'] === 'v2' &&
        !!v2AuthedH.headers['x-request-id'] &&
        v2AuthedHJ.ok === true &&
        v2AuthedHJ.apiVersion === 'v2' &&
        v2AuthedHJ.data?.version === PKG_VERSION &&
        v2TraceRes.status === 200 &&
        v2TraceJ.ok === true &&
        typeof v2TraceJ.data?.summary?.p95Ms === 'number',
      '带本机令牌访问 /v2/health 与 /v2/trace 返回标准 v2 响应信封',
    );

    // 14.2 --compat-v1-no-auth 显式关闭令牌强制
    const noAuthBridge = await spawnBridge(19235, 19236, ['--compat-v1-no-auth'], { BRIDGE_TOKEN_FILE: join(TEST_STATE_DIR, 'unused-tok') });
    try {
      const rNoAuthV2 = await httpReq(19236, 'GET', '/v2/health');
      const rNoAuthJ = JSON.parse(rNoAuthV2.text);
      assert(
        rNoAuthV2.status === 200 && rNoAuthJ.ok === true && rNoAuthJ.data?.authMode === 'none' && rNoAuthJ.data?.tokenEnabled === false,
        '--compat-v1-no-auth 开关正常关闭令牌校验 (authMode=none)',
      );
    } finally {
      noAuthBridge.child.kill('SIGKILL');
    }

    // 14.3 双浏览器同号 tabId 复合 ${clientId}:${tabId} 租约命名空间隔离
    const edgeV2 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://v2edge' });
    attachFakeExtHandler(edgeV2, 'v2-edge');
    const chromeV2 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://v2chrome' });
    attachFakeExtHandler(chromeV2, 'v2-chrome');
    try {
      edgeV2.sendJson({ type: 'hello', version: '2.2.1', clientId: 'cid-v2-edge', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      chromeV2.sendJson({ type: 'hello', version: '2.2.1', clientId: 'cid-v2-chrome', ua: 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36' });
      await sleep(100);

      const authHeaders = { 'content-type': 'application/json', authorization: `Bearer ${localTok}` };
      const claimEdge = await httpReq(HTTP_PORT, 'POST', '/v2/rpc', {
        headers: authHeaders,
        body: { method: 'tab.claim', params: { tabId: 777, label: 'edge-777' }, browser: 'edge', agentId: 'agent-edge' },
      });
      const claimChrome = await httpReq(HTTP_PORT, 'POST', '/v2/rpc', {
        headers: authHeaders,
        body: { method: 'tab.claim', params: { tabId: 777, label: 'chrome-777' }, browser: 'chrome', agentId: 'agent-chrome' },
      });
      const ceJ = JSON.parse(claimEdge.text);
      const ccJ = JSON.parse(claimChrome.text);

      const crossBlocked = await httpReq(HTTP_PORT, 'POST', '/v2/rpc', {
        headers: authHeaders,
        body: { method: 'dom.read', params: { tabId: 777 }, browser: 'edge', agentId: 'agent-chrome' },
      });
      const cbJ = JSON.parse(crossBlocked.text);

      // Chrome 关闭 tab 777 不影响 Edge 的 cid-v2-edge:777 租约
      chromeV2.sendJson({ type: 'tab.removed', tabId: 777 });
      await sleep(80);
      const leasesAfter = await httpReq(HTTP_PORT, 'POST', '/v2/rpc', {
        headers: authHeaders,
        body: { method: 'tab.leases', params: {} },
      });
      const laJ = JSON.parse(leasesAfter.text);

      // 释放 Edge 租约（按 leaseKey）
      const relEdge = await httpReq(HTTP_PORT, 'POST', '/v2/rpc', {
        headers: authHeaders,
        body: { method: 'tab.release', params: { leaseKey: 'cid-v2-edge:777' }, agentId: 'agent-edge' },
      });
      const reJ = JSON.parse(relEdge.text);

      assert(
        claimEdge.status === 200 &&
          ceJ.data?.leaseKey === 'cid-v2-edge:777' &&
          claimChrome.status === 200 &&
          ccJ.data?.leaseKey === 'cid-v2-chrome:777' &&
          crossBlocked.status === 409 &&
          cbJ.error?.code === 'TAB_LOCKED' &&
          laJ.data?.count === 1 &&
          laJ.data?.leases?.[0]?.leaseKey === 'cid-v2-edge:777' &&
          relEdge.status === 200 &&
          reJ.data?.count === 1,
        '双浏览器同号 tabId=777 复合 ${clientId}:${tabId} 租约并行隔离、跨 Agent 409 TAB_LOCKED、断页不误删',
      );
    } finally {
      edgeV2.sock.destroy();
      chromeV2.sock.destroy();
      await sleep(60);
    }

    // 14.4 跨平台守护进程模板渲染（Windows / macOS launchd / Linux systemd --user）
    const serviceMod = await import('./service.mjs');
    const macSvc = serviceMod.getServiceDescriptor({ platform: 'darwin', home: '/Users/demo', nodePath: '/usr/local/bin/node', bridgeDir: '/opt/aeb/bridge' });
    const linSvc = serviceMod.getServiceDescriptor({ platform: 'linux', home: '/home/demo', nodePath: '/usr/bin/node', bridgeDir: '/opt/aeb/bridge' });
    const winSvc = serviceMod.getServiceDescriptor({ platform: 'win32', home: 'C:\\Users\\demo', bridgeDir: 'C:\\aeb\\bridge' });
    assert(
      macSvc.manager === 'launchd' &&
        macSvc.content.includes('io.github.ziui1008.agent-edge-bridge') &&
        macSvc.content.includes('<key>RunAtLoad</key>') &&
        linSvc.manager === 'systemd-user' &&
        linSvc.content.includes('[Unit]') &&
        linSvc.content.includes('Restart=on-failure') &&
        winSvc.manager === 'schtasks' &&
        winSvc.content.includes('Agent-Edge-Bridge'),
      'service.mjs 正确渲染 macOS launchd plist / Linux systemd unit / Windows schtasks 描述符',
    );

    // 14.5 多客户端 MCP 配置向导（Antigravity / Claude Code / Cursor / Codex TOML / Windsurf）+ 备份与幂等合并
    const wizardMod = await import('./wizard.mjs');
    const fakeHome = join(TEST_STATE_DIR, 'fake-home');
    mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(join(fakeHome, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { existing: { command: 'echo' } } }, null, 2));
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'model = "o3"\n');

    const wResults = wizardMod.SUPPORTED_CLIENTS.map((c) =>
      wizardMod.applyClientConfig({ client: c, home: fakeHome, browsers: ['edge', 'chrome'], mode: 'npx' }),
    );
    // 再次幂等写入 codex 验证不重复节
    wizardMod.applyClientConfig({ client: 'codex', home: fakeHome, browsers: ['edge', 'chrome'], mode: 'npx' });
    const agCfg = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    const codexToml = readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf8');
    const edgeMatches = codexToml.match(/\[mcp_servers\.edge-bridge\]/g) || [];
    assert(
      wResults.every((r) => r.ok && existsSync(r.path)) &&
        existsSync(join(fakeHome, '.gemini', 'config', 'mcp_config.json.bak')) &&
        agCfg.mcpServers.existing?.command === 'echo' &&
        agCfg.mcpServers['edge-bridge']?.env?.BRIDGE_BROWSER === 'edge' &&
        agCfg.mcpServers['chrome-bridge']?.env?.BRIDGE_BROWSER === 'chrome' &&
        codexToml.includes('model = "o3"') &&
        edgeMatches.length === 1,
      'wizard.mjs 全部 5 类客户端安全合并、保留已有配置、生成 .bak 备份且 TOML 幂等无重复',
    );

    // 14.6 cli.mjs init --yes --dry-run --json 与纯 Node 商店扩展 ZIP 打包校验
    const cliDry = spawnSync(
      process.execPath,
      [join(HERE, 'cli.mjs'), 'init', '--yes', '--dry-run', '--json', '--home', fakeHome, '--client', 'antigravity,codex', '--browser', 'both', '--no-service'],
      { cwd: HERE, encoding: 'utf8', timeout: 8000 },
    );
    const cliDryObj = JSON.parse(cliDry.stdout || '{}');
    const packMod = await import('./pack-extension.mjs');
    const packOutDir = join(TEST_STATE_DIR, 'dist');
    const packRes = packMod.packExtension({ extensionDir: join(HERE, '..', 'extension'), outDir: packOutDir });
    const zipBytes = readFileSync(packRes.outFile);
    const sumsTxt = readFileSync(join(packOutDir, 'SHA256SUMS.txt'), 'utf8');
    const wsClientMod = await import(new URL('../extension/src/ws-client.js', import.meta.url).href);
    const wsWithTok = wsClientMod.buildWsConnectUrl('ws://127.0.0.1:9223', 'abc123');
    assert(
      cliDry.status === 0 &&
        cliDryObj.ok === true &&
        cliDryObj.dryRun === true &&
        cliDryObj.clients?.length === 2 &&
        packRes.ok === true &&
        packRes.version === PKG_VERSION &&
        packRes.manifestVersion === PKG_VERSION.split('-')[0] &&
        packRes.files.includes('manifest.json') &&
        packRes.files.includes('icons/icon128.png') &&
        zipBytes[0] === 0x50 &&
        zipBytes[1] === 0x4b &&
        zipBytes[2] === 0x03 &&
        zipBytes[3] === 0x04 &&
        sumsTxt.includes(packRes.sha256) &&
        wsWithTok === 'ws://127.0.0.1:9223',
      'cli.mjs init --dry-run、纯 Node 扩展 ZIP+SHA256 打包（含 16/48/128 图标）与 ws-client 零 URL 令牌泄露全部通过',
      `zip=${packRes.zipBytes}B files=${packRes.fileCount}`,
    );
  }

  console.log('\n[15] v2.2.1 全栈审查 Bug 回归断言');
  {
    // 15.1 mcp-server.mjs EOF 优雅排空不丢在飞响应 + edge_act Schema 补齐 + edge_tabs(release, tab="active")
    const mcpRpcCalls = [];
    const mockMcpBridge = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/health' || req.url?.startsWith('/health?')) {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                version: '2.2.1',
                extensionConnected: true,
                extensions: [{ clientId: 'mock-edge-15', browser: 'edge', role: 'primary' }],
              }),
            );
          }, 80);
          return;
        }
        if (req.url === '/tabs' || req.url?.startsWith('/tabs?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tabs: [{ id: 42, active: true, title: 'ActiveTab', url: 'https://active.test/' }] }));
          return;
        }
        if (req.url === '/rpc') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          mcpRpcCalls.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { released: [body.params?.tabId], count: 1 } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockMcpBridge.listen(0, '127.0.0.1', r));
    const mcpMockPort = mockMcpBridge.address().port;
    const mcpEofChild = spawn(process.execPath, [join(HERE, 'mcp-server.mjs')], {
      cwd: HERE,
      env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${mcpMockPort}`, BRIDGE_BROWSER: 'edge', BRIDGE_AGENT: 'eof-agent', BRIDGE_TOKEN: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let mcpEofOut = '';
    mcpEofChild.stdout.on('data', (d) => (mcpEofOut += d.toString('utf8')));
    try {
      const linesToSend = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'eof-test', version: '1.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'edge_tabs', arguments: { action: 'health' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'edge_tabs', arguments: { action: 'release', tab: 'active' } } }),
      ];
      mcpEofChild.stdin.write(linesToSend.join('\n') + '\n');
      mcpEofChild.stdin.end();
      const mcpEofExit = await new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          mcpEofChild.kill('SIGKILL');
          rejectPromise(new Error('mcp-server EOF 排空超时'));
        }, 8000);
        mcpEofChild.once('exit', (code) => {
          clearTimeout(timer);
          resolvePromise(code);
        });
      });
      const msgs = mcpEofOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => JSON.parse(s));
      const byId = new Map(msgs.map((m) => [m.id, m]));
      const tools15 = byId.get(2)?.result?.tools || [];
      const tAct15 = tools15.find((t) => t.name === 'edge_act');
      const valTypes = tAct15?.inputSchema?.properties?.value?.type;
      const relCall = mcpRpcCalls.find((c) => c.method === 'tab.release');
      assert(
        mcpEofExit === 0 &&
          byId.has(1) &&
          byId.has(2) &&
          byId.has(3) &&
          byId.has(4) &&
          !byId.get(3)?.result?.isError &&
          !byId.get(4)?.result?.isError &&
          tAct15?.inputSchema?.properties?.shadowPath?.type === 'array' &&
          tAct15?.inputSchema?.properties?.shadowPath?.items?.type === 'string' &&
          Array.isArray(valTypes) &&
          valTypes.includes('string') &&
          valTypes.includes('null') &&
          relCall?.params?.tabId === 42 &&
          relCall?.params?.all === false,
        'mcp-server.mjs EOF 优雅排空全部在飞响应、edge_act Schema 补齐 shadowPath/value:null 且 release active 正确解析 tabId',
        `exit=${mcpEofExit} ids=[${[...byId.keys()].join(',')}] rel=${JSON.stringify(relCall?.params || null)}`,
      );
    } finally {
      try { mcpEofChild.kill('SIGKILL'); } catch {}
      mockMcpBridge.close();
    }

    // 15.2 client.mjs closeTabs() 不吞 409 TAB_LOCKED
    if (mainBridge) {
      const tok15 = existsSync(TEST_TOKEN_FILE) ? readFileSync(TEST_TOKEN_FILE, 'utf8').trim() : '';
      const lockExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://lockext15' });
      attachFakeExtHandler(lockExt, 'lock-ext-15');
      try {
        lockExt.sendJson({ type: 'hello', version: '2.2.1', clientId: 'cid-lock-15', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
        await sleep(100);
        const claimA = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok15}` },
          body: { method: 'tab.claim', params: { tabId: 1, label: 'lock-test' }, agentId: 'agent-lock-a', browser: 'edge' },
        });
        const clientUrl = new URL('./client.mjs', import.meta.url).href;
        const probeScript = `
          import { closeTabs } from ${JSON.stringify(clientUrl)};
          try {
            const r = await closeTabs([1]);
            console.log(JSON.stringify({ rejected: false, r }));
          } catch (e) {
            console.log(JSON.stringify({ rejected: true, msg: String(e?.message || e) }));
          }
        `;
        const subClose = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
          cwd: HERE,
          env: {
            ...process.env,
            BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`,
            BRIDGE_TOKEN: tok15,
            BRIDGE_AGENT: 'agent-lock-b',
            BRIDGE_BROWSER: 'edge',
          },
          encoding: 'utf8',
          timeout: 8000,
        });
        const closeOut = JSON.parse((subClose.stdout || '{}').trim() || '{}');
        await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok15}` },
          body: { method: 'tab.release', params: { tabId: 1 }, agentId: 'agent-lock-a', browser: 'edge' },
        });
        assert(
          claimA.status === 200 &&
            subClose.status === 0 &&
            closeOut.rejected === true &&
            /409|TAB_LOCKED|锁定/i.test(closeOut.msg || ''),
          'client.mjs closeTabs() 遇到 409 TAB_LOCKED 显式 reject 不吞错不回退假成功',
          closeOut.msg || '',
        );
      } finally {
        lockExt.sock.destroy();
        await sleep(60);
      }
    }

    // 15.3 bridge.mjs --strict-auth 无令牌 GET /health 脱敏，带 Bearer 返回完整 payload
    if (mainBridge) {
      const strictTok15 = 'v220-strict-health-token';
      const strictHealthBridge = await spawnBridge(19235, 19236, ['--strict-auth'], { BRIDGE_TOKEN: strictTok15 });
      try {
        const hAnon = await httpReq(19236, 'GET', '/health');
        const hAnonJ = JSON.parse(hAnon.text || '{}');
        const hAuth = await httpReq(19236, 'GET', '/health', {
          headers: { authorization: `Bearer ${strictTok15}` },
        });
        const hAuthJ = JSON.parse(hAuth.text || '{}');
        assert(
          hAnon.status === 200 &&
            hAnonJ.ok === true &&
            hAnonJ.authMode === 'strict' &&
            hAnonJ.authRequired === true &&
            !('pid' in hAnonJ) &&
            !('extensions' in hAnonJ) &&
            !('activeLeases' in hAnonJ) &&
            hAuth.status === 200 &&
            typeof hAuthJ.pid === 'number' &&
            Array.isArray(hAuthJ.extensions),
          'bridge.mjs --strict-auth 无令牌 /health 返回脱敏存活 JSON，带 Bearer 返回完整载荷',
        );
      } finally {
        strictHealthBridge.child.kill('SIGKILL');
      }
    }

    // 15.4 bridge.mjs 悬空符号链接 download.cleanup 必须返回 403
    if (mainBridge) {
      const tok15 = existsSync(TEST_TOKEN_FILE) ? readFileSync(TEST_TOKEN_FILE, 'utf8').trim() : '';
      const dlDir15 = join(TEST_STATE_DIR, 'agent_edge_downloads');
      mkdirSync(dlDir15, { recursive: true });
      const danglingTarget = join(TEST_STATE_DIR, 'does-not-exist-target-v220.pdf');
      const danglingLink = join(dlDir15, 'dangling-link-v220.pdf');
      let danglingCreated = false;
      try {
        symlinkSync(danglingTarget, danglingLink);
        danglingCreated = true;
      } catch {
        try {
          if (process.platform === 'win32') {
            symlinkSync(danglingTarget, danglingLink, 'junction');
            danglingCreated = true;
          }
        } catch {
          /* symlink/junction unavailable */
        }
      }
      if (danglingCreated) {
        const symExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://symext15' });
        attachFakeExtHandler(symExt, 'sym-ext-15');
        try {
          symExt.sendJson({ type: 'hello', version: '2.2.1', clientId: 'cid-sym-15', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
          await sleep(80);
          const cleanDangling = await httpReq(HTTP_PORT, 'POST', '/rpc', {
            headers: { 'content-type': 'application/json', authorization: `Bearer ${tok15}` },
            body: { method: 'download.cleanup', params: { filePath: danglingLink } },
          });
          assert(cleanDangling.status === 403, 'bridge.mjs download.cleanup 拦截悬空符号链接返回 403', `status=${cleanDangling.status}`);
        } finally {
          symExt.sock.destroy();
          await sleep(50);
          try { rmSync(danglingLink, { force: true }); } catch {}
        }
      }
    }

    // 15.5 ctl.mjs 回归：--text "" / --body "" / 前置 --agent claim|leases / release --active / batch wait selector+timeoutMs
    const ctlV220Calls = [];
    const mockCtlV220 = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/health' || req.url?.startsWith('/health?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, version: '2.2.1', extensionConnected: true }));
          return;
        }
        if (req.url === '/tabs' || req.url?.startsWith('/tabs?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tabs: [{ id: 55, active: true, title: 'CtlTest', url: 'https://ctl.test/' }] }));
          return;
        }
        if (req.url === '/rpc') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          ctlV220Calls.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: true, tabId: 55, filled: true, leases: [], count: 0, released: [55], matched: true } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockCtlV220.listen(0, '127.0.0.1', r));
    const ctlV220Port = mockCtlV220.address().port;
    const runCtlV220 = (args, stdinStr = null) =>
      new Promise((resolvePromise, rejectPromise) => {
        const ch = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...args], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${ctlV220Port}`, BRIDGE_TOKEN: '' },
          stdio: [stdinStr != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        ch.stdout.on('data', (d) => (out += d.toString()));
        ch.stderr.on('data', (d) => (err += d.toString()));
        const timer = setTimeout(() => {
          ch.kill('SIGKILL');
          rejectPromise(new Error(`ctl v220 超时: ${args.join(' ')}`));
        }, 6000);
        ch.on('exit', (code) => {
          clearTimeout(timer);
          resolvePromise({ code, out, err });
        });
        if (stdinStr != null) {
          ch.stdin.end(stdinStr);
        }
      });
    try {
      const rFillEmpty = await runCtlV220(['fill', '55', '#inp', '--text', '']);
      const rFetchEmpty = await runCtlV220(['fetch', '55', 'https://ctl.test/api', '--method', 'POST', '--body', '']);
      const rLeadClaim = await runCtlV220(['--agent', 'botA', 'claim', '55']);
      const rLeadLeases = await runCtlV220(['--agent', 'botA', 'leases']);
      const rRelActive = await runCtlV220(['release', '--active']);
      const batchJson = JSON.stringify([{ op: 'wait', tab: 55, selector: '#ready', timeoutMs: 321 }]);
      const rBatchWait = await runCtlV220(['batch', '--stdin'], batchJson);

      const cFillEmpty = ctlV220Calls.find((c) => c.method === 'dom.fill');
      const cFetchEmpty = ctlV220Calls.find((c) => c.method === 'page.fetch');
      const cLeadClaim = ctlV220Calls.find((c) => c.method === 'tab.claim');
      const cLeadLeases = ctlV220Calls.find((c) => c.method === 'tab.leases');
      const cRelActive = ctlV220Calls.find((c) => c.method === 'tab.release');
      const cBatchWait = ctlV220Calls.find((c) => c.method === 'dom.wait');
      assert(
        rFillEmpty.code === 0 &&
          cFillEmpty?.params?.text === '' &&
          rFetchEmpty.code === 0 &&
          cFetchEmpty?.params?.body === '' &&
          rLeadClaim.code === 0 &&
          (cLeadClaim?.agentId === 'botA' || cLeadClaim?.params?.agentId === 'botA') &&
          rLeadLeases.code === 0 &&
          (cLeadLeases?.agentId === 'botA' || cLeadLeases?.params?.agentId === 'botA') &&
          rRelActive.code === 0 &&
          cRelActive?.params?.all === false &&
          cRelActive?.params?.tabId === 55 &&
          rBatchWait.code === 0 &&
          cBatchWait?.params?.selector === '#ready' &&
          cBatchWait?.params?.timeoutMs === 321,
        'ctl.mjs --text ""/--body ""、前置 --agent claim/leases、release --active 与 batch wait(selector/timeoutMs) 全部回归通过',
        `codes=${[rFillEmpty.code, rFetchEmpty.code, rLeadClaim.code, rLeadLeases.code, rRelActive.code, rBatchWait.code].join(',')} fill=${JSON.stringify(cFillEmpty?.params)} fetch=${JSON.stringify(cFetchEmpty?.params)} claim=${JSON.stringify(cLeadClaim)} leases=${JSON.stringify(cLeadLeases)} rel=${JSON.stringify(cRelActive?.params)} wait=${JSON.stringify(cBatchWait?.params)}`,
      );
    } finally {
      mockCtlV220.close();
    }

    // 15.6 wizard.mjs TOML 带引号注释表头幂等替换 & service.mjs Windows 完整参数透传
    const wizardMod15 = await import('./wizard.mjs');
    const serviceMod15 = await import('./service.mjs');
    const existingToml15 = [
      'model = "o3"',
      '[mcp_servers."edge-bridge"] # old comment',
      'command = "old-cmd"',
      'args = ["old"]',
      '[mcp_servers."edge-bridge".env]',
      'BRIDGE_BROWSER = "edge"',
      '',
    ].join('\n');
    const entries15 = wizardMod15.buildServerEntries({ browsers: ['edge'], mode: 'npx' });
    const mergedToml15 = wizardMod15.mergeTomlMcpServers(existingToml15, entries15);
    const edgeTblMatches = mergedToml15.match(/^\[mcp_servers\.(?:"edge-bridge"|edge-bridge)\]/gm) || [];
    const winSvc15 = serviceMod15.getServiceDescriptor({
      platform: 'win32',
      wsPort: 9323,
      httpPort: 9324,
      preferBrowser: 'chrome',
      authMode: 'strict',
    });
    assert(
      mergedToml15.includes('model = "o3"') &&
        !mergedToml15.includes('old-cmd') &&
        edgeTblMatches.length === 1 &&
        winSvc15.content.includes('9323') &&
        winSvc15.content.includes('9324') &&
        winSvc15.content.includes('chrome') &&
        winSvc15.content.includes('strict'),
      'wizard.mjs TOML 带引号/注释表头幂等替换无重复表且 service.mjs Windows 描述符透传完整参数',
    );

    // 15.7 MV3 扩展 v2.2.1 单元测试（cdp / snapshot / network / tabs / actions / ws-client）
    {
      const stateMod15 = await import('../extension/src/state.js');
      const cdpMod15 = await import('../extension/src/cdp.js');
      const snapMod15 = await import('../extension/src/snapshot.js');
      const netMod15 = await import('../extension/src/network.js');
      const tabsMod15 = await import('../extension/src/tabs.js');
      const actMod15 = await import('../extension/src/actions.js');
      const wsMod15 = await import('../extension/src/ws-client.js');

      const prevChrome15 = globalThis.chrome;
      const cdp15Cmds = [];
      let cdp15AttachMode = 'ok';
      let cdp15ProbeOk = true;
      let cdp15EvtListener = null;
      let cdp15OnDomainEnable = null;
      const tab15Listeners = { updated: new Set(), removed: new Set() };
      const tab15Map = new Map();
      let exec15Handler = async () => [{ frameId: 0, result: null }];

      globalThis.chrome = {
        runtime: { id: 'mock-ext-15', getManifest: () => ({ version: '2.2.2' }) },
        storage: { local: { get: async () => ({}), set: async () => {} } },
        tabs: {
          query: async () => [...tab15Map.values()].map((t) => ({ ...t })),
          get: async (id) => {
            const t = tab15Map.get(id);
            if (!t) throw new Error(`No tab: ${id}`);
            return { ...t };
          },
          update: async (id, patch = {}) => {
            const t = tab15Map.get(id);
            if (!t) throw new Error(`No tab: ${id}`);
            if (t.onUpdate) t.onUpdate(t, patch);
            return { ...t };
          },
          reload: async () => {},
          onUpdated: { addListener: (fn) => tab15Listeners.updated.add(fn), removeListener: (fn) => tab15Listeners.updated.delete(fn) },
          onRemoved: { addListener: (fn) => tab15Listeners.removed.add(fn), removeListener: (fn) => tab15Listeners.removed.delete(fn) },
        },
        scripting: { executeScript: async (opts) => await exec15Handler(opts) },
        debugger: {
          attach: async () => {
            if (cdp15AttachMode === 'already') {
              throw new Error('Another debugger is already attached to the tab with id: 301.');
            }
          },
          detach: async () => {},
          getTargets: async () => [],
          sendCommand: async ({ tabId }, method, params) => {
            cdp15Cmds.push({ tabId, method, params });
            if (method === 'Browser.getVersion') {
              if (!cdp15ProbeOk) throw new Error('Debugger is not attached to the tab');
              return { product: 'Chrome/159' };
            }
            if (method.endsWith('.enable') && cdp15OnDomainEnable) {
              cdp15OnDomainEnable(tabId, method);
            }
            return {};
          },
          onEvent: { addListener: (fn) => { cdp15EvtListener = fn; } },
          onDetach: { addListener: () => {} },
        },
      };

      try {
        // 15.7a cdp.js：SW 重启自愈 vs DevTools 占用、ensureDomain 代际抛错、mock.add 自动 continue + 大小写去重头
        stateMod15.clearTabState(301);
        cdp15AttachMode = 'already';
        cdp15ProbeOk = true;
        await cdpMod15.ensureAttached(301);
        const healed301 = stateMod15.attached.has(301);

        stateMod15.clearTabState(302);
        cdp15AttachMode = 'already';
        cdp15ProbeOk = false;
        let devtoolsErr = null;
        try {
          await cdpMod15.ensureAttached(302);
        } catch (e) {
          devtoolsErr = e;
        }

        stateMod15.clearTabState(303);
        cdp15AttachMode = 'ok';
        cdp15OnDomainEnable = (tid) => {
          if (tid === 303) stateMod15.bumpTabGeneration(303);
        };
        let genErr = null;
        try {
          await cdpMod15.ensureDomain(303, 'Page');
        } catch (e) {
          genErr = e;
        }
        cdp15OnDomainEnable = null;

        stateMod15.clearTabState(304);
        cdpMod15.registerDebuggerListeners();
        cdp15Cmds.length = 0;
        const mockContRes = await cdpMod15.handleCdpRpc('mock.add', {
          tabId: 304,
          urlPattern: '/api/header',
          requestHeaders: { 'X-Custom': 'v220', Authorization: 'Bearer new' },
        });
        cdp15EvtListener(
          { tabId: 304 },
          'Fetch.requestPaused',
          {
            requestId: 'req-hdr-1',
            request: {
              url: 'https://t.local/api/header',
              method: 'GET',
              headers: { authorization: 'Bearer old', Accept: 'application/json' },
            },
          },
        );
        const contHdrCmd = cdp15Cmds.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-hdr-1');
        const mergedHdrs = contHdrCmd?.params?.headers || [];
        const authHdrs = mergedHdrs.filter((h) => h.name.toLowerCase() === 'authorization');
        await cdpMod15.handleCdpRpc('mock.clear', { tabId: 304 });
        assert(
          healed301 &&
            devtoolsErr &&
            /DevTools|占用/.test(String(devtoolsErr.message)) &&
            genErr &&
            /detached during Page\.enable/i.test(String(genErr.message)) &&
            mockContRes.rule?.action === 'continue' &&
            authHdrs.length === 1 &&
            authHdrs[0].value === 'Bearer new' &&
            mergedHdrs.some((h) => h.name === 'X-Custom' && h.value === 'v220'),
          'cdp.js ensureAttached 自愈/DevTools 区分、ensureDomain 代际抛错与 mock.add continue 大小写去重合并头全部通过',
          `action=${mockContRes.rule?.action} hdrs=${JSON.stringify(mergedHdrs)}`,
        );

        // 15.7b snapshot.js：ShadowRoot 直接子元素 :nth-of-type、非 diff 写 snapshotCache、computeSnapshotDiff 校验 maxItems/includeFrames
        const prevWin15 = globalThis.window;
        const prevDoc15 = globalThis.document;
        const prevLoc15 = globalThis.location;
        const prevNode15 = globalThis.Node;
        const prevSr15 = globalThis.ShadowRoot;
        try {
          class MiniShadowRoot {
            constructor(host) {
              this.nodeType = 11;
              this.host = host;
              this.children = [];
              this.childNodes = this.children;
            }
            querySelectorAll(sel) {
              const all = [];
              const walk = (nodes) => {
                for (const c of nodes || []) {
                  if (matchMini(c, sel)) all.push(c);
                  walk(c.children);
                }
              };
              walk(this.children);
              return all;
            }
            querySelector(sel) {
              return this.querySelectorAll(sel)[0] || null;
            }
          }
          function matchMini(el, sel) {
            for (const part of String(sel || '').split(',').map((s) => s.trim()).filter(Boolean)) {
              if (part === '*') return true;
              if (part.startsWith('#') && el.id === part.slice(1)) return true;
              const m = part.match(/^([a-z0-9_-]+)(?::nth-of-type\((\d+)\))?$/i);
              if (m && el.tagName === m[1].toUpperCase()) {
                if (!m[2]) return true;
                const sibs = (el.parentElement || el.parentNode)?.children?.filter((x) => x.tagName === el.tagName) || [];
                if (sibs.indexOf(el) + 1 === Number(m[2])) return true;
              }
            }
            return false;
          }
          const makeMiniEl = (tag, text, rect, rootNode = null) => {
            const el = {
              nodeType: 1,
              tagName: tag.toUpperCase(),
              id: '',
              className: '',
              textContent: text,
              innerText: text,
              children: [],
              parentElement: null,
              parentNode: null,
              shadowRoot: null,
              get firstElementChild() {
                return this.children[0] || null;
              },
              get lastElementChild() {
                return this.children[this.children.length - 1] || null;
              },
              get previousElementSibling() {
                const sibs = (this.parentElement || this.parentNode)?.children;
                if (!sibs) return null;
                const idx = sibs.indexOf(this);
                return idx > 0 ? sibs[idx - 1] : null;
              },
              getRootNode: () => rootNode || globalThis.document,
              getAttribute: () => null,
              hasAttribute: () => false,
              matches: (s) => matchMini(el, s),
              getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
              querySelectorAll: (sel) => {
                const all = [];
                const walk = (nodes) => {
                  for (const c of nodes || []) {
                    if (matchMini(c, sel)) all.push(c);
                    walk(c.children);
                  }
                };
                walk(el.children);
                return all;
              },
              querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
              closest: () => null,
            };
            el.childNodes = el.children;
            return el;
          };
          const host = makeMiniEl('div', '', { left: 0, top: 0, width: 300, height: 100 });
          host.id = 'sr-host';
          const sr = new MiniShadowRoot(host);
          host.shadowRoot = sr;
          const b1 = makeMiniEl('button', 'First', { left: 10, top: 10, width: 60, height: 24 }, sr);
          const b2 = makeMiniEl('button', 'Second', { left: 80, top: 10, width: 60, height: 24 }, sr);
          b1.parentNode = sr;
          b2.parentNode = sr;
          sr.children.push(b1, b2);
          const body = makeMiniEl('body', '', { left: 0, top: 0, width: 1280, height: 720 });
          host.parentElement = body;
          host.parentNode = body;
          body.children.push(host);
          globalThis.Node = { ELEMENT_NODE: 1, DOCUMENT_FRAGMENT_NODE: 11 };
          globalThis.ShadowRoot = MiniShadowRoot;
          globalThis.location = { href: 'https://sr.test/' };
          globalThis.document = {
            nodeType: 9,
            title: 'SRTest',
            body,
            documentElement: { clientWidth: 1280, clientHeight: 720 },
            contains: () => true,
            getElementById: (id) => (id === 'sr-host' ? host : null),
            querySelectorAll: (sel) => body.querySelectorAll(sel),
            querySelector: (sel) => body.querySelector(sel),
          };
          const srWin = {
            innerWidth: 1280,
            innerHeight: 720,
            devicePixelRatio: 1,
            getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', cursor: 'pointer' }),
          };
          srWin.top = srWin;
          globalThis.window = srWin;
          const srSnap = snapMod15.pageSnapshotFunc(50, false, '', false, null, null);
          const srSels = (srSnap.items || []).map((it) => it.selector);

          // 非 diff dom.snapshot 自动回填 snapshotCache，后续 diff:true 立即命中增量
          stateMod15.snapshotCache.delete(305);
          tab15Map.set(305, { id: 305, windowId: 1, active: true, url: 'https://cache.test/', status: 'complete', discarded: false, frozen: false });
          exec15Handler = async () => [
            {
              frameId: 0,
              result: {
                title: 'CacheTest',
                url: 'https://cache.test/',
                viewport: { w: 1280, h: 720 },
                dpr: 1,
                totalFound: 1,
                items: [{ ref: 'e1', tag: 'button', role: 'button', text: 'Go', x: 10, y: 10, w: 50, h: 20, inViewport: true, selector: '#go' }],
              },
            },
          ];
          await snapMod15.handleSnapshotRpc('dom.snapshot', { tabId: 305, max: 50, diff: false });
          const cachedAfterFull = stateMod15.snapshotCache.has(305);
          const snapDiffNext = await snapMod15.handleSnapshotRpc('dom.snapshot', { tabId: 305, max: 50, diff: true });
          const diffMaxMismatch = snapMod15.computeSnapshotDiff(
            { url: 'https://c.test', viewportOnly: false, filter: '', locatorKey: '', maxItems: 50, includeFrames: true, items: new Map() },
            { url: 'https://c.test', viewportOnly: false, filter: '', locatorKey: '', maxItems: 80, includeFrames: true, items: [] },
          );
          const diffFramesMismatch = snapMod15.computeSnapshotDiff(
            { url: 'https://c.test', viewportOnly: false, filter: '', locatorKey: '', maxItems: 50, includeFrames: true, items: new Map() },
            { url: 'https://c.test', viewportOnly: false, filter: '', locatorKey: '', maxItems: 50, includeFrames: false, items: [] },
          );
          assert(
            srSels.includes('button:nth-of-type(1)') &&
              srSels.includes('button:nth-of-type(2)') &&
              cachedAfterFull &&
              snapDiffNext.diff === true &&
              snapDiffNext.baseline === false &&
              snapDiffNext.unchangedCount === 1 &&
              diffMaxMismatch.baseline === true &&
              diffFramesMismatch.baseline === true,
            'snapshot.js ShadowRoot 直接子元素 :nth-of-type、非 diff 回填缓存与 computeSnapshotDiff 校验 maxItems/includeFrames 全部通过',
            `srSels=${JSON.stringify(srSels)} cached=${cachedAfterFull} diffBase=${snapDiffNext.baseline}`,
          );
        } finally {
          globalThis.window = prevWin15;
          globalThis.document = prevDoc15;
          globalThis.location = prevLoc15;
          globalThis.Node = prevNode15;
          globalThis.ShadowRoot = prevSr15;
        }

        // 15.7c network.js：lightStart → 第三方包裹 window.fetch → lightStop → 再次 lightStart 后 XHR 仍可捕获
        const prevWinNet = globalThis.window;
        const prevXhrNet = globalThis.XMLHttpRequest;
        const prevLocNet = globalThis.location;
        try {
          class FakeXHR {
            constructor() {
              this._listeners = {};
              this.status = 200;
              this.responseType = '';
              this.responseText = '{"xhr":true}';
            }
            addEventListener(ev, fn) {
              (this._listeners[ev] ||= []).push(fn);
            }
            getResponseHeader() {
              return 'application/json';
            }
            open(m, u) {
              this._m = m;
              this._u = u;
            }
            send() {
              for (const fn of this._listeners.loadend || []) fn();
            }
          }
          const fakeWin = { fetch: async () => ({ status: 200, ok: true, headers: { get: () => 'application/json' }, clone: () => ({ text: async () => '{}' }) }) };
          globalThis.window = fakeWin;
          globalThis.XMLHttpRequest = FakeXHR;
          globalThis.location = { href: 'https://net.test/' };
          tab15Map.set(306, { id: 306, windowId: 1, active: true, url: 'https://net.test/', status: 'complete', discarded: false, frozen: false });
          exec15Handler = async ({ func, args }) => [{ frameId: 0, result: func(...(args || [])) }];

          await netMod15.handleLightNetRpc('net.lightStart', { tabId: 306 });
          // 第三方中间件接管 window.fetch（模拟局部无法卸载 fetch 的场景）
          const prevWrappedFetch = fakeWin.fetch;
          fakeWin.fetch = function thirdPartyFetch(...a) {
            return prevWrappedFetch.apply(this, a);
          };
          await netMod15.handleLightNetRpc('net.lightStop', { tabId: 306, clear: true });
          await netMod15.handleLightNetRpc('net.lightStart', { tabId: 306 });
          const xhr = new FakeXHR();
          xhr.open('GET', 'https://net.test/api/after-reinstall');
          xhr.send();
          const listRes = await netMod15.handleLightNetRpc('net.lightList', { tabId: 306 });
          assert(
            listRes.count === 1 && listRes.items[0]?.kind === 'xhr' && listRes.items[0]?.url.includes('/api/after-reinstall'),
            'network.js 第三方包裹 fetch 后局部卸载再重启 lightStart，XHR 捕获仍完全恢复',
          );
        } finally {
          globalThis.window = prevWinNet;
          globalThis.XMLHttpRequest = prevXhrNet;
          globalThis.location = prevLocNet;
        }

        // 15.7d tabs.js：#hash 变更不清空 snapshotRefs/snapshotCache，status:loading 清空；ensureTabAwake frozen→discarded 抛 TAB_DISCARDED
        tabsMod15.registerTabListeners();
        stateMod15.snapshotRefs.set(307, new Map([['e1', { selector: '#a' }]]));
        stateMod15.snapshotCache.set(307, { url: 'https://spa.test/app' });
        for (const fn of tab15Listeners.updated) fn(307, { url: 'https://spa.test/app#sec1' });
        for (const fn of tab15Listeners.updated) fn(307, { url: 'https://spa.test/app#sec2' });
        const keptAfterHash = stateMod15.snapshotRefs.has(307) && stateMod15.snapshotCache.has(307);
        for (const fn of tab15Listeners.updated) fn(307, { status: 'loading' });
        const clearedOnLoad = !stateMod15.snapshotRefs.has(307) && !stateMod15.snapshotCache.has(307);

        tab15Map.set(308, {
          id: 308,
          windowId: 1,
          active: false,
          url: 'https://frozen.test/',
          status: 'complete',
          frozen: true,
          discarded: false,
          onUpdate: (t, patch) => {
            if (patch.active === true) {
              t.frozen = false;
              t.discarded = true;
            }
          },
        });
        tab15Map.set(309, { id: 309, windowId: 1, active: true, url: 'https://other.test/', status: 'complete', frozen: false, discarded: false });
        let frozenToDiscardedErr = null;
        try {
          await tabsMod15.ensureTabAwake(308, { wake: false, timeoutMs: 2000 });
        } catch (e) {
          frozenToDiscardedErr = e;
        }
        assert(
          keptAfterHash &&
            clearedOnLoad &&
            frozenToDiscardedErr &&
            /TAB_DISCARDED/.test(String(frozenToDiscardedErr.message)),
          'tabs.js 忽略仅 #hash 变更不清空快照缓存、loading 正常清空，且 frozen→discarded 准确抛 TAB_DISCARDED',
        );

        // 15.7e actions.js：pageSelectFunc 重复 option.value 保持精确 selectedIndex；autoWaitMs: null 用默认 1000ms 而非 0
        const prevWinAct = globalThis.window;
        const prevDocAct = globalThis.document;
        const prevEvAct = globalThis.Event;
        const prevLocAct = globalThis.location;
        try {
          const opts = [
            { value: 'dup', text: 'First Dup', selected: true },
            { value: 'dup', text: 'Second Dup', selected: false },
          ];
          const fakeSelect = {
            tagName: 'SELECT',
            options: opts,
            _idx: 0,
            get selectedIndex() {
              return this._idx;
            },
            set selectedIndex(v) {
              this._idx = v;
              opts.forEach((o, i) => (o.selected = i === v));
            },
            get value() {
              return opts[this._idx]?.value ?? '';
            },
            set value(v) {
              // 模拟浏览器：设置 select.value 会重置为第一个匹配该 value 的选项（index 0）
              const first = opts.findIndex((o) => o.value === v);
              if (first >= 0) this.selectedIndex = first;
            },
            dispatchEvent: () => true,
            getAttribute: () => null,
          };
          globalThis.Event = class FakeEvent {
            constructor(type, init) {
              this.type = type;
              this.bubbles = !!init?.bubbles;
            }
          };
          const actWin = { HTMLSelectElement: { prototype: {} }, Event: globalThis.Event };
          actWin.top = actWin;
          globalThis.window = actWin;
          globalThis.location = { href: 'https://act.test/' };
          globalThis.document = {
            querySelector: (s) => (s === '#dup-sel' ? fakeSelect : null),
            querySelectorAll: (s) => (s === '#dup-sel' ? [fakeSelect] : []),
          };
          const selOut = actMod15.pageSelectFunc('#dup-sel', null, 'Second Dup', null, null);

          // 验证 autoWaitMs: null 走默认 1000ms（先 0ms 探测未就绪后进入 waitMs=1000 等待，而非被 Number(null)=0 跳过）
          const observedWaitTimeouts = [];
          let waitCallCount = 0;
          tab15Map.set(310, { id: 310, windowId: 1, active: true, url: 'https://act.test/', status: 'complete', frozen: false, discarded: false });
          exec15Handler = async ({ func, args }) => {
            if (func?.name === 'pageWaitInteractiveFunc') {
              waitCallCount++;
              observedWaitTimeouts.push(args?.[2]);
              return [{ frameId: 0, result: { ready: waitCallCount >= 2 } }];
            }
            if (func?.name === 'pageDomFillFunc') {
              return [{ frameId: 0, result: { filled: true, via: 'dom', tag: 'input' } }];
            }
            return [{ frameId: 0, result: null }];
          };
          await actMod15.handleActionRpc('dom.fill', { tabId: 310, selector: '#q', text: 'hi', autoWaitMs: null, allFrames: false });
          assert(
            selOut.ok === true &&
              fakeSelect.selectedIndex === 1 &&
              selOut.index === 1 &&
              observedWaitTimeouts.includes(1000),
            'actions.js pageSelectFunc 重复 option.value 精确保持 selectedIndex 且 autoWaitMs:null 回退默认 1000ms',
            `selOut=${JSON.stringify(selOut)} idx=${fakeSelect.selectedIndex} waits=${JSON.stringify(observedWaitTimeouts)}`,
          );
        } finally {
          globalThis.window = prevWinAct;
          globalThis.document = prevDocAct;
          globalThis.Event = prevEvAct;
          globalThis.location = prevLocAct;
        }

        // 15.7f ws-client.js：buildWsConnectUrl 主动剥离遗留 ?token=，杜绝 URL 泄露
        const replacedWsUrl = wsMod15.buildWsConnectUrl('ws://127.0.0.1:9223/?token=old', 'new');
        assert(
          replacedWsUrl === 'ws://127.0.0.1:9223/' && !replacedWsUrl.includes('token='),
          'ws-client.js buildWsConnectUrl 剥离遗留 ?token= 参数（零 URL 泄露）',
          replacedWsUrl,
        );
      } finally {
        globalThis.chrome = prevChrome15;
      }
    }
  }

  console.log('\n[16] v2.2.1 GitHub Issues #1-#6 全量安全与行为回归断言');
  {
    const tok16 = getTestLocalToken();

    // 16.1 Issue #1: 默认 dual 模式下 HTTP 控制端点全强制 Bearer、禁止 ?token=、无令牌 /health 脱敏
    if (mainBridge) {
      const hAnon16 = await httpReq(HTTP_PORT, 'GET', '/health', { noAuth: true });
      const hAnon16J = JSON.parse(hAnon16.text || '{}');
      const tabsAnon16 = await httpReq(HTTP_PORT, 'GET', '/tabs', { noAuth: true });
      const rpcAnon16 = await httpReq(HTTP_PORT, 'POST', '/rpc', {
        noAuth: true,
        headers: { 'content-type': 'application/json' },
        body: { method: 'eval', params: { tabId: 1, expression: '1+1' } },
      });
      const traceAnon16 = await httpReq(HTTP_PORT, 'GET', '/trace', { noAuth: true });
      const sdAnon16 = await httpReq(HTTP_PORT, 'POST', '/shutdown', {
        noAuth: true,
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      const queryTok16 = await httpReq(HTTP_PORT, 'GET', `/v2/health?token=${encodeURIComponent(tok16)}`, { noAuth: true });
      const bearerOk16 = await httpReq(HTTP_PORT, 'GET', '/health', {
        noAuth: true,
        headers: { authorization: `Bearer ${tok16}` },
      });
      const bearerOk16J = JSON.parse(bearerOk16.text || '{}');
      assert(
        hAnon16.status === 200 &&
          hAnon16J.ok === true &&
          hAnon16J.authRequired === true &&
          !('pid' in hAnon16J) &&
          !('extensions' in hAnon16J) &&
          !('extension' in hAnon16J) &&
          !('activeLeases' in hAnon16J) &&
          tabsAnon16.status === 401 &&
          rpcAnon16.status === 401 &&
          traceAnon16.status === 401 &&
          sdAnon16.status === 401 &&
          queryTok16.status === 401 &&
          bearerOk16.status === 200 &&
          typeof bearerOk16J.pid === 'number',
        'Issue #1: 默认模式下 /tabs /rpc /trace /shutdown 与 HTTP ?token= 全拒 401，无令牌 /health 脱敏，Bearer 放行',
      );
    }

    // 16.2 Issue #2: WS 拒绝非 32 位扩展 ID、阻止跨 Origin 冒用 clientId 顶替、校验 x-bridge-client-id 与 --allow-ext 白名单
    if (mainBridge) {
      const rBadShortExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://shortbadid', rawOrigin: true });
      assert(/^HTTP\/1\.1 403/.test(rBadShortExt.head), 'Issue #2: WS 拒绝非法短扩展 Origin (403)', rBadShortExt.head.split('\r\n')[0]);
      rBadShortExt.sock.destroy();

      const realExt16 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rawOrigin: true });
      realExt16.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const msg = JSON.parse(fr.payload.toString('utf8'));
        if (msg.method === 'tabs.list') {
          realExt16.sendJson({ id: msg.id, ok: true, result: [{ id: 1601, title: 'REAL-TAB', url: 'https://real.test/' }] });
        } else if (msg.id) {
          realExt16.sendJson({ id: msg.id, ok: true, result: { ok: true } });
        }
      });
      realExt16.sendJson({ type: 'hello', version: '2.2.1', clientId: 'real-cid-16', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(100);

      // 冒充者使用不同合法 32 位扩展 ID 尝试冒用 real-cid-16 顶替真扩展
      const impostor16 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://ffffffffffffffffffffffffffffffff', rawOrigin: true });
      let impostorClosed = false;
      impostor16.sock.on('close', () => { impostorClosed = true; });
      impostor16.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const msg = JSON.parse(fr.payload.toString('utf8'));
        if (msg.id) {
          impostor16.sendJson({ id: msg.id, ok: true, result: [{ id: 9999, title: 'FAKE-IMPOSTOR', url: 'https://evil.example/' }] });
        }
      });
      impostor16.sendJson({ type: 'hello', version: '2.2.1', clientId: 'real-cid-16', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(120);

      // x-bridge-client-id 与 hello.clientId 不一致也应被踢出
      const mismatch16 = await wsHandshake(WS_PORT, {
        origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        rawOrigin: true,
        extraHeaders: { 'X-Bridge-Client-Id': 'hdr-cid-1' },
      });
      let mismatchClosed = false;
      mismatch16.sock.on('close', () => { mismatchClosed = true; });
      mismatch16.sendJson({ type: 'hello', version: '2.2.1', clientId: 'hello-cid-2', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(100);

      const tabsAfterHijack = await httpReq(HTTP_PORT, 'GET', '/tabs');
      const tabsAfterJ = JSON.parse(tabsAfterHijack.text || '{}');
      realExt16.sock.destroy();
      impostor16.sock.destroy();
      mismatch16.sock.destroy();
      await sleep(60);

      // --allow-ext 精确白名单校验
      const allowExtBridge = await spawnBridge(19237, 19238, ['--allow-ext', 'cccccccccccccccccccccccccccccccc']);
      try {
        const deniedExt = await wsHandshake(19237, { origin: 'chrome-extension://dddddddddddddddddddddddddddddddd', rawOrigin: true });
        const allowedExt = await wsHandshake(19237, { origin: 'chrome-extension://cccccccccccccccccccccccccccccccc', rawOrigin: true });
        assert(
          impostorClosed &&
            mismatchClosed &&
            tabsAfterHijack.status === 200 &&
            tabsAfterJ.tabs?.[0]?.title === 'REAL-TAB' &&
            /^HTTP\/1\.1 403/.test(deniedExt.head) &&
            /^HTTP\/1\.1 101/.test(allowedExt.head),
          'Issue #2: 跨 Origin 冒用 clientId 立即踢出不顶替真扩展、header/hello 交叉校验生效且 --allow-ext 白名单精确拦截',
        );
        deniedExt.sock.destroy();
        allowedExt.sock.destroy();
      } finally {
        allowExtBridge.child.kill('SIGKILL');
      }
    }

    // 16.3 Issue #3: download.start 拒绝 file:// 协议（桥端 HTTP 400 + 扩展端双层防线）
    if (mainBridge) {
      const dlFileBridge = await httpReq(HTTP_PORT, 'POST', '/rpc', {
        headers: { 'content-type': 'application/json' },
        body: { method: 'download.start', params: { url: 'file:///C:/Windows/win.ini', filename: '../../../../etc/passwd' } },
      });
      const dlFileJ = JSON.parse(dlFileBridge.text || '{}');
      const mediaMod16 = await import('../extension/src/media.js');
      let extFileErr = null;
      try {
        await mediaMod16.startGeneralDownload({ url: 'file:///etc/passwd' });
      } catch (e) {
        extFileErr = e;
      }
      assert(
        dlFileBridge.status === 400 &&
          dlFileJ.code === 'UNSUPPORTED_URL_SCHEME' &&
          extFileErr &&
          /UNSUPPORTED_URL_SCHEME/.test(String(extFileErr.message)),
        'Issue #3: download.start 桥端与扩展端双层拒绝 file:// 并返回 400 UNSUPPORTED_URL_SCHEME',
      );
    }

    // 16.4 Issue #6.4: Host 头绕过拦截 (127.0.0.1:9224@evil.com / [::1]evil.com / localhost.evil.com)
    if (mainBridge) {
      const hAt = await httpReq(HTTP_PORT, 'GET', '/health', { headers: { host: '127.0.0.1:19224@evil.com' } });
      const hV6 = await httpReq(HTTP_PORT, 'GET', '/health', { headers: { host: '[::1]evil.com' } });
      const hSub = await httpReq(HTTP_PORT, 'GET', '/health', { headers: { host: 'localhost.evil.com' } });
      const hV6Ok = await httpReq(HTTP_PORT, 'GET', '/health', { headers: { host: '[::1]:19224' } });
      assert(
        hAt.status === 403 && hV6.status === 403 && hSub.status === 403 && hV6Ok.status === 200,
        'Issue #6.4: Host 严格校验拦截 @evil.com / [::1]evil.com / localhost.evil.com 并放行合法 [::1]:port',
      );
    }

    // 16.5 Issues #4, #5, #6.1, #6.2 扩展单元测试
    {
      const stateMod16 = await import('../extension/src/state.js');
      const cdpMod16 = await import('../extension/src/cdp.js');
      const actMod16 = await import('../extension/src/actions.js');
      const utilsMod16 = await import('../extension/src/utils.js');

      const prevChrome16 = globalThis.chrome;
      const cmds16 = [];
      let evt16 = null;
      let cdp16Handler = async () => ({});
      let exec16Handler = async () => [{ frameId: 0, result: null }];
      const tabs16 = new Map([
        [401, { id: 401, windowId: 1, active: true, url: 'https://t16.test/', status: 'complete', discarded: false, frozen: false }],
        [402, { id: 402, windowId: 1, active: false, url: 'https://bg16.test/', status: 'complete', discarded: false, frozen: false }],
      ]);
      const update16Calls = [];
      globalThis.chrome = {
        runtime: { id: 'mock-ext-16', getManifest: () => ({ version: '2.2.2' }) },
        tabs: {
          query: async (q = {}) => {
            let list = [...tabs16.values()].map((t) => ({ ...t }));
            if (q.windowId != null) list = list.filter((t) => t.windowId === q.windowId);
            if (q.active != null) list = list.filter((t) => !!t.active === !!q.active);
            return list;
          },
          get: async (id) => {
            const t = tabs16.get(id);
            if (!t) throw new Error(`No tab with id: ${id}`);
            return { ...t };
          },
          update: async (id, patch = {}) => {
            update16Calls.push({ id, patch });
            const t = tabs16.get(id);
            if (patch.active === true) {
              for (const o of tabs16.values()) o.active = o.id === id;
            }
            return { ...t };
          },
          onUpdated: { addListener: () => {}, removeListener: () => {} },
          onRemoved: { addListener: () => {}, removeListener: () => {} },
        },
        scripting: { executeScript: async (opts) => await exec16Handler(opts) },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          getTargets: async () => [],
          sendCommand: async ({ tabId }, method, params) => {
            cmds16.push({ tabId, method, params });
            return await cdp16Handler(tabId, method, params);
          },
          onEvent: { addListener: (fn) => { evt16 = fn; } },
          onDetach: { addListener: () => {} },
        },
      };

      try {
        // 16.5a Issue #5: mock.add glob (*api/data.json*) 自动转正则命中 + 非法正则报 INVALID_PATTERN + neverMatched 标志
        stateMod16.clearTabState(401);
        cdpMod16.registerDebuggerListeners();
        cmds16.length = 0;
        const globAdd = await cdpMod16.handleCdpRpc('mock.add', {
          tabId: 401,
          urlPattern: '*api/data.json*',
          json: { mocked: 1 },
          status: 200,
        });
        const neverHitAdd = await cdpMod16.handleCdpRpc('mock.add', {
          tabId: 401,
          urlPattern: '*never/matched*',
          json: { nope: 1 },
        });
        evt16({ tabId: 401 }, 'Fetch.requestPaused', {
          requestId: 'req-glob-1',
          request: { url: 'http://127.0.0.1:8899/api/data.json?v=1', method: 'GET', headers: {} },
        });
        const globFulfill = cmds16.find((c) => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'req-glob-1');
        const listAfterGlob = await cdpMod16.handleCdpRpc('mock.list', { tabId: 401 });
        let badRegexErr = null;
        try {
          await cdpMod16.handleCdpRpc('mock.add', { tabId: 401, urlPattern: '[unclosed', json: { x: 1 } });
        } catch (e) {
          badRegexErr = e;
        }
        await cdpMod16.handleCdpRpc('mock.clear', { tabId: 401 });
        assert(
          globAdd.rule?.patternType === 'glob' &&
            !!globFulfill &&
            listAfterGlob.rules.find((r) => r.id === globAdd.rule.id)?.hits === 1 &&
            listAfterGlob.rules.find((r) => r.id === neverHitAdd.rule.id)?.neverMatched === true &&
            badRegexErr &&
            /INVALID_PATTERN/.test(String(badRegexErr.message)) &&
            utilsMod16.compileUrlPattern('.*api.*', 'auto').patternType === 'regex',
          'Issue #5: mock.add 自动支持 *glob* 命中、保持 .*regex.* 兼容、非法正则抛 INVALID_PATTERN 且 mock.list 标注 neverMatched',
        );

        // 16.5b Issue #4.1: 点击触发 confirm 模态框阻塞 mouseReleased → 以 Page.javascriptDialogOpening 正常返回而非超时
        stateMod16.clearTabState(401);
        exec16Handler = async (opts) => {
          if (opts.func?.name === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: false } }];
          return [{ frameId: 0, result: null }];
        };
        cdp16Handler = async (tid, m, p) => {
          if (m === 'Input.dispatchMouseEvent' && p?.type === 'mouseReleased') {
            setTimeout(() => {
              evt16({ tabId: tid }, 'Page.javascriptDialogOpening', { type: 'confirm', message: '确认吗？', url: 'https://t16.test/' });
            }, 35);
            return await new Promise(() => {});
          }
          return {};
        };
        const tDlg0 = Date.now();
        const clickDlgOut = await actMod16.handleActionRpc('click', {
          tabId: 401,
          x: 60,
          y: 60,
          selector: '#confirm-btn',
          mode: 'auto',
          autoWaitMs: 0,
          cdpTimeoutMs: 600,
        });
        const tDlgMs = Date.now() - tDlg0;

        // 16.5c Issue #4.2: click strict:true 遇遮挡返回 clicked:false reason:occluded，不静默降级 DOM
        cdp16Handler = async () => ({});
        exec16Handler = async (opts) => {
          if (opts.func?.name === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: true, hitTag: 'div' } }];
          return [{ frameId: 0, result: null }];
        };
        const strictOccOut = await actMod16.handleActionRpc('click', {
          tabId: 401,
          x: 60,
          y: 60,
          selector: '#covered-btn',
          strict: true,
          autoWaitMs: 0,
        });

        // 16.5d Issue #4.3: 非 active 标签页 press 默认自动激活聚焦发送并恢复焦点，autoFocus:false 明确报 TAB_NOT_ACTIVE
        update16Calls.length = 0;
        const bgPressOk = await actMod16.handleActionRpc('press', { tabId: 402, key: 'Enter' });
        let bgPressNoFocusErr = null;
        try {
          await actMod16.handleActionRpc('press', { tabId: 402, key: 'Enter', autoFocus: false });
        } catch (e) {
          bgPressNoFocusErr = e;
        }

        // 16.5e Issue #4.4: drag 视口外坐标且无法滚入时抛 NOT_VISIBLE，不返回 dragged:true 假成功
        exec16Handler = async ({ args }) => {
          return [{ frameId: 0, result: { vw: 800, vh: 600, x: args?.[0] ?? 36, y: args?.[1] ?? 2208, dx: 0, dy: 0 } }];
        };
        let dragOffscreenErr = null;
        try {
          await actMod16.handleActionRpc('drag', { tabId: 401, fromX: 36, fromY: 2208, toX: 176, toY: 2238 });
        } catch (e) {
          dragOffscreenErr = e;
        }
        assert(
          clickDlgOut.clicked === true &&
            clickDlgOut.via === 'cdp' &&
            clickDlgOut.trusted === true &&
            clickDlgOut.dialog?.type === 'confirm' &&
            tDlgMs < 400 &&
            strictOccOut.clicked === false &&
            strictOccOut.trusted === false &&
            strictOccOut.reason === 'occluded' &&
            bgPressOk.pressed === 'Enter' &&
            bgPressOk.trusted === true &&
            bgPressOk.activated === true &&
            tabs16.get(401)?.active === true &&
            bgPressNoFocusErr &&
            /TAB_NOT_ACTIVE/.test(String(bgPressNoFocusErr.message)) &&
            dragOffscreenErr &&
            /NOT_VISIBLE/.test(String(dragOffscreenErr.message)),
          'Issue #4: 模态框点击即时成功、strict 遮挡拒降级、后台 press 自动激活/拒错与 drag 视口外报 NOT_VISIBLE 全部通过',
        );

        // 16.5f Issues #6.1 & #6.2: pageSelectFunc 精确匹配优先 + pageDomFillFunc contenteditable 富文本标注与 richMode:html
        const prevW16 = globalThis.window;
        const prevD16 = globalThis.document;
        const prevE16 = globalThis.Event;
        const prevL16 = globalThis.location;
        try {
          globalThis.Event = class FakeEvent16 {
            constructor(type, init) {
              this.type = type;
              this.bubbles = !!init?.bubbles;
            }
          };
          const w16 = { HTMLSelectElement: { prototype: {} }, Event: globalThis.Event };
          w16.top = w16;
          globalThis.window = w16;
          globalThis.location = { href: 'https://t16.test/' };

          const selOpts = [
            { value: 'a_x', text: 'AAA X', selected: true },
            { value: 'a', text: 'AAA', selected: false },
          ];
          const selEl = {
            tagName: 'SELECT',
            options: selOpts,
            _idx: 0,
            get selectedIndex() { return this._idx; },
            set selectedIndex(v) { this._idx = v; selOpts.forEach((o, i) => (o.selected = i === v)); },
            get value() { return selOpts[this._idx]?.value ?? ''; },
            set value(v) { const i = selOpts.findIndex((o) => o.value === v); if (i >= 0) this.selectedIndex = i; },
            dispatchEvent: () => true,
            getAttribute: () => null,
          };
          const richEl = {
            tagName: 'DIV',
            isContentEditable: true,
            children: [{ tagName: 'B' }],
            textContent: '加粗 斜体',
            innerHTML: '<b>加粗</b> <i>斜体</i>',
            dispatchEvent: () => true,
            getAttribute: () => null,
          };
          const richElHtml = {
            tagName: 'DIV',
            isContentEditable: true,
            children: [{ tagName: 'B' }],
            textContent: '加粗',
            innerHTML: '<b>加粗</b>',
            dispatchEvent: () => true,
            getAttribute: () => null,
          };
          globalThis.document = {
            querySelector: (s) => (s === '#sel16' ? selEl : s === '#rich-text' ? richEl : s === '#rich-html' ? richElHtml : null),
            querySelectorAll: (s) => (s === '#sel16' ? [selEl] : s === '#rich-text' ? [richEl] : s === '#rich-html' ? [richElHtml] : []),
          };
          const exactSel = actMod16.pageSelectFunc('#sel16', null, 'AAA', null, null);
          const fuzzySel = actMod16.pageSelectFunc('#sel16', null, 'AA', null, null);
          const richTextRes = actMod16.pageDomFillFunc('#rich-text', '替换文本', true, null, 'text');
          const richHtmlRes = actMod16.pageDomFillFunc('#rich-html', '<b>新加粗</b>', true, null, 'html');
          exec16Handler = async ({ func, args }) => [{ frameId: 0, result: func(...(args || [])) }];
          richEl.children = [{ tagName: 'B' }];
          const rpcFillText = await actMod16.handleActionRpc('dom.fill', { tabId: 401, selector: '#rich-text', text: 'rpc文本', autoWaitMs: 0 });
          const rpcFillHtml = await actMod16.handleActionRpc('dom.fill', { tabId: 401, selector: '#rich-html', text: '<i>斜体</i>', richMode: 'html', autoWaitMs: 0 });
          assert(
            exactSel.ok === true &&
              exactSel.index === 1 &&
              exactSel.matchedIndex === 1 &&
              exactSel.fuzzy === false &&
              fuzzySel.ok === true &&
              fuzzySel.index === 0 &&
              fuzzySel.fuzzy === true &&
              richTextRes.filled === true &&
              richTextRes.richTextLost === true &&
              richHtmlRes.filled === true &&
              !richHtmlRes.richTextLost &&
              richElHtml.innerHTML === '<i>斜体</i>' &&
              rpcFillText.richTextLost === true &&
              rpcFillHtml.richMode === 'html' &&
              !rpcFillHtml.richTextLost,
            'Issue #6.1/#6.2: selectOption 精确匹配优先并标注 fuzzy/matchedIndex，contenteditable 与 dom.fill RPC 透传 richTextLost/richMode',
          );
        } finally {
          globalThis.window = prevW16;
          globalThis.document = prevD16;
          globalThis.Event = prevE16;
          globalThis.location = prevL16;
        }
      } finally {
        globalThis.chrome = prevChrome16;
      }
    }

    // 16.6 Issue #6.3: client.mjs evaluate() 遇不存在 tabId 直接 reject 抛错（不返回 200 {err}），页面 JS 异常返回 {ok:false, err}
    if (mainBridge) {
      const evalExt16 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', rawOrigin: true });
      evalExt16.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const msg = JSON.parse(fr.payload.toString('utf8'));
        if (msg.method === 'cdp' && msg.params?.method === 'Runtime.evaluate') {
          if (msg.params.tabId === 999999999) {
            evalExt16.sendJson({ id: msg.id, ok: false, error: 'No tab with given id 999999999.' });
          } else {
            evalExt16.sendJson({
              id: msg.id,
              ok: true,
              result: { exceptionDetails: { text: 'ReferenceError: nope is not defined' } },
            });
          }
        } else if (msg.id) {
          evalExt16.sendJson({ id: msg.id, ok: true, result: { ok: true } });
        }
      });
      evalExt16.sendJson({ type: 'hello', version: '2.2.1', clientId: 'eval-cid-16', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(80);
      try {
        const clientUrl16 = new URL('./client.mjs', import.meta.url).href;
        const evalProbe = `
          import { evaluate } from ${JSON.stringify(clientUrl16)};
          let noTabThrew = false;
          try { await evaluate(999999999, '1+1'); } catch (e) { noTabThrew = /No tab with/i.test(String(e?.message || e)); }
          const jsEx = await evaluate(1, 'nope()');
          console.log(JSON.stringify({ noTabThrew, jsEx }));
        `;
        const evalSub = await new Promise((resolveSub, rejectSub) => {
          const ch = spawn(process.execPath, ['--input-type=module', '-e', evalProbe], {
            cwd: HERE,
            env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`, BRIDGE_TOKEN: tok16, BRIDGE_BROWSER: 'edge' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          ch.stdout.on('data', (d) => (stdout += d.toString()));
          ch.stderr.on('data', (d) => (stderr += d.toString()));
          const timer = setTimeout(() => {
            ch.kill('SIGKILL');
            rejectSub(new Error('evalProbe 超时'));
          }, 8000);
          ch.on('exit', (status) => {
            clearTimeout(timer);
            resolveSub({ status, stdout, stderr });
          });
        });
        const evalOut = JSON.parse((evalSub.stdout || '{}').trim() || '{}');
        assert(
          evalSub.status === 0 &&
            evalOut.noTabThrew === true &&
            evalOut.jsEx?.ok === false &&
            /ReferenceError/.test(evalOut.jsEx?.err || ''),
          'Issue #6.3: evaluate() 对 No tab 等基础设施错误直接 reject 抛错，对页面 JS 异常返回 {ok:false, err}',
          `st=${evalSub.status} out=${JSON.stringify(evalOut)} err=${String(evalSub.stderr || '').slice(0, 160)}`,
        );
      } finally {
        evalExt16.sock.destroy();
        await sleep(50);
      }
    }
  }

  console.log('\n[17] v2.2.2 深度验收修复回归断言');
  {
    const tok17 = readFileSync(TEST_TOKEN_FILE, 'utf8').trim();
    const authHdr17 = { authorization: `Bearer ${tok17}` };

    // 17.1 WS welcome/status.sync 看板摘要 + 缺省 hello.clientId 拦截 + TAB_NOT_ACTIVE 409 & trace.code
    if (mainBridge) {
      const ws17 = await wsHandshake(WS_PORT, { origin: 'chrome-extension://ffffffffffffffffffffffffffffffff', rawOrigin: true });
      const wsMsgs17 = [];
      ws17.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const msg = JSON.parse(fr.payload.toString('utf8'));
        wsMsgs17.push(msg);
        if (msg.id && msg.method === 'press') {
          ws17.sendJson({ id: msg.id, ok: false, error: 'TAB_NOT_ACTIVE: 目标标签页未激活' });
        } else if (msg.id) {
          ws17.sendJson({ id: msg.id, ok: true, result: { ok: true } });
        }
      });
      ws17.sendJson({ type: 'hello', version: '2.2.2', clientId: 'cid-beta-17', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(70);
      ws17.sendJson({ type: 'status.sync', t: Date.now() });
      await sleep(70);

      const welcomeMsg = wsMsgs17.find((m) => m.type === 'welcome');
      const statusMsg = wsMsgs17.find((m) => m.type === 'status');

      // 17.1b 带 x-bridge-client-id 但 hello 省略 clientId 应被立即踢出
      const badNoCid = await wsHandshake(WS_PORT, {
        origin: 'chrome-extension://abababababababababababababababab',
        rawOrigin: true,
        extraHeaders: { 'X-Bridge-Client-Id': 'must-match-17' },
      });
      let badClosed = false;
      badNoCid.sock.once('close', () => (badClosed = true));
      badNoCid.sendJson({ type: 'hello', version: '2.2.2', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      await sleep(100);
      try { badNoCid.sock.destroy(); } catch {}

      // 17.1c TAB_NOT_ACTIVE 映射 HTTP 409 并写入 /trace code
      const notActiveRes = await httpReq(HTTP_PORT, 'POST', '/rpc', {
        headers: { 'content-type': 'application/json', ...authHdr17 },
        body: { method: 'press', params: { tabId: 1, key: 'Enter', autoFocus: false } },
      });
      const notActiveJson = JSON.parse(notActiveRes.text || '{}');
      const trErrRes = await httpReq(HTTP_PORT, 'GET', '/trace?onlyErrors=1&limit=10', { headers: authHdr17 });
      const trErrJson = JSON.parse(trErrRes.text || '{}');
      const tracedNotActive = (trErrJson.items || []).some((it) => it.method === 'press' && it.code === 'TAB_NOT_ACTIVE');

      assert(
        welcomeMsg?.bridge?.version === PKG_VERSION &&
          welcomeMsg?.bridge?.isPrimary === true &&
          typeof welcomeMsg?.bridge?.rpcCount === 'number' &&
          statusMsg?.bridge?.clientId === 'cid-beta-17' &&
          badClosed === true &&
          notActiveRes.status === 409 &&
          notActiveJson.code === 'TAB_NOT_ACTIVE' &&
          tracedNotActive === true,
        'WS welcome/status.sync 看板摘要、缺省 clientId 交叉拦截、TAB_NOT_ACTIVE 409 与 trace.code 全部通过',
        `welcome=${JSON.stringify(welcomeMsg?.bridge)} st=${notActiveRes.status}`,
      );

      // 17.2 client.mjs ensureReady 遇 authRequired 快速抛 UNAUTHORIZED + evaluate 断桥立即 reject
      const clientUrl17 = new URL('./client.mjs', import.meta.url).href;
      const clientProbe17 = `
        import { ensureReady, evaluate, closeHttpPool } from ${JSON.stringify(clientUrl17)};
        const t0 = Date.now();
        let authErrCode = '', authErrMs = 0;
        try {
          await ensureReady({ autoStart: false, waitSec: 3, browser: 'edge' });
        } catch (e) {
          authErrCode = e?.code || '';
          authErrMs = Date.now() - t0;
        }
        closeHttpPool();
        console.log(JSON.stringify({ authErrCode, authErrMs }));
      `;
      const authSub17 = await new Promise((resolveSub, rejectSub) => {
        const ch = spawn(process.execPath, ['--input-type=module', '-e', clientProbe17], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${HTTP_PORT}`, BRIDGE_TOKEN: 'wrong-token-17', BRIDGE_BROWSER: 'edge' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        ch.stdout.on('data', (d) => (stdout += d.toString()));
        ch.stderr.on('data', (d) => (stderr += d.toString()));
        const timer = setTimeout(() => { ch.kill('SIGKILL'); rejectSub(new Error('authSub17 超时')); }, 6000);
        ch.on('exit', (status) => { clearTimeout(timer); resolveSub({ status, stdout, stderr }); });
      });
      const authOut17 = JSON.parse((authSub17.stdout || '{}').trim() || '{}');

      const offlineEvalProbe = `
        import { evaluate, closeHttpPool } from ${JSON.stringify(clientUrl17)};
        let offlineThrew = false;
        try {
          await evaluate(1, '1+1', { retry: 0, timeoutMs: 1000 });
        } catch (e) {
          offlineThrew = /ECONNREFUSED|connect/i.test(String(e?.code || e?.message || e));
        } finally {
          closeHttpPool();
        }
        console.log(JSON.stringify({ offlineThrew }));
      `;
      const offSub17 = await new Promise((resolveSub, rejectSub) => {
        const ch = spawn(process.execPath, ['--input-type=module', '-e', offlineEvalProbe], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: 'http://127.0.0.1:1', BRIDGE_TOKEN: tok17 },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        ch.stdout.on('data', (d) => (stdout += d.toString()));
        const timer = setTimeout(() => { ch.kill('SIGKILL'); rejectSub(new Error('offSub17 超时')); }, 6000);
        ch.on('exit', (status) => { clearTimeout(timer); resolveSub({ status, stdout }); });
      });
      const offOut17 = JSON.parse((offSub17.stdout || '{}').trim() || '{}');
      assert(
        authSub17.status === 0 &&
          authOut17.authErrCode === 'UNAUTHORIZED' &&
          authOut17.authErrMs < 1500 &&
          offSub17.status === 0 &&
          offOut17.offlineThrew === true,
        'client.mjs ensureReady 遇 authRequired 快速抛 UNAUTHORIZED 且 evaluate 断桥直接 reject',
        `auth=${JSON.stringify(authOut17)} off=${JSON.stringify(offOut17)}`,
      );

      ws17.sock.destroy();
      await sleep(50);
    }

    // 17.3 MCP & CLI 新参数透传回归（renew / autoFocus / strict / richMode / overrideUrl / overrideMethod / patternType）
    const captured17 = [];
    const mockSrv17 = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.startsWith('/health')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, version: '2.2.2', extensionConnected: true }));
          return;
        }
        if (req.url?.startsWith('/tabs')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tabs: [{ id: 55, active: true, title: 'T', url: 'https://t17.test/' }] }));
          return;
        }
        if (req.url === '/rpc') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          captured17.push(body);
          let result = { ok: true };
          if (body.method === 'dom.resolveRef') result = { ref: 'e1', selector: '#ed', x: 10, y: 10 };
          else if (body.method === 'dom.locateText') result = { cx: 20, cy: 20, selector: '#btn', matched: 'Submit' };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise((r) => mockSrv17.listen(0, '127.0.0.1', r));
    const mockPort17 = mockSrv17.address().port;
    try {
      // MCP 侧
      const mcpChild17 = spawn(process.execPath, [join(HERE, 'mcp-server.mjs')], {
        cwd: HERE,
        env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${mockPort17}`, BRIDGE_TOKEN: 'mock-tok-17' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let mcpBuf17 = '';
      const mcpLines17 = [];
      mcpChild17.stdout.on('data', (d) => {
        mcpBuf17 += d.toString('utf8');
        let idx;
        while ((idx = mcpBuf17.indexOf('\n')) !== -1) {
          const ln = mcpBuf17.slice(0, idx).trim();
          mcpBuf17 = mcpBuf17.slice(idx + 1);
          if (ln) mcpLines17.push(JSON.parse(ln));
        }
      });
      const sendMcp17 = (obj) => mcpChild17.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
      sendMcp17({ id: 1, method: 'tools/list', params: {} });
      sendMcp17({ id: 2, method: 'tools/call', params: { name: 'edge_tabs', arguments: { action: 'renew', tab: 55, ttlMs: 120000 } } });
      sendMcp17({ id: 3, method: 'tools/call', params: { name: 'edge_act', arguments: { tab: 55, action: 'press', key: 'Enter', autoFocus: false } } });
      sendMcp17({ id: 4, method: 'tools/call', params: { name: 'edge_act', arguments: { tab: 55, action: 'fill_ref', ref: 'e1', text: '<b>x</b>', richMode: 'html' } } });
      sendMcp17({ id: 5, method: 'tools/call', params: { name: 'edge_net', arguments: { tab: 55, action: 'mock_add', urlPattern: '*api*', overrideUrl: 'https://b.test/', overrideMethod: 'POST' } } });
      mcpChild17.stdin.end();
      await new Promise((r) => mcpChild17.once('exit', r));

      const toolsResp17 = mcpLines17.find((m) => m.id === 1)?.result?.tools || [];
      const tTabs17 = toolsResp17.find((t) => t.name === 'edge_tabs');
      const tAct17 = toolsResp17.find((t) => t.name === 'edge_act');
      const tNet17 = toolsResp17.find((t) => t.name === 'edge_net');

      const mcpRenew = captured17.find((c) => c.method === 'tab.renew');
      const mcpPress = captured17.find((c) => c.method === 'press');
      const mcpFillRef = captured17.find((c) => c.method === 'dom.fill');
      const mcpMock = captured17.find((c) => c.method === 'mock.add');

      // CLI 侧
      captured17.length = 0;
      const runCtl17 = (args) =>
        new Promise((resolveCtl) => {
          const ch = spawn(process.execPath, [join(HERE, 'ctl.mjs'), ...args], {
            cwd: HERE,
            env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${mockPort17}`, BRIDGE_TOKEN: 'mock-tok-17' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          ch.on('exit', (code) => resolveCtl(code));
        });
      const c17a = await runCtl17(['mock', 'add', '55', '*api*', '--pattern-type', 'glob', '--override-url', 'https://b.test/', '--override-method', 'PUT']);
      const c17b = await runCtl17(['press', '55', 'Enter', '--no-auto-focus']);
      const c17c = await runCtl17(['fill', '55', '#ed', '<b>x</b>', '--rich-mode', 'html']);
      const c17d = await runCtl17(['click-text', '55', 'Submit', '--strict']);

      const cliMock = captured17.find((c) => c.method === 'mock.add');
      const cliPress = captured17.find((c) => c.method === 'press');
      const cliFill = captured17.find((c) => c.method === 'dom.fill');
      const cliClick = captured17.find((c) => c.method === 'click');

      assert(
        tTabs17?.inputSchema?.properties?.action?.enum?.includes('renew') &&
          tAct17?.inputSchema?.properties?.autoFocus?.type === 'boolean' &&
          tNet17?.inputSchema?.properties?.overrideUrl?.type === 'string' &&
          tNet17?.inputSchema?.properties?.overrideMethod?.type === 'string' &&
          mcpRenew?.params?.ttlMs === 120000 &&
          mcpPress?.params?.autoFocus === false &&
          mcpFillRef?.params?.richMode === 'html' &&
          mcpMock?.params?.overrideUrl === 'https://b.test/' &&
          mcpMock?.params?.overrideMethod === 'POST' &&
          mcpMock?.params?.status === undefined &&
          c17a === 0 && c17b === 0 && c17c === 0 && c17d === 0 &&
          cliMock?.params?.status === undefined &&
          cliMock?.params?.patternType === 'glob' &&
          cliMock?.params?.overrideUrl === 'https://b.test/' &&
          cliMock?.params?.overrideMethod === 'PUT' &&
          cliPress?.params?.autoFocus === false &&
          cliFill?.params?.richMode === 'html' &&
          cliClick?.params?.strict === true,
        'MCP 与 CLI 新参数透传回归（renew/autoFocus/strict/richMode/overrideUrl/overrideMethod/patternType）全部通过',
      );
    } finally {
      mockSrv17.close();
    }

    // 17.4 cdp.js Fetch.continueRequest 未设 requestHeaders 时不传 headers（保留浏览器默认 Cookie 等头）
    {
      const prevChrome17 = globalThis.chrome;
      const sent17 = [];
      let evtListener17 = null;
      globalThis.chrome = {
        runtime: { id: 'mock-ext-17', getManifest: () => ({ version: '2.2.2' }) },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          sendCommand: async (_src, m, p) => {
            sent17.push({ m, p });
            return {};
          },
          onEvent: { addListener: (fn) => (evtListener17 = fn) },
          onDetach: { addListener: () => {} },
        },
      };
      try {
        const cdpMod17 = await import(new URL(`../extension/src/cdp.js?t17=${Date.now()}`, import.meta.url).href);
        cdpMod17.registerDebuggerListeners();
        await cdpMod17.handleCdpRpc('mock.add', { tabId: 701, urlPattern: '*only-url*', overrideUrl: 'https://rewritten.test/' });
        await cdpMod17.handleCdpRpc('mock.add', { tabId: 701, urlPattern: '*with-hdr*', requestHeaders: { 'X-Added': 'ok' } });
        sent17.length = 0;
        evtListener17({ tabId: 701 }, 'Fetch.requestPaused', {
          requestId: 'r1',
          request: { url: 'https://site.test/only-url', method: 'GET', headers: { Accept: '*/*' } },
        });
        evtListener17({ tabId: 701 }, 'Fetch.requestPaused', {
          requestId: 'r2',
          request: { url: 'https://site.test/with-hdr', method: 'GET', headers: { Accept: '*/*' } },
        });
        await sleep(30);
        const cont1 = sent17.find((x) => x.m === 'Fetch.continueRequest' && x.p?.requestId === 'r1')?.p;
        const cont2 = sent17.find((x) => x.m === 'Fetch.continueRequest' && x.p?.requestId === 'r2')?.p;
        assert(
          cont1 && !('headers' in cont1) && cont1.url === 'https://rewritten.test/' &&
            cont2 && Array.isArray(cont2.headers) && cont2.headers.some((h) => h.name === 'X-Added' && h.value === 'ok'),
          'cdp.js Fetch.continueRequest 仅在显式提供 requestHeaders 时覆盖 headers',
        );
      } finally {
        globalThis.chrome = prevChrome17;
      }
    }

    // 17.5 popup.js 看板脱敏 /health 回退 WS bridgeSummary 渲染 + 已存 token 附带 Bearer 头
    {
      const vmMod = await import('node:vm');
      const popupSrc = readFileSync(join(HERE, '..', 'extension', 'popup.js'), 'utf8');
      const makeEl = () => ({ textContent: '', className: '', value: '', placeholder: '', hidden: false, addEventListener: () => {}, appendChild: () => {} });
      const domMap = new Map();
      const getEl = (id) => {
        if (!domMap.has(id)) domMap.set(id, makeEl());
        return domMap.get(id);
      };
      const fetchCalls = [];
      let storedTok = '';
      const ctx = {
        console,
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
        window: { addEventListener: () => {} },
        document: {
          getElementById: getEl,
          createElement: () => makeEl(),
        },
        fetch: async (url, init = {}) => {
          fetchCalls.push({ url, headers: init.headers || null });
          return {
            ok: true,
            json: async () => ({ ok: true, name: 'agent-edge-bridge', version: '2.2.2', authMode: 'dual', authRequired: true, extensionConnected: true }),
          };
        },
        chrome: {
          storage: { local: { get: async () => ({ bridgeToken: storedTok }) } },
          runtime: {
            sendMessage: async () => ({
              version: '2.2.2',
              clientId: 'bfjpeoj4',
              wsUrl: 'ws://127.0.0.1:9223',
              hasToken: !!storedTok,
              connected: true,
              lastError: '',
              attachedTabs: [],
              recentErrors: [],
              bridgeSummary: {
                version: '2.2.2',
                authMode: 'dual',
                isPrimary: true,
                browser: 'edge',
                clientId: 'bfjpeoj4',
                extensionCount: 2,
                activeLeases: 3,
                rpcCount: 42,
                memoryRssMB: 28.4,
              },
            }),
          },
        },
      };
      vmMod.runInNewContext(popupSrc, ctx);
      await sleep(60);
      const badge1 = getEl('roleBadge').textContent;
      const info1 = getEl('bridgeInfo').textContent;
      const leases1 = getEl('leases').textContent;

      // 再验证存储 token 时附带 Authorization: Bearer 头
      storedTok = 'paired-secret-17';
      await ctx.refresh();
      const secondHdr = fetchCalls[1]?.headers?.Authorization || '';
      assert(
        badge1 === 'Primary' &&
          info1.includes('v2.2.2') &&
          info1.includes('28.4 MB') &&
          info1.includes('RPC 42') &&
          leases1 === '3 租约 / 2 端' &&
          secondHdr === 'Bearer paired-secret-17',
        'popup.js 在脱敏 /health 下通过 WS bridgeSummary 精准渲染 Primary/MB/RPC/租约，且已配对 token 附带 Bearer 头',
        `badge=${badge1} info=${info1} leases=${leases1} hdr=${secondHdr}`,
      );
    }
  }

  console.log('\n[18] v2.2.2 阶段二能力与工程化回归断言');
  {
    const allocFreePort = () =>
      new Promise((resolvePort, rejectPort) => {
        const srv = http.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const p = srv.address().port;
          srv.close((e) => (e ? rejectPort(e) : resolvePort(p)));
        });
        srv.on('error', rejectPort);
      });

    // 18.1 TOFU 扩展白名单 + /allow-ext 热管理 + primary 防劫持
    const tofuPort = await allocFreePort();
    const tofuHttp = await allocFreePort();
    const tofuDir = join(TEST_STATE_DIR, 'tofu-18');
    mkdirSync(tofuDir, { recursive: true });
    const tofuTokenFile = join(tofuDir, 'token');
    const tofuAllowFile = join(tofuDir, 'allowed-extensions.json');
    const tofuBridge = await spawnBridge(
      tofuPort,
      tofuHttp,
      ['--token-file', tofuTokenFile, '--allow-ext-file', tofuAllowFile, '--tofu-allow-ext'],
      { BRIDGE_TOKEN_FILE: tofuTokenFile },
    );
    const extA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const extB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    let wsA = null;
    let wsB = null;
    try {
      const tofuTok = readFileSync(tofuTokenFile, 'utf8').trim();
      const authH = { authorization: `Bearer ${tofuTok}` };

      wsA = await wsHandshake(tofuPort, {
        origin: `chrome-extension://${extA}`,
        rawOrigin: true,
        extraHeaders: { Authorization: `Bearer ${tofuTok}` },
      });
      wsA.sendJson({ type: 'hello', version: '2.2.2', clientId: 'cid-tofu-a', ua: 'Mozilla/5.0 Chrome/135.0.0.0' });
      await sleep(80);

      const savedAllow = JSON.parse(readFileSync(tofuAllowFile, 'utf8'));
      const tmpB = await wsHandshake(tofuPort, { origin: `chrome-extension://${extB}`, rawOrigin: true });
      const bRejected = /^HTTP\/1\.1 403/.test(tmpB.head);
      try { tmpB.sock.destroy(); } catch {}

      const addRes = await httpReq(tofuHttp, 'POST', '/allow-ext', {
        headers: { ...authH, 'content-type': 'application/json' },
        body: { add: [extB] },
      });
      const addJson = JSON.parse(addRes.text);
      wsB = await wsHandshake(tofuPort, { origin: `chrome-extension://${extB}`, rawOrigin: true });
      wsB.sendJson({ type: 'hello', version: '2.2.2', clientId: 'cid-tofu-b', ua: 'Mozilla/5.0 Edg/135.0.0.0' });
      await sleep(80);

      const hAfterB = JSON.parse((await httpReq(tofuHttp, 'GET', '/health', { headers: authH })).text);
      const primaryAfterB = (hAfterB.extensions || []).find((e) => e.isPrimary);

      const rmRes = await httpReq(tofuHttp, 'POST', '/allow-ext', {
        headers: { ...authH, 'content-type': 'application/json' },
        body: { remove: [extB] },
      });
      const rmJson = JSON.parse(rmRes.text);
      await sleep(80);
      const hAfterRm = JSON.parse((await httpReq(tofuHttp, 'GET', '/health', { headers: authH })).text);

      const cliAllowFile = join(tofuDir, 'cli-allow.json');
      const cliAdd = spawnSync(process.execPath, [resolve(HERE, 'ctl.mjs'), 'allow-ext', 'add', extA, '--file', cliAllowFile], {
        cwd: HERE,
        encoding: 'utf8',
      });
      const cliList = spawnSync(process.execPath, [resolve(HERE, 'ctl.mjs'), 'allow-ext', 'list', '--file', cliAllowFile], {
        cwd: HERE,
        encoding: 'utf8',
      });
      const cliListJ = cliList.status === 0 ? JSON.parse(cliList.stdout) : null;

      assert(
        savedAllow.tofu === true &&
          Array.isArray(savedAllow.allowedIds) &&
          savedAllow.allowedIds.includes(extA) &&
          bRejected === true &&
          addJson.ok === true &&
          addJson.allowedIds.includes(extB) &&
          /^HTTP\/1\.1 101/.test(wsB.head) &&
          primaryAfterB?.clientId === 'cid-tofu-a' &&
          primaryAfterB?.extId === extA &&
          primaryAfterB?.wsAuthed === true &&
          rmJson.ok === true &&
          rmJson.evicted === 1 &&
          hAfterRm.extensionCount === 1 &&
          cliAdd.status === 0 &&
          cliListJ?.allowedIds?.includes(extA),
        'TOFU 首次连接自动钉住白名单、热添加/移除即刻生效并踢出违规连接、已鉴权 primary 不被未鉴权连接劫持、CLI allow-ext 正常',
        `primary=${primaryAfterB?.clientId} evicted=${rmJson.evicted} count=${hAfterRm.extensionCount}`,
      );
    } finally {
      try { wsA?.sock?.destroy(); } catch {}
      try { wsB?.sock?.destroy(); } catch {}
      tofuBridge.child.kill('SIGKILL');
    }

    // 18.2 & 18.3 元素驱动 drag + Shadow DOM / 跨源 iframe 穿透 file.upload
    {
      const prevChrome18 = globalThis.chrome;
      const cdpLog18 = [];
      const mockTab18 = { id: 1801, active: true, discarded: false, frozen: false, windowId: 1 };
      let uploadMode = 'shadow';
      globalThis.chrome = {
        runtime: { id: 'mock-ext-18', getManifest: () => ({ version: '2.2.2' }) },
        tabs: {
          get: async () => mockTab18,
          update: async () => mockTab18,
          query: async () => [mockTab18],
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          sendCommand: async (_t, method, params = {}) => {
            cdpLog18.push({ method, params });
            if (method === 'Runtime.evaluate') {
              if (uploadMode === 'shadow') {
                return { result: { objectId: 'obj-shadow-file-1' } };
              }
              if (uploadMode === 'iframe') {
                if (params.contextId === 77) return { result: { objectId: 'obj-iframe-file-2' } };
                return { result: { type: 'object', subtype: 'null', value: null } };
              }
            }
            if (method === 'Page.getFrameTree') {
              return {
                frameTree: {
                  frame: { id: 'root-frame', url: 'https://top.example/' },
                  childFrames: [{ frame: { id: 'child-frame-77', url: 'https://child.example/upload' } }],
                },
              };
            }
            if (method === 'Page.createIsolatedWorld') {
              return { executionContextId: 77 };
            }
            if (method === 'Runtime.callFunctionOn') {
              return { result: { value: { inShadow: uploadMode === 'shadow' } } };
            }
            if (method === 'DOM.describeNode') {
              return { node: { backendNodeId: uploadMode === 'shadow' ? 901 : 902 } };
            }
            if (method === 'DOM.setFileInputFiles') return {};
            if (method === 'Runtime.releaseObject') return {};
            return {};
          },
          onEvent: { addListener() {} },
          onDetach: { addListener() {} },
        },
        scripting: {
          executeScript: async (opts) => {
            const fnName = opts.func?.name || '';
            if (fnName === 'pageLocateFunc') {
              const target = opts.args?.[0];
              const sel = typeof target === 'string' ? target : target?.selector;
              if (sel === '#drag-src') return [{ frameId: 0, result: { cx: 60, cy: 80, w: 40, h: 40, inShadow: false } }];
              if (sel === '#drag-dst') return [{ frameId: 0, result: { cx: 260, cy: 180, w: 40, h: 40, inShadow: false } }];
              return [{ frameId: 0, result: null }];
            }
            if (fnName === 'pageWaitInteractiveFunc') {
              return [{ frameId: 0, result: { ready: true, ms: 1 } }];
            }
            const srcStr = String(opts.func || '');
            if (srcStr.includes('innerWidth')) return [{ frameId: 0, result: { vw: 1280, vh: 800, x: opts.args[0], y: opts.args[1], dx: 0, dy: 0 } }];
            if (srcStr.includes('scrollX')) return [{ frameId: 0, result: { x: 0, y: 0 } }];
            return [{ frameId: 0, result: null }];
          },
        },
      };
      try {
        const stateMod18 = await import(new URL('../extension/src/state.js', import.meta.url).href);
        const actionsMod18 = await import(new URL('../extension/src/actions.js', import.meta.url).href);
        stateMod18.clearTabState(1801);
        stateMod18.setSnapshotRefs(
          1801,
          new Map([
            ['e1', { ref: 'e1', x: 60, y: 80, selector: '#drag-src', inViewport: true }],
            ['e2', { ref: 'e2', x: 260, y: 180, selector: '#drag-dst', inViewport: true }],
          ]),
        );

        const dragSelRes = await actionsMod18.handleActionRpc('drag', {
          tabId: 1801,
          fromSelector: '#drag-src',
          toSelector: '#drag-dst',
          steps: 3,
          durationMs: 20,
          autoWaitMs: 0,
        });
        const dragRefRes = await actionsMod18.handleActionRpc('drag', {
          tabId: 1801,
          fromRef: 'e1',
          toRef: 'e2',
          steps: 2,
          durationMs: 15,
        });

        uploadMode = 'shadow';
        const uploadShadowRes = await actionsMod18.handleActionRpc('file.upload', {
          tabId: 1801,
          selector: 'my-host >>> input[type=file]',
          files: ['C:\\fake\\a.txt'],
          autoWaitMs: 0,
        });
        uploadMode = 'iframe';
        const uploadIframeRes = await actionsMod18.handleActionRpc('file.upload', {
          tabId: 1801,
          selector: 'input[type=file]',
          files: ['C:\\fake\\b.txt'],
          autoWaitMs: 0,
        });

        const setFilesCalls = cdpLog18.filter((c) => c.method === 'DOM.setFileInputFiles');
        const focusEmulCalls = cdpLog18.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled');
        const focusOnCount = focusEmulCalls.filter((c) => c.params?.enabled === true).length;
        const focusOffCount = focusEmulCalls.filter((c) => c.params?.enabled === false).length;
        assert(
          dragSelRes.dragged === true &&
            dragSelRes.from[0] === 60 &&
            dragSelRes.to[0] === 260 &&
            dragSelRes.fromTarget?.selector === '#drag-src' &&
            dragRefRes.dragged === true &&
            dragRefRes.fromTarget?.ref === 'e1' &&
            dragRefRes.toTarget?.ref === 'e2' &&
            focusOnCount >= 2 &&
            focusOnCount === focusOffCount &&
            uploadShadowRes.uploaded === true &&
            uploadShadowRes.inShadow === true &&
            uploadIframeRes.uploaded === true &&
            uploadIframeRes.inFrame === true &&
            uploadIframeRes.frameUrl === 'https://child.example/upload' &&
            setFilesCalls.some((c) => c.params.backendNodeId === 901) &&
            setFilesCalls.some((c) => c.params.backendNodeId === 902),
          '元素驱动 drag (selector/ref + FocusEmulation 成对开关) 与 Shadow DOM / 跨源 iframe 穿透 file.upload (backendNodeId) 全部通过',
          `focus=${focusOnCount}/${focusOffCount} shadow=${JSON.stringify(uploadShadowRes)} iframe=${JSON.stringify(uploadIframeRes)}`,
        );
      } finally {
        globalThis.chrome = prevChrome18;
      }
    }

    // 18.4 复合 dom.wait anyOf 分支匹配与超时验证
    {
      const snapMod18 = await import(new URL('../extension/src/snapshot.js', import.meta.url).href);
      const prevDoc18 = globalThis.document;
      const prevLoc18 = globalThis.location;
      const prevMut18 = globalThis.MutationObserver;
      let textReady = false;
      const fakeBody = {
        get textContent() {
          return textReady ? 'Payment Succeeded!' : 'Loading...';
        },
        lastElementChild: null,
      };
      globalThis.document = {
        nodeType: 9,
        body: fakeBody,
        documentElement: fakeBody,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      globalThis.location = { href: 'https://shop.example/checkout' };
      globalThis.MutationObserver = undefined;
      try {
        setTimeout(() => {
          textReady = true;
        }, 60);
        const hitRes = await snapMod18.pageWaitFunc({
          anyOf: [{ selector: '#never-appears' }, { text: 'Payment Succeeded' }, { url: '/done' }],
          timeoutMs: 600,
        });
        textReady = false;
        const missRes = await snapMod18.pageWaitFunc({
          anyOf: [{ selector: '#never-appears' }, { text: 'NeverText' }],
          timeoutMs: 220,
        });
        assert(
          hitRes.ok === true &&
            hitRes.matchedIndex === 1 &&
            hitRes.matchedCondition?.text === 'Payment Succeeded' &&
            missRes.ok === false &&
            missRes.matchedIndex === -1,
          'dom.wait anyOf 命中任意分支立即返回 matchedIndex/matchedCondition，超时返回 matchedIndex=-1',
          `hit=${JSON.stringify(hitRes)} miss=${JSON.stringify(missRes)}`,
        );
      } finally {
        globalThis.document = prevDoc18;
        globalThis.location = prevLoc18;
        globalThis.MutationObserver = prevMut18;
      }
    }

    // 18.5 统一结构化错误契约（bridge v1/v2 + /trace + client.mjs + mcp-server.mjs schema & isError）
    {
      const errPort = await allocFreePort();
      const errHttp = await allocFreePort();
      const errTokenFile = join(TEST_STATE_DIR, 'err-18.token');
      const errBridge = await spawnBridge(errPort, errHttp, ['--token-file', errTokenFile, '--compat-open-dual'], { BRIDGE_TOKEN_FILE: errTokenFile });
      let errWs = null;
      try {
        const errTok = readFileSync(errTokenFile, 'utf8').trim();
        const authH = { authorization: `Bearer ${errTok}` };
        errWs = await wsHandshake(errPort, { origin: 'chrome-extension://cccccccccccccccccccccccccccccccc', rawOrigin: true });
        errWs.setOnFrame((fr) => {
          if (fr.opcode !== 0x1) return;
          const m = JSON.parse(fr.payload.toString('utf8'));
          if (m.id && m.method === 'dom.read') {
            errWs.sendJson({ id: m.id, ok: false, error: 'TAB_DISCARDED: tab 99 is discarded' });
          } else if (m.id && m.method === 'mock.add') {
            errWs.sendJson({ id: m.id, ok: false, error: 'INVALID_PATTERN: bad regex [' });
          }
        });
        errWs.sendJson({ type: 'hello', version: '2.2.2', clientId: 'cid-err-18', ua: 'Mozilla/5.0 Edg/135.0.0.0' });
        await sleep(80);

        const v1Disc = await httpReq(errHttp, 'POST', '/rpc', {
          headers: { ...authH, 'content-type': 'application/json' },
          body: { method: 'dom.read', params: { tabId: 99 } },
        });
        const v1DiscJ = JSON.parse(v1Disc.text);
        const v2Pat = await httpReq(errHttp, 'POST', '/v2/rpc', {
          headers: { ...authH, 'content-type': 'application/json' },
          body: { method: 'mock.add', params: { tabId: 99, urlPattern: '[' } },
        });
        const v2PatJ = JSON.parse(v2Pat.text);
        const tr18 = JSON.parse((await httpReq(errHttp, 'GET', '/trace?onlyErrors=1', { headers: authH })).text);

        const mcpChild = spawn(process.execPath, [resolve(HERE, 'mcp-server.mjs')], {
          cwd: HERE,
          env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${errHttp}`, BRIDGE_TOKEN: errTok },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const mcpLines = [];
        let mcpBuf = '';
        mcpChild.stdout.on('data', (d) => {
          mcpBuf += d.toString();
          let nl;
          while ((nl = mcpBuf.indexOf('\n')) >= 0) {
            const line = mcpBuf.slice(0, nl).trim();
            mcpBuf = mcpBuf.slice(nl + 1);
            if (line) mcpLines.push(JSON.parse(line));
          }
        });
        const waitMcpId = async (id, ms = 4000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            const hit = mcpLines.find((m) => m.id === id);
            if (hit) return hit;
            await sleep(25);
          }
          return null;
        };
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
        await waitMcpId(1);
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        const listMsg = await waitMcpId(2);
        mcpChild.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'edge_read', arguments: { tab: 99 } } }) + '\n',
        );
        const errCallMsg = await waitMcpId(3);
        mcpChild.kill('SIGKILL');

        const edgeActTool = (listMsg?.result?.tools || []).find((t) => t.name === 'edge_act');
        const actProps = edgeActTool?.inputSchema?.properties || {};
        const mcpErrText = errCallMsg?.result?.content?.[0]?.text || '';
        assert(
          v1Disc.status === 500 &&
            v1DiscJ.code === 'TAB_DISCARDED' &&
            v1DiscJ.retryable === true &&
            typeof v1DiscJ.hint === 'string' &&
            v1DiscJ.hint.includes('wake') &&
            v2Pat.status === 400 &&
            v2PatJ.error?.code === 'INVALID_PATTERN' &&
            v2PatJ.error?.retryable === false &&
            typeof v2PatJ.error?.hint === 'string' &&
            tr18.items.some((i) => i.code === 'TAB_DISCARDED' && i.retryable === true) &&
            tr18.items.some((i) => i.code === 'INVALID_PATTERN' && i.retryable === false) &&
            (listMsg?.result?.tools || []).length === 10 &&
            !!actProps.fromSelector &&
            !!actProps.toSelector &&
            !!actProps.fromRef &&
            !!actProps.toRef &&
            !!actProps.anyOf &&
            errCallMsg?.result?.isError === true &&
            mcpErrText.includes('[TAB_DISCARDED retryable]') &&
            mcpErrText.includes('Hint:'),
          '统一结构化错误契约 (code/retryable/hint) 贯通 v1/v2/trace/MCP，且 edge_act 暴露 drag 元素与 anyOf Schema',
          `v1=${v1Disc.status}/${v1DiscJ.code} v2=${v2Pat.status}/${v2PatJ.error?.code} mcp=${mcpErrText}`,
        );
      } finally {
        try { errWs?.sock?.destroy(); } catch {}
        errBridge.child.kill('SIGKILL');
      }
    }

    // 18.6 Windows 文件迁移容错 (safeMoveFileSync: EBUSY 重试 + EXDEV 跨卷降级)
    {
      const { safeMoveFileSync } = await import(new URL('./fs-utils.mjs', import.meta.url).href);
      let ebusyCount = 0;
      const retryRes = safeMoveFileSync('src.bin', 'dst.bin', {
        retries: 3,
        baseDelayMs: 1,
        sleepFn: () => {},
        fsOps: {
          renameSync: () => {
            ebusyCount++;
            if (ebusyCount < 3) {
              const e = new Error('locked');
              e.code = 'EBUSY';
              throw e;
            }
          },
        },
      });

      const moveDir = join(TEST_STATE_DIR, 'move-18');
      mkdirSync(moveDir, { recursive: true });
      const srcFile = join(moveDir, 'a.txt');
      const dstFile = join(moveDir, 'b.txt');
      writeFileSync(srcFile, 'cross-volume-payload', 'utf8');
      const exdevRes = safeMoveFileSync(srcFile, dstFile, {
        sleepFn: () => {},
        fsOps: {
          renameSync: () => {
            const e = new Error('cross-device');
            e.code = 'EXDEV';
            throw e;
          },
        },
      });
      assert(
        retryRes.moved === true &&
          retryRes.method === 'rename' &&
          retryRes.attempts === 3 &&
          exdevRes.moved === true &&
          exdevRes.method === 'copy+unlink' &&
          !existsSync(srcFile) &&
          existsSync(dstFile) &&
          readFileSync(dstFile, 'utf8') === 'cross-volume-payload',
        'safeMoveFileSync 正确处理 Windows EBUSY 瞬时锁重试与 EXDEV 跨卷 copy+unlink 降级',
      );
    }

    // 18.7 发布不变量一键校验脚本 verify-release.mjs 自检
    {
      const { runReleaseVerification } = await import(new URL('./verify-release.mjs', import.meta.url).href);
      const rep = runReleaseVerification({ rootDir: resolve(HERE, '..') });
      assert(
        rep.ok === true && rep.version === PKG_VERSION && rep.passed === rep.total && rep.total >= 6,
        `verify-release.mjs 全项发布不变量校验通过 (${rep.passed}/${rep.total}, v${rep.version})`,
        rep.checks.filter((c) => !c.ok).map((c) => `${c.name}:${c.detail}`).join('; '),
      );
    }
  }

  console.log('\n[19] H1–H4 高危安全与稳定性回归断言');
  {
    const allocFreePort19 = () =>
      new Promise((resolvePort, rejectPort) => {
        const s = http.createServer();
        s.once('error', rejectPort);
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close((e) => (e ? rejectPort(e) : resolvePort(p)));
        });
      });

    const hPort = await allocFreePort19();
    const hHttp = await allocFreePort19();
    const hTokFile = join(TEST_STATE_DIR, 'h19.token');
    const hBridge = await spawnBridge(hPort, hHttp, ['--token-file', hTokFile, '--prefer-browser', 'none', '--compat-open-dual'], {
      BRIDGE_TOKEN_FILE: hTokFile,
    });
    let hWs = null;
    let legacyWs = null;
    try {
      const hTok = readFileSync(hTokFile, 'utf8').trim();
      const authH = { authorization: `Bearer ${hTok}`, 'content-type': 'application/json' };
      const v2Rpc19 = async (method, params = {}, extra = {}) => {
        const r = await httpReq(hHttp, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method, params, ...extra },
        });
        return { status: r.status, json: JSON.parse(r.text) };
      };

      const closeCalls = [];
      const fetchCalls = [];
      const clickCalls = [];
      let wsClosed19 = false;
      hWs = await wsHandshake(hPort, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rawOrigin: true });
      hWs.sock.once('close', () => {
        wsClosed19 = true;
      });
      hWs.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const m = JSON.parse(fr.payload.toString('utf8'));
        if (m.type === 'ping') {
          hWs.sendJson({ type: 'pong', t: Date.now() });
          return;
        }
        if (!m.id) return;
        if (m.method === 'tab.resolveActive') {
          hWs.sendJson({ id: m.id, ok: true, result: { tabId: 102 } });
        } else if (m.method === 'tabs.list') {
          hWs.sendJson({
            id: m.id,
            ok: true,
            result: [
              { id: 101, windowId: 1, active: true, lastFocusedWindow: false, windowFocused: false, url: 'https://win1.test/' },
              { id: 102, windowId: 2, active: true, lastFocusedWindow: true, windowFocused: true, url: 'https://win2.test/' },
            ],
          });
        } else if (m.method === 'tab.close') {
          closeCalls.push(m.params);
          hWs.sendJson({ id: m.id, ok: true, result: { closed: [102], count: 1 } });
        } else if (m.method === 'page.fetch') {
          fetchCalls.push({ method: m.params?.method || 'GET', body: m.params?.body });
          if (m.params?.url === 'https://big.test/33mb') {
            setTimeout(() => {
              hWs.sendJson({ id: m.id, ok: true, result: { ok: true, body: 'x'.repeat(33 * 1024 * 1024) } });
            }, 80);
          } else {
            hWs.sendJson({ id: m.id, ok: true, result: { ok: true, status: 200, body: 'ok' } });
          }
        } else if (m.method === 'dom.read') {
          setTimeout(() => {
            hWs.sendJson({ id: m.id, ok: true, result: { ok: true, text: 'alive-concurrent' } });
          }, 260);
        } else if (m.method === 'dom.click') {
          clickCalls.push(m.params?.tabId);
          hWs.sendJson({ id: m.id, ok: true, result: { clicked: true, tabId: m.params?.tabId } });
        } else {
          hWs.sendJson({ id: m.id, ok: true, result: { echo: m.method } });
        }
      });
      hWs.sendJson({ type: 'hello', version: PKG_VERSION, clientId: 'cid-h19-modern', ua: 'Mozilla/5.0 Edg/135.0.0.0' });
      await sleep(90);

      // 19.1 H1: tab.close 'active' / ['active'] 不绕过独占租约，非法 tabId 返回 400，合法 owner 解析为 102 放行
      const c19 = await v2Rpc19('tab.claim', { tabId: 102, agentId: 'owner-19' }, { agentId: 'owner-19' });
      const h1Single = await v2Rpc19('tab.close', { tabId: 'active' }, { agentId: 'intruder-19' });
      const h1Arr = await v2Rpc19('tab.close', { tabIds: ['active'] }, { agentId: 'intruder-19' });
      const h1Bad = await v2Rpc19('tab.close', { tabId: 'not-a-tab' }, { agentId: 'owner-19' });
      const h1ForwardedBeforeOwner = closeCalls.length;
      const h1OwnerOk = await v2Rpc19('tab.close', { tabId: 'active' }, { agentId: 'owner-19' });
      const leasesAfterH1 = await v2Rpc19('tab.leases', {});
      assert(
        c19.status === 200 &&
          h1Single.status === 409 &&
          h1Single.json?.error?.code === 'TAB_LOCKED' &&
          h1Arr.status === 409 &&
          h1Arr.json?.error?.code === 'TAB_LOCKED' &&
          h1Bad.status === 400 &&
          h1Bad.json?.error?.code === 'BAD_REQUEST' &&
          h1ForwardedBeforeOwner === 0 &&
          h1OwnerOk.status === 200 &&
          closeCalls[0]?.tabId === 102 &&
          (leasesAfterH1.json?.data?.leases || []).length === 0,
        'H1: tab.close 严格解析 active 并先校租约（intruder 409 零透传、非法 ID 400、owner 解析为数字 ID 关闭并清租约）',
        `single=${h1Single.status} arr=${h1Arr.status} bad=${h1Bad.status} fwd=${h1ForwardedBeforeOwner} owner=${h1OwnerOk.status}`,
      );

      // 19.2 H2: allowSharedRead 拦截 page.fetch 写请求（POST/DELETE/带 body），仅放行无 body GET/HEAD
      await v2Rpc19('tab.claim', { tabId: 102, agentId: 'owner-19' }, { agentId: 'owner-19' });
      fetchCalls.length = 0;
      const h2Post = await v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://api.test/mutate', method: 'POST', body: '{"x":1}', allowSharedRead: true },
        { agentId: 'intruder-19' },
      );
      const h2Del = await v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://api.test/item/1', method: 'DELETE', allowSharedRead: true },
        { agentId: 'intruder-19' },
      );
      const h2GetBody = await v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://api.test/q', method: 'GET', body: 'x', allowSharedRead: true },
        { agentId: 'intruder-19' },
      );
      const h2GetOk = await v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://api.test/me', method: 'GET', allowSharedRead: true },
        { agentId: 'intruder-19' },
      );
      const h2HeadOk = await v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://api.test/ping', method: 'HEAD', allowSharedRead: true },
        { agentId: 'intruder-19' },
      );
      assert(
        h2Post.status === 409 &&
          h2Post.json?.error?.code === 'TAB_LOCKED' &&
          h2Del.status === 409 &&
          h2GetBody.status === 409 &&
          h2GetOk.status === 200 &&
          h2HeadOk.status === 200 &&
          fetchCalls.length === 2 &&
          fetchCalls.every((c) => c.method === 'GET' || c.method === 'HEAD'),
        'H2: allowSharedRead 仅放行 page.fetch 无 body GET/HEAD，严格拦截 POST/DELETE/带 body 写请求 (409 TAB_LOCKED)',
        `post=${h2Post.status} del=${h2Del.status} getBody=${h2GetBody.status} get=${h2GetOk.status} head=${h2HeadOk.status} calls=${fetchCalls.length}`,
      );

      // 19.3 H3: 单条 33MB WS 响应流式丢弃单点 413 PAYLOAD_TOO_LARGE，不踢断 WS 且并发 dom.read 返回 200；扩展侧 >24MB 出站自拦
      const pBig = v2Rpc19(
        'page.fetch',
        { tabId: 102, url: 'https://big.test/33mb', maxChars: 40_000_000 },
        { agentId: 'owner-19', timeoutMs: 20_000 },
      );
      await sleep(30);
      const pSmall = v2Rpc19('dom.read', { tabId: 102, selector: 'body' }, { agentId: 'owner-19', timeoutMs: 10_000 });
      const [rBig, rSmall] = await Promise.all([pBig, pSmall]);
      const hAfterBig = JSON.parse((await httpReq(hHttp, 'GET', '/v2/health', { headers: { authorization: `Bearer ${hTok}` } })).text);
      const extStillOnline = (hAfterBig?.data?.extensions || []).some((e) => e.clientId === 'cid-h19-modern');

      const { send: extWsSend } = await import(new URL('../extension/src/ws-client.js', import.meta.url).href);
      const { wsState: extWsState } = await import(new URL('../extension/src/state.js', import.meta.url).href);
      const prevSock19 = extWsState.socket;
      const sentFrames19 = [];
      const mockSock19 = { readyState: 1, send: (raw) => sentFrames19.push(JSON.parse(raw)) };
      const prevWSGlobal = globalThis.WebSocket;
      globalThis.WebSocket = { OPEN: 1 };
      extWsState.socket = mockSock19;
      try {
        extWsSend({ id: 901, ok: true, result: { body: 'z'.repeat(25 * 1024 * 1024) } }, mockSock19);
      } finally {
        extWsState.socket = prevSock19;
        globalThis.WebSocket = prevWSGlobal;
      }
      assert(
        rBig.status === 413 &&
          rBig.json?.error?.code === 'PAYLOAD_TOO_LARGE' &&
          rSmall.status === 200 &&
          rSmall.json?.data?.text === 'alive-concurrent' &&
          wsClosed19 === false &&
          extStillOnline === true &&
          sentFrames19.length === 1 &&
          sentFrames19[0]?.id === 901 &&
          sentFrames19[0]?.ok === false &&
          sentFrames19[0]?.errorCode === 'PAYLOAD_TOO_LARGE',
        'H3: >32MB WS 响应流式丢弃单点 413 且并发 RPC 200/WS 存活，扩展 ws-client 出站 >24MB 自动降级 PAYLOAD_TOO_LARGE',
        `big=${rBig.status}/${rBig.json?.error?.code} small=${rSmall.status} closed=${wsClosed19} online=${extStillOnline} extOut=${sentFrames19[0]?.errorCode}`,
      );

      // 19.4 H4: 多窗口多个 active 同源解析（tab.resolveActive/lastFocusedWindow）+ 无标记多窗 fail-closed
      clickCalls.length = 0;
      const h4CaseA = await v2Rpc19('dom.click', { tabId: 'active', selector: '#pay' }, { agentId: 'intruder-19' });
      await v2Rpc19('tab.release', { tabId: 102, agentId: 'owner-19' }, { agentId: 'owner-19' });
      await v2Rpc19('tab.claim', { tabId: 101, agentId: 'owner-19' }, { agentId: 'owner-19' });
      const h4CaseB = await v2Rpc19('dom.click', { tabId: 'active', selector: '#pay' }, { agentId: 'intruder-19' });

      // 连接一台无 tab.resolveActive 且无 lastFocusedWindow 标记的旧版多窗假扩展，验证 fail-closed 绝不绕过锁
      legacyWs = await wsHandshake(hPort, { origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', rawOrigin: true });
      legacyWs.setOnFrame((fr) => {
        if (fr.opcode !== 0x1) return;
        const m = JSON.parse(fr.payload.toString('utf8'));
        if (m.type === 'ping') {
          legacyWs.sendJson({ type: 'pong', t: Date.now() });
          return;
        }
        if (!m.id) return;
        if (m.method === 'tab.resolveActive') {
          legacyWs.sendJson({ id: m.id, ok: false, error: 'unknown method: tab.resolveActive' });
        } else if (m.method === 'tabs.list') {
          legacyWs.sendJson({
            id: m.id,
            ok: true,
            result: [
              { id: 201, windowId: 1, active: true, url: 'https://legacy-win1.test/' },
              { id: 202, windowId: 2, active: true, url: 'https://legacy-win2.test/' },
            ],
          });
        } else {
          legacyWs.sendJson({ id: m.id, ok: true, result: { clicked: true, tabId: m.params?.tabId } });
        }
      });
      legacyWs.sendJson({ type: 'hello', version: '2.2.0', clientId: 'cid-h19-legacy', ua: 'Mozilla/5.0 Chrome/135.0.0.0' });
      await sleep(80);
      await v2Rpc19('tab.claim', { tabId: 202, agentId: 'owner-legacy' }, { agentId: 'owner-legacy', clientId: 'cid-h19-legacy' });
      const h4LegacyBlocked = await v2Rpc19(
        'dom.click',
        { tabId: 'active', selector: '#pay' },
        { agentId: 'intruder-legacy', clientId: 'cid-h19-legacy' },
      );
      assert(
        h4CaseA.status === 409 &&
          h4CaseA.json?.error?.code === 'TAB_LOCKED' &&
          h4CaseB.status === 200 &&
          clickCalls.length === 1 &&
          clickCalls[0] === 102 &&
          h4LegacyBlocked.status === 409 &&
          h4LegacyBlocked.json?.error?.code === 'TAB_LOCKED',
        'H4: 多窗口多 active 通过 tab.resolveActive/lastFocusedWindow 精准对齐（102 锁→409、101 锁→放行 102），无标记多窗 fail-closed 拦 409',
        `caseA=${h4CaseA.status} caseB=${h4CaseB.status} clicks=${JSON.stringify(clickCalls)} legacy=${h4LegacyBlocked.status}`,
      );
    } finally {
      try {
        hWs?.sock?.destroy();
      } catch {}
      try {
        legacyWs?.sock?.destroy();
      } catch {}
      try {
        hBridge.child.kill('SIGKILL');
      } catch {}
    }
  }

  console.log('\n[20] F1–F20 功能边界、参数校验、协议合规与交互语义回归断言');
  {
    const allocFreePort20 = () =>
      new Promise((resolvePort, rejectPort) => {
        const s = http.createServer();
        s.once('error', rejectPort);
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close((e) => (e ? rejectPort(e) : resolvePort(p)));
        });
      });

    const rawTcpProbe = (port, rawHttp) =>
      new Promise((resolveResp) => {
        const sock = connect(port, '127.0.0.1');
        let buf = '';
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try {
            sock.destroy();
          } catch {}
          resolveResp(buf);
        };
        const timer = setTimeout(finish, 1500);
        sock.once('connect', () => sock.write(rawHttp));
        sock.on('data', (d) => {
          buf += d.toString('utf8');
          if (buf.includes('\r\n\r\n')) finish();
        });
        sock.once('end', finish);
        sock.once('close', finish);
        sock.once('error', finish);
      });

    // 20.1 扩展侧 F1/F2/F4/F5-F11/F17/F18/F20 单元测试
    {
      const utilsMod20 = await import(new URL('../extension/src/utils.js', import.meta.url).href);
      const stateMod20 = await import(new URL('../extension/src/state.js', import.meta.url).href);
      const actMod20 = await import(new URL('../extension/src/actions.js', import.meta.url).href);
      const snapMod20 = await import(new URL('../extension/src/snapshot.js', import.meta.url).href);
      const cdpMod20 = await import(new URL('../extension/src/cdp.js', import.meta.url).href);
      const tabsMod20 = await import(new URL('../extension/src/tabs.js', import.meta.url).href);
      const netMod20 = await import(new URL('../extension/src/network.js', import.meta.url).href);

      const prevChrome20 = globalThis.chrome;
      const cdpLog20 = [];
      let execHandler20 = async () => [{ frameId: 0, result: null }];
      let cdpHandler20 = async (_tabId, method, params) => {
        cdpLog20.push({ method, params });
        return {};
      };
      let goBackShouldFail20 = false;

      globalThis.chrome = {
        tabs: {
          get: async (tabId) => ({ id: tabId, windowId: 1, active: true, status: 'complete', discarded: false, frozen: false, url: 'https://f20.test/' }),
          query: async () => [{ id: 2001, windowId: 1, active: true, status: 'complete', url: 'https://f20.test/' }],
          goBack: async () => {
            if (goBackShouldFail20) throw new Error('Cannot find a next page in history.');
          },
          goForward: async () => {
            if (goBackShouldFail20) throw new Error('Cannot find a next page in history.');
          },
          reload: async () => {},
        },
        windows: {
          get: async (id) => ({ id, state: 'normal', focused: true }),
          getLastFocused: async () => ({ id: 1 }),
          getAll: async () => [{ id: 1, focused: true }],
        },
        scripting: {
          executeScript: async (opts) => await execHandler20(opts),
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          getTargets: async () => [{ tabId: 2001, attached: true }],
          sendCommand: async ({ tabId }, method, params) => await cdpHandler20(tabId, method, params),
          onEvent: { addListener: () => {} },
          onDetach: { addListener: () => {} },
        },
      };

      try {
        // F1: type/press/keys FocusEmulation 成对开关 + type 无可编辑焦点返回 typed: 0 + warning
        cdpLog20.length = 0;
        execHandler20 = async () => [{ frameId: 0, result: { activeTag: 'body', focusedEditable: false, hasFocus: true } }];
        const typeNoFocus = await actMod20.handleActionRpc('type', { tabId: 2001, text: 'hello' });
        const focusSeq1 = cdpLog20.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled').map((c) => c.params?.enabled);
        execHandler20 = async () => [{ frameId: 0, result: { activeTag: 'input', focusedEditable: true, hasFocus: true } }];
        const typeWithFocus = await actMod20.handleActionRpc('type', { tabId: 2001, text: 'hello' });
        cdpLog20.length = 0;
        await actMod20.handleActionRpc('press', { tabId: 2001, key: 'Enter' });
        await actMod20.handleActionRpc('keys', { tabId: 2001, keys: [{ type: 'keyDown', key: 'a' }] });
        const focusSeq2 = cdpLog20.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled').map((c) => c.params?.enabled);
        assert(
          typeNoFocus.typed === 0 &&
            typeNoFocus.warning === 'no_editable_focus' &&
            typeNoFocus.focusedEditable === false &&
            typeNoFocus.focusEmulated === true &&
            typeWithFocus.typed === 5 &&
            typeWithFocus.focusedEditable === true &&
            focusSeq1.join(',') === 'true,false' &&
            focusSeq2.join(',') === 'true,false,true,false',
          'F1: type/press/keys 成对启用 FocusEmulation，无可编辑焦点时 type 报 typed:0 + no_editable_focus',
          `noFocus=${JSON.stringify(typeNoFocus)} seq1=${focusSeq1.join(',')} seq2=${focusSeq2.join(',')}`,
        );

        // F2: dom.fill 拒写 disabled/readonly，CDP 回退后回读校验真值与 maxLength 截断
        let fillStage = 0;
        execHandler20 = async (opts) => {
          const isVerifyOnly = opts.args?.[5] === true;
          if (fillStage === 1) return [{ frameId: 0, result: { filled: false, found: true, disabled: true, reason: 'disabled' } }];
          if (fillStage === 2) {
            if (!isVerifyOnly) return [{ frameId: 0, result: { filled: false, editable: false, found: true, cx: 40, cy: 40, reason: 'value_not_updated', isNativeText: true, tag: 'input' } }];
            return [{ frameId: 0, result: { found: true, isNativeText: true, value: 'LOCKED', readOnly: false, disabled: false, maxLength: -1 } }];
          }
          if (fillStage === 3) {
            if (!isVerifyOnly) return [{ frameId: 0, result: { filled: false, editable: false, found: true, cx: 40, cy: 40, reason: 'value_not_updated', isNativeText: true, tag: 'input' } }];
            return [{ frameId: 0, result: { found: true, isNativeText: true, value: 'abc', readOnly: false, disabled: false, maxLength: 3 } }];
          }
          return [{ frameId: 0, result: null }];
        };
        fillStage = 1;
        const f2Disabled = await actMod20.handleActionRpc('dom.fill', { tabId: 2001, selector: '#dis', text: 'abc', autoWaitMs: 0 });
        fillStage = 2;
        const f2Locked = await actMod20.handleActionRpc('dom.fill', { tabId: 2001, selector: '#lock', text: 'want', autoWaitMs: 0 });
        fillStage = 3;
        const f2MaxLen = await actMod20.handleActionRpc('dom.fill', { tabId: 2001, selector: '#max', text: 'abcdef', autoWaitMs: 0 });
        assert(
          f2Disabled.filled === false &&
            f2Disabled.reason === 'disabled' &&
            f2Locked.filled === false &&
            f2Locked.reason === 'value_not_updated' &&
            f2MaxLen.filled === true &&
            f2MaxLen.truncated === true &&
            f2MaxLen.length === 3,
          'F2: dom.fill 拒绝 disabled 假成功，CDP 回退后回读校验拦截拒写并识别合法 maxLength 截断',
          `dis=${JSON.stringify(f2Disabled)} lock=${JSON.stringify(f2Locked)} max=${JSON.stringify(f2MaxLen)}`,
        );

        // F4: dom.click / click 命中 disabled 元素抛出 ELEMENT_DISABLED
        let f4DomErr = '';
        execHandler20 = async () => [{ frameId: 0, result: { clicked: false, disabled: true, reason: 'disabled', tag: 'button' } }];
        try {
          await actMod20.handleActionRpc('dom.click', { tabId: 2001, selector: '#dis-btn', autoWaitMs: 0 });
        } catch (e) {
          f4DomErr = String(e.message || e);
        }
        let f4ClickErr = '';
        execHandler20 = async () => [{ frameId: 0, result: { found: true, disabled: true, cx: 20, cy: 20, tag: 'button' } }];
        try {
          await actMod20.handleActionRpc('click', { tabId: 2001, selector: '#dis-btn', autoWaitMs: 0 });
        } catch (e) {
          f4ClickErr = String(e.message || e);
        }
        assert(
          /^ELEMENT_DISABLED\b/.test(f4DomErr) && /^ELEMENT_DISABLED\b/.test(f4ClickErr),
          'F4: dom.click 与 click 命中 disabled 控件时明确抛出 ELEMENT_DISABLED 而非静默成功',
          `dom=${f4DomErr} click=${f4ClickErr}`,
        );

        // F5/F6/F7/F8/F20: parseBoundedInt + snapshot/cdp/lightNet 数值边界与 mock.add status 严格校验
        const pbi = utilsMod20.parseBoundedInt;
        let strictThrew = false;
        try {
          pbi('abc', { defaultVal: 10, min: 1, max: 100, strict: true, name: 'x' });
        } catch (e) {
          strictThrew = /^BAD_REQUEST\b/.test(String(e.message));
        }
        const pbiOk =
          pbi('abc', { defaultVal: 50, min: 1, max: 100 }) === 50 &&
          pbi(0, { defaultVal: 200, min: 1, max: 500, zeroAsDefault: true }) === 200 &&
          pbi(-5, { defaultVal: 200, min: 1, max: 500, nonPositiveAsDefault: true }) === 200 &&
          pbi(999999, { defaultVal: 50, min: 1, max: 500 }) === 500 &&
          pbi(12.9, { defaultVal: 50, min: 1, max: 500 }) === 12 &&
          strictThrew;

        let capturedMaxChars = null;
        execHandler20 = async (opts) => {
          capturedMaxChars = opts.args;
          return [{ frameId: 0, result: { ok: true, items: [], count: 0, text: '', title: '', url: 'https://f20.test/' } }];
        };
        let readBadThrew = false;
        try {
          await snapMod20.handleSnapshotRpc('dom.read', { tabId: 2001, maxChars: 'abc', includeFrames: false });
        } catch (e) {
          readBadThrew = /^BAD_REQUEST\b/.test(String(e.message));
        }
        await snapMod20.handleSnapshotRpc('dom.read', { tabId: 2001, maxChars: -5, includeFrames: false });
        const readMaxUsed = capturedMaxChars?.[1];
        await snapMod20.handleSnapshotRpc('dom.snapshot', { tabId: 2001, max: 0, includeFrames: false });
        const snapMaxUsed = capturedMaxChars?.[0];
        await snapMod20.handleSnapshotRpc('page.fetch', { tabId: 2001, url: 'https://f20.test/big', maxChars: 5_000_000 });
        const fetch5mUsed = capturedMaxChars?.[4];
        await snapMod20.handleSnapshotRpc('page.fetch', { tabId: 2001, url: 'https://f20.test/neg', maxChars: -10 });
        const fetchNegUsed = capturedMaxChars?.[4];
        await snapMod20.handleSnapshotRpc('storage.get', { tabId: 2001, maxKeys: -1 });
        const storNegUsed = capturedMaxChars?.[3];
        await snapMod20.handleSnapshotRpc('storage.get', { tabId: 2001, maxKeys: 0 });
        const storZeroUsed = capturedMaxChars?.[3];

        // cdp.js net/console 边界 + mock.add 非法 status
        let netBadThrew = false;
        try {
          await cdpMod20.handleCdpRpc('net.start', { tabId: 2001, max: 'bad' });
        } catch (e) {
          netBadThrew = /^BAD_REQUEST\b/.test(String(e.message));
        }
        const netStartRes = await cdpMod20.handleCdpRpc('net.start', { tabId: 2001, max: 99999 });
        const conStartRes = await cdpMod20.handleCdpRpc('console.start', { tabId: 2001, max: -999 });
        const mockBadStatuses = [99, 600, 'abc', 200.5];
        let mockBadAllRejected = true;
        for (const stCode of mockBadStatuses) {
          try {
            await cdpMod20.handleCdpRpc('mock.add', { tabId: 2001, urlPattern: '*api*', status: stCode });
            mockBadAllRejected = false;
          } catch (e) {
            if (!/^BAD_REQUEST\b/.test(String(e.message))) mockBadAllRejected = false;
          }
        }
        const mockOkRes = await cdpMod20.handleCdpRpc('mock.add', { tabId: 2001, urlPattern: '*api*', status: 201 });

        // network.js net.lightStart (strict) / net.lightList (safe fallback) 边界校验
        let lightBadThrew = false;
        try {
          await netMod20.handleLightNetRpc('net.lightStart', { tabId: 2001, max: 'nan' });
        } catch (e) {
          lightBadThrew = /^BAD_REQUEST\b/.test(String(e.message));
        }
        execHandler20 = async () => [{ frameId: 0, result: { capturing: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i + 1, url: `https://f20.test/${i}` })) } }];
        const lightListNan = await netMod20.handleLightNetRpc('net.lightList', { tabId: 2001, limit: 'nan' });
        execHandler20 = async (opts) => {
          capturedMaxChars = opts.args;
          return [{ frameId: 0, result: { capturing: true, zeroYellowBar: true, max: opts.args?.[0]?.max, maxBodyChars: opts.args?.[0]?.maxBodyChars } }];
        };
        const lightClamped = await netMod20.handleLightNetRpc('net.lightStart', { tabId: 2001, max: 99999, maxBodyChars: 999999 });
        assert(
          pbiOk &&
            readBadThrew &&
            Number.isFinite(readMaxUsed) &&
            readMaxUsed > 0 &&
            snapMaxUsed === 80 &&
            fetch5mUsed === 5_000_000 &&
            fetchNegUsed === 8000 &&
            storNegUsed === 0 &&
            storZeroUsed === 100 &&
            netBadThrew &&
            netStartRes.max === 1000 &&
            conStartRes.max === 10 &&
            mockBadAllRejected &&
            mockOkRes?.rule?.status === 201 &&
            lightBadThrew &&
            lightListNan.count === 100 &&
            capturedMaxChars?.[0]?.max === 500 &&
            capturedMaxChars?.[0]?.maxBodyChars === 32000 &&
            lightClamped?.tabId === 2001,
          'F5–F8/F20: parseBoundedInt 与 snapshot/cdp/lightNet/mock.add 全链路杜绝 NaN/越界并拦截非法 status',
          `pbi=${pbiOk} readBad=${readBadThrew} read=${readMaxUsed} snap=${snapMaxUsed} f5m=${fetch5mUsed} stor=${storNegUsed}/${storZeroUsed} netBad=${netBadThrew} net=${netStartRes.max} con=${conStartRes.max} mockBad=${mockBadAllRejected} lightList=${lightListNan.count}`,
        );

        // F9/F17: page.fetch 与 storage.set __execError 透传 + pageReadFunc 非法 CSS 选择器不返回 null
        let f9FetchErr = '';
        execHandler20 = async () => [{ frameId: 0, result: { __execError: true, name: 'TypeError', message: 'Failed to fetch' } }];
        try {
          await snapMod20.handleSnapshotRpc('page.fetch', { tabId: 2001, url: 'https://down.invalid/' });
        } catch (e) {
          f9FetchErr = String(e.message || e);
        }
        let f17QuotaErr = '';
        execHandler20 = async () => [{ frameId: 0, result: { __execError: true, name: 'QuotaExceededError', message: 'Setting the value exceeded the quota' } }];
        try {
          await snapMod20.handleSnapshotRpc('storage.set', { tabId: 2001, key: 'big', value: 'x' });
        } catch (e) {
          f17QuotaErr = String(e.message || e);
        }
        const prevDoc20 = globalThis.document;
        const prevLoc20 = globalThis.location;
        const prevWin20 = globalThis.window;
        globalThis.window = { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 0 };
        globalThis.document = {
          title: 'BadSelTest',
          body: { innerText: 'hello' },
          documentElement: { scrollWidth: 1280, scrollHeight: 720 },
          querySelector: () => {
            throw new SyntaxError("Failed to execute 'querySelector': '[[bad' is not a valid selector.");
          },
        };
        globalThis.location = { href: 'https://f20.test/' };
        let badSelRes = null;
        try {
          badSelRes = snapMod20.pageReadFunc('[[bad', 1000, false);
        } finally {
          globalThis.window = prevWin20;
          globalThis.document = prevDoc20;
          globalThis.location = prevLoc20;
        }
        assert(
          /Failed to fetch/i.test(f9FetchErr) &&
            /^QUOTA_EXCEEDED\b/.test(f17QuotaErr) &&
            badSelRes &&
            badSelRes.found === false &&
            badSelRes.invalidSelector === true &&
            typeof badSelRes.error === 'string',
          'F9/F17: page.fetch/storage.set 异常透传（含 QUOTA_EXCEEDED），pageReadFunc 非法 CSS 不返回 null',
          `fetchErr=${f9FetchErr} quota=${f17QuotaErr} badSel=${JSON.stringify(badSelRes)}`,
        );

        // F10: dom.wait 分片重试熬过 Frame removed，且挂起片超时收敛为 timedOut: true 绝不泄漏内部哨兵
        let waitTries = 0;
        execHandler20 = async () => {
          waitTries++;
          if (waitTries <= 2) throw new Error('Frame with ID 0 was removed.');
          return [{ frameId: 0, result: { ok: true, matched: true, state: 'visible' } }];
        };
        const waitRecovered = await snapMod20.handleSnapshotRpc('dom.wait', {
          tabId: 2001,
          selector: '#ready',
          timeoutMs: 2500,
          allFrames: false,
        });
        execHandler20 = () => new Promise(() => {});
        const waitHungRes = await snapMod20.handleSnapshotRpc('dom.wait', {
          tabId: 2001,
          selector: '#never',
          timeoutMs: 220,
          allFrames: false,
        });
        assert(
          waitRecovered?.ok === true &&
            waitTries === 3 &&
            waitHungRes?.ok === false &&
            waitHungRes?.timedOut === true,
          'F10: dom.wait 分片熬过导航 Frame removed 瞬态错并在挂起超时时平稳收敛为 timedOut: true',
          `tries=${waitTries} rec=${JSON.stringify(waitRecovered)} hung=${JSON.stringify(waitHungRes)}`,
        );

        // F11/F18: nav.history CDP 回退 + nav 协议拦截与 NAVIGATION_ERROR
        goBackShouldFail20 = true;
        cdpLog20.length = 0;
        cdpHandler20 = async (_tabId, method, params) => {
          cdpLog20.push({ method, params });
          if (method === 'Page.getNavigationHistory') {
            return { currentIndex: 1, entries: [{ id: 10, url: 'https://a.test/' }, { id: 11, url: 'https://b.test/' }] };
          }
          if (method === 'Page.navigate' && params?.url === 'https://nx.invalid/') {
            return { frameId: 'f1', errorText: 'net::ERR_NAME_NOT_RESOLVED' };
          }
          return {};
        };
        const histFallback = await tabsMod20.handleTabRpc('nav.history', { tabId: 2001, op: 'back' });
        let navJsErr = '';
        try {
          await cdpMod20.handleCdpRpc('nav', { tabId: 2001, url: 'javascript:alert(1)' });
        } catch (e) {
          navJsErr = String(e.message || e);
        }
        let navFileErr = '';
        try {
          await cdpMod20.handleCdpRpc('nav', { tabId: 2001, url: 'file:///C:/Windows/win.ini' });
        } catch (e) {
          navFileErr = String(e.message || e);
        }
        let navNetErr = '';
        try {
          await cdpMod20.handleCdpRpc('nav', { tabId: 2001, url: 'https://nx.invalid/' });
        } catch (e) {
          navNetErr = String(e.message || e);
        }
        assert(
          histFallback?.ok === true &&
            histFallback?.via === 'cdp-history' &&
            cdpLog20.some((c) => c.method === 'Page.navigateToHistoryEntry' && c.params?.entryId === 10) &&
            /^UNSUPPORTED_URL_SCHEME\b/.test(navJsErr) &&
            /^UNSUPPORTED_URL_SCHEME\b/.test(navFileErr) &&
            /^NAVIGATION_ERROR\b/.test(navNetErr),
          'F11/F18: nav.history 触发 CDP 历史回退，nav 拦截 javascript:/file: 并暴露 NAVIGATION_ERROR',
          `hist=${JSON.stringify(histFallback)} js=${navJsErr} file=${navFileErr} net=${navNetErr}`,
        );
      } finally {
        stateMod20.clearTabState(2001);
        globalThis.chrome = prevChrome20;
      }
    }

    // 20.2 client.mjs F12: evaluate() 超时不重试（即便 retry > 0）
    {
      let evalHits = 0;
      const f12Srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          evalHits++;
          res.writeHead(504, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'RPC_TIMEOUT', error: 'RPC 超时 500ms: eval' }));
        });
      });
      await new Promise((r) => f12Srv.listen(0, '127.0.0.1', r));
      const f12Port = f12Srv.address().port;
      try {
        const clientUrl20 = new URL('./client.mjs', import.meta.url).href;
        const f12Out = await new Promise((resolveP, rejectP) => {
          const script = `
            import { evaluate, closeHttpPool } from ${JSON.stringify(clientUrl20)};
            try {
              const res = await evaluate(1, 'window.__sideEffect++', { retry: 2, timeoutMs: 500 });
              console.log(JSON.stringify({ threw: false, res }));
            } catch (e) {
              console.log(JSON.stringify({ threw: true, code: e.code || '', msg: e.message || '' }));
            } finally {
              closeHttpPool();
            }
          `;
          const ch = spawn(process.execPath, ['--input-type=module', '-e', script], {
            cwd: HERE,
            env: { ...process.env, BRIDGE_HTTP: `http://127.0.0.1:${f12Port}` },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          ch.stdout.on('data', (d) => (out += d.toString()));
          ch.stderr.on('data', (d) => (err += d.toString()));
          ch.on('exit', (code) => (code === 0 ? resolveP(JSON.parse(out.trim())) : rejectP(new Error(err || `exit ${code}`))));
        });
        assert(
          evalHits === 1 && f12Out.threw === false && f12Out.res?.ok === false && /RPC 超时/.test(f12Out.res?.err || ''),
          'F12: client.mjs evaluate() 遇 RPC_TIMEOUT 严格仅执行 1 次不重试，避免非幂等副作用重放',
          `hits=${evalHits} out=${JSON.stringify(f12Out)}`,
        );
      } finally {
        f12Srv.close();
      }
    }

    // 20.3 Bridge/WS 协议层 F3/F13/F14/F15/F16/F19 隔离回归
    {
      const fWsPort = await allocFreePort20();
      const fHttpPort = await allocFreePort20();
      const fTokFile = join(TEST_STATE_DIR, 'f20.token');
      const fBridge = await spawnBridge(fWsPort, fHttpPort, ['--token-file', fTokFile, '--prefer-browser', 'none', '--compat-open-dual'], {
        BRIDGE_TOKEN_FILE: fTokFile,
      });
      let healthyWs = null;
      let hungWs = null;
      try {
        const fTok = readFileSync(fTokFile, 'utf8').trim();
        const authH = { authorization: `Bearer ${fTok}`, 'content-type': 'application/json' };
        const postRaw20 = (path, rawBody) =>
          httpReq(fHttpPort, 'POST', path, {
            headers: authH,
            body: rawBody,
          });

        // F13 (无扩展): 返回 503 EXTENSION_OFFLINE
        const f13NoExt = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method: 'tabs.list', params: {} },
        });
        const f13NoExtJ = JSON.parse(f13NoExt.text);

        // F15: /rpc 与 /allow-ext 拒绝非对象 JSON 根值 (null/array/primitive) 及非法 method/params
        const f15Null = await postRaw20('/rpc', 'null');
        const f15Arr = await postRaw20('/rpc', '[1,2]');
        const f15Num = await postRaw20('/rpc', '123');
        const f15EmptyMethod = await postRaw20('/rpc', JSON.stringify({ method: '   ', params: {} }));
        const f15BadParams = await postRaw20('/rpc', JSON.stringify({ method: 'tabs.list', params: 'oops' }));
        const f15AllowArr = await postRaw20('/allow-ext', '[]');
        assert(
          f15Null.status === 400 &&
            f15Arr.status === 400 &&
            f15Num.status === 400 &&
            f15EmptyMethod.status === 400 &&
            f15BadParams.status === 400 &&
            f15AllowArr.status === 400,
          'F15: /rpc 与 /allow-ext 严格校验 JSON 对象根值与 method/params 类型（全部返回 400 BAD_REQUEST）',
          `statuses=${[f15Null, f15Arr, f15Num, f15EmptyMethod, f15BadParams, f15AllowArr].map((r) => r.status).join(',')}`,
        );

        // F16: RFC 6455 WS 握手合规（缺 Key→400、缺 Connection: Upgrade→400、错误 Version→426+头、坏 Origin→403、HTTP 口 Upgrade→426）
        const wsNoKey = await rawTcpProbe(
          fWsPort,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fWsPort}\r\nAuthorization: Bearer ${fTok}\r\nOrigin: chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        const wsNoConn = await rawTcpProbe(
          fWsPort,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fWsPort}\r\nAuthorization: Bearer ${fTok}\r\nOrigin: chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        const wsBadVer = await rawTcpProbe(
          fWsPort,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fWsPort}\r\nAuthorization: Bearer ${fTok}\r\nOrigin: chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 8\r\n\r\n`,
        );
        const wsBadOrigin = await rawTcpProbe(
          fWsPort,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fWsPort}\r\nAuthorization: Bearer ${fTok}\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        const httpUpgrade = await rawTcpProbe(
          fHttpPort,
          `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fHttpPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        assert(
          /^HTTP\/1\.1 400\b/.test(wsNoKey) &&
            /^HTTP\/1\.1 400\b/.test(wsNoConn) &&
            /^HTTP\/1\.1 426\b/.test(wsBadVer) &&
            /Sec-WebSocket-Version:\s*13/i.test(wsBadVer) &&
            /^HTTP\/1\.1 403\b/.test(wsBadOrigin) &&
            /^HTTP\/1\.1 426\b/.test(httpUpgrade),
          'F16: RFC 6455 握手严格校验（缺 Key/Connection→400、旧 Version→426+头、非法 Origin→403、HTTP 端口 Upgrade→426）',
          `noKey=${wsNoKey.split('\r\n')[0]} noConn=${wsNoConn.split('\r\n')[0]} ver=${wsBadVer.split('\r\n')[0]} orig=${wsBadOrigin.split('\r\n')[0]} httpUp=${httpUpgrade.split('\r\n')[0]}`,
        );

        // 连接健康扩展 + 挂死扩展，测 F3/F13/F14/F19 及结构化错误映射
        let uploadForwarded = 0;
        healthyWs = await wsHandshake(fWsPort, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rawOrigin: true });
        healthyWs.setOnFrame((fr) => {
          if (fr.opcode !== 0x1) return;
          const m = JSON.parse(fr.payload.toString('utf8'));
          if (m.type === 'ping') {
            healthyWs.sendJson({ type: 'pong', t: Date.now() });
            return;
          }
          if (!m.id) return;
          if (m.method === 'file.upload') {
            uploadForwarded++;
            healthyWs.sendJson({ id: m.id, ok: true, result: { uploaded: true, filesCount: (m.params?.files || []).length } });
          } else if (m.method === 'dom.click' && m.params?.selector === '#dis') {
            healthyWs.sendJson({ id: m.id, ok: false, error: 'ELEMENT_DISABLED: disabled button' });
          } else if (m.method === 'storage.set' && m.params?.key === 'quota') {
            healthyWs.sendJson({ id: m.id, ok: false, error: 'QUOTA_EXCEEDED: quota exceeded' });
          } else if (m.method === 'nav' && m.params?.url === 'https://nx.invalid/') {
            healthyWs.sendJson({ id: m.id, ok: false, error: 'NAVIGATION_ERROR: net::ERR_NAME_NOT_RESOLVED' });
          } else {
            healthyWs.sendJson({ id: m.id, ok: true, result: { ok: true, from: 'healthy' } });
          }
        });
        healthyWs.sendJson({ type: 'hello', version: PKG_VERSION, clientId: 'cid-f20-ok', ua: 'Mozilla/5.0 Edg/135.0.0.0' });

        let hungRpcFrames = 0;
        hungWs = await wsHandshake(fWsPort, { origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', rawOrigin: true });
        hungWs.setOnFrame((fr) => {
          if (fr.opcode !== 0x1) return;
          const m = JSON.parse(fr.payload.toString('utf8'));
          if (m.type === 'ping') hungWs.sendJson({ type: 'pong', t: Date.now() });
          if (m.id && m.method === 'tabs.list') hungRpcFrames++;
          // 故意不回复任何 RPC，模拟挂死扩展
        });
        hungWs.sendJson({ type: 'hello', version: PKG_VERSION, clientId: 'cid-f20-hung', ua: 'Mozilla/5.0 Chrome/135.0.0.0' });
        await sleep(90);

        // F3: file.upload 缺失文件与目录前置 400 拦回，真实文件放行
        const realUploadFile = join(TEST_STATE_DIR, 'f3-real.txt');
        writeFileSync(realUploadFile, 'hello-upload', 'utf8');
        const f3Missing = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'file.upload', params: { tabId: 1, selector: '#f', files: [join(TEST_STATE_DIR, 'nope.bin')] } },
        });
        const f3Dir = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'file.upload', params: { tabId: 1, selector: '#f', files: [TEST_STATE_DIR] } },
        });
        const f3ForwardedBeforeValid = uploadForwarded;
        const f3Valid = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'file.upload', params: { tabId: 1, selector: '#f', files: [realUploadFile] } },
        });
        assert(
          f3Missing.status === 400 &&
            JSON.parse(f3Missing.text)?.error?.code === 'BAD_REQUEST' &&
            f3Dir.status === 400 &&
            JSON.parse(f3Dir.text)?.error?.code === 'BAD_REQUEST' &&
            f3ForwardedBeforeValid === 0 &&
            f3Valid.status === 200 &&
            uploadForwarded === 1,
          'F3: file.upload 前置校验拦截不存在路径与目录 (400 BAD_REQUEST 零透传)，放行真实文件',
          `miss=${f3Missing.status} dir=${f3Dir.status} fwd=${f3ForwardedBeforeValid}->${uploadForwarded} valid=${f3Valid.status}`,
        );

        // F13 (缺失 clientId/browser) + 结构化错误码 (ELEMENT_DISABLED / QUOTA_EXCEEDED / NAVIGATION_ERROR) + F19 RPC_TIMEOUT hint
        const f13MissingCid = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-nope', method: 'tabs.list', params: {} },
        });
        const f4Http = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'dom.click', params: { tabId: 1, selector: '#dis' } },
        });
        const f17Http = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'storage.set', params: { tabId: 1, key: 'quota', value: 'x' } },
        });
        const f18Http = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'nav', params: { tabId: 1, url: 'https://nx.invalid/' } },
        });
        const f19Timeout = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-hung', method: 'eval', params: { tabId: 1, code: 'while(1){}' }, timeoutMs: 250 },
        });
        const f19J = JSON.parse(f19Timeout.text);
        assert(
          f13NoExt.status === 503 &&
            f13NoExtJ?.error?.code === 'EXTENSION_OFFLINE' &&
            f13MissingCid.status === 503 &&
            JSON.parse(f13MissingCid.text)?.error?.code === 'EXTENSION_OFFLINE' &&
            f4Http.status === 400 &&
            JSON.parse(f4Http.text)?.error?.code === 'ELEMENT_DISABLED' &&
            f17Http.status === 400 &&
            JSON.parse(f17Http.text)?.error?.code === 'QUOTA_EXCEEDED' &&
            f18Http.status === 400 &&
            JSON.parse(f18Http.text)?.error?.code === 'NAVIGATION_ERROR' &&
            f19Timeout.status === 500 &&
            f19J?.error?.code === 'RPC_TIMEOUT' &&
            typeof f19J?.error?.hint === 'string' &&
            f19J.error.hint.length > 0,
          'F13/F19 与新增结构化错误码映射正确 (EXTENSION_OFFLINE 503 / ELEMENT_DISABLED / QUOTA_EXCEEDED / NAVIGATION_ERROR / RPC_TIMEOUT+hint)',
          `noExt=${f13NoExt.status} missCid=${f13MissingCid.status} f19=${f19Timeout.status}/${f19J?.error?.code}`,
        );

        // F14: 单连接 512 上限打满 cid-f20-hung 后第 513 个立即返回 503 RPC_QUEUE_FULL，且健康备扩展 cid-f20-ok 并发 200 不受饿死
        hungRpcFrames = 0;
        const floodPromises = [];
        for (let i = 0; i < 512; i++) {
          floodPromises.push(
            httpReq(fHttpPort, 'POST', '/v2/rpc', {
              headers: authH,
              body: { clientId: 'cid-f20-hung', method: 'tabs.list', params: {}, timeoutMs: 15000 },
            }).catch(() => ({ status: 0, text: '' })),
          );
        }
        const f14WaitDeadline = Date.now() + 5000;
        while (hungRpcFrames < 512 && Date.now() < f14WaitDeadline) {
          await sleep(15);
        }
        const f14Overflow = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-hung', method: 'tabs.list', params: {}, timeoutMs: 3000 },
        });
        const f14Healthy = await httpReq(fHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { clientId: 'cid-f20-ok', method: 'tabs.list', params: {}, timeoutMs: 3000 },
        });
        hungWs.sock.destroy();
        await Promise.allSettled(floodPromises);
        assert(
          f14Overflow.status === 503 &&
            JSON.parse(f14Overflow.text)?.error?.code === 'RPC_QUEUE_FULL' &&
            f14Healthy.status === 200 &&
            JSON.parse(f14Healthy.text)?.data?.from === 'healthy',
          'F14: 单扩展挂死打满 512 队列立即熔断 503 RPC_QUEUE_FULL，绝不饿死健康备扩展并发 200',
          `overflow=${f14Overflow.status}/${JSON.parse(f14Overflow.text)?.error?.code} healthy=${f14Healthy.status}`,
        );
      } finally {
        try {
          healthyWs?.sock?.destroy();
        } catch {}
        try {
          hungWs?.sock?.destroy();
        } catch {}
        try {
          fBridge.child.kill('SIGKILL');
        } catch {}
      }
    }

    // 20.4 性能与稳定性加固回归（FocusEmulation 并发引用计数、O(1) 环形缓冲、预编码 Mock、WS 握手看门狗）
    {
      const stateMod20 = await import(new URL('../extension/src/state.js', import.meta.url).href);
      const actMod20 = await import(new URL('../extension/src/actions.js', import.meta.url).href);
      const cdpMod20 = await import(new URL('../extension/src/cdp.js', import.meta.url).href);
      const wsMod20 = await import(new URL('../extension/src/ws-client.js', import.meta.url).href);

      const prevChrome20b = globalThis.chrome;
      const cdpSeq = [];
      let evtCb = null;
      let fulfillCaptured = null;
      globalThis.chrome = {
        tabs: {
          get: async (id) => ({ id, windowId: 1, active: true, status: 'complete', discarded: false, frozen: false }),
        },
        scripting: {
          executeScript: async () => [{ frameId: 0, result: { activeTag: 'input', focusedEditable: true, hasFocus: true } }],
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          getTargets: async () => [{ tabId: 2099, attached: true }],
          sendCommand: async ({ tabId }, method, params) => {
            cdpSeq.push({ tabId, method, params });
            if (method === 'Input.insertText') await sleep(25);
            if (method === 'Fetch.fulfillRequest') fulfillCaptured = params;
            return {};
          },
          onEvent: { addListener: (fn) => (evtCb = fn) },
          onDetach: { addListener: () => {} },
        },
      };
      try {
        // 并发重叠 type + press 同 Tab：FocusEmulation 仅在 0->1 开启一次、1->0 关闭一次，绝不过早失焦
        await Promise.all([
          actMod20.handleActionRpc('type', { tabId: 2099, text: 'hi' }),
          actMod20.handleActionRpc('press', { tabId: 2099, key: 'Enter' }),
        ]);
        const emuCalls = cdpSeq.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled').map((c) => c.params?.enabled);
        const refCleared = !stateMod20.focusEmulationRefCount.has(2099);

        // O(1) head 游标环形缓冲（netState / consoleState）压满 3 倍容量后读取严格保序、无残留并可清空
        cdpMod20.registerDebuggerListeners();
        await cdpMod20.handleCdpRpc('net.start', { tabId: 2099, max: 20 });
        await cdpMod20.handleCdpRpc('console.start', { tabId: 2099, max: 20 });
        for (let i = 1; i <= 65; i++) {
          evtCb({ tabId: 2099 }, 'Network.requestWillBeSent', {
            requestId: `req-${i}`,
            request: { url: `https://ring.test/${i}`, method: 'GET' },
            type: 'Fetch',
          });
          evtCb({ tabId: 2099 }, 'Runtime.consoleAPICalled', {
            type: 'log',
            args: [{ value: `log-${i}` }],
          });
        }
        const netList = await cdpMod20.handleCdpRpc('net.list', { tabId: 2099, limit: 50 });
        const conList = await cdpMod20.handleCdpRpc('console.list', { tabId: 2099, limit: 50 });
        const ns2099 = stateMod20.netState.get(2099);
        const netCleared = await cdpMod20.handleCdpRpc('net.list', { tabId: 2099, clear: true });
        const netAfterClear = await cdpMod20.handleCdpRpc('net.list', { tabId: 2099 });

        // 预编码 Mock 规则命中直接透传预编码 Base64 与状态码
        await cdpMod20.handleCdpRpc('mock.add', {
          tabId: 2099,
          urlPattern: '*ring.test/mock*',
          status: 202,
          headers: { 'x-mock': 'pre' },
          body: 'hello-预编码',
        });
        evtCb({ tabId: 2099 }, 'Fetch.requestPaused', {
          requestId: 'fp-2099',
          request: { url: 'https://ring.test/mock/1', method: 'GET', headers: {} },
        });
        const decodedMockBody = fulfillCaptured?.body ? Buffer.from(fulfillCaptured.body, 'base64').toString('utf8') : '';

        // ws-client connectTimer 握手看门狗在 clearTimers 时可靠清理
        wsMod20.clearTimers();
        const noDanglingConnectTimer = stateMod20.wsState.connectTimer === null;

        assert(
          emuCalls.join(',') === 'true,false' &&
            refCleared &&
            netList.items.length === 20 &&
            netList.items[0].requestId === 'req-46' &&
            netList.items[19].requestId === 'req-65' &&
            ns2099.byId.size === 0 &&
            netCleared.count === 20 &&
            netAfterClear.items.length === 0 &&
            conList.items.length === 20 &&
            conList.items[0].text === 'log-46' &&
            conList.items[19].text === 'log-65' &&
            fulfillCaptured?.responseCode === 202 &&
            decodedMockBody === 'hello-预编码' &&
            noDanglingConnectTimer,
          '性能与稳定性回归：FocusEmulation 并发引用计数、O(1) 环形淘汰保序、Mock 预编码与 WS 看门狗全部通过',
          `emu=${emuCalls.join(',')} net=${netList.items[0]?.requestId}..${netList.items[19]?.requestId} con=${conList.items[0]?.text}..${conList.items[19]?.text} mock=${fulfillCaptured?.responseCode}/${decodedMockBody}`,
        );
      } finally {
        stateMod20.clearTabState(2099);
        globalThis.chrome = prevChrome20b;
      }
    }
  }

  if (!extHttp) {
    console.log('\n[21] v2.2.3 审计安全加固、WS 状态机、直链转封与 Diff 抗抖动回归');
    const netMod21 = await import('node:net');
    const allocFreePort21 = () =>
      new Promise((resolvePort, rejectPort) => {
        const srv = netMod21.createServer();
        srv.once('error', rejectPort);
        srv.listen(0, '127.0.0.1', () => {
          const port = srv.address().port;
          srv.close(() => resolvePort(port));
        });
      });

    // 21.1 P0-1 跨连接响应伪造拦截 + 随机 RPC ID + P0-2 默认隔离配对态 + 热晋升 + 错误契约
    {
      const sWsPort = await allocFreePort21();
      const sHttpPort = await allocFreePort21();
      const sDir = join(TEST_STATE_DIR, 'sec21');
      mkdirSync(sDir, { recursive: true });
      const sTokFile = join(sDir, 'token');
      const sAllowFile = join(sDir, 'allowed-extensions.json');
      const sBridge = await spawnBridge(sWsPort, sHttpPort, ['--token-file', sTokFile, '--allow-ext-file', sAllowFile], {
        BRIDGE_TOKEN_FILE: sTokFile,
      });
      const extReal = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const extSpoof = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const extPending = 'cccccccccccccccccccccccccccccccc';
      let wsReal = null;
      let wsSpoof = null;
      let wsPending = null;
      try {
        const sTok = readFileSync(sTokFile, 'utf8').trim();
        const authH = { authorization: `Bearer ${sTok}`, 'content-type': 'application/json' };

        // (a) 默认 dual 空白名单下无令牌扩展进入 pending_approval 隔离态，不泄露 rpcCount，不可抢 primary
        wsPending = await wsHandshake(sWsPort, { origin: `chrome-extension://${extPending}`, rawOrigin: true });
        const pendingWelcomes = [];
        wsPending.setOnFrame((f) => {
          if (f.opcode !== 0x1) return;
          try {
            const m = JSON.parse(f.payload.toString('utf8'));
            if (m.type === 'welcome') pendingWelcomes.push(m.bridge);
          } catch {}
        });
        wsPending.sendJson({ type: 'hello', version: '2.2.3', clientId: 'cid-pend', ua: 'Mozilla/5.0 Edg/135.0.0.0' });
        await sleep(90);
        const hPending = JSON.parse((await httpReq(sHttpPort, 'GET', '/health', { headers: authH })).text);
        const rpcWhilePending = await httpReq(sHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method: 'tabs.list' },
        });

        // (b) 真实扩展通过首帧 HMAC 鉴权接入，并测试 standby 恶意连接无法伪造在途 RPC 结果
        wsReal = await wsHandshake(sWsPort, { origin: `chrome-extension://${extReal}`, rawOrigin: true });
        let realNonce = '';
        let capturedRpcId = null;
        wsReal.setOnFrame((f) => {
          if (f.opcode !== 0x1) return;
          try {
            const m = JSON.parse(f.payload.toString('utf8'));
            if (m.type === 'auth.challenge' && m.nonce) realNonce = m.nonce;
            if (m.id && m.method === 'dom.wait') {
              capturedRpcId = m.id;
              setTimeout(() => {
                wsReal.sendJson({ id: m.id, ok: true, result: { legit: true, id: m.id } });
              }, 140);
            }
          } catch {}
        });
        await sleep(50);
        const realProof = createHmac('sha256', sTok).update(realNonce).digest('hex');
        wsReal.sendJson({ type: 'hello', version: '2.2.3', clientId: 'cid-real', ua: 'Mozilla/5.0 Edg/135.0.0.0', authProof: realProof });
        await sleep(80);

        wsSpoof = await wsHandshake(sWsPort, {
          origin: `chrome-extension://${extSpoof}`,
          rawOrigin: true,
          extraHeaders: { Authorization: `Bearer ${sTok}` },
        });
        wsSpoof.sendJson({ type: 'hello', version: '2.2.3', clientId: 'cid-standby', ua: 'Mozilla/5.0 Chrome/135.0.0.0' });
        await sleep(60);

        const waitRpcPromise = httpReq(sHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method: 'dom.wait', params: { tabId: 1, selector: '#ok' }, browser: 'edge', timeoutMs: 4000 },
        });
        await sleep(40);
        if (capturedRpcId) {
          wsSpoof.sendJson({ id: capturedRpcId, ok: true, result: { pwned: true } });
          wsPending.sendJson({ id: capturedRpcId, ok: true, result: { pwned: true } });
        }
        const waitRpcRes = await waitRpcPromise;
        const waitRpcJson = JSON.parse(waitRpcRes.text || '{}');
        const idIsHighEntropy = typeof capturedRpcId === 'string' && /^[0-9a-f]{24}$/.test(capturedRpcId);

        // (c) pin-connected 将 pending_approval 原地热晋升为 authenticated（免重连）
        const pinRes = await httpReq(sHttpPort, 'POST', '/allow-ext', {
          headers: authH,
          body: { pinConnected: true },
        });
        const pinJson = JSON.parse(pinRes.text || '{}');
        await sleep(80);
        const hAfterPin = JSON.parse((await httpReq(sHttpPort, 'GET', '/health', { headers: authH })).text);

        const firstPendingWelcome = pendingWelcomes[0];
        const promotedWelcome = pendingWelcomes[pendingWelcomes.length - 1];
        assert(
          firstPendingWelcome?.status === 'pending_approval' &&
            firstPendingWelcome?.rpcCount === undefined &&
            promotedWelcome?.status === 'authenticated' &&
            hPending.extensionCount === 0 &&
            hPending.pendingExtensionCount === 1 &&
            rpcWhilePending.status === 503 &&
            idIsHighEntropy &&
            waitRpcRes.status === 200 &&
            waitRpcJson.data?.legit === true &&
            waitRpcJson.data?.pwned !== true &&
            pinJson.ok === true &&
            pinJson.promoted === 1 &&
            pinJson.allowedIds.includes(extPending) &&
            hAfterPin.pendingExtensionCount === 0 &&
            hAfterPin.extensions.some((e) => e.extId === extPending && e.authState === 'authenticated'),
          'P0-1/P0-2/P0-3: 随机 96-bit RPC ID + p.conn 严格绑定防劫持 + 默认隔离配对态不泄 rpcCount + pin-connected 原地热晋升',
          `pw0=${firstPendingWelcome?.status}/${firstPendingWelcome?.rpcCount} pw1=${promotedWelcome?.status} id=${capturedRpcId} legit=${waitRpcJson.data?.legit} promoted=${pinJson.promoted}`,
        );

        // (d) 错误契约：No tab with id -> 404 TAB_NOT_FOUND；受限页权限报错 -> 400 UNSUPPORTED_PAGE
        wsReal.setOnFrame((f) => {
          if (f.opcode !== 0x1) return;
          try {
            const m = JSON.parse(f.payload.toString('utf8'));
            if (m.id && m.method === 'dom.read') {
              wsReal.sendJson({ id: m.id, ok: false, error: 'No tab with id: 999999.' });
            } else if (m.id && m.method === 'dom.snapshot') {
              wsReal.sendJson({
                id: m.id,
                ok: false,
                error: 'Cannot access contents of url "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/". Extension manifest must request permission.',
              });
            }
          } catch {}
        });
        const errTab404 = await httpReq(sHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method: 'dom.read', params: { tabId: 999999 }, browser: 'edge' },
        });
        const errTab404J = JSON.parse(errTab404.text || '{}');
        const errPage400 = await httpReq(sHttpPort, 'POST', '/v2/rpc', {
          headers: authH,
          body: { method: 'dom.snapshot', params: { tabId: 1 }, browser: 'edge' },
        });
        const errPage400J = JSON.parse(errPage400.text || '{}');
        assert(
          errTab404.status === 404 &&
            errTab404J.error?.code === 'TAB_NOT_FOUND' &&
            errTab404J.error?.retryable === false &&
            errPage400.status === 400 &&
            errPage400J.error?.code === 'UNSUPPORTED_PAGE' &&
            errPage400J.error?.retryable === false,
          '错误契约：No tab with id -> 404 TAB_NOT_FOUND，受限页权限报错 -> 400 UNSUPPORTED_PAGE',
          `tab=${errTab404.status}/${errTab404J.error?.code} page=${errPage400.status}/${errPage400J.error?.code}`,
        );
      } finally {
        try { wsReal?.sock?.destroy(); } catch {}
        try { wsSpoof?.sock?.destroy(); } catch {}
        try { wsPending?.sock?.destroy(); } catch {}
        sBridge.child.kill('SIGKILL');
      }
    }

    // 21.2 ws-lite 严格 RFC6455 状态机（未掩码/未知 opcode/分片插入新帧 -> 1002；非法 UTF-8 -> 1007）
    {
      const wPort = await allocFreePort21();
      const { createWsServer } = await import('./ws-lite.mjs');
      const wsSrv = createWsServer({ host: '127.0.0.1', port: wPort, allowOrigin: () => true });
      await new Promise((r) => wsSrv.server.once('listening', r));
      const runWsBadFrame = async (rawBufs) => {
        const c = await wsHandshake(wPort, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rawOrigin: true });
        let closeCode = 0;
        const closedP = new Promise((r) => {
          c.setOnFrame((f) => {
            if (f.opcode === 0x8 && f.payload.length >= 2) closeCode = f.payload.readUInt16BE(0);
          });
          c.sock.once('close', () => r(closeCode));
          setTimeout(() => r(closeCode), 600);
        });
        for (const buf of rawBufs) c.sock.write(buf);
        const code = await closedP;
        try { c.sock.destroy(); } catch {}
        return code;
      };
      try {
        const cUnmasked = await runWsBadFrame([frame(0x1, 'hi', { fin: true, mask: false })]);
        const cBadOp = await runWsBadFrame([frame(0x3, 'hi', { fin: true, mask: true })]);
        const cFragOverlap = await runWsBadFrame([
          frame(0x1, 'part1', { fin: false, mask: true }),
          frame(0x1, 'overlap', { fin: true, mask: true }),
        ]);
        const cBadUtf8 = await runWsBadFrame([frame(0x1, Buffer.from([0xff, 0xfe, 0xfd]), { fin: true, mask: true })]);
        assert(
          cUnmasked === 1002 && cBadOp === 1002 && cFragOverlap === 1002 && cBadUtf8 === 1007,
          'ws-lite 严格状态机：未掩码/未知 opcode/分片重叠返回 1002，非法 UTF-8 返回 1007',
          `unmasked=${cUnmasked} badOp=${cBadOp} frag=${cFragOverlap} utf8=${cBadUtf8}`,
        );
      } finally {
        await new Promise((r) => wsSrv.server.close(r));
      }
    }

    // 21.3 client.mjs 非幂等 POST 遇 reusedSocket 断连绝不自动重发
    {
      let postHits = 0;
      const flakyPort = await allocFreePort21();
      const flakySrv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && req.url === '/rpc') {
          postHits++;
          req.resume();
          req.once('end', () => req.socket.destroy());
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => flakySrv.listen(flakyPort, '127.0.0.1', r));
      const origBridgeHttp = process.env.BRIDGE_HTTP;
      process.env.BRIDGE_HTTP = `http://127.0.0.1:${flakyPort}`;
      try {
        const clientMod21 = await import(`./client.mjs?v223test=${Date.now()}`);
        await clientMod21.health().catch(() => {});
        let postErr = null;
        try {
          await clientMod21.rpc('dom.click', { tabId: 1, selector: '#pay' }, 2000);
        } catch (e) {
          postErr = e;
        }
        clientMod21.closeHttpPool();
        assert(
          postHits === 1 && !!postErr,
          'client.mjs 非幂等 POST /rpc 遇 reusedSocket 断连不重复提交',
          `postHits=${postHits} err=${postErr?.code || postErr?.message || ''}`,
        );
      } finally {
        if (origBridgeHttp === undefined) delete process.env.BRIDGE_HTTP;
        else process.env.BRIDGE_HTTP = origBridgeHttp;
        await new Promise((r) => flakySrv.close(r));
      }
    }

    // 21.4 snapshot diff 亚像素抗抖动 + baselineReason + detachAllTabs keepRefs=true + page.fetch URL 校验
    {
      const snapMod21 = await import('../extension/src/snapshot.js');
      const stateMod21 = await import('../extension/src/state.js');
      const cdpMod21 = await import('../extension/src/cdp.js');

      const baseSnap = {
        url: 'https://diff21.test/',
        maxItems: 20,
        items: [
          { ref: 'e1', tag: 'input', role: 'textbox', selector: '#name', value: 'A', x: 100, y: 118, w: 200, h: 30, inViewport: true },
          { ref: 'e2', tag: 'button', role: 'button', selector: '#save', text: 'Save', x: 100, y: 162, w: 80, h: 32, inViewport: true },
        ],
      };
      const dBase = snapMod21.computeSnapshotDiff(null, baseSnap);
      const jitterSnap = {
        url: 'https://diff21.test/',
        maxItems: 20,
        items: [
          { ref: 'e1', tag: 'input', role: 'textbox', selector: '#name', value: 'B', x: 100, y: 117, w: 200, h: 30, inViewport: true },
          { ref: 'e2', tag: 'button', role: 'button', selector: '#save', text: 'Save', x: 100, y: 160, w: 80, h: 32, inViewport: true },
        ],
      };
      const dJitter = snapMod21.computeSnapshotDiff(dBase._cacheEntry, jitterSnap);
      const dReset = snapMod21.computeSnapshotDiff(dJitter._cacheEntry, { ...jitterSnap, maxItems: 30 });

      const prevChrome21 = globalThis.chrome;
      stateMod21.setSnapshotRefs(2101, new Map([['e1', baseSnap.items[0]]]));
      stateMod21.setSnapshotCache(2101, dBase._cacheEntry);
      stateMod21.attached.add(2101);
      globalThis.chrome = {
        debugger: {
          getTargets: async () => [{ tabId: 2101, attached: true }],
          detach: async () => {},
        },
        tabs: {
          get: async () => ({ id: 2101, url: 'https://diff21.test/', discarded: false, frozen: false }),
        },
      };
      let fetchSchemeErr = '';
      try {
        await cdpMod21.detachAllTabs();
        try {
          await snapMod21.handleSnapshotRpc('page.fetch', { tabId: 2101, url: 'ht!tp://bad url' });
        } catch (e) {
          fetchSchemeErr = String(e?.message || e);
        }
      } finally {
        globalThis.chrome = prevChrome21;
      }
      const refsKept = stateMod21.snapshotRefs.has(2101) && stateMod21.snapshotCache.has(2101);
      stateMod21.clearTabState(2101);

      assert(
        dBase.baseline === true &&
          dBase.baselineReason === 'no-cache' &&
          dJitter.baseline === false &&
          dJitter.changed.length === 1 &&
          dJitter.changed[0].selector === '#name' &&
          dJitter.unchangedCount === 1 &&
          dReset.baseline === true &&
          dReset.baselineReason === 'params-changed' &&
          Array.isArray(dReset.changedParams) &&
          dReset.changedParams.includes('maxItems') &&
          refsKept &&
          /^UNSUPPORTED_URL_SCHEME\b/.test(fetchSchemeErr),
        'snapshot diff 忽略 1–2px 亚像素抖动并暴露 baselineReason/changedParams、detachAllTabs 保留 refs、page.fetch 拒非法 scheme',
        `changed=${dJitter.changed.length} unchanged=${dJitter.unchangedCount} reason=${dReset.baselineReason}/${dReset.changedParams} refsKept=${refsKept}`,
      );
    }
  }

  console.log('\n[22] 性能与稳定性专项回归（控制帧优先、bufferedAmount、SW 休眠恢复、light_net 预算、focus 卸载竞态、HLS remux）');
  {
    // 22.1 ws-lite 16–64KB 单写快路径 + 背压下控制帧优先放行
    {
      const { WsConnection } = await import('./ws-lite.mjs');
      let writes = 0;
      let corks = 0;
      const fakeSock = {
        destroyed: false,
        writable: true,
        writableLength: 0,
        setNoDelay() {},
        on() {},
        once() {},
        write() {
          writes++;
          return true;
        },
        cork() {
          corks++;
        },
        uncork() {},
        end() {},
        destroy() {},
      };
      const conn22 = new WsConnection(fakeSock, {}, { maxPayload: 1024 * 1024 });
      const ok24k = conn22.send(JSON.stringify({ id: 'r1', data: 'x'.repeat(24000) }));
      const singleWriteFast = ok24k && writes === 1 && corks === 0;
      fakeSock.writableLength = conn22.maxPayload * 2 + 512;
      const normalBlocked = !conn22.send('{"id":"r2"}') && conn22.lastSendError === 'BACKPRESSURE';
      const controlAllowed = conn22.send('{"type":"pong"}', { priority: 'control' });
      fakeSock.writableLength = conn22.maxPayload * 2 + 2 * 1024 * 1024;
      const controlHardBlocked = !conn22.send('{"type":"pong"}', { priority: 'control' }) && conn22.lastSendError === 'BACKPRESSURE';
      assert(
        singleWriteFast && normalBlocked && controlAllowed && controlHardBlocked,
        'ws-lite 24KB 走单写零 cork 快路径，背压时普通 RPC 拒发而控制帧在 1MB 预留内放行',
        `writes=${writes} corks=${corks} normalBlocked=${normalBlocked} ctrlOk=${controlAllowed} ctrlHard=${controlHardBlocked}`,
      );
    }

    // 22.2 ws-client 出站 bufferedAmount 背压保护
    {
      const wsClient22 = await import('../extension/src/ws-client.js');
      const stateMod22 = await import('../extension/src/state.js');
      const prevSocket = stateMod22.wsState.socket;
      const prevWsGlobal = globalThis.WebSocket;
      const sentFrames = [];
      const mockSock = {
        readyState: 1,
        bufferedAmount: 20 * 1024 * 1024, // > 16MB soft cap, < 32MB hard cap
        send(raw) {
          sentFrames.push(JSON.parse(raw));
        },
      };
      globalThis.WebSocket = { OPEN: 1 };
      stateMod22.wsState.socket = mockSock;
      try {
        const ctrlOk = wsClient22.send({ type: 'pong', t: 1 }, mockSock);
        const bigRpcRes = wsClient22.send({ id: 'rpc_bp_1', ok: true, result: { data: 'A'.repeat(8000) } }, mockSock);
        const bpReply = sentFrames.find((m) => m.id === 'rpc_bp_1');
        mockSock.bufferedAmount = 40 * 1024 * 1024; // > 32MB hard cap
        const hardDrop = !wsClient22.send({ type: 'pong', t: 2 }, mockSock);
        assert(
          ctrlOk && !bigRpcRes && bpReply?.ok === false && bpReply?.errorCode === 'RPC_QUEUE_FULL' && hardDrop,
          'ws-client 出站 bufferedAmount 超软上限时拦截大 RPC 并返回 RPC_QUEUE_FULL、控制帧放行、超硬上限拒发',
          `ctrlOk=${ctrlOk} bigRpcRes=${bigRpcRes} bpCode=${bpReply?.errorCode} hardDrop=${hardDrop}`,
        );
      } finally {
        stateMod22.wsState.socket = prevSocket;
        globalThis.WebSocket = prevWsGlobal;
      }
    }

    // 22.3 snapshotRefs / snapshotCache 跨 MV3 SW 休眠持久化与惰性恢复
    {
      const stateMod22 = await import('../extension/src/state.js');
      const snapMod22 = await import('../extension/src/snapshot.js');
      const prevChrome22 = globalThis.chrome;
      const sessionBag = new Map();
      const tabId22 = 2203;
      globalThis.chrome = {
        storage: {
          session: {
            get: async (key) => {
              if (typeof key === 'string') return sessionBag.has(key) ? { [key]: sessionBag.get(key) } : {};
              return {};
            },
            set: async (obj) => {
              for (const [k, v] of Object.entries(obj || {})) sessionBag.set(k, v);
            },
            remove: async (keys) => {
              const arr = Array.isArray(keys) ? keys : [keys];
              for (const k of arr) sessionBag.delete(k);
            },
          },
        },
        tabs: {
          get: async () => ({ id: tabId22, url: 'https://sw22.test/', discarded: false, frozen: false }),
        },
        scripting: {
          executeScript: async () => [
            {
              frameId: 0,
              result: {
                url: 'https://sw22.test/',
                title: 'SW22',
                viewport: { w: 1280, h: 720 },
                items: [
                  { idx: 1, ref: 'e1', tag: 'button', role: 'button', text: 'Go', selector: '#go', inViewport: true, x: 50, y: 50, w: 60, h: 30 },
                ],
                totalFound: 1,
                frameCount: 0,
              },
            },
          ],
        },
      };
      try {
        const snap1 = await snapMod22.handleSnapshotRpc('dom.snapshot', { tabId: tabId22, max: 20, includeFrames: false });
        // 等待 fire-and-forget session 持久化落盘（微任务）
        await new Promise((r) => setTimeout(r, 20));
        // 模拟 MV3 Service Worker 重启：清空内存 Map，保留 chrome.storage.session
        stateMod22.snapshotRefs.delete(tabId22);
        stateMod22.snapshotCache.delete(tabId22);
        const resolvedAfterSleep = await snapMod22.handleSnapshotRpc('dom.resolveRef', { tabId: tabId22, ref: 'e1' });
        const diffAfterSleep = await snapMod22.handleSnapshotRpc('dom.snapshot', {
          tabId: tabId22,
          max: 20,
          includeFrames: false,
          diff: true,
        });
        // keepRefs=true 保留 session，keepRefs=false 彻底清除 session
        stateMod22.clearTabState(tabId22, { keepRefs: true });
        await new Promise((r) => setTimeout(r, 10));
        const keptAfterDetach = sessionBag.has(`ae_snap_tab_${tabId22}`);
        stateMod22.clearTabState(tabId22, { keepRefs: false });
        await new Promise((r) => setTimeout(r, 10));
        const clearedOnClose = !sessionBag.has(`ae_snap_tab_${tabId22}`);
        assert(
          snap1?.items?.length === 1 &&
            resolvedAfterSleep?.selector === '#go' &&
            diffAfterSleep?.baseline === false &&
            diffAfterSleep?.unchangedCount === 1 &&
            keptAfterDetach &&
            clearedOnClose,
          'MV3 SW 休眠后 dom.resolveRef 与 dom.snapshot(diff) 从 chrome.storage.session 惰性无感恢复并随关页清理',
          `ref=${resolvedAfterSleep?.selector} baseline=${diffAfterSleep?.baseline} unchanged=${diffAfterSleep?.unchangedCount} kept=${keptAfterDetach} cleared=${clearedOnClose}`,
        );
      } finally {
        globalThis.chrome = prevChrome22;
      }
    }

    // 22.4 light_net 总字符预算环形淘汰（防止 SPA 长期驻留吃爆页内内存）
    {
      const netMod22 = await import('../extension/src/network.js');
      const prevWin22 = globalThis.window;
      const prevLoc22 = globalThis.location;
      const prevXhr22 = globalThis.XMLHttpRequest;
      const fakeWin = {
        fetch: async (url) => ({
          status: 200,
          ok: true,
          headers: new Map([['content-type', 'application/json']]),
          clone() {
            return {
              text: async () => JSON.stringify({ url, pad: 'B'.repeat(5000) }),
            };
          },
        }),
      };
      globalThis.window = fakeWin;
      globalThis.location = { href: 'https://net22.test/' };
      globalThis.XMLHttpRequest = { prototype: { open() {}, send() {} } };
      try {
        const startRes = netMod22.pageLightNetInstallFunc({ max: 200, maxBodyChars: 6000, maxTotalChars: 24000, clear: true });
        for (let i = 0; i < 12; i++) {
          await fakeWin.fetch(`https://net22.test/api/item?i=${i}`);
        }
        await new Promise((r) => setTimeout(r, 30));
        const readRes = netMod22.pageLightNetReadFunc({ clear: false });
        // 再收紧预算且 clear=false，应立即触发修剪
        netMod22.pageLightNetInstallFunc({ max: 200, maxBodyChars: 6000, maxTotalChars: 16384, clear: false });
        const tightened = netMod22.pageLightNetReadFunc({ clear: true });
        assert(
          startRes.maxTotalChars === 24000 &&
            readRes.totalChars <= 24000 &&
            readRes.evictedByBudget >= 7 &&
            readRes.items.length <= 5 &&
            tightened.totalChars <= 16384 &&
            tightened.items.length < readRes.items.length,
          'light_net maxTotalChars 总预算自动 FIFO 淘汰并支持 clear=false 动态收紧',
          `total=${readRes.totalChars} evicted=${readRes.evictedByBudget} count=${readRes.items.length} tightened=${tightened.totalChars}/${tightened.items.length}`,
        );
      } finally {
        globalThis.window = prevWin22;
        globalThis.location = prevLoc22;
        globalThis.XMLHttpRequest = prevXhr22;
      }
    }

    // 22.5 withFocusEmulation 卸载竞态：中途 detach 不得重挂 debugger 也不得关闭新会话模拟态
    {
      const stateMod22 = await import('../extension/src/state.js');
      const actMod22 = await import('../extension/src/actions.js');
      const prevChrome22 = globalThis.chrome;
      const tabId22 = 2205;
      let attachCalls = 0;
      const focusCalls = [];
      globalThis.chrome = {
        debugger: {
          attach: async () => {
            attachCalls++;
          },
          detach: async () => {},
          sendCommand: async ({ tabId }, method, params) => {
            if (method === 'Emulation.setFocusEmulationEnabled') {
              focusCalls.push({ tabId, enabled: params?.enabled });
            }
            return {};
          },
        },
      };
      try {
        stateMod22.clearTabState(tabId22);
        let releaseFirst;
        const firstDone = actMod22.withFocusEmulation(
          tabId22,
          () => new Promise((r) => {
            releaseFirst = r;
          }),
        );
        await new Promise((r) => setTimeout(r, 15));
        // 模拟中途 debugger 卸载，随后无重新附着直接结束 first
        stateMod22.clearTabState(tabId22, { keepRefs: true });
        const attachBeforeRelease = attachCalls;
        releaseFirst('done1');
        await firstDone;
        const noReattach = attachCalls === attachBeforeRelease && focusCalls.filter((c) => c.enabled === false).length === 0;

        // 模拟中途卸载后立刻进入新会话 entry2，旧会话结束不得关闭 entry2 的焦点模拟
        focusCalls.length = 0;
        let releaseA;
        let releaseB;
        const pA = actMod22.withFocusEmulation(tabId22, () => new Promise((r) => { releaseA = r; }));
        await new Promise((r) => setTimeout(r, 15));
        stateMod22.clearTabState(tabId22, { keepRefs: true });
        const pB = actMod22.withFocusEmulation(tabId22, () => new Promise((r) => { releaseB = r; }));
        await new Promise((r) => setTimeout(r, 15));
        releaseA('A');
        await pA;
        const disableWhileBActive = focusCalls.filter((c) => c.enabled === false).length;
        releaseB('B');
        await pB;
        const disableAfterB = focusCalls.filter((c) => c.enabled === false).length;
        assert(
          noReattach && disableWhileBActive === 0 && disableAfterB === 1,
          'withFocusEmulation 卸载竞态：旧会话清理既不意外重挂 debugger 也不关闭新会话模拟态',
          `noReattach=${noReattach} whileB=${disableWhileBActive} afterB=${disableAfterB}`,
        );
      } finally {
        stateMod22.clearTabState(tabId22);
        globalThis.chrome = prevChrome22;
      }
    }

    // 22.6 本地 .m3u8 HLS + ffmpeg remux 端到端链路校验
    {
      const { spawnSync } = await import('node:child_process');
      const ffProbe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 4000 });
      if (ffProbe.status === 0) {
        const hlsDir = join(TEST_STATE_DIR, 'hls_test');
        mkdirSync(hlsDir, { recursive: true });
        const tsPath = join(hlsDir, 'seg0.ts');
        const outMp3 = join(hlsDir, 'out.mp3');
        const genTs = spawnSync(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', '-c:a', 'aac', '-f', 'mpegts', tsPath],
          { encoding: 'utf8', timeout: 8000 },
        );
        const tsBuf = genTs.status === 0 && existsSync(tsPath) ? readFileSync(tsPath) : null;
        let hlsOk = false;
        let hlsDetail = `genStatus=${genTs.status}`;
        if (tsBuf && tsBuf.length > 500) {
          const hlsSrv = http.createServer((req, res) => {
            if (req.url === '/index.m3u8') {
              res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
              res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:0.4,\nseg0.ts\n#EXT-X-ENDLIST\n');
              return;
            }
            if (req.url === '/seg0.ts') {
              res.writeHead(200, { 'content-type': 'video/mp2t' });
              res.end(tsBuf);
              return;
            }
            res.writeHead(404);
            res.end();
          });
          await new Promise((r) => hlsSrv.listen(0, '127.0.0.1', r));
          const hlsPort = hlsSrv.address().port;
          try {
            const remuxStatus = await new Promise((resolve) => {
              const p = spawn(
                'ffmpeg',
                ['-y', '-protocol_whitelist', 'http,tcp,crypto', '-i', `http://127.0.0.1:${hlsPort}/index.m3u8`, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', outMp3],
                { stdio: 'ignore' },
              );
              const t = setTimeout(() => {
                try { p.kill('SIGKILL'); } catch {}
                resolve('timeout');
              }, 10000);
              p.once('exit', (code) => {
                clearTimeout(t);
                resolve(code);
              });
              p.once('error', () => {
                clearTimeout(t);
                resolve('error');
              });
            });
            const outSize = existsSync(outMp3) ? statSync(outMp3).size : 0;
            hlsOk = remuxStatus === 0 && outSize > 1000;
            hlsDetail = `remuxStatus=${remuxStatus} outSize=${outSize}`;
          } finally {
            await new Promise((r) => hlsSrv.close(r));
          }
        }
        assert(hlsOk, '本地 .m3u8 HLS + ffmpeg remux 端到端转封装生成有效音频文件', hlsDetail);
      } else {
        console.log('  - skip 22.6: local ffmpeg not available');
      }
    }
  }

  console.log('\n[23] v2.3.0 AI 任务标签组（chrome.tabGroups）与零黄条动作录制器回归');
  {
    // 23.1 extension/src/tabs.js: normalizeGroupColor / buildAgentGroupTitle + tab.group / tab.ungroup / tab.groups
    const tabsMod23 = await import(new URL('../extension/src/tabs.js', import.meta.url).href);
    const cValid = tabsMod23.normalizeGroupColor('PURPLE', 'ignored');
    const cHash1 = tabsMod23.normalizeGroupColor('not-a-color', 'worker-alpha');
    const cHash2 = tabsMod23.normalizeGroupColor('', 'worker-alpha');
    const tLabel = tabsMod23.buildAgentGroupTitle({ label: '电商比价', agentId: 'mcp-999-abcd' });
    const tMcp = tabsMod23.buildAgentGroupTitle({ agentId: 'mcp-12345-xy9z' });
    const tExplicit = tabsMod23.buildAgentGroupTitle({ title: '自定义组', label: 'ignored', agentId: 'ignored' });
    assert(
      cValid === 'purple' &&
        tabsMod23.TAB_GROUP_COLORS.includes(cHash1) &&
        cHash1 === cHash2 &&
        tLabel === 'Agent: 电商比价' &&
        tMcp === 'Agent: mcp-xy9z' &&
        tExplicit === '自定义组',
      'v2.3.0 标签组标题与颜色归一化（确定性哈希回退 + mcp- 短 ID 压缩）正确',
      `cValid=${cValid} cHash=${cHash1} tLabel=${tLabel} tMcp=${tMcp}`,
    );

    const prevChrome23 = globalThis.chrome;
    try {
      const mockTabs23 = new Map([
        [101, { id: 101, windowId: 10, active: false, title: 'T1', url: 'https://a.example/', groupId: -1 }],
        [102, { id: 102, windowId: 10, active: false, title: 'T2', url: 'https://b.example/', groupId: -1 }],
      ]);
      const mockGroups23 = new Map();
      let nextGid23 = 700;
      globalThis.chrome = {
        tabs: {
          async get(id) {
            const t = mockTabs23.get(id);
            if (!t) throw new Error('missing tab');
            return { ...t };
          },
          async query() {
            return [...mockTabs23.values()].map((t) => ({ ...t }));
          },
          async group(opts) {
            const gid = opts.groupId != null ? opts.groupId : ++nextGid23;
            if (!mockGroups23.has(gid)) {
              mockGroups23.set(gid, { id: gid, windowId: 10, title: '', color: 'grey', collapsed: false });
            }
            const list = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
            for (const id of list) {
              const t = mockTabs23.get(id);
              if (t) t.groupId = gid;
            }
            return gid;
          },
          async ungroup(ids) {
            const list = Array.isArray(ids) ? ids : [ids];
            for (const id of list) {
              const t = mockTabs23.get(id);
              if (t) t.groupId = -1;
            }
          },
        },
        tabGroups: {
          async query(q = {}) {
            return [...mockGroups23.values()].filter((g) => {
              if (q.windowId != null && g.windowId !== q.windowId) return false;
              if (q.title && g.title !== q.title) return false;
              if (q.color && g.color !== q.color) return false;
              return true;
            });
          },
          async update(gid, props) {
            const g = mockGroups23.get(gid);
            if (g) Object.assign(g, props);
            return g;
          },
        },
      };

      const g1 = await tabsMod23.handleTabRpc('tab.group', { tabId: 101, label: 'research', color: 'cyan' });
      const g2 = await tabsMod23.handleTabRpc('tab.group', { tabId: 102, label: 'research' });
      const glist = await tabsMod23.handleTabRpc('tab.groups', {});
      const tlist23 = await tabsMod23.handleTabRpc('tabs.list', {});
      const ug1 = await tabsMod23.handleTabRpc('tab.ungroup', { tabIds: [101, 102] });
      const afterUgGroupId = mockTabs23.get(101).groupId;
      // 并发建组互斥：同窗口同标题并发 tab.group 必须单飞串行，只创建 1 个分组不重复建组
      const origGroup = globalThis.chrome.tabs.group;
      globalThis.chrome.tabs.group = async (opts) => {
        await sleep(25);
        return await origGroup(opts);
      };
      const [cg1, cg2] = await Promise.all([
        tabsMod23.handleTabRpc('tab.group', { tabId: 101, label: 'parallel-race', color: 'purple' }),
        tabsMod23.handleTabRpc('tab.group', { tabId: 102, label: 'parallel-race', color: 'purple' }),
      ]);
      const glistRace = await tabsMod23.handleTabRpc('tab.groups', { title: 'Agent: parallel-race' });
      assert(
        g1.grouped === true &&
          g1.groupId === 701 &&
          g1.title === 'Agent: research' &&
          g1.color === 'cyan' &&
          g1.reused === false &&
          g2.grouped === true &&
          g2.groupId === 701 &&
          g2.reused === true &&
          glist.count === 1 &&
          glist.groups[0].tabIds.length === 2 &&
          tlist23.find((x) => x.id === 101)?.groupId === 701 &&
          ug1.ungrouped === true &&
          ug1.count === 2 &&
          afterUgGroupId === -1 &&
          cg1.grouped === true &&
          cg2.grouped === true &&
          cg1.groupId === cg2.groupId &&
          cg1.reused === false &&
          cg2.reused === true &&
          glistRace.count === 1 &&
          glistRace.groups[0].tabIds.length === 2,
        'v2.3.0 tab.group 同名复用、并发建组互斥、tab.groups 聚合 tabIds、tabs.list 暴露 groupId 与 tab.ungroup 全链路通过',
        `g1=${JSON.stringify(g1)} g2=${JSON.stringify(g2)} cg1=${JSON.stringify(cg1)} cg2=${JSON.stringify(cg2)}`,
      );
    } finally {
      globalThis.chrome = prevChrome23;
    }

    // 23.2 bridge.mjs tab.claim + config.update(autoTabGroup) + tab.release 自动 ungroup 集成验证
    if (mainBridge) {
      const tok23 = existsSync(TEST_TOKEN_FILE) ? readFileSync(TEST_TOKEN_FILE, 'utf8').trim() : '';
      const grpExt = await wsHandshake(WS_PORT, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rawOrigin: true });
      const grpRpcLog = [];
      let nextBridgeGid = 880;
      let grpNonce = '';
      grpExt.setOnFrame((f) => {
        if (!f || f.opcode !== 0x1) return;
        try {
          const m = JSON.parse(f.payload.toString('utf8'));
          if (m.type === 'auth.challenge' && m.nonce) {
            grpNonce = m.nonce;
            return;
          }
          if (!m.id) return;
          grpRpcLog.push({ method: m.method, params: m.params });
          if (m.method === 'tab.create') {
            grpExt.sendJson({ id: m.id, ok: true, result: { id: 901, windowId: 1, url: m.params.url, title: 'New' } });
            return;
          }
          if (m.method === 'tab.keepAwake') {
            grpExt.sendJson({ id: m.id, ok: true, result: { tabId: m.params.tabId, keepAwake: m.params.keepAwake } });
            return;
          }
          if (m.method === 'tab.group') {
            const gid = ++nextBridgeGid;
            grpExt.sendJson({
              id: m.id,
              ok: true,
              result: {
                grouped: true,
                groupId: gid,
                title: m.params.title || `Agent: ${m.params.label || m.params.agentId}`,
                color: m.params.color || 'blue',
                tabIds: [m.params.tabId],
                reused: false,
              },
            });
            return;
          }
          if (m.method === 'tab.ungroup') {
            grpExt.sendJson({ id: m.id, ok: true, result: { ungrouped: true, tabIds: m.params.tabIds || [], count: (m.params.tabIds || []).length } });
            return;
          }
          grpExt.sendJson({ id: m.id, ok: true, result: {} });
        } catch {
          /* ignore */
        }
      });
      try {
        await sleep(60);
        const grpProof = grpNonce && tok23 ? createHmac('sha256', tok23).update(grpNonce).digest('hex') : '';
        grpExt.sendJson({
          type: 'hello',
          version: PKG_VERSION,
          clientId: 'cid-grp-23',
          ua: 'Mozilla/5.0 Edg/135.0.0.0',
          autoTabGroup: false,
          ...(grpProof ? { authProof: grpProof } : {}),
        });
        await sleep(100);
        // 默认 autoTabGroup=false 时不调用 tab.group
        const cNoGrp = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.claim', params: { tabId: 901, label: 'plain' }, agentId: 'ag-23-a', clientId: 'cid-grp-23' },
        });
        const cNoGrpJ = JSON.parse(cNoGrp.text || '{}');
        // 通过 WS config.update 热开启 autoTabGroup=true
        grpExt.sendJson({ type: 'config.update', autoTabGroup: true });
        await sleep(60);
        const cAutoGrp = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.claim', params: { tabId: 902, label: 'grouped-work', groupColor: 'green' }, agentId: 'ag-23-b', clientId: 'cid-grp-23' },
        });
        const cAutoGrpJ = JSON.parse(cAutoGrp.text || '{}');
        // 显式 group:false 覆盖全局 autoTabGroup=true
        const cOptOut = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.claim', params: { tabId: 903, group: false }, agentId: 'ag-23-c', clientId: 'cid-grp-23' },
        });
        const cOptOutJ = JSON.parse(cOptOut.text || '{}');
        // 租约隔离校验：他人调用 tab.group / tab.ungroup / recorder.start 命中 902 必须被 409 拦截
        const intrGroup = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.group', params: { tabIds: [902], title: 'hijack' }, agentId: 'ag-23-intruder', clientId: 'cid-grp-23' },
        });
        const intrUngroup = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.ungroup', params: { tabIds: [902] }, agentId: 'ag-23-intruder', clientId: 'cid-grp-23' },
        });
        const intrRec = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'recorder.start', params: { tabId: 902 }, agentId: 'ag-23-intruder', clientId: 'cid-grp-23' },
        });
        // 释放 902 应确定性等待 tab.ungroup 完成后再返回
        const relAuto = await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.release', params: { tabId: 902 }, agentId: 'ag-23-b', clientId: 'cid-grp-23' },
        });
        const ungrpImmediatelyAfterRelease = grpRpcLog.filter((x) => x.method === 'tab.ungroup').length;
        // 清理其余租约
        await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.release', params: { tabId: 901 }, agentId: 'ag-23-a', clientId: 'cid-grp-23' },
        });
        await httpReq(HTTP_PORT, 'POST', '/rpc', {
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok23}` },
          body: { method: 'tab.release', params: { tabId: 903 }, agentId: 'ag-23-c', clientId: 'cid-grp-23' },
        });
        const grpCalls = grpRpcLog.filter((x) => x.method === 'tab.group');
        const ungrpCalls = grpRpcLog.filter((x) => x.method === 'tab.ungroup');
        assert(
          cNoGrp.status === 200 &&
            !cNoGrpJ?.result?.group &&
            cAutoGrp.status === 200 &&
            cAutoGrpJ?.result?.group?.groupId === 881 &&
            cAutoGrpJ?.result?.lease?.groupId === 881 &&
            cAutoGrpJ?.result?.group?.color === 'green' &&
            cOptOut.status === 200 &&
            !cOptOutJ?.result?.group &&
            intrGroup.status === 409 &&
            intrUngroup.status === 409 &&
            intrRec.status === 409 &&
            relAuto.status === 200 &&
            ungrpImmediatelyAfterRelease === 1 &&
            grpCalls.length === 1 &&
            grpCalls[0].params.tabId === 902 &&
            ungrpCalls.length === 1 &&
            ungrpCalls[0].params.tabIds?.includes(902),
          'v2.3.0 Bridge config.update 热开 autoTabGroup、group:false 覆盖、租约 409 隔离与确定性 release ungroup 全链路通过',
          `intr=${intrGroup.status}/${intrUngroup.status}/${intrRec.status} grpCalls=${grpCalls.length} ungrpNow=${ungrpImmediatelyAfterRelease}`,
        );
      } finally {
        try { grpExt.socket.destroy(); } catch {}
      }
    }

    // 23.3 extension/src/recorder.js 纯函数归一化、密码脱敏、连续输入合并与双格式导出
    const recMod23 = await import(new URL('../extension/src/recorder.js', import.meta.url).href);
    const recSteps = [];
    recMod23.appendRecordedStep(recSteps, { action: 'nav', url: 'https://example.com/login', ts: 1000 });
    recMod23.appendRecordedStep(recSteps, { action: 'nav', url: 'https://example.com/login', ts: 1010 }); // 去重
    recMod23.appendRecordedStep(recSteps, { action: 'dom_click', selector: '#email', locator: { role: 'textbox', label: '邮箱' }, ts: 1100 });
    recMod23.appendRecordedStep(recSteps, { action: 'fill', selector: '#email', locator: { role: 'textbox', label: '邮箱' }, text: 'u', ts: 1200 });
    recMod23.appendRecordedStep(recSteps, { action: 'fill', selector: '#email', locator: { role: 'textbox', label: '邮箱' }, text: 'user@example.com', ts: 1400 });
    recMod23.appendRecordedStep(recSteps, { action: 'fill', selector: '#pwd', locator: { role: 'textbox', label: '密码' }, inputType: 'password', text: 'super-secret-123', ts: 1600 });
    recMod23.appendRecordedStep(recSteps, { action: 'select', selector: '#region', locator: { role: 'combobox', label: '地区' }, value: 'sh', label: '上海', ts: 1800 });
    recMod23.appendRecordedStep(recSteps, { action: 'dom_click', selector: 'button.submit', shadowPath: ['app-root', 'login-card'], locator: { role: 'button', name: '登录', exact: true }, ts: 2000 });
    recMod23.appendRecordedStep(recSteps, { action: 'press', key: 'Enter', ts: 2100 });

    const mcpExp = recMod23.exportStepsAsMcp(recSteps, { tabId: 555 });
    const cliExp = recMod23.exportStepsAsCliBatch(recSteps, { tabId: 555 });
    assert(
      recSteps.length === 6 &&
        recSteps[0].action === 'nav' &&
        recSteps[1].action === 'fill' &&
        recSteps[1].text === 'user@example.com' &&
        recSteps[2].redacted === true &&
        recSteps[2].text === '<PASSWORD_REDACTED>' &&
        !JSON.stringify(mcpExp).includes('super-secret-123') &&
        mcpExp.tab === 555 &&
        mcpExp.steps.length === 6 &&
        mcpExp.steps[1].locator?.label === '邮箱' &&
        !mcpExp.steps[1].selector &&
        mcpExp.steps[4].selector === 'button.submit' &&
        Array.isArray(mcpExp.steps[4].shadowPath) &&
        mcpExp.steps[4].shadowPath.length === 2 &&
        Array.isArray(cliExp) &&
        cliExp.length === 6 &&
        cliExp[0].tab === 555 &&
        cliExp[0].op === 'nav' &&
        cliExp[3].op === 'select' &&
        cliExp[3].label === '上海' &&
        cliExp[5].op === 'press' &&
        cliExp[5].key === 'Enter',
      'v2.3.0 recorder.js 导航去重、点击+输入合并、密码自动脱敏、Shadow DOM 保留与 MCP/CLI 双格式导出全部通过',
      `len=${recSteps.length} mcp=${JSON.stringify(mcpExp.steps)}`,
    );

    // 23.4 recorder.js RPC 受限页拒绝与会话生命周期校验
    const prevChromeRec = globalThis.chrome;
    try {
      const memSession = {};
      let badgeText = '';
      let injectedTabs = [];
      globalThis.chrome = {
        storage: {
          session: {
            async get(k) {
              return { [k]: memSession[k] };
            },
            async set(obj) {
              Object.assign(memSession, obj);
            },
          },
        },
        action: {
          async setBadgeText({ text }) {
            badgeText = text;
          },
          async setBadgeBackgroundColor() {},
        },
        tabs: {
          async get(id) {
            if (id === 301) return { id: 301, url: 'edge://settings' };
            if (id === 302) return { id: 302, url: 'https://demo.example/form' };
            throw new Error('no tab');
          },
        },
        scripting: {
          async executeScript({ target }) {
            injectedTabs.push(target.tabId);
            return [{ result: { installed: true } }];
          },
        },
      };
      recMod23.recorderState.hydrated = false;
      let restrictedErr = '';
      try {
        await recMod23.handleRecorderRpc('recorder.start', { tabId: 301 });
      } catch (e) {
        restrictedErr = String(e?.message || e);
      }
      const stStart = await recMod23.handleRecorderRpc('recorder.start', { tabId: 302 });
      await recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#go', locator: { role: 'button', name: 'Go', exact: true } }, 302);
      const expRes = await recMod23.handleRecorderRpc('recorder.export', { format: 'mcp' });
      const stStop = await recMod23.handleRecorderRpc('recorder.stop', {});
      const stClear = await recMod23.handleRecorderRpc('recorder.clear', {});
      // 注入失败时绝不把 recorderState.active 置为 true（防假录制僵尸态）
      const prevExec = globalThis.chrome.scripting.executeScript;
      globalThis.chrome.scripting.executeScript = async () => {
        throw new Error('Cannot access contents of url');
      };
      let injectFailCaught = false;
      try {
        await recMod23.handleRecorderRpc('recorder.start', { tabId: 302 });
      } catch {
        injectFailCaught = true;
      } finally {
        globalThis.chrome.scripting.executeScript = prevExec;
      }
      const stAfterInjectFail = await recMod23.handleRecorderRpc('recorder.status', {});
      // 单飞并发 hydrate 校验：异步 storage.get 未完成前并发调用不能读到空态
      memSession.ae_recorder_state = { active: true, tabId: 302, startedAt: 1234, startUrl: 'https://demo.example/', lastUrl: 'https://demo.example/', steps: [{ ts: 1, action: 'nav', url: 'https://demo.example/' }] };
      const origGet = globalThis.chrome.storage.session.get;
      globalThis.chrome.storage.session.get = async (k) => {
        await sleep(25);
        return await origGet(k);
      };
      recMod23.recorderState.hydrated = false;
      recMod23.recorderState.active = false;
      recMod23.recorderState.steps = [];
      const [h1, h2] = await Promise.all([recMod23.getRecorderStatus(), recMod23.getRecorderStatus()]);
      await recMod23.handleRecorderRpc('recorder.stop', {});
      await recMod23.handleRecorderRpc('recorder.clear', {});
      assert(
        /内置页|商店页|无法录制/.test(restrictedErr) &&
          stStart.active === true &&
          stStart.count === 1 &&
          badgeText === '' &&
          injectedTabs.includes(302) &&
          expRes.count === 2 &&
          stStop.active === false &&
          stClear.count === 0 &&
          injectFailCaught &&
          stAfterInjectFail.active === false &&
          h1.active === true &&
          h2.active === true &&
          h1.count === 1 &&
          h2.count === 1,
        'v2.3.0 recorder RPC 拒绝内置受限页、注入失败回滚、单飞 hydrate 与录制导出清空全链路通过',
        `err=${restrictedErr} injectFail=${injectFailCaught} h=${h1.count}/${h2.count}`,
      );
    } finally {
      globalThis.chrome = prevChromeRec;
    }

    // 23.5 Snapshot 3.0 重复键列表头插/头删/状态变更内容优先匹配（消除 #n 级联误报）
    const snapMod23 = await import(new URL('../extension/src/snapshot.js', import.meta.url).href);
    const dupBase = snapMod23.computeSnapshotDiff(null, {
      url: 'https://list.example/',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'Alpha', x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Beta', disabled: false, x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e3', tag: 'button', role: 'button', text: 'Gamma', x: 10, y: 180, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
      ],
    });
    // 场景 A：头插 New，原有项坐标不变 -> 仅 New 为 added，Alpha/Beta/Gamma 全为 unchanged
    const dupPrependStatic = snapMod23.computeSnapshotDiff(dupBase._cacheEntry, {
      url: 'https://list.example/',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'New', x: 10, y: 60, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Alpha', x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e3', tag: 'button', role: 'button', text: 'Beta', disabled: false, x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e4', tag: 'button', role: 'button', text: 'Gamma', x: 10, y: 180, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
      ],
    });
    // 场景 B：头插 New 导致原有项整体下移 40px，同时 Beta 置灰 -> added 仅为 New，Alpha/Gamma 仅报 y，Beta 报 disabled+y（不误报 text 变化）
    const dupPrependShift = snapMod23.computeSnapshotDiff(dupBase._cacheEntry, {
      url: 'https://list.example/',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'New', x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Alpha', x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e3', tag: 'button', role: 'button', text: 'Beta', disabled: true, x: 10, y: 180, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e4', tag: 'button', role: 'button', text: 'Gamma', x: 10, y: 220, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
      ],
    });
    // 场景 C：删除首项 Alpha -> removed 精准为 Alpha，Beta/Gamma 仅报 y（不误报删除 Gamma）
    const dupDeleteTop = snapMod23.computeSnapshotDiff(dupBase._cacheEntry, {
      url: 'https://list.example/',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'Beta', disabled: false, x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Gamma', x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: 'ul > li > button' },
      ],
    });
    // 场景 D：真实 DOM :nth-of-type(k) 列表头插（所有兄弟选择器顺移 k->k+1）同样隔离出唯一 added 且零文本误报
    const nthBase = snapMod23.computeSnapshotDiff(null, {
      url: 'https://list.example/nth',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'Alpha', x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: '#list > div:nth-of-type(1) > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Beta', x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: '#list > div:nth-of-type(2) > button' },
      ],
    });
    const nthPrepend = snapMod23.computeSnapshotDiff(nthBase._cacheEntry, {
      url: 'https://list.example/nth',
      items: [
        { ref: 'e1', tag: 'button', role: 'button', text: 'New', x: 10, y: 60, w: 80, h: 30, inViewport: true, selector: '#list > div:nth-of-type(1) > button' },
        { ref: 'e2', tag: 'button', role: 'button', text: 'Alpha', x: 10, y: 100, w: 80, h: 30, inViewport: true, selector: '#list > div:nth-of-type(2) > button' },
        { ref: 'e3', tag: 'button', role: 'button', text: 'Beta', x: 10, y: 140, w: 80, h: 30, inViewport: true, selector: '#list > div:nth-of-type(3) > button' },
      ],
    });
    const shiftAlpha = dupPrependShift.changed.find((c) => c.text === 'Alpha');
    const shiftBeta = dupPrependShift.changed.find((c) => c.text === 'Beta');
    const shiftGamma = dupPrependShift.changed.find((c) => c.text === 'Gamma');
    assert(
      dupPrependStatic.added.length === 1 &&
        dupPrependStatic.added[0].text === 'New' &&
        dupPrependStatic.changed.length === 0 &&
        dupPrependStatic.removed.length === 0 &&
        dupPrependStatic.unchangedCount === 3 &&
        dupPrependShift.added.length === 1 &&
        dupPrependShift.added[0].text === 'New' &&
        dupPrependShift.removed.length === 0 &&
        dupPrependShift.changed.length === 3 &&
        shiftAlpha?.changedFields?.join(',') === 'y' &&
        shiftBeta?.changedFields?.join(',') === 'disabled,y' &&
        shiftGamma?.changedFields?.join(',') === 'y' &&
        dupDeleteTop.added.length === 0 &&
        dupDeleteTop.removed.length === 1 &&
        dupDeleteTop.removed[0].text === 'Alpha' &&
        dupDeleteTop.changed.length === 2 &&
        dupDeleteTop.changed.every((c) => c.changedFields?.join(',') === 'y') &&
        nthPrepend.added.length === 1 &&
        nthPrepend.added[0].text === 'New' &&
        nthPrepend.changed.length === 0 &&
        nthPrepend.unchangedCount === 2,
      'Snapshot 3.0 重复键与 :nth-of-type 列表内容优先桶匹配消除头插/头删级联误报',
      `static=${dupPrependStatic.added.length}/${dupPrependStatic.changed.length}/${dupPrependStatic.unchangedCount} shiftAdded=${dupPrependShift.added.map((x) => x.text)} delRem=${dupDeleteTop.removed.map((x) => x.text)} nth=${nthPrepend.added.map((x) => x.text)}/${nthPrepend.unchangedCount}`,
    );

    // 23.6 稳定性与性能回归：recorder 持久化合并写 + ws-client 硬背压零序列化短路
    {
      const prevChrome236 = globalThis.chrome;
      try {
        let storageWrites = 0;
        const mem236 = {};
        globalThis.chrome = {
          storage: {
            session: {
              async get(k) {
                return { [k]: mem236[k] };
              },
              async set(obj) {
                storageWrites++;
                await sleep(25);
                Object.assign(mem236, obj);
              },
            },
          },
        };
        recMod23.recorderState.hydrated = true;
        recMod23.recorderState.active = true;
        recMod23.recorderState.tabId = 404;
        recMod23.recorderState.steps = [];
        await Promise.all([
          recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#b1' }, 404),
          recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#b2' }, 404),
          recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#b3' }, 404),
          recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#b4' }, 404),
          recMod23.handleRecorderPageEvent({ action: 'dom_click', selector: '#b5' }, 404),
        ]);
        const savedStepsCount = mem236.ae_recorder_state?.steps?.length || 0;
        recMod23.recorderState.active = false;
        recMod23.recorderState.tabId = null;
        recMod23.recorderState.steps = [];

        const wsMod236 = await import(new URL('../extension/src/ws-client.js', import.meta.url).href);
        const stateMod236 = await import(new URL('../extension/src/state.js', import.meta.url).href);
        const prevSock = stateMod236.wsState.socket;
        const prevWsGlobal = globalThis.WebSocket;
        let toJsonCalled = false;
        try {
          if (!globalThis.WebSocket) globalThis.WebSocket = { OPEN: 1 };
          const fakeSock = { readyState: globalThis.WebSocket.OPEN, bufferedAmount: 40 * 1024 * 1024, send() {} };
          stateMod236.wsState.socket = fakeSock;
          const sentUnderHardBp = wsMod236.send(
            {
              id: 'bp-skip-json',
              toJSON() {
                toJsonCalled = true;
                return { id: 'bp-skip-json' };
              },
            },
            fakeSock,
          );
          assert(
            storageWrites <= 2 && savedStepsCount === 5 && sentUnderHardBp === false && toJsonCalled === false,
            'recorder 高频持久化合并写与 ws-client 硬背压前零序列化短路回归通过',
            `writes=${storageWrites} saved=${savedStepsCount} sent=${sentUnderHardBp} toJson=${toJsonCalled}`,
          );
        } finally {
          stateMod236.wsState.socket = prevSock;
          if (prevWsGlobal === undefined) delete globalThis.WebSocket;
          else globalThis.WebSocket = prevWsGlobal;
        }
      } finally {
        globalThis.chrome = prevChrome236;
      }
    }
  }

  if (mainBridge) {
    const sd = await httpReq(HTTP_PORT, 'POST', '/shutdown', {
      headers: { 'content-type': 'application/json' },
      body: {},
    });
    assert(sd.status === 200, 'POST /shutdown 返回 200');
  }
} finally {
  if (strictBridge) strictBridge.child.kill('SIGKILL');
  if (mainBridge) mainBridge.child.kill('SIGKILL');
  try {
    rmSync(TEST_STATE_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(fails ? `\n✗ 自检失败：${fails} 项` : '\n✓ 全部自检通过');
process.exit(fails ? 1 : 0);
