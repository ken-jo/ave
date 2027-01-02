export const MCP_CONFIG_RECOVERY_REQUIRED = "mcp-config-recovery-required";
export const MCP_CREDENTIAL_MIGRATION_FAILED = "mcp-credential-migration-failed";
export const MCP_GOVERNANCE_UNAPPROVED_SERVER = "mcp-governance-unapproved-server";
export const MCP_COMMAND_RELATIVE_PATH = "mcp-command-relative-path";
export const MCP_COMMAND_BATCH_FILE = "mcp-command-batch-file";
export const MCP_ACCESS_AVE_HOME = "mcp-access-ave-home";
export const MCP_ACCESS_FOLDER_MISSING = "mcp-access-folder-missing";
export const MCP_ISOLATED_EXIT = "mcp-isolated-exit";
export const MCP_ISOLATION_REFUSED = "mcp-isolation-refused";
/** Followed by the connection diagnostic of a package's server. */
export const MCP_PACKAGE_START_FAILED = "mcp-package-start-failed";

/** Remove only the explicitly supported leading code, preserving the localized detail. */
export function stripMcpErrorCode(message: string): string {
  const prefix = `${MCP_GOVERNANCE_UNAPPROVED_SERVER}: `;
  return message === MCP_GOVERNANCE_UNAPPROVED_SERVER ? ""
    : message.startsWith(prefix) ? message.slice(prefix.length) : message;
}
