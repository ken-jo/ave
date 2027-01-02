import { isRecord } from "./is-record.js";

export const MCP_CONFIG_RECOVERY_REQUIRED = "mcp-config-recovery-required";
export const MCP_CREDENTIAL_MIGRATION_FAILED = "mcp-credential-migration-failed";
export const MCP_GOVERNANCE_UNAPPROVED_SERVER = "mcp-governance-unapproved-server";
export const MCP_COMMAND_RELATIVE_PATH = "mcp-command-relative-path";
export const MCP_COMMAND_BATCH_FILE = "mcp-command-batch-file";
export const MCP_ACCESS_AVE_HOME = "mcp-access-ave-home";
export const MCP_ACCESS_FOLDER_MISSING = "mcp-access-folder-missing";
export const MCP_ISOLATED_EXIT = "mcp-isolated-exit";
export const MCP_ISOLATION_REFUSED = "mcp-isolation-refused";
/** Followed by the name and its folder as JSON. */
const MCP_NAME_IN_THE_WAY = "mcp-name-in-the-way";

/** An existing name directly in a package's data folder that keeps its server from starting. */
export interface McpNameInTheWay { readonly name: string; readonly folder: string }

export function isMcpNameInTheWay(value: unknown): value is McpNameInTheWay {
  return isRecord(value) && Object.keys(value).length === 2
    && [value.name, value.folder].every(text => typeof text === "string" && text.length > 0 && text.length <= 1024);
}

export function mcpNameInTheWayMessage({ name, folder }: McpNameInTheWay): string {
  return `${MCP_NAME_IN_THE_WAY}:${JSON.stringify({ name, folder })}`;
}

export function parseMcpNameInTheWay(message: string): McpNameInTheWay | undefined {
  if (!message.startsWith(`${MCP_NAME_IN_THE_WAY}:`)) return undefined;
  try {
    const value: unknown = JSON.parse(message.slice(MCP_NAME_IN_THE_WAY.length + 1));
    return isMcpNameInTheWay(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Followed by the connection diagnostic of a package's server. */
export const MCP_PACKAGE_START_FAILED = "mcp-package-start-failed";

/** Remove only the explicitly supported leading code, preserving the localized detail. */
export function stripMcpErrorCode(message: string): string {
  const prefix = `${MCP_GOVERNANCE_UNAPPROVED_SERVER}: `;
  return message === MCP_GOVERNANCE_UNAPPROVED_SERVER ? ""
    : message.startsWith(prefix) ? message.slice(prefix.length) : message;
}
