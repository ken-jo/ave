import { createLogger } from "../lib/logger.js";
import { estimateTokens } from "../shared/token-estimate.js";
import { projectRootEquals } from "../shared/project-identity.js";
import type { MemoryHistoryActor } from "./memory-history.js";
import type {
  MemoryManager,
  MemoryRetireResult,
  MemorySaveOptions,
  MemorySaveResult,
  NoteEntry,
  ProjectScopedMemoryOptions,
} from "./memory-manager.js";
import { MemoryReviewerUnavailableError, type MemoryReviewerCallOptions } from "./memory-reviewer-service.js";
import { MemoryManagerModelUnavailableError } from "./memory-manager-model-route.js";
import {
  buildMemoryWriteDecisionPrompt,
  MEMORY_WRITE_DECISION_SYSTEM_PROMPT,
  parseMemoryWriteDecision,
  type MemoryWriteAction,
  type MemoryWriteCandidate,
} from "./memory-write-decision.js";

const log = createLogger("memory-write-manager");

/** How many related memories one decision sees. */
const DEFAULT_RELATED_LIMIT = 5;

/**
 * Finds the existing memories a candidate may duplicate, update or contradict. The default is a lexical lookup over the
 * store's own ranking; the retrieval index replaces it through this seam without touching the decision step.
 */
export interface MemoryRelatedLookup {
  related(candidate: MemoryWriteCandidate, scope: ProjectScopedMemoryOptions, limit: number): NoteEntry[];
}

export interface MemoryDecisionReviewer {
  review(task: "write-decision", prompt: string, options?: MemoryReviewerCallOptions): Promise<string>;
}

type ManagedStore = Pick<MemoryManager, "saveMemory" | "updateMemoryById" | "retireMemoryById" | "searchModelVisibleMemories" | "readManagedMemoryAt">;

/** The candidate's own scope only: a project memory is never compared with (or merged into) global or another project's. */
function inExactScope(entry: NoteEntry, scope: ProjectScopedMemoryOptions): boolean {
  if (!entry.id || entry.derivation) return false;
  return scope.projectRoot ? projectRootEquals(entry.projectRoot, scope.projectRoot) : !entry.projectRoot;
}

function lexicalMemoryLookup(store: Pick<MemoryManager, "searchModelVisibleMemories">): MemoryRelatedLookup {
  return {
    related: (candidate, scope, limit) => store
      .searchModelVisibleMemories(`${candidate.title} ${candidate.content}`, scope)
      .filter((entry) => inExactScope(entry, scope))
      .slice(0, limit),
  };
}

interface ManagedWriteDecision {
  action: MemoryWriteAction;
  reason: string;
  /** Set when the host added the candidate instead of the model's choice (no model, model failure, invalid answer). */
  fallback?: "no-related" | "reviewer-unavailable" | "model-failed" | `invalid-decision:${string}` | `apply-failed:${string}`;
  /** The memory manager model could not be reached, so the candidate was saved without dedup or retirement; the user is told. */
  managerUnavailable?: true;
}

interface ManagedWriteUsage {
  modelCalls: number;
  /** Estimated from the request and reply text: the one-shot transport does not return provider usage. */
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
}

export type ManagedWriteOutcome =
  | { status: "saved"; saved: MemorySaveResult; decision: ManagedWriteDecision; retired: MemoryRetireResult[]; usage: ManagedWriteUsage }
  | { status: "unchanged"; entry: NoteEntry; decision: ManagedWriteDecision; usage: ManagedWriteUsage };

export interface ManagedMemoryWriterDeps {
  store: ManagedStore;
  /** Bound after boot with {@link ManagedMemoryWriter.setReviewer}; the reviewer resolves its model per call. */
  reviewer?: MemoryDecisionReviewer;
  lookup?: MemoryRelatedLookup;
  relatedLimit?: number;
}

/**
 * Every new memory goes through one model decision before it is stored: add, update, merge, retire superseded notes, or
 * nothing because it is already stored. The decision runs after the caller's own checks (taint, approval, DLP) and only
 * chooses among host operations; the host validates every id and text and keeps the write deterministic when it cannot:
 * no related notes, no model, a model or network failure, or an invalid answer all try to create a new memory.
 * A title conflict is reported to the caller. Only a verified rewrite may replace an existing note.
 */
export class ManagedMemoryWriter {
  private readonly lookup: MemoryRelatedLookup;
  private reviewer: MemoryDecisionReviewer | undefined;

  constructor(private readonly deps: ManagedMemoryWriterDeps) {
    this.lookup = deps.lookup ?? lexicalMemoryLookup(deps.store);
    this.reviewer = deps.reviewer;
  }

  setReviewer(reviewer: MemoryDecisionReviewer | undefined): void {
    this.reviewer = reviewer;
  }

  async write(
    candidate: MemoryWriteCandidate,
    options: MemorySaveOptions,
    actor: MemoryHistoryActor,
    requestedIn?: { sessionId?: string },
    signal?: AbortSignal,
  ): Promise<ManagedWriteOutcome> {
    const scope: ProjectScopedMemoryOptions = options.projectRoot
      ? { projectRoot: options.projectRoot, ...(options.projectName ? { projectName: options.projectName } : {}) }
      : {};
    const usage: ManagedWriteUsage = { modelCalls: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0 };
    const add = async (decision: ManagedWriteDecision, expiresAt?: string): Promise<ManagedWriteOutcome> => {
      if (decision.fallback && decision.fallback !== "no-related") {
        log.warn("memory write decision fell back to ADD: %s", decision.fallback);
      }
      const saved = await this.deps.store.saveMemory(candidate.title, candidate.content,
        { ...options, ...(expiresAt ? { expiresAt } : {}) }, actor, requestedIn, "create");
      return { status: "saved", saved, decision, retired: [], usage };
    };

    const related = this.lookup.related(candidate, scope, this.deps.relatedLimit ?? DEFAULT_RELATED_LIMIT)
      .filter((entry) => inExactScope(entry, scope));
    // Nothing to compare with: the only possible decision is ADD, so no model call is made.
    if (related.length === 0) return add({ action: "ADD", reason: "no related memory", fallback: "no-related" });
    const reviewer = this.reviewer;
    if (!reviewer) return add({ action: "ADD", reason: "memory manager unavailable", fallback: "reviewer-unavailable" });

    const prompt = buildMemoryWriteDecisionPrompt(candidate, related);
    let raw: string;
    try {
      usage.modelCalls += 1;
      usage.estimatedInputTokens += estimateTokens(prompt) + estimateTokens(MEMORY_WRITE_DECISION_SYSTEM_PROMPT);
      raw = await reviewer.review("write-decision", prompt, {
        systemPrompt: MEMORY_WRITE_DECISION_SYSTEM_PROMPT,
        ...(signal ? { signal } : {}),
      });
      usage.estimatedOutputTokens += estimateTokens(raw);
    } catch (error) {
      // External boundary: an unavailable provider or a failed request is not the candidate's fault.
      log.warn("memory write decision request failed: %s", (error as Error).message);
      // No model at all (none ready, or the Settings choice cannot be resolved) is reported to the user; a single failed request is not.
      const unavailable = error instanceof MemoryReviewerUnavailableError || error instanceof MemoryManagerModelUnavailableError;
      return add({ action: "ADD", reason: "memory manager request failed", fallback: "model-failed", ...(unavailable ? { managerUnavailable: true as const } : {}) });
    }
    const parsed = parseMemoryWriteDecision(raw, related);
    if (!parsed.ok) {
      return add({ action: "ADD", reason: "invalid memory manager answer", fallback: `invalid-decision:${parsed.code}` });
    }
    const decision = parsed.decision;
    const chosen: ManagedWriteDecision = { action: decision.action, reason: decision.reason };
    if (decision.action === "NOOP") {
      // The reviewer saw a snapshot. A newer edit or deletion must not be
      // reported as already stored, or silently undone by a fallback save.
      const holder = related.find((entry) => entry.id?.toLowerCase() === decision.id);
      const current = holder?.id && this.deps.store.readManagedMemoryAt(holder.filename, holder.id, scope);
      if (!current || !inExactScope(current, scope) || current.content !== holder?.content) {
        throw new Error("memory write decision: memory changed since the decision");
      }
      return { status: "unchanged", entry: current, decision: chosen, usage };
    }
    if (decision.action === "ADD") return add(chosen, decision.expiresAt);

    const retire = async (ids: readonly string[], supersededBy: string): Promise<MemoryRetireResult[]> => {
      const retired: MemoryRetireResult[] = [];
      for (const id of ids) {
        // Only a note that still holds what the model saw is retired; one edited meanwhile stays active.
        const seen = related.find((entry) => entry.id?.toLowerCase() === id);
        try {
          retired.push(await this.deps.store.retireMemoryById(id, scope,
            { reason: decision.reason, decidedBy: "memory-manager", supersededBy }, actor,
            seen ? { expectedContent: seen.content } : undefined));
        } catch (error) {
          // The primary write already landed; a note that could not be retired simply stays active.
          log.warn("memory retirement after %s failed: %s", decision.action, (error as Error).message);
        }
      }
      return retired;
    };

    if (decision.action === "DELETE") {
      // The candidate is stored first, so a failed retirement can leave a duplicate but never lose the new memory.
      const saved = await this.deps.store.saveMemory(candidate.title, candidate.content, options, actor, requestedIn, "create");
      const newId = saved.entry.id?.toLowerCase();
      if (!newId) throw new Error("memory write decision: a managed save returned no id");
      const retired = await retire(decision.ids.filter((id) => id !== newId), newId);
      return { status: "saved", saved, decision: chosen, retired, usage };
    }

    const [survivor = "", ...absorbed] = decision.action === "UPDATE" ? [decision.id] : decision.ids;
    const targetId = survivor;
    const shown = related.find((entry) => entry.id?.toLowerCase() === targetId);
    if (!shown) throw new Error("memory write decision: the rewrite target is not among the related memories");
    let saved: MemorySaveResult;
    try {
      saved = await this.deps.store.updateMemoryById(targetId, decision.title, decision.content, {
        ...scope,
        managed: { expectedContent: shown.content },
        source: options.source ?? "user",
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.capture ? { capture: options.capture } : {}),
        ...(decision.expiresAt ? { expiresAt: decision.expiresAt } : {}),
      }, actor, requestedIn);
    } catch (error) {
      // Do not recreate the reviewed memory after a deletion or rename. A
      // differently titled candidate can still stand on its own.
      if (candidate.title.trim() === shown.title) throw error;
      return add({ action: "ADD", reason: decision.reason, fallback: `apply-failed:${(error as Error).message.slice(0, 80)}` });
    }
    const retired = decision.action === "MERGE" ? await retire(absorbed, targetId) : [];
    return { status: "saved", saved, decision: chosen, retired, usage };
  }
}
