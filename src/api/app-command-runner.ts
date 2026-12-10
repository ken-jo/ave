// Runs one app-control command from the table in src/contract/app-commands.ts. The table is the allowlist: an id that is not
// a row is refused, an app-only row is refused with the place in Ave, and every other row has exactly one route below.
// Channel-backed rows go through the channel dispatcher, so its gesture and approval-card checks stay the only gate for them.
import {
  APP_COMMAND_CHANGE_IN_APP,
  APP_COMMAND_INVALID_ARGS,
  APP_COMMAND_UNKNOWN,
  findAppCommand,
  type APP_COMMANDS,
  type AppCommandCaller,
  type AppCommandSpec,
} from "../contract/app-commands.js";
import { CHANNELS, PERMISSIONS } from "../contract/app-contract.js";
import { isExternalOrigin, type ExternalOrigin } from "../contract/trust-origin.js";
import type { IpcDeps } from "../ipc/types.js";
import type { SkillCatalogEntry } from "../main/skill-store.js";
import { PermissionSettingsUnreadableError } from "../permissions/permission-settings-store.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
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
  approvalOutcome?: AgentActionApprovalFailure;
  /** For `change-in-app`: where in Ave the user makes the change. */
  where?: string;
  message?: string;
}

export type AppCommandResult<E extends string = string> = { ok: true; data: unknown } | AppCommandFailure<E>;

export interface AppCommandApi<E extends string = string> {
  run(req: AppCommandRequest): Promise<AppCommandResult<E>>;
}

type RoutedSpec = Extract<(typeof APP_COMMANDS)[number], { class: "read" | "write" | "approval" }>;
type RoutedId = RoutedSpec["id"];
type CommandArgs = Readonly<Record<string, unknown>>;

interface RouteContext {
  ipc: IpcDeps;
  channel(channel: string, args?: unknown): Promise<AppCommandResult>;
}

type Route = (args: CommandArgs, context: RouteContext) => Promise<AppCommandResult>;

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
  // Loaded on use: the workspace domain pulls in Electron, and the CLI reaches this module through local-api-server.
  const { computeRoots } = await import("../ipc/domains/workspace.js");
  let roots: ReturnType<typeof computeRoots>;
  try {
    roots = computeRoots();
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
  "project.list": (_args, { ipc }) => listProjects(ipc),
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

function fromChannelResult(result: LocalApiResult): AppCommandResult {
  if (result.ok) return result;
  return { ok: false, error: result.error, ...(result.approvalOutcome ? { approvalOutcome: result.approvalOutcome } : {}) };
}

export function createAppCommandRunner(deps: {
  ipc: IpcDeps;
  dispatchChannel: (req: LocalApiRequest, context: ChannelDispatchContext) => Promise<LocalApiResult>;
}): AppCommandApi["run"] {
  return async ({ command, args, origin, caller, signal }) => {
    // A bad cast must not smuggle renderer authority into this boundary.
    if (!isExternalOrigin(origin)) return { ok: false, error: "origin-unsupported" };
    const spec = findAppCommand(command);
    if (!spec) return { ok: false, error: APP_COMMAND_UNKNOWN };
    if (spec.class === "app-only") return { ok: false, error: APP_COMMAND_CHANGE_IN_APP, ...(spec.where ? { where: spec.where } : {}) };
    const parsed = parseAppCommandArgs(spec, args);
    if (!parsed.ok) return { ok: false, error: APP_COMMAND_INVALID_ARGS, message: parsed.message };
    const route = ROUTES[spec.id as RoutedId];
    const context: RouteContext = {
      ipc: deps.ipc,
      channel: async (channel, channelArgs) => fromChannelResult(
        await deps.dispatchChannel({ channel, args: channelArgs, origin }, { caller, signal }),
      ),
    };
    return route(parsed.args, context);
  };
}
