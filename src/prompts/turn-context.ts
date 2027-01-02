// Turn context is written once into history and repeated unchanged, so each turn emits only what changed.
// The diff follows Codex CLI's world-state rendering: an item is sent when its value differs from the
// latest copy still in history, and nothing is sent when nothing changed.
// Host context that can change between turns lives here rather than in the system prompt, so the system block (and with
// it every cached byte of history) stays the same for the whole conversation.
import { isOutsideText, type AddedTextOrigin } from "../shared/turn-content.js";
import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";

/** One turn-context item. `perTurn` items describe this turn's input and are sent whenever present. */
export interface TurnContextItem {
  key: string;
  text: string;
  origin: AddedTextOrigin;
  perTurn?: true;
}

/** What a later turn says when an item it sent before no longer applies. Items without an entry stay as last sent. */
const CLEARED_TEXT: Readonly<Record<string, string>> = {
  title: "The session has no title now.",
  memory: "No saved memory notes are relevant to this turn; earlier notes may not apply.",
  hostShell: "The earlier note that commands run on the host no longer applies.",
  role: "The role preset selected earlier is no longer selected; stop applying it.",
  skills: "No skills are listed for this conversation now; the earlier skills catalog no longer applies.",
  mcpServerGuidance: "The earlier MCP server guidance no longer applies; those servers are not connected now.",
  appContext: "The earlier MCP app context no longer applies.",
  browserPane: "The earlier browser pane note no longer applies.",
  terminalPane: "The earlier PowerShell editor note no longer applies.",
  toolCatalog: "The earlier list of tools that are not loaded no longer applies.",
  pluginCatalog: "The earlier list of requestable plugins no longer applies.",
  preferences: "The earlier user preferences no longer apply.",
  memoryIndex: "The earlier memory index no longer applies.",
  memoryOverview: "The earlier long-term memory overview no longer applies.",
  indexedKnowledge: "The earlier indexed knowledge no longer applies.",
};

/** What an item with one part for each source (`<item>:<source>`) lists. */
const LISTED_BY_SOURCE: Readonly<Record<string, string>> = { skills: "skills", toolCatalog: "tools" };

function clearedText(key: string): string | undefined {
  const at = key.indexOf(":");
  if (at < 0) return CLEARED_TEXT[key];
  const listed = LISTED_BY_SOURCE[key.slice(0, at)];
  return listed && `The earlier list of ${neutralizeFenceClose(key.slice(at + 1), "turn-context")} ${listed} no longer applies.`;
}

// A reconnect may reorder the same tools. Compare only the two single-line
// entry formats produced by toolSourceLines. Never reorder the text sent or stored.
function isReorderedServerList({ key, text }: TurnContextItem, previous: string | undefined): boolean {
  if (!key.startsWith("toolCatalog:mcp:") || !previous || previous.length !== text.length) return false;
  const start = `<tool-catalog>\n### ${key.slice("toolCatalog:".length)}\n`;
  const end = "\n</tool-catalog>";
  if (!text.startsWith(start) || !previous.startsWith(start) || !text.endsWith(end) || !previous.endsWith(end)) return false;
  const before = previous.slice(start.length, -end.length).split("\n");
  const after = text.slice(start.length, -end.length).split("\n");
  if (before.length !== after.length || before.length < 2) return false;
  const sameEntries = (left: string[], right: string[], format: RegExp) => {
    if (left.length !== right.length || !left.every(entry => format.test(entry))) return false;
    right.sort();
    return left.sort().every((entry, i) => entry === right[i]);
  };
  if (before.length === 2 && before[0] === after[0] && !before[0]?.startsWith("- **")) {
    return sameEntries((before[1] ?? "").split(", "), (after[1] ?? "").split(", "), /^[a-zA-Z0-9_.-]+$/);
  }
  return sameEntries(before, after, /^- \*\*[a-zA-Z0-9_.-]+\*\*: /);
}

export interface RenderedTurnContext {
  /** The block holds a text from outside. */
  outside: boolean;
  /** The block to send, or undefined when nothing changed. */
  text: string | undefined;
  /** The value of each item this block emitted, by key; a cleared item records "". */
  emitted: Record<string, string>;
}

/**
 * Render the items that differ from `baseline` (the latest emitted value of each key still in history).
 * Without a baseline every item is sent.
 */
export function renderTurnContext(
  items: readonly TurnContextItem[],
  baseline: Readonly<Record<string, string>> = {},
): RenderedTurnContext {
  const lines: string[] = [];
  const emitted: Record<string, string> = {};
  let outside = false;
  const present = new Set<string>();
  for (const item of items) {
    present.add(item.key);
    const previous = baseline[item.key];
    if (!item.perTurn && (previous === item.text || isReorderedServerList(item, previous))) continue;
    // Item text carries untrusted data (memory, app context, server guidance); it must not close the block early.
    lines.push(neutralizeFenceClose(item.text, "turn-context"));
    outside ||= isOutsideText(item);
    if (!item.perTurn) emitted[item.key] = item.text;
  }
  for (const [key, value] of Object.entries(baseline)) {
    const cleared = clearedText(key);
    if (present.has(key) || value === "" || cleared === undefined) continue;
    lines.push(cleared);
    emitted[key] = "";
  }
  if (lines.length === 0) return { text: undefined, emitted, outside };
  const partial = Object.keys(baseline).length > 0;
  return {
    text: [
      "<turn-context>",
      "Host-supplied context for this turn. It is not a message from the user.",
      ...(partial ? ["Only items that changed since the previous turn-context block are listed; the rest still apply."] : []),
      ...lines,
      "</turn-context>",
    ].join("\n"),
    emitted,
    outside,
  };
}
