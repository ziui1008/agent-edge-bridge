// selftest.mjs — 协议与安全回归测试（无需真实浏览器）
//
//   node selftest.mjs                # 自动在隔离端口起停测试桥并跑全套 12 项用例
//   node selftest.mjs <http> <ws>    # 也可针对外部已启动的测试桥运行协议测试

import { createHash, randomBytes } from 'node:crypto';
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

function httpReq(port, method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: {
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

async function wsHandshake(wsPort, { origin = null, path = '/' } = {}) {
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
      if (origin != null) lines.push(`Origin: ${origin}`);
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
const mainBridge = extHttp ? null : await spawnBridge(19223, 19224);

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

  let h = JSON.parse((await httpReq(HTTP_PORT, 'GET', '/health')).text);
  assert(h.extensionConnected === true && h.version === '2.0.2', 'health 在线且版本为 2.0.2');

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
    rotBridge = await spawnBridge(19227, 19228, ['--log', tmpLog, '--max-log-bytes', '400']);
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

    const wsNoTok = await wsHandshake(19229, { origin: 'chrome-extension://toktest' });
    assert(/^HTTP\/1\.1 403/.test(wsNoTok.head), 'Token 模式 WS 无 token 被拒绝 (403)');
    wsNoTok.sock.destroy();

    const wsOkTok = await wsHandshake(19229, { origin: 'chrome-extension://toktest', path: '/?token=test-secret-140' });
    attachFakeExtHandler(wsOkTok, 'tok');
    wsOkTok.sendJson({ type: 'hello', version: '1.4.0', clientId: 'tok', ua: 'toktest' });
    assert(/^HTTP\/1\.1 101/.test(wsOkTok.head), 'Token 模式 WS 带 ?token= 放行 (101)');
    await sleep(100);

    const tabsNoTok = await httpReq(19230, 'GET', '/tabs');
    const shotNoTok = await httpReq(19230, 'GET', '/shot?tabId=1');
    const rpcNoTok = await httpReq(19230, 'POST', '/rpc', { headers: { 'content-type': 'application/json' }, body: { method: 'tabs.list' } });
    const sdNoTok = await httpReq(19230, 'POST', '/shutdown', { headers: { 'content-type': 'application/json' }, body: {} });
    assert(
      tabsNoTok.status === 401 && shotNoTok.status === 401 && rpcNoTok.status === 401 && sdNoTok.status === 401,
      'Token 模式 /tabs /shot /rpc /shutdown 全端点未鉴权返回 401',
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
    noPrefBridge = await spawnBridge(19231, 19232, ['--prefer-browser', 'none']);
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
      reloadCalls: [],
      updateCalls: [],
      attachedSet: new Set(),
    };

    const makeMockChrome = () => ({
      runtime: {
        id: 'mock-ext-id',
        getManifest: () => ({ version: '2.0.2' }),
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
        stateMod.VERSION === '2.0.2' &&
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

        // 11.3 click 遮挡 (cdp_occluded) 与 CDP 超时 (cdp_timeout) 回退 dom-fallback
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

        mockState.execHandler = async (opts) => {
          const fnName = opts.func?.name || '';
          if (fnName === 'pageCheckOcclusionFunc') return [{ frameId: 0, result: { checked: true, occluded: false } }];
          if (fnName === 'pageDomClickFunc') return [{ frameId: 0, result: { clicked: true, via: 'dom', tag: 'button' } }];
          return [{ frameId: 0, result: null }];
        };
        mockState.cdpHandler = async () => new Promise(() => {});
        const clickTimeoutOut = await actMod.handleActionRpc('click', {
          tabId: 10,
          x: 50,
          y: 50,
          selector: '#delayed-btn',
          mode: 'auto',
          autoWaitMs: 0,
          cdpTimeoutMs: 220,
        });
        assert(
          !cdpClickInvoked &&
            clickOccOut.clicked === true &&
            clickOccOut.via === 'dom-fallback' &&
            clickOccOut.fallbackReason === 'cdp_occluded' &&
            clickTimeoutOut.clicked === true &&
            clickTimeoutOut.via === 'dom-fallback' &&
            clickTimeoutOut.fallbackReason === 'cdp_timeout',
          'click 遮挡与 CDP 超时均自动回退 dom-fallback 并返回准确 fallbackReason',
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
      const tDl = tools.find((t) => t.name === 'edge_download');
      const allStrict = tools.every((t) => t.inputSchema?.additionalProperties === false);
      mcpChild.stdin.end();
      const mcpExit = await new Promise((r) => mcpChild.once('exit', r));
      assert(
        init.result?.serverInfo?.version === '2.0.2' &&
          tools.length === 10 &&
          allStrict &&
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
        'mcp-server.mjs 离线暴露 v2.0.2 / 10 工具 / additionalProperties:false 与 light_net/mock/download/trace/remux',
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
          res.end(JSON.stringify({ ok: true, version: '2.0.2', extensionConnected: true }));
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
        trAll.version === '2.0.2' &&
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
    v18Ext.sendJson({ type: 'hello', version: '2.0.2', clientId: 'v18-ext', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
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

    const v2NoAuth = await httpReq(HTTP_PORT, 'GET', '/v2/health');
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
        v2AuthedHJ.data?.version === '2.0.2' &&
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
      edgeV2.sendJson({ type: 'hello', version: '2.0.2', clientId: 'cid-v2-edge', ua: 'Mozilla/5.0 Edg/159.0.0.0' });
      chromeV2.sendJson({ type: 'hello', version: '2.0.2', clientId: 'cid-v2-chrome', ua: 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36' });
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
        packRes.version === '2.0.2' &&
        packRes.files.includes('manifest.json') &&
        packRes.files.includes('icons/icon128.png') &&
        zipBytes[0] === 0x50 &&
        zipBytes[1] === 0x4b &&
        zipBytes[2] === 0x03 &&
        zipBytes[3] === 0x04 &&
        sumsTxt.includes(packRes.sha256) &&
        wsWithTok === 'ws://127.0.0.1:9223/?token=abc123',
      'cli.mjs init --dry-run、纯 Node 扩展 ZIP+SHA256 打包（含 16/48/128 图标）与 ws-client token URL 全部通过',
      `zip=${packRes.zipBytes}B files=${packRes.fileCount}`,
    );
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
