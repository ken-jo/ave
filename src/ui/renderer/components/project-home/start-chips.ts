// The project home's recommended starting prompts: each one comes from something on the home that is real right now, with the
// reason it is offered. No model is asked; nothing on the home means no chips. The order is fixed, so the same state always
// offers the same chips.
import { awayHasNews, type AwaySummary } from "./away-summary.js";

export const START_CHIP_LIMIT = 4;

export type StartChip =
  /** The routine whose latest fires broke the most times in a row. */
  | { kind: "routine-failing"; routineId: string; title: string; streak: number }
  /** What waits in the 확인 필요 stack: the stack's own count, and when the oldest of them arrived when any says. */
  | { kind: "approvals"; count: number; oldestArrivedAt: string | null }
  /** What happened while the user was away. */
  | { kind: "away"; summary: AwaySummary }
  /** The latest chat in the project. */
  | { kind: "latest-chat"; sessionId: string; title: string; modifiedAt: string };

export function startChipKey(chip: StartChip): string {
  switch (chip.kind) {
    case "routine-failing": return `routine-failing:${chip.routineId}`;
    case "approvals": return "approvals";
    case "away": return "away";
    case "latest-chat": return `latest-chat:${chip.sessionId}`;
  }
}

/**
 * At most four chips, in this order: a routine that keeps failing (the longest run of failures; ties by title, then id), what
 * waits for the user's decision, what happened while away, then the latest chat. Each is offered only when its source holds
 * something: a failure streak of at least one, a count above zero, an away span with anything in it, a chat.
 */
export function rankStartChips(input: {
  routines: readonly { id: string; title: string; failedStreak: number }[];
  approvals: { count: number; oldestArrivedAt: string | null } | null;
  away: AwaySummary | null;
  latestChat: { id: string; title: string; modifiedAt: string } | undefined;
}): StartChip[] {
  const chips: StartChip[] = [];
  const failing = input.routines
    .filter((routine) => routine.failedStreak > 0)
    .sort((a, b) => b.failedStreak - a.failedStreak || a.title.localeCompare(b.title) || a.id.localeCompare(b.id))[0];
  if (failing) chips.push({ kind: "routine-failing", routineId: failing.id, title: failing.title, streak: failing.failedStreak });
  if (input.approvals && input.approvals.count > 0) {
    chips.push({ kind: "approvals", count: input.approvals.count, oldestArrivedAt: input.approvals.oldestArrivedAt });
  }
  if (input.away && awayHasNews(input.away)) chips.push({ kind: "away", summary: input.away });
  if (input.latestChat) {
    chips.push({ kind: "latest-chat", sessionId: input.latestChat.id, title: input.latestChat.title, modifiedAt: input.latestChat.modifiedAt });
  }
  return chips.slice(0, START_CHIP_LIMIT);
}
