import type { ToolResult } from "./executor-contract.js";

interface PreparedToolResultCommit {
  readonly suffix?: string;
  readonly requiresFullContent?: true;
  acknowledge(): void;
}

type PrepareToolResultCommit = () => PreparedToolResultCommit | undefined;

// Host-only state never travels in tool payloads, IPC, or serialized history.
const pendingCommits = new WeakMap<object, PrepareToolResultCommit[]>();

export function stageToolResultCommit(result: object, prepare: PrepareToolResultCommit): void {
  const pending = pendingCommits.get(result);
  if (pending) pending.push(prepare);
  else pendingCommits.set(result, [prepare]);
}

export function carryToolResultCommits<T extends object>(from: object, to: T): T {
  for (const prepare of pendingCommits.get(from) ?? []) stageToolResultCommit(to, prepare);
  return to;
}

export function commitToolResult(result: ToolResult, append: (content: string) => boolean): void {
  const prepared = pendingCommits.get(result)?.flatMap((prepare) => {
    const effect = prepare();
    return effect ? [effect] : [];
  }) ?? [];
  const fullContent = append(result.content + prepared.map((effect) => effect.suffix ?? "").join(""));
  for (const effect of prepared) {
    if (fullContent || !effect.requiresFullContent) effect.acknowledge();
  }
  pendingCommits.delete(result);
}
