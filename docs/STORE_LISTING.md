# Browser Extension Store Submission Guide (Chrome Web Store & Microsoft Edge Add-ons)

This document provides the complete compliance checklist, permission justifications, and zero-dependency packaging steps for publishing **Agent Edge Bridge (v2.0.0)** to the Chrome Web Store and Microsoft Edge Add-ons.

---

## 1. Single-Purpose Statement

> **Agent Edge Bridge** connects your local Microsoft Edge or Chromium browser to a user-owned local WebSocket bridge (`127.0.0.1:9223`) so local AI agents and CLI workflows (MCP / `edge-ctl`) can inspect and automate tabs on the user's own machine without restarting the browser or losing authenticated sessions.

## 2. Minimum Permission Justifications

| Permission | Why It Is Required (Store Reviewer Justification) |
| --- | --- |
| `debugger` | Used strictly on demand when the user's local agent invokes CDP actions (trusted click/keystrokes, full-page/element screenshot, PDF export, CDP `Fetch` request mocking, or network/console capture). Read-only inspection and light network sniffing use `scripting` instead so the debugger banner is never attached unnecessarily. |
| `scripting` | Used to execute self-contained, zero-yellow-bar DOM reading, Snapshot 3.0 element extraction, Vue/React form filling, and opt-in main-world Fetch/XHR light sniffing inside user-selected tabs. |
| `tabs` | Used to enumerate open tabs (including `discarded`/`frozen` status), create/focus/close agent-claimed tabs, and clean up tab leases when tabs close. |
| `storage` | Persists the local WebSocket URL (`ws://127.0.0.1:9223`), anonymous random `clientId`, and optional strict-mode local pairing token in `chrome.storage.local`. |
| `alarms` | Maintains a lightweight 30-second keepalive alarm so the MV3 Service Worker reconnects promptly to the local bridge after browser idle or sleep. |
| `downloads` | Used by `capture_page_audio` and `edge_download` to save authenticated page media/files directly to isolated subdirectories (`Downloads/agent_edge_audio/` and `Downloads/agent_edge_downloads/`) and erase temporary records on explicit cleanup. |
| `activeTab` | Allows inspecting the active tab when explicitly targeted by the user's local command. |
| `host_permissions: ["<all_urls>"]` | Users automate arbitrary sites they are already logged into (docs, dashboards, intranets, web apps). No data ever leaves `127.0.0.1`. |

## 3. Remote Code & Zero-Dependency Compliance

- **No remotely hosted code**: 100% of extension logic is shipped inside the MV3 package (`background.js`, `popup.js`, `src/*.js`) with zero external CDN scripts, zero `eval` of remote payloads, and zero third-party npm packages.
- **Privacy Policy**: Shipped at [`docs/PRIVACY.md`](./PRIVACY.md) and linked in both store listings.

## 4. Packaging & Verification Command

Run the built-in zero-dependency packager (generates deterministic DEFLATE ZIP + `SHA256SUMS.txt` and validates MV3 manifest, `16/48/128` icons, and clean file allowlist):

```bash
npm run pack:extension
# or via npx:
npx agent-edge-bridge pack-extension
```

Outputs:
- `dist/agent-edge-bridge-extension-v2.0.0.zip`
- `dist/SHA256SUMS.txt`

## 5. Reviewer Test Instructions

1. Install Node.js `>=18` and run `npx agent-edge-bridge start` (or `node bridge/bridge.mjs`).
2. Load the extension in Chrome/Edge; click the toolbar icon to verify the popup dashboard shows **Connected (`Primary`)** on `ws://127.0.0.1:9223`.
3. Run `npx agent-edge-bridge doctor` and `npx agent-edge-bridge tabs` in a local terminal to observe local-only tab listing and read-only inspection.
