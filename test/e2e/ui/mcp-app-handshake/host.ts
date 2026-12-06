import { mountMcpAppWebview } from "../mcp-app-host-webview.js";

declare global {
  interface Window {
    __startHandshake: (opts: { proxyUrl: string; partition: string; html: string; hostCapabilities?: string[] }) => void;
  }
}

window.__startHandshake = ({ proxyUrl, partition, html, hostCapabilities }) => {
  const { bridge, connected } = mountMcpAppWebview({
    serverId: "e2e-mcp-server",
    proxyUrl,
    partition,
    html,
    width: "600px",
    height: "300px",
    callTool: async () => {
      console.log("E2E_HOST TOOL_CALLED");
      return { ok: true as const, result: "status" };
    },
    hostCapabilities,
  });

  // Add an independent listener without replacing the production readiness handler.
  bridge.addEventListener("sandboxready", () => console.log("E2E_HOST SANDBOX_READY"));

  // This marker requires the unmodified guest to complete initialization across the guest boundary.
  bridge.oninitialized = () => console.log("E2E_HOST HANDSHAKE_OK");

  connected
    .then(() => console.log("E2E_HOST BRIDGE_CONNECTED"))
    .catch((err: unknown) => console.log(`E2E_HOST BRIDGE_CONNECT_FAILED:${String(err)}`));
};
