# Agent Edge Bridge (v1.6.1)

[English](#english) | [中文](#中文)

---

<a id="english"></a>

## English

**Zero-dependency local browser bridge** (Pure Node.js 18+ + Chromium/Edge MV3 Extension + Stdio MCP Server + `edge-ctl` CLI) that lets **multiple concurrent AI agents share a single Microsoft Edge / Chromium window safely** and drive your **real, already-logged-in** browser tabs — without restarting the browser or losing session cookies.

### Highlights

- **Zero External Dependencies**: Pure Node.js standard library (`node >= 18`, no `npm install`), ~23–60 MB RSS footprint.
- **Deterministic Dual-Browser Routing (v1.6.1)**:
  - **UA-Aware Browser Isolation**: Automatically identifies connected extensions (`edge`, `chrome`, `opera`, `vivaldi`) via their `hello` UA, exposes `browser` + `ua` per entry in `GET /health`, and routes requests deterministically by `clientId` > `browser` (`BRIDGE_BROWSER` / `--browser edge|chrome`) > `primary` (never silently falling back to the wrong browser when an explicit `browser` is offline).
  - **Preferred Primary Policy**: Defaults to preferring `edge` as primary when both Edge and Chrome share the local bridge (`--prefer-browser edge|chrome|none` / `BRIDGE_PREFER_BROWSER`), preventing Chrome wakeups from stealing default CLI / downstream-script traffic while keeping single-browser Chrome setups 100% seamless.
- **Silent Audio Capture & Modern Framework Filling (v1.6.0)**:
  - **Zero-Playback Native Audio Extraction (`capture_page_audio`)**: Applies a refcounted tab mute lock plus forced media muting across all frames (including cross-origin `<iframe>` & Open Shadow DOM), sniffs `<audio>`/`<video>`/`<source>` + Performance resource entries (auto-triggering lazy-loaded players with a temporary `HTMLMediaElement.prototype.play` hook and pausing immediately), and saves directly via Edge's native download pipeline into `Downloads/agent_edge_audio/` returning an absolute local `filePath` (zero Base64, with `blob:`/403 frame-fetch `<a download>` + bridge atomic relocation fallback).
  - **Confined Audio Cleanup (`cleanup_downloaded_audio`)**: Strictly confined to `Downloads/agent_edge_audio/` (blocks `..` traversal, UNC/drive-relative paths, and symlinks), removing files from disk and erasing Edge download history by `filePath`, `filePaths`, `downloadId`, or `all`.
  - **Cross-Frame DOM & Vue/React Compatible Filling**: `dom.read` and `dom.snapshot` traverse cross-origin `<iframe>`s (`includeFrames`, `frameId`); zero-yellow-bar `dom.fill` (preferred by `fill`/`fill_ref`), `dom.select`, and `dom.click` invoke the target window's native `value` setter, sync React `_valueTracker`, and dispatch `focus` -> `input` -> `change` -> `blur` events cleanly.
- **Same-Window Multi-Agent Concurrency (v1.5.0)**:
  - **Exclusive Tab Leases**: `tab.claim` / `tab.renew` / `tab.release` / `tab.leases` (supports atomic background tab creation via `url`, HTTP `409` cross-agent guard, `leasedBy` annotation in `tabs.list`, `autoDiscardable: false` anti-sleep, plus auto-cleanup on tab close or MCP exit).
  - **Per-Tab Write Serialization Queue**: Actions across different `tabId`s run 100% in parallel (`read` `~7.5 ms`, `snapshot` `~4.9 ms`, `scroll` `~3.4 ms`, `dom_click` `~5.1 ms` across 3 concurrent background tabs), while concurrent mutations on the same `tabId` serialize safely.
  - **Background-Safe Interaction & Dual-Stage Primer Capture**: Automatic zero-bar DOM `scroll` & `dom-bg` `click` on background tabs (no screen flicker, ~`32 ms` fast `fill`), plus `captureWithPrimer` (`120 ms` primer + queue drain -> `~300 ms` for 3 simultaneous background PNGs with 0 frame bleed) and `withWindowFocusLock` auto-restore fallback (`~710 ms`).
- **Dual-Channel Architecture**:
  - **Zero-Yellow-Bar Lightweight Channel** (`chrome.scripting` / `chrome.tabs`): `read`, `snapshot` (penetrates same-origin `<iframe>` & Open Shadow DOM, supports `rootSelector`), `wait` (`MutationObserver`-driven, supports `selector`/`hidden`/`text`/`url`), `locateText`, `dom.click`, `scroll` (background DOM mode), same-origin `fetch`, `storage` — zero `chrome.debugger` attach, zero debugging banner.
  - **Full CDP Channel** (`chrome.debugger`): `click` (left/right/middle/double-click without slow `mouseMoved` hangs), `hover`, `fill`, `select`, `upload`, `drag`, primer-accelerated `screenshot` & Set-of-Mark (`mark: true`), `printToPDF`, bounded `Network` & `Console` ring buffers, native dialog handling, and `cookies` metadata inspection.
- **High-Throughput Transport**:
  - Persistent HTTP Keep-Alive (`65s` server idle > `55s` LIFO pool, `maxSockets: 32`) with automatic stale-socket retry (`~1.24 ms/RPC` localhost).
  - Zero-copy WebSocket text framing (`socket.cork` + in-place 32-bit XOR unmasking).
  - Persistent extension `clientId` + exponential backoff reconnect + multi-profile primary/standby failover.
- **Security-First Design**:
  - Loopback-only (`127.0.0.1:9223` WS, `127.0.0.1:9224` HTTP).
  - Strict `Host` validation (DNS Rebinding defense), `Origin` whitelist (`chrome-extension://` only), CORS preflight rejection, and `POST /rpc` `Content-Type: application/json` enforcement.
  - Optional `BRIDGE_TOKEN` auth enforced across WS upgrade and `/tabs`, `/shot`, `/rpc`, `/shutdown`.

### Directory Layout

```text
agent-edge-bridge/
├── LICENSE                       # MIT License
├── README.md                     # Bilingual documentation
├── package.json                  # Zero-dependency ESM package & bin entries
├── install.ps1                   # Windows one-click installer / uninstaller
├── mcp-config.example.json       # MCP client configuration template
├── bridge/
│   ├── bridge.mjs                # Local WS(:9223) + HTTP(:9224) daemon
│   ├── ws-lite.mjs               # Minimal RFC 6455 WebSocket server
│   ├── client.mjs                # Zero-dependency Node.js client library
│   ├── ctl.mjs                   # CLI entrypoint (edge-ctl)
│   ├── mcp-server.mjs            # Stdio MCP Server (9 cohesive tools)
│   ├── start-bridge.ps1          # Windows daemon manager
│   ├── start-bridge.sh           # macOS / Linux daemon manager
│   ├── install-autostart.ps1     # Windows user-level Task Scheduler setup
│   ├── bridge-hidden.vbs         # Windowless Windows launcher
│   ├── selftest.mjs              # Isolated offline security & protocol suite
│   ├── mcp-selftest.mjs          # Live MCP stdio end-to-end test
│   └── smoke.mjs                 # Live browser smoke test
├── extension/
│   ├── manifest.json             # MV3 extension manifest
│   ├── background.js             # Dual-channel extension worker
│   ├── popup.html
│   └── popup.js
└── skill/
    └── edge-browser-control/
        └── SKILL.md              # Antigravity / Agent skill definition
```

### Quick Start

#### Option A: Windows One-Click (Antigravity / CLI)

1. Download and unzip the release (or clone this repo).
2. Run the installer in PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
   *(Flags: `-SkipMcp`, `-SkipAutostart`, `-SkipShim`, `-TargetDir "<dir>"`, `-Node "<path>"`, `-Uninstall`)*
3. Load the unpacked extension in Microsoft Edge:
   - Open `edge://extensions/`
   - Enable **Developer mode**
   - Click **Load unpacked** and select `%USERPROFILE%\.agents\skills\edge-browser-control\runtime\extension` (or `./extension`)
4. Restart your agent / terminal and verify:
   ```powershell
   edge-ctl health
   edge-ctl tabs
   ```

#### Option B: macOS / Linux / Other MCP Clients (Claude Code, Cursor, Codex, etc.)

1. Start the local bridge daemon:
   ```bash
   chmod +x ./bridge/start-bridge.sh
   ./bridge/start-bridge.sh start
   ```
   *(Optional: run `npm link` inside the repo root to expose `edge-ctl` and `edge-bridge-mcp` globally.)*
2. Load `./extension` in Chromium / Edge via `chrome://extensions/` (`edge://extensions/`) -> **Developer mode** -> **Load unpacked**.
3. Register the Stdio MCP Server in your agent config (see `mcp-config.example.json`):
   ```json
   {
     "mcpServers": {
       "edge-bridge": {
         "command": "node",
         "args": ["/abs/path/to/agent-edge-bridge/bridge/mcp-server.mjs"]
       }
     }
   }
   ```

### MCP Tools (9 Cohesive Tools)

| Tool | Purpose |
| --- | --- |
| `edge_tabs` | `list`, `health`, `open`, `close`, `close_blanks`, `activate`, `focus`, `back`, `forward`, `reload`, `detach`, `detach_all`, `claim`, `release`, `leases` |
| `edge_read` | Zero-yellow-bar `read` (`includeFrames`), `snapshot` (cross-origin `iframe` & Shadow DOM, `rootSelector`, `viewportOnly`, `filter`, `includeFrames`), `fetch`, `storage`, `cookies` |
| `edge_eval` | Evaluate JavaScript in the active/target tab with live cookies |
| `edge_act` | Single action or `steps[]` batch (`continueOnError`): `nav`, `hover*`, `click*` (`button`/`clickCount`), `dom_click`, `fill*` (Vue/React native setter + events), `select`, `upload`, `drag`, `type`, `press`, `scroll` (`mode`: `auto`/`dom`/`wheel`), `wait` (`MutationObserver` + `hidden`), `dialog_*`, `storage_set`, `detach` |
| `edge_shot` | Primer-accelerated screenshot (`png`/`jpeg`, `autoFocus`/`restoreFocus`, `mark: true` Set-of-Mark, `ref`/`selector`/`clip` crop) or `format: "pdf"` |
| `edge_net` | Bounded `net_start`/`net_stop`/`net_list`/`net_body` & `console_start`/`console_stop`/`console_list` |
| `edge_rpc` | Direct bridge RPC or raw CDP command escape hatch |
| `capture_page_audio` | Silent cross-frame audio sniffing & Edge native download to `Downloads/agent_edge_audio/` returning local `filePath` (zero Base64) |
| `cleanup_downloaded_audio` | Strictly confined cleanup for `Downloads/agent_edge_audio/` temp files & Edge download records (`filePath`/`filePaths`/`downloadId`/`all`) |

### CLI Quick Reference (`edge-ctl`)

Target `<tab>` accepts `<tabId>`, `--active`, or `--url <regex>` (plus `--browser edge|chrome`, `--client <id>`, and `--agent <id>` before or after the subcommand).

```bash
edge-ctl health
edge-ctl tabs
edge-ctl claim --url "https://example.com" --agent worker-a
edge-ctl read --active --max 3000
edge-ctl snapshot --active --viewport --root "#main"
edge-ctl wait 12345 --url "example\\.com" --agent worker-a --timeout 10000
edge-ctl hover-ref --active e2
edge-ctl click-ref --active e3 --double
edge-ctl dom-click 12345 "#submit-btn" --agent worker-a
edge-ctl fill-ref --active e4 "hello"
edge-ctl capture-audio --active
edge-ctl cleanup-audio "<filePath>"
edge-ctl shot --active out.jpg --mark --jpeg
edge-ctl shot --active card.png --ref e5
edge-ctl cookies --active --domain github.com
edge-ctl release 12345 --agent worker-a --close
edge-ctl detach --all
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `BRIDGE_HOST` | `127.0.0.1` | Bind address |
| `BRIDGE_WS_PORT` | `9223` | Extension WebSocket port |
| `BRIDGE_HTTP_PORT` | `9224` | Local HTTP RPC port |
| `BRIDGE_HTTP` | `http://127.0.0.1:9224` | Client/CLI target URL |
| `BRIDGE_TOKEN` | *(empty)* | Optional Bearer/query auth token for all endpoints |
| `BRIDGE_CLIENT_ID` | *(empty)* | Route requests to a specific extension `clientId` (overrides `BRIDGE_BROWSER`) |
| `BRIDGE_BROWSER` | *(empty)* | Route requests to a specific browser type (`edge`, `chrome`, etc.) |
| `BRIDGE_PREFER_BROWSER` | `edge` | Preferred primary browser when multiple browsers connect (`edge`, `chrome`, or `none`) |
| `BRIDGE_AGENT_ID` | *(empty)* | Default multi-agent lease identity (`mcp-server` auto-generates one per process) |

### Verification & Self-Tests

```bash
npm test           # Isolated offline security, Keep-Alive, token auth, WS framing & multi-agent lease/queue tests (no browser needed)
npm run mcp-test   # Live Stdio MCP end-to-end test
npm run smoke      # Live Edge browser smoke test
```

---

<a id="中文"></a>

## 中文

**零第三方依赖的本地浏览器控制桥**（纯 Node.js 18+ + Edge/Chromium MV3 扩展 + Stdio MCP Server + `edge-ctl` CLI），支持**多个并发 Agent 安全共用同一个浏览器窗口下的不同标签页**，直接驱动用户**正在使用、已保留真实登录态**的浏览器，无需重启浏览器或重新登录。

### 核心特性

- **零第三方依赖**：纯 Node.js 标准库实现（`node >= 18`，无需 `npm install`），桥进程常驻内存仅约 **23–60 MB RSS**。
- **双浏览器确定性路由与零串台（v1.6.1）**：
  - **基于 UA 的浏览器类型识别与隔离**：自动识别已连扩展的浏览器类型（`edge` / `chrome` / `opera` / `vivaldi`），在 `GET /health` 的 `extensions[]` 中暴露 `browser` 与 `ua`；路由严格按 `clientId` > `browser`（`BRIDGE_BROWSER` / `--browser edge|chrome`）> `primary` 解析，显式指定离线浏览器时直接报错绝不静默串台。
  - **主浏览器偏好策略**：当 Edge 与 Chrome 同时接入同一本地桥时，默认优先选举 Edge 为 `primary`（可通过 `--prefer-browser edge|chrome|none` 或 `BRIDGE_PREFER_BROWSER` 调整），防止 Chrome 抢占默认流量；纯 Chrome 单浏览器用户仍无缝自动升主。
- **静默网页抓音与现代框架自动填题（v1.6.0）**：
  - **零外放原生音频捕获（`capture_page_audio`）**：叠加标签页引用计数静音锁与全框媒体静音，穿透同源/跨域 `<iframe>` 与 Open Shadow DOM 多源嗅探音频（支持懒加载触发 + 脱离 DOM 的 `Audio.prototype.play` 钩子并在等待后立即暂停），走 Edge 原生下载通道落盘至 `Downloads/agent_edge_audio/` 并直接返回本地 `filePath`（严禁回传 Base64，内置 `blob:`/`403` 帧内 `fetch` + `<a download>` 及本地桥原子重定位兜底）。
  - **安全目录音频清理（`cleanup_downloaded_audio`）**：严格限定在 `Downloads/agent_edge_audio/` 根目录（拦截 `..` 遍历、UNC/盘符相对路径与符号链接），支持按 `filePath`、`filePaths`、`downloadId` 或 `all` 删除磁盘文件并擦除 Edge 下载记录。
  - **跨 Frame DOM 与 Vue/React 双向绑定兼容**：`dom.read` 与 `dom.snapshot` 支持跨同源/跨域 `<iframe>` 提取（`includeFrames`、`frameId`）；无黄条 `dom.fill`（`fill`/`fill_ref` 优先路径）、`dom.select` 与 `dom.click` 自动调用目标窗口原生 `value` setter、同步 React `_valueTracker` 并派发完整 `focus` -> `input` -> `change` -> `blur` 事件流。
- **同窗口多 Agent 并发（v1.5.0）**：
  - **标签页独占租约**：`tab.claim` / `tab.renew` / `tab.release` / `tab.leases`（支持指定 `url` 后台静默开页并认领、HTTP `409` 跨 Agent 越权拦截、`tabs.list` 标注 `leasedBy`、`autoDiscardable: false` 防休眠，标签关闭或 MCP 退出自动释放）。
  - **按 `tabId` 隔离的写操作串行队列**：跨标签页 100% 真并行（3 路并发实测 `read 7.5 ms`、`snapshot 4.9 ms`、`scroll 3.4 ms`、`dom_click 5.1 ms`），同标签页并发写入自动严格排队。
  - **后台防卡死交互与双级引子截图**：非激活标签页自动走无黄条 DOM 滚动与零闪烁 `dom-bg` 点击（单 Tab 填表+点击实测 `32.2 ms`）；`captureWithPrimer`（`120 ms` 引子 + 伴随帧队列排空）实测 3 路并发后台 PNG **~300 ms**、15 帧连续压测 0% 串帧，回退走 `withWindowFocusLock` 瞬切并自动恢复原激活标签页（`~710 ms`）。
- **双通道架构**：
  - **零黄条轻量通道**（`chrome.scripting` / `chrome.tabs`）：`read`、`snapshot`（穿透同源 `iframe` 与 Open Shadow DOM，支持 `rootSelector` 局部快照）、`wait`（页面内 `MutationObserver` 毫秒级监听，支持 `selector` / `hidden` / `text` / `url`）、`locateText`、`dom.click`、后台 DOM `scroll`、带登录态同源 `fetch`、`storage` —— 不挂 `chrome.debugger`、不弹黄色调试条。
  - **完整 CDP 通道**（`chrome.debugger`）：`click`（支持左/右/中键与双击，避开 `mouseMoved` 5 秒卡顿）、`hover`、`fill`、`select`、`upload`、`drag`、引子加速截图与 Set-of-Mark 编号标注（`mark: true`）、`printToPDF`、有界 `Network` / `Console` 环形抓包、原生弹窗拦截与 `cookies` 元数据读取。
- **高性能连接与传输**：
  - 服务端（65s）与客户端 LIFO 连接池（55s，`maxSockets: 32`）协同 Keep-Alive，并发/连续请求复用 TCP 连接（本地实测均耗 **`~1.24 ms/次`**），并发或空闲瞬断自动重连重试。
  - 零拷贝 WebSocket 发送（`socket.cork` 分段写）与单帧文本就地 32 位解掩码。
  - 扩展持久化 `clientId` + 指数退避重连 + 多 Profile 主备平滑切换。
- **安全默认与鉴权**：
  - 默认仅监听回环地址 `127.0.0.1:9223`（WS）与 `127.0.0.1:9224`（HTTP）。
  - 强制 `Host` 校验（防 DNS Rebinding）、`Origin` 白名单（仅放行扩展）、拦截 CORS 预检、`POST /rpc` 强制 `application/json`。
  - 可选环境变量 `BRIDGE_TOKEN`，对 WS 握手及 `/tabs`、`/shot`、`/rpc`、`/shutdown` 全端点生效；可选 `BRIDGE_AGENT_ID` 指定 Agent 租约身份。

### 快速开始

#### 方式一：Windows 一键安装（推荐用于 Antigravity / 命令行）

1. 下载并解压发布包（或 `git clone` 本仓库）。
2. 在 PowerShell 运行一键安装脚本：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
   *（可选参数：`-SkipMcp`、`-SkipAutostart`、`-SkipShim`、`-TargetDir`、`-Node`、`-Uninstall`）*
3. 在 Edge 加载扩展：
   - 打开 `edge://extensions/`
   - 开启右上角 **开发人员模式**
   - 点击 **加载解压缩的扩展**，选择 `%USERPROFILE%\.agents\skills\edge-browser-control\runtime\extension`（或本仓库 `./extension`）
4. 重启 Antigravity / 新开终端，验证连通性：
   ```powershell
   edge-ctl health
   edge-ctl tabs
   ```

#### 方式二：macOS / Linux 或其他 MCP 客户端（Claude Code / Cursor / Codex 等）

1. 启动本地桥服务：
   ```bash
   chmod +x ./bridge/start-bridge.sh
   ./bridge/start-bridge.sh start
   ```
2. 在 Chrome / Edge 的扩展页开启开发人员模式并加载 `./extension`。
3. 参考 `mcp-config.example.json`，在你的 Agent MCP 配置中注册 `bridge/mcp-server.mjs`。

### 自检与测试

```bash
npm test           # 离线安全校验、Keep-Alive 复用、Token 鉴权与 WS 帧回归测试（无需浏览器）
npm run mcp-test   # Stdio MCP Server 端到端测试（需连真实 Edge）
npm run smoke      # 实机全链路冒烟测试（需连真实 Edge）
```

## License

[MIT](./LICENSE) © 2026 [ziui1008](https://github.com/ziui1008)
