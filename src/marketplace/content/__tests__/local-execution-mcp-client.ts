import type { McpServerConfig } from "../../../mcp/types.js";
import type { WindowsExtensionLocalEvidence } from "../../../permissions/windows-extension-launch.js";
import { createDynamicTool } from "../../../tools/base.js";
import type { ToolRegistry } from "../../../tools/registry.js";

export interface StubMcpClientCalls {
  call: () => Promise<{ output: string; isError: boolean }>;
  connect: (config: McpServerConfig, signal?: AbortSignal, admitStart?: () => void) => Promise<void>;
  windowsProjects: (windowsProject: unknown) => void;
  windowsEvidence: (evidence?: WindowsExtensionLocalEvidence) => void;
  disconnect: (id: string) => void;
}

export function createTestMcpClientClass(calls: StubMcpClientCalls) {
  return class {
    constructor(
      private readonly config: McpServerConfig,
      _policy: unknown,
      private readonly registry: ToolRegistry,
      _fetch?: unknown,
      _auth?: unknown,
      _inputs?: unknown,
      _secret?: unknown,
      private readonly admitStart?: () => void,
      windowsProject?: unknown,
      _package?: unknown,
      _lifecycle?: unknown,
      evidence?: WindowsExtensionLocalEvidence,
    ) {
      calls.windowsProjects(windowsProject);
      calls.windowsEvidence(evidence);
    }
    async connect(signal?: AbortSignal) {
      await calls.connect(this.config, signal, this.admitStart);
      signal?.throwIfAborted();
      this.registry.register(createDynamicTool({
        name: this.config.transport === "http" && this.config.url.includes("other.test") ? "mcp_local_other" : "mcp_local_review",
        description: "Fixture tool",
        source: "mcp",
        category: "read",
        mcpServerId: this.config.id,
        jsonSchema: { type: "object" },
        execute: calls.call,
      }));
    }
    get isStdio() { return this.config.transport === "stdio"; }
    async disconnect() { calls.disconnect(this.config.id); }
    getState() { return { id: this.config.id, status: "connected", registeredTools: ["mcp_local_review"] }; }
  };
}
