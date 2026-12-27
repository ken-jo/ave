/** What the install window shows of an MCP server. The press approves the definition, so every field of it must be here. */
import { isDeepStrictEqual } from "node:util";
import type { McpInstallReviewView, McpRuntimeView } from "../../shared/git-marketplace.js";
import type { McpRuntimeSpec } from "../../plugins/types.js";
import type { McpServerReview } from "./ports.js";

/** A field that no line of the window takes stays in `rest` and fails the build. */
function allShown(_rest: Record<string, never>): void {}

const sorted = (fields: object): Array<[string, unknown]> => Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1));

function mcpRuntimeView(runtime: McpRuntimeSpec): McpRuntimeView {
  if (runtime.transport === "http") {
    const { transport, url, auth = "none", apiKeyHeader = null, allowPrivateNetworks = false, oauth, ...rest } = runtime;
    allShown(rest);
    return {
      transport, url, command: null, args: [], env: [],
      signIn: {
        kind: auth, keyName: apiKeyHeader,
        settings: sorted(oauth ?? {}).map(([name, value]) => ({ name, value: Array.isArray(value) ? value.map(String) : [String(value)] })),
      },
      privateNetworks: allowPrivateNetworks, usesDataDir: false,
    };
  }
  const { transport, command, args = [], env = {}, auth = "none", apiKeyEnv = null, ...rest } = runtime;
  allShown(rest);
  return {
    transport, url: null, command, args: [...args],
    env: sorted(env).map(([name, value]) => ({ name, value: String(value) })),
    signIn: { kind: auth, keyName: apiKeyEnv, settings: [] },
    privateNetworks: false,
    usesDataDir: /\$DATA_DIR(?![A-Za-z0-9_])/u.test([command, ...args, ...Object.values(env)].join("\n")),
  };
}

export function mcpInstallReviewView(runtime: McpRuntimeSpec, review: McpServerReview): McpInstallReviewView {
  const { shownBefore, inUse, isolation, approves, needsReview } = review;
  const next = mcpRuntimeView(runtime);
  const before = shownBefore ? mcpRuntimeView(shownBefore) : null;
  return {
    next, before, isolation,
    // Without the recorded settings nobody saw the change, so the installer stores no approval.
    approves: approves && shownBefore !== undefined,
    needsReview: needsReview || approves && shownBefore === undefined,
    beforeUnknown: shownBefore === undefined,
    changed: before !== null && !isDeepStrictEqual(before, next),
    // Only a definition that is in use already may leave its unchanged lines out.
    changesOnly: before !== null && inUse,
  };
}
