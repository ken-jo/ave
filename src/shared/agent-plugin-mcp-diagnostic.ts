import { holdsCredential } from "./dlp.js";
import { isRecord } from "./is-record.js";
import { isMcpNameInTheWay, type McpNameInTheWay } from "./mcp-error-code.js";
import { isPortablePluginName } from "./portable-plugin-name.js";

export const MCP_DIAGNOSTIC_MESSAGES = {
  capture: {
    "wrong-kind": "MCP configuration has the wrong file type",
    "excluded-link": "MCP configuration link was excluded",
    "excluded-special": "MCP configuration could not be captured",
  },
  discovery: {
    "wrong-kind": "MCP configuration has the wrong file type",
    "invalid-document": "Invalid MCP configuration document",
    "version-mismatch": "MCP schema version differs from the plugin manifest",
    "unsupported-version": "Unsupported MCP schema version",
    "server-limit": "MCP server count exceeds the package limit",
    "invalid-server": "Invalid MCP server declaration",
    "unsupported-transport": "Unsupported MCP transport",
    "invalid-auth": "MCP credential declaration does not match a server and transport",
    "host-limit": "MCP server exceeds host limits",
    "package-command": "MCP command must name a package file under server/",
    "capture-denied": "A path required by this MCP server was refused during capture",
  },
  preparation: {
    "working-directory": "MCP working directory is unavailable or outside its permitted root",
    "launch-path": "An MCP launch path is missing or refused",
    "package-executable": "The MCP package executable is unavailable or cannot be executed",
  },
  connection: {
    "connection-deferred": "MCP connection checks are queued",
    "connection-check-failed": "MCP connection checks could not complete",
    "approval-required": "MCP server is waiting for approval",
    "start-pending": "MCP server is waiting for launch authorization",
    "blocked-by-policy": "MCP server is blocked by policy",
    credential_required: "MCP server needs a credential",
    "executable-unavailable": "MCP executable is unavailable",
    connection_failed: "MCP server failed to connect",
    "name-in-the-way": "A name in the data folder keeps the MCP server from starting",
    "tool-name-conflict": "MCP server advertises a tool name that conflicts with another server",
  },
} as const;

export type AgentPluginMcpDiagnostic = {
  [Stage in keyof typeof MCP_DIAGNOSTIC_MESSAGES]: {
    packageName: string;
    subject: string;
    stage: Stage;
    reason: keyof (typeof MCP_DIAGNOSTIC_MESSAGES)[Stage];
    severity: "warning";
    /** With `name-in-the-way` only. */
    blocked?: McpNameInTheWay;
  };
}[keyof typeof MCP_DIAGNOSTIC_MESSAGES];

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const SAFE_SUBJECT = /^mcp\.json(?:#(?:[A-Za-z0-9._-]{1,128}|@[1-9][0-9]{0,2}))?$/u;

export function mcpDiagnosticSubject(name: string, ordinal: number): string {
  return `mcp.json#${SAFE_ID.test(name) && !holdsCredential(name) ? name : `@${ordinal}`}`;
}

export function requireMcpSubject(subjects: ReadonlyMap<string, string>, name: string): string {
  const subject = subjects.get(name);
  if (subject === undefined) throw new Error("MCP declaration has no diagnostic subject");
  return subject;
}

export function isMcpEntrySubject(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("mcp.json#") && SAFE_SUBJECT.test(value)
    && !holdsCredential(value.slice("mcp.json#".length));
}

export function isAgentPluginMcpDiagnostic(value: unknown): value is AgentPluginMcpDiagnostic {
  return isRecord(value) && Object.keys(value).length === (value.reason === "name-in-the-way" ? 6 : 5)
    && (value.reason !== "name-in-the-way" || isMcpNameInTheWay(value.blocked))
    && ["packageName", "subject", "stage", "reason", "severity"].every(key => Object.hasOwn(value, key))
    && typeof value.packageName === "string" && isPortablePluginName(value.packageName) && !holdsCredential(value.packageName)
    && (value.subject === "mcp.json" || isMcpEntrySubject(value.subject))
    && typeof value.stage === "string" && Object.hasOwn(MCP_DIAGNOSTIC_MESSAGES, value.stage)
    && typeof value.reason === "string" && Object.hasOwn(MCP_DIAGNOSTIC_MESSAGES[value.stage as AgentPluginMcpDiagnostic["stage"]], value.reason)
    && value.severity === "warning";
}
