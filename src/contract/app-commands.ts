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
 *   - `send`      sends a message, which starts an ordinary agent turn; runs without a card, and every tool call in that
 *                 turn is decided by the permission tree as usual. Not reversible, and not metadata.
 *   - `approval`  a risky change; runs only after the user answers an in-app approval card.
 *   - `app-only`  refused with `change-in-app` and the place in Ave where the user does it.
 *
 * Pure data: no host imports, so every consumer (CLI, MCP, docs generator) can load it without booting Ave.
 */
import { DARK_SCHEME_IDS, isAppearanceMode, isDarkSchemeId, isLightSchemeId, LIGHT_SCHEME_IDS } from "../shared/appearance-settings.js";
import { isZoomLevel, MAX_ZOOM_LEVEL, MIN_ZOOM_LEVEL } from "../shared/app-zoom.js";
import { isLocale, SUPPORTED_LOCALES } from "../i18n/locale.js";
import type { NativeContextMenuCommand } from "../shared/native-context-menu.js";
import { isProcessingDisplayLevel, PROCESSING_DISPLAY_LEVELS } from "../shared/processing-display-level.js";

const APP_COMMAND_DOMAINS = ["conversation", "project", "settings", "permission", "plugin", "usage", "work", "routine", "message"] as const;
type AppCommandDomain = (typeof APP_COMMAND_DOMAINS)[number];

type AppCommandClass = "read" | "write" | "send" | "approval" | "app-only";

/**
 * One declared argument. `rest` collects the remaining CLI words: into one space-joined string, or into a list for
 * `strings`. A `boolean` argument is a CLI flag that takes no value.
 */
export interface AppCommandArg {
  readonly name: string;
  readonly type: "string" | "strings" | "number" | "boolean" | "json";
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

/** At most this many conversations in one delete: every one of them is named on the card. */
export const MAX_DELETE_CONVERSATIONS = 50;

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
    id: "conversation.send", domain: "conversation", verb: "send", class: "send", waitSeconds: 1800,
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
  {
    id: "conversation.archive", domain: "conversation", verb: "archive", class: "approval", uiAction: "conversation.archive", waitSeconds: 330,
    summary: "Archive a conversation. Ave asks the user with a card naming it.", args: [id(CONVERSATION_ID)],
    output: "`{ id, archived: true, decisionId }`",
  },
  {
    id: "conversation.delete", domain: "conversation", verb: "delete", class: "approval", uiAction: "conversation.delete", waitSeconds: 330,
    summary: "Delete conversations for good. Ave asks the user with one card naming every one of them.",
    args: [
      { name: "with-schedules", type: "boolean", required: false, positional: false, summary: "Also delete the schedules linked to them (kept by default)." },
      { name: "ids", type: "strings", required: true, positional: true, rest: true, summary: `1 to ${MAX_DELETE_CONVERSATIONS} distinct conversation ids (from \`conversation list\`).` },
    ],
    output: "`{ results: [{ id, ok, error? }], decisionId }`",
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
    summary: "Pin a project in the sidebar (at most 200 pins).", args: [root(PROJECT_ROOT)], output: "`{ root, pinned }` as stored.",
  },
  {
    id: "project.unpin", domain: "project", verb: "unpin", class: "write", uiAction: "project.unpin",
    summary: "Unpin a project.", args: [root(PROJECT_ROOT)], output: "`{ root, pinned: false }`",
  },
  {
    id: "project.edit", domain: "project", verb: "edit", class: "write", uiAction: "project.edit",
    summary: "Set a project's display label; an empty label clears it.",
    args: [root(PROJECT_ROOT), { name: "label", type: "string", required: true, positional: true, rest: true, summary: "The label, at most 60 characters." }],
    output: "`{ root, label }` as stored.",
  },
  {
    id: "project.unarchive", domain: "project", verb: "unarchive", class: "write", uiAction: "project.unarchive",
    summary: "Restore an archived project.", args: [root(PROJECT_ROOT)], output: "`{ root, archived: false }`",
  },
  {
    id: "project.archive", domain: "project", verb: "archive", class: "approval", uiAction: "project.archive", waitSeconds: 330,
    summary: "Archive a project. Ave asks the user with a card naming it.", args: [root(PROJECT_ROOT)],
    output: "`{ root, archived: true, decisionId }`",
  },
  {
    id: "project.remove", domain: "project", verb: "remove", class: "approval", uiAction: "project.remove", waitSeconds: 330,
    summary: "Remove a project from Ave (not the default one); files on disk stay. Ave asks the user with a card saying what it ends.",
    args: [root(PROJECT_ROOT)],
    output: "`{ root, removed: true, ended: { streamingSessions, pathGrants, routines, detachableSessions }, decisionId }`",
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
  {
    id: "settings.keys", domain: "settings", verb: "keys", class: "read",
    summary: "List the settings keys this API can read, and the ones it can change.",
    args: [],
    output: "`{ readable: string[], writable: string[] }`",
  },
  {
    id: "settings.get", domain: "settings", verb: "get", class: "read",
    summary: "Read one readable setting, or all of them.",
    args: [{ name: "key", type: "string", required: false, positional: true, summary: "A key from `settings keys`." }],
    output: "`{ settings: { <key>: value } }`",
  },
  {
    id: "settings.set", domain: "settings", verb: "set", class: "write",
    summary: "Change one writable setting. Every other setting (security, permissions, credentials, MCP, plugins, memory) is refused, and so is every change on the headless host, which has no Settings pipeline (`unavailable`).",
    args: [
      { name: "key", type: "string", required: true, positional: true, summary: "A writable key from `settings keys`." },
      { name: "value", type: "json", required: true, positional: true, summary: "The new value: JSON (`true`, `3`, `\"dark\"`); on the command line, text that is not JSON is taken as a string (`dark`)." },
    ],
    output: "`{ key, value }` as stored.",
  },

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
    id: "plugin.disable", domain: "plugin", verb: "disable", class: "approval", waitSeconds: 330,
    summary: "Turn off an installed plugin. Ave asks the user with a card naming it.",
    args: [{ name: "id", type: "string", required: true, positional: true, summary: "Plugin id (from `plugin list`)." }],
    output: "`{ id, enabled: false, decisionId }`",
  },
  {
    id: "plugin.uninstall", domain: "plugin", verb: "uninstall", class: "approval", waitSeconds: 330,
    summary: "Uninstall a plugin and remove its data. Ave asks the user with a card naming it.",
    args: [{ name: "id", type: "string", required: true, positional: true, summary: "Plugin id (from `plugin list`)." }],
    output: "`{ id, uninstalled: true, decisionId }`",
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
    where: "Not available from outside in this version: board reads are authorized per owning window. Open the Work board in Ave; plan, stage and run decisions are yours alone.",
  },
  {
    id: "routine.list", domain: "routine", verb: "list", class: "app-only",
    summary: "Not available through the API.", args: [], output: "Refused with `change-in-app`.",
    where: "Not available from outside in this version. Open Routines in Ave; schedules are your decisions and are changed only there.",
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

/**
 * Caller attribution: the caller's own unverified claim of who it is and what the request is for, shown to the user as
 * quoted data and audited. Never an authority input, never provenance.
 */
export interface AppCommandCaller {
  claimedAgent?: string;
  claimedTitle?: string;
  via?: "cli" | "mcp" | "sdk";
}

const CALLER_VIA = new Set(["cli", "mcp", "sdk"]);

/** Typographic quotation marks: a claim shown inside quotes could use them to look as if its quotation had ended. */
const QUOTE_LIKE = new Set(["\u201c", "\u201d", "\u201e", "\u201f", "\u00ab", "\u00bb", "\u2039", "\u203a", "\uff02", "\u2018", "\u2019", "\u201a", "\u201b"]);

/**
 * One line of untrusted text for a card, or undefined when nothing usable remains: control and bidi characters are stripped
 * so the text cannot reshape the card it appears on, typographic quotes are flattened, and the length is capped.
 */
export function sanitizeDisplayText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = Array.from(value, (char) => (isUnsafeDisplayChar(char.codePointAt(0) ?? 0) ? " " : QUOTE_LIKE.has(char) ? "'" : char))
    .join("").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Unicode format characters (Cf): invisible marks such as U+00AD, U+061C, U+180E, U+200B–U+200F, U+2060–U+2064, U+FEFF and the bidi embeddings and isolates. */
const FORMAT_CHAR = /\p{Cf}/u;

/** C0/C1 controls, line/paragraph separators, and every format character: none may hide or reorder text on a card. */
function isUnsafeDisplayChar(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
    || FORMAT_CHAR.test(String.fromCodePoint(code));
}

/** Normalize an untrusted caller claim; returns undefined when nothing usable remains. */
export function sanitizeAppCommandCaller(raw: unknown): AppCommandCaller | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const agent = sanitizeDisplayText(body.claimedAgent, 40);
  const title = sanitizeDisplayText(body.claimedTitle, 120);
  const via = typeof body.via === "string" && CALLER_VIA.has(body.via) ? body.via as AppCommandCaller["via"] : undefined;
  if (!agent && !title && !via) return undefined;
  return { ...(agent ? { claimedAgent: agent } : {}), ...(title ? { claimedTitle: title } : {}), ...(via ? { via } : {}) };
}

// ── settings keys ──────────────────────────────────────────────────────────

/**
 * One setting the API may read, and maybe change. A leaf path, never a section: the host builds the patch from (key, value),
 * so a caller can never send an object that carries a sibling field. A key is writable only when changing it cannot widen
 * what Ave may do; everything else, and every key not listed, stays in Ave's Settings.
 */
export interface AppSettingKey {
  readonly key: string;
  readonly section: "appearance" | "chat" | "features" | "llm";
  readonly field: string;
  readonly summary: string;
  /** Allowed values, for help text. */
  readonly values: string;
  /** Present only on writable keys. */
  readonly valid?: (value: unknown) => boolean;
  /** Where in Ave the user changes it: the reply for a read-only key, or for a conditional key whose condition fails. */
  readonly where?: string;
  /**
   * A writable key that is writable only while its condition holds. `reviewer-pinned`: the chat model also runs the permission
   * reviewer unless a separate reviewer model is selected, so the write is accepted only while one is, and only when it leaves
   * that reviewer's model and route exactly as they were.
   */
  readonly condition?: { readonly kind: "reviewer-pinned"; readonly summary: string };
}

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const oneOf = (values: readonly string[]) => values.map((value) => `\`${value}\``).join(", ");

export const APP_SETTING_KEYS: readonly AppSettingKey[] = [
  { key: "appearance.mode", section: "appearance", field: "mode", summary: "Light, dark, or follow the system.", values: oneOf(["system", "light", "dark"]), valid: isAppearanceMode },
  { key: "appearance.darkScheme", section: "appearance", field: "darkScheme", summary: "Colour scheme in dark mode.", values: oneOf(DARK_SCHEME_IDS), valid: isDarkSchemeId },
  { key: "appearance.lightScheme", section: "appearance", field: "lightScheme", summary: "Colour scheme in light mode.", values: oneOf(LIGHT_SCHEME_IDS), valid: isLightSchemeId },
  { key: "appearance.language", section: "appearance", field: "language", summary: "Interface language.", values: oneOf(SUPPORTED_LOCALES), valid: isLocale },
  { key: "appearance.zoomLevel", section: "appearance", field: "zoomLevel", summary: "Interface zoom step.", values: `an integer from ${MIN_ZOOM_LEVEL} to ${MAX_ZOOM_LEVEL}`, valid: isZoomLevel },
  { key: "chat.processingDisplayLevel", section: "chat", field: "processingDisplayLevel", summary: "How much of a turn's work the conversation shows.", values: oneOf(PROCESSING_DISPLAY_LEVELS), valid: isProcessingDisplayLevel },
  { key: "chat.busyEnterMode", section: "chat", field: "busyEnterMode", summary: "What Enter does while a turn runs: steer it, or queue the message.", values: oneOf(["steer", "queue"]), valid: (value) => value === "steer" || value === "queue" },
  { key: "chat.autoCompact", section: "chat", field: "autoCompact", summary: "Compact long conversations automatically.", values: "`true` or `false`", valid: isBoolean },
  // Turning it off discards the unreviewed evidence and the attended review authority, and turning it back on does not
  // restore them: not a reversible change, so it is made only in Ave.
  { key: "features.automaticSkillMemory", section: "features", field: "automaticSkillMemory", summary: "Improve skill memory automatically from your own input.", values: "`true` or `false`", where: "Change it in Settings › Chat in Ave; turning it off discards evidence not yet reviewed." },
  // Turning it on starts background model calls that send memories to the configured provider and cost money.
  { key: "features.idleMemoryConsolidation", section: "features", field: "idleMemoryConsolidation", summary: "Tidy memory while Ave is idle.", values: "`true` or `false`", where: "Change it in Settings › Chat in Ave; it runs background model calls with your memories." },
  // Choosing a provider also chooses which credential and route the chat uses, and whether that provider is connected is known
  // only to Settings › Models: readable here, changed only there.
  { key: "llm.provider", section: "llm", field: "provider", summary: "The provider the chat uses.", values: "a provider id", where: "Change it in Settings › Models in Ave." },
  {
    key: "llm.model", section: "llm", field: "model", summary: "The model the chat uses on its current provider.",
    values: "a model Settings › Models offers for the current provider", valid: (value) => typeof value === "string" && value.trim() === value && value !== "",
    where: "Change it in Settings › Models in Ave.",
    condition: {
      kind: "reviewer-pinned",
      summary: "Only while a separate permission reviewer model is selected in Settings › Permissions, and only to a model that leaves that reviewer unchanged.",
    },
  },
];

export function findAppSettingKey(key: string): AppSettingKey | undefined {
  return APP_SETTING_KEYS.find((entry) => entry.key === key);
}
