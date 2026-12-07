---
name: edge-browser-control
description: Controls the user's real, already-open Microsoft Edge browser on Windows via a local extension bridge (list tabs, zero-bar read/snapshot across iframes & Shadow DOM, network/console capture, same-origin fetch, eval, screenshot/Set-of-Mark/PDF, click/fill/select/upload/drag/press/dialog, batch, or web terminals). Use when operating a site with the user's live Edge login state, reading live DOM/screenshots in Edge, or when the built-in browser subagent lacks login state.
---

# 控制用户真实的 Edge（扩展桥 v1.4.0）

用于在**不重启浏览器**的前提下操作用户正在用的 Edge（带真实登录态）。
统一权威运行时：`~/.agents/skills/edge-browser-control/runtime/`（全局命令 `edge-ctl` 已加入 PATH，计划任务 `Agent-Edge-Bridge` 后台守护）。

## 黄金路径（MCP 优先，CLI 兜底）

1. **Lazy MCP 工具（`edge-bridge`，7 个高内聚工具）**：已注册在 `~/.gemini/config/mcp_config.json`：
   - `edge_tabs`：`list` / `health` / `open` / `close` / `close_blanks` / `activate` / `focus` / `back` / `forward` / `reload` / `detach` / `detach_all`
   - `edge_read`：零黄条只读 —— `read`（正文/元素）/ `snapshot`（穿透同源 `iframe` + Open Shadow DOM，支持 `rootSelector` 局部快照，返回 `ref` 如 `e1`）/ `fetch`（带登录态同源请求）/ `storage`（`localStorage`/`sessionStorage`）/ `cookies`（元数据只读）
   - `edge_eval`：页面 JS 求值（无引号烦恼）
   - `edge_act`：单步或 `steps[]` 批处理（支持 `continueOnError`，包含 `nav` / `hover` / `hover_ref` / `hover_sel` / `click` / `click_ref` / `click_sel` / `click_text` [支持 `button`/`clickCount`] / `fill` / `fill_ref` / `select` / `upload` / `drag` / `type` / `press` / `scroll` / `wait` [零黄条 `MutationObserver` + `hidden`] / `dialog_config` / `dialog_handle` / `storage_set` / `detach`）
   - `edge_shot`：引子加速截图（`mark: true` 自动叠加 Set-of-Mark 编号框并返回图例，截完自动清理；支持 `--ref <e1>` 精准截元素），或 `format: "pdf"` 导出 PDF
   - `edge_net`：`net_start` / `net_stop` / `net_list` / `net_body`（抓真实 XHR/Fetch 请求与响应体），`console_start` / `console_stop` / `console_list`
   - `edge_rpc`：底层 RPC / CDP 透传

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
| 生命周期 & 历史 | `health` · `start` · `stop` · `restart` · `tabs` · `open <url> [--bg]` · `close` · `back` · `forward` · `reload [--hard]` · `detach --all` |
| 零黄条探测 & 存储 | `read <tab> [--sel]` · `snapshot <tab> [--viewport] [--root <css>] [--filter kw]` · `fetch <tab> <url> [--method POST]` · `storage get\|set <tab> [key] [val] [--session] [--values]` · `cookies <tab> [--domain d]` |
| 表单 & 弹窗 & 交互 | `hover` · `hover-ref` · `hover-sel` · `click-ref` · `fill-ref` · `click-sel` · `click-text [--right\|--double]` · `select <tab> "<css>" --value\|--label\|--index` · `upload <tab> "<css>" <files...>` · `drag <tab> x1 y1 x2 y2` · `dialog auto\|status\|accept\|dismiss <tab>` · `press` · `wait [--sel\|--hidden\|--text\|--url]` |
| 抓包 & 控制台 | `net start\|stop\|list\|body <tab>` · `console start\|stop\|list <tab> [--level error]` |
| 截图 / PDF / 批量 | `shot <tab> [out] [--mark] [--ref e1\|--sel\|--clip\|--full\|--jpeg]` · `pdf <tab> [out.pdf]` · `batch <steps.json \| --stdin>` |
| 底层透传 | `edge-ctl rpc <method> key=val \| -f f.json \| --stdin` · `edge-ctl cdp <tab> <Method> key=val \| --stdin` |

JS 代码可直接导入：`runtime/bridge/client.mjs`。

## 必须牢记的 4 条细节

1. **先无黄条探测（`read` / `snapshot` / `fetch` / `storage` / `back`）**：这些命令不挂 `chrome.debugger`、不弹黄色调试条、也不触发页面反调试。
2. **坐标 = 截图像素 ÷ `devicePixelRatio`**：`click` / `drag` 吃 CSS 像素；优先用 `snapshot` / `shot --mark` 的 `(x, y)` 或 `click-ref`。
3. **PowerShell 引号会吃掉复杂 JS / JSON**：复杂 JS 走 `edge-ctl eval <tab> -f script.js` 或 `--stdin`；`rpc` / `cdp` 用 `key=val`、`-f` 或 `--stdin`（或直接调 `edge_eval` / `edge_rpc` MCP 工具）。
4. **`type` 不等于真按键**：回车/快捷键必须用 `press`（`Enter` / `Control+A`）。

## 排障与管理

- 刚升级扩展后，请在 Edge 的 `edge://extensions/` 点一下 **Agent Edge Bridge** 刷新 🔄 以激活新版本。
- `chrome.debugger` 无法访问 `edge://` 或 `chrome://` 页面。
- 日志位置：`runtime\bridge\bridge.log`（超过 1 MB 自动轮转为 `.1`）；开机自启管理：`install-autostart.ps1 [-Status|-Uninstall]`；macOS/Linux 启动脚本：`start-bridge.sh [start|stop|restart|status]`。
- 若启用鉴权，可设置环境变量 `BRIDGE_TOKEN`（WS/HTTP 全端点生效）；多 Edge Profile 并存时可用 `BRIDGE_CLIENT_ID` 路由指定实例。
