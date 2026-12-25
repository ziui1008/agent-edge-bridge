# Browser Extension Store Submission Guide (Chrome Web Store & Microsoft Edge Add-ons)

This document provides the complete compliance checklist, store listing copy (`en-US` & `zh-CN`), permission justifications, asset specifications, and reviewer verification steps for publishing **Agent Edge Bridge (v2.3.1)** to the **Chrome Web Store** and **Microsoft Edge Add-ons**.

---

## 1. Extension Package & Compliance Summary

Run the built-in zero-dependency packager (generates deterministic DEFLATE ZIP + `SHA256SUMS.txt` and validates MV3 manifest, `16/48/128` icons, and clean file allowlist):

```bash
npm run pack:extension
# or via npx:
npx -y agent-edge-bridge pack-extension
```

Outputs:
- `dist/agent-edge-bridge-extension-v2.3.1.zip` (17 clean MV3 files, 111,257 bytes)
- `dist/SHA256SUMS.txt`

Metadata read from `extension/manifest.json`:
- **Name**: `Agent Edge Bridge` (17 chars; limit 75)
- **Version**: `2.3.1` (Manifest V3)
- **Short Summary**: `Local-only bridge that lets local AI agents drive this browser over CDP (chrome.debugger) and lightweight scripting.` (116 chars; limit 132)
- **Category**: `Developer Tools`
- **Privacy Policy URL**: `https://github.com/ziui1008/agent-edge-bridge/blob/main/docs/PRIVACY.md`
- **Homepage URL**: `https://github.com/ziui1008/agent-edge-bridge`
- **Support URL**: `https://github.com/ziui1008/agent-edge-bridge/issues`

---

## 2. Single-Purpose Statement (CWS Privacy Practices)

> Agent Edge Bridge connects the user's browser to a user-owned, loopback-only local bridge server (`127.0.0.1:9223`) so local AI agents and CLI workflows (via MCP or `edge-ctl`) can inspect, snapshot, and automate tabs on the user's own machine without restarting the browser or losing authenticated sessions. All communication stays strictly on localhost.

---

## 3. Minimum Permission Justifications (Matches `manifest.json` 1:1)

| Permission | Store Reviewer Justification |
| --- | --- |
| `debugger` | Used strictly on demand when a local agent explicitly invokes CDP-only actions: trusted mouse/keyboard events, full-page or element screenshots, PDF printing, CDP `Fetch` request mocking, or deep network/console capture. Read-only DOM inspection, Snapshot 3.0, and form filling use `chrome.scripting` instead so `chrome.debugger` is never attached unnecessarily, and users can detach all debugger sessions with one click in the popup. |
| `tabs` | Used to list open tabs (including URL, title, `groupId`, and `discarded`/`frozen` status for tiered tab wakeup), create, focus, group/ungroup, or close tabs requested by the user's local agent, and automatically release per-tab concurrency leases when a tab is closed. |
| `tabGroups` | Used strictly when the user opts into AI task tab grouping (via the popup toggle, `--auto-tab-group`, or explicit `tab.claim`/`tab.group` parameters) to create, title, color-code, reuse, and list browser tab groups so users can visually distinguish agent-managed tabs from personal tabs. |
| `scripting` | Used to run self-contained, packaged functions inside user-selected tabs for zero-yellow-bar DOM reading, Snapshot 3.0 interactive element indexing (including Shadow DOM and same-origin iframes), Vue/React-compatible form filling, opt-in main-world Fetch/XHR light network observation, and the user-initiated zero-yellow-bar Popup Action Recorder (`steps[]` export). |
| `storage` | Used via `chrome.storage.local` to persist the user's local bridge WebSocket URL (default `ws://127.0.0.1:9223`), a locally generated anonymous `clientId` for multi-browser routing, the optional AI tab-group toggle, and an optional local pairing token, and via in-memory `chrome.storage.session` to preserve short-lived Snapshot element refs/diff baselines and active action-recorder steps across MV3 service worker suspension (cleared on tab close or browser exit). |
| `alarms` | Used to maintain a lightweight 30-second periodic alarm so the Manifest V3 service worker automatically reconnects to the user's local bridge (`127.0.0.1:9223`) after browser idle or OS sleep/resume. |
| `downloads` | Used when the user's local agent explicitly invokes audio capture or authenticated file download tools. Files are saved exclusively inside isolated subdirectories (`Downloads/agent_edge_audio/` and `Downloads/agent_edge_downloads/`), and `chrome.downloads.erase`/`removeFile` is used only during explicit cleanup of those isolated files. |
| `activeTab` | Used as a minimal fallback to inspect or interact with the currently active tab when the user's local CLI or MCP command targets the active tab without specifying a `tabId`. |
| `host_permissions: ["<all_urls>"]` | Developers and power users automate arbitrary web applications, documentation sites, localhost dev servers, and internal dashboards they are already logged into. Because target origins cannot be predicted in advance, `<all_urls>` is required so `chrome.scripting` and `chrome.debugger` can operate on any user-chosen tab. No page content is ever sent off `127.0.0.1`. |

---

## 4. Remote Code & Data Usage Declarations

- **Remote code**: **No** (`No, I am not using remote code`). 100% of extension logic is shipped statically inside the MV3 package (`background.js`, `popup.js`, `src/*.js`) with zero external CDN scripts, zero `eval` of remote payloads, and zero third-party packages.
- **Data usage (CWS 9 categories)**: **None collected**. All processing stays strictly on `127.0.0.1`; zero data is transmitted to the developer or any third party.
- **CWS 3 certifications**: Check all three limited-use / non-sale / non-creditworthiness certifications.

---

## 5. Graphic Asset Specifications

| Asset | Chrome Web Store | Microsoft Edge Add-ons | Format Requirement |
| --- | --- | --- | --- |
| **Store Icon / Logo** | `128×128` PNG (96×96 art + 16px pad) | `300×300` PNG (**Required**) | Clean anti-aliased RGBA PNG |
| **Screenshots (1–5)** | `1280×800` | `1280×800` | **24-bit RGB PNG** (no alpha) |
| **Small Promo Tile** | `440×280` | `440×280` | **24-bit RGB PNG** (no alpha) |
| **Marquee / Large Promo** | `1400×560` | `1400×560` | **24-bit RGB PNG** (no alpha) |

Recommended 5-screenshot storyboard:
1. Live MV3 Popup Dashboard (`Primary`, `Zero Yellow Bar`) & Dual-Browser Routing (Edge + Chrome)
2. Zero-Bar Snapshot 3.0 (Shadow DOM + same-origin iframe + incremental diff + Vue/React self-healing fill)
3. `npx -y agent-edge-bridge init` multi-client MCP setup (Antigravity, Claude Code, Cursor, Codex, Windsurf) & 10 MCP tools
4. `edge-ctl doctor` 11/11 health diagnostics, `GET /v2/trace` latency telemetry, and `${clientId}:${tabId}` composite leases
5. Local-only `127.0.0.1` trust boundary, Dual/Strict token auth, confined download sandbox, and zero-dependency MIT codebase

---

## 6. Edge Add-ons Search Terms (Max 7)

- **`en-US`**: `MCP`, `AI Agent`, `CDP`, `Browser Automation`, `Local Bridge`, `Developer Tools`, `WebSocket`
- **`zh-CN`**: `MCP`, `AI Agent`, `浏览器自动化`, `CDP`, `开发者工具`, `本地桥接`, `WebSocket`

---

## 7. Reviewer Verification Guide (Paste in Test Instructions / Notes for Certification)

1. Install Node.js `>=18` and start the open-source companion local bridge (no login or remote server required):
   ```bash
   npx -y agent-edge-bridge@2.3.1 start
   ```
2. Install/load the extension and click the toolbar icon. On first connect, approve the extension once via `npx -y agent-edge-bridge@2.3.1 allow-ext pin-connected` (or paste the local token from `npx -y agent-edge-bridge@2.3.1 token show`), and verify the popup dashboard shows **Connected (`Primary`)** on `ws://127.0.0.1:9223`, bridge version `v2.3.1`, and zero attached debugger tabs.
3. Open any normal page (e.g. `https://example.com`) and run:
   ```bash
   npx -y agent-edge-bridge@2.3.1 doctor
   npx -y agent-edge-bridge@2.3.1 tabs
   ```
   Observe local-only 11/11 health checks and tab listing with zero external network traffic.
4. Optional CDP test: invoke a screenshot command via CLI or MCP to verify `chrome.debugger` attaches strictly on demand, then click **Detach Debugger** in the popup to confirm immediate cleanup.
