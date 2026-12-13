import { trimOversizedToolResult } from "../shared/tool-result-trim.js";
import type { ToolResult } from "./executor-contract.js";

interface PreparedToolResultCommit {
  readonly suffix?: string;
  acknowledge(): void;
}

type PrepareToolResultCommit = () => PreparedToolResultCommit | undefined;
type AcknowledgeObservation = () => void;

// Host-only state never travels in tool payloads, IPC, or serialized history.
const pendingCommits = new WeakMap<object, PrepareToolResultCommit[]>();
const observations = new WeakMap<object, { body: string; sessionId: string; acknowledge: AcknowledgeObservation }>();
const recoverableObservations = new WeakMap<object, { sessionId: string; deliver(start: number, end: number): void }>();

export function stageToolResultCommit(result: object, prepare: PrepareToolResultCommit): void {
  const pending = pendingCommits.get(result);
  if (pending) pending.push(prepare);
  else pendingCommits.set(result, [prepare]);
}

export function stageToolResultObservation(result: object, body: string, sessionId: string, acknowledge: AcknowledgeObservation): void {
  observations.set(result, { body, sessionId, acknowledge });
}

export function carryToolResultCommits<T extends object>(from: object, to: T): T {
  for (const prepare of pendingCommits.get(from) ?? []) stageToolResultCommit(to, prepare);
  const observation = observations.get(from);
  if (observation) observations.set(to, observation);
  return to;
}

export function stageToolResultChunkDelivery(result: { output: string }, source: object, sessionId: string | undefined, start: number, end: number): void {
  const recovery = recoverableObservations.get(source);
  if (recovery && recovery.sessionId === sessionId) {
    stageToolResultObservation(result, result.output, sessionId, () => recovery.deliver(start, end));
  }
}

export function commitToolResult(
  result: ToolResult,
  append: (content: string) => { row: object; fullContent: boolean },
): void {
  const prepared = pendingCommits.get(result)?.flatMap((prepare) => {
    const effect = prepare();
    return effect ? [effect] : [];
  }) ?? [];
  const suffix = prepared.map((effect) => effect.suffix ?? "").join("");
  const observation = observations.get(result);
  let content = result.content + suffix;
  let bodyStart = 0;
  if ((suffix || observation?.body) && trimOversizedToolResult(content).truncated) {
    // Preserve the observation when supplemental diagnostics would exceed the wire budget.
    const body = observation && result.content.startsWith(observation.body) ? observation.body : result.content;
    content = body + suffix;
    if (suffix && trimOversizedToolResult(content).truncated) {
      // An oversized result's wire stub previews the beginning of the retained row.
      const notice = `${suffix.trimStart()}\n\n`;
      content = notice + body;
      bodyStart = notice.length;
    }
  }
  const { row, fullContent } = append(content);
  for (const effect of prepared) effect.acknowledge();
  if (observation && content.startsWith(observation.body, bodyStart)) {
    if (fullContent) observation.acknowledge();
    else {
      // Credit a gap-free read from offset zero. Searches can contribute when
      // their returned window overlaps the prefix already delivered.
      const bodyEnd = bodyStart + observation.body.length;
      let deliveredEnd = bodyStart;
      recoverableObservations.set(row, {
        sessionId: observation.sessionId,
        deliver(start, end) {
          if (start > deliveredEnd || end <= deliveredEnd) return;
          deliveredEnd = end;
          if (deliveredEnd < bodyEnd) return;
          recoverableObservations.delete(row);
          observation.acknowledge();
        },
      });
    }
  }
  observations.delete(result);
  pendingCommits.delete(result);
}
