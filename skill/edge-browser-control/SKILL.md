---
name: edge-browser-control
description: Controls the user's real, already-logged-in Edge (edge-bridge) or Chrome (chrome-bridge) via local extension bridge v2.3.0 — zero-yellow-bar DOM reading, Snapshot 3.0 (incremental diff, semantic locators, Shadow DOM/iframes, contenteditable), Vue/React self-healing forms, element-driven drag/upload/anyOf wait & batched steps[], Popup zero-bar action recorder (export MCP steps[] / CLI batch), AI task chrome.tabGroups auto-grouping, zero-bar Fetch/XHR API sniffing (light_net) & logged-in fetch, CDP Fetch mocking, authenticated downloads (edge_download), silent audio/HLS capture & ffmpeg remux, multi-agent concurrent tab leases, Challenge-Response WS auth & isolated pairing quarantine, tiered wakeup, Set-of-Mark screenshots/PDF, MCP tool annotations, and doctor/trace diagnostics. Use for logged-in Edge/Chrome automation; use chrome-devtools for LCP/CSS/memory/Lighthouse debugging.
---

# 控制用户真实的 Edge / Chrome（扩展桥 v2.3.0）

在不重启浏览器、不丢失真实登录态的前提下操控用户正在使用的 Edge / Chrome，支持**同窗口多 Agent 并发隔离**。
权威运行时：`~/.agents/skills/edge-browser-control/runtime/`（或 `npx -y agent-edge-bridge`；全局命令 `edge-ctl`，三端守护 `edge-ctl service`）。完整 CLI 标志、HTTP `/v2/*` 与 `client.mjs` API 见 [cli-and-mcp-reference.md](./references/cli-and-mcp-reference.md)。

## 1. 黄金心法：零黄条优先（L1 → L2 分级升级）

| 层级 | 特点 | 包含工具 / 动作 |
| --- | --- | --- |
| **L1 零黄条快车道（默认优先，覆盖 90% 场景）** | 不挂 `chrome.debugger`、不弹黄色调试条、不触发反调试、亚毫秒级响应 | `edge_tabs`（除 `detach` 外）、`edge_read`（`read` / `snapshot` / `fetch` / `storage`）、`edge_act`（`fill` / `fill_ref` / `select` / `dom_click` / `scroll[mode="auto"]` / `wait` / `storage_set`）、`edge_net`（`light_net_*` 轻嗅探）、`capture_page_audio`、`edge_download` |
| **L2 按需 CDP 深度层（仅必要时升级）** | 会临时附加 `chrome.debugger`（弹出黄条）；**任务结束或不再需要时应调用 `edge_tabs(action="detach_all")`** | `edge_read(mode="cookies")`、`edge_act`（`click*` / `hover*` / `drag` / `press` / `type` / `upload` / `dialog_*`）、`edge_shot`（截图 / PDF）、`edge_eval`、`edge_net`（`net_*` / `mock_*` / `console_*`）、`edge_rpc(cdpMethod=...)` |

## 2. 六大高阶实战打法（最大化发挥插件能力）

### ① 接口捷径流：`light_net_*` 探明 API → `edge_read(fetch)` 毫秒直取
- 遇到翻页列表、后台导出、批量查数时，**不要反复翻页点 UI**：
  1. `edge_net(tab=T, action="light_net_start")`（零黄条，自动跳过静态资源与 SSE）；
  2. 在页面点一次目标操作或翻一页，调 `edge_net(tab=T, action="light_net_list")` 看清真实 API URL、方法、Header 与响应结构；
  3. 只读查询直接用 `edge_read(tab=T, mode="fetch", url=..., method="GET", headers=...)`（严格只读无 body，符合 `readOnlyHint: true`），需要 `POST`/`PUT`/`DELETE` 写请求时用 `edge_rpc(method="page.fetch", tab=T, params={ url, method: "POST", headers, body })` 携带浏览器真实 Cookie / 登录态批量交互，全程零黄条。

### ② Snapshot 3.0 极速省 Token 循环：`snapshot` → `steps[]` 批处理 → `diff: true`
- **首轮定位**：优先 `edge_read(tab=T, mode="snapshot", viewportOnly=true)`（可用 `rootSelector`、`filter` 或 `locator` 缩窄范围），默认已穿透同源/跨域 `iframe` 与 12 层嵌套 Open Shadow DOM。
- **定位优先级**：快照 `ref`（如 `e3`，自动携带 `frameId` 与 `shadowPath`） > 语义 `locator: { role, name, label, text, exact, nth }` > 稳定 CSS（Shadow DOM 手写支持 `host-a >>> host-b >>> button`）。
- **多步合批**：将「填输入框 → 选下拉 → 点击提交 → 等待元素/URL」打包进**单次 `edge_act(tab=T, steps=[...])`**（需要容错可加 `continueOnError: true`），减少 4–5 倍工具往返。
- **增量复查**：交互后再次查看页面变化时，**必传 `diff: true`**——仅返回 `added`/`changed`/`removed` + `unchangedCount`（立省 80–95% Token，且 `e1..eN` 句柄同步刷新）。
- **虚拟列表处理**：若快照返回 `scrollContainers`（尤其 `isVirtualized: true`），先用 `edge_act(tab=T, action="scroll", selector="<容器>", dy=600)` 滚动容器，再 `snapshot(diff=true)` 增量读取新渲染行。

### ③ 动作自愈与路径识别（`autoWaitMs` + `via` / `fallbackReason`）
- 交互动作内置 `autoWaitMs`（默认 `1000ms`，目标已就绪时 `0ms` 零延迟；动态加载慢可调大至 `5000–10000`，关闭传 `0`）。
- **`fill` / `fill_ref` / `select`**：默认走零黄条原生 `value` setter + React `_valueTracker`；若遇富文本/代码编辑器（`ProseMirror`/`Monaco`/`CodeMirror`/`Quill`/`Slate`）或掩码框拒收，自动携带精确跨帧坐标降级 CDP 键入（返回 `via: "cdp"` + `fallbackReason`）。
- **`click_ref` / `click_sel`**：自动执行跨帧/Shadow 遮挡命中检测，遇遮挡或 CDP 超时自动回退 `dom-fallback`（传 `strict: true` 禁降级）。只需触发点击回调、无需真实鼠标事件时，直接用 `dom_click` 保持全程零黄条。
- **元素驱动 `drag` / 穿透 `upload` / 组合 `wait`**：`drag` 支持 `fromSelector`/`toSelector`、`fromRef`/`toRef` 与语义 `locator`；`upload` 自动穿透 Open Shadow DOM（`>>>` / `shadowPath`）与跨源 iframe；`wait` 支持 `anyOf: [...]` 复合条件（任一分支命中即返回 `matchedIndex`）。

### ④ Set-of-Mark 精准视觉闭环（仅在 DOM 不够时截图）
- 仅在 Canvas/WebGL、加密 Webfont、纯图标无标签或布局核验时调用 `edge_shot`；优先局部裁剪（`ref` / `selector` / `clip`）和 `format: "jpeg"` 降低图像体积。
- 需要「看图点哪里」时传 `mark: true`：截图自动叠加 `e1..eN` 编号框并返回图例，随后直接 `edge_act(action="click_ref", ref="eN")` 点击——**免去人工换算 DPR / CSS 坐标误差**。

### ⑤ 静默抓音 / HLS 流媒体 & 带登录态文件下载
- **音频 / 听力题 / `.m3u8` 流**：`capture_page_audio`（强制标签页与媒体双重静音、跨帧/Shadow 嗅探、自动触发懒加载播放后暂停；原生支持 HLS `.m3u8` 与 AES-128 解密拼装，传 `remux: true` 可由本机 `ffmpeg` 异步无损转封为 `mp4`/`mp3`/`m4a`）→ 返回本地 `filePath`（零 Base64）→ 本地转写 → `edge_read`/`edge_act` 填答 → **立即调用 `cleanup_downloaded_audio` 清理**。
- **受登录态保护的文件下载**：直链用 `edge_download(action="download", url=...)`，按钮触发下载用 `edge_download(action="wait_click", tab=T, selector=...)`；文件隔离落盘在 `Downloads/agent_edge_downloads/`，用完 `edge_download(action="cleanup", ...)` 清理。

### ⑥ CDP Fetch Mock 与前端联调（`edge_net`）
- 用 `edge_net(tab=T, action="mock_add", urlPattern=..., json={...}, status=200)` 伪造接口响应、`block: true` 屏蔽广告/埋点、或 `mockAction: "continue", requestHeaders: {...}` 注入测试请求头；配合 `console_start`/`console_list` 抓控制台报错。联调结束务必 `mock_clear` 并 `detach`。

## 3. 双浏览器路由、多 Agent 并发隔离与休眠唤醒

- **双浏览器确定性路由**：
  - **Edge**：MCP 用 `edge-bridge`（建议配置 `BRIDGE_BROWSER=edge`）；CLI 直接 `edge-ctl ...` 或 `--browser edge`。
  - **Chrome**：MCP 用 `chrome-bridge`（建议配置 `BRIDGE_BROWSER=chrome`）；CLI 用 `edge-ctl --browser chrome ...`（多 Profile 可加 `--client <id>`）。
  - 两者共享 `127.0.0.1:9223/9224`，Edge 上线自动为主连接且不踢 Chrome；指定离线浏览器时直接报错，绝不静默串台。
- **同窗口多 Agent 并发铁律（含可选 AI 任务标签组）**：
  1. `edge_tabs(action="claim", url="...", background=true)`（可选 `group=true`, `groupTitle="Agent: 研究"`, `groupColor="cyan"`；或在扩展 Popup 勾选「认领自动归入 AI 标签组」/ 桥接传 `--auto-tab-group` 全局开启；CLI `edge-ctl claim --url "..." --agent <id> --group`）：后台静默开页、上锁、自动归组并设 `autoDiscardable: false` 防休眠；
  2. 后续全部调用**显式传 `tabId`**（**禁止用 `"active"`**，命中他人租约会触发 `409` 拦截）；不同 `tabId` 全并发，同 `tabId` 写操作自动串行；
  3. 结束必调 `edge_tabs(action="release", tab=T, close=true)` 释放（`close=false` 时默认自动移出标签组，传 `ungroup=false` 可保留分组）。
- **零黄条动作录制（Popup / CLI → `steps[]`）**：在扩展 Popup 点击「开始录制」（或 `edge-ctl record start`），在网页上示范一遍点击/填表/下拉/回车/跳转后停止录制（密码框自动脱敏为 `<PASSWORD_REDACTED>`），一键复制为 MCP `edge_act(steps=[...])` 或 CLI `edge-ctl batch` JSON 即可重复回放。
- **休眠 / 冻结标签页分级唤醒**：`edge_tabs(action="list")` 返回 `discarded`、`frozen`、`autoDiscardable`。`frozen` 标签页会自动无损瞬切唤醒并恢复焦点（不丢表单）；`discarded` 默认 `<500ms` 快速失败报 `TAB_DISCARDED`，**确认重载安全后再传 `wake: true`（CLI `--wake`）重试**。

## 4. 10 个 MCP 工具速查矩阵

| 工具 | 核心场景 |
| --- | --- |
| `edge_tabs` | `list`（含休眠态与 `groupId`）· `health` · `trace`（近 200 条 RPC 耗时/错误）· `open`/`close`/`close_blanks` · `activate`/`focus`/`back`/`forward`/`reload` · `claim`/`renew`/`release`/`leases` · `group`/`ungroup`/`groups`（AI 任务标签组）· `detach`/`detach_all` |
| `edge_read` | 零黄条 `read` · `snapshot`（`diff` / `locator` / `viewportOnly` / `rootSelector`）· `fetch` · `storage` · `cookies` |
| `edge_act` | 单步或 `steps[]` 批量交互：`nav` · `fill`/`fill_ref` · `select` · `dom_click` · `click*`/`hover*` · `drag` · `upload` · `type` · `press` · `scroll` · `wait` · `dialog_*` · `storage_set` · `detach` |
| `edge_shot` | 稳态截图（`mark=true` / `ref` / `selector` / `clip` / `fullPage` / `jpeg`）或导出 PDF（`format="pdf"`） |
| `edge_net` | 零黄条轻嗅探 `light_net_*` · CDP 抓包 `net_*` · 请求拦截/Mock `mock_*` · 控制台 `console_*` |
| `edge_eval` | 页面 JS 求值（天然免去 Shell/PowerShell 引号转义问题） |
| `capture_page_audio` | 静默抓网页音频 & HLS `.m3u8`（含 AES-128 解密与可选 `remux`），落盘返回 `filePath` |
| `cleanup_downloaded_audio` | 严格限定在 `Downloads/agent_edge_audio/` 的音频文件与下载记录清理 |
| `edge_download` | 带登录态直链/点击下载（`download` / `wait_click` / `list` / `cleanup`），隔离于 `Downloads/agent_edge_downloads/` |
| `edge_rpc` | 底层桥接 RPC 或原始 CDP 命令透传（`cdpMethod` + `cdpParams`） |

## 5. 必记细节与快速自诊

1. **`type` ≠ 真按键**：回车、Tab、全选/粘贴快捷键必用 `press`（`Enter`、`Tab`、`Control+A`、`Control+V`）。
2. **PowerShell 5.1 引号陷阱**：复杂 JS / JSON 优先走 MCP `edge_eval` / `edge_rpc`；走 CLI 时用 `-f <file>`、`--stdin` 或 `key=val`。
3. **异常先自诊、别盲试**：遇超时、断连、401 或行为异常，先调 `edge_tabs(action="health")` + `edge_tabs(action="trace", onlyErrors=true)`，或在终端跑 `edge-ctl doctor`。
4. **扩展热更新与受限页面**：修改扩展源码后必须提醒用户在 `edge://extensions/` 与 `chrome://extensions/` 点击 **Agent Edge Bridge** 刷新 🔄；`chrome.debugger` 无法操作 `edge://` / `chrome://` 内置页。
5. **令牌、配对安全模型与守护**：首次启动自动生成仅当前用户可读的 `~/.agent-edge-bridge/token`（**安全威胁声明**：持有本机令牌等价于拥有浏览器完整控制权，涵盖 `eval`/`cdp`/`cookies`/`file.upload`/`page.fetch`，切勿泄露或提交到仓库）。默认 `dual` 模式下：全部 `/v1` 与 `/v2/*` 控制端点强制 Bearer 鉴权（`GET /health` v1 无令牌时返回脱敏探活降级体 `{ authRequired: true }`）；浏览器扩展通过 **WS 首帧 `auth.challenge` + `HMAC-SHA256`** 鉴权（URL 不带 `?token=`）；未鉴权且不在 `allowed-extensions.json` 白名单中的扩展会自动进入**隔离配对态（`pending_approval`）**，禁止收发 RPC、禁止抢占 `primary`、不暴露 `rpcCount`，在终端执行一次 `edge-ctl allow-ext pin-connected` 或在扩展 Popup 粘贴令牌即可原地热放行；`--strict-auth` 进一步要求所有 WS 连接必须通过 Token 校验；三端守护统一用 `edge-ctl service install|status|uninstall|render`。
