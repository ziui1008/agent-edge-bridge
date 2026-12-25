# Agent Edge Bridge v2.3.0 — CLI、MCP 批处理与编程参考

本文件为 [SKILL.md](../SKILL.md) 的按需扩展参考，仅在需要精确 CLI 标志、`edge_act` `steps[]` 模板、HTTP `/v2/*` 端点或 `client.mjs` JS 导入时查阅。

---

## 1. 全局 CLI（`edge-ctl` / `npx agent-edge-bridge`）命令速查

通用前置/后置路由参数：`[--browser edge|chrome] [--client <id>] [--agent <id>]`  
`<tab>` 参数支持：`<tabId>`、`--active`、`--url <regex>`（或 `url:<regex>`）。

| 分类 | 命令与常用标志 |
| --- | --- |
| **生命周期与自检** | `health [--ensure]` · `doctor [--json]` · `trace [--limit N] [--errors] [--method <m>] [--clear]` · `start` · `stop` · `restart` |
| **三端守护、令牌与白名单** | `service install\|status\|uninstall\|render [--platform win32\|darwin\|linux] [--json]` · `token status\|show\|path\|ensure\|rotate [--json]` · `allow-ext list\|add\|remove\|pin-connected\|tofu on\|off\|clear` |
| **标签页、租约与 AI 标签组** | `tabs [--json]`（含 `groupId`） · `open <url> [--bg]` · `close <id...>` · `close --blanks` · `claim <tabId\|--url <url>> --agent <id> [--ttl ms] [--label name] [--group\|--no-group] [--group-title t] [--group-color c] [--collapsed]` · `release [tabId] --agent <id> [--close] [--no-ungroup]` · `leases`（全局跨浏览器视图，含 `browser`/`clientId`/`groupId`） · `group <tabId...> [--title t] [--color c] [--collapsed]` · `ungroup <tabId...>` · `groups [--title t] [--color c]` · `activate <tab>` · `focus <tab>` · `back\|forward\|reload [--hard] <tab>` · `detach <tab>\|--all`（`detach --all` 保留 `snapshotRefs`/`snapshotCache`） |
| **动作录制（零黄条 → `steps[]`）** | `record start [tab] [--append] [--no-nav]` · `record stop` · `record status` · `record export [--format mcp\|batch] [--out file.json]` · `record clear`（或直接在扩展 Popup 一键录制与复制，密码字段自动脱敏） |
| **L1 零黄条只读** | `read <tab> [--sel <css>] [--max N] [--no-frames] [--wake]` · `snapshot <tab> [--viewport] [--root <css>] [--filter <kw>] [--max N] [--diff] [--role <r> --name <n> --label <l> --exact] [--locator '<json>'] [--no-frames] [--wake] [--json]`（仅收可交互/语义与 `[contenteditable]` 元素；`--root` 仅遍历根的后代、不含根自身；`--diff` 基线绑定 `url/root/viewportOnly/filter/locator/max/includeFrames`，变化时返回 `baselineReason` 与 `changedParams`） · `fetch <tab> <url> [--method POST] [--body "..."] [--wake]`（CLI 允许 POST，MCP `edge_read` 仅限 GET/HEAD；拒绝非 http/https 畸形 scheme） · `storage get\|set <tab> [key] [val] [--session] [--values] [--wake]`（`set` 省略 `val` 即删除 key；`cookies <tab> [--domain <d>] [--all]` 走 CDP L2） |
| **交互与表单** | `fill <tab> ["<css>"\|--role <r> --name <n>] "<文本>" [--no-clear] [--rich-mode text\|html] [--auto-wait ms] [--wake]` · `fill-ref <tab> <e1> "<文本>"` · `select <tab> ["<css>"\|--target-label <l>] --value\|--label\|--index [--auto-wait ms] [--wake]` · `dom-click <tab> ["<css>"\|--role <r>]` · `click-ref <tab> <e1> [--right\|--double\|--strict]` · `click-sel <tab> ["<css>"\|--role <r>]` · `click-text <tab> "<文本>" [--exact\|--right\|--double\|--strict]` · `hover <tab> <x> <y>`（仅收坐标） · `hover-ref <tab> <e1>` · `hover-sel <tab> "<css>"` · `upload <tab> "<css>" <files...> [--shadow-path "a>>>b"] [--wake]` · `drag <tab> (<x1> <y1> <x2> <y2> \| --from-sel <c> --to-sel <c> \| --from-ref <e1> --to-ref <e2>)` · `type <tab> "<文本>" [--no-auto-focus]` · `press <tab> <key> [--no-auto-focus]` · `scroll <tab> <dy> [--mode auto\|dom\|wheel] [--sel "<css>"] [--wake]` · `wait <tab> --sel\|--hidden\|--text\|--url\|--js\|--role/--name\|--any-of '[{"selector":"#ok"},{"text":"保存成功"}]' [--wake]`（`--any-of` 必须是对象数组） · `dialog auto\|status\|accept\|dismiss <tab>` |
| **抓包 / Mock / 控制台** | `net light-start\|light-stop\|light-list <tab> [--filter <re>]`（零黄条 MAIN world 只读诊断，防页面篡改请改用 L2 CDP `net`） · `net start\|stop\|list <tab> [--filter <re>] [--type XHR]` · `net body <tab> <requestId> [--max N]` · `mock add\|list\|clear <tab> [<pattern>] [--status 200] [--json-body "..."] [--body "..."] [--block]` · `console start\|stop\|list <tab> [--level error]` |
| **音频 / HLS & 下载** | `capture-audio <tab> [--no-frames] [--no-trigger] [--wait ms] [--timeout ms] [--sel <css>] [--pattern <re>] [--filename <name>] [--remux --remux-format mp4\|mp3\|m4a] [--wake] [--json]`（`--remux` 同时支持 HLS 拼装与直链音频 `ffmpeg` 转封，结果必含 `remuxed`） · `cleanup-audio [<path...>] [--download-id <id>] [--all] [--json]` · `download <start <url> \| wait-click <tab> [sel] \| list \| cleanup [<path...>] [--all]>` |
| **截图 / PDF / 批量 / 透传** | `shot <tab> [out] [--mark] [--ref <e1>\|--sel\|--clip\|--full\|--png\|--jpeg\|--scale] [--wake]`（`--mark` 编号图例打印在 stdout） · `pdf <tab> [out.pdf] [--landscape] [--ranges "1-2"]` · `batch <steps.json \| --stdin>`（顶层 JSON 数组，每步含 `tab`/`tabId` 与 `op`，见 §2） · `eval <tab> "<js>" \| -f <f> \| --stdin` · `rpc <method> key=val \| -f f.json \| --stdin` · `cdp <tab> <Method> key=val \| --stdin`（绑定 tab 的 page target，仅支持 Page/Runtime/Network/DOM 等页级域，不含 `Browser.*`） |

`npx agent-edge-bridge` 零克隆入口额外提供：`init [--yes --client antigravity,claude-code,cursor,codex,windsurf --browser edge|chrome|both]`、`mcp`、`wizard`、`pack-extension [--check]`。

---

## 2. `edge_act` 批处理 `steps[]` 与语义 `locator` 示例

一次 MCP 调用完成填表、下拉、提交与等待：

```json
{
  "tab": 123456,
  "steps": [
    { "action": "fill", "locator": { "role": "textbox", "label": "邮箱" }, "text": "user@example.com" },
    { "action": "select", "locator": { "role": "combobox", "label": "地区" }, "label": "上海" },
    { "action": "dom_click", "locator": { "role": "button", "name": "保存", "exact": true } },
    { "action": "wait", "text": "保存成功", "timeoutMs": 8000 }
  ]
}
```

- `locator` 支持字段：`role`、`name`、`label`、`text`、`exact`（boolean）、`nth`（0-based index）。
- `select` 命令在 CLI 中用 `--target-label <l>` 定位 `<select>` 元素，避免与匹配 `<option>` 的 `--label` 冲突。
- **CLI `edge-ctl batch` Schema（与 MCP 不同源）**：顶层必须是 **JSON 数组**，每步自带 `tab`/`tabId` 与 `op`（兼容 `cmd`/`action`）：
  ```json
  [
    { "tab": 123456, "op": "fill", "sel": "#email", "text": "user@example.com" },
    { "tab": 123456, "op": "dom_click", "sel": "#save" },
    { "tab": 123456, "op": "wait", "text": "保存成功" }
  ]
  ```

---

## 3. HTTP 双轨协议（`127.0.0.1:9224`）、WS 安全模型与 `client.mjs` 编程导入

### HTTP 端点速查与安全边界
- **威胁模型**：持有 `~/.agent-edge-bridge/token` 等价于完全浏览器控制权（含 `eval`/`cdp`/`cookies`/`file.upload`/`page.fetch`），Windows 下自动通过 `icacls` 收紧为仅当前用户/SYSTEM/Administrators 可访问。
- **WS 扩展通道（`127.0.0.1:9223`）**：默认禁用 URL `?token=`，扩展使用首帧 `auth.challenge` + `HMAC-SHA256` 鉴权；默认 `dual` 模式下未鉴权且不在 `allowed-extensions.json` 的扩展会进入隔离配对态（`pending_approval`，禁收发 RPC / 禁读 `rpcCount`），通过 `edge-ctl allow-ext pin-connected` 可原地热放行。
- **`/v2/*` 规范接口**（全部端点强制 `Authorization: Bearer <token>`，返回统一 `{ ok, apiVersion: "v2", requestId, data, meta }` / `{ error: { code, message, retryable, hint } }`）：
  - `GET /v2/health` · `GET /v2/tabs` · `POST /v2/rpc` · `GET /v2/trace` · `GET/POST /v2/allow-ext` · `GET /v2/shot` · `POST /v2/shutdown`
- **`v1` 兼容端点**（除 `GET /health` 无令牌时有意返回 `200` 脱敏探活体 `{ ok, name, version, authMode, authRequired: true, extensionConnected }` 外，其余端点均要求 Bearer/X-Bridge-Token 鉴权，且 `401` 与业务错误统一附带 `code`/`retryable`/`hint`）：
  - `GET /health` · `GET /tabs` · `POST /rpc` · `GET /trace` · `GET/POST /allow-ext` · `GET /shot` · `POST /shutdown`

### Node.js 直接导入 `client.mjs`

```js
import {
  setDefaultBrowser, setDefaultAgentId, closeHttpPool,
  ensureReady, v2Health, listTabs, claimTab, releaseTab,
  domRead, snapshot, pageFetch, fill, clickRef, domClick,
  lightNetStart, lightNetList, mockAdd, mockClear,
  capturePageAudio, cleanupDownloadedAudio, downloadFile, downloadCleanup,
} from '../../bridge/client.mjs';

setDefaultBrowser('edge');
setDefaultAgentId('my-script');
await ensureReady({ autoStart: true });
try {
  const tab = await claimTab({ url: 'https://example.com', background: true });
  const snap = await snapshot(tab.tabId, { viewportOnly: true });
  // ... 业务操作 ...
  await releaseTab(tab.tabId, { close: true });
} finally {
  closeHttpPool(); // 释放 HTTP Keep-Alive 连接池，保证脚本立即退出
}
```
