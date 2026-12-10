// Runs one app-control command from the table in src/contract/app-commands.ts. The table is the allowlist: an id that is not
// a row is refused, an app-only row is refused with the place in Ave, and every other row has exactly one route below.
// This is the `XS` → `XA` entry of docs/architecture/permission-decision-tree.md, and the checks run in its order.
// Channel-backed rows go through the channel dispatcher, so its gesture and approval-card checks stay the only gate for them.
import {
  APP_COMMAND_CHANGE_IN_APP,
  APP_COMMAND_INVALID_ARGS,
  APP_COMMAND_UNKNOWN,
  APP_SETTING_KEYS,
  appCommandToolName,
  findAppCommand,
  findAppSettingKey,
  type AppSettingKey,
  type APP_COMMANDS,
  type AppCommandCaller,
  type AppCommandSpec,
} from "../contract/app-commands.js";
import { CHANNELS, PERMISSIONS } from "../contract/app-contract.js";
import { isExternalOrigin, type ExternalOrigin } from "../contract/trust-origin.js";
import { conversationRowFields } from "../ipc/handlers/chat.js";
import type { IpcDeps } from "../ipc/types.js";
import { broadcastToAppWindows } from "../ipc/window-fanout.js";
import { logPermissionEvent, permissionLogDigestId, permissionLogId } from "../lib/permission-log.js";
import type { SkillCatalogEntry } from "../main/skill-store.js";
import { PermissionSettingsUnreadableError, readJudgeStoredModels } from "../permissions/permission-settings-store.js";
import { judgeModelCatalogFrom } from "../permissions/judge/judge-model-catalog.js";
import { selectedReviewerRouteState, type StoredJudgeModels } from "../permissions/judge/reviewer-route-identity.js";
import { MAX_PROJECT_LABEL_CHARS, MAX_PROJECT_ROOT_LIST, mergeLlmPatch } from "../data/settings-normalization.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { activeLlmRouteModel } from "../shared/llm-vendor-defaults.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
import { isValidSessionId, SESSION_ID_NAMESPACE_KINDS } from "../shared/session-id.js";
import { sessionStarText } from "../shared/session-lookup.js";
import type { AgentActionApprovalFailure } from "../permissions/agent-action-approver.js";
import type { SavedChatHistory } from "../shared/chat-history-types.js";
import type { ChannelDispatchContext, LocalApiRequest, LocalApiResult } from "./local-api.js";

export interface AppCommandRequest {
  command: string;
  args?: unknown;
  origin: ExternalOrigin;
  caller?: AppCommandCaller;
  /** Aborted when the caller disconnects; an approval card waiting on it is retracted. */
  signal?: AbortSignal;
}

interface AppCommandFailure<E extends string = string> {
  ok: false;
  error: E;
  /** For `change-in-app`: where in Ave the user makes the change. */
  where?: string;
  message?: string;
}

export type AppCommandResult<E extends string = string> = { ok: true; data: unknown } | AppCommandFailure<E>;

/**
 * What a route answers inside the runner. A refused approval card also says how it ended; that goes to the audit row only,
 * and `run` hands every transport the bare result, so no caller can tell a denial from a timeout or an absent user.
 */
type RouteResult = { ok: true; data: unknown } | (AppCommandFailure & { approvalOutcome?: AgentActionApprovalFailure });

function publicResult(result: RouteResult): AppCommandResult {
  if (result.ok) return result;
  const { approvalOutcome: _auditOnly, ...bare } = result;
  return bare;
}

export interface AppCommandApi<E extends string = string> {
  run(req: AppCommandRequest): Promise<AppCommandResult<E>>;
}

type RoutedSpec = Extract<(typeof APP_COMMANDS)[number], { class: "read" | "write" | "send" | "approval" }>;
type RoutedId = RoutedSpec["id"];
type CommandArgs = Readonly<Record<string, unknown>>;

/**
 * The desktop Settings pipeline, handed in by the desktop host. The runner must not import it: the headless host bundles
 * this module and has no Electron. Without it, `settings set` is refused and project preference writes have no window to tell.
 */
export interface AppCommandSettingsPort {
  /** Run a patch through the same pipeline as the Settings page. */
  applyPatch(partial: unknown): Promise<unknown>;
  /** Send the settings snapshot to every open window. */
  broadcast(): Promise<void>;
}

interface RouteContext {
  ipc: IpcDeps;
  settings?: AppCommandSettingsPort;
  channel(channel: string, args?: unknown): Promise<RouteResult>;
}

type Route = (args: CommandArgs, context: RouteContext) => Promise<RouteResult>;

/** Validate wire arguments against the row: a plain object, only declared names, required ones present, declared types. */
function parseAppCommandArgs(
  spec: AppCommandSpec,
  raw: unknown,
): { ok: true; args: CommandArgs } | { ok: false; message: string } {
  const body = raw === undefined ? {} : raw;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, message: "args must be an object" };
  const record = body as Record<string, unknown>;
  const declared = new Map(spec.args.map((arg) => [arg.name, arg]));
  for (const key of Object.keys(record)) {
    if (!declared.has(key)) return { ok: false, message: `unknown argument: ${key}` };
  }
  for (const arg of spec.args) {
    const value = record[arg.name];
    if (value === undefined) {
      if (arg.required) return { ok: false, message: `missing argument: ${arg.name}` };
      continue;
    }
    if (arg.type === "string" && typeof value !== "string") return { ok: false, message: `${arg.name} must be a string` };
    if (arg.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      return { ok: false, message: `${arg.name} must be a number` };
    }
  }
  return { ok: true, args: record };
}

function definedEntries(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function conversationText(history: SavedChatHistory, id: string): AppCommandResult {
  if (!history.ok) return { ok: false, error: "not-found" };
  const messages = history.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role,
      text: message.displayText ?? message.content,
      ...(message.createdAt === undefined ? {} : { createdAt: new Date(message.createdAt).toISOString() }),
    }));
  return { ok: true, data: { id, ...(history.sessionTitle ? { title: history.sessionTitle } : {}), messages } };
}

/** Project rows as the sidebar shows them: registered roots plus the user's label, pin and archive preferences. */
async function listProjects(ipc: IpcDeps): Promise<AppCommandResult> {
  let roots: ReturnType<typeof registeredWorkspaceRoots>;
  try {
    roots = registeredWorkspaceRoots();
  } catch (error) {
    if (error instanceof PermissionSettingsUnreadableError) return { ok: false, error: "settings-unreadable" };
    throw error;
  }
  const system = ipc.settingsService.get("system");
  const labels = system.projectLabels ?? {};
  const pinned = system.pinnedProjectRoots ?? [];
  const archived = system.archivedProjectRoots ?? [];
  const projects = roots.map((root) => {
    const key = projectRootKey(root.path);
    const label = key ? labels[key] : undefined;
    return {
      root: root.path,
      isDefault: root.isDefault,
      ...(label ? { label } : {}),
      pinned: pinned.some((entry) => projectRootEquals(entry, root.path)),
      archived: archived.some((entry) => projectRootEquals(entry, root.path)),
    };
  });
  const defaultRoot = roots.find((root) => root.isDefault)?.path;
  return { ok: true, data: { ...(defaultRoot ? { defaultRoot } : {}), projects } };
}

const SIDEBAR_ONLY_WHERE = "Routine and sub-agent conversations are managed in Ave.";

/**
 * Resolve a conversation id to a sidebar conversation before writing to it. Namespaced ids (sub-agent, A2A wire) and
 * routine or sub-agent sessions are refused, so an outside write can only touch rows the user sees in the sidebar.
 */
function sidebarConversation(ipc: IpcDeps, id: string): AppCommandResult | undefined {
  if (!isValidSessionId(id) || SESSION_ID_NAMESPACE_KINDS.some((kind) => id.startsWith(`${kind}-`))) {
    return { ok: false, error: "not-found" };
  }
  const sessions = ipc.memoryManager.sessions;
  if (!sessions.hasSessionMetadataFile(id) && !Array.isArray(sessions.loadSession(id))) return { ok: false, error: "not-found" };
  const kind = sessions.loadSessionMetadata(id)?.sessionKind ?? "main";
  if (kind !== "main") return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, where: SIDEBAR_ONLY_WHERE };
  return undefined;
}

/** Tell every Ave window to refetch its conversation list and pins. */
function sessionsChanged(ipc: IpcDeps): void {
  broadcastToAppWindows(ipc, CHANNELS.chat.sessionsChanged);
}

async function editConversationRow(
  ipc: IpcDeps,
  id: string,
  edit: { title?: string; archived?: false; unread?: boolean },
  data: Record<string, unknown>,
): Promise<AppCommandResult> {
  const refused = sidebarConversation(ipc, id);
  if (refused) return refused;
  const fields = conversationRowFields(id, edit, new Date().toISOString());
  if (!fields.ok) return fields;
  await ipc.memoryManager.sessions.updateSessionRowFields(id, fields.fields);
  sessionsChanged(ipc);
  return { ok: true, data: { id, ...data, ...(fields.fields.title === undefined ? {} : { title: fields.fields.title }) } };
}

/** A pinned conversation is a session-level star (`messageIndex: -1`), the same record the sidebar's Pin writes. */
function pinConversation(ipc: IpcDeps, id: string, pinned: boolean): AppCommandResult {
  const refused = sidebarConversation(ipc, id);
  if (refused) return refused;
  const store = ipc.starredStore;
  if (!store) return { ok: false, error: "unavailable" };
  if (pinned) {
    store.add({ sessionId: id, messageIndex: -1, role: "session", text: sessionStarText(id, ipc.memoryManager.sessions.loadSessionMetadata(id)?.title) });
  } else {
    store.removeBySessionAndIndex(id, -1);
  }
  sessionsChanged(ipc);
  return { ok: true, data: { id, pinned } };
}

type ProjectPreference = { pinned: boolean } | { archived: false } | { label: string };

/**
 * Change one project preference in main, as one read-modify-write with no await in between, and broadcast the
 * settings snapshot so open windows (and their project menus) pick it up. The root must be a registered project.
 */
async function setProjectPreference(
  { ipc, settings }: RouteContext,
  requested: string,
  change: ProjectPreference,
): Promise<AppCommandResult> {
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
  const without = (list: readonly string[] | undefined) => (list ?? []).filter((entry) => !projectRootEquals(entry, target.path));
  const isPinned = (list: readonly string[] | undefined) => (list ?? []).some((entry) => projectRootEquals(entry, target.path));
  let patch: Record<string, unknown>;
  if ("pinned" in change) {
    // The store keeps at most MAX_PROJECT_ROOT_LIST pins and would drop the new one silently.
    if (change.pinned && !isPinned(system.pinnedProjectRoots) && (system.pinnedProjectRoots ?? []).length >= MAX_PROJECT_ROOT_LIST) {
      return { ok: false, error: "limit-reached", message: `At most ${MAX_PROJECT_ROOT_LIST} projects can be pinned; unpin one first.` };
    }
    patch = { pinnedProjectRoots: change.pinned ? [...without(system.pinnedProjectRoots), target.path] : without(system.pinnedProjectRoots) };
  } else if ("archived" in change) {
    patch = { archivedProjectRoots: without(system.archivedProjectRoots) };
  } else {
    // An empty label clears the name back to the derived one, as in the sidebar. A label the store would cut short is
    // refused rather than stored differently from what was asked.
    const label = change.label.trim();
    if (label.length > MAX_PROJECT_LABEL_CHARS) {
      return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: `label must be at most ${MAX_PROJECT_LABEL_CHARS} characters` };
    }
    const labels = { ...(system.projectLabels ?? {}) };
    if (label) labels[key] = label;
    else delete labels[key];
    patch = { projectLabels: labels };
  }
  // Only the changed field goes in the patch: the store merges `system` field by field, and a whole-object patch would
  // re-write every other system setting (the local API switch among them) from this snapshot.
  await ipc.settingsService.patch({ system: patch } as unknown as Parameters<IpcDeps["settingsService"]["patch"]>[0]);
  // Headless has no settings port and no windows to tell.
  await settings?.broadcast();
  // Answer with what the store kept, after its own normalization, not with what was asked.
  const stored = ipc.settingsService.get("system");
  if ("pinned" in change) return { ok: true, data: { root: target.path, pinned: isPinned(stored.pinnedProjectRoots) } };
  if ("archived" in change) return { ok: true, data: { root: target.path, archived: (stored.archivedProjectRoots ?? []).some((entry) => projectRootEquals(entry, target.path)) } };
  return { ok: true, data: { root: target.path, label: stored.projectLabels?.[key] ?? "" } };
}

const OTHER_SETTINGS_WHERE = "Only the keys `settings keys` lists can be read or changed from outside; change other settings in Settings in Ave.";

function readSetting(ipc: IpcDeps, entry: AppSettingKey): unknown {
  if (entry.section === "llm") {
    const llm = ipc.settingsService.get("llm");
    // The model of the route the chat is on: a marketplace preset keeps its own model apart from the vendor's.
    return entry.field === "provider" ? llm.provider : activeLlmRouteModel(llm);
  }
  const section = ipc.settingsService.get(entry.section) as unknown as Record<string, unknown> | undefined;
  return section?.[entry.field];
}

function readSettings(ipc: IpcDeps, key: string | undefined): AppCommandResult {
  const entries = key === undefined ? APP_SETTING_KEYS : [findAppSettingKey(key)].filter((entry) => entry !== undefined);
  if (entries.length === 0) return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, where: OTHER_SETTINGS_WHERE };
  return { ok: true, data: { settings: Object.fromEntries(entries.map((entry) => [entry.key, readSetting(ipc, entry)])) } };
}

function chatModelRefusal(entry: AppSettingKey, message: string): AppCommandResult {
  return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, ...(entry.where ? { where: entry.where } : {}), message };
}

/**
 * The chat-model patch the Settings pipeline would get, or why it may not be sent from outside. The chat model also runs the
 * permission reviewer unless a separate reviewer model is selected, so the write is admitted only while one is, and only when
 * the reviewer's model and route (as the pipeline itself derives them for its re-wire check) are the same before and after.
 * The value must be one of the models the Models page offers for the current route; nothing about credentials or endpoints
 * is in the patch.
 */
function chatModelPatch(ipc: IpcDeps, entry: AppSettingKey, model: string): { ok: true; partial: unknown } | { ok: false; result: AppCommandResult } {
  const refuse = (message: string) => ({ ok: false as const, result: chatModelRefusal(entry, message) });
  const llm = ipc.settingsService.get("llm");
  const presets = ipc.settingsService.get("marketplace")?.installedProviderPresets ?? [];
  if (llm.activeChatRuntime?.kind === "subscription") return refuse("The chat runs on a subscription; its model is chosen in Ave.");
  if (llm.retiredProvider) return refuse("The chat's provider is retired; choose a replacement in Ave.");
  if (llm.provider === "openai-compatible" && llm.marketplaceProviderPresetId) {
    return refuse("The chat runs on a marketplace provider, whose model is chosen in Ave.");
  }
  let stored: StoredJudgeModels;
  try {
    stored = readJudgeStoredModels();
  } catch {
    return refuse("The permission settings could not be read, so whether the change would move the permission reviewer is unknown.");
  }
  if (!stored.reviewer) {
    return refuse("The chat model also runs the permission reviewer. Select a separate reviewer model in Settings › Permissions to change the chat model from outside.");
  }
  const before = selectedReviewerRouteState(llm, presets, stored);
  if (before.reviewerModelAvailable !== true) return refuse("The selected permission reviewer model is not available; fix it in Settings › Permissions first.");
  const offered = judgeModelCatalogFrom({ ...llm, installedProviderPresets: presets }).optionsFor(llm.provider);
  if (!offered.includes(model)) {
    return {
      ok: false,
      result: { ok: false, error: APP_COMMAND_INVALID_ARGS, message: `llm.model must be one of the models offered for ${llm.provider}: ${offered.join(", ")}` },
    };
  }
  const partial = { vendors: { [llm.provider]: { model } } };
  const after = selectedReviewerRouteState(mergeLlmPatch(llm, partial, presets), presets, stored);
  if (canonicalStringify(before) !== canonicalStringify(after)) {
    return refuse("This change would also change the permission reviewer's model or route, so it is made only in Ave.");
  }
  return { ok: true, partial: { llm: partial } };
}

/**
 * Change one writable setting through the same pipeline as the Settings page. The patch is built here from the key's own
 * section and field, so nothing else the caller sends can ride along, and the value is checked against the key's own rule
 * because the shared pipeline does not type-check every leaf.
 */
async function writeSetting({ ipc, settings }: RouteContext, key: string, value: unknown): Promise<AppCommandResult> {
  const entry = findAppSettingKey(key);
  if (!entry) return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, where: OTHER_SETTINGS_WHERE };
  if (!entry.valid) return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, ...(entry.where ? { where: entry.where } : {}) };
  if (!entry.valid(value)) return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: `${key} must be ${entry.values}` };
  if (!settings) {
    return { ok: false, error: "unavailable", message: "Settings can be changed from outside only while Ave runs with its window." };
  }
  let partial: unknown = { [entry.section]: { [entry.field]: value } };
  if (entry.condition?.kind === "reviewer-pinned") {
    const admitted = chatModelPatch(ipc, entry, value as string);
    if (!admitted.ok) return admitted.result;
    partial = admitted.partial;
  }
  const result = await settings.applyPatch(partial);
  if (typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === false) {
    const refusal = result as { error?: unknown; message?: unknown };
    return {
      ok: false,
      error: typeof refusal.error === "string" ? refusal.error : "settings-refused",
      ...(typeof refusal.message === "string" ? { message: refusal.message } : {}),
    };
  }
  return { ok: true, data: { key, value: readSetting(ipc, entry) } };
}

function skillSource(skill: SkillCatalogEntry): string {
  if (skill.pluginOwner) return `plugin:${skill.pluginOwner.pluginId}`;
  if (skill.mcpOrigin) return `mcp:${skill.mcpOrigin.serverId}`;
  return "ave";
}

const ROUTES: Record<RoutedId, Route> = {
  "conversation.list": (args, { channel }) => channel(CHANNELS.chat.sessions, definedEntries({
    limit: args.limit,
    before: args.before,
    projectRoot: args.project,
  })),
  "conversation.show": async (args, { channel }) => {
    const id = args.id as string;
    const result = await channel(CHANNELS.chat.sessionHistory, id);
    return result.ok ? conversationText(result.data as SavedChatHistory, id) : result;
  },
  "conversation.send": (args, { channel }) => channel(CHANNELS.chat.send, { input: args.text }),
  "conversation.rename": (args, { ipc }) => editConversationRow(ipc, args.id as string, { title: args.title as string }, {}),
  "conversation.mark-read": (args, { ipc }) => editConversationRow(ipc, args.id as string, { unread: false }, { unread: false }),
  "conversation.mark-unread": (args, { ipc }) => editConversationRow(ipc, args.id as string, { unread: true }, { unread: true }),
  "conversation.unarchive": (args, { ipc }) => editConversationRow(ipc, args.id as string, { archived: false }, { archived: false }),
  "conversation.pin": async (args, { ipc }) => pinConversation(ipc, args.id as string, true),
  "conversation.unpin": async (args, { ipc }) => pinConversation(ipc, args.id as string, false),
  "project.list": (_args, { ipc }) => listProjects(ipc),
  "project.pin": (args, context) => setProjectPreference(context, args.root as string, { pinned: true }),
  "project.unpin": (args, context) => setProjectPreference(context, args.root as string, { pinned: false }),
  "project.unarchive": (args, context) => setProjectPreference(context, args.root as string, { archived: false }),
  "project.edit": (args, context) => setProjectPreference(context, args.root as string, { label: args.label as string }),
  "settings.keys": async () => ({
    ok: true,
    data: {
      readable: APP_SETTING_KEYS.map((entry) => entry.key),
      writable: APP_SETTING_KEYS.filter((entry) => entry.valid).map((entry) => entry.key),
      conditions: Object.fromEntries(APP_SETTING_KEYS.flatMap((entry) => entry.condition ? [[entry.key, entry.condition.summary]] : [])),
    },
  }),
  "settings.get": async (args, { ipc }) => readSettings(ipc, args.key as string | undefined),
  "settings.set": (args, context) => writeSetting(context, args.key as string, args.value),
  "permission.mode": (_args, { channel }) => channel(PERMISSIONS.getMode),
  "permission.set-mode": (args, { channel }) => channel(PERMISSIONS.setMode, { mode: args.mode }),
  "plugin.list": (_args, { channel }) => channel(CHANNELS.plugins.cards),
  // The same catalog and project scope as the Skills tab; ids and fingerprints of plugin generations stay inside.
  "plugin.skills": async (_args, { ipc }) => {
    const catalog = ipc.skillStore?.listCatalogSync(ipc.conversationLoop?.getSessionProjectRoot?.() ?? undefined) ?? [];
    const skills = catalog.map((skill) => ({ name: skill.name, description: skill.description, source: skillSource(skill) }));
    return { ok: true, data: { skills } };
  },
  "usage.summary": (args, { channel }) => channel(CHANNELS.usage.summary, args.days),
  "usage.range": (args, { channel }) => channel(CHANNELS.usage.range, { dateFrom: args.from, dateTo: args.to }),
};

function fromChannelResult(result: LocalApiResult): RouteResult {
  if (result.ok) return result;
  return { ok: false, error: result.error, ...(result.approvalOutcome ? { approvalOutcome: result.approvalOutcome } : {}) };
}

/** Which object a command names, for the audit row: an allowlisted key, or a redacted id. Never a title, label or value. */
type AuditTarget = { settingKey: string } | { sessionId: string | undefined } | { projectKey: string | undefined } | Record<string, never>;

function auditTarget(spec: AppCommandSpec, args: unknown): AuditTarget {
  const record = typeof args === "object" && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if (spec.id === "settings.set") {
    if (typeof record.key !== "string") return {};
    // The key a caller sent is logged only when it is a row of the allowlist; anything else is caller text.
    return { settingKey: findAppSettingKey(record.key)?.key ?? "unlisted" };
  }
  if (spec.domain === "conversation" && typeof record.id === "string") return { sessionId: permissionLogId(record.id, "session") };
  if (spec.domain === "project" && typeof record.root === "string") {
    const key = projectRootKey(record.root);
    return { projectKey: key ? permissionLogDigestId(key) : undefined };
  }
  return {};
}

/**
 * Every command that is not a plain read leaves one audit row: the command id (or, for an id that is not a row, the id
 * when it is a plain token), origin, how it came (`via`), the claimed agent when it is a plain token, which object it
 * named, and the result code. A route that throws leaves an `internal-error` row before the error goes on.
 */
function audit(
  command: { id: string } | { requested: string },
  origin: ExternalOrigin,
  caller: AppCommandCaller | undefined,
  outcome: RouteResult | "internal-error",
  target: AuditTarget = {},
): void {
  const ok = outcome !== "internal-error" && outcome.ok;
  logPermissionEvent(ok ? "external_command_applied" : "external_command_refused", {
    ...("id" in command ? { command: command.id } : { requestedCommand: permissionLogId(appCommandToolName(command.requested)) }),
    origin,
    via: caller?.via,
    claimedAgent: permissionLogId(caller?.claimedAgent),
    ...target,
    outcome: outcome === "internal-error" ? outcome : outcome.ok ? "ok" : outcome.error,
    ...(outcome === "internal-error" || outcome.ok || !outcome.approvalOutcome ? {} : { approvalOutcome: outcome.approvalOutcome }),
  }, ok ? "info" : "warn");
}

export function createAppCommandRunner(deps: {
  ipc: IpcDeps;
  settings?: AppCommandSettingsPort;
  dispatchChannel: (req: LocalApiRequest, context: ChannelDispatchContext) => Promise<LocalApiResult>;
}): AppCommandApi["run"] {
  return async ({ command, args, origin, caller, signal }) => {
    // A bad cast must not smuggle renderer authority into this boundary.
    if (!isExternalOrigin(origin)) return { ok: false, error: "origin-unsupported" };
    const spec = findAppCommand(command);
    if (!spec) {
      const refused: AppCommandResult = { ok: false, error: APP_COMMAND_UNKNOWN };
      audit({ requested: command }, origin, caller, refused);
      return refused;
    }
    const audited = spec.class !== "read";
    const target = auditTarget(spec, args);
    const finish = (result: RouteResult): AppCommandResult => {
      if (audited) audit(spec, origin, caller, result, target);
      return publicResult(result);
    };
    if (spec.class === "app-only") return finish({ ok: false, error: APP_COMMAND_CHANGE_IN_APP, ...(spec.where ? { where: spec.where } : {}) });
    const parsed = parseAppCommandArgs(spec, args);
    if (!parsed.ok) return finish({ ok: false, error: APP_COMMAND_INVALID_ARGS, message: parsed.message });
    const route = ROUTES[spec.id as RoutedId];
    const context: RouteContext = {
      ipc: deps.ipc,
      ...(deps.settings ? { settings: deps.settings } : {}),
      channel: async (channel, channelArgs) => fromChannelResult(
        await deps.dispatchChannel({ channel, args: channelArgs, origin }, { caller, signal }),
      ),
    };
    let result: RouteResult;
    try {
      result = await route(parsed.args, context);
    } catch (error) {
      if (audited) audit(spec, origin, caller, "internal-error", target);
      throw error;
    }
    return finish(result);
  };
}
