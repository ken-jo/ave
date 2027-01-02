// The method table of the core protocol: every method, its direction, its kind
// (request or notification), its params and its result. Main is the client of
// main → core methods; core → main requests are server requests for UI
// callbacks and approval presentation. The schema generator reads these four
// interfaces, and the decoder reads the matching name tables.
import type { JsonValue } from "./json.js";
import type * as M from "./messages.js";

/** Requests main sends and the core answers. */
export interface MainToCoreRequests {
  /** Opens the session; the protocol version must match exactly. */
  initialize: { params: M.InitializeParams; result: M.InitializeResult };
  /** Liveness probe; three missed probes mean the peer is lost. */
  "core/ping": { params: M.CorePingParams; result: null };
  /** Reads one Windows OS fact after the core advertises windowsQuery for this epoch. */
  "core/windowsQuery": { params: M.CoreWindowsQueryParams; result: M.CoreWindowsQueryResult };
  /** Reserves the profile writer and confirms the host's lifetime read guard. The same host resumes after a lost core. */
  "core/windowsProfile": { params: M.CoreRequestParams & { readonly operation: "reserve" | "resume" | "confirm" }; result: { readonly status: "reserved" | "held" | "refused" } };
  /** Ticket zero claims the session. A nonzero ticket releases that exact turn. */
  "core/windowsTurn": { params: M.CoreTurnParams; result: M.CoreTurnResult };
  /** The profile owner checks a SHA-256 digest without receiving the local API credential. */
  "core/windowsLocalApi": { params: M.CoreLocalApiParams; result: M.CoreLocalApiResult };
  /** Register an opaque binding with ticket zero. Cancellation and completion require the issued ticket. */
  "core/windowsRemoteTurn": { params: M.CoreRemoteTurnParams; result: M.CoreTurnResult };
  /** Claim or release a turn on the negotiated session control connection. */
  "core/sessionTurn": { params: M.CoreTurnParams; result: M.CoreTurnResult };
  /** Open, check or close a local API digest on the negotiated session control connection. */
  "core/sessionLocalApi": { params: M.CoreLocalApiParams; result: M.CoreLocalApiResult };
  /** Register, cancel or finish a remote turn on the negotiated session control connection. */
  "core/sessionRemoteTurn": { params: M.CoreRemoteTurnParams; result: M.CoreTurnResult };
  /** Decide bounded evidence only when the session owner advertises policy support. */
  "core/sessionPolicy": { params: M.CorePolicyParams; result: M.CorePolicyResult };
  /** Searches the reserved profile index without accepting a database path or SQL. */
  "core/windowsSessionSearch": { params: M.CoreRequestParams & { readonly request: string }; result: { readonly response: string } };
  /** Stages and commits bounded index work for the reserved profile. */
  "core/windowsSessionIndex": { params: M.CoreRequestParams & { readonly request: string }; result: { readonly response: string } };
  /** Resolves a reviewed request using the current profile owner. */
  "core/windowsPolicy": { params: M.CorePolicyParams; result: M.CorePolicyResult };
  /** Prepares, authorizes, cancels or migrates configuration on a core advertising windowsConfiguration. */
  "core/windowsConfiguration": { params: M.CoreWindowsConfigurationParams; result: M.CoreWindowsConfigurationResult };
  /** Runs the core's teardown and answers with its receipt before the core exits. */
  "core/shutdown": { params: M.CoreShutdownParams; result: M.CoreShutdownResult };
  /** Lists threads, as today's session channel does. */
  "thread/list": { params: M.ThreadListParams; result: M.ThreadReplyResult };
  /** Reads one thread. */
  "thread/read": { params: M.ThreadReadParams; result: M.ThreadReplyResult };
  /** Starts a new thread. */
  "thread/start": { params: M.ThreadStartParams; result: M.ThreadReplyResult };
  /** Opens an existing thread. */
  "thread/open": { params: M.ThreadOpenParams; result: M.ThreadReplyResult };
  /** Archives a thread. */
  "thread/archive": { params: M.ThreadIdParams; result: null };
  /** Replays a bounded run of a thread's events after a seq. */
  "thread/replay": { params: M.ThreadReplayParams; result: M.ThreadReplayResult };
  /** Starts a turn. */
  "turn/start": { params: M.TurnStartParams; result: M.TurnStartResult };
  /** Steers a running turn with guidance. */
  "turn/steer": { params: M.TurnSteerParams; result: M.TurnSteerResult };
  /** Cancels a turn the caller owns. */
  "turn/cancel": { params: M.TurnCancelParams; result: null };
  /** One command to the host-owned input queue, which starts, steers and stops turns by itself. */
  "turn/input": { params: M.TurnInputParams; result: M.TurnInputResult };
  /** Answers a presented approval card; the decision is made in the core. */
  "approval/answer": { params: M.ApprovalAnswerParams; result: boolean };
  /** Rechecks the core authority of a pending private presentation. */
  "effect/check": { params: M.EffectCheckParams; result: null };
  /** Submits the current renderer's answer to a question. */
  "question/answer": { params: M.QuestionAnswerParams; result: boolean };
  /** Asks the core to authorize a site for a browser tab; this is a permission decision, so the core makes it. */
  "browser/site.authorize": { params: M.BrowserSiteAuthorizeParams; result: JsonValue };
  /** Reads the settings snapshot the core owns. */
  "settings/get": { params: M.CoreRequestParams; result: M.SettingsSnapshotResult };
  /** Patches settings; the core persists them. */
  "settings/patch": { params: M.SettingsPatchParams; result: M.SettingsPatchResult };
  /** Invokes an app command through the same table the command line uses. */
  "app/invoke": { params: M.AppInvokeParams; result: JsonValue };
}

/** Notifications main sends to the core. */
export interface MainToCoreNotifications {
  /** Main finished processing the initialize result. */
  initialized: M.InitializedParams;
  /** A window became a surface the core can present to. */
  "surface/attached": M.SurfaceNoticeParams;
  /** A surface went away; pending cards on it re-route or deny. */
  "surface/detached": M.SurfaceNoticeParams;
  /** A surface stopped responding. */
  "surface/unresponsive": M.SurfaceNoticeParams;
  /** A surface responds again. */
  "surface/responsive": M.SurfaceNoticeParams;
  /** A surface took focus. */
  "surface/focused": M.SurfaceNoticeParams;
  /** Pushes pending browser handback notices into the core's local mirror. */
  "browser/handback": M.BrowserHandbackParams;
  /** Names the element an input action is about to reach. */
  "browser/action.target": M.BrowserObservedTargetParams;
  /** A toast the core showed was activated. */
  "notify/activated": M.NotifyActivatedParams;
  /** An OS power event. */
  "power/changed": M.PowerChangedParams;
  /** New terminal blocks for a session. */
  "terminal/blocks": M.TerminalBlocksParams;
  /** Main's app state: shutdown, update install and relaunch intent. */
  "app/state": M.AppStateParams;
  /** Credit for non-terminal notifications main has applied. */
  "$/ack": M.AckParams;
  /** Cancels a request main sent earlier. */
  "$/cancelRequest": M.CancelRequestParams;
  /** Delivers an event from a main-owned capture. */
  "ui/audioCapture.event": M.AudioCaptureEventParams;
  /** Reports a slot height or retirement from the desktop owner. */
  "ui/dock.changed": M.DockSlotUpdate;
  /** The local device-code prompt is visible. */
  "ui/deviceCode.ready": Record<string, never>;
  /** One fragment on a dedicated loopback call. */
  "$/chunk": M.LoopbackChunkParams;
}

/** Requests the core sends and main answers. */
export interface CoreToMainRequests {
  /** Liveness probe; three missed probes mean the peer is lost. */
  "core/ping": { params: M.CorePingParams; result: null };
  /** Puts an approval card on a surface; fails `no-surface` when none is live. */
  /** Delivers a card to its current renderer generation. */
  "card/show": { params: M.CardPresentationParams; result: null };
  /** Retires a copy of a settled or rerouted card. */
  "card/retire": { params: M.CardRetirementParams; result: null };
  /** Delivers an overlay and returns only after the renderer send. */
  "ui/overlay.deliver": { params: M.PluginWindowParams; result: null };
  /** Reads cookies for the exact URL from a host-owned plugin partition. */
  "ui/partition.cookies": { params: M.PartitionCookiesParams; result: JsonValue };
  /** Waits until the target renderer recovers or is replaced. */
  "surface/waitResponsive": { params: M.SurfaceRecoveryParams; result: boolean };
  /** Shows or dismisses a staged alert on the current desktop. */
  "ui/alert.render": { params: M.PluginWindowParams; result: null };
  /** Lists main-owned audio inputs. */
  "ui/audioCapture.list": { params: M.CoreRequestParams; result: JsonValue };
  /** Starts audio capture and returns the sources actually opened. */
  "ui/audioCapture.start": { params: M.PluginWindowParams; result: M.AudioCaptureStartResult };
  /** Stops the capture bound to this call. */
  "ui/audioCapture.stop": { params: M.CoreRequestParams; result: null };
  /** Queries browser tabs. */
  "browser/tabs.query": { params: M.BrowserTabsQueryParams; result: M.BrowserTabsResult };
  /** Opens, selects or closes a tab for one conversation. */
  "browser/tabs.op": { params: M.BrowserTabOpParams; result: JsonValue };
  /** Runs one typed page action in a tab. */
  "browser/action": { params: M.BrowserActionParams; result: M.BrowserActionResult };
  /** Calls back into a browser code-mode script. */
  "browser/code.call": { params: M.BrowserCodeCallParams; result: JsonValue };
  /** Shows a folder picker; fails `presentation-unavailable` when unattended or windowless. */
  "dialog/pickFolders": { params: M.DialogPickParams; result: M.DialogPickResult };
  /** Shows a file picker; fails `presentation-unavailable` when unattended or windowless. */
  "dialog/pickFiles": { params: M.DialogPickParams; result: M.DialogPickResult };
  /** Asks where to save a file. */
  "dialog/pickSavePath": { params: M.DialogSaveParams; result: M.DialogSaveResult };
  /** Shows a message box; fails `presentation-unavailable` when unattended or windowless. */
  "dialog/message": { params: M.DialogMessageParams; result: M.DialogMessageResult };
  /** Register the native presenter before any cues. */
  "notify/initialize": { params: M.CoreRequestParams; result: boolean };
  /** Resolve the host network proxy for one URL. */
  "net/resolveProxy": { params: M.ResolveProxyParams; result: string };
  /** Check whether the native secret store is ready. */
  "secret/available": { params: M.CoreRequestParams; result: boolean };
  /** Shows an OS notification. */
  "notify/show": { params: M.NotifyShowParams; result: M.NotifyShowResult };
  /** Encrypts a secret with main's OS secret store. */
  "secret/encrypt": { params: M.SecretEncryptParams; result: M.SecretEncryptResult };
  /** Decrypts a secret with main's OS secret store. */
  "secret/decrypt": { params: M.SecretDecryptParams; result: M.SecretDecryptResult };
  /** Reads the OS idle time. */
  "power/idleTime": { params: M.CoreRequestParams; result: M.PowerIdleTimeResult };
  /** Opens a plugin auth window. */
  "ui/authWindow.open": { params: M.PluginWindowParams; result: JsonValue };
  /** Opens a plugin link window. */
  "ui/linkWindow.open": { params: M.PluginWindowParams; result: null };
  /** Opens a partition viewer window. */
  "ui/partitionViewer.open": { params: M.PluginWindowParams; result: null };
  /** Updates a main-owned floating dock slot or its appearance. */
  "ui/dock": { params: M.DockCommandParams; result: M.DockCommandResult };
  /** Clears a session partition's storage. */
  "ui/partition.clear": { params: M.UiPartitionClearParams; result: null };
  /** Opens an OAuth window. */
  "ui/oauth.open": { params: M.OAuthPresentationParams; result: "window-closed" | "timeout" | "crashed" | "browser-unavailable" | "load-failed" | "failed" | null };
  /** Shows a device-code prompt. */
  "ui/deviceCode.show": { params: M.PluginWindowParams; result: null };
  /** Reports whether the current desktop can display a device code. */
  "ui/deviceCode.available": { params: M.CoreRequestParams; result: boolean };
  /** Opens a URL in the OS browser. */
  "ui/openExternal": { params: M.UiOpenExternalParams; result: null };
  /** Opens a folder the core made in the system's file manager; false when that failed. */
  "ui/openPath": { params: M.UiOpenPathParams; result: boolean };
  /** Types a command into a terminal session main owns. */
  "terminal/type": { params: M.TerminalTypeParams; result: JsonValue };
  /** Waits for a terminal disclosure. */
  "terminal/disclosure.wait": { params: M.TerminalDisclosureWaitParams; result: JsonValue };
  /** Relaunches the app, as plugin install flows require. */
  "app/relaunch": { params: M.CoreRequestParams; result: null };
}

/** Notifications the core sends to main. */
export interface CoreToMainNotifications {
  /** The core's services are ready. */
  "core/ready": M.CoreReadyParams;
  /** Boot progress. */
  "core/bootStatus": M.CoreBootStatusParams;
  /** One canonical conversation event of a turn. */
  "turn/event": M.TurnEventParams;
  /** A loop's input queue changed. */
  "turn/queue": M.TurnQueueParams;
  /** A turn settled. */
  "turn/completed": M.TurnCompletedParams;
  /** The settings the core owns changed. */
  "settings/changed": M.SettingsChangedParams;
  /** The saved shortcut or login item changed; the operating system must follow. */
  "app/startup": M.AppStartupParams;
  /** A subscription runtime's status changed. */
  "subscription/changed": M.SubscriptionChangedParams;
  /** A permission state that windows show changed. */
  "permission/changed": M.PermissionChangedParams;
  /** An MCP server disconnected. */
  "mcp/serverDisconnected": M.McpServerDisconnectedParams;
  /** An installed extension, or what it runs, changed. */
  "extension/changed": M.ExtensionChangedParams;
  /** Something the user keeps in Ave changed; windows read it again or take the payload. */
  "state/changed": M.StateChangedParams;
  /** How far a memory map or model request is. */
  "memory/progress": M.MemoryProgressParams;
  /** Cancels a request the core sent earlier. */
  "$/cancelRequest": M.CancelRequestParams;
  /** One fragment on a dedicated loopback call. */
  "$/chunk": M.LoopbackChunkParams;
}

/** Which end wrote a frame. */
export type CoreSender = "main" | "core";

export type CoreRequestsFrom<S extends CoreSender> = S extends "main" ? MainToCoreRequests : CoreToMainRequests;
export type CoreNotificationsFrom<S extends CoreSender> = S extends "main" ? MainToCoreNotifications : CoreToMainNotifications;

type NameTable<T> = { readonly [K in keyof T]: true };

const MAIN_TO_CORE_REQUESTS = {
  initialize: true,
  "core/ping": true,
  "core/windowsQuery": true,
  "core/windowsProfile": true,
  "core/windowsLocalApi": true,
  "core/windowsRemoteTurn": true,
  "core/windowsTurn": true,
  "core/sessionTurn": true,
  "core/sessionLocalApi": true,
  "core/sessionRemoteTurn": true,
  "core/sessionPolicy": true,
  "core/windowsSessionSearch": true,
  "core/windowsSessionIndex": true,
  "core/windowsPolicy": true,
  "core/windowsConfiguration": true,
  "core/shutdown": true,
  "thread/list": true,
  "thread/read": true,
  "thread/start": true,
  "thread/open": true,
  "thread/archive": true,
  "thread/replay": true,
  "turn/start": true,
  "turn/steer": true,
  "turn/cancel": true,
  "turn/input": true,
  "approval/answer": true,
  "effect/check": true,
  "question/answer": true,
  "browser/site.authorize": true,
  "settings/get": true,
  "settings/patch": true,
  "app/invoke": true,
} as const satisfies NameTable<MainToCoreRequests>;

const MAIN_TO_CORE_NOTIFICATIONS = {
  initialized: true,
  "surface/attached": true,
  "surface/detached": true,
  "surface/unresponsive": true,
  "surface/responsive": true,
  "surface/focused": true,
  "browser/handback": true,
  "browser/action.target": true,
  "notify/activated": true,
  "power/changed": true,
  "terminal/blocks": true,
  "app/state": true,
  "$/ack": true,
  "$/cancelRequest": true,
  "$/chunk": true,
  "ui/deviceCode.ready": true,
  "ui/audioCapture.event": true,
  "ui/dock.changed": true,
} as const satisfies NameTable<MainToCoreNotifications>;

const CORE_TO_MAIN_REQUESTS = {
  "core/ping": true,
  "card/show": true,
  "card/retire": true,
  "surface/waitResponsive": true,
  "ui/overlay.deliver": true,
  "ui/alert.render": true,
  "ui/audioCapture.list": true,
  "ui/audioCapture.start": true,
  "ui/audioCapture.stop": true,
  "ui/partition.cookies": true,
  "browser/tabs.query": true,
  "browser/tabs.op": true,
  "browser/action": true,
  "browser/code.call": true,
  "dialog/pickFolders": true,
  "dialog/pickFiles": true,
  "dialog/pickSavePath": true,
  "dialog/message": true,
  "notify/initialize": true,
  "net/resolveProxy": true,
  "secret/available": true,
  "notify/show": true,
  "secret/encrypt": true,
  "secret/decrypt": true,
  "power/idleTime": true,
  "ui/authWindow.open": true,
  "ui/linkWindow.open": true,
  "ui/partitionViewer.open": true,
  "ui/dock": true,
  "ui/partition.clear": true,
  "ui/oauth.open": true,
  "ui/deviceCode.show": true,
  "ui/deviceCode.available": true,
  "ui/openExternal": true,
  "ui/openPath": true,
  "terminal/type": true,
  "terminal/disclosure.wait": true,
  "app/relaunch": true,
} as const satisfies NameTable<CoreToMainRequests>;

const CORE_TO_MAIN_NOTIFICATIONS = {
  "core/ready": true,
  "core/bootStatus": true,
  "turn/event": true,
  "turn/queue": true,
  "turn/completed": true,
  "settings/changed": true,
  "app/startup": true,
  "subscription/changed": true,
  "permission/changed": true,
  "mcp/serverDisconnected": true,
  "extension/changed": true,
  "state/changed": true,
  "memory/progress": true,
  "$/cancelRequest": true,
  "$/chunk": true,
} as const satisfies NameTable<CoreToMainNotifications>;

/** Method names per sender and kind, as the decoder and the schema generator read them. */
export const CORE_METHOD_NAMES: {
  readonly [S in CoreSender]: { readonly request: readonly string[]; readonly notification: readonly string[] };
} = {
  main: {
    request: Object.keys(MAIN_TO_CORE_REQUESTS),
    notification: Object.keys(MAIN_TO_CORE_NOTIFICATIONS),
  },
  core: {
    request: Object.keys(CORE_TO_MAIN_REQUESTS),
    notification: Object.keys(CORE_TO_MAIN_NOTIFICATIONS),
  },
};
