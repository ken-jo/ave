/** Route append-only activity through feature storage, never raw filesystem or fallback paths. */
import { openBoardLog, type BoardLogStorage } from "./storage.js";
import { parseJsonlLines } from "../lib/jsonl-record-file.js";

const ACTIVITY_FILE = "activity.jsonl";

export interface ActivityEvent {
  ts: string;
  kind:
    | "created"
    | "updated"
    | "completed"
    | "reopened"
    | "transitioned"
    | "deleted"
    | "run-planned"
    | "run-executed"
    | "run-denied"
    | "run-failed"
    | "run-needs-attention"
    | "run-cancelled";
  itemId?: number;
  runId?: string;
  stageId?: string;
  attempt?: number;
  title?: string;
  from?: string;
  to?: string;
}

export type ActivityStorage = BoardLogStorage;

/** Omitted event timestamps use now; the storage API requires read-modify-write. */
export async function appendActivity(
  storage: ActivityStorage,
  event: Omit<ActivityEvent, "ts"> & { ts?: string },
  isCurrent?: () => boolean,
): Promise<boolean> {
  const full: ActivityEvent = {
    ...event,
    ts: event.ts ?? new Date().toISOString(),
  };
  const line = JSON.stringify(full) + "\n";
  const log = await openBoardLog(storage, ACTIVITY_FILE);
  if (event.kind === "run-needs-attention" && [...activityEvents(log.text)].some(previous =>
    previous.kind === event.kind && previous.itemId === event.itemId && previous.runId === event.runId &&
    previous.stageId === event.stageId && previous.attempt === event.attempt)) return false;
  if (isCurrent?.() === false) return false;
  await log.append(line);
  return true;
}

function* activityEvents(text: string): Generator<ActivityEvent> {
  for (const line of parseJsonlLines(text)) {
    try {
      const parsed = JSON.parse(line) as ActivityEvent | null;
      if (parsed && typeof parsed === "object") yield parsed;
    } catch {
      // Readers ignore torn or malformed lines.
    }
  }
}

/** Keep file order and skip malformed or torn lines so partial writes cannot abort reports. */
export async function readActivity(
  storage: ActivityStorage,
  sinceIso?: string,
): Promise<ActivityEvent[]> {
  if (!(await storage.exists(ACTIVITY_FILE))) return [];
  const text = await storage.readText(ACTIVITY_FILE);
  if (sinceIso === undefined) return [...activityEvents(text)];
  const sinceMs = Date.parse(sinceIso);
  return [...activityEvents(text)].filter(event => !(Date.parse(event.ts) < sinceMs));
}
