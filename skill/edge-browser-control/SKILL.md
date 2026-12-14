---
name: edge-browser-control
description: Controls the user's real, already-open Edge (edge-bridge) or Chrome (chrome-bridge) via local extension bridge (zero-bar read/snapshot across iframes/Shadow DOM, Vue/React fill, concurrent tab leases, silent audio capture, network/console, shot/PDF). Use for logged-in Edge/Chrome automation; use chrome-devtools for LCP/CSS/memory/Lighthouse debugging.
---

# 控制用户真实的 Edge / Chrome（扩展桥 v2.0.0）

用于在**不重启浏览器**的前提下操作用户正在用的 Edge 或 Chrome（带真实登录态），支持**同窗口多标签页并发由不同 Agent 操控**。
统一权威运行时：`~/.agents/skills/edge-browser-control/runtime/`（全局命令 `edge-ctl` 已加入 PATH，计划任务 `Agent-Edge-Bridge` 后台守护）。

## 浏览器路由（Edge vs Chrome）

- **操作 Edge**：使用 MCP **`edge-bridge`**（已在 `~/.gemini/config/mcp_config.json` 固定 `"BRIDGE_BROWSER": "edge"`）；桥服务端默认优先选举 Edge 为主连接（`--prefer-browser edge`），CLI 直接 `edge-ctl ...` 或显式 `edge-ctl --browser edge ...` 均命中 Edge。
- **操作 Chrome**：使用 MCP **`chrome-bridge`**（已在 `~/.gemini/config/mcp_config.json` 固定 `"BRIDGE_BROWSER": "chrome"`）；CLI 直接使用 `edge-ctl --browser chrome ...`（或设置 `$env:BRIDGE_BROWSER = "chrome"`；如有多 Chrome Profile 可再用 `--client <clientId>` / `BRIDGE_CLIENT_ID` 精准锁定）。
- 两者共享同一本地桥（`ws://127.0.0.1:9223` / `http://127.0.0.1:9224`），即使 Chrome 先于 Edge 唤醒重连，Edge 上线后也会自动夺回主连接且不踢掉 Chrome，双端互不串台；`edge-ctl health` 的 `extensions[]` 会标注每个实例的 `browser` 与 `ua`。下方工具名在 `edge-bridge` 与 `chrome-bridge` 中完全一致。

## 同窗口多 Agent 并发规范 & 休眠分级唤醒

多个 Agent 共用同一个 Edge 窗口时，遵循「**认领专属 `tabId` → 全程绑定操作 → 结束释放**」：
1. 调用 `edge_tabs(action="claim", url="...", background=true)`（或 CLI `edge-ctl claim --url "..." --agent agentA`）：后台静默开页并锁定租约、阻止 Edge 自动休眠该标签页。
2. 后续所有 `edge_read` / `edge_act` / `edge_shot` 必须显式传入拿到的 `tabId`（切忌使用 `"active"`）。不同 `tabId` 全并发执行；同 `tabId` 写操作自动串行排队；跨 Agent 访问未授权的已锁定标签页会返回 `409` 拦截；`scroll` 在后台标签页自动走无黄条 DOM 滚动，`shot` 默认通过窗口短时焦点锁瞬切并自动切回原标签页。
3. **休眠/冻结标签页分级唤醒**：`edge_tabs(action="list")` / `edge-ctl tabs` 暴露 `discarded`、`frozen`、`autoDiscardable`。遇到 `frozen`（效率模式冻结，内存未丢）会自动通过焦点锁无损瞬切唤醒并恢复原焦点；遇到 `discarded`（进程已回收）默认 `<500ms` 快速失败返回 `TAB_DISCARDED`，显式传 `wake: true`（CLI `--wake`）可自动 `reload` 唤醒后再执行（非租约持有者带 `allowSharedRead` + `wake` 会被 `409` 拦截）。
4. 任务完成（或 MCP 会话退出）后调用 `edge_tabs(action="release", tab=<tabId>, close=true)` 释放并关闭。

## 黄金路径（MCP 优先，CLI 兜底）

1. **Lazy MCP 工具（`edge-bridge`，10 个高内聚工具）**：已注册在 `~/.gemini/config/mcp_config.json`：
   - `edge_tabs`：`list`（含 `discarded`/`frozen`/`autoDiscardable`）/ `health` / `trace`（近 200 条 RPC 耗时与 p50/p95 统计）/ `open` / `close` / `close_blanks` / `activate` / `focus` / `back` / `forward` / `reload` / `detach` / `detach_all` / `claim` / `release` / `leases`
   - `edge_read`：零黄条只读（支持 `wake: true`）—— `read`（正文/元素，支持 `includeFrames` 聚合跨域 `iframe`）/ `snapshot`（**Snapshot 3.0**：`diff=true` 增量仅返回 `added`/`changed`/`removed` + `unchangedCount`；`locator: {role, name, label, text, exact, nth}` 语义定位；嵌套 Open Shadow DOM 深度 12 + `shadowPath`/`>>>`；虚拟滚动容器 `scrollContainers` 提示；`aria-*` 状态 `expanded`/`checked`/`disabled`/`selected`；穿透同源/跨域 `iframe` 输出 `e1`）/ `fetch`（带登录态同源请求）/ `storage` / `cookies`
   - `edge_eval`：页面 JS 求值（无引号烦恼）
   - `edge_act`：单步或 `steps[]` 批处理（支持 `continueOnError`、`wake: true`、`autoWaitMs` [默认 `1000ms`，`0` 关闭]、`locator` 语义定位），包含 `nav` / `hover*` / `click*` / `dom_click` / `fill` / `fill_ref` / `select` / `upload` / `drag` / `type` / `press` / `scroll` / `wait` / `dialog_*` / `storage_set` / `detach`。**动作引擎自愈**：CDP 点击遇遮挡或超时自动回退 `dom-fallback`；`dom.fill` 遇复杂编辑器（`ProseMirror`/`CodeMirror`/`monaco`/`ql-editor` 等）或写入被框架拒收自动降级 CDP 键入，统一返回 `via` 与 `fallbackReason`。
   - `edge_shot`：窗口短时焦点锁 + `captureWithPrimer` 连截稳态截图（`pendingDrain` 排空 + 自适应 `primerMs`，消除后台 5 连截第 5 帧尖刺；`mark: true` 自动叠加 Set-of-Mark 编号框；支持 `ref` 精准截元素及 `wake: true`），或 `format: "pdf"` 导出 PDF
   - `edge_net`：`net_start` / `net_stop` / `net_list` / `net_body`（CDP 抓包），**`light_net_start` / `light_net_stop` / `light_net_list`（零黄条页面级 Fetch/XHR 轻嗅探）**，**`mock_add` / `mock_list` / `mock_clear`（CDP `Fetch` 请求拦截、JSON Mock、屏蔽与改写请求头）**，`console_start` / `console_stop` / `console_list`
   - `edge_rpc`：底层 RPC / CDP 透传
   - `capture_page_audio`：静默后台抓音与 **HLS / `.m3u8` 流媒体捕获**（支持 AES-128 Web Crypto 解密、分片拼装与可选本机 `ffmpeg` 无损转封 `remux: true`；保存至 `Downloads/agent_edge_audio/`，返回本地 `filePath` 而非 Base64）
   - `cleanup_downloaded_audio`：安全清理已下载音频（严格限定在 `Downloads/agent_edge_audio/`，支持按 `filePath` / `filePaths` / `downloadId` / `all: true` 删文件并擦除下载记录）
   - `edge_download`：通用文件下载跟踪与清理（`download` 直链下载 / `wait_click` 点击元素等待触发下载 / `list` / `cleanup`；统一收口至受限目录 `Downloads/agent_edge_downloads/`，沿用严格防遍历与防符号链接清理）

2. **全局 CLI（`edge-ctl`）**：检测到 `9224` 离线时自动触发计划任务 `Agent-Edge-Bridge`：

```powershell
edge-ctl tabs                                               # 1. 列标签页（含 discarded/frozen 状态）
edge-ctl read --active [--wake]                             # 2. 零黄条读标题/URL/DPR/正文
edge-ctl snapshot --active --viewport [--diff] [--wake]     # 3. Snapshot 3.0（增量 diff / locator / 虚拟列表 / ref）
edge-ctl click-ref --active e3 [--auto-wait 1000] [--wake]  # 4. 用句柄或 click-sel / --role/--name 点击
edge-ctl fill --active --role textbox --name Email "a@b.com" # 5. 语义定位填写（或 fill-ref e4 "关键词"）
edge-ctl press --active Enter                               # 6. 真按键（Enter / Tab / Control+A）
edge-ctl shot --active out.jpg --mark --jpeg [--wake]       # 7. Set-of-Mark 标号截图（自动清覆盖层）
edge-ctl pdf --active page.pdf                              # 8. 导出 PDF
edge-ctl detach --all                                       # 9. 摘掉所有黄色调试条
```

`<tab>` 参数支持：`<tabId>`、`--active`、`--url <正则>`（或 `url:<正则>`）。

## 高频命令速查

| 场景 | 命令 |
| --- | --- |
| 生命周期 & 诊断 & 守护 | `health` · `doctor [--json]` · `trace [--limit N] [--errors]` · `service install\|status\|uninstall\|render` · `token status\|show\|path\|rotate` · `start` · `stop` · `restart` · `tabs` · `claim` · `release` · `leases` · `open <url> [--bg]` · `close` · `back` · `forward` · `reload [--hard]` · `detach --all` |
| 零黄条探测 & 存储 | `read <tab> [--sel] [--no-frames] [--wake]` · `snapshot <tab> [--viewport] [--root <css>] [--filter kw] [--diff] [--role <r> --name <n> --label <l> --exact] [--locator <json>] [--no-frames] [--wake]` · `fetch <tab> <url> [--method POST] [--wake]` · `storage get\|set <tab> [key] [val] [--session] [--values] [--wake]` · `cookies <tab> [--domain d]` |
| 表单 & 弹窗 & 交互 | `hover*` · `click-ref` · `fill` / `fill-ref` · `click-sel` · `click-text [--exact\|--right\|--double]` · `dom-click`（均支持 `--role/--name/--label/--locator/--auto-wait/--wake`）· `select <tab> ["<css>"\|--target-label <l>] --value\|--label\|--index [--auto-wait ms] [--wake]` · `upload` · `drag` · `scroll <tab> <dy> [--wake]` · `dialog auto\|status\|accept\|dismiss <tab>` · `press` · `wait [--sel\|--hidden\|--text\|--url\|--role/--name] [--wake]` |
| 音频/HLS & 通用下载 | `capture-audio <tab> [--remux --remux-format mp4\|mp3] [--wake]` · `cleanup-audio [<path...>] [--download-id <id>] [--all]` · `download <start <url> \| wait-click <tab> [sel] \| list \| cleanup>` |
| 抓包 / Mock / 控制台 | `net start\|stop\|list\|body\|light-start\|light-stop\|light-list <tab>` · `mock add\|list\|clear <tab> [<pattern>] [--json-body "..."] [--block]` · `console start\|stop\|list <tab> [--level error]` |
| 截图 / PDF / 批量 | `shot <tab> [out] [--mark] [--ref e1\|--sel\|--clip\|--full\|--jpeg] [--wake]` · `pdf <tab> [out.pdf]` · `batch <steps.json \| --stdin>` |
| 底层透传 | `edge-ctl rpc <method> key=val \| -f f.json \| --stdin` · `edge-ctl cdp <tab> <Method> key=val \| --stdin` |

JS 代码可直接导入：[client.mjs](../../bridge/client.mjs)。

## 听力题 / 音频题标准工作流

1. **静默抓取音频**：调用 `capture_page_audio`（或 `edge-ctl capture-audio <tab>`）。工具会强制标签页与媒体元素静音、跨同源/跨域 `iframe` 与 Shadow DOM 嗅探、必要时自动钩住并短暂触发懒加载播放后立即暂停，最终通过 Edge 原生下载通道保存至 `Downloads/agent_edge_audio/` 并返回本地 `filePath`（不返回 Base64，避免上下文膨胀）。
2. **本地读取 / 转写**：用本地音频读取或语音转写工具直接处理返回的 `filePath`。
3. **跨框与 Vue/React 表单作答**：通过 `edge_read(mode="snapshot")`（默认 `includeFrames=true` 穿透跨域 `iframe`）获取 `ref` 或用 `locator`，再用 `edge_act(action="fill" | "fill_ref" | "select" | "dom_click")` 作答（无黄条 `dom.fill`/`dom.select`/`dom.click` 自动走原生 setter 与 React `_valueTracker`，遇复杂编辑器自动降级 CDP）。
4. **收尾清理**：作答完成后立即调用 `cleanup_downloaded_audio`（传 `filePath`/`downloadId` 或 `all: true`，CLI 用 `edge-ctl cleanup-audio`）删除本地音频文件并擦除 Edge 下载记录。

## 必须牢记的 4 条细节

1. **先无黄条探测（`read` / `snapshot` / `fetch` / `storage` / `back`）**：这些命令不挂 `chrome.debugger`、不弹黄色调试条、也不触发页面反调试。
2. **坐标 = 截图像素 ÷ `devicePixelRatio`**：`click` / `drag` 吃 CSS 像素；优先用 `snapshot` / `shot --mark` 的 `(x, y)`、`click-ref` 或语义 `locator`。
3. **PowerShell 引号会吃掉复杂 JS / JSON**：复杂 JS 走 `edge-ctl eval <tab> -f script.js` 或 `--stdin`；`rpc` / `cdp` 用 `key=val`、`-f` 或 `--stdin`（或直接调 `edge_eval` / `edge_rpc` MCP 工具）。
4. **`type` 不等于真按键**：回车/快捷键必须用 `press`（`Enter` / `Control+A`）。

## 排障与管理

- 刚升级扩展后，请在 Edge 的 `edge://extensions/`（以及 Chrome 的 `chrome://extensions/`）点一下 **Agent Edge Bridge** 刷新 🔄 以激活新版本。
- `chrome.debugger` 无法访问 `edge://` 或 `chrome://` 页面。
- 日志位置：`runtime\bridge\bridge.log`（超过 1 MB 自动轮转为 `.1`）；跨平台开机自启统一管理：`edge-ctl service install|status|uninstall|render`（Windows 计划任务 / macOS `launchd` / Linux `systemd --user`）。
- 安全令牌与双轨协议（`v2.0.0`）：首次启动自动在 `~/.agent-edge-bridge/token` 生成仅当前用户可读的 64 位本地令牌，默认 `dual` 模式对 `/v2/*` 规范接口强制 Bearer 鉴权，同时完整保留 `v1` 兼容层确保既有脚本平滑过渡（`--strict-auth` 或 `BRIDGE_TOKEN` 可开启全端点+WS 严格强制，`--compat-v1-no-auth` 可关闭令牌校验；`edge-ctl token show` 查看令牌以便扩展 Popup 配对）。双浏览器并存时可用 `--browser edge|chrome` / `BRIDGE_BROWSER` 或 `--client <id>` / `BRIDGE_CLIENT_ID` 路由，租约按 `${clientId}:${tabId}` 命名空间严格隔离。
