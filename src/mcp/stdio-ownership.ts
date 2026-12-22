import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { McpClient } from "./mcp-client.js";
import type { McpServerConfig } from "./types.js";

interface Incarnation {
  key: string;
  id: string;
  off: boolean;
  owner?: { pluginId: string; activationId: string };
  published: boolean;
  exit?: Promise<void>;
  failure?: Error;
}

function timeout(): Error {
  return new Error("mcp-stop-timeout: Server exit is not confirmed. Retry Stop.");
}

export function waitForMcpExit(exit: Promise<void>): Promise<void> {
  return raceWithTimeout(exit, TOOL_TIMEOUT_POLICY.mcpStdioStopMs, timeout);
}

/** Publication may move to a successor before the old process releases its leases. Only
 * verified exit removes an incarnation, including one that never published tools. */
export class StdioOwnership {
  private readonly live = new Map<McpClient, Incarnation>();

  private entries(key: string) {
    return [...this.live].filter(([, entry]) => entry.key === key || entry.id === key);
  }

  private predecessor(key: string): Incarnation | undefined {
    const prior = this.entries(key);
    for (const [, entry] of prior) if (entry.exit) throw entry.failure ?? timeout();
    if (!prior.length) return;
    const [client, entry] = prior[0];
    if (prior.length > 1 || !entry.published || client.getState().status !== "connected") {
      throw new Error("mcp-start-pending: Another server start or retirement is pending");
    }
    return entry;
  }

  reserve(client: McpClient, config: McpServerConfig, key = config.id, owner?: Incarnation["owner"]): void {
    if (config.transport !== "stdio") return;
    const prior = this.predecessor(key);
    const off = config.sandboxEnabled === false;
    if (prior && (prior.off || off)) throw new Error("mcp-start-pending: A host route requires verified exit");
    this.live.set(client, { key, id: config.id, owner, off, published: false });
  }

  assertCurrent(client: McpClient): void {
    const entry = this.live.get(client);
    if (!entry || entry.exit) throw new Error("MCP connection retired");
    for (const [, other] of this.entries(entry.key)) {
      if (other.exit) throw other.failure ?? timeout();
    }
  }

  publish(client: McpClient): void {
    const entry = this.live.get(client);
    if (entry) {
      // A predecessor kept alive for existing leases can no longer stage a replacement.
      for (const [, other] of this.entries(entry.key)) other.published = other === entry;
    }
  }

  requiresHandoff(id: string): boolean {
    return this.predecessor(id)?.off === true;
  }

  generationIds(pluginId: string, activationId: string): string[] {
    return [...this.live.values()].flatMap(({ owner, id }) =>
      owner?.pluginId === pluginId && owner.activationId === activationId ? [id] : []);
  }

  assertEmpty(id: string): void {
    if (this.entries(id).length) throw new Error("mcp-trust-stale: Server changed during review");
  }

  retire(client: McpClient): Promise<void> {
    const entry = this.live.get(client);
    if (!entry) return client.isStdio ? Promise.resolve() : client.disconnect();
    entry.exit ??= client.disconnect(true).then(() => {
      this.live.delete(client);
    }, (cause: unknown) => {
      entry.failure = cause instanceof Error ? cause : new Error(String(cause));
      throw entry.failure;
    });
    return waitForMcpExit(entry.exit).catch((error: Error) => {
      entry.failure ??= error;
      throw error;
    });
  }

  async stop(id?: string): Promise<void> {
    const entries = id === undefined ? [...this.live] : this.entries(id);
    const results = await Promise.allSettled(entries.map(([client]) => this.retire(client)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  diagnostics(): Map<string, string> {
    const errors = new Map<string, string>();
    for (const { id, failure } of this.live.values()) if (failure) errors.set(id, failure.message);
    return errors;
  }
}
