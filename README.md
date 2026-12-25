<div align="center">

# Agent Edge Bridge

**Let AI coding agents drive your real, already-logged-in Edge & Chrome — zero dependencies, zero build, zero yellow debugging bar.**

[![npm version](https://img.shields.io/npm/v/agent-edge-bridge?color=0ea5e9&logo=npm)](https://www.npmjs.com/package/agent-edge-bridge)
[![CI Matrix](https://github.com/ziui1008/agent-edge-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/ziui1008/agent-edge-bridge/actions/workflows/ci.yml)
[![Node.js >=18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-10b981)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366f1.svg)](./LICENSE)
[![M8ven Score](https://m8ven.ai/badge/mcp/ziui1008-agent-edge-bridge-cja242?v=6ef327ad63496afcee7a422be24cfa43)](https://m8ven.ai/mcp/ziui1008-agent-edge-bridge-cja242?s=readme)

[English](#english) · [中文文档](#中文) · [Releases](https://github.com/ziui1008/agent-edge-bridge/releases) · [Privacy Policy](./docs/PRIVACY.md) · [Store Submission Guide](./docs/STORE_LISTING.md)

</div>

---

<a id="english"></a>

## Why Agent Edge Bridge?

Traditional browser automation (Playwright, Puppeteer, headless Chromium) spawns a fresh, logged-out browser profile or forces you to restart your daily browser with `--remote-debugging-port`.

**Agent Edge Bridge** connects directly to your **running Microsoft Edge and Google Chrome** via a lightweight native MV3 extension and a pure Node.js (`>=18`) loopback bridge (`127.0.0.1`). Your cookies, SSO sessions, extensions, and tabs stay untouched — and multiple AI agents can work in parallel across separate tabs in the same window.

| Capability | Headless / Playwright | Agent Edge Bridge (`v2.3.1`) |
| --- | --- | --- |
| Uses your real, already-logged-in browser | No (fresh profile / restart required) | **Yes — zero restart, zero re-login** |
| Avoids Chrome's yellow "debugging this browser" bar | No (always CDP-attached) | **Yes — 90% of read/fill/sniff ops run zero-bar (`chrome.scripting`)** |
| Multi-agent concurrency in one window | Manual profile isolation | **Built-in `${clientId}:${tabId}` exclusive leases (`409` guard) + per-tab queues** |
| Token efficiency on complex SPAs | Full DOM dumps / screenshots | **Snapshot 3.0 incremental `diff: true` (saves 80–95% tokens) + semantic locators** |
| Dependencies & build step | Heavy browser binaries + npm tree | **Zero third-party dependencies, zero build, ~223 KB npm package** |
| Dual-browser routing (Edge + Chrome side-by-side) | Manual endpoint wiring | **Deterministic UA routing (`edge-bridge` / `chrome-bridge`, zero cross-talk)** |

---

## 30-Second Quick Start

### Option 1: Zero-Clone `npx` Setup (Windows / macOS / Linux — Recommended)

```bash
# Exports the MV3 extension to ~/.agent-edge-bridge/extension,
# generates a per-user local token, configures your MCP client(s), and sets up autostart
npx -y agent-edge-bridge init
```

Non-interactive example:

```bash
npx -y agent-edge-bridge init --yes --client antigravity,claude-code,cursor,codex,windsurf --browser both
```

1. Open `edge://extensions/` (or `chrome://extensions/`), enable **Developer mode**, click **Load unpacked**, and select `~/.agent-edge-bridge/extension` (or download the pre-packaged ZIP from [Releases](https://github.com/ziui1008/agent-edge-bridge/releases)).
2. Verify end-to-end health:

```bash
npx -y agent-edge-bridge doctor
```

### Option 2: Windows One-Click Local Install (with Built-In AI Agent Skill)

```powershell
git clone https://github.com/ziui1008/agent-edge-bridge.git
cd agent-edge-bridge
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

> Installs the runtime, `edge-ctl` PATH shim, Windows hidden autostart task, MCP config, and the upgraded AI Agent Skill (`SKILL.md` + `references/cli-and-mcp-reference.md`). Supports `-SkipMcp`, `-SkipAutostart`, `-SkipShim`, `-TargetDir`, `-Node`, `-Uninstall`.

### Option 3: Manual MCP Configuration (Claude Code / Cursor / Codex / Windsurf / Antigravity)

```json
{
  "mcpServers": {
    "edge-bridge": {
      "command": "npx",
      "args": ["-y", "agent-edge-bridge", "mcp"],
      "env": { "BRIDGE_BROWSER": "edge" }
    }
  }
}
```

> Set `"BRIDGE_BROWSER": "chrome"` in a second server entry (`chrome-bridge`) to drive Edge and Chrome simultaneously from the same bridge.

---

## Architecture

```mermaid
flowchart LR
    Agent["AI Agents (MCP 10 Tools) / edge-ctl CLI"] -->|"HTTP Keep-Alive 127.0.0.1:9224<br/>/v2/* Bearer Token + v1 Compat"| Bridge["bridge.mjs (Pure Node.js >=18)<br/>RFC 6455 ws-lite (~12 GB/s XOR)<br/>Composite Leases & Per-Tab Queues"]
    Bridge -->|"WS 127.0.0.1:9223<br/>Primary / Standby Failover"| Ext["Native MV3 ESM Extension<br/>background.js + src/*.js"]
    Ext -->|"L1 Zero-Yellow-Bar (90% ops)"| Script["chrome.scripting<br/>Snapshot 3.0 / Vue-React Fill / Light Net"]
    Ext -->|"L2 On-Demand CDP (1-click detach)"| CDP["chrome.debugger<br/>Trusted Input / Shots / PDF / Fetch Mock"]
```

---

## Core Capabilities

- **Zero-Yellow-Bar First (L1 → L2 Escalation)**
  - **L1 Fast Path (`chrome.scripting`)**: DOM reading across cross-origin iframes, Snapshot 3.0, Vue/React/Shadow DOM form filling, main-world Fetch/XHR light network sniffing (`light_net_*`), logged-in `fetch`, storage/cookies, audio/HLS extraction, and downloads — all **without attaching `chrome.debugger`**.
  - **L2 On-Demand CDP (`chrome.debugger`)**: Trusted mouse/keyboard/drag/upload events, primer-stabilized screenshots & Set-of-Mark (`mark: true`), PDF export, JS `eval`, CDP `Fetch` request mocking/blocking, and console capture — with one-click detach in the popup or `edge_tabs(action="detach_all")`.
- **Snapshot 3.0 & Self-Healing Action Engine**
  - **Incremental Diff (`diff: true`)**: Per-tab LRU baseline cache returns only `added`, `changed` (with `changedFields`), `removed`, and `unchangedCount` while keeping `e1..eN` refs fresh — cutting follow-up token usage by 80–95%.
  - **Semantic Locators & Complex DOM**: `{ role, name, label, text, exact, nth }`, 12-level nested Open Shadow DOM (`>>>` piercing syntax), cross-origin child frames, ARIA states, and virtualized scroll container detection (`scrollContainers`).
  - **Batched `steps[]` & Smart Fallbacks**: Pack multi-step form flows into a single `edge_act` call with `autoWaitMs`; `fill` automatically falls back to CDP on Monaco/CodeMirror/ProseMirror/Quill/Slate or masked inputs; `click` runs cross-frame occlusion hit-tests and falls back to `dom-fallback` when covered.
- **API Sniffing, CDP Fetch Mocking, Authenticated Downloads & Silent HLS Audio**
  - **Zero-Bar Light Net → Logged-In `fetch`**: Discover real backend APIs via `light_net_*` (bounded streaming previews, auto-skipping static assets & SSE), then query them directly with live browser cookies.
  - **CDP `Fetch` Mock**: Fulfill matched URLs with custom JSON/status, block trackers/ads, or inject request headers with hit counters.
  - **Confined Downloads & Silent Audio/HLS**: Track direct or click-triggered authenticated downloads into `Downloads/agent_edge_downloads/`; capture page audio and `.m3u8` HLS streams (including AES-128 Web Crypto decryption & async non-blocking `ffmpeg` remux) under a refcounted mute lock into `Downloads/agent_edge_audio/` (zero Base64).
- **Popup Zero-Bar Action Recorder & AI Task Tab Groups (`v2.3.0`)**
  - **Record → `steps[]` / `edge-ctl batch`**: Click **Start Recording** in the extension popup (or run `edge-ctl record start`) to capture clicks, form fills, `<select>` choices, `Enter`/`Escape`, and multi-page navigations via zero-yellow-bar `ISOLATED` world listeners — with automatic password redaction (`<PASSWORD_REDACTED>`), consecutive-fill coalescing, Shadow DOM `shadowPath` preservation, and one-click export to MCP `edge_act(steps=[...])` or CLI `edge-ctl batch` JSON.
  - **AI Task Tab Groups (`chrome.tabGroups`)**: Opt-in per-claim (`group: true`, `groupTitle`, `groupColor`, `collapsed`) or global toggle (Popup checkbox / `--auto-tab-group` / `BRIDGE_AUTO_TAB_GROUP=1`) automatically organizes claimed tabs into color-coded browser tab groups (reusing matching titles per window) and cleanly ungroups them on `release`.
- **Multi-Agent Concurrency, Dual-Browser Routing & Tiered Tab Wakeup**
  - **Composite Leases (`${clientId}:${tabId}`)**: `tab.claim` locks a background tab (`autoDiscardable: false`, `409` conflict protection including `tabId="active"` bypass prevention) while distinct tabs execute 100% in parallel.
  - **Tiered Tab Wakeup**: `frozen` tabs auto-wake losslessly without reload; `discarded` tabs fail fast (`<500 ms`, `TAB_DISCARDED`) unless `wake: true` is passed.
- **Security-First & Hardened Performance (`v2.0.1`–`v2.3.1`)**
  - **Snapshot Diff & Runtime Stability (`v2.3.1`)**: Content-first 4-pass bucket matching (plus `:nth-of-type(*)` structural normalization) eliminates cascading `text` diffs and false tail `added`/`removed` entries when inserting or deleting items at the top of dynamic lists; O(1) sibling `:nth-of-type` indexing & bounded `<label>` traversal (`snapshot.js`); zero-serialization short-circuit under `>32 MB` WS hard backpressure & unified `helloTimer` cleanup (`ws-client.js`); coalesced trailing `chrome.storage.session` writes, zero-allocation idle `tabs.onUpdated`/`onRemoved` listeners & closed-tab cleanup (`recorder.js`); re-entrancy-guarded `waitForTabComplete` polling (`tabs.js`); resolved `clientId` routing for `tab.keepAwake` & stale-lease guard after `tab.group` (`bridge.mjs`).
  - **Audit Hardening (`v2.2.3`)**: WebSocket RPC responses strictly verify `p.conn === conn` with 96-bit CSPRNG RPC IDs (eliminating cross-connection response spoofing); extension auth moves to first-frame `auth.challenge` + `HMAC-SHA256` (zero `?token=` in WS URL by default); default `dual` mode parks unauthenticated/unlisted extensions in an isolated `pending_approval` quarantine (zero RPC routing, zero `rpcCount` leak, zero primary hijack) with zero-reconnect hot-promotion via `edge-ctl allow-ext pin-connected`; `ws-lite` enforces strict RFC 6455 masking, fragmentation, opcode, and fatal UTF-8 validation; `client.mjs` restricts `reusedSocket` retries to idempotent requests; Windows token ACLs tighten via `icacls`; `capture-audio --remux` supports both HLS and direct-link audio; Snapshot diff ignores 1–3 px subpixel layout jitter, exposes `baselineReason`/`changedParams`, and includes `[contenteditable]` editors; `detach --all` preserves `snapshotRefs`/`snapshotCache`.
  - **Loopback-Only, Default HTTP Bearer Auth, TOFU Allowlist & Anti-Hijack**: Auto-generates `~/.agent-edge-bridge/token` (`0600`, atomic `flag: 'wx'`); **all HTTP control endpoints (`/rpc`, `/tabs`, `/shot`, `/trace`, `/allow-ext`, `/shutdown`, `/v2/*`) require Bearer / `X-Bridge-Token` by default** (query `?token=` disabled by default, unauthenticated `/health` sanitized, opt-in `--compat-v1-no-auth` for legacy clients). Supports Trust-On-First-Use extension pinning (`--tofu-allow-ext`, `edge-ctl allow-ext add|list|remove|pin-connected|tofu`), strict trust-rank primary anti-hijack protection, hardened `Host` validation, RFC 6455 WebSocket handshake compliance, strict JSON root validation, and `download.start` / `nav` / `page.fetch` URL scheme allowlists.
  - **H1–H4 & F1–F20 Deep Hardening (`v2.2.2-alpha` → `v2.2.3`)**: `tab.close active` and multi-window active routing resolve via `tab.resolveActive` / `lastFocusedWindow` with fail-closed `409 TAB_LOCKED` enforcement; `allowSharedRead` restricts `page.fetch` strictly to read-only bodyless `GET`/`HEAD`; oversized `>32 MB` WS frames stream-drop cleanly with per-RPC `413 PAYLOAD_TOO_LARGE` while keeping WS and concurrent RPCs alive (plus extension `>24 MB` outbound cap); per-connection `512` RPC queue isolation (`503 RPC_QUEUE_FULL`) prevents a hung extension from starving a healthy standby; `file.upload` pre-validates file paths, `click`/`dom.click` throw `ELEMENT_DISABLED`, `dom.fill` verifies CDP fallback read-back, `type`/`press`/`keys` use single-flight refcounted `FocusEmulation`, `dom.wait` uses frame-swap-resilient slice polling, `nav.history` falls back to CDP history entries, and `evaluate()` never retries non-idempotent timeouts.
  - **Element-Driven Interactions & Structured Errors (`v2.2.1`–`v2.2.3`)**: `drag` supports `fromSelector`/`toSelector`, `fromRef`/`toRef`, and semantic locators with auto-scroll; `file.upload` pierces Open Shadow DOM (`>>>` / `shadowPath`) and cross-origin iframes via CDP `backendNodeId`; `dom.wait` supports composite `anyOf` branches; structured `{ code, retryable, hint }` errors (including `TAB_NOT_FOUND`, `UNSUPPORTED_PAGE`, and v1 `401`) propagate cleanly across Bridge v1/v2, `/trace`, `client.mjs`, and MCP; Windows file relocation retries transient `EBUSY`/`EPERM` locks and falls back on cross-volume `EXDEV`. Also includes `click` `strict: true` + instant modal resolution, background `press`/`type` focus lock, `mock_add` glob/regex + status validation, exact-first `select`, and `richMode: 'html'`.
  - **Sub-Millisecond Hot Path & Extreme Stability (`v2.2.2`–`v2.2.3`)**: Word-aligned `Uint32Array` WebSocket XOR unmasking (~7.8–12 GB/s), zero-`cork` single-write WS framing up to `64 KB`, `1 MB` control-frame backpressure headroom (`ping`/`pong`/`welcome`/`auth.challenge`) + extension `bufferedAmount` guard (`16 MB` soft / `32 MB` hard), O(1) fixed-size ring buffers (`rpcTrace`, `netState`, `consoleState`, `lightNet` with `2M`-char FIFO memory budget), MV3 service worker hibernation persistence for `snapshotRefs`/`snapshotCache` via `chrome.storage.session`, generation-safe `withFocusEmulation` & timeout-guarded `withWindowFocusLock`, pre-encoded CDP Fetch mock responses, zero post-win `captureWithPrimer` drain stall, pruned Snapshot traversal & `fastText` / `locator.role` short-circuiting, adaptive `dom.wait` polling (`30 → 60 → 120 ms`), 10 s WS handshake watchdog, 5 s Pong dead-peer failover, O(N) MCP stdio framing, and non-blocking async `ffmpeg` remux.
  - **MCP 2025-03-26+ Tool Annotations (`10/10` Tools)**: Every MCP tool exposes explicit boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` annotations (plus `title`) matching worst-case handler behavior; `edge_read(mode="fetch")` strictly enforces read-only bodyless `GET`/`HEAD` (`readOnlyHint: true`), routing write fetches to `edge_rpc(method="page.fetch")` or `edge_eval`.
  - **Built-In AI Agent Skill Playbook**: Ships [skill/edge-browser-control/SKILL.md](./skill/edge-browser-control/SKILL.md) + progressive [references/cli-and-mcp-reference.md](./skill/edge-browser-control/references/cli-and-mcp-reference.md) so AI agents automatically follow L1→L2 escalation, `light_net → fetch`, `diff: true`, and batched `steps[]`.

---

## 10 Cohesive MCP Tools

| Tool | What It Does |
| --- | --- |
| `edge_tabs` | `list` (`discarded`/`frozen`/`autoDiscardable`/`groupId`), `health`, `trace` (p50/p95 RPC stats), `open`/`close`/`close_blanks`, `activate`/`focus`/`back`/`forward`/`reload`, `claim`/`renew`/`release`/`leases`, `group`/`ungroup`/`groups` (`chrome.tabGroups`), `detach`/`detach_all` |
| `edge_read` | Zero-bar read-only `read`, `snapshot` (`diff`, `locator`, `viewportOnly`, `rootSelector`, Shadow DOM & iframes), logged-in `fetch` (`GET`/`HEAD`, no body), `storage`, `cookies` (`readOnlyHint: true`) |
| `edge_act` | Single step or batched `steps[]` (`autoWaitMs`, `locator`, `wake`): `nav`, `fill`/`fill_ref`, `select`, `dom_click`, `click*`/`hover*`, `drag`, `upload`, `type`, `press`, `scroll`, `wait`, `dialog_*`, `storage_set`, `detach` |
| `edge_shot` | Primer-stabilized screenshots (`mark: true` Set-of-Mark, `ref`/`selector`/`clip`, `fullPage`, `jpeg`/`png`) or PDF export (`format: "pdf"`) |
| `edge_net` | Zero-bar `light_net_*`, CDP `net_*`, CDP Fetch `mock_add`/`mock_list`/`mock_clear`, and `console_*` |
| `edge_eval` | Evaluate JavaScript in any tab with live session cookies |
| `capture_page_audio` | Silent cross-frame audio & HLS `.m3u8` capture (AES-128 + optional `ffmpeg` remux) returning local `filePath` |
| `cleanup_downloaded_audio` | Strictly confined cleanup for `Downloads/agent_edge_audio/` |
| `edge_download` | Authenticated `download`, `wait_click`, `list`, and confined `cleanup` in `Downloads/agent_edge_downloads/` |
| `edge_rpc` | Escape hatch for raw bridge RPC or raw CDP commands |

---

## CLI (`edge-ctl`) & Self-Tests

```bash
# Lifecycle, daemon & diagnostics (Windows schtasks / macOS launchd / Linux systemd)
edge-ctl doctor
edge-ctl service install
edge-ctl token status
edge-ctl trace --limit 20

# Zero-bar inspection & self-healing actions
edge-ctl tabs
edge-ctl claim --url "https://example.com" --agent worker-a
edge-ctl snapshot --active --viewport --diff
edge-ctl fill --active --role textbox --name "Email" "user@example.com"
edge-ctl shot --active out.jpg --mark --jpeg
edge-ctl detach --all
```

```bash
npm test           # Isolated offline security, MV3 ESM, H1-H4/F1-F20, CLI/MCP & packaging suite (Sections [1]-[20])
npm run mcp-test   # Live Stdio MCP end-to-end test
npm run smoke      # Live browser smoke test
npm run pack:extension  # Build store-ready deterministic MV3 ZIP + SHA256SUMS.txt
```

<details>
<summary><strong>Directory Layout & Environment Variables</strong></summary>

```text
agent-edge-bridge/
├── .github/workflows/            # Cross-OS CI matrix (12 jobs) & tag-triggered GitHub Release
├── docs/
│   ├── PRIVACY.md                # Bilingual Privacy Policy (127.0.0.1 only, zero telemetry)
│   └── STORE_LISTING.md          # Chrome Web Store & Edge Add-ons submission guide
├── bridge/                       # Pure Node.js >=18 daemon, ws-lite, auth, service, wizard, CLI, MCP Server
├── extension/                    # Zero-build native MV3 ESM extension (background.js + src/*.js + 16/48/128 icons)
├── skill/edge-browser-control/   # Ready-to-use AI Agent Skill playbook (SKILL.md + references/)
├── install.ps1                   # Windows one-click installer / uninstaller
└── package.json                  # Zero dependencies (dependencies: {})
```

| Variable | Default | Description |
| --- | --- | --- |
| `BRIDGE_HOST` | `127.0.0.1` | Loopback bind address |
| `BRIDGE_WS_PORT` / `BRIDGE_HTTP_PORT` | `9223` / `9224` | Extension WebSocket & local HTTP RPC ports |
| `BRIDGE_AUTH_MODE` | `dual` | `dual` (`/v2/*` token + `v1` compat), `strict` (all HTTP + WS), or `none` |
| `BRIDGE_TOKEN` / `BRIDGE_TOKEN_FILE` | `~/.agent-edge-bridge/token` | Explicit Bearer token (forces `strict`) or custom token file path |
| `BRIDGE_BROWSER` / `BRIDGE_CLIENT_ID` | *(empty)* | Deterministic routing to `edge`, `chrome`, or a specific extension `clientId` |
| `BRIDGE_PREFER_BROWSER` | `edge` | Primary browser preference when multiple browsers connect (`edge`, `chrome`, `none`) |
| `BRIDGE_AGENT_ID` | *(auto)* | Multi-agent lease identity |

</details>

---

<a id="中文"></a>

## 中文文档

### 为什么需要 Agent Edge Bridge？

传统的浏览器自动化（Playwright / Puppeteer / 无头 Chromium）每次都会拉起一个未登录的干净浏览器，或者逼你用 `--remote-debugging-port` 重启正在使用的浏览器。

**Agent Edge Bridge** 通过一个原生 MV3 扩展 + 纯 Node.js（`>=18`）本地回环桥接服务（`127.0.0.1`），直接驱动你**正在使用、已保留真实登录态的 Microsoft Edge 和 Google Chrome**——无需重启浏览器、无需重新登录，而且支持多个 AI Agent 在同一窗口的不同标签页并发协作。

### 核心优势

- **零第三方依赖、零构建**：纯 Node.js 标准库（`dependencies: {}`）+ 原生 MV3 ESM 模块化扩展，npm 包仅 ~223 KB，全链路可审计。
- **L1 零黄条优先，L2 按需 CDP**：读取 DOM、Snapshot 3.0、Vue/React 填表、Fetch/XHR 轻嗅探（`light_net_*`）、带登录态 `fetch`、静默抓音与文件下载**全程不挂 `chrome.debugger`、不弹黄色调试条**；仅在真实键鼠/截图/PDF/Mock 时按需附加，并支持 Popup 一键摘除。
- **Snapshot 3.0 增量省 Token**：支持 `diff: true`（仅返回 `added`/`changed`/`removed`，交互后立省 80–95% Token）、语义 `locator`（`role/name/label/text`）、12 层嵌套 Shadow DOM（`>>>` 穿透）、跨域 `iframe` 与虚拟滚动容器提示；`edge_act` 支持 `steps[]` 多步合批与智能自愈降级（富文本编辑器自动切 CDP、遮挡自动回退 DOM 点击）。
- **接口捷径流、CDP Fetch Mock 与媒体/下载闭环**：先用零黄条 `light_net_*` 探明页面 API，再用 `edge_read(fetch)` 携带 Cookie 毫秒直取；支持 `mock_add` 拦截伪造 JSON/屏蔽埋点；支持静默抓取音频与 HLS `.m3u8`（AES-128 解密 + 异步 `ffmpeg` 无损转封）及受登录态保护的文件下载（严格隔离清理）。
- **双浏览器确定性路由、AI 任务标签组 & 零黄条动作录制（`v2.3.0`）**：Edge（`edge-bridge`）与 Chrome（`chrome-bridge`）共桥在线零串台；`${clientId}:${tabId}` 复合租约（`409` 越权拦截）+ 可选 `chrome.tabGroups` 自动分组（Popup 一键开关或 `claim --group`）+ 同 Tab 串行/跨 Tab 全并发；扩展 Popup 内置零黄条动作录制器（密码框自动脱敏），一键导出 MCP `edge_act(steps=[...])` 或 CLI `edge-ctl batch` JSON；`frozen` 标签页无损瞬切唤醒、`discarded` 标签页快速失败或按需 `--wake` 重载。
- **性能、安全与 MCP 规范全维加固（`v2.0.1`–`v2.3.1`）**：
  - **Snapshot 列表 Diff 与运行期稳定性（`v2.3.1`）**：同键重复项与 `:nth-of-type(*)` 结构兄弟节点采用四段式内容优先桶匹配，消除列表头插/头删时的级联文本误报与尾部假增删；`pageSnapshotFunc` 同标签兄弟序号 O(1) 索引与 `<label>` 文本扫描上限；`ws-client` 超 32 MB 硬背压前跳过 `JSON.stringify` 并统一回收 `helloTimer`；`recorder.js` 高频会话持久化尾合并写、空闲态零分配短路与关页清失效 `tabId`；`waitForTabComplete` 轮询防重入与 `tab.claim` 路由/陈旧租约防护。
  - **安全与协议合规**：`v2.2.3` 新增 WS RPC 响应 `p.conn === conn` 严格来源绑定与 96-bit 随机 ID（杜绝跨连接结果劫持）、首帧 `auth.challenge` + `HMAC-SHA256` 鉴权（默认禁用 WS `?token=`）、默认 `dual` 未授权扩展隔离配对态（`pending_approval`，禁收发 RPC/禁读 `rpcCount`/禁抢 `primary`，`edge-ctl allow-ext pin-connected` 原地热放行）、`ws-lite` 严格 RFC 6455 掩码/分片/opcode/UTF-8 状态机、`client.mjs` 非幂等 POST 禁重发与 Windows `icacls` 令牌权限收敛；延续全 HTTP 端点默认 Bearer 鉴权、`tab.close active` / 多窗 `tab.resolveActive` 租约对齐、超 32 MB WS 帧流式丢弃与单连接 512 队列熔断、结构化错误（含 `TAB_NOT_FOUND`/`UNSUPPORTED_PAGE`/v1 401）。
  - **极致性能与稳定性**：直链与 HLS 音频统一支持 `ffmpeg --remux`；`Snapshot 3.0` 收录 `[contenteditable]`、忽略 1–3px 亚像素抖动并暴露 `baselineReason`/`changedParams`；`detach --all` 保留 `snapshotRefs`/`snapshotCache`；4 字节对齐 `Uint32Array` 解掩码（~12 GB/s）、全 O(1) 环形缓冲、CDP Fetch Mock 预编码、`captureWithPrimer` 零尖刺连截、`FocusEmulation` 并发单飞引用计数与 `ws-client` 10s 握手看门狗。
  - **MCP 2025-03-26+ 工具注解（10/10 全覆盖）**：全部 10 个 MCP 工具均显式声明布尔型 `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint` 与 `title`，其中 `edge_read(mode="fetch")` 严格限定只读无 body `GET`/`HEAD`（写请求走 `edge_rpc(method="page.fetch")` 或 `edge_eval`），内置实战级 AI Agent Skill 手册（[SKILL.md](./skill/edge-browser-control/SKILL.md)）。

### 30 秒快速上手

#### 方式一：`npx` 零克隆一键初始化（Windows / macOS / Linux 推荐）

```bash
# 一键导出扩展至 ~/.agent-edge-bridge/extension、生成本机令牌、
# 自动写入 Antigravity / Claude Code / Cursor / Codex / Windsurf MCP 配置并注册开机自启
npx -y agent-edge-bridge init
```

1. 在 Edge（`edge://extensions/`）或 Chrome（`chrome://extensions/`）开启 **开发人员模式** → **加载解压缩的扩展** → 选择 `~/.agent-edge-bridge/extension`（也可在 [Releases](https://github.com/ziui1008/agent-edge-bridge/releases) 下载打包好的扩展 ZIP）。
2. 一键体检验证：

```bash
npx -y agent-edge-bridge doctor
```

#### 方式二：Windows 克隆仓库一键安装（含新版 AI Agent Skill）

```powershell
git clone https://github.com/ziui1008/agent-edge-bridge.git
cd agent-edge-bridge
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

> 自动安装运行时、`edge-ctl` 全局命令、无黑框开机自启计划任务、MCP 配置，以及实战版 Skill（`SKILL.md` + `references/cli-and-mcp-reference.md`）。

---

## License

[MIT](./LICENSE) © 2026 [ziui1008](https://github.com/ziui1008/agent-edge-bridge)

