export interface AgentPluginFolderEvidence {
  directories: string[];
  omissions: Array<{ path: string; kind: "link" | "special" | "unreadable"; reason?: string }>;
}

const SCOPED_LINK_DENIALS = new Set([
  "link-to-network", "link-outside-folder", "link-to-skipped", "unproved-link",
  "not-found", "not-a-directory", "permission", "io", "missing-target", "special-target", "cycle", "wrong-kind",
]);

export function isScopedStudioFolderDenial({ kind, reason }: AgentPluginFolderEvidence["omissions"][number]): boolean {
  return kind !== "special" && reason !== undefined && SCOPED_LINK_DENIALS.has(reason);
}

/** These directories can be present even when no captured file establishes their kind. */
export function isAgentPluginComponentEntry(path: string): boolean {
  return path === "skills" || path === "mcp.json" || /^skills\/[^/]+(?:\/SKILL\.md)?$/u.test(path);
}

export function isAgentPluginComponentLocation(path: string): boolean {
  return path === "skills" || path.startsWith("skills/") || path === "mcp.json" || path.startsWith("mcp.json/");
}
