import { BROWSER_TOOL, browserToolResultHeader } from "./browser-tools.js";
import type { GenericMessage } from "../engine/llm/types.js";
import { serializeHistoryMessage } from "./chat-history.js";
import { stagedEnvelopeCard } from "./staged-origins.js";
import { isRecord } from "./is-record.js";

const BROWSER_TOOLS: ReadonlySet<string> = new Set(Object.values(BROWSER_TOOL));

/** An address is display data. Retain only the candidate's source position and a tab
 * fingerprint in the directory. Run membership depends on the reading window. */
export function reportedTab(row: unknown) {
  if (!isRecord(row) || row.role !== "tool_result" || row.isError || typeof row.content !== "string"
    || typeof row.toolName !== "string" || !BROWSER_TOOLS.has(row.toolName)) return;
  const meta = isRecord(row.meta) ? row.meta : {};
  if (isRecord(meta.toolDisplay) && meta.toolDisplay.cancelled) return;
  const header = browserToolResultHeader(row.content);
  if (typeof header?.tabId !== "string" || typeof header.url !== "string") return;
  return { tab: header.tabId, resets: row.toolName === BROWSER_TOOL.tabNew };
}

export interface ToolLink {
  id: string;
  group: number;
  order: number;
  review: boolean;
  call: boolean;
}

export function startsTurn(row: Record<string, unknown>) {
  const meta = isRecord(row.meta) ? row.meta : {};
  return row.role === "user" && !meta.checkpointMeta && meta.reasoningNudge !== true
    && meta.hostInputKind !== "stop-hook-feedback";
}

/** Absolute message indices are the suffixes of restored group ids. A result can update a
 * group on a different page. Callers retain the ordered reverse postings for that join. */
export class TranscriptProjection {
  private fallback?: number;
  private nextOrder = 0;
  private adjacent = false;
  private readonly known = new Map<string, { group: number; order: number }>();
  private keyBytes = 0;
  private readonly reviewed = new Set<string>();
  constructor(public checkpointTime: number | undefined, public previousAnswer: boolean,
    private readonly lookup: (id: string) => { group?: number; order?: number; reviewed: boolean }) {}

  private remember(id: string, group: number, order: number) {
    if (!this.known.has(id)) this.keyBytes += id.length * 2 + 48;
    if (this.keyBytes > 16 * 1024 * 1024) throw new RangeError("Transcript tool reference budget exceeded");
    this.known.set(id, { group, order });
  }

  fold(row: Record<string, unknown>, index: number, post: (link: ToolLink) => void) {
    const result = this.foldSteps(row, index, post).next();
    if (!result.done) throw new Error("Unexpected pause in synchronous projection");
    return result.value;
  }

  *foldSteps(row: Record<string, unknown>, index: number, post: (link: ToolLink) => void,
    pause?: () => boolean) {
    const meta = isRecord(row.meta) ? row.meta : {};
    const start = startsTurn(row);
    let entries = 0;
    let answer = false;
    let imported = false;
    let group: number | undefined;
    let order = 0;
    const addGroup = () => {
      if (!this.adjacent) entries++;
      this.adjacent = true;
    };
    if (row.role === "tool_result" && typeof row.toolUseId === "string") {
      const id = row.toolUseId;
      const review = isRecord(meta.permissionReview)
        && ["reviewing", "auto_approved", "needs_approval", "failed"].includes(String(meta.permissionReview.status));
      const prior = this.known.has(id) && !review ? undefined : this.lookup(id);
      const existing = this.known.get(id) ?? prior;
      group = existing?.group;
      order = existing?.order ?? 0;
      if (group === undefined) {
        group = this.fallback ?? index;
        this.fallback = group;
        order = this.nextOrder++;
        this.remember(id, group, order);
        if (group === index) addGroup();
      }
      if (review && !this.reviewed.has(id) && !prior?.reviewed) {
        entries++;
        this.adjacent = false;
        this.reviewed.add(id);
      }
      post({ id, group, order, review, call: false });
    } else {
      this.fallback = undefined;
      this.nextOrder = 0;
      if (row.role === "user") {
        if (start) {
          entries++;
          const user = serializeHistoryMessage(row as unknown as GenericMessage, index);
          imported = !!user.importedTrigger || !!stagedEnvelopeCard(user.content);
        }
        else if (isRecord(meta.checkpointMeta) && meta.reasoningNudge !== true && meta.hostInputKind !== "stop-hook-feedback") {
          this.checkpointTime = typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt)
            ? meta.createdAt : Number.MAX_SAFE_INTEGER;
          entries += 1 + Number(typeof meta.checkpointMeta.contextTokensAfter === "number"
            && Number.isFinite(meta.checkpointMeta.contextTokensAfter) && meta.checkpointMeta.contextTokensAfter > 0);
        }
        if (entries) this.adjacent = false;
      } else {
        answer = (typeof row.content === "string" && !!row.content.trim())
          || (meta.interrupted === true && meta.interruptedBy === "host-exit");
        entries += Number(answer) + Number(!!row.thought);
        if (entries) this.adjacent = false;
        if (Array.isArray(row.toolCalls) && row.toolCalls.length) {
          addGroup();
          group = this.fallback = index;
          for (const call of row.toolCalls) {
            this.remember(call.id, index, this.nextOrder);
            post({ id: call.id, group: index, order: this.nextOrder++, call: true, review: false });
            if (pause?.()) yield;
          }
        }
        if (meta.turnSummary && (this.checkpointTime === undefined
          || (typeof meta.createdAt === "number" && meta.createdAt > this.checkpointTime))) {
          entries++;
          this.adjacent = false;
        }
      }
    }
    if (entries) this.previousAnswer = answer;
    return { entries, answer, start, group, order, steering: meta.steering === true,
      imported, checkpoint: !!meta.checkpointMeta };
  }
}
