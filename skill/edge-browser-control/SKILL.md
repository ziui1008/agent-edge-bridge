---
name: edge-browser-control
description: Controls the user's real, already-open Microsoft Edge browser on Windows via a local extension bridge (list tabs, zero-bar read/snapshot across iframes & Shadow DOM, network/console capture, same-origin fetch, eval, screenshot/Set-of-Mark/PDF, click/fill/select/upload/drag/press/dialog, batch, or web terminals). Use when operating a site with the user's live Edge login state, reading live DOM/screenshots in Edge, or when the built-in browser subagent lacks login state.
---

# 控制用户真实的 Edge / Chrome（扩展桥 v1.6.1）

用于在**不重启浏览器**的前提下操作用户正在用的 Edge 或 Chrome（带真实登录态），支持**同窗口多标签页并发由不同 Agent 操控**。
统一权威运行时：`~/.agents/skills/edge-browser-control/runtime/`（全局命令 `edge-ctl` 已加入 PATH，计划任务 `Agent-Edge-Bridge` 后台守护）。

## 浏览器路由（Edge vs Chrome）

- **操作 Edge**：使用 MCP **`edge-bridge`**（设置 `"BRIDGE_BROWSER": "edge"`）；桥服务端默认优先选举 Edge 为主连接（`--prefer-browser edge`），CLI 直接 `edge-ctl ...` 或 `edge-ctl --browser edge ...`。
- **操作 Chrome**：使用 MCP **`chrome-bridge`**（设置 `"BRIDGE_BROWSER": "chrome"`）；CLI 使用 `edge-ctl --browser chrome ...`（或 `$env:BRIDGE_BROWSER = "chrome"`；多 Profile 时可用 `--client <id>` / `BRIDGE_CLIENT_ID` 锁定）。
- 两者共享同一本地桥（`ws://127.0.0.1:9223` / `http://127.0.0.1:9224`），互不串台；`edge-ctl health` 的 `extensions[]` 会标注每个实例的 `browser` 与 `ua`。

## 同窗口多 Agent 并发规范

多个 Agent 共用同一个 Edge 窗口时，遵循「**认领专属 `tabId` → 全程绑定操作 → 结束释放**」：
1. 调用 `edge_tabs(action="claim", url="...", background=true)`（或 CLI `edge-ctl claim --url "..." --agent agentA`）：后台静默开页并锁定租约、阻止 Edge 自动休眠该标签页。
2. 后续所有 `edge_read` / `edge_act` / `edge_shot` 必须显式传入拿到的 `tabId`（切忌使用 `"active"`）。不同 `tabId` 全并发执行；同 `tabId` 写操作自动串行排队；跨 Agent 访问未授权的已锁定标签页会返回 `409` 拦截；`scroll` / `click` 在后台标签页自动走无黄条 DOM 路径，`shot` 走 `120 ms` 引子后台直截并在卡顿时由焦点锁瞬切恢复。
3. 任务完成（或 MCP 会话退出）后调用 `edge_tabs(action="release", tab=<tabId>, close=true)` 释放并关闭。

## 黄金路径（MCP 优先，CLI 兜底）

1. **Lazy MCP 工具（`edge-bridge`，9 个高内聚工具）**：已注册在 `~/.gemini/config/mcp_config.json`：
   - `edge_tabs`：`list` / `health` / `open` / `close` / `close_blanks` / `activate` / `focus` / `back` / `forward` / `reload` / `detach` / `detach_all` / `claim` / `release` / `leases`
   - `edge_read`：零黄条只读 —— `read`（正文/元素，支持 `includeFrames` 聚合跨域 `iframe`）/ `snapshot`（穿透同源与跨域 `iframe` + Open Shadow DOM，支持 `rootSelector` 与 `includeFrames`，返回 `ref` 如 `e1`）/ `fetch`（带登录态同源请求）/ `storage`（`localStorage`/`sessionStorage`）/ `cookies`（元数据只读）
   - `edge_eval`：页面 JS 求值（无引号烦恼）
   - `edge_act`：单步或 `steps[]` 批处理（支持 `continueOnError`，包含 `nav` / `hover` / `hover_ref` / `hover_sel` / `click` / `click_ref` / `click_sel` / `click_text` / `dom_click` [零黄条 `el.click()`] / `fill` / `fill_ref` [无黄条优先走 `dom.fill`，原生兼容 Vue/React 与跨域 `iframe`] / `select` / `upload` / `drag` / `type` / `press` / `scroll` [后台自动走 DOM 滚动] / `wait` [零黄条 `MutationObserver` + `hidden`] / `dialog_config` / `dialog_handle` / `storage_set` / `detach`）
   - `edge_shot`：双级引子加速截图（后台直截 `~300 ms` 并由窗口焦点锁兜底切回原标签页；`mark: true` 自动叠加 Set-of-Mark 编号框并返回图例；支持 `ref` 精准截元素），或 `format: "pdf"` 导出 PDF
   - `edge_net`：`net_start` / `net_stop` / `net_list` / `net_body`（抓真实 XHR/Fetch 请求与响应体），`console_start` / `console_stop` / `console_list`
   - `edge_rpc`：底层 RPC / CDP 透传
   - `capture_page_audio`：静默后台抓音（自动锁定标签页静音与媒体静音、遍历同源/跨域 `iframe` 与 Shadow DOM、支持懒加载触发与 `blob:`/`403` 框架上下文兜底下载至 `Downloads/agent_edge_audio/`，返回本地 `filePath` 而非 Base64）
   - `cleanup_downloaded_audio`：安全清理已下载音频（严格限定在 `Downloads/agent_edge_audio/`，支持按 `filePath` / `filePaths` / `downloadId` / `all: true` 删文件并擦除下载记录）

2. **全局 CLI（`edge-ctl`）**：检测到 `9224` 离线时自动触发计划任务 `Agent-Edge-Bridge`：

```powershell
edge-ctl tabs                                    # 1. 列标签页
edge-ctl read --active                           # 2. 零黄条读标题/URL/DPR/正文
edge-ctl snapshot --active --viewport            # 3. Snapshot 2.0（穿透 iframe/Shadow DOM，出 e1/e2...）
edge-ctl click-ref --active e3                   # 4. 用句柄或 click-sel / click-text 点击
edge-ctl fill-ref --active e4 "关键词"            # 5. 用句柄清空并输入，或 select / upload / drag
edge-ctl press --active Enter                    # 6. 真按键（Enter / Tab / Control+A）
edge-ctl shot --active out.jpg --mark --jpeg     # 7. Set-of-Mark 标号截图（自动清覆盖层）
edge-ctl pdf --active page.pdf                   # 8. 导出 PDF
edge-ctl detach --all                            # 9. 摘掉所有黄色调试条
```

`<tab>` 参数支持：`<tabId>`、`--active`、`--url <正则>`（或 `url:<正则>`）。

## 高频命令速查

| 场景 | 命令 |
| --- | --- |
| 生命周期 & 历史 | `health` · `start` · `stop` · `restart` · `tabs` · `claim` · `release` · `leases` · `open <url> [--bg]` · `close` · `back` · `forward` · `reload [--hard]` · `detach --all` |
| 零黄条探测 & 存储 | `read <tab> [--sel] [--no-frames]` · `snapshot <tab> [--viewport] [--root <css>] [--filter kw] [--no-frames]` · `fetch <tab> <url> [--method POST]` · `storage get\|set <tab> [key] [val] [--session] [--values]` · `cookies <tab> [--domain d]` |
| 表单 & 弹窗 & 交互 | `hover` · `hover-ref` · `hover-sel` · `click-ref` · `fill-ref` · `click-sel` · `click-text [--right\|--double]` · `dom-click` · `select <tab> "<css>" --value\|--label\|--index` · `upload <tab> "<css>" <files...>` · `drag <tab> x1 y1 x2 y2` · `scroll <tab> <dy>` · `dialog auto\|status\|accept\|dismiss <tab>` · `press` · `wait [--sel\|--hidden\|--text\|--url]` |
| 音频抓取 & 清理 | `capture-audio <tab> [--no-frames] [--no-trigger] [--wait <ms>] [--timeout <ms>] [--sel <css>] [--pattern <re>]` · `cleanup-audio [<filePath...>] [--file <path>] [--download-id <id>] [--all]` |
| 抓包 & 控制台 | `net start\|stop\|list\|body <tab>` · `console start\|stop\|list <tab> [--level error]` |
| 截图 / PDF / 批量 | `shot <tab> [out] [--mark] [--ref e1\|--sel\|--clip\|--full\|--jpeg]` · `pdf <tab> [out.pdf]` · `batch <steps.json \| --stdin>` |
| 底层透传 | `edge-ctl rpc <method> key=val \| -f f.json \| --stdin` · `edge-ctl cdp <tab> <Method> key=val \| --stdin` |

JS 代码可直接导入：`runtime/bridge/client.mjs`。

## 听力题 / 音频题标准工作流

1. **静默抓取音频**：调用 `capture_page_audio`（或 `edge-ctl capture-audio <tab>`）。工具会强制标签页与媒体元素静音、跨同源/跨域 `iframe` 与 Shadow DOM 嗅探、必要时自动钩住并短暂触发懒加载播放后立即暂停，最终通过 Edge 原生下载通道保存至 `Downloads/agent_edge_audio/` 并返回本地 `filePath`（不返回 Base64，避免上下文膨胀）。
2. **本地读取 / 转写**：用本地音频读取或语音转写工具直接处理返回的 `filePath`。
3. **跨框与 Vue/React 表单作答**：通过 `edge_read(mode="snapshot")`（默认 `includeFrames=true` 穿透跨域 `iframe`）获取 `ref`，再用 `edge_act(action="fill" | "fill_ref" | "select" | "dom_click")` 作答（无黄条 `dom.fill`/`dom.select`/`dom.click` 自动走目标窗口原生 `value` setter、同步 React `_valueTracker` 并派发 `input`/`change` 事件）。
4. **收尾清理**：作答完成后立即调用 `cleanup_downloaded_audio`（传 `filePath`/`downloadId` 或 `all: true`，CLI 用 `edge-ctl cleanup-audio`）删除本地音频文件并擦除 Edge 下载记录。

## 必须牢记的 4 条细节

1. **先无黄条探测（`read` / `snapshot` / `fetch` / `storage` / `back`）**：这些命令不挂 `chrome.debugger`、不弹黄色调试条、也不触发页面反调试。
2. **坐标 = 截图像素 ÷ `devicePixelRatio`**：`click` / `drag` 吃 CSS 像素；优先用 `snapshot` / `shot --mark` 的 `(x, y)` 或 `click-ref`。
3. **PowerShell 引号会吃掉复杂 JS / JSON**：复杂 JS 走 `edge-ctl eval <tab> -f script.js` 或 `--stdin`；`rpc` / `cdp` 用 `key=val`、`-f` 或 `--stdin`（或直接调 `edge_eval` / `edge_rpc` MCP 工具）。
4. **`type` 不等于真按键**：回车/快捷键必须用 `press`（`Enter` / `Control+A`）。

## 排障与管理

- 刚升级扩展后，请在 Edge 的 `edge://extensions/` 点一下 **Agent Edge Bridge** 刷新 🔄 以激活新版本。
- `chrome.debugger` 无法访问 `edge://` 或 `chrome://` 页面。
- 日志位置：`runtime\bridge\bridge.log`（超过 1 MB 自动轮转为 `.1`）；开机自启管理：`install-autostart.ps1 [-Status|-Uninstall]`；macOS/Linux 启动脚本：`start-bridge.sh [start|stop|restart|status]`。
- 若启用鉴权，可设置环境变量 `BRIDGE_TOKEN`（WS/HTTP 全端点生效）；双浏览器或多 Profile 并存时可用 `--browser edge|chrome` / `BRIDGE_BROWSER` 或 `--client <id>` / `BRIDGE_CLIENT_ID` 路由指定实例（`BRIDGE_PREFER_BROWSER=edge|chrome|none` 可配置默认主浏览器偏好）。
