// selftest.mjs — 协议与安全回归测试（无需真实浏览器）
//
//   node selftest.mjs                # 自动在隔离端口起停测试桥并跑全套 12 项用例
//   node selftest.mjs <http> <ws>    # 也可针对外部已启动的测试桥运行协议测试

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
          if (onMsgHandler) onMsgHandler(f);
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

async function spawnBridge(wsPort, httpPort, extraArgs = [], extraEnv = {}) {
  const child = spawn(process.execPath, [join(HERE, 'bridge.mjs'), '--port', String(wsPort), '--http', String(httpPort), '--no-pid', ...extraArgs], {
    cwd: HERE,
    env: { ...process.env, ...extraEnv },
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
  assert(h.extensionConnected === true && h.version === '1.6.1', 'health 在线且版本为 1.6.1');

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
  const sameNonOverlap = same1.ok && same2.ok && same1.result.t1 <= same2.result.t0 + 2;
  assert(
    sameNonOverlap,
    '同 Tab 并发写操作自动严格串行排队',
    `s1=[${same1.result?.t0},${same1.result?.t1}], s2=[${same2.result?.t0},${same2.result?.t1}]`,
  );

  // 跨 Tab 并发性验证（tabA 与 tabB 各 150ms click 必须真并行，总耗时 < 260ms）
  const tPar0 = Date.now();
  const [parA, parB] = await Promise.all([
    rpcCall('click', { tabId: tabA, x: 10, y: 10, delayMs: 150, tag: 'pA' }, 5000, 0, '', 'agentA'),
    rpcCall('click', { tabId: tabB, x: 10, y: 10, delayMs: 150, tag: 'pB' }, 5000, 0, '', 'agentB'),
  ]);
  const parMs = Date.now() - tPar0;
  assert(
    parA.ok && parB.ok && parMs < 260,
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
      fill1.ok && fill2.ok && fill1.result.t1 <= fill2.result.t0 + 2,
      'dom.fill 同 Tab 并发调用严格串行排队',
      `f1=[${fill1.result?.t0},${fill1.result?.t1}], f2=[${fill2.result?.t0},${fill2.result?.t1}]`,
    );

    const [capSer1, capSer2] = await Promise.all([
      rpcCall('audio.capture', { tabId: 1, delayMs: 130, tag: 'ac1' }),
      rpcCall('capture_page_audio', { tabId: 1, delayMs: 130, tag: 'ac2' }),
    ]);
    assert(
      capSer1.ok && capSer2.ok && capSer1.result.t1 <= capSer2.result.t0 + 2,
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
}

console.log(fails ? `\n✗ 自检失败：${fails} 项` : '\n✓ 全部自检通过');
process.exit(fails ? 1 : 0);
