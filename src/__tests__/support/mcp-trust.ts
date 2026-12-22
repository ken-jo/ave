import { vi } from "vitest";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import { unusedNetworkFetch } from "./network-fetch-stubs.js";

export function makeMcpTrustManager(
  policyPath: string,
  configPath: string,
  secrets: ConstructorParameters<typeof McpManager>[6],
): McpManager {
  return new McpManager(
    new McpGovernance(policyPath),
    new ToolRegistry(),
    unusedNetworkFetch,
    configPath,
    undefined,
    undefined,
    secrets,
  );
}

/** Keep simulated group signals inside the fixture on every host. */
export function mockMcpProcessGroup(child: { pid: number; kill(signal: string): boolean }) {
  return vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -child.pid && signal && child.kill(String(signal))) return true;
    throw Object.assign(new Error("No process group"), { code: "ESRCH" });
  });
}
