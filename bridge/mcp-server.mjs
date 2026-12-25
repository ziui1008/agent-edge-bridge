#!/usr/bin/env node
// mcp-server.mjs — Agent Edge Bridge 零依赖 Stdio MCP Server（v2.3.0）
//
// 暴露 10 个高内聚懒加载工具：
//   edge_tabs / edge_read / edge_eval / edge_act / edge_shot / edge_net / edge_rpc / capture_page_audio / cleanup_downloaded_audio / edge_download
// 所有调试信息只能写 stderr；stdout 严格只输出换行分隔的 JSON-RPC 2.0 消息。

import { writeFile } from 'node:fs/promises';
import {
  sleep,
  rpc,
  health,
  trace,
  ensureReady,
  closeHttpPool,
  listTabs,
  resolveTab,
  evaluate,
  domRead,
  snapshot,
  shot,
  printPdf,
  focus,
  hover,
  hoverRef,
  hoverSelector,
  click,
  clickRef,
  clickSelector,
  clickText,
  domClick,
  typeText,
  fill,
  fillRef,
  selectOption,
  uploadFiles,
  drag,
  press,
  scroll,
  navigate,
  goBack,
  goForward,
  reload,
  netStart,
  netStop,
  netList,
  netBody,
  lightNetStart,
  lightNetStop,
  lightNetList,
  mockAdd,
  mockList,
  mockClear,
  consoleStart,
  consoleStop,
  consoleList,
  pageFetch,
  dialogConfig,
  dialogStatus,
  dialogHandle,
  storageGet,
  storageSet,
  cookiesGet,
  createTabAt,
  claimTab,
  renewLease,
  releaseTab,
  listLeases,
  groupTabs,
  ungroupTabs,
  listTabGroups,
  setDefaultAgentId,
  closeTabs,
  closeBlankTabs,
  detach,
  detachAll,
  waitFor,
  waitDom,
  capturePageAudio,
  cleanupDownloadedAudio,
  downloadStart,
  downloadWaitClick,
  downloadList,
  downloadCleanup,
} from './client.mjs';

const SERVER_INFO = { name: 'edge-bridge', version: '2.3.0' };
const LOCATOR_SCHEMA = {
  type: 'object',
  properties: {
    role: { type: 'string' },
    name: { type: 'string' },
    label: { type: 'string' },
    text: { type: 'string' },
    exact: { type: 'boolean' },
    nth: { type: 'integer' },
  },
  additionalProperties: false,
};
const WAIT_CONDITION_SCHEMA = {
  type: 'object',
  properties: {
    selector: { type: 'string' },
    shadowPath: { type: 'array', items: { type: 'string' } },
    locator: LOCATOR_SCHEMA,
    hidden: { type: 'boolean' },
    text: { type: 'string' },
    url: { type: 'string' },
  },
  additionalProperties: false,
};
const AGENT_ID = process.env.BRIDGE_AGENT_ID || `mcp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
setDefaultAgentId(AGENT_ID);
const HEALTH_CACHE_MS = 30_000;
let lastReadyAt = 0;
let readyInFlight = null;

async function ensureReadyFast() {
  if (Date.now() - lastReadyAt < HEALTH_CACHE_MS) return;
  if (readyInFlight) return await readyInFlight;
  const p = (async () => {
    try {
      await ensureReady({ autoStart: true, waitSec: 6 });
      lastReadyAt = Date.now();
    } finally {
      if (readyInFlight === p) readyInFlight = null;
    }
  })();
  readyInFlight = p;
  return await p;
}

async function resolveTabFast(spec) {
  if (typeof spec === 'number' && Number.isFinite(spec) && spec > 0) return spec;
  if (spec == null || spec === '' || spec === 'active' || spec === '--active') return 'active';
  if (typeof spec === 'string' && /^\d+$/.test(spec.trim())) return Number(spec.trim());
  return await resolveTab(spec);
}

const TOOLS = [
  {
    name: 'edge_tabs',
    description:
      'Manage real, logged-in Microsoft Edge/Chrome tabs (including discarded/frozen/autoDiscardable states on list), history (back/forward/reload), and bridge status. Automatically starts the local bridge if offline (except action="health" with autoStart=false).',
    annotations: {
      title: 'Manage Browser Tabs & Bridge',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'health', 'trace', 'open', 'close', 'close_blanks', 'activate', 'focus', 'back', 'forward', 'reload', 'detach', 'detach_all', 'claim', 'renew', 'release', 'leases', 'group', 'ungroup', 'groups'],
          description: 'Defaults to "list". Use "trace" for bridge RPC latency/error ring buffer; "claim"/"renew"/"release"/"leases" for multi-agent tab ownership; "group"/"ungroup"/"groups" for chrome.tabGroups AI task grouping; "detach_all" removes all yellow debugging bars.',
        },
        tab: { type: ['string', 'number'], description: 'Target tabId, "active", or "url:<regex>".' },
        tabIds: { type: 'array', items: { type: 'number' }, description: 'Tab IDs for action="close", "group", or "ungroup".' },
        url: { type: 'string', description: 'URL for action="open" or action="claim".' },
        background: { type: 'boolean', description: 'Open tab in background (for claim, defaults to true unless explicitly false).' },
        agentId: { type: 'string', description: 'Optional agent ID override for claim/release/leases (defaults to this MCP process ID).' },
        ttlMs: { type: 'integer', description: 'Lease TTL in ms for action="claim" (default 600000).' },
        force: { type: 'boolean', description: 'Force claim or release even if owned by another agent.' },
        label: { type: 'string', description: 'Optional label stored with the tab lease.' },
        group: { type: 'boolean', description: 'For action="claim": explicitly enable (true) or disable (false) automatic AI tab grouping via chrome.tabGroups.' },
        groupTitle: { type: 'string', description: 'Optional tab group title for action="claim" or "group" (defaults to "Agent: <label|agentId>").' },
        groupColor: {
          type: 'string',
          enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'],
          description: 'Optional tab group color for action="claim", "group", or "groups" filter.',
        },
        groupId: { type: 'integer', description: 'Optional existing groupId for action="group".' },
        collapsed: { type: 'boolean', description: 'Collapse or expand the tab group for action="claim" or "group".' },
        reuseByTitle: { type: 'boolean', description: 'For action="group", reuse an existing group with the same title in the window (default true).' },
        ungroup: { type: 'boolean', description: 'For action="release" (when close=false), whether to ungroup previously grouped tabs (default true).' },
        close: { type: 'boolean', description: 'For action="release", also close the released tab(s).' },
        ignoreCache: { type: 'boolean', description: 'Bypass cache for action="reload".' },
        autoStart: { type: 'boolean', description: 'For action="health", whether to auto-start bridge if offline (default false).' },
        limit: { type: 'integer', description: 'Max trace items for action="trace" (default 50).' },
        onlyErrors: { type: 'boolean', description: 'Return only failed RPCs for action="trace".' },
        method: { type: 'string', description: 'Filter by RPC method substring for action="trace".' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_read',
    description:
      'Zero-yellow-bar read-only inspection in a live Edge tab: "read" page/element text (with cross-origin iframe aggregation), "snapshot" interactive elements (Snapshot 3.0: incremental diff=true, semantic locator, nested Shadow DOM, virtual scroll hints, aria-* states, ref e1/e2...), "fetch" logged-in same-origin URL (read-only GET/HEAD without body; use edge_rpc method="page.fetch" for POST/write requests), "storage", or "cookies". Supports wake=true to reload discarded tabs.',
    annotations: {
      title: 'Read Live Page, Snapshot & Storage',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        mode: { type: 'string', enum: ['read', 'snapshot', 'fetch', 'storage', 'cookies'], description: 'Defaults to "read".' },
        selector: { type: 'string', description: 'Optional CSS selector when mode="read".' },
        rootSelector: { type: 'string', description: 'Optional container CSS selector to scope mode="snapshot".' },
        includeFrames: { type: 'boolean', description: 'Include same-origin and cross-origin child iframes for mode="read"/"snapshot" (default true).' },
        maxChars: { type: 'integer', description: 'Max text/body length for read/fetch (default 4000/8000).' },
        maxItems: { type: 'integer', description: 'Max interactive items for snapshot (default 80).' },
        viewportOnly: { type: 'boolean', description: 'Only include visible viewport items in snapshot.' },
        filter: { type: 'string', description: 'Case-insensitive keyword filter for snapshot.' },
        diff: { type: 'boolean', description: 'For mode="snapshot", return only added/changed/removed elements since the last snapshot for this tab.' },
        locator: { ...LOCATOR_SCHEMA, description: 'Semantic locator filter ({ role, name, label, text, exact, nth }) for mode="snapshot".' },
        wake: { type: 'boolean', description: 'Reload discarded tab before reading (default false; frozen tabs auto-wake losslessly).' },
        url: { type: 'string', description: 'Target URL for mode="fetch" or mode="cookies".' },
        domain: { type: 'string', description: 'Optional domain substring filter for mode="cookies".' },
        all: { type: 'boolean', description: 'Return all browser cookies instead of active tab URL when mode="cookies".' },
        method: {
          type: 'string',
          enum: ['GET', 'HEAD'],
          description: 'Read-only HTTP method for mode="fetch" (default GET; only GET/HEAD allowed — use edge_rpc method="page.fetch" for write requests).',
        },
        headers: { type: 'object', description: 'Optional request headers for mode="fetch".' },
        area: { type: 'string', enum: ['local', 'session'], description: 'Storage area for mode="storage" (default local).' },
        key: { type: 'string', description: 'Optional specific key for mode="storage".' },
        includeValues: { type: 'boolean', description: 'Include truncated values when listing storage keys (default false).' },
        maxKeys: { type: 'integer', description: 'Max keys for mode="storage" (default 100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_eval',
    description: 'Evaluate JavaScript in a live Edge tab with real user session cookies (no PowerShell quoting issues).',
    annotations: {
      title: 'Evaluate JavaScript in Page',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        expression: { type: 'string', description: 'JavaScript expression or IIFE to evaluate.' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in ms (default 20000).' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_act',
    description:
      'Perform one interaction or a sequential batch (steps[]) in a live Edge tab with self-healing autoWaitMs, semantic locator ({ role, name, label, text, exact, nth }), CDP/DOM smart fallbacks (via/fallbackReason), and optional wake=true for discarded tabs: nav, hover, hover_ref, hover_sel, click, click_ref, click_sel, click_text, dom_click, fill, fill_ref, select, upload, drag, type, press, scroll, wait, sleep, dialog_config, dialog_status, dialog_handle, storage_set, detach.',
    annotations: {
      title: 'Interact with Page Elements',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        action: {
          type: 'string',
          enum: [
            'nav', 'hover', 'hover_ref', 'hover_sel', 'click', 'click_ref', 'click_sel', 'click_text', 'dom_click', 'fill', 'fill_ref',
            'select', 'upload', 'drag', 'type', 'press', 'scroll', 'wait', 'sleep',
            'dialog_config', 'dialog_status', 'dialog_handle', 'storage_set', 'detach',
          ],
          description: 'Single action to perform (ignored if steps[] is provided).',
        },
        ref: { type: 'string', description: 'Element ref from snapshot/shot(mark=true), e.g. "e1".' },
        url: { type: 'string', description: 'URL for nav, or regex for wait.' },
        x: { type: 'number', description: 'CSS X coordinate for click/hover/scroll.' },
        y: { type: 'number', description: 'CSS Y coordinate for click/hover/scroll.' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        fromSelector: { type: 'string', description: 'Source CSS selector for element-driven drag.' },
        toSelector: { type: 'string', description: 'Destination CSS selector for element-driven drag.' },
        fromRef: { type: 'string', description: 'Source snapshot ref (e.g. "e1") for element-driven drag.' },
        toRef: { type: 'string', description: 'Destination snapshot ref (e.g. "e2") for element-driven drag.' },
        fromLocator: { ...LOCATOR_SCHEMA, description: 'Source semantic locator for element-driven drag.' },
        toLocator: { ...LOCATOR_SCHEMA, description: 'Destination semantic locator for element-driven drag.' },
        fromShadowPath: { type: 'array', items: { type: 'string' }, description: 'Optional Shadow DOM host path for drag source.' },
        toShadowPath: { type: 'array', items: { type: 'string' }, description: 'Optional Shadow DOM host path for drag destination.' },
        steps: { type: 'integer', description: 'Interpolation steps for drag (default 10).' },
        durationMs: { type: 'integer' },
        hover: { type: 'boolean', description: 'Dispatch mouseMoved before click (only set true if hover menu is needed).' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for click* actions (default left).' },
        clickCount: { type: 'integer', description: 'Click count e.g. 2 for double-click (default 1).' },
        hidden: { type: 'boolean', description: 'For action="wait" with selector, wait until element disappears or becomes hidden.' },
        continueOnError: { type: 'boolean', description: 'For steps[] batch, continue remaining steps if one fails.' },
        selector: { type: 'string', description: 'CSS selector for click_sel, fill, select, upload, or wait.' },
        shadowPath: { type: 'array', items: { type: 'string' }, description: 'Optional Shadow DOM host selector path.' },
        strict: { type: 'boolean', description: 'When true on click/click_sel/click_ref/click_text, never silently downgrade occluded or background clicks to synthetic DOM events.' },
        autoFocus: { type: 'boolean', description: 'For click/type/press on background tabs: temporarily focus under window lock (default true for type/press; set false to fail fast with TAB_NOT_ACTIVE).' },
        richMode: { type: 'string', enum: ['text', 'html'], description: 'For fill/fill_ref on contenteditable elements: text (default, reports richTextLost) or html (preserves markup).' },
        locator: { ...LOCATOR_SCHEMA, description: 'Semantic locator ({ role, name, label, text, exact, nth }) for fill, select, dom_click, click_sel, hover_sel, or wait.' },
        autoWaitMs: { type: 'integer', description: 'Auto-wait timeout in ms (0-30000, default 1000; 0 disables) for target readiness.' },
        wake: { type: 'boolean', description: 'Reload discarded tab before acting (default false; frozen tabs auto-wake losslessly).' },
        text: { type: 'string', description: 'Text for click_text, fill, fill_ref, type, or wait.' },
        exact: { type: 'boolean', description: 'Exact text match for click_text.' },
        clear: { type: 'boolean', description: 'Clear existing value before fill/fill_ref (default true).' },
        value: { type: ['string', 'null'], description: 'Option value for select, or storage value for storage_set (null to delete).' },
        label: { type: 'string', description: 'Option label for select.' },
        index: { type: 'integer', description: 'Option index for select.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Local file paths for action="upload".' },
        key: { type: 'string', description: 'Key/combo for press ("Enter", "Control+A"), or storage key for storage_set.' },
        area: { type: 'string', enum: ['local', 'session'], description: 'Storage area for storage_set.' },
        autoMode: { type: ['string', 'null'], enum: ['accept', 'dismiss', null], description: 'Dialog auto-handling mode for dialog_config.' },
        accept: { type: 'boolean', description: 'Accept or dismiss dialog for dialog_handle.' },
        promptText: { type: 'string', description: 'Prompt text for dialog_config / dialog_handle.' },
        dy: { type: 'number', description: 'Vertical scroll deltaY (default 400).' },
        dx: { type: 'number', description: 'Horizontal scroll deltaX (default 0).' },
        mode: { type: 'string', enum: ['auto', 'dom', 'wheel'], description: 'Scroll mode (auto safely uses DOM scroll on background tabs).' },
        js: { type: 'string', description: 'Truthy JS condition for action="wait".' },
        anyOf: {
          type: 'array',
          items: WAIT_CONDITION_SCHEMA,
          description: 'Composite OR wait conditions for action="wait" (max 10); resolves as soon as any branch matches with matchedIndex.',
        },
        timeoutMs: { type: 'integer', description: 'Timeout in ms for nav or wait (default 15000).' },
        ms: { type: 'integer', description: 'Sleep duration in ms for action="sleep".' },
        steps: {
          type: 'array',
          description: 'Optional sequential batch of step objects.',
          items: { type: 'object' },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_shot',
    description:
      'Capture a primer-accelerated screenshot (png/jpeg, optional Set-of-Mark ref badges via mark=true, optional wake=true for discarded tabs) OR export the page as PDF (format="pdf") to outputPath.',
    annotations: {
      title: 'Capture Screenshot or Export PDF',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        outputPath: { type: 'string', description: 'Absolute file path to save PNG, JPEG, or PDF.' },
        format: { type: 'string', enum: ['png', 'jpeg', 'pdf'], description: 'Defaults from outputPath extension or "png".' },
        quality: { type: 'integer', description: 'JPEG quality 1-100 (default 90).' },
        fullPage: { type: 'boolean', description: 'Capture beyond viewport (default false).' },
        mark: { type: 'boolean', description: 'Draw temporary Set-of-Mark ref boxes (e1, e2...) on screenshot and return legend.' },
        markMax: { type: 'integer', description: 'Max overlay marks when mark=true (default 60).' },
        filter: { type: 'string', description: 'Optional filter for marks when mark=true.' },
        selector: { type: 'string', description: 'Optional CSS selector to crop tightly.' },
        ref: { type: 'string', description: 'Optional snapshot ref (e.g. "e1") to crop tightly around that element.' },
        scale: { type: 'number', description: 'Scale factor (default 1.5 for shot, 1 for pdf).' },
        landscape: { type: 'boolean', description: 'Landscape orientation when format="pdf".' },
        printBackground: { type: 'boolean', description: 'Print background graphics when format="pdf" (default true).' },
        pageRanges: { type: 'string', description: 'Page ranges e.g. "1-3" when format="pdf".' },
        autoFocus: { type: 'boolean', description: 'Temporarily activate background tab under window focus lock before capture (default true).' },
        restoreFocus: { type: 'boolean', description: 'Restore previously active tab after capture finishes (default true).' },
        wake: { type: 'boolean', description: 'Reload discarded tab before capture when mark/ref/selector is used (default false).' },
        clip: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            scale: { type: 'number' },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      required: ['outputPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_net',
    description:
      'Capture and intercept network traffic and console logs: CDP Network capture (net_*), zero-yellow-bar page Fetch/XHR sniffer (light_net_*), CDP Fetch request interception/mocking (mock_*), and console/exception logs (console_*).',
    annotations: {
      title: 'Capture & Intercept Network/Console',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        action: {
          type: 'string',
          enum: [
            'net_start',
            'net_stop',
            'net_list',
            'net_body',
            'light_net_start',
            'light_net_stop',
            'light_net_list',
            'mock_add',
            'mock_list',
            'mock_clear',
            'console_start',
            'console_stop',
            'console_list',
          ],
          description: 'Capture or mock operation to perform.',
        },
        filter: { type: 'string', description: 'URL regex filter for net_list / light_net_*.' },
        type: { type: 'string', description: 'Resource type filter e.g. XHR, Fetch for net_list.' },
        method: { type: 'string', description: 'HTTP method filter/matcher (e.g. GET, POST) for light_net_list or mock_add.' },
        kind: { type: 'string', enum: ['fetch', 'xhr'], description: 'Filter by fetch or xhr for light_net_list.' },
        requestId: { type: 'string', description: 'Request ID from net_list for net_body.' },
        level: { type: 'string', description: 'Level filter e.g. error, warn, log for console_list.' },
        limit: { type: 'integer', description: 'Max items to return (default 100).' },
        max: { type: 'integer', description: 'Ring buffer size for net_start/light_net_start/console_start (default 200).' },
        maxChars: { type: 'integer', description: 'Max body length for net_body (default 16000).' },
        maxBodyChars: { type: 'integer', description: 'Max req/res body preview length for light_net_start (default 4000).' },
        includeStatic: { type: 'boolean', description: 'Include static assets (img/css/font) in light_net_start (default false).' },
        includeBodies: { type: 'boolean', description: 'Include request/response body previews in light_net_list (default true).' },
        clear: { type: 'boolean', description: 'Clear buffer after listing or on start/stop.' },
        urlPattern: { type: 'string', description: 'URL pattern for mock_add (auto-detects glob like *api/data* and regex like /api/user).' },
        patternType: { type: 'string', enum: ['auto', 'glob', 'regex'], description: 'Pattern syntax for mock_add (default auto).' },
        mockAction: { type: 'string', enum: ['fulfill', 'fail', 'continue'], description: 'Interception mode for mock_add (default fulfill, or fail when block=true).' },
        status: { type: 'integer', description: 'HTTP status code for mock_add fulfill (default 200).' },
        headers: { type: 'object', description: 'Response headers object for mock_add fulfill.' },
        body: { type: 'string', description: 'Response body string (or base64 when isBase64=true) for mock_add fulfill.' },
        json: { description: 'JSON value (auto-serialized with application/json Content-Type) for mock_add fulfill.' },
        isBase64: { type: 'boolean', description: 'Whether body is already base64-encoded for mock_add.' },
        block: { type: 'boolean', description: 'Shortcut to fail/block matched requests for mock_add.' },
        errorReason: { type: 'string', description: 'CDP Fetch errorReason for mock_add fail (default BlockedByClient).' },
        requestHeaders: { type: 'object', description: 'Request headers to inject/override for mock_add continue.' },
        overrideUrl: { type: 'string', description: 'Optional replacement URL for mock_add continue.' },
        overrideMethod: { type: 'string', description: 'Optional replacement HTTP method for mock_add continue.' },
        ruleId: { type: 'string', description: 'Optional specific rule ID to remove for mock_clear.' },
        wake: { type: 'boolean', description: 'Wake discarded tab before light_net_*.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'edge_rpc',
    description: 'Low-level escape hatch to call any bridge RPC method or raw CDP command.',
    annotations: {
      title: 'Call Raw Bridge RPC / CDP',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'Bridge RPC method (e.g. "status.get", "cookies.get", "cdp").' },
        params: { type: 'object', description: 'RPC params object.' },
        cdpMethod: { type: 'string', description: 'Shortcut: raw CDP method name (e.g. "Input.dispatchKeyEvent").' },
        cdpParams: { type: 'object', description: 'CDP params when cdpMethod is set.' },
        tab: { type: ['string', 'number'], description: 'Optional tabId / "active" / "url:<regex>" (auto-injected as tabId if omitted in params).' },
        timeoutMs: { type: 'integer', description: 'RPC timeout in ms (default 30000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capture_page_audio',
    description:
      'Silently capture page audio (mutes tab/media, sniffs iframes & Shadow DOM, optionally triggers lazy-load play & pauses) and download via Edge into Downloads/agent_edge_audio/, returning local filePath & metadata without Base64. Workflow: capture_page_audio -> inspect/transcribe local filePath -> answer via edge_read/edge_act -> cleanup_downloaded_audio.',
    annotations: {
      title: 'Capture Page Audio to Downloads',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: ['string', 'number'], description: 'Target tabId, "active" (default), or "url:<regex>".' },
        allFrames: { type: 'boolean', description: 'Traverse all frames including cross-origin iframes (default true).' },
        triggerPlay: { type: 'boolean', description: 'Temporarily hook & trigger play to uncover lazy-loaded audio while muted (default true).' },
        waitMs: { type: 'integer', description: 'Wait duration after triggering play before pausing (default 450, range 100-3000).' },
        timeoutMs: { type: 'integer', description: 'Download completion timeout in ms (default 30000, range 1000-120000).' },
        selector: { type: 'string', description: 'Optional CSS selector scoping media or play button.' },
        urlPattern: { type: 'string', description: 'Optional regex/substring filter for candidate audio/HLS URLs.' },
        filename: { type: 'string', description: 'Optional sanitized filename hint inside Downloads/agent_edge_audio/.' },
        remux: { type: 'boolean', description: 'For HLS (.m3u8) streams, optionally remux assembled stream via local ffmpeg if installed (gracefully keeps raw stream if absent).' },
        remuxFormat: { type: 'string', enum: ['mp4', 'mp3', 'm4a'], description: 'Target format when remux=true (default mp4).' },
        maxSegments: { type: 'integer', description: 'Max HLS segments to fetch (default 300).' },
        wake: { type: 'boolean', description: 'Wake discarded tab before capturing audio.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cleanup_downloaded_audio',
    description:
      'Delete downloaded audio files strictly inside Downloads/agent_edge_audio/ and erase Edge download history entries after finishing a listening task.',
    annotations: {
      title: 'Clean Up Downloaded Audio Files',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Single local audio file path inside Downloads/agent_edge_audio/.' },
        filePaths: { type: 'array', items: { type: 'string' }, description: 'Multiple local audio file paths inside Downloads/agent_edge_audio/.' },
        downloadId: { type: 'integer', description: 'Edge downloadId returned by capture_page_audio.' },
        all: { type: 'boolean', description: 'Delete all downloaded audio files inside Downloads/agent_edge_audio/.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'edge_download',
    description:
      'Download files with browser session cookies (direct URL or click-triggered) into confined Downloads/agent_edge_downloads/, list tracked downloads, and safely clean them up.',
    annotations: {
      title: 'Download & Manage Browser Files',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['download', 'wait_click', 'list', 'cleanup'],
          description: 'Download operation: direct "download" by url, "wait_click" (optionally clicks selector and waits for triggered download), "list", or confined "cleanup".',
        },
        tab: { type: ['string', 'number'], description: 'Optional tabId / "active" / "url:<regex>" (used for wait_click or frame-fetch fallback).' },
        url: { type: 'string', description: 'File URL for action="download".' },
        selector: { type: 'string', description: 'Optional CSS selector to click before waiting for download in action="wait_click".' },
        urlPattern: { type: 'string', description: 'Optional URL regex filter for action="wait_click".' },
        filename: { type: 'string', description: 'Optional sanitized filename hint inside Downloads/agent_edge_downloads/.' },
        timeoutMs: { type: 'integer', description: 'Download timeout in ms (default 60000 for download, 30000 for wait_click).' },
        limit: { type: 'integer', description: 'Max items for action="list" (default 50).' },
        filePath: { type: 'string', description: 'Single file path inside Downloads/agent_edge_downloads/ for action="cleanup".' },
        filePaths: { type: 'array', items: { type: 'string' }, description: 'Multiple file paths inside Downloads/agent_edge_downloads/ for action="cleanup".' },
        downloadId: { type: 'integer', description: 'Browser downloadId for action="cleanup".' },
        all: { type: 'boolean', description: 'Delete all files inside Downloads/agent_edge_downloads/ for action="cleanup".' },
        wake: { type: 'boolean', description: 'Wake discarded tab when clicking or falling back to frame fetch.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

async function runSingleAction(defaultTab, step) {
  const action = step.action || step.op || step.cmd;
  if (!action) throw new Error('edge_act 需要 action（或 steps[]）');
  const tabSpec = step.tab !== undefined ? step.tab : defaultTab;
  const tabId = await resolveTabFast(tabSpec);
  const wake = !!step.wake;
  const autoWaitMs = step.autoWaitMs !== undefined ? Number(step.autoWaitMs) : undefined;
  const locator = step.locator || null;
  const shadowPath = Array.isArray(step.shadowPath) ? step.shadowPath : null;

  switch (action) {
    case 'nav':
      if (!step.url) throw new Error('nav 需要 url');
      return await navigate(tabId, step.url, Number(step.timeoutMs || 30000));
    case 'hover':
      if (step.x == null || step.y == null) throw new Error('hover 需要 x 和 y');
      return await hover(tabId, Number(step.x), Number(step.y));
    case 'hover_ref':
    case 'hover-ref':
      if (!step.ref) throw new Error('hover_ref 需要 ref');
      return await hoverRef(tabId, step.ref, { ...(wake ? { wake: true } : {}) });
    case 'hover_sel':
    case 'hover-sel':
      if (!step.selector && !locator) throw new Error('hover_sel 需要 selector 或 locator');
      return await hoverSelector(tabId, step.selector || null, {
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click':
      if (step.x == null || step.y == null) throw new Error('click 需要 x 和 y');
      return await click(tabId, Number(step.x), Number(step.y), {
        hover: !!step.hover,
        button: step.button || 'left',
        clickCount: Number(step.clickCount || 1),
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(step.selector ? { selector: step.selector } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click_ref':
    case 'click-ref':
      if (!step.ref) throw new Error('click_ref 需要 ref');
      return await clickRef(tabId, step.ref, {
        hover: !!step.hover,
        button: step.button || 'left',
        clickCount: Number(step.clickCount || 1),
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click_sel':
    case 'click-sel':
      if (!step.selector && !locator) throw new Error('click_sel 需要 selector 或 locator');
      return await clickSelector(tabId, step.selector || null, {
        hover: !!step.hover,
        button: step.button || 'left',
        clickCount: Number(step.clickCount || 1),
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'click_text':
    case 'click-text':
      if (!step.text) throw new Error('click_text 需要 text');
      return await clickText(tabId, step.text, {
        exact: !!step.exact,
        hover: !!step.hover,
        button: step.button || 'left',
        clickCount: Number(step.clickCount || 1),
        ...(step.strict ? { strict: true } : {}),
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'dom_click':
    case 'dom-click':
      if (!step.selector && !locator) throw new Error('dom_click 需要 selector 或 locator');
      return await domClick(tabId, step.selector || null, {
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'fill':
      if (!step.selector && !locator) throw new Error('fill 需要 selector 或 locator');
      return await fill(tabId, step.selector || null, step.text ?? '', {
        clear: step.clear !== false,
        ...(step.richMode ? { richMode: step.richMode } : {}),
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'fill_ref':
    case 'fill-ref':
      if (!step.ref) throw new Error('fill_ref 需要 ref');
      return await fillRef(tabId, step.ref, step.text ?? '', {
        clear: step.clear !== false,
        ...(step.richMode ? { richMode: step.richMode } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'select':
      if (!step.selector && !locator) throw new Error('select 需要 selector 或 locator');
      return await selectOption(tabId, step.selector || null, {
        value: step.value ?? null,
        label: step.label ?? null,
        index: step.index ?? null,
        ...(locator ? { locator } : {}),
        ...(shadowPath ? { shadowPath } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'upload':
      if ((!step.selector && !locator) || !step.files) throw new Error('upload 需要 selector（或 locator）和 files');
      return await uploadFiles(tabId, step.selector || null, step.files, {
        ...(shadowPath ? { shadowPath } : {}),
        ...(locator ? { locator } : {}),
        ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
        ...(wake ? { wake: true } : {}),
      });
    case 'drag': {
      const hasElemDrag = !!(step.fromSelector || step.toSelector || step.fromRef || step.toRef || step.fromLocator || step.toLocator);
      if (hasElemDrag) {
        return await drag(tabId, {
          ...(step.fromX != null ? { fromX: step.fromX } : {}),
          ...(step.fromY != null ? { fromY: step.fromY } : {}),
          ...(step.toX != null ? { toX: step.toX } : {}),
          ...(step.toY != null ? { toY: step.toY } : {}),
          ...(step.fromSelector ? { fromSelector: step.fromSelector } : {}),
          ...(step.toSelector ? { toSelector: step.toSelector } : {}),
          ...(step.fromRef ? { fromRef: step.fromRef } : {}),
          ...(step.toRef ? { toRef: step.toRef } : {}),
          ...(step.fromLocator ? { fromLocator: step.fromLocator } : {}),
          ...(step.toLocator ? { toLocator: step.toLocator } : {}),
          ...(Array.isArray(step.fromShadowPath) ? { fromShadowPath: step.fromShadowPath } : {}),
          ...(Array.isArray(step.toShadowPath) ? { toShadowPath: step.toShadowPath } : {}),
          ...(step.steps != null ? { steps: Number(step.steps) } : {}),
          ...(step.durationMs != null ? { durationMs: Number(step.durationMs) } : {}),
          ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
          ...(autoWaitMs !== undefined ? { autoWaitMs } : {}),
          ...(wake ? { wake: true } : {}),
        });
      }
      if ([step.fromX, step.fromY, step.toX, step.toY].some((v) => v == null)) {
        throw new Error('drag 需要 fromX/fromY/toX/toY 或 fromSelector/toSelector/fromRef/toRef');
      }
      return await drag(tabId, step.fromX, step.fromY, step.toX, step.toY, {
        ...(step.steps != null ? { steps: Number(step.steps) } : {}),
        durationMs: step.durationMs,
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
        ...(wake ? { wake: true } : {}),
      });
    }
    case 'type':
      return await typeText(tabId, String(step.text ?? ''), {
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
      });
    case 'press':
      if (!step.key) throw new Error('press 需要 key');
      return await press(tabId, step.key, {
        ...(step.autoFocus !== undefined ? { autoFocus: !!step.autoFocus } : {}),
      });
    case 'scroll':
      return await scroll(tabId, Number(step.dy ?? 400), {
        x: Number(step.x ?? 400),
        y: Number(step.y ?? 400),
        dx: Number(step.dx ?? 0),
        mode: step.mode || 'auto',
        selector: step.selector || null,
        ...(wake ? { wake: true } : {}),
      });
    case 'wait': {
      const timeoutMs = Number(step.timeoutMs || 15000);
      const anyOf = Array.isArray(step.anyOf) && step.anyOf.length ? step.anyOf : null;
      let w;
      if (!step.js && (step.selector || step.text || step.url || locator || anyOf)) {
        w = await waitDom(tabId, {
          selector: step.selector || null,
          hidden: !!step.hidden,
          text: step.text || null,
          url: step.url || null,
          ...(locator ? { locator } : {}),
          ...(shadowPath ? { shadowPath } : {}),
          ...(anyOf ? { anyOf } : {}),
          ...(wake ? { wake: true } : {}),
          timeoutMs,
        });
      } else {
        w = await waitFor(
          async () => {
            if (step.js) return await evaluate(tabId, step.js).then((r) => r.value);
            return false;
          },
          { timeoutMs, intervalMs: 120 },
        );
      }
      if (!w.ok) throw new Error(`wait 超时 (${w.ms}ms, ${w.tries} 次)`);
      return w;
    }
    case 'sleep':
      await sleep(Number(step.ms || 300));
      return { slept: Number(step.ms || 300) };
    case 'dialog_config':
      return await dialogConfig(tabId, { autoMode: step.autoMode ?? null, promptText: step.promptText || '' });
    case 'dialog_status':
      return await dialogStatus(tabId);
    case 'dialog_handle':
      return await dialogHandle(tabId, { accept: step.accept !== false, ...(step.promptText !== undefined ? { promptText: step.promptText } : {}) });
    case 'storage_set':
      if (!step.key) throw new Error('storage_set 需要 key');
      return await storageSet(tabId, { area: step.area || 'local', key: step.key, value: step.value ?? null, ...(wake ? { wake: true } : {}) });
    case 'detach':
      return await detach(tabId);
    default:
      throw new Error(`未知 action: ${action}`);
  }
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'edge_tabs': {
      const action = args.action || 'list';
      if (action === 'health') {
        if (args.autoStart) return await ensureReady({ autoStart: true, waitSec: 6 });
        try {
          const h = await health();
          if (h && h.extensionConnected) lastReadyAt = Date.now();
          return h;
        } catch {
          lastReadyAt = 0;
          return { ok: false, running: false, error: 'bridge offline' };
        }
      }
      if (action === 'trace') {
        return await trace({
          limit: args.limit != null ? Number(args.limit) : 50,
          onlyErrors: !!args.onlyErrors,
          method: args.method || '',
        });
      }
      await ensureReadyFast();
      if (action === 'list') return await listTabs();
      if (action === 'open') {
        if (!args.url) throw new Error('open 需要 url');
        return { id: await createTabAt(args.url, { active: !args.background }), url: args.url };
      }
      if (action === 'close') {
        const ids = Array.isArray(args.tabIds) ? args.tabIds : args.tab != null ? [await resolveTab(args.tab)] : [];
        if (!ids.length) throw new Error('close 需要 tab 或 tabIds');
        return await closeTabs(ids);
      }
      if (action === 'close_blanks') {
        const closed = await closeBlankTabs();
        return { closed, count: closed.length };
      }
      if (action === 'detach_all') return await detachAll();
      if (action === 'leases') return await listLeases({ agentId: args.agentId || '' });
      if (action === 'groups') {
        return await listTabGroups({
          title: args.groupTitle || '',
          color: args.groupColor || '',
        });
      }
      if (action === 'group') {
        const ids = Array.isArray(args.tabIds) && args.tabIds.length ? args.tabIds : null;
        const singleId = !ids ? await resolveTabFast(args.tab ?? 'active') : null;
        return await groupTabs({
          ...(singleId != null ? { tabId: singleId } : {}),
          ...(ids ? { tabIds: ids } : {}),
          ...(args.groupId != null ? { groupId: Number(args.groupId) } : {}),
          ...(args.groupTitle !== undefined ? { title: args.groupTitle } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          agentId: args.agentId || AGENT_ID,
          ...(args.groupColor !== undefined ? { color: args.groupColor } : {}),
          ...(args.collapsed !== undefined ? { collapsed: !!args.collapsed } : {}),
          reuseByTitle: args.reuseByTitle !== false,
        });
      }
      if (action === 'ungroup') {
        const ids = Array.isArray(args.tabIds) && args.tabIds.length ? args.tabIds : null;
        const singleId = !ids ? await resolveTabFast(args.tab ?? 'active') : null;
        return await ungroupTabs({
          ...(singleId != null ? { tabId: singleId } : {}),
          ...(ids ? { tabIds: ids } : {}),
        });
      }
      if (action === 'claim') {
        const targetTabId =
          args.tab != null && args.tab !== 'active' && args.tab !== '--active'
            ? await resolveTabFast(args.tab)
            : args.tab === 'active'
              ? 'active'
              : null;
        return await claimTab({
          tabId: targetTabId,
          url: args.url || null,
          active: args.url ? args.background === false : false,
          agentId: args.agentId || AGENT_ID,
          ttlMs: args.ttlMs != null ? Number(args.ttlMs) : null,
          force: !!args.force,
          label: args.label || '',
          ...(args.group !== undefined ? { group: !!args.group } : {}),
          ...(args.groupTitle ? { groupTitle: args.groupTitle } : {}),
          ...(args.groupColor ? { groupColor: args.groupColor } : {}),
          ...(args.collapsed !== undefined ? { collapsed: !!args.collapsed } : {}),
        });
      }
      if (action === 'renew') {
        const targetTabId = await resolveTabFast(args.tab ?? 'active');
        return await renewLease({
          tabId: targetTabId,
          agentId: args.agentId || AGENT_ID,
          ttlMs: args.ttlMs != null ? Number(args.ttlMs) : null,
          force: !!args.force,
        });
      }
      if (action === 'release') {
        const targetTabId = args.tab != null ? await resolveTab(args.tab) : null;
        return await releaseTab({
          tabId: targetTabId,
          agentId: args.agentId || AGENT_ID,
          all: args.tab == null,
          close: !!args.close,
          force: !!args.force,
          ...(args.ungroup !== undefined ? { ungroup: !!args.ungroup } : {}),
        });
      }

      const tabId = await resolveTabFast(args.tab);
      if (action === 'activate') return await rpc('tab.activate', { tabId });
      if (action === 'focus') {
        await focus(tabId);
        return { focused: true, tabId };
      }
      if (action === 'back') return await goBack(tabId);
      if (action === 'forward') return await goForward(tabId);
      if (action === 'reload') return await reload(tabId, { ignoreCache: !!args.ignoreCache });
      if (action === 'detach') return await detach(tabId);
      throw new Error(`未知 edge_tabs action: ${action}`);
    }

    case 'edge_read': {
      const mode = args.mode || 'read';
      if (mode === 'fetch') {
        if (!args.url) throw new Error('mode="fetch" 需要 url');
        const fetchMethod = String(args.method || 'GET').trim().toUpperCase();
        if ((fetchMethod !== 'GET' && fetchMethod !== 'HEAD') || (args.body !== undefined && args.body !== null)) {
          const err = new Error(
            `BAD_REQUEST: edge_read(mode="fetch") 仅允许无 body 的只读 GET/HEAD 请求（收到 method=${fetchMethod}）；写请求请使用 edge_rpc(method="page.fetch") 或 edge_eval`,
          );
          err.code = 'BAD_REQUEST';
          err.retryable = false;
          err.hint = 'Use edge_rpc with method="page.fetch" or edge_eval for POST/PUT/DELETE requests.';
          throw err;
        }
      }
      await ensureReadyFast();
      const tabId = await resolveTabFast(args.tab);
      const wake = !!args.wake;
      if (mode === 'snapshot') {
        return await snapshot(tabId, {
          max: Number(args.maxItems || 80),
          viewportOnly: !!args.viewportOnly,
          filter: args.filter || '',
          rootSelector: args.rootSelector || null,
          includeFrames: args.includeFrames !== false,
          diff: !!args.diff,
          locator: args.locator || null,
          wake,
        });
      }
      if (mode === 'cookies') {
        return await cookiesGet(tabId, {
          url: args.url || null,
          domain: args.domain || null,
          all: !!args.all,
        });
      }
      if (mode === 'fetch') {
        const fetchMethod = String(args.method || 'GET').trim().toUpperCase();
        return await pageFetch(tabId, args.url, {
          method: fetchMethod,
          headers: args.headers || null,
          body: null,
          maxChars: Number(args.maxChars || 8000),
          wake,
        });
      }
      if (mode === 'storage') {
        return await storageGet(tabId, {
          area: args.area || 'local',
          key: args.key ?? null,
          includeValues: !!args.includeValues,
          maxKeys: Number(args.maxKeys || 100),
          wake,
        });
      }
      return await domRead(tabId, {
        selector: args.selector || null,
        maxChars: Number(args.maxChars || 4000),
        includeFrames: args.includeFrames !== false,
        wake,
      });
    }

    case 'edge_eval': {
      await ensureReadyFast();
      const tabId = await resolveTabFast(args.tab);
      const r = await evaluate(tabId, args.expression, { timeoutMs: Number(args.timeoutMs || 20000) });
      if ('err' in r) throw new Error(r.err);
      return { tabId, value: r.value };
    }

    case 'edge_act': {
      await ensureReadyFast();
      if (Array.isArray(args.steps) && args.steps.length) {
        const batchDefaultTab = await resolveTabFast(args.tab ?? 'active');
        const results = [];
        for (let i = 0; i < args.steps.length; i++) {
          const mergedStep = {
            ...(args.wake !== undefined ? { wake: args.wake } : {}),
            ...(args.autoWaitMs !== undefined ? { autoWaitMs: args.autoWaitMs } : {}),
            ...args.steps[i],
          };
          const actionName = mergedStep.action || mergedStep.op;
          try {
            const res = await runSingleAction(batchDefaultTab, mergedStep);
            results.push({ step: i + 1, action: actionName, ok: true, result: res });
          } catch (err) {
            if (!args.continueOnError) throw err;
            results.push({ step: i + 1, action: actionName, ok: false, error: String((err && err.message) || err) });
          }
        }
        return { ok: results.every((r) => r.ok), count: results.length, results };
      }
      return await runSingleAction(args.tab ?? 'active', args);
    }

    case 'edge_shot': {
      const out = args.outputPath;
      if (!out || typeof out !== 'string') {
        throw new Error('edge_shot requires outputPath');
      }
      await ensureReadyFast();
      const tabId = await resolveTabFast(args.tab);
      const format = args.format || (/\.pdf$/i.test(out) ? 'pdf' : /\.(jpe?g)$/i.test(out) ? 'jpeg' : 'png');
      if (format === 'pdf') {
        const buf = await printPdf(tabId, {
          landscape: !!args.landscape,
          printBackground: args.printBackground !== false,
          pageRanges: args.pageRanges || '',
          scale: args.scale ? Number(args.scale) : 1,
        });
        await writeFile(out, buf);
        return { outputPath: out, format: 'pdf', bytes: buf.length, tabId };
      }
      const { buf, meta, marks } = await shot(tabId, {
        format,
        quality: Number(args.quality || 90),
        fullPage: !!args.fullPage,
        clipRect: args.clip || null,
        scale: Number(args.scale || 1.5),
        selector: args.selector || null,
        ref: args.ref || null,
        mark: !!args.mark,
        markMax: Number(args.markMax || 60),
        filter: args.filter || '',
        autoFocus: args.autoFocus !== false,
        restoreFocus: args.restoreFocus !== false,
        wake: !!args.wake,
      });
      await writeFile(out, buf);
      return { outputPath: out, bytes: buf.length, tabId, ...meta, ...(marks ? { marks } : {}) };
    }

    case 'edge_net': {
      await ensureReadyFast();
      const tabId = await resolveTabFast(args.tab);
      switch (args.action) {
        case 'net_start':
          return await netStart(tabId, { max: Number(args.max || 200) });
        case 'net_stop':
          return await netStop(tabId);
        case 'net_list':
          return await netList(tabId, { filter: args.filter || '', type: args.type || '', limit: Number(args.limit || 100), clear: !!args.clear });
        case 'net_body':
          if (!args.requestId) throw new Error('net_body 需要 requestId');
          return await netBody(tabId, args.requestId, { maxChars: Number(args.maxChars || 16000) });
        case 'light_net_start':
          return await lightNetStart(tabId, {
            max: Number(args.max || 200),
            maxBodyChars: Number(args.maxBodyChars || 4000),
            includeStatic: !!args.includeStatic,
            filter: args.filter || '',
            clear: args.clear !== false,
            wake: !!args.wake,
          });
        case 'light_net_stop':
          return await lightNetStop(tabId, { clear: !!args.clear, wake: !!args.wake });
        case 'light_net_list':
          return await lightNetList(tabId, {
            filter: args.filter || '',
            method: args.method || '',
            kind: args.kind || '',
            limit: Number(args.limit || 100),
            clear: !!args.clear,
            includeBodies: args.includeBodies !== false,
            wake: !!args.wake,
          });
        case 'mock_add':
          if (!args.urlPattern) throw new Error('mock_add 需要 urlPattern');
          return await mockAdd(tabId, {
            urlPattern: args.urlPattern,
            patternType: args.patternType || '',
            method: args.method || '',
            action: args.mockAction || '',
            status: args.status != null ? Number(args.status) : undefined,
            headers: args.headers || null,
            body: args.body,
            json: args.json,
            isBase64: !!args.isBase64,
            block: !!args.block,
            errorReason: args.errorReason || '',
            requestHeaders: args.requestHeaders || null,
            overrideUrl: args.overrideUrl || '',
            overrideMethod: args.overrideMethod || '',
          });
        case 'mock_list':
          return await mockList(tabId);
        case 'mock_clear':
          return await mockClear(tabId, { ruleId: args.ruleId || null });
        case 'console_start':
          return await consoleStart(tabId, { max: Number(args.max || 200) });
        case 'console_stop':
          return await consoleStop(tabId);
        case 'console_list':
          return await consoleList(tabId, { level: args.level || '', limit: Number(args.limit || 100), clear: !!args.clear });
        default:
          throw new Error(`未知 edge_net action: ${args.action}`);
      }
    }

    case 'edge_rpc': {
      await ensureReadyFast();
      const timeoutMs = Number(args.timeoutMs || 30000);
      if (args.cdpMethod) {
        const tabId = await resolveTabFast(args.tab);
        return await rpc('cdp', { tabId, method: args.cdpMethod, params: args.cdpParams || {} }, timeoutMs);
      }
      if (!args.method) throw new Error('edge_rpc 需要 method 或 cdpMethod');
      const params = { ...(args.params || {}) };
      if (args.tab !== undefined && params.tabId === undefined) {
        params.tabId = await resolveTabFast(args.tab);
      }
      return await rpc(args.method, params, timeoutMs);
    }

    case 'capture_page_audio': {
      await ensureReadyFast();
      const tabId = await resolveTabFast(args.tab);
      return await capturePageAudio(tabId, {
        allFrames: args.allFrames !== false,
        triggerPlay: args.triggerPlay !== false,
        ...(args.waitMs != null ? { waitMs: Number(args.waitMs) } : {}),
        ...(args.timeoutMs != null ? { timeoutMs: Number(args.timeoutMs) } : {}),
        ...(args.selector ? { selector: args.selector } : {}),
        ...(args.urlPattern ? { urlPattern: args.urlPattern } : {}),
        ...(args.filename ? { filename: args.filename } : {}),
        ...(args.remux ? { remux: true, remuxFormat: args.remuxFormat || 'mp4' } : {}),
        ...(args.maxSegments != null ? { maxSegments: Number(args.maxSegments) } : {}),
        ...(args.wake ? { wake: true } : {}),
      });
    }

    case 'cleanup_downloaded_audio': {
      await ensureReadyFast();
      return await cleanupDownloadedAudio({
        ...(args.filePath ? { filePath: args.filePath } : {}),
        ...(Array.isArray(args.filePaths) ? { filePaths: args.filePaths } : {}),
        ...(args.downloadId != null ? { downloadId: Number(args.downloadId) } : {}),
        ...(args.all ? { all: true } : {}),
      });
    }

    case 'edge_download': {
      await ensureReadyFast();
      switch (args.action) {
        case 'download': {
          if (!args.url) throw new Error('edge_download(download) 需要 url');
          const tabId = args.tab !== undefined ? await resolveTabFast(args.tab) : null;
          return await downloadStart({
            url: args.url,
            tabId,
            ...(args.filename ? { filename: args.filename } : {}),
            ...(args.timeoutMs != null ? { timeoutMs: Number(args.timeoutMs) } : {}),
            ...(args.wake ? { wake: true } : {}),
          });
        }
        case 'wait_click': {
          const tabId = args.tab !== undefined || args.selector ? await resolveTabFast(args.tab) : null;
          return await downloadWaitClick({
            tabId,
            ...(args.selector ? { selector: args.selector } : {}),
            ...(args.urlPattern ? { urlPattern: args.urlPattern } : {}),
            ...(args.filename ? { filename: args.filename } : {}),
            ...(args.timeoutMs != null ? { timeoutMs: Number(args.timeoutMs) } : {}),
            ...(args.wake ? { wake: true } : {}),
          });
        }
        case 'list':
          return await downloadList({ limit: args.limit != null ? Number(args.limit) : 50 });
        case 'cleanup':
          return await downloadCleanup({
            ...(args.filePath ? { filePath: args.filePath } : {}),
            ...(Array.isArray(args.filePaths) ? { filePaths: args.filePaths } : {}),
            ...(args.downloadId != null ? { downloadId: Number(args.downloadId) } : {}),
            ...(args.all ? { all: true } : {}),
          });
        default:
          throw new Error(`未知 edge_download action: ${args.action}`);
      }
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function isIdempotentToolCall(name, args = {}) {
  if (name === 'edge_shot') return true;
  if (name === 'edge_read') {
    if (String(args.mode || 'read') === 'fetch') {
      const m = String(args.method || 'GET').trim().toUpperCase();
      return m === 'GET' || m === 'HEAD' || m === 'OPTIONS';
    }
    return true;
  }
  if (name === 'edge_tabs') {
    const a = String(args.action || 'list');
    return a === 'list' || a === 'health' || a === 'leases' || a === 'trace' || a === 'groups';
  }
  if (name === 'edge_net') {
    const a = String(args.action || '');
    if (args.clear === true && (a === 'net_list' || a === 'light_net_list' || a === 'console_list')) return false;
    return a === 'net_list' || a === 'net_body' || a === 'light_net_list' || a === 'mock_list' || a === 'console_list';
  }
  if (name === 'edge_download') return String(args.action || '') === 'list';
  return false;
}

async function handleToolCallWithRetry(name, args = {}) {
  try {
    const out = await handleToolCall(name, args);
    if (name !== 'edge_tabs' || args.action !== 'health') {
      lastReadyAt = Date.now();
    }
    return out;
  } catch (e) {
    const msg = String((e && e.message) || e);
    const isPreSendFailure = /ECONNREFUSED|桥没在跑|扩展未连接|找不到在线的指定/.test(msg);
    const isMidFlightDisconnect = /ECONNRESET|EPIPE|socket hang up|扩展连接已断开|已断开/.test(msg);
    // 连接前失败均可重连重试；发送后断连仅对幂等只读工具重试，防止重复提交表单或双击
    if (isPreSendFailure || (isMidFlightDisconnect && isIdempotentToolCall(name, args))) {
      lastReadyAt = 0;
      await ensureReady({ autoStart: true, waitSec: 6 });
      lastReadyAt = Date.now();
      return await handleToolCall(name, args);
    }
    throw e;
  }
}

/* ----------------------------------------------------- Stdio JSON-RPC 2.0 */

const MAX_STDIN_LINE_BYTES = 32 * 1024 * 1024;
let closing = false;
let stdoutBroken = false;

function writeMsg(obj) {
  if (stdoutBroken || process.stdout.destroyed || process.stdout.writableEnded) return;
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch (e) {
    if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED')) {
      stdoutBroken = true;
      finishExit({ immediate: true });
    }
  }
}

async function dispatch(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');

  try {
    if (method === 'initialize') {
      if (!hasId) return;
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'ping') {
      if (hasId) writeMsg({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      if (hasId) writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const out = await handleToolCallWithRetry(toolName, toolArgs);
        if (hasId) {
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }],
            },
          });
        }
      } catch (e) {
        if (hasId) {
          const baseMsg = String((e && e.message) || e);
          const tag = e?.code
            ? `[${e.code}${typeof e.retryable === 'boolean' ? (e.retryable ? ' retryable' : ' non-retryable') : ''}] `
            : '';
          const hintLine = e?.hint ? `\nHint: ${e.hint}` : '';
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `${tag}${baseMsg}${hintLine}` }],
              isError: true,
            },
          });
        }
      }
      return;
    }
    if (hasId) {
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (e) {
    if (hasId) {
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32603, message: String((e && e.message) || e) } });
    }
  }
}

let buf = '';
let searchPos = 0;
const inflight = new Set();

function handleLine(line) {
  const s = line.trim();
  if (!s) return;
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const p = dispatch(parsed);
  inflight.add(p);
  p.finally(() => inflight.delete(p));
}

function finishExit({ immediate = false } = {}) {
  if (immediate) stdoutBroken = true;
  if (closing) return;
  closing = true;
  const drainWait = immediate ? Promise.resolve() : Promise.race([Promise.allSettled([...inflight]), sleep(30_000)]);
  drainWait
    .then(() => Promise.race([releaseTab({ agentId: AGENT_ID, all: true }).catch(() => {}), sleep(800)]))
    .finally(() => {
      closeHttpPool();
      process.exit(0);
    });
}

process.stdout.on('error', (err) => {
  if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
    finishExit({ immediate: true });
  }
});
process.stdin.on('error', () => finishExit({ immediate: true }));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (closing) return;
  const prevLen = buf.length;
  buf += chunk;
  let lineStart = 0;
  let nl;
  while ((nl = buf.indexOf('\n', lineStart === 0 ? searchPos : lineStart)) !== -1) {
    const end = nl > lineStart && buf.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = buf.slice(lineStart, end);
    lineStart = nl + 1;
    handleLine(line);
  }
  if (lineStart > 0) {
    buf = lineStart < buf.length ? buf.slice(lineStart) : '';
    searchPos = buf.length;
  } else {
    searchPos = buf.length > prevLen ? buf.length : searchPos;
  }
  if (buf.length > MAX_STDIN_LINE_BYTES) {
    buf = '';
    searchPos = 0;
    writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Input line exceeds max limit' } });
  }
});
process.stdin.on('end', () => {
  if (buf.trim()) handleLine(buf);
  buf = '';
  searchPos = 0;
  finishExit({ immediate: false });
});
process.on('SIGINT', () => finishExit({ immediate: true }));
process.on('SIGTERM', () => finishExit({ immediate: true }));
