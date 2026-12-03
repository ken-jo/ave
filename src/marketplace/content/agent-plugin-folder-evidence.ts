export interface AgentPluginFolderEvidence {
  directories: string[];
  omissions: Array<{ path: string; kind: "link" | "special"; reason?: string }>;
}

/** These directories can be present even when no captured file establishes their kind. */
export function isAgentPluginComponentEntry(path: string): boolean {
  return path === "skills" || path === "mcp.json" || /^skills\/[^/]+(?:\/SKILL\.md)?$/u.test(path);
}

export function isAgentPluginComponentLocation(path: string): boolean {
  return path === "skills" || path.startsWith("skills/") || path === "mcp.json" || path.startsWith("mcp.json/");
}
