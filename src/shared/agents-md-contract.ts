import type { AveHomeInput } from "./ave-home-trust.js";

export function isPendingAgentsMdEdit(input: AveHomeInput): input is Extract<AveHomeInput, { status: "untrusted" }> {
  return input.status === "untrusted" && (input.reason === "new" || input.reason === "changed");
}

export interface AgentsMdEditorDocument {
  text: string;
  baseline: string;
}

export type AgentsMdRefreshStatus = "changed" | "read-only" | "blocked" | "pending-review" | "durability-warning" | "cleanup-warning" | "invalid-markers" | "invalid-package" | "too-large";

export const AGENTS_MD_REFRESH_MESSAGES = {
  "changed": "rolesTab.agentsRefreshChanged",
  "read-only": "rolesTab.agentsRefreshReadOnly",
  "blocked": "rolesTab.agentsRefreshBlocked",
  "pending-review": "rolesTab.agentsRefreshPendingReview",
  "too-large": "rolesTab.agentsRefreshTooLarge",
  "cleanup-warning": "rolesTab.agentsCleanupWarning",
  "durability-warning": "rolesTab.agentsWriteWarning",
  "invalid-markers": "rolesTab.agentsInvalidMarkers",
  "invalid-package": "rolesTab.agentsInvalidPackage",
} as const satisfies Record<AgentsMdRefreshStatus, string>;

type AgentsMdError =
  | "agents-doc-changed"
  | "agents-doc-too-large"
  | "agents-doc-blocked"
  | "agents-doc-invalid-markers"
  | "agents-doc-read-only"
  | "invalid-arguments";

export type AgentsMdReadResult =
  | { ok: true; document: AgentsMdEditorDocument }
  | { ok: false; error: AgentsMdError };

export type AgentsMdGetResult = AgentsMdReadResult & { refreshStatus: AgentsMdRefreshStatus | null };

export type AgentsMdSaveResult =
  | { ok: true; document: AgentsMdEditorDocument | null; durabilityWarning?: true; cleanupWarning?: true }
  | { ok: false; error: AgentsMdError };
