/** Shared event payloads for `PERMISSIONS.*` IPC channels. Single source of truth for the wire shapes that cross the main↔renderer boundary on the permissions domain. Keeping these types in one module prevents drift
 * between the emitter (`permission-manager.ts`), the preload bridge (`preload.ts`), and any future renderer typings (`ui/renderer/types.ts`). Issue: #802 (code-reviewer LOW finding; inline duplicates across 3+ sites). */
import type { ShellRuleVersion } from "./shell-rule-version.js";
import type { RiskLevel } from "./permission-review-status.js";


/** Approval-scope literal. `session`: the root conversation, in memory. `run`: the stage sessions of one template run, in memory, until the
 * run ends (owner decision 2026-11-16, "Allow for this run"); never on disk. `persistent`: this project folder (the request's working directory),
 * on disk. `global`: every project, on disk (owner decision 2026-10-25, "Always allow everywhere" for exact tool approvals).
 * Approval-scope literal. Hoisted from inline `"session" | "persistent"` unions so renderer types
 * (`ui/renderer/types.ts`) can share the same SOT as the IPC payload. Cross-cutting follow-up of #802. */
export type UserApprovalScope = "session" | "run" | "persistent" | "global";

/** Historical host evidence attached when a person re-adjudicates an exact plugin request. */
export interface PluginReadjudicationEvidence {
  readonly pluginId: string;
  readonly artifactSha256: string;
  readonly signerKeyId: string;
  readonly staticReason: "write-path-not-declared";
}

export function isPluginReadjudicationEvidence(value: unknown): value is PluginReadjudicationEvidence {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  return typeof evidence.pluginId === "string" && /^[a-z][a-z0-9-]*$/.test(evidence.pluginId) &&
    typeof evidence.artifactSha256 === "string" && /^[a-f0-9]{64}$/.test(evidence.artifactSha256) &&
    typeof evidence.signerKeyId === "string" && evidence.signerKeyId.trim().length > 0 &&
    evidence.staticReason === "write-path-not-declared";
}

export type BrowserSiteChoice = "this-site" | "any-site";

export function isBrowserSiteChoice(value: unknown): value is BrowserSiteChoice {
  return value === "this-site" || value === "any-site";
}

export type ExtensionStartChoice = "yes" | "no" | "trust-definition";

export interface TrustedWindowsExtensionDisclosure {
  readonly source: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: "writable-deny-ancestor" | "mxc-base-container-unavailable" | "image-path-unverified";
}

/** One start on the shared extension-start card. `id` names the row for this card only; the host keeps what it stands for. */
export interface ExtensionStartApprovalRow {
  readonly id: string;
  readonly label: string;
  readonly kind: "plugin-child" | "mcp-stdio" | "worker" | "plugin-hook";
  readonly cause: "no-backend" | "readiness-deadline" | "home-privacy-unverified";
  readonly trustedWindows?: TrustedWindowsExtensionDisclosure;
}

const EXTENSION_START_ROW_KINDS: readonly string[] = ["plugin-child", "mcp-stdio", "worker", "plugin-hook"];

/** The rows an extension-start card carries in its signed `args`, or undefined when `args` is not such a list. */
export function extensionStartApprovalRows(args: unknown): readonly ExtensionStartApprovalRow[] | undefined {
  const starts = typeof args === "object" && args !== null ? (args as { starts?: unknown }).starts : undefined;
  if (!Array.isArray(starts) || starts.length === 0) return undefined;
  const rows: ExtensionStartApprovalRow[] = [];
  for (const start of starts as unknown[]) {
    if (typeof start !== "object" || start === null) return undefined;
    const { id, label, kind, cause, trustedWindows } = start as Record<string, unknown>;
    if (typeof id !== "string" || id.length === 0 || typeof label !== "string" || typeof kind !== "string" || !EXTENSION_START_ROW_KINDS.includes(kind)
      || (cause !== "no-backend" && cause !== "readiness-deadline" && cause !== "home-privacy-unverified")) return undefined;
    const row: ExtensionStartApprovalRow = { id, label, kind: kind as ExtensionStartApprovalRow["kind"], cause };
    if (trustedWindows === undefined) rows.push(row);
    else {
      if (kind === "worker" || typeof trustedWindows !== "object" || trustedWindows === null) return undefined;
      const { source, command, argv, cwd, reason } = trustedWindows as Record<string, unknown>;
      if (typeof source !== "string" || typeof command !== "string" || typeof cwd !== "string"
        || !Array.isArray(argv) || !argv.every(value => typeof value === "string")
        || (reason !== "writable-deny-ancestor" && reason !== "mxc-base-container-unavailable" && reason !== "image-path-unverified")) return undefined;
      rows.push({ ...row, trustedWindows: { source, command, argv, cwd, reason } });
    }
  }
  return new Set(rows.map((row) => row.id)).size === rows.length ? rows : undefined;
}

/** A per-row answer map. Which rows may receive each answer is the host's check. */
export function isExtensionStartChoices(value: unknown): value is Readonly<Record<string, ExtensionStartChoice>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every((choice) => choice === "yes" || choice === "no" || choice === "trust-definition");
}

export type UserOwnedSurface = "browser" | "host-terminal";
export type UserOwnedSurfaceChoice = "allow" | "auto" | "ask";

export function isUserOwnedSurface(value: unknown): value is UserOwnedSurface {
  return value === "browser" || value === "host-terminal";
}

export function isUserOwnedSurfaceChoice(value: unknown): value is UserOwnedSurfaceChoice {
  return value === "allow" || value === "auto" || value === "ask";
}

export interface ScopedPermissionRuleError {
  filePath: string;
  errorCode: "rules-file-unavailable";
}

/** Why a stored rule is listed but never matched (see `storedRuleInvalidReason`). */
export type StoredRuleInvalidReason = "wildcard-not-allowlisted" | "retired-host-terminal" | "read-takes-deny";

/** Rule-store row with its host-owned persistence scope. */
export interface ScopedPermissionRule extends ShellRuleVersion {
  pattern: string;
  action: "allow" | "deny" | "ask";
  source?: string;
  scope: "user" | "project";
  projectCwd?: string;
  /** Stored identity of the project rules file a project row was read from. */
  storedFile?: string;
  /** Listed with this reason and removable, never matched. */
  invalidReason?: StoredRuleInvalidReason;
}

/** The shell dialects with a rule language: `Bash(...)` rules match bash, `PowerShell(...)` rules match PowerShell. */
export type ShellRuleDialect = "bash" | "powershell";

/** Where an approval card saves a rule (owner 2026-10-25, unified approval card): this conversation (in memory, ends with it), this template run (in memory, ends with the run; offered to its stage sessions only), this project's rule file, or the user-global rules. */
export type ShellRuleSaveScope = "session" | "run" | "project" | "always";

export function isShellRuleSaveScope(value: unknown): value is ShellRuleSaveScope {
  return value === "session" || value === "run" || value === "project" || value === "always";
}

/** What a card sends to save a rule (`userApprovalRecord` `rule`): the action and scope of the choice and, only when the person edited it, the edited rule text. The host validates an edited rule against the card's own rule grammar and requires it to decide this very request; without one it stores the rule it derived itself. */
export interface ApprovalRuleSave {
  readonly action: "allow" | "deny";
  readonly scope: ShellRuleSaveScope;
  readonly pattern?: string;
}

export type ShellExactRuleUnavailable = "one-shot" | "runtime-evaluation" | "compound" | "executable-unverified" | "shell-builtin";

/** A shell card's rule context (bash and PowerShell, Plan B and explicit host included). Each save stores `exactRule` (allow) or `denyRule` (Always deny) unless the person edits it; the host derives both from the live command and never takes them from the renderer. */
export interface ShellRuleApproval {
  /** Which rule language the card saves in. */
  dialect: ShellRuleDialect;
  /** The exact `Bash(<command>)` / `PowerShell(<command>)` rule the allow saves store, or null when this command cannot be saved as one (compound, irreversible, a floor, or it would disclose a secret). */
  exactRule: string | null;
  /** Why `exactRule` is null, when the host can name it: the allow is limited to one-shot, the command needs runtime evaluation (Ave cannot prove its program, arguments or expansions statically), or the Git Bash program's identity is unverified. */
  exactRuleUnavailable?: ShellExactRuleUnavailable;
  /** Suggested project token prefix on the Git Bash host card. */
  gitBashPrefixRule?: string | null;
  /** The exact rule "Always deny" stores unless edited: this command's literal argv, also for a floor or irreversible command (a deny only narrows). Null when the input is not one literal simple command; the person can still write one with Edit rule. */
  denyRule: string | null;
  /** "Always deny" is offered when the shell card permits remembered decisions. */
  denyAllowed: boolean;
  /** Execution directory the host matches and saves against. */
  projectCwd: string;
  /** Directory a project rule applies to (the repository root when one is found); display only. */
  projectRoot: string;
  /** The scripts the command hands to PowerShell as `-EncodedCommand`, decoded, for the card to show; absent when there are none. A command with
   * one never has an exact allow rule (its code is hidden in the command line). */
  decodedCommands?: readonly string[];
  /** "Allow for session" is offered: a saveable rule and a conversation to hold it. */
  sessionAllowed: boolean;
  /** The sandbox-unavailable floor card: "Allow for session" lets this conversation's later shell commands and hooks run without the sandbox while it is unavailable (no rule text), and nothing else is remembered. */
  floorSessionOnly?: true;
  /** "Allow for this conversation" is offered: this exact command text, dialect, cwd and route run without a card for the rest of this conversation. Memory only, saves no rule, never inherited. */
  conversationAllowed?: true;
  /** "Always allow in this project" and "Always allow everywhere" are offered. */
  persistentAllowed: boolean;
}

/** Exact-tuple decision stored for a user-reviewed tool invocation. Legacy entries pre-date this field and therefore normalize to `"allow"`.
 * A stored deny is created only from Settings and is matched against the same tool + canonical input + source/trust tuple as an exact allow. */
export type UserApprovalDecision = "allow" | "deny";

/** The target a remembered decision covers when a tool opts into target-wide memory (`Tool.approvalMemoryScope`). Host-derived from the final input, and the only source the approval card uses to say what "remember" will cover. - `origin`: every web_fetch to `scheme://host:port`
 * (public network only). - `mcp-tool`: this server and tool, regardless of arguments; admission rules and mandatory approvals still apply. - `path`: this resolved path, any content. - `paths`: this exact resolved path set, any content. - `transfer`: this tool from source to destination, with its overwrite flag. - `command`: this exact shell command (by digest) in this working directory and sandbox plan; timeout and justification may vary. */
export type ApprovalMemoryScope =
  | { readonly kind: "mcp-tool"; readonly serverId: string; readonly toolName: string }
  | { readonly kind: "origin"; readonly origin: string }
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "paths"; readonly paths: readonly string[] }
  | {
      readonly kind: "transfer";
      readonly sourcePath: string;
      readonly destinationPath: string;
      readonly overwrite: boolean;
    }
  // A digest, not the command text: this scope reaches the renderer, where command text is only ever shown DLP-masked.
  | { readonly kind: "command"; readonly commandSha256: string; readonly cwd: string | null }
  // Browser actions on one page origin (`scheme://host:port`) in a tab the agent opened or a tab the user
  // opened. The opener is part of the scope: an approval for agent tabs never answers for the user's own tabs.
  | {
      readonly kind: "browser-origin";
      readonly origin: string;
      readonly tabOpener: BrowserTabOpener;
      /** The concrete target of this invocation, independent of origin memory. */
      readonly tabId?: string;
      readonly documentId?: number;
      readonly controlGeneration?: number;
    }
  // Closing tabs the agent opened. A user-opened tab is never covered.
  | { readonly kind: "browser-agent-tabs"; readonly tabId?: string; readonly documentId?: number; readonly controlGeneration?: number }
  // One exact command typed into the user's own host terminal by that tab's pane chat. Session surface choices do not widen this
  // target binding: every field is sealed before approval and rechecked immediately before the first byte is typed.
  | {
      readonly kind: "terminal-command";
      readonly lane: "manual";
      readonly commandSha256: string;
      readonly tabId: string;
      readonly terminalSessionId: string;
      /** The pane chat conversation that asked: only it may consume this approval and read the command's output. */
      readonly sessionId: string;
      /** The user-typed turn of that conversation that asked; the approval, the typing and the output belong to it alone. */
      readonly turnId: string;
      readonly shell: "zsh" | "bash" | "pwsh";
      /** The directory the shell's markers reported, and the same directory as the operating system resolves it. */
      readonly cwd: string;
      readonly physicalCwd: string;
      /** Device and inode of `physicalCwd`, decimal; a replaced directory at the same path is a different target. */
      readonly cwdDevice: string;
      readonly cwdInode: string;
      /** The terminal's control generation when the card was built: a take-over or hand-back since then voids the approval. */
      readonly controlGeneration: number;
      readonly cwdForMatch: string;
    };

/** Who opened a browser tab: the agent (`browser_tab_new`) or the user. */
export type BrowserTabOpener = "agent" | "user";

/** Whether a remembered decision for `scope` may only live for this app session. Browser scopes are session-only: a page on an approved origin can steer the model into any action there, so no browser approval outlives the process (no
 * "always allow" for browser actions in v1). A terminal command is session-only too: it names one terminal's directory, and terminals do not outlive the app session. The approval card and the record handler both read this one predicate. */
export function isSessionOnlyApprovalMemoryScope(scope: ApprovalMemoryScope): boolean {
  return scope.kind === "browser-origin" || scope.kind === "browser-agent-tabs" || scope.kind === "terminal-command";
}

/** What a remembered user decision is keyed on, besides tool name, source, trust origin and working directory. - `args`: the exact canonical input (the default for every tool; an `approvalCacheKey` only narrows it). - `key`: the tool
 * opted in with a scope; `key` is the host-derived identity of that scope (including any sealed shell plan), and repeat calls with other arguments inside it may reuse the decision; after a fresh review unless the scope explicitly grants all arguments of one external tool (see approval-memory-skip.ts). */
export type ApprovalMemory =
  | { readonly kind: "args" }
  | { readonly kind: "key"; readonly key: string; readonly scope: ApprovalMemoryScope };

/** Approval-verdict literal. Same rationale as `UserApprovalScope`. NOTE: this is the verdict captured at approval time. Older on-disk entries (written before the field existed) may carry `null` in storage;
 * the broadcaster in `permission-manager.ts` coerces nullable stored values up to this non-null surface before emit so downstream consumers (the chat-toast subscriber) can rely on a concrete verdict literal. */
export type UserApprovalVerdict = RiskLevel;


/** Resolve the host-sealed risk level used by exact permission decisions. Approval surfaces use this same function when they hand a live request to Settings. Keeping the fallback here prevents renderer wording or a missing reviewer verdict from drifting away from the host snapshot.
 * A secret-pattern match raises a low result to medium.
 * Order: reviewer verdict, then the host-computed rule-classifier verdict (attached to unreviewed shell asks, so `ls` is LOW and `npm test` MEDIUM rather than a blanket HIGH), then the category fallback (`shell=high`; fail closed when no verdict was computed; `read=low`, else medium). */
export function resolveUserApprovalVerdict(input: {
  reviewerVerdict?: { level?: unknown };
  ruleVerdict?: { level?: unknown };
  toolCategory?: string;
  reasonDetail?: { secretPattern?: string };
}): UserApprovalVerdict {
  const level = baseApprovalVerdict(input);
  // A path that matched a secret pattern is never presented, or remembered, as low risk.
  return level === "low" && input.reasonDetail?.secretPattern !== undefined ? "medium" : level;
}

function baseApprovalVerdict(input: Parameters<typeof resolveUserApprovalVerdict>[0]): UserApprovalVerdict {
  const reviewed = input.reviewerVerdict?.level;
  if (reviewed === "low" || reviewed === "medium" || reviewed === "high") {
    return reviewed;
  }
  const ruled = input.ruleVerdict?.level;
  if (ruled === "low" || ruled === "medium" || ruled === "high") {
    return ruled;
  }
  if (input.toolCategory === "shell") return "high";
  if (input.toolCategory === "read") return "low";
  return "medium";
}

/** Emitted on the `PERMISSIONS.userApprovalHit` channel when a memory hit auto-approves a tool call. The renderer surfaces this to the user as a non-blocking disclosure so the audit-trail intent of NL justification is preserved for subsequent auto-approves. Wire-shape boundary: this is a TYPE-level
 * contract only. Payloads crossing the IPC boundary are NOT structurally validated by importing this type. Main-side broadcasters and renderer-side listeners must each guard their direction if a wire-shape mismatch is security- relevant. (Cross-cutting review of PRs #822-#827; security-reviewer MINOR.) */
export interface UserApprovalHitPayload {
  toolName: string;
  scope: UserApprovalScope;
  verdictAtApproval: UserApprovalVerdict;
}

export type PermissionReviewSuggestionReason = "allow-always" | "repeat-allow";

/** Error code of a remembered approval the host could not save because boot refused the home folder's permissions: the card answers once instead. */
export const HOME_FOLDER_REFUSED = "home-folder-refused";

/** Emitted when the foreground default-mode approval pattern suggests the user would benefit from switching to LLM-backed permission
 * review. This is a non-blocking hint; the renderer must require an explicit user gesture before mutating the permission/reviewer settings. */
export interface PermissionReviewSuggestionPayload {
  reason: PermissionReviewSuggestionReason;
  allowCount: number;
  allowAlwaysCount: number;
  threshold: number;
  windowMs: number;
}
