import { closeSync, fstatSync, openSync } from "node:fs";
import { t } from "../i18n/index.js";
import { transcriptConversationTitle, unwrapStagedText } from "../shared/conversation-title.js";
import { readExactly } from "./session-jsonl.js";
import { isScheduleRunRecord } from "./session-scan.js";
import { orderToolResultRows } from "./session-turn-journal.js";

const SMALLEST_WINDOW = 2 * 1024;
const WINDOWS = [1, 4, 16, 64].map((times) => times * SMALLEST_WINDOW);
/** A window is at most this part of the file, so ends that settle nothing add little to the full read. */
const WINDOW_SHARE = 8;
export const MIN_LIST_ROWS_BYTES = WINDOW_SHARE * SMALLEST_WINDOW;
const LF = 10;

type Row = Record<string, unknown>;
const isRecord = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

/** The words a row can lend to a list preview; undefined for rows that never do. Host resume instructions and
 * host-injected rows do not describe the user's request. */
export function previewText(message: unknown): string | undefined {
  const { content, meta } = (message ?? {}) as Row;
  if (typeof content !== "string" || content.trim().length === 0) return undefined;
  if (isRecord(meta) && (meta.resumesInterruptedTurn === true || meta.hostInjectionId !== undefined)) return undefined;
  return unwrapStagedText(content, t, "body").replace(/\s+/g, " ").trim();
}

function parseRow(line: string): unknown {
  try {
    const row: unknown = JSON.parse(line);
    return isScheduleRunRecord(row) ? undefined : row;
  } catch {
    // The full read skips the same line and reports it.
    return undefined;
  }
}

/** The first user message with words of its own names the conversation, whatever follows it. */
function namingRow(head: Buffer): unknown {
  for (let start = 0, end = head.indexOf(LF); end >= 0; start = end + 1, end = head.indexOf(LF, start)) {
    const row = parseRow(head.toString("utf8", start, end));
    if (isRecord(row) && row.role === "user" && transcriptConversationTitle([row], t)) return row;
  }
  return undefined;
}

/** The row the preview comes from, or undefined when these rows do not settle it. */
function previewRow(tail: Buffer, present: (row: unknown) => unknown): unknown {
  let group: unknown[] = [];
  for (let end = tail.length; end > 0;) {
    const cut = tail.lastIndexOf(LF, end - 1);
    if (cut < 0) return undefined;
    const row = parseRow(tail.toString("utf8", cut + 1, end));
    end = cut;
    if (row === undefined) continue;
    group.unshift(row);
    // Results are ordered within their call's group, so a group counts once its start is known.
    if (isRecord(row) && row.role === "tool_result") continue;
    for (const shown of orderToolResultRows(group).map(present).toReversed()) {
      const text = previewText(shown);
      // Without words in the last row, the full read falls back to an earlier user message.
      if (text !== undefined) return text ? shown : undefined;
    }
    group = [];
  }
  return undefined;
}

/** The two rows of a transcript that give the same title and preview as all of it, or null when only a full read can tell. */
export function readListRows(path: string, present: (row: unknown) => unknown): unknown[] | null {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const read = (bytes: number, offset: number) => {
      const buffer = Buffer.allocUnsafe(bytes);
      readExactly(fd, buffer, bytes, offset);
      return buffer;
    };
    const windows = WINDOWS.filter((bytes) => bytes * WINDOW_SHARE <= size);
    let first: unknown;
    for (const bytes of windows) {
      const head = read(bytes, 0);
      first = namingRow(head);
      // Only a first row longer than the window is worth a longer one.
      if (first !== undefined || head.includes(LF)) break;
    }
    if (first === undefined) return null;
    for (const bytes of windows) {
      const last = previewRow(read(bytes, size - bytes), present);
      if (last !== undefined) return [first, last];
    }
    return null;
  } finally {
    closeSync(fd);
  }
}
