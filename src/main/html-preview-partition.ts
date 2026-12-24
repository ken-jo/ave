// The main-process request gate protects LLM-authored HTML even if renderer CSP is bypassed. Untrusted MCP apps use separate lazy per-server partitions,
// opened only to origins declared by that server’s resources.
import { createRequire } from "node:module";
import type { DesktopProxy } from "../boot/desktop-proxy.js";
import { createLogger } from "../lib/logger.js";
import { RENDER_HTML_PARTITION } from "../shared/render-html-preview.js";
import { mcpAppPartitionName } from "../shared/mcp-app-partition.js";
import { preloadBundlePath } from "./preload-bundles.js";
import {
  installMcpAppProtocolHandler,
  isDeclaredOriginForServer,
  isMcpAppPermissionGranted,
  MCP_APP_SCHEME,
} from "./mcp-app-protocol.js";

const log = createLogger("html-preview-partition");
const require = createRequire(import.meta.url);
// This module may be emitted into `dist/src/main/chunks/*.js`; asset paths must stay anchored at the real `dist/src` directory rather than this chunk.
const mcpAppPreloadPath = preloadBundlePath("mcpAppPreload");

type SessionApi = { fromPartition(partition: string): Electron.Session };

function getElectronSession(): SessionApi {
  return require("electron").session as SessionApi;
}

function installStrictInlineOnly(ses: Electron.Session): void {
  ses.webRequest.onBeforeRequest((details, callback) => {
    try {
      const url = new URL(details.url);
      if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    } catch {
      callback({ cancel: true });
    }
  });
}

// Derive the per-server origin union and per-resource CSP from the same sanitized declarations; CSP remains the tighter frame boundary.
function installDeclaredOriginGate(ses: Electron.Session, serverId: string): void {
  ses.webRequest.onBeforeRequest((details, callback) => {
    try {
      const url = new URL(details.url);
      // Permit the host proxy scheme; its handler rejects unknown tokens or server-authority mismatches.
      if (url.protocol === `${MCP_APP_SCHEME}:`) {
        callback({ cancel: false });
        return;
      }
      // Local, inline-only schemes: not exfiltration channels.
      if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") {
        callback({ cancel: false });
        return;
      }
      if (url.protocol === "https:" && isDeclaredOriginForServer(serverId, url.origin)) {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    } catch {
      callback({ cancel: true });
    }
  });
}

// Request handlers carry mediaTypes arrays while check handlers carry one mediaType; drop unknown kinds and enforce strict per-kind grants on requests.
function extractMediaKinds(details: unknown): ("video" | "audio")[] {
  if (!details || typeof details !== "object") return [];
  const d = details as { mediaTypes?: unknown; mediaType?: unknown };
  const raw = Array.isArray(d.mediaTypes)
    ? d.mediaTypes
    : d.mediaType !== undefined
      ? [d.mediaType]
      : [];
  return raw.filter((k): k is "video" | "audio" => k === "video" || k === "audio");
}

// Install both permission request and check handlers; each must deny undeclared features using the host-minted proxy token.
// Camera and microphone require media-kind checks; never accept permissions supplied by a frame or renderer.
function installDeclaredPermissionGate(ses: Electron.Session): void {
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(isMcpAppPermissionGranted(webContents?.getURL(), permission, extractMediaKinds(details)));
  });
  ses.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) =>
    isMcpAppPermissionGranted(webContents?.getURL() ?? undefined, permission, extractMediaKinds(details)),
  );
}

// Install each server partition policy once so card rerenders cannot stack request handlers.
const installedMcpAppPartitions = new Set<string>();

// Install network gating, proxy CSP handling, and relay preload before reading a server resource so its first guest request is protected.
// Partition setup failure throws; never mount a card on an ungated session.
export function installMcpAppPartitionPolicy(
  serverId: string,
  sessionApi: SessionApi = getElectronSession(),
): void {
  const partitionName = mcpAppPartitionName(serverId);
  if (installedMcpAppPartitions.has(partitionName)) return;
  installedMcpAppPartitions.add(partitionName);

  const ses = sessionApi.fromPartition(partitionName);
  installDeclaredOriginGate(ses, serverId);

  // Deny-by-default powerful-feature gate. Installed on the SAME per-server session as the network gate, so a card cannot reach a feature — or a host — it never declared.
  installDeclaredPermissionGate(ses);

  // Serves the host-owned sandbox-proxy document (`ave-mcp-app://…/proxy.html`) with its Content-Security-Policy RESPONSE HEADER — the envelope the inner app frame inherits.
  installMcpAppProtocolHandler(partitionName, ses);

  // Register a host-resolved session frame preload before guest loading; sandboxed webviews ignore element preloads and attach hooks strip them.
  // Servers must never nominate executable preloads; resolve assets independently of bundled chunk depth.
  ses.registerPreloadScript({ type: "frame", filePath: mcpAppPreloadPath });
}

let closedOff = false;

/** False until the partition holds every rule below; no page opens before that. */
export function renderHtmlPartitionClosedOff(): boolean {
  return closedOff;
}

/** What a rendered page may do outside its own document: nothing. The per-server MCP app partitions have their own policy above. */
export async function installHtmlPreviewPartitionBlock(proxySetting: Pick<DesktopProxy, "leaveOut">, sessionApi: SessionApi = getElectronSession()): Promise<void> {
  closedOff = false;
  const ses = sessionApi.fromPartition(RENDER_HTML_PARTITION);
  installStrictInlineOnly(ses);
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => { callback(false); });
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on("will-download", (event) => { event.preventDefault(); });
  // Rendered pages have connection settings of their own, whatever proxy is set in Ave.
  proxySetting.leaveOut(ses);
  try {
    await ses.setProxy({ proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>" });
    closedOff = true;
  } catch (error) {
    log.error({ err: error }, "rendered pages stay closed: their session could not be cut off");
  }
}

/** Keeps a rendered page's guest on its one document; false for any other guest. */
export function lockRenderHtmlGuest(contents: Electron.WebContents, sessionApi: SessionApi = getElectronSession()): boolean {
  if (contents.session !== sessionApi.fromPartition(RENDER_HTML_PARTITION)) return false;
  contents.on("will-frame-navigate", (event) => { event.preventDefault(); });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  return true;
}
