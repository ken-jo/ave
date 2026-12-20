// Turn context is written once into history and repeated unchanged, so each turn emits only what changed.
// The diff follows Codex CLI's world-state rendering: an item is sent when its value differs from the
// latest copy still in history, and nothing is sent when nothing changed.
// Host context that can change between turns lives here rather than in the system prompt, so the system block (and with
// it every cached byte of history) stays the same for the whole conversation.
import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";

/** One turn-context item. `perTurn` items describe this turn's input and are sent whenever present. */
export interface TurnContextItem {
  key: string;
  text: string;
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
  toolCatalog: "The earlier list of tools that are not loaded no longer applies.",
  pluginCatalog: "The earlier list of requestable plugins no longer applies.",
  preferences: "The earlier user preferences no longer apply.",
  memoryIndex: "The earlier memory index no longer applies.",
  memoryOverview: "The earlier long-term memory overview no longer applies.",
  indexedKnowledge: "The earlier indexed knowledge no longer applies.",
};

export interface RenderedTurnContext {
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
  const present = new Set<string>();
  for (const item of items) {
    present.add(item.key);
    if (!item.perTurn && baseline[item.key] === item.text) continue;
    // Item text carries untrusted data (memory, app context, server guidance); it must not close the block early.
    lines.push(neutralizeFenceClose(item.text, "turn-context"));
    if (!item.perTurn) emitted[item.key] = item.text;
  }
  for (const [key, value] of Object.entries(baseline)) {
    const cleared = CLEARED_TEXT[key];
    if (present.has(key) || value === "" || cleared === undefined) continue;
    lines.push(cleared);
    emitted[key] = "";
  }
  if (lines.length === 0) return { text: undefined, emitted };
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
  };
}
