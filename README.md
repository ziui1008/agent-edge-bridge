# Agent Edge Bridge (v2.0.2)

[English](#english) | [中文](#中文)

---

<a id="english"></a>

## English

**Zero-dependency local browser bridge** (Pure Node.js 18+ + Native MV3 ESM Extension + Stdio MCP Server + `edge-ctl` CLI) that lets **multiple concurrent AI agents share a single Microsoft Edge / Chromium window safely** and drive your **real, already-logged-in** browser tabs — without restarting the browser or losing session cookies.

### Highlights

- **Upgraded AI Agent Skill Playbook & Spotless npm Packaging (v2.0.2)**:
  - Rewrote `skill/edge-browser-control/SKILL.md` into a high-signal tactical playbook (L1 zero-yellow-bar fast path vs L2 on-demand CDP, `light_net` → logged-in `fetch` API shortcut, Snapshot 3.0 `diff` + batched `steps[]` loop, Set-of-Mark visual loop, HLS/download/Mock workflows, and concurrent tab lease discipline) with progressive on-demand [cli-and-mcp-reference.md](skill/edge-browser-control/references/cli-and-mcp-reference.md), updated `install.ps1` to copy `references/`, and normalized `package.json` for zero-warning `npm` distribution.
- **Full-Stack Performance & Stability Hardening (v2.0.1)**:
  - **18.5× Faster WebSocket Unmasking & RFC 6455 Hardening (`ws-lite.mjs`)**: Word-aligned `Uint32Array` XOR unmasking (~11 GB/s, 8 MB frame in `0.71 ms`), pipelined `upgrade` `head` Buffer forwarding, strict RFC 6455 control-frame/RSV checks, `terminate()` + fallback `socket.destroy()`, and zero-leak closure cleanup.
  - **Non-Blocking Bridge & Sub-Millisecond Hot Path (`bridge.mjs`, `client.mjs`, `auth.mjs`, `mcp-server.mjs`)**: Async `spawn` `ffmpeg` remux (eliminating event-loop stalls), 5 s Pong dead-peer failover, `tabId: "active"` exclusive lease enforcement, atomic `flag: 'wx'` token generation, in-memory token cache with 401 auto-reload (`0.38 ms/req` on `/v2/health`), binary `/shot` fast path, single-flight daemon startup coalescing, O(N) MCP stdio framing, and non-idempotent retry guard.
  - **MV3 Extension Resilience & DOM Speedups (`extension/src/*.js`)**: Stale-socket guards & `ensureConfigLoaded()` singleton across SW lifecycles, generation-guarded `chrome.debugger` attach/domain transitions with guaranteed `Fetch.requestPaused` fallback, bounded streaming body previews in light sniffer (skipping SSE / >2 MB), O(1) label/sibling indexing & single-pass `dom.read`, throttled `MutationObserver`, safe CDP click compensation, and bounded HLS/Blob media capture with zero filename races.
- **Zero-Clone `npx` Distribution, Cross-Platform Daemons & `/v2/*` Dual-Track Security (v2.0.0)**:
  - **`npx agent-edge-bridge init` & `npx -y agent-edge-bridge mcp`**: One-command onboarding that exports the unpacked MV3 extension to `~/.agent-edge-bridge/extension`, generates a per-user local token, registers MCP configs for **Antigravity, Claude Code, Cursor, Codex CLI, and Windsurf** (with automatic `.bak` backup & idempotent JSON/TOML merging), and installs background autostart.
  - **Cross-Platform User Daemon Parity (`edge-ctl service install|status|uninstall|render`)**: Unified zero-dep management for Windows Task Scheduler (`wscript` hidden), macOS `launchd` (`~/Library/LaunchAgents/*.plist`), and Linux `systemd --user` (`~/.config/systemd/user/*.service`).
  - **Auto Local Auth Token + `/v2/*` Dual-Track Protocol**: Generates `~/.agent-edge-bridge/token` (`0600`) on first launch; `/v2/health`, `/v2/tabs`, `/v2/rpc`, `/v2/trace`, `/v2/shot`, `/v2/shutdown` enforce Bearer auth with normalized `{ ok, apiVersion, requestId, data, meta }` / `{ error: { code, message } }` envelopes and `${clientId}:${tabId}` composite multi-browser leases, while keeping full `v1` compatibility (`dual` default, `--strict-auth` full lockdown, `--compat-v1-no-auth` opt-out).
  - **CI/Release Automation & Store-Ready Packaging**: Built-in zero-dep ZIP/SHA256 packager (`npm run pack:extension`), `16/48/128` icons, cross-OS GitHub Actions matrix (`win/mac/linux × Node 18/20/22/24`), and Chrome Web Store / Edge Add-ons compliance docs (`docs/PRIVACY.md`, `docs/STORE_LISTING.md`).
- **Zero External Dependencies & Zero Build**: Pure Node.js standard library (`node >= 18`, no `npm install`) and native MV3 ESM extension (`manifest.json` `"type": "module"`, `minimum_chrome_version: "116"`, split across `extension/background.js` + `extension/src/{state,utils,ws-client,cdp,tabs,snapshot,actions,media,network}.js`).
- **Zero-Bar Network Sniffer, CDP Fetch Mock, General Downloads & Observability (v1.8.0)**:
  - **Zero-Yellow-Bar Light Network Sniffer (`edge_net`: `light_net_*`)**: Main-world Fetch/XHR hook capturing method, URL, status, duration, and body previews (auto-filtering static assets) with zero `chrome.debugger` attach.
  - **CDP `Fetch` Interception & Mock (`edge_net`: `mock_add`/`mock_list`/`mock_clear`)**: Fulfill matched URLs with custom status/headers/JSON, block/fail requests (`BlockedByClient`, `TimedOut`), or inject/override request headers with hit counters.
  - **General File Download Tracking (`edge_download`) & HLS/m3u8 Capture**: Track direct authenticated URLs (`download`) or click-triggered browser downloads (`wait_click`) into confined `Downloads/agent_edge_downloads/` with strict anti-traversal/symlink cleanup; `capture_page_audio` now supports HLS (`.m3u8`) playlists (including AES-128 Web Crypto decryption, native segment assembly, and optional zero-requirement local `ffmpeg` remux).
  - **Lightweight Native Observability**: Upgraded Extension Popup dashboard (Primary/Standby badge, active leases, attached tabs, recent errors), bridge in-memory ring-buffer `GET /trace` with p50/p95 latency stats, and `edge-ctl doctor` one-click diagnostics.
- **Tiered Tab Wakeup (v1.7.0)**:
  - `tabs.list` exposes normalized `discarded`, `frozen`, and `autoDiscardable` flags.
  - **`frozen` tabs** (Efficiency Mode / memory intact) auto-wake **losslessly** via short-lived `withWindowFocusLock` without `reload` and restore original focus.
  - **`discarded` tabs** fail fast (`<500 ms`) with structured `TAB_DISCARDED` error metadata unless `wake: true` (`--wake`) is passed to `reload` + wait for `complete` (guarded against `allowSharedRead` + `wake` on leased tabs with `409`, and serialized per `tabId`).
- **Snapshot 3.0 (v1.7.0)**:
  - **Incremental Diff (`diff: true` / `--diff`)**: Per-tab LRU baseline cache (`snapshotCache`) returns only `added`, `changed` (with `changedFields`), compact `removed`, and `unchangedCount` / `stats.savedItems`, keeping `e1..eN` refs valid while omitting duplicate `items`.
  - **Semantic `locator`**: `{ role, name, label, text, exact, nth }` across `dom.snapshot`, `dom.locate`, `dom.fill`, `dom.click`, `dom.select`, and `dom.wait` (using explicit/implicit ARIA roles and `<label>`/`aria-labelledby`/`aria-label`/`placeholder` resolution).
  - **Complex Frontend Support**: Nested Open Shadow DOM traversal up to depth `12` with `visitedRoots` cycle guard and `shadowPath` / `>>>` piercing syntax, `scrollContainers` hints for virtualized/scrollable lists, `aria-*` states (`expanded`, `checked`, `disabled`, `selected`), and full parity in cross-origin child frames (`pageSnapshotChildFrameFunc`).
- **Action Engine Self-Healing & Burst Shot Stability (v1.7.0)**:
  - **Interactive `autoWaitMs`** (default `1000 ms`, `0..30000`, `0` disables): zero-overhead `0 ms` fast-path probe when target is visible and enabled, falling back to `MutationObserver` + polling.
  - **Smart CDP/DOM Fallbacks (`via` + `fallbackReason`)**: `click` runs cross-frame/Shadow occlusion hit-tests and falls back to `dom-fallback` on occlusion (`cdp_occluded`) or CDP timeout/error (`cdp_timeout`/`cdp_error`); `dom.fill` detects non-standard controls, rich editors (`ProseMirror`, `ql-editor`, `CodeMirror`, `monaco-editor`, `ace_editor`, `tox-edit-area`, Slate), or framework write rejections (`dom_write_rejected`) and automatically falls back to CDP `Input.insertText`.
  - **`captureWithPrimer` Burst Stability**: Per-tab `shotState` (`pendingDrain`, `lastSuccessAt`, `consecutiveSlow`) drains prior CDP screenshots and widens `effectivePrimerMs` on warm bursts, eliminating frame-5 `>1500 ms` timeout spikes and untracked CDP leaks.
- **Deterministic Dual-Browser Routing (v1.6.1)**:
  - **UA-Aware Browser Isolation**: Identifies connected extensions (`edge`, `chrome`, `opera`, `vivaldi`), exposes `browser` + `ua` in `GET /health`, and routes deterministically by `clientId` > `browser` (`BRIDGE_BROWSER` / `--browser edge|chrome`) > `primary` (default `--prefer-browser edge`, no silent cross-browser fallback when an explicit `browser` is offline).
- **Silent Audio Capture & Modern Framework Filling (v1.6.0)**:
  - **Zero-Playback Audio Extraction (`capture_page_audio`)**: Refcounted tab mute lock + cross-frame/Shadow DOM media muting, multi-source sniffing (`media-element`, `play-hook`, `performance`), and Edge native download into `Downloads/agent_edge_audio/` returning local `filePath` (zero Base64), paired with strictly confined `cleanup_downloaded_audio`.
  - **Vue/React Compatible Filling**: Zero-yellow-bar `dom.fill`, `dom.select`, and `dom.click` invoke native `value` setters, sync React `_valueTracker`, and dispatch `focus` -> `input` -> `change` -> `blur`.
- **Same-Window Multi-Agent Concurrency (v1.5.0)**:
  - Exclusive `tab.claim`/`renew`/`release`/`leases` (`409` guard, `autoDiscardable: false`) and per-`tabId` write serialization with 100% parallel execution across distinct tabs.
- **Security-First Loopback Transport**:
  - Loopback-only (`127.0.0.1:9223` WS, `127.0.0.1:9224` HTTP), strict `Host`/`Origin` validation, `OPTIONS` `403`, `POST /rpc` `Content-Type: application/json` (`415`), optional `BRIDGE_TOKEN` auth, HTTP Keep-Alive pooling, and RFC 6455 zero-copy WebSocket framing.

### Directory Layout

```text
agent-edge-bridge/
├── .github/workflows/            # Cross-OS CI matrix & tag-triggered GitHub Release
├── docs/
│   ├── PRIVACY.md                # Bilingual Privacy Policy (zero telemetry, 127.0.0.1 only)
│   └── STORE_LISTING.md          # Chrome Web Store & Edge Add-ons submission guide
├── LICENSE                       # MIT License
├── README.md                     # Bilingual documentation
├── package.json                  # Zero-dependency ESM package & bin entries (v2.0.2)
├── install.ps1                   # Windows one-click installer / uninstaller (UTF-8 BOM)
├── mcp-config.example.json       # MCP client configuration template (npx & local)
├── bridge/
│   ├── cli.mjs                   # Unified `npx agent-edge-bridge` entrypoint (init/mcp/wizard/pack-extension)
│   ├── bridge.mjs                # Local WS(:9223) + HTTP(:9224) daemon (/v2/* + v1 dual-track)
│   ├── auth.mjs                  # Local token file generator (~/.agent-edge-bridge/token) & timing-safe compare
│   ├── service.mjs               # Cross-platform daemon manager (Windows schtasks / macOS launchd / Linux systemd)
│   ├── wizard.mjs                # Multi-client MCP wizard (Antigravity / Claude Code / Cursor / Codex / Windsurf)
│   ├── pack-extension.mjs        # Zero-dep deterministic ZIP + SHA256 store packager
│   ├── ws-lite.mjs               # Minimal RFC 6455 WebSocket server
│   ├── client.mjs                # Zero-dependency Node.js client library (v1 + v2 helpers)
│   ├── ctl.mjs                   # CLI entrypoint (edge-ctl)
│   ├── mcp-server.mjs            # Stdio MCP Server (10 cohesive tools)
│   ├── start-bridge.ps1          # Windows daemon manager
│   ├── start-bridge.sh           # macOS / Linux daemon manager
│   ├── install-autostart.ps1     # Windows user-level Task Scheduler setup
│   ├── bridge-hidden.vbs         # Windowless Windows launcher
│   ├── selftest.mjs              # Isolated offline security, ESM, v1.8 & v2.0 suite (102 assertions)
│   ├── mcp-selftest.mjs          # Live MCP stdio end-to-end test
│   └── smoke.mjs                 # Live browser smoke test
├── extension/
│   ├── manifest.json             # MV3 ESM manifest v2.0.2 ("type": "module", min Chrome 116)
│   ├── icons/                    # Store-compliant 16 / 48 / 128 PNG icons
│   ├── background.js             # Synchronous top-level MV3 SW entrypoint
│   ├── popup.html
│   ├── popup.js
│   └── src/                      # Acyclic native ESM modules (zero build)
│       ├── state.js              # Shared state Maps, LRU caches & constants
│       ├── utils.js              # Logging, sleep, UTF-8 Base64 & chrome.scripting helpers
│       ├── ws-client.js          # WebSocket reconnect, token pairing & 3-hop error metadata
│       ├── cdp.js                # chrome.debugger, Fetch Mock & net/console/dialog/eval/nav/pdf
│       ├── tabs.js               # listTabs, withWindowFocusLock & ensureTabAwake
│       ├── snapshot.js           # dom.read, Snapshot 3.0, diff & locator
│       ├── actions.js            # autoWaitMs, self-healing click/fill & captureWithPrimer
│       ├── media.js              # Silent audio/HLS capture & confined general downloads
│       └── network.js            # Zero-yellow-bar MAIN-world Fetch/XHR light sniffer
└── skill/
    └── edge-browser-control/
        ├── SKILL.md              # Antigravity / Agent skill playbook
        └── references/
            └── cli-and-mcp-reference.md  # On-demand CLI, steps[] & client.mjs reference
```

### Quick Start

#### Option A: Zero-Clone `npx` Quick Start (Windows / macOS / Linux — Recommended)

```bash
# 1. Interactive setup: exports extension to ~/.agent-edge-bridge/extension,
#    creates local token, configures your MCP client(s), and installs autostart
npx agent-edge-bridge init

# Non-interactive example:
npx agent-edge-bridge init --yes --client antigravity,claude-code,cursor --browser both
```

2. Load the exported extension (`~/.agent-edge-bridge/extension`) in Edge (`edge://extensions/`) or Chrome (`chrome://extensions/`) with **Developer mode** -> **Load unpacked**.
3. Verify end-to-end health:
   ```bash
   npx agent-edge-bridge doctor
   ```

#### Option B: Windows Local Clone One-Click (Antigravity / CLI)

1. Download and unzip the release (or clone this repo).
2. Run the installer in PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
   *(Flags: `-SkipMcp`, `-SkipAutostart`, `-SkipShim`, `-TargetDir "<dir>"`, `-Node "<path>"`, `-Uninstall`)*
3. Load (or click Refresh 🔄 after upgrading) the unpacked extension in Microsoft Edge / Chrome:
   - Open `edge://extensions/` (or `chrome://extensions/`)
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

### MCP Tools (10 Cohesive Tools)

| Tool | Purpose |
| --- | --- |
| `edge_tabs` | `list` (includes `discarded`, `frozen`, `autoDiscardable`), `health`, `trace` (ring buffer + p50/p95), `open`, `close`, `close_blanks`, `activate`, `focus`, `back`, `forward`, `reload`, `detach`, `detach_all`, `claim`, `release`, `leases` |
| `edge_read` | Zero-yellow-bar `read` (`includeFrames`, `wake`), `snapshot` (Snapshot 3.0: `diff`, `locator`, nested Shadow DOM, `scrollContainers`, `aria-*`, `wake`), `fetch`, `storage`, `cookies` |
| `edge_eval` | Evaluate JavaScript in the active/target tab with live cookies |
| `edge_act` | Single action or `steps[]` batch (`continueOnError`, `wake`, `autoWaitMs`, `locator`): `nav`, `hover*`, `click*`, `dom_click`, `fill*`, `select`, `upload`, `drag`, `type`, `press`, `scroll`, `wait`, `dialog_*`, `storage_set`, `detach` |
| `edge_shot` | Primer-stabilized screenshot (`png`/`jpeg`, `autoFocus`/`restoreFocus`, `mark: true` Set-of-Mark, `ref`/`selector`/`clip`, `wake`) or `format: "pdf"` |
| `edge_net` | CDP `net_start`/`net_stop`/`net_list`/`net_body`, zero-bar `light_net_start`/`light_net_stop`/`light_net_list`, CDP Fetch `mock_add`/`mock_list`/`mock_clear`, and `console_*` |
| `edge_rpc` | Direct bridge RPC or raw CDP command escape hatch |
| `capture_page_audio` | Silent cross-frame audio & HLS/m3u8 (AES-128 + optional `ffmpeg` remux) extraction to `Downloads/agent_edge_audio/` returning local `filePath` (zero Base64) |
| `cleanup_downloaded_audio` | Strictly confined cleanup for `Downloads/agent_edge_audio/` temp files & download records (`filePath`/`filePaths`/`downloadId`/`all`) |
| `edge_download` | Confined general file download tracking (`download`, `wait_click`, `list`, `cleanup`) isolated to `Downloads/agent_edge_downloads/` |

### CLI Quick Reference (`edge-ctl`)

Target `<tab>` accepts `<tabId>`, `--active`, or `--url <regex>` (plus `--browser edge|chrome`, `--client <id>`, and `--agent <id>` before or after the subcommand).

```bash
edge-ctl health
edge-ctl tabs
edge-ctl claim --url "https://example.com" --agent worker-a
edge-ctl read --active --max 3000 --wake
edge-ctl snapshot --active --viewport --diff --wake
edge-ctl snapshot --active --role button --name "Submit" --exact
edge-ctl wait 12345 --role dialog --timeout 10000 --wake
edge-ctl hover-ref --active e2
edge-ctl click-ref --active e3 --double --auto-wait 1500
edge-ctl dom-click 12345 --role button --name "Save" --agent worker-a
edge-ctl fill --active --role textbox --name "Email" "user@example.com" --auto-wait 1000
edge-ctl select --active --target-label "Country" --label "China"
edge-ctl fill-ref --active e4 "hello"
edge-ctl capture-audio --active --wake
edge-ctl cleanup-audio "<filePath>"
edge-ctl shot --active out.jpg --mark --jpeg --wake
edge-ctl cookies --active --domain github.com
edge-ctl release 12345 --agent worker-a --close
edge-ctl detach --all
```

New `v1.7.0` flags: `--wake`, `--diff`, `--locator '<json>'`, `--role <r>`, `--name <n>`, `--label <l>`, `--target-label <l>` (on `select`), `--exact`, `--auto-wait <ms>`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `BRIDGE_HOST` | `127.0.0.1` | Bind address |
| `BRIDGE_WS_PORT` | `9223` | Extension WebSocket port |
| `BRIDGE_HTTP_PORT` | `9224` | Local HTTP RPC port |
| `BRIDGE_HTTP` | `http://127.0.0.1:9224` | Client/CLI target URL |
| `BRIDGE_TOKEN` | *(auto file)* | Explicit Bearer/query token (forces `strict` auth mode; otherwise auto-reads `~/.agent-edge-bridge/token`) |
| `BRIDGE_AUTH_MODE` | `dual` | `dual` (`/v2/*` requires token, `v1` compat track), `strict` (all HTTP + WS require token), or `none` (`--compat-v1-no-auth`) |
| `BRIDGE_TOKEN_FILE` | `~/.agent-edge-bridge/token` | Override local per-user token file path |
| `BRIDGE_CLIENT_ID` | *(empty)* | Route requests to a specific extension `clientId` (overrides `BRIDGE_BROWSER`) |
| `BRIDGE_BROWSER` | *(empty)* | Route requests to a specific browser type (`edge`, `chrome`, etc.) |
| `BRIDGE_PREFER_BROWSER` | `edge` | Preferred primary browser when multiple browsers connect (`edge`, `chrome`, or `none`) |
| `BRIDGE_AGENT_ID` | *(empty)* | Default multi-agent lease identity (`mcp-server` auto-generates one per process) |

### Verification & Self-Tests

```bash
npm test           # Isolated offline security, MV3 ESM, R3/R4/R5 & CLI/MCP schema suite (no browser needed)
npm run mcp-test   # Live Stdio MCP end-to-end test (reload extension in browser first)
npm run smoke      # Live browser smoke test (reload extension in browser first)
```

---

<a id="中文"></a>

## 中文

**零第三方依赖、零构建的本地浏览器控制桥**（纯 Node.js 18+ + 原生 MV3 ESM 扩展 + Stdio MCP Server + `edge-ctl` CLI），支持**多个并发 Agent 安全共用同一个浏览器窗口下的不同标签页**，直接驱动用户**正在使用、已保留真实登录态**的浏览器，无需重启浏览器或重新登录。

### 核心特性

- **AI Agent 实战技能手册全面升级与 npm 零告警打包（v2.0.2）**：
  - 将 `skill/edge-browser-control/SKILL.md` 重构为高杠杆实战手册（L1 零黄条优先分级升级、`light_net` → 登录态 `fetch` 接口捷径流、Snapshot 3.0 `diff` + `steps[]` 批处理、Set-of-Mark 闭环、HLS/下载/Mock 工作流与并发租约铁律），拆出按需扩展参考 `references/cli-and-mcp-reference.md`，`install.ps1` 同步拷贝 `references/`，并规范化 `package.json` 实现零告警、零残留的 npm 发行。
- **全栈性能与稳定性极限加固（v2.0.1）**：
  - **WebSocket 18.5× 极速解掩码与协议加固（`ws-lite.mjs`）**：4 字节对齐 `Uint32Array` 就地 XOR 解掩码（~11 GB/s，8 MB 帧仅 `0.71 ms`）、粘包 `upgrade` `head` 透传、严格 RFC 6455 控制帧与 RSV 校验、`terminate()` 兜底销毁套接字与回调防泄漏。
  - **零阻塞桥接与亚毫秒热路径（`bridge.mjs`、`client.mjs`、`auth.mjs`、`mcp-server.mjs`）**：异步 `spawn` 执行 `ffmpeg` 转封（彻底消除事件循环卡顿）、5 秒 Pong 死连接秒切备、`tabId: "active"` 租约拦截、原子 `flag: 'wx'` 令牌创建、内存令牌缓存 + 401 自动热重载（`/v2/health` 仅 `0.38 ms/req`）、二进制 `/shot` 直传、启动并发合并、O(N) MCP stdin 拆帧及非幂等动作防重发。
  - **MV3 扩展防竞态与 DOM 提速（`extension/src/*.js`）**：旧 Socket 竞态守卫 + `ensureConfigLoaded()` 单例、`chrome.debugger` 代际守卫与 `Fetch.requestPaused` 必达兜底、轻嗅探有界流式预览（跳过 SSE / >2 MB）、O(1) 标签与兄弟节点索引、单遍 `dom.read`、节流 `MutationObserver`、CDP 点击兜底抬起及 HLS/Blob 内存上限与文件名零竞态。
- **`npx` 零克隆分发、跨平台守护与 `/v2/*` 双轨安全协议（v2.0.0）**：
  - **`npx agent-edge-bridge init` & `npx -y agent-edge-bridge mcp`**：一键导出解压缩扩展至 `~/.agent-edge-bridge/extension`、生成本机密钥、为 **Antigravity / Claude Code / Cursor / Codex CLI / Windsurf** 安全合并 MCP 配置（自动 `.bak` 备份 + JSON/TOML 幂等写入）并注册开机自启。
  - **三端统一守护管理（`edge-ctl service install|status|uninstall|render`）**：零依赖统一驱动 Windows 计划任务（`wscript` 无黑框）、macOS `launchd`（`~/Library/LaunchAgents/*.plist`）与 Linux `systemd --user`（`~/.config/systemd/user/*.service`）。
  - **本机自动令牌 + `/v2/*` 双轨兼容协议**：首次启动自动生成 `~/.agent-edge-bridge/token`（`0600`），`/v2/health`、`/v2/tabs`、`/v2/rpc`、`/v2/trace`、`/v2/shot`、`/v2/shutdown` 默认强制 Bearer 鉴权与标准化响应信封，双浏览器租约按 `${clientId}:${tabId}` 命名空间严格隔离；同时在 `v2.x` 全生命周期内完整保留 `v1` 兼容层（默认 `dual`，支持 `--strict-auth` 全端点强制与 `--compat-v1-no-auth` 兼容开关）。
  - **CI/发版自动化与商店打包**：内置纯 Node 零依赖扩展 ZIP/SHA256 打包器（`npm run pack:extension`）、`16/48/128` 图标、GitHub Actions 三端矩阵 CI/Release，以及 Chrome Web Store / Edge Add-ons 隐私与审核文档（`docs/PRIVACY.md`、`docs/STORE_LISTING.md`）。
- **零第三方依赖与原生 MV3 ESM 模块化（v2.0.2）**：纯 Node.js 标准库实现（`node >= 18`，无需 `npm install`）；扩展拆分为零构建原生 MV3 ESM 无环模块（`extension/background.js` 入口 + `extension/src/{state,utils,ws-client,cdp,tabs,snapshot,actions,media,network}.js`，`minimum_chrome_version: "116"`）。
- **无黄条接口嗅探、CDP Mock、通用下载/HLS 与轻量可观测性（v1.8.0）**：
  - **零黄条页面级 Fetch/XHR 轻嗅探（`edge_net` `light_net_*`）**：不挂 `chrome.debugger`、不弹黄条捕获真实业务请求与响应预览（自动过滤静态资源）。
  - **CDP `Fetch` 请求拦截与 Mock（`edge_net` `mock_*`）**：支持按 URL 正则拦截并返回自定义 JSON/状态码、屏蔽广告/埋点请求或改写请求头，并统计命中次数。
  - **通用文件下载跟踪（`edge_download`）与 HLS/m3u8 流媒体捕获**：支持直链下载与点击触发下载跟踪，统一归口至受限目录 `Downloads/agent_edge_downloads/` 并沿用严格防遍历/防符号链接清理；`capture_page_audio` 新增 `.m3u8` 播放列表与 AES-128 原生分片拼装，检测到本机 `ffmpeg` 时可选无损转封（无 `ffmpeg` 时零依赖优雅降级）。
  - **轻量原生可观测性**：升级扩展 Popup 实时看板（Primary/Standby 标识、活跃租约、最近错误）、桥端环形 `GET /trace`（含 p50/p95 耗时统计）及 `edge-ctl doctor` 一键诊断。
- **休眠 / 冻结标签页分级智能唤醒（v1.7.0）**：
  - `tabs.list` 暴露标准化字段 `discarded`、`frozen`、`autoDiscardable`。
  - **`frozen` 标签页**（效率模式冻结、内存仍在）自动通过 `withWindowFocusLock` 无损瞬切唤醒并恢复原焦点（不 `reload`、不丢表单）。
  - **`discarded` 标签页**（渲染进程已回收）默认 `<500 ms` 快速失败返回 `TAB_DISCARDED`；显式传 `wake: true`（CLI `--wake`）自动 `reload` 并等待完成（`allowSharedRead` + `wake` 跨 Agent 越权会被 `409` 拦截，且带 `wake` 的请求同 Tab 自动串行）。
- **Snapshot 3.0（v1.7.0）**：
  - **增量 Diff（`diff: true` / `--diff`）**：基于 LRU `snapshotCache` 对比上次快照，省略重复 `items` 并仅返回 `added`、`changed`（含 `changedFields`）、紧凑 `removed` 与 `unchangedCount` / `stats.savedItems`，同时保持 `e1..eN` 句柄有效。
  - **语义 `locator`**：`{ role, name, label, text, exact, nth }` 贯通 `dom.snapshot`、`dom.locate`、`dom.fill`、`dom.click`、`dom.select`、`dom.wait`。
  - **复杂前端增强**：嵌套 Open Shadow DOM 深度提至 `12`（带 `visitedRoots` 防环 + `shadowPath` / `>>>` 穿透语法）、虚拟滚动容器 `scrollContainers` 提示、`aria-*` 状态（`expanded`/`checked`/`disabled`/`selected`），并与跨域子 `iframe`（`pageSnapshotChildFrameFunc`）能力对齐。
- **动作引擎自愈 & 后台连截稳态（v1.7.0）**：
  - **交互自愈等待（`autoWaitMs`，默认 `1000 ms`）**：目标已可见且未禁用时 `0 ms` 零额外延迟立即执行，否则用 `MutationObserver` + 轮询等待就绪。
  - **CDP / DOM 智能互备（`via` + `fallbackReason`）**：`click` 执行跨帧/Shadow 遮挡命中检测，遇遮挡（`cdp_occluded`）或超时/错误自动回退 `dom-fallback`；`dom.fill` 遇复杂编辑器（`ProseMirror`/`ql-editor`/`CodeMirror`/`monaco-editor`/`ace_editor`/`tox-edit-area`/Slate）或写后回读被框架拒收（`dom_write_rejected`）自动降级 CDP 键入。
  - **`captureWithPrimer` 连截稳态**：维护每 Tab `shotState`（`pendingDrain`、`lastSuccessAt`、`consecutiveSlow`），热态连截拉宽 `effectivePrimerMs` 并排空在途截屏，彻底消除 5 连截第 5 帧尖刺与超时泄漏。
- **双浏览器确定性路由（v1.6.1）**：根据 UA 自动识别 `edge` / `chrome` / `opera` / `vivaldi`，严格按 `clientId` > `browser`（`BRIDGE_BROWSER` / `--browser edge|chrome`）> `primary` 路由（默认 `--prefer-browser edge`），绝不静默串台。
- **静默网页抓音 & Vue/React 填表（v1.6.0）**：`capture_page_audio` 双重静音锁 + 跨框嗅探 + 原生下载至 `Downloads/agent_edge_audio/`（零 Base64），`cleanup_downloaded_audio` 严格路径隔离清理；`dom.fill`/`dom.select`/`dom.click` 原生 `value` setter + React `_valueTracker`。
- **同窗口多 Agent 并发 & 安全默认（v1.5.0）**：`tab.claim`/`release`/`leases`（`409` 隔离 + `autoDiscardable: false`）与按 `tabId` 串行队列；仅监听 `127.0.0.1:9223` / `9224`，`Host`/`Origin` 校验、禁用 `OPTIONS`、`POST /rpc` 强制 `application/json`、可选 `BRIDGE_TOKEN`。

### 快速开始

#### 方式一：`npx` 零克隆一键初始化（Windows / macOS / Linux 推荐）

```bash
# 自动导出扩展、生成本机令牌、配置 MCP 客户端（支持 Antigravity/Claude Code/Cursor/Codex/Windsurf）并安装守护进程
npx agent-edge-bridge init
```

然后在 Edge（`edge://extensions/`）或 Chrome（`chrome://extensions/`）加载 `~/.agent-edge-bridge/extension`，运行 `npx agent-edge-bridge doctor` 验证。

#### 方式二：Windows 克隆仓库一键安装（Antigravity / 命令行）

1. 下载并解压发布包（或 `git clone` 本仓库）。
2. 在 PowerShell 运行一键安装脚本：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
   *（可选参数：`-SkipMcp`、`-SkipAutostart`、`-SkipShim`、`-TargetDir`、`-Node`、`-Uninstall`）*
3. 在 Edge / Chrome 加载或刷新扩展：
   - 打开 `edge://extensions/`（或 `chrome://extensions/`）
   - 开启右上角 **开发人员模式** -> 点击 **加载解压缩的扩展**，选择 `%USERPROFILE%\.agents\skills\edge-browser-control\runtime\extension`（或本仓库 `./extension`）；若从旧版升级，请点击 **Agent Edge Bridge** 刷新 🔄 以激活 MV3 ESM 新版本。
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
npm test           # 离线安全校验、MV3 ESM、R3/R4/R5 与 CLI/MCP Schema 回归测试（无需浏览器）
npm run mcp-test   # Stdio MCP Server 端到端测试（需先在浏览器刷新扩展并连上真实浏览器）
npm run smoke      # 实机全链路冒烟测试（需先在浏览器刷新扩展并连上真实浏览器）
```

## License

[MIT](./LICENSE) © 2026 [ziui1008](https://github.com/ziui1008)
