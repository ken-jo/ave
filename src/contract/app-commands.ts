/**
 * App-control command table: the one source for the external app-control API.
 *
 * The external boundary is the COMMAND id, not the renderer IPC channel. One renderer channel can back
 * commands of different classes (`chat.sessionUpdate` backs both rename and archive), so the channel cannot
 * carry the classification. The CLI (`ave <domain> <verb>`), the SDK, the skill docs and the MCP tools are all
 * derived from this table; the dispatcher refuses any id that is not a row here.
 *
 * Classes:
 *   - `read`      runs without a card and changes nothing.
 *   - `write`     a reversible metadata change; runs without a card.
 *   - `approval`  a risky change; runs only after the user answers an in-app approval card.
 *   - `app-only`  refused with `change-in-app` and the place in Ave where the user does it.
 *
 * Pure data: no host imports, so every consumer (CLI, MCP, docs generator) can load it without booting Ave.
 */
import type { NativeContextMenuCommand } from "../shared/native-context-menu.js";

const APP_COMMAND_DOMAINS = ["conversation", "project", "settings", "permission", "plugin", "usage", "work", "routine", "message"] as const;
type AppCommandDomain = (typeof APP_COMMAND_DOMAINS)[number];

type AppCommandClass = "read" | "write" | "approval" | "app-only";

/** One declared argument. `rest` collects the remaining CLI words into one space-joined string. */
export interface AppCommandArg {
  readonly name: string;
  readonly type: "string" | "number" | "json";
  readonly required: boolean;
  readonly positional: boolean;
  readonly rest?: true;
  readonly summary: string;
}

export interface AppCommandSpec {
  /** `domain.verb`; equal to the native UI action id where one exists. */
  readonly id: string;
  readonly domain: AppCommandDomain;
  readonly verb: string;
  readonly class: AppCommandClass;
  readonly summary: string;
  readonly args: readonly AppCommandArg[];
  /** What `data` holds on success. */
  readonly output: string;
  /** For `app-only`: where in Ave the user makes the change. */
  readonly where?: string;
  /** The native UI action this command mirrors. */
  readonly uiAction?: NativeContextMenuCommand;
  /**
   * How long a caller should wait for the answer by default, in seconds, when the command outlives a quick round trip:
   * an approval card stays up for five minutes, and a sent message answers when its turn ends.
   */
  readonly waitSeconds?: number;
}

const id = (summary: string): AppCommandArg => ({ name: "id", type: "string", required: true, positional: true, summary });
const CONVERSATION_ID = "Conversation id (from `conversation list`).";
const root = (summary: string): AppCommandArg => ({ name: "root", type: "string", required: true, positional: true, summary });
const PROJECT_ROOT = "Project root path, as `project list` prints it.";

export const APP_COMMANDS = [
  // ── conversation ─────────────────────────────────────────────────────────
  {
    id: "conversation.list", domain: "conversation", verb: "list", class: "read",
    summary: "List conversations, newest first, with the active conversation id.",
    args: [
      { name: "limit", type: "number", required: false, positional: false, summary: "At most this many (default 20)." },
      { name: "before", type: "string", required: false, positional: false, summary: "Only conversations updated before this ISO time." },
      { name: "project", type: "string", required: false, positional: false, summary: "Only this project root." },
    ],
    output: "`{ current, sessions: [...] }` exactly as the sidebar list returns it.",
  },
  {
    id: "conversation.show", domain: "conversation", verb: "show", class: "read",
    summary: "Read one conversation's messages (text only).",
    args: [id(CONVERSATION_ID)],
    output: "`{ id, title?, messages: [{ role, text }] }`; tool payloads are omitted.",
  },
  {
    id: "conversation.send", domain: "conversation", verb: "send", class: "write", waitSeconds: 1800,
    summary: "Send a message to the active conversation and wait for the turn.",
    args: [{ name: "text", type: "string", required: true, positional: true, rest: true, summary: "The message text." }],
    output: "The finished turn result, or `{ error: \"streaming-active\" }` while another turn runs.",
  },
  {
    id: "conversation.rename", domain: "conversation", verb: "rename", class: "write", uiAction: "conversation.rename",
    summary: "Rename a conversation.",
    args: [id(CONVERSATION_ID), { name: "title", type: "string", required: true, positional: true, rest: true, summary: "The new title." }],
    output: "`{ id, title }`",
  },
  {
    id: "conversation.mark-read", domain: "conversation", verb: "mark-read", class: "write", uiAction: "conversation.mark-read",
    summary: "Mark a conversation read.", args: [id(CONVERSATION_ID)], output: "`{ id, unread: false }`",
  },
  {
    id: "conversation.mark-unread", domain: "conversation", verb: "mark-unread", class: "write", uiAction: "conversation.mark-unread",
    summary: "Mark a conversation unread.", args: [id(CONVERSATION_ID)], output: "`{ id, unread: true }`",
  },
  {
    id: "conversation.pin", domain: "conversation", verb: "pin", class: "write", uiAction: "conversation.pin",
    summary: "Pin a conversation to the top of the sidebar.", args: [id(CONVERSATION_ID)], output: "`{ id, pinned: true }`",
  },
  {
    id: "conversation.unpin", domain: "conversation", verb: "unpin", class: "write", uiAction: "conversation.unpin",
    summary: "Unpin a conversation.", args: [id(CONVERSATION_ID)], output: "`{ id, pinned: false }`",
  },
  {
    id: "conversation.unarchive", domain: "conversation", verb: "unarchive", class: "write", uiAction: "conversation.unarchive",
    summary: "Restore an archived conversation.", args: [id(CONVERSATION_ID)], output: "`{ id, archived: false }`",
  },
  ...([
    ["open", "conversation.open", "Open it from the sidebar in Ave."],
    ["open-split", "conversation.open-split", "Use Open in split from the conversation menu in Ave."],
    ["copy", "conversation.copy", "Use Copy from the conversation menu in Ave; `conversation show` returns the text."],
    ["share", "conversation.share", "Use Share (export) from the conversation menu in Ave; `conversation show` returns the text."],
    ["import", "conversation.import", "Use Import from the sidebar toolbar in Ave."],
    ["select-for-delete", "conversation.select-for-delete", "Select conversations in the Ave sidebar."],
  ] as const).map(([verb, uiAction, where]) => ({
    id: `conversation.${verb}`, domain: "conversation" as const, verb, class: "app-only" as const, uiAction,
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.", where,
  })),
  ...([
    ["edit", "message.edit", "Edit the message in the Ave conversation; resending needs your keyboard."],
    ["fork", "message.fork", "Use Fork on the message in Ave."],
    ["returnHere", "message.returnHere", "Use Return here on the message in Ave; it discards later history."],
  ] as const).map(([verb, uiAction, where]) => ({
    id: `message.${verb}`, domain: "message" as const, verb, class: "app-only" as const, uiAction,
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.", where,
  })),

  // ── project ──────────────────────────────────────────────────────────────
  {
    id: "project.list", domain: "project", verb: "list", class: "read",
    summary: "List project roots with their label, pin and archive state.",
    args: [],
    output: "`{ defaultRoot, projects: [{ root, isDefault, label?, pinned, archived }] }`",
  },
  {
    id: "project.pin", domain: "project", verb: "pin", class: "write", uiAction: "project.pin",
    summary: "Pin a project in the sidebar.", args: [root(PROJECT_ROOT)], output: "`{ root, pinned: true }`",
  },
  {
    id: "project.unpin", domain: "project", verb: "unpin", class: "write", uiAction: "project.unpin",
    summary: "Unpin a project.", args: [root(PROJECT_ROOT)], output: "`{ root, pinned: false }`",
  },
  {
    id: "project.edit", domain: "project", verb: "edit", class: "write", uiAction: "project.edit",
    summary: "Set a project's display label; an empty label clears it.",
    args: [root(PROJECT_ROOT), { name: "label", type: "string", required: true, positional: true, rest: true, summary: "The label." }],
    output: "`{ root, label }`",
  },
  {
    id: "project.unarchive", domain: "project", verb: "unarchive", class: "write", uiAction: "project.unarchive",
    summary: "Restore an archived project.", args: [root(PROJECT_ROOT)], output: "`{ root, archived: false }`",
  },
  ...([
    ["add", "project.add", "Use Add project in Ave. Adding a folder widens what Ave may read, so only you can do it."],
    ["reveal", "project.reveal", "Use Reveal in Finder / Explorer from the project menu in Ave."],
    ["new-chat", "project.new-chat", "Use New chat from the project menu in Ave."],
  ] as const).map(([verb, uiAction, where]) => ({
    id: `project.${verb}`, domain: "project" as const, verb, class: "app-only" as const, uiAction,
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.", where,
  })),

  // ── settings ─────────────────────────────────────────────────────────────
  // ── permission ───────────────────────────────────────────────────────────
  {
    id: "permission.mode", domain: "permission", verb: "mode", class: "read",
    summary: "Show the current permission mode.", args: [], output: "`{ mode }`",
  },
  {
    id: "permission.set-mode", domain: "permission", verb: "set-mode", class: "approval", waitSeconds: 330,
    summary: "Change the permission mode. Ave asks the user with a card; Allow mode cannot be chosen from outside.",
    args: [{ name: "mode", type: "string", required: true, positional: true, summary: "The mode to switch to." }],
    output: "The applied mode.",
  },

  // ── plugin ───────────────────────────────────────────────────────────────
  {
    id: "plugin.list", domain: "plugin", verb: "list", class: "read",
    summary: "List installed plugins.", args: [], output: "The installed plugin cards.",
  },
  {
    id: "plugin.enable", domain: "plugin", verb: "enable", class: "app-only",
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.",
    where: "Enable it in Settings › Plugins in Ave; enabling asks you to approve what the plugin may do.",
  },
  {
    id: "plugin.skills", domain: "plugin", verb: "skills", class: "read",
    summary: "List the skills Ave's own agent can load in the active project.", args: [],
    output: "`{ skills: [{ name, description, source }] }`; `source` is `ave`, `plugin:<id>` or `mcp:<server>`.",
  },

  // ── usage ────────────────────────────────────────────────────────────────
  {
    id: "usage.summary", domain: "usage", verb: "summary", class: "read",
    summary: "Token and cost usage over the last days.",
    args: [{ name: "days", type: "number", required: false, positional: false, summary: "Days to cover." }],
    output: "The usage summary.",
  },
  {
    id: "usage.range", domain: "usage", verb: "range", class: "read",
    summary: "Token and cost usage between two dates.",
    args: [
      { name: "from", type: "string", required: true, positional: true, summary: "First day, YYYY-MM-DD." },
      { name: "to", type: "string", required: true, positional: true, summary: "Last day, YYYY-MM-DD." },
    ],
    output: "The usage totals for the range.",
  },

  // ── work board and routines: the board authorizes reads per owning window ─
  {
    id: "work.list", domain: "work", verb: "list", class: "app-only",
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.",
    where: "Open the Work board in Ave. Board reads are authorized per owning window, and plan, stage and run decisions are yours alone.",
  },
  {
    id: "routine.list", domain: "routine", verb: "list", class: "app-only",
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.",
    where: "Open Routines in Ave. Schedules are your decisions and are changed only there.",
  },
] as const satisfies readonly AppCommandSpec[];

const BY_ID: ReadonlyMap<string, AppCommandSpec> = new Map(APP_COMMANDS.map((spec) => [spec.id, spec]));

/** The row for `commandId`, or undefined when the API does not know it (fail-closed). */
export function findAppCommand(commandId: string): AppCommandSpec | undefined {
  return BY_ID.get(commandId);
}

/** The MCP tool name: the id with `.` and `-` replaced by `_` (tool names match `^[a-zA-Z_][a-zA-Z0-9_]*$`). */
export function appCommandToolName(commandId: string): string {
  return commandId.replace(/[.-]/g, "_");
}

/** The ids of approval-card commands, derived from the table. */
export const APPROVAL_COMMANDS: readonly string[] = APP_COMMANDS.filter((spec) => spec.class === "approval").map((spec) => spec.id);

/** Refusal for an `app-only` command; carries `where`. */
export const APP_COMMAND_CHANGE_IN_APP = "change-in-app";
/** Refusal for an id that is not a row of the table. */
export const APP_COMMAND_UNKNOWN = "command-unknown";
/** Refusal for arguments that do not match the row. */
export const APP_COMMAND_INVALID_ARGS = "invalid-args";

/** Caller attribution: the caller's own claim, shown to the user and audited. Never an authority input. */
export interface AppCommandCaller {
  agent?: string;
  title?: string;
  via?: "cli" | "mcp" | "sdk";
}

const CALLER_VIA = new Set(["cli", "mcp", "sdk"]);

function claimText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  // Strip control and bidi characters so a claim cannot reshape the card it appears on.
  const text = Array.from(value, (char) => (isUnsafeDisplayChar(char.codePointAt(0) ?? 0) ? " " : char)).join("").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** C0/C1 controls, zero-width and direction marks, line/paragraph separators and bidi embeddings/isolates. */
function isUnsafeDisplayChar(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/** Normalize an untrusted caller claim; returns undefined when nothing usable remains. */
export function sanitizeAppCommandCaller(raw: unknown): AppCommandCaller | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const agent = claimText(body.agent, 40);
  const title = claimText(body.title, 120);
  const via = typeof body.via === "string" && CALLER_VIA.has(body.via) ? body.via as AppCommandCaller["via"] : undefined;
  if (!agent && !title && !via) return undefined;
  return { ...(agent ? { agent } : {}), ...(title ? { title } : {}), ...(via ? { via } : {}) };
}
