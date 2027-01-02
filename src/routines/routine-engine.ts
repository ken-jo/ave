import { HEADLESS_HOST_RULE_REQUIRED_CODE } from "../permissions/decision-pipeline.js";
import { headlessNoApproverNotice } from "../tools/headless-denial-notice.js";
import { rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
/**
 * RoutineEngine — routine execution engine.
 *
 * Each routine fire creates a dedicated ConversationLoop instance so routine
 * sessions are isolated from the interactive main loop while using the same
 * session repository and metadata model.
 */
import { observeRoutineSession } from "../engine/routine-run-metrics.js";
import type { ConversationLoop } from "../engine/conversation-loop.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import type { RoutineScope } from "../shared/routines-types.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { errorMessage } from "../shared/error-message.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { routineSummaryOf } from "../shared/routine-summary.js";
import { routineFailureWithHostDenial, routineToolsBlocked, routineTurnFailure } from "./routine-turn-outcome.js";
import { redactOutgoingContent } from "../audit/outgoing-dlp.js";
import { SessionMetadataUnreadableError } from "../memory/session-metadata-read.js";
const log = createLogger("routine-engine");

export interface Routine {
  id: string;
  trigger: "shutdown" | "schedule";
  prePrompt: string;
  title?: string;
  /**
   * Permission policy Layer 4 — fully resolved scope (no `inherit` left). Boot-time
   * normalization in the dispatcher snapshots the active plugin set
   * before this method runs.
   */
  scope?: RoutineScope;
  firedAt?: string;
  /**
   * Optional abort signal. When signalled (e.g. shutdown timeout), the
   * underlying ConversationLoop.runTurn is aborted rather than only dropping
   * the Promise.race winner while the turn continues running.
   */
  signal?: AbortSignal;
  /** The chat a connected schedule enters. The loop loads that chat instead of starting a routine conversation. */
  targetSessionId?: string;
  /** What the chat shows for the scheduled prompt (its marker), instead of the bare prompt. */
  displayText?: string;
  /** The files switch of the schedule; `holds` reads it live. */
  projectFiles?: { projectRoot: string; holds: () => boolean };
  /** The addresses of this computer in the task text that the person saved. */
  ownAddresses?: readonly string[];
}

export interface RoutineResult {
  routineId: string;
  trigger: "shutdown" | "schedule";
  summary: string;
  generatedAt: string;
  sessionId?: string;
  /** No turn ran: another conversation holds the connected chat. */
  skipped?: "chat-busy";
  failureReason?: string;
}

export interface RoutineEngineDeps {
  /** Called once per routine fire to produce a fresh, isolated ConversationLoop. */
  createConversationLoop: (input: Routine) => ConversationLoop;
  /**
   * Permission policy Layer 4 — invoked at routine fire time to snapshot the
   * currently-active plugin set. Used to translate
   * `scope.pluginIds.mode === "inherit"` into a concrete `allow` list
   * BEFORE the conversation loop is constructed, so the loop never
   * sees `inherit`. When omitted, `inherit` falls back to deny-all
   * (defensive — pre-Permission policy boot wires this dep for production).
   */
  getActivePluginIds?: () => string[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Extract the content of the first <summary>…</summary> tag from a routine
 * LLM response. The system prompt (ROUTINE_SUMMARY_TAG_INSTRUCTION) mandates
 * this tag at the end of every routine turn.
 *
 * Tag absence means the LLM violated the system prompt format — returns the
 * explicit "summary format missing" marker so users and developers immediately notice
 * the missing annotation rather than silently getting a truncated body.
 *
 * Caps extracted content at 200 codepoints (OverlayCard surface budget).
 */
function extractSummaryTag(text: string): string {
  // The same final block the conversation's stored answer leaves out (shared/routine-summary.ts).
  const content = routineSummaryOf(text);
  if (content === null) {
    return t("be_routineEngine.summaryTagMissing");
  }
  const codepoints = [...content];
  return codepoints.length <= 200 ? content : codepoints.slice(0, 200).join("");
}

export class RoutineEngine {
  private readonly activeLoops = new Set<ConversationLoop>();
  private readonly workspaceRootPolicy = new Map<
    string,
    { allowed: boolean; sequence: number }
  >();
  private workspaceRootPolicySequence = 0;

  constructor(private readonly deps: RoutineEngineDeps) {}

  /** The loops running a routine now. The host counts their sessions as held, so no other loop opens a connected chat mid-run. */
  liveLoops(): Iterable<ConversationLoop> {
    return this.activeLoops;
  }

  private workspaceRootKey(root: string): string | null {
    try {
      const key = caseFoldForMatch(canonicalizePathForMatch(root)).replace(/\/+$/g, "");
      return key || "/";
    } catch (error) {
      rethrowLocalityFailure(error);
      return null;
    }
  }

  private static isAtOrBelow(root: string, candidate: string): boolean {
    return candidate === root || (root === "/"
      ? candidate.startsWith("/")
      : candidate.startsWith(`${root}/`));
  }

  private recordWorkspaceRootPolicy(root: string, allowed: boolean): string | null {
    const key = this.workspaceRootKey(root);
    if (key) this.recordWorkspaceRootKeyPolicy(key, allowed);
    return key;
  }

  private recordWorkspaceRootKeyPolicy(key: string, allowed: boolean): void {
    this.workspaceRootPolicy.set(key, {
      allowed,
      sequence: ++this.workspaceRootPolicySequence,
    });
  }

  private isWorkspaceDirectoryRevoked(directory: string): boolean {
    const candidate = this.workspaceRootKey(directory);
    if (!candidate) return this.workspaceRootPolicy.size > 0;
    let latest: { allowed: boolean; sequence: number } | null = null;
    for (const [root, policy] of this.workspaceRootPolicy) {
      if (!RoutineEngine.isAtOrBelow(root, candidate)) continue;
      if (!latest || policy.sequence > latest.sequence) latest = policy;
    }
    return latest?.allowed === false;
  }

  /** Allow a newly registered root for future routine fires. */
  allowWorkspaceRoot(root: string): void {
    this.recordWorkspaceRootPolicy(root, true);
  }

  private preservedRootsUnder(canonicalRoot: string, preserveRoots: readonly string[] | undefined): string[] {
    return [...new Set(
      (preserveRoots ?? [])
        .map((preserveRoot) => this.workspaceRootKey(preserveRoot))
        .filter((preserveRoot): preserveRoot is string =>
          preserveRoot !== null
          && preserveRoot !== canonicalRoot
          && RoutineEngine.isAtOrBelow(canonicalRoot, preserveRoot),
        ),
    )];
  }

  /**
   * The removal preview: how many running routine turns `revokeWorkspaceRoot` would abort, asked of each active loop with
   * the arguments revocation passes it. Records no policy.
   */
  countTurnsAbortedByWorkspaceRootRemoval(
    root: string,
    options?: { preserveRoots?: readonly string[]; globalScopeWasAuthorized?: boolean },
  ): number {
    return withLocalityDecision(() => {
      const canonicalRoot = this.workspaceRootKey(root);
      if (!canonicalRoot) return 0;
      const revocation = {
        preserveRoots: this.preservedRootsUnder(canonicalRoot, options?.preserveRoots),
        globalScopeWasAuthorized: options?.globalScopeWasAuthorized,
      };
      return [...this.activeLoops].filter((loop) => loop.wouldWorkspaceRootRemovalAbortTurn(canonicalRoot, revocation)).length;
    });

  }

  /** Revoke a root from live loops and stale future-fire scope snapshots. */
  revokeWorkspaceRoot(
    root: string,
    options?: {
      preserveRoots?: readonly string[];
      globalScopeWasAuthorized?: boolean;
    },
  ): {
    activeLoopsVisited: number;
    liveScopesRevoked: number;
  } {
    if (process.platform !== "win32") {
      const canonicalRoot = this.recordWorkspaceRootPolicy(root, false);
      if (!canonicalRoot) return { activeLoopsVisited: 0, liveScopesRevoked: 0 };
      const preservedRoots = this.preservedRootsUnder(canonicalRoot, options?.preserveRoots);
      // A separately registered descendant is a narrower, later policy override:
      // the parent stays denied while the child remains eligible for future fires.
      for (const preserveRoot of preservedRoots) {
        this.recordWorkspaceRootPolicy(preserveRoot, true);
      }
      let activeLoopsVisited = 0;
      let liveScopesRevoked = 0;
      const errors: unknown[] = [];
      for (const loop of [...this.activeLoops]) {
        activeLoopsVisited += 1;
        try {
          const result = loop.revokeWorkspaceRoot(canonicalRoot, {
            preserveRoots: preservedRoots,
            globalScopeWasAuthorized: options?.globalScopeWasAuthorized,
          });
          liveScopesRevoked += result.sessionDirectoriesRemoved + result.turnDirectoriesRemoved;
        } catch (error: unknown) {
          errors.push(error);
          log.warn(
            "routine workspace scope revocation failed (%s)",
            error instanceof Error ? error.name : "UnknownError",
          );
        }
      }
      if (errors.length > 0) {
        throw Object.assign(
          new AggregateError(errors, "routine-workspace-root-revoke-failed"),
          { code: "ROUTINE_WORKSPACE_ROOT_REVOKE_FAILED" },
        );
      }
      return { activeLoopsVisited, liveScopesRevoked };
    }
    // Judge the root, its preserved children and every live loop in one decision; record and apply only afterwards, so a
    // failed judgment changes nothing.
    const plan = withLocalityDecision(() => {
      const canonicalRoot = this.workspaceRootKey(root);
      if (!canonicalRoot) return undefined;
      const preservedRoots = this.preservedRootsUnder(canonicalRoot, options?.preserveRoots);
      const errors: unknown[] = [];
      const loops = [...this.activeLoops];
      const changes = loops.flatMap((loop) => {
        try {
          return [loop.planWorkspaceRootRevocation(canonicalRoot, {
            preserveRoots: preservedRoots,
            globalScopeWasAuthorized: options?.globalScopeWasAuthorized,
          })];
        } catch (error: unknown) {
          rethrowLocalityFailure(error);
          errors.push(error);
          return [];
        }
      });
      return { canonicalRoot, preservedRoots, changes, activeLoopsVisited: loops.length, errors };
    });
    if (!plan) return { activeLoopsVisited: 0, liveScopesRevoked: 0 };
    this.recordWorkspaceRootKeyPolicy(plan.canonicalRoot, false);
    // A separately registered descendant is a narrower, later policy override:
    // the parent stays denied while the child remains eligible for future fires.
    for (const preserveRoot of plan.preservedRoots) this.recordWorkspaceRootKeyPolicy(preserveRoot, true);
    let liveScopesRevoked = 0;
    const errors = plan.errors;
    for (const apply of plan.changes) {
      try {
        const result = apply();
        liveScopesRevoked += result.sessionDirectoriesRemoved + result.turnDirectoriesRemoved;
      } catch (error: unknown) {
        errors.push(error);
      }
    }
    for (const error of errors) {
      log.warn(
        "routine workspace scope revocation failed (%s)",
        error instanceof Error ? error.name : "UnknownError",
      );
    }
    if (errors.length > 0) {
      throw Object.assign(
        new AggregateError(errors, "routine-workspace-root-revoke-failed"),
        { code: "ROUTINE_WORKSPACE_ROOT_REVOKE_FAILED" },
      );
    }
    return { activeLoopsVisited: plan.activeLoopsVisited, liveScopesRevoked };
  }

  /**
   * Permission policy Layer 4 — snapshot `inherit` to a concrete allow-list at fire
   * time. The loop must never see `inherit`; downstream
   * `createRoutineConversationLoop` defensively coerces `inherit` to
   * deny-all, but the principled spot is here where we still have
   * access to the host's active plugin set.
   */
  resolveScope(scope: RoutineScope | undefined): RoutineScope {
    if (!scope) {
      return {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [],
      };
    }
    const active = scope.pluginIds.mode === "inherit"
      ? (this.deps.getActivePluginIds?.() ?? [])
      : [];
    return {
      pluginIds: scope.pluginIds.mode === "inherit"
        ? (active.length > 0
            ? { mode: "allow", ids: [...active] }
            : { mode: "deny-all" })
        : (scope.pluginIds.mode === "allow"
            ? { mode: "allow", ids: [...scope.pluginIds.ids] }
            : { mode: "deny-all" }),
      forcedPluginIds: [...scope.forcedPluginIds],
      directories: withLocalityDecision(() => scope.directories.filter(
        (directory) => !this.isWorkspaceDirectoryRevoked(directory),
      )),
    };
  }

  async runRoutine(input: Routine): Promise<RoutineResult> {
    // A routine has its own session; controller binding and revocation belong only to the originating turn.
    const inherited = turnExtensionPolicyContext.getStore();
    return turnExtensionPolicyContext.run(Object.freeze({
      ...inherited,
      allowExternalHooks: inherited?.allowExternalHooks ?? true,
      remoteControllerAuthority: undefined,
    }), () => this.runRoutineSession(input));
  }

  private async runRoutineSession(input: Routine): Promise<RoutineResult> {
    const generatedAt = new Date().toISOString();
    // Permission policy Layer 4 — normalize scope BEFORE building the loop so the
    // loop never observes `inherit`. `inherit` snapshots the active
    // plugin set at fire time; missing scope falls back to deny-all
    // (the safe default for headless routine sessions).
    const normalizedInput: Routine = {
      ...input,
      scope: this.resolveScope(input.scope),
    };
    // Each fire gets its own loop — no history sharing with main chat.
    const loop = this.deps.createConversationLoop(normalizedInput);
    this.activeLoops.add(loop);
    try {
      let loaded = true;
      try {
        if (input.targetSessionId !== undefined) loaded = await loop.loadSession(input.targetSessionId);
      } catch (error) {
        if (!(error instanceof SessionMetadataUnreadableError)) throw error;
        return { routineId: input.id, trigger: input.trigger, summary: "", generatedAt, failureReason: error.message };
      }
      if (!loaded) {
        return { routineId: input.id, trigger: input.trigger, summary: "", generatedAt, skipped: "chat-busy" };
      }
      const sessionId = input.targetSessionId ?? await loop.startRoutineConversation(
        input.id,
        input.title ?? input.id,
        input.firedAt ?? generatedAt,
      );

      observeRoutineSession(sessionId);
      let summary = "";
      let failureReason: string | undefined;
      const skippedHostCalls = new Map<string, string>();
      const refusalNotices = new Set<string>();
      let needsApproval = false;
      const scheduled = input.trigger === "schedule";
      let admitted = false;
      try {
        // This turn has no stream, so it does not pass runStreamedTurn's outgoing DLP.
        const redact = (text: string) => redactOutgoingContent(loop.deps.settingsService, text, undefined).input;
        const runRoutineTurn = () => loop.runTurn(redact(input.prePrompt), {
          ...(scheduled && { onInputAdmitted: () => { admitted = true; } }),
          onToolEnd: (name, result, isError, meta) => {
            if (isError && meta.refusalNotice !== undefined) refusalNotices.add(meta.refusalNotice);
            if (!isError || !meta.hostDenial || skippedHostCalls.has(meta.toolUseId)) return;
            if (meta.hostDenial === "no-approver") needsApproval = true;
            const notice = meta.hostDenial === HEADLESS_HOST_RULE_REQUIRED_CODE
              ? t("be_executor.headlessHostRuleRequired")
              : meta.hostDenialReason ? result : headlessNoApproverNotice(name, meta.source);
            skippedHostCalls.set(meta.toolUseId, notice);
          },
        }, input.signal, {
          inputOrigin: "plugin-emitted",
          ...(input.displayText !== undefined ? { displayText: redact(input.displayText) } : {}),
        });
        const policy = turnExtensionPolicyContext.getStore();
        const result = await (scheduled ? turnExtensionPolicyContext.run(Object.freeze({
          ...policy, allowExternalHooks: policy?.allowExternalHooks ?? true, routineProjectApprovalSessionId: sessionId,
          ...(input.projectFiles ? { scheduleFiles: Object.freeze({ ...input.projectFiles, sessionId }) } : {}),
          ...(input.ownAddresses ? { scheduleOwnAddresses: { sessionId, addresses: input.ownAddresses } } : {}),
        }), runRoutineTurn) : runRoutineTurn());
        // An interrupted turn can resolve normally without ever admitting its input.
        if (scheduled && !admitted) {
          failureReason = t("be_routineEngine.inputRefused");
        } else {
          summary = extractSummaryTag(result.text ?? "");
          failureReason = scheduled || input.targetSessionId ? routineTurnFailure(result) : routineToolsBlocked(result);
        }
      } catch (err) {
        log.warn("runRoutine error (id=%s): %s", input.id, errorMessage(err));
        summary = t("be_routineEngine.runRoutineError", { message: errorMessage(err) });
        if (scheduled || input.targetSessionId) failureReason = errorMessage(err) || t("be_routineEngine.inputRefused");
      }

      failureReason = routineFailureWithHostDenial(failureReason, needsApproval);
      const notices = [...refusalNotices, ...skippedHostCalls.values()];
      return {
        routineId: input.id,
        trigger: input.trigger,
        summary: [summary, ...notices].filter(Boolean).join("\n"),
        generatedAt,
        sessionId,
        ...(failureReason !== undefined ? { failureReason } : {}),
      };
    } finally {
      this.activeLoops.delete(loop);
      // Clear this session's on-demand plugin activations from PluginRuntime.
      // The routine loop is discarded after runTurn completes and never calls
      // resetSession, so without this call the per-session Map entry would
      // accumulate as a stale entry in the PluginRuntime singleton.
      await loop.cleanupSession();
    }
  }
}
