// Host-built approval cards for the risky app-control commands (`XD` → `ASKF` → `XLIVE` in
// docs/architecture/permission-decision-tree.md). The host resolves every target from its own state: the card shows what the
// host found, never caller text, and the fingerprint is what the change is re-checked against just before it runs.
// Headless-safe: the desktop-only cores come in through `AppCommandMutationPort`.
import { basename } from "node:path";
import { APP_COMMAND_CHANGE_IN_APP, APP_COMMAND_INVALID_ARGS, type AppCommandCaller } from "../contract/app-commands.js";
import { handlePluginCards } from "../ipc/handlers/plugins.js";
import type { IpcDeps } from "../ipc/types.js";
import type { ConversationDeleteOptions, ConversationDeleteResults } from "../ipc/domains/chat.js";
import type { setPluginEnabledState } from "../ipc/domains/plugins.js";
import type {
  WorkspacePreviewRemoveRootResult,
  WorkspaceRemovalCounts,
  WorkspaceRootRemovalOutcome,
} from "../ipc/domains/workspace.js";
import { PermissionSettingsUnreadableError } from "../permissions/permission-settings-store.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
import { isValidSessionId, SESSION_ID_NAMESPACE_KINDS } from "../shared/session-id.js";
import { isSuggestionsSession } from "../shared/suggestions-session.js";
import type { AgentActionApprover } from "../permissions/agent-action-approver.js";
import type { ExternalOrigin } from "../contract/trust-origin.js";
import type { AppCommandResult } from "./app-command-runner.js";
import { cannotBeRead, knownMetadata } from "../memory/session-metadata-read.js";
import { SESSION_UNREADABLE } from "../shared/session-unreadable.js";

/**
 * The desktop cores behind the risky commands, handed in by the desktop host (the same ones the sidebar and Settings call).
 * The headless host has none, so those commands are refused there before any card.
 */
export interface AppCommandMutationPort {
  deleteConversations(ids: readonly string[], options: ConversationDeleteOptions): Promise<ConversationDeleteResults>;
  isConversationHeldByTurn(id: string): boolean;
  previewRemoveRoot(root: string): Promise<WorkspacePreviewRemoveRootResult>;
  removeWorkspaceRoot(root: string): Promise<WorkspaceRootRemovalOutcome>;
  setPluginEnabled(pluginId: string, enabled: boolean): ReturnType<typeof setPluginEnabledState>;
  uninstallPlugin(pluginId: string): Promise<unknown>;
}

export type AppCommandCardTarget = { id: string; title: string; modifiedAt: string } | { root: string; label: string } | { plugin: string; name: string };

export type AppCommandCardConsequence =
  | { kind: "archive-conversation" }
  | { kind: "delete-conversations"; linkedSchedules: number; deleteSchedules: boolean }
  | { kind: "archive-project" }
  | { kind: "remove-project"; counts: WorkspaceRemovalCounts }
  | { kind: "disable-plugin" }
  | { kind: "uninstall-plugin" };

/** What the card shows. Only the command id comes from the caller; every target is the host's own record. */
export interface AppCommandCard {
  command: string;
  targets: AppCommandCardTarget[];
  consequence: AppCommandCardConsequence;
}

/** Shows one host-built card and waits for this-time-only consent; the caller's claim is quoted on it. */
export type AppCommandCardApprover = (request: {
  card: AppCommandCard;
  origin: ExternalOrigin;
  caller?: AppCommandCaller;
  signal?: AbortSignal;
}) => ReturnType<AgentActionApprover>;

/** A target as the host found it: the card, the fingerprint re-checked at `XLIVE`, and what the core needs. */
export interface ResolvedAppCommandTarget<Plan = undefined> {
  card: AppCommandCard;
  fingerprint: string;
  plan: Plan;
}

type Resolution<Plan = undefined> = { ok: true; target: ResolvedAppCommandTarget<Plan> } | Exclude<AppCommandResult, { ok: true }>;

const SIDEBAR_ONLY_WHERE = "Routine and sub-agent conversations are managed in Ave.";
const SUGGESTIONS_WHERE = "The Suggestions conversation stays in the Ave sidebar; it cannot be archived.";

/**
 * Resolve a conversation id to a sidebar conversation before writing to it. Namespaced ids (sub-agent, A2A wire) and
 * routine or sub-agent sessions are refused, so an outside write can only touch rows the user sees in the sidebar.
 */
export function sidebarConversation(ipc: IpcDeps, id: string): AppCommandResult | undefined {
  if (!isValidSessionId(id) || SESSION_ID_NAMESPACE_KINDS.some((kind) => id.startsWith(`${kind}-`))) {
    return { ok: false, error: "not-found" };
  }
  const sessions = ipc.memoryManager.sessions;
  if (!sessions.hasSessionMetadataFile(id) && !Array.isArray(sessions.loadSession(id))) return { ok: false, error: "not-found" };
  const read = sessions.readSessionMetadataStrict(id);
  if (cannotBeRead(read)) return { ok: false, error: SESSION_UNREADABLE };
  const kind = knownMetadata(read)?.sessionKind ?? "main";
  if (kind !== "main") return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, where: SIDEBAR_ONLY_WHERE };
  return undefined;
}

type ConversationRow = { id: string; title: string; modifiedAt: string; archived: boolean };

function conversationRow(ipc: IpcDeps, port: AppCommandMutationPort, id: string): { ok: true; row: ConversationRow } | Exclude<AppCommandResult, { ok: true }> {
  const refused = sidebarConversation(ipc, id);
  if (refused && !refused.ok) return refused;
  const entry = ipc.memoryManager.sessions.getSessionListEntry(id);
  if (!entry) return { ok: false, error: "not-found" };
  if (port.isConversationHeldByTurn(id)) return { ok: false, error: "streaming-active" };
  return { ok: true, row: { id, title: entry.title, modifiedAt: entry.modifiedAt.toISOString(), archived: entry.archivedAt !== undefined } };
}

export function resolveConversationArchive(ipc: IpcDeps, port: AppCommandMutationPort, id: string): Resolution {
  if (isSuggestionsSession(id)) return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, where: SUGGESTIONS_WHERE };
  const found = conversationRow(ipc, port, id);
  if (!found.ok) return found;
  const { row } = found;
  if (row.archived) return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: "the conversation is already archived" };
  return {
    ok: true,
    target: {
      card: { command: "conversation.archive", targets: [{ id, title: row.title, modifiedAt: row.modifiedAt }], consequence: { kind: "archive-conversation" } },
      fingerprint: canonicalStringify(row),
      plan: undefined,
    },
  };
}

/** Which linked schedules each conversation has now; the card counts them and the delete removes exactly these. */
export type LinkedSchedules = ReadonlyMap<string, readonly string[]>;

export function resolveConversationDelete(
  ipc: IpcDeps,
  port: AppCommandMutationPort,
  ids: readonly string[],
  deleteSchedules: boolean,
): Resolution<LinkedSchedules> {
  const rows: Array<ConversationRow & { schedules: string[] }> = [];
  const linked = new Map<string, string[]>();
  for (const id of ids) {
    const found = conversationRow(ipc, port, id);
    if (!found.ok) return found;
    const schedules = [...(ipc.routinesStore?.listChatScheduleIds(id) ?? [])].sort();
    linked.set(id, schedules);
    rows.push({ ...found.row, schedules });
  }
  const linkedSchedules = new Set([...linked.values()].flat()).size;
  return {
    ok: true,
    target: {
      card: {
        command: "conversation.delete",
        targets: rows.map(({ id, title, modifiedAt }) => ({ id, title, modifiedAt })),
        consequence: { kind: "delete-conversations", linkedSchedules, deleteSchedules },
      },
      fingerprint: canonicalStringify({ deleteSchedules, rows }),
      plan: linked,
    },
  };
}

type ProjectRow = { root: string; key: string; label: string | null; pinned: boolean; archived: boolean; isDefault: boolean };

function projectRow(ipc: IpcDeps, requested: string): { ok: true; row: ProjectRow } | Exclude<AppCommandResult, { ok: true }> {
  let roots: ReturnType<typeof registeredWorkspaceRoots>;
  try {
    roots = registeredWorkspaceRoots();
  } catch (error) {
    if (error instanceof PermissionSettingsUnreadableError) return { ok: false, error: "settings-unreadable" };
    throw error;
  }
  const target = roots.find((entry) => projectRootEquals(entry.path, requested));
  const key = target ? projectRootKey(target.path) : undefined;
  if (!target || !key) return { ok: false, error: "not-found" };
  const system = ipc.settingsService.get("system");
  const listed = (list: readonly string[] | undefined) => (list ?? []).some((entry) => projectRootEquals(entry, target.path));
  return {
    ok: true,
    row: {
      root: target.path,
      key,
      label: system.projectLabels?.[key] ?? null,
      pinned: listed(system.pinnedProjectRoots),
      archived: listed(system.archivedProjectRoots),
      isDefault: target.isDefault,
    },
  };
}

const projectTarget = (row: ProjectRow): { root: string; label: string } => ({ root: row.root, label: row.label ?? basename(row.root) });

export function resolveProjectArchive(ipc: IpcDeps, root: string): Resolution<string> {
  const found = projectRow(ipc, root);
  if (!found.ok) return found;
  const { row } = found;
  if (row.archived) return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: "the project is already archived" };
  return {
    ok: true,
    target: {
      card: { command: "project.archive", targets: [projectTarget(row)], consequence: { kind: "archive-project" } },
      fingerprint: canonicalStringify(row),
      plan: row.root,
    },
  };
}

export async function resolveProjectRemove(
  ipc: IpcDeps,
  port: AppCommandMutationPort,
  root: string,
): Promise<Resolution<{ root: string; counts: WorkspaceRemovalCounts }>> {
  const found = projectRow(ipc, root);
  if (!found.ok) return found;
  const { row } = found;
  if (row.isDefault) return { ok: false, error: "cannot-remove-default" };
  const preview = await port.previewRemoveRoot(row.root);
  if (!preview.ok) return { ok: false, error: preview.error };
  return {
    ok: true,
    target: {
      card: { command: "project.remove", targets: [projectTarget(row)], consequence: { kind: "remove-project", counts: preview.counts } },
      fingerprint: canonicalStringify({ key: row.key, label: projectTarget(row).label, counts: preview.counts }),
      plan: { root: row.root, counts: preview.counts },
    },
  };
}

export function resolvePlugin(ipc: IpcDeps, pluginId: string, command: "plugin.disable" | "plugin.uninstall"): Resolution {
  const card = handlePluginCards(ipc).find((entry) => entry.id === pluginId);
  if (!card) return { ok: false, error: "not-found" };
  const enabled = ipc.pluginRuntime.isPluginEnabled(pluginId) || card.enableKept === true;
  if (command === "plugin.disable" && !enabled) return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: "the plugin is already off" };
  return {
    ok: true,
    target: {
      card: {
        command,
        targets: [{ plugin: pluginId, name: card.name }],
        consequence: { kind: command === "plugin.disable" ? "disable-plugin" : "uninstall-plugin" },
      },
      fingerprint: canonicalStringify({ id: pluginId, name: card.name, version: card.version ?? null, enabled }),
      plan: undefined,
    },
  };
}
