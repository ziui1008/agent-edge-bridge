# Privacy Policy / 隐私政策

Last Updated: 2026-12-14  
Applies to: **Agent Edge Bridge** browser extension (Manifest V3) and local bridge package (`agent-edge-bridge`).

---

## English

### 1. Summary
**Agent Edge Bridge does not collect, transmit, store remotely, or sell any personal or browsing data.** All communication happens strictly on your local machine over loopback (`127.0.0.1`).

### 2. Data Access & Local-Only Processing
When explicitly invoked by a local AI agent or CLI command running on the same computer, the extension may inspect DOM content, capture screenshots, monitor network requests, or download page media/files in tabs you choose.
- **No external servers**: The extension connects solely to `ws://127.0.0.1:9223` (or a custom loopback port configured by you in the popup).
- **No analytics or telemetry**: Zero tracking pixels, crash reporters, third-party SDKs, or remote logging endpoints exist in the codebase.
- **Local storage only**: `chrome.storage.local` stores only your local bridge WebSocket URL, an anonymous random `clientId`, and an optional local pairing token.
- **Confined local downloads**: Media/file downloads initiated via the bridge are isolated inside `Downloads/agent_edge_audio/` and `Downloads/agent_edge_downloads/` with strict path-traversal and symlink protections.

### 3. Security Controls
- WebSocket connections are restricted to `chrome-extension://` / `extension://` origins on `127.0.0.1`.
- Bridge `v2` endpoints require a per-user local token (`~/.agent-edge-bridge/token`, `0600` permissions on POSIX) by default; users can also enable `--strict-auth` to require token pairing across both WebSocket and legacy `v1` endpoints.

### 4. Contact
Open an issue on the open-source repository: https://github.com/ziui1008/agent-edge-bridge/issues

---

## 中文

### 1. 核心承诺
**Agent Edge Bridge 不会收集、上传、远端存储或出售任何个人数据与浏览记录。** 扩展与本地桥接服务之间的所有通信均严格限定在本机回环地址（`127.0.0.1`）内完成。

### 2. 数据访问与纯本地处理
仅当同一台计算机上的本地 AI Agent 或 CLI 工具显式发起请求时，扩展才会读取页面 DOM、截图、监听网络请求或下载媒体/文件：
- **零外部服务器**：扩展仅连接 `ws://127.0.0.1:9223`（或用户在 Popup 中自定义的本地回环端口）。
- **零遥测与第三方 SDK**：代码库零第三方依赖，不包含任何统计埋点、错误上报或远端请求。
- **仅限本地存储**：`chrome.storage.local` 仅保存本地桥 WebSocket 地址、随机生成的本机 `clientId` 与可选的本地配对令牌。
- **下载目录隔离**：所有通过桥接下载的音频与文件均严格收口于 `Downloads/agent_edge_audio/` 与 `Downloads/agent_edge_downloads/`，清理操作严格拦截越界路径与符号链接。

### 3. 安全机制
- WebSocket 服务仅监听 `127.0.0.1` 并严格校验 `chrome-extension://` / `extension://` Origin。
- `v2.0.0` 默认生成仅当前用户可读的本地密钥（`~/.agent-edge-bridge/token`）保护 `/v2/*` 接口，并支持开启 `--strict-auth` 对全端点与 WebSocket 强制令牌配对。

### 4. 联系方式
如有隐私或安全疑问，请在开源仓库提交 Issue：https://github.com/ziui1008/agent-edge-bridge/issues
