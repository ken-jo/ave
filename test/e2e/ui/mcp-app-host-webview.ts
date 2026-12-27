// Mounts a fixture webview through the production bridge so fixture reimplementations cannot hide
// integration failures. Fixtures pass their size and tool adapter; the other adapters are inert.
import { createMcpAppBridge, type McpAppBridgeDeps } from "../../../src/ui/renderer/components/mcp-app-bridge.js";
import type { BridgeWebviewElement } from "../../../src/ui/renderer/components/webview-ipc-transport.js";

const error = "not-wired-in-e2e-harness";
const notWired = async () => ({ ok: false as const, error, message: "not wired in the e2e harness" });

export function mountMcpAppWebview({ serverId, proxyUrl, partition, html, width, height, callTool, hostCapabilities }: {
  serverId: string; proxyUrl: string; partition: string; html: string; width: string; height: string;
  callTool: McpAppBridgeDeps["callTool"]; hostCapabilities?: string[];
}) {
  const webview = document.createElement("webview");
  // Set partition before src because guest attachment binds it.
  webview.setAttribute("partition", partition);
  webview.setAttribute("webpreferences", "contextIsolation=yes, sandbox=yes, nodeIntegration=no, javascript=yes");
  webview.setAttribute("src", proxyUrl);
  webview.style.width = width;
  webview.style.height = height;
  document.body.appendChild(webview);
  // Empty host context isolates fixture behavior from theming.
  return createMcpAppBridge({ serverId, resourceUri: `ui://${serverId}/card` }, html, webview as unknown as BridgeWebviewElement, {}, {
    onResize: () => {},
    openLink: async () => ({ ok: false }),
    callTool,
    postMessage: async () => ({ ok: false as const, error }),
    getDisplayMode: () => "inline" as const,
    applyDisplayMode: async () => "inline" as const,
    downloadFile: notWired,
    updateModelContext: notWired,
  }, hostCapabilities);
}
