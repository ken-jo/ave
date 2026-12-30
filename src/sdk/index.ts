/**
 * sdk/index.ts — narrow typed {@link AveClient} facade over the app-control command runner.
 *
 * Every method runs one row of the app command table (`src/contract/app-commands.ts`), the same table the CLI, the
 * skill docs and `ave mcp` use. The host decides everything: an unknown or app-only command, bad arguments, or a
 * declined/expired approval card comes back as an {@link AveClientError}. Approval-card commands such as
 * {@link AveClient.setPermissionMode} block until the user answers the card in Ave.
 */
import type { AppCommandCaller } from "../contract/app-commands.js";
import type { ExternalOrigin } from "../contract/trust-origin.js";
import type { AppCommandApi } from "../api/app-command-runner.js";
import type {
  handleChatSessions,
  handleChatSend,
} from "../ipc/handlers/chat.js";
import type { handlePluginCards } from "../ipc/handlers/plugins.js";
import type { handleGetMode, handleSetPermissionMode } from "../ipc/handlers/permissions.js";
import type { handleUsageSummary, handleUsageRange } from "../ipc/handlers/usage.js";

// ─── Contract-derived result + query types ──────────────────────────────────
// Derived from the C10 handler signatures so the facade stays in lockstep with
// the contract: if a handler's shape changes, these types change with it.

/** Paginated session list + active session id ({@link handleChatSessions}). */
export type ListSessionsResult = Awaited<ReturnType<typeof handleChatSessions>>;
/** One streamed conversation turn result ({@link handleChatSend}). */
export type SendMessageResult = Awaited<ReturnType<typeof handleChatSend>>;
/** Installed plugin cards ({@link handlePluginCards}). */
export type ListPluginsResult = Awaited<ReturnType<typeof handlePluginCards>>;
/** Current permission mode, read-only ({@link handleGetMode}). */
export type PermissionModeResult = ReturnType<typeof handleGetMode>;
/** Applied permission mode after an approval-mediated set ({@link handleSetPermissionMode}). */
export type SetPermissionModeResult = Awaited<ReturnType<typeof handleSetPermissionMode>>;
/** Rolling usage summary ({@link handleUsageSummary}). */
export type UsageSummaryResult = Awaited<ReturnType<typeof handleUsageSummary>>;
/** Usage aggregated over an explicit date range ({@link handleUsageRange}). */
export type UsageRangeResult = Awaited<ReturnType<typeof handleUsageRange>>;
/** Explicit date range for {@link AveClient.getUsageRange}. */
export type UsageRangeQuery = Pick<Parameters<typeof handleUsageRange>[1], "dateFrom" | "dateTo">;

/**
 * Raised when the host refuses a command (unknown, app-only, bad arguments, an approval card that was not approved).
 * Carries the defined error code and the command id so callers branch without string-matching messages.
 */
export class AveClientError extends Error {
  constructor(
    readonly code: string,
    readonly command: string,
    readonly detail: { where?: string; message?: string } = {},
  ) {
    super(`ave-client: command '${command}' rejected: ${code}`);
    this.name = "AveClientError";
  }
}

/** Narrow, contract-typed facade over the app-control command runner. */
export interface AveClient {
  /** The origin this client dispatches as (`local-api` or `cli`). */
  readonly origin: ExternalOrigin;
  /** Run any command from the app command table; the typed methods below are wrappers over it. */
  run(command: string, args?: Record<string, unknown>): Promise<unknown>;
  /** List recent chat sessions (+ active session id). */
  listSessions(opts?: { limit?: number; before?: string; project?: string }): Promise<ListSessionsResult>;
  /**
   * Send one text message to the active conversation and drive a streamed turn. Text only: `conversation send` takes no
   * attachments, so the parameter has no field for them and passing one is a compile error rather than a silent drop.
   */
  sendMessage(payload: { readonly input: string }): Promise<SendMessageResult>;
  /** List installed plugin cards. */
  listPlugins(): Promise<ListPluginsResult>;
  /** Read the current permission mode. */
  getPermissionMode(): Promise<PermissionModeResult>;
  /**
   * Set the permission mode (US-104). APPROVAL-GATED: the host shows an in-app approval card before the mutation is
   * applied. A decline or timeout rejects with `external-mutation-denied`, thrown as an {@link AveClientError}.
   */
  setPermissionMode(mode: string): Promise<SetPermissionModeResult>;
  /** Rolling usage summary over `days` (default handler value applies). */
  getUsageSummary(days?: number): Promise<UsageSummaryResult>;
  /** Usage aggregated over an explicit date range. */
  getUsageRange(range: UsageRangeQuery): Promise<UsageRangeResult>;
}

/**
 * Wrap an {@link AppCommandApi} (the in-process runner or the HTTP transport) as a typed {@link AveClient}. `origin`
 * defaults to `local-api`; the HTTP server stamps its own origin and ignores this one. `caller` is the caller's claim
 * (`--agent`/`--title`), shown on approval cards and audited, never an authority input.
 */
export function createAveClient(
  api: AppCommandApi<string>,
  origin: ExternalOrigin = "local-api",
  caller?: AppCommandCaller,
): AveClient {
  async function run(command: string, args?: Record<string, unknown>): Promise<unknown> {
    const result = await api.run({ command, ...(args === undefined ? {} : { args }), origin, ...(caller ? { caller } : {}) });
    if (!result.ok) {
      throw new AveClientError(result.error, command, {
        ...(result.where ? { where: result.where } : {}),
        ...(result.message ? { message: result.message } : {}),
      });
    }
    return result.data;
  }

  return {
    origin,
    run,
    async listSessions(opts) {
      return (await run("conversation.list", opts)) as ListSessionsResult;
    },
    async sendMessage(payload) {
      // A JavaScript caller can still pass more than the type allows: refuse rather than send the text without them.
      if (Object.hasOwn(payload, "attachments")) throw new TypeError("ave-client: sendMessage takes text only; attachments are not supported");
      return (await run("conversation.send", { text: payload.input })) as SendMessageResult;
    },
    async listPlugins() {
      return (await run("plugin.list")) as ListPluginsResult;
    },
    async getPermissionMode() {
      return (await run("permission.mode")) as PermissionModeResult;
    },
    async setPermissionMode(mode) {
      return (await run("permission.set-mode", { mode })) as SetPermissionModeResult;
    },
    async getUsageSummary(days) {
      return (await run("usage.summary", days === undefined ? undefined : { days })) as UsageSummaryResult;
    },
    async getUsageRange(range) {
      return (await run("usage.range", { from: range.dateFrom, to: range.dateTo })) as UsageRangeResult;
    },
  };
}
