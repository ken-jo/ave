// Mount permission probes through the production bridge so host-computed policy reaches the real frame.
import { mountMcpAppWebview } from "../mcp-app-host-webview.js";

declare global {
  interface Window {
    __startProbe: (opts: {
      card: { label: string; proxyUrl: string; html: string };
      partition: string;
      serverId: string;
    }) => void;
  }
}

// Run one focused card at a time; unfocused clipboard calls can look falsely denied.
window.__startProbe = ({ card, partition, serverId }) => {
  const { connected } = mountMcpAppWebview({
    serverId,
    proxyUrl: card.proxyUrl,
    partition,
    html: card.html,
    width: "400px",
    height: "200px",
    callTool: async () => ({ ok: false as const, error: "not-wired-in-e2e-harness" }),
  });

  connected.catch((err: unknown) =>
    console.log(`E2E_PROBE ${card.label} BRIDGE_CONNECT_FAILED:${String(err)}`),
  );
};
