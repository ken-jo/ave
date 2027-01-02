// Params and results of every core protocol method, grouped by family.
// Payloads whose shape another module owns (conversation events, approval
// cards, settings snapshots, browser actions, session records) cross as JSON
// objects here; only the fields the contract itself names are typed.
import type { JsonObject, JsonValue } from "./json.js";

// ── Shared ──────────────────────────────────────────────────────────────────

/** A piece of one serialized message on a dedicated, ordered loopback call. */
export interface LoopbackChunkParams {
  readonly offset: number;
  readonly text: string;
}

/** Every request carries a relative deadline; past it the request settles `timeout`. */
export interface CoreRequestParams {
  /** Milliseconds the requester waits for the answer. */
  readonly deadlineMs: number;
}

/** A host-minted reference to bytes held in the session artifact store. Large binary never rides in a frame. */
export interface CoreArtifactRef {
  readonly artifactId: string;
}

/** A presentation surface (window) as the core names it; the generation changes when the window is reused. */
export interface CoreSurfaceRef {
  readonly surfaceId: string;
  readonly generation: number;
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

/** The one parent-port message that hands the core its channel. It is not a JSON-RPC frame. */
export interface CorePortHandoff {
  readonly ave: "port";
  readonly nonce: string;
}

/** Corporate CA trust as main resolved it. */
export interface CoreCorpCa {
  readonly enabled: boolean;
  readonly commonName: string;
  readonly debugLog: boolean;
}

/** Host facts main owns and the core needs at boot. */
export interface CoreHostFacts {
  readonly userDataPath: string;
  readonly resourcePath: string;
  readonly systemLocale: string;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly appVersion: string;
  /** The OS secret backend main's secret store selected. */
  readonly secretBackend: string;
  /** Whether the core should take the single-instance lock. */
  readonly singleInstanceLock: boolean;
  readonly corpCa: CoreCorpCa;
  readonly launch: "interactive" | "headless";
}

/** What main can do for the core. Additive changes go here; breaking changes bump the protocol version. */
export interface CoreMainCapabilities {
  readonly browser: boolean;
  readonly dialogs: boolean;
  /** Which process owns terminal pty sessions. */
  readonly terminal: "main" | "core";
}

export interface InitializeParams extends CoreRequestParams {
  /** Must equal the core's protocol version exactly. */
  readonly protocolVersion: string;
  /** The launch nonce main placed in the core's environment. */
  readonly nonce: string;
  /** Increments on every core start; request ids, pending approvals and surface refs are scoped to it. */
  readonly epoch: number;
  readonly host: CoreHostFacts;
  /** Windows opt-in only. The host binds this epoch to the configuration root encoded as lowercase UTF-16LE hex. */
  readonly windowsConfigurationRoot?: string;
  /** Request session control for this epoch. Policy additionally requires the sessionPolicy capability. */
  readonly sessionControl?: true;
  readonly capabilities: CoreMainCapabilities;
  /** The first core's latched boot confinement verdict, or null on the first start. A restarted core may only narrow it. */
  readonly latchedBootVerdict: JsonObject | null;
}

export interface InitializeResult {
  readonly protocolVersion: string;
  readonly coreVersion: string;
  readonly capabilities: { readonly [name: string]: boolean | string };
  /** `held`, or `refused:<reason>`. */
  readonly instanceLock: string;
}

export interface InitializedParams {
  readonly epoch: number;
}

export interface CoreReadyParams {
  readonly services: "ready";
  readonly bootStatus: JsonObject;
}

export interface CoreBootStatusParams {
  readonly bootStatus: JsonObject;
}

export type CorePingParams = CoreRequestParams;

/** Only dosDevice takes a drive letter and colon. The core reads fresh OS facts. */
export type CoreWindowsQueryParams = CoreRequestParams & (
  | { readonly operation: "dosDevice"; readonly drive: string }
  | { readonly operation: "systemDirectory" | "oemCodePage" }
);

/** A missing mapping is a successful null. OS failures never carry partial data. */
export type CoreWindowsQueryResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly value: null };

export type CoreWindowsLocalApiOperation = "open" | "check" | "close";
export type CoreWindowsRemoteTurnOperation = "register" | "cancel" | "finish";

export type CorePolicyParams = CoreRequestParams & { readonly evidence: string };
export type CorePolicyResult = { readonly decision: string };
export type CoreTurnParams = CoreRequestParams & { readonly sessionId: string; readonly ticket: number };
export type CoreTurnResult = { readonly ticket: number | null };
export type CoreLocalApiParams = CoreRequestParams & { readonly operation: CoreWindowsLocalApiOperation; readonly digest: string };
export type CoreLocalApiResult = { readonly accepted: boolean };
export type CoreRemoteTurnParams = CoreRequestParams & {
  readonly operation: CoreWindowsRemoteTurnOperation;
  readonly binding: string;
  readonly ticket: number;
};

/** A fresh 128-bit lowercase hex transaction binds a prepare to its grant or cancellation. */
export type CoreWindowsConfigurationParams = CoreRequestParams & { readonly transaction: string } & (
  | { readonly operation: "prepare" | "prepareUpload" | "migrate" | "recover" | "transcriptPart" | "settleJournal"; readonly message: string }
  | { readonly operation: "grant" | "cancel" | "sealTranscript" }
);

/** A committed append carries its new file stamp and length. Migration and recovery return their own data. */
export type CoreWindowsConfigurationResult =
  | { readonly transaction: string; readonly status: "uploading" | "settling" | "retained" | "retired" | "ready" | "cancelled" | "refused" | "C" | "B" | "A" | "F" | "X" }
  | { readonly transaction: string; readonly status: "migrated" | "recovered" | "C"; readonly output: string };

export type CoreShutdownParams = CoreRequestParams;

export interface CoreShutdownResult {
  /** What the teardown sealed, settled and stopped. */
  readonly receipt: JsonObject;
}

// ── Threads and turns ───────────────────────────────────────────────────────

/** What a thread request answers, as its channel gives it to the window. A refusal is a reply, not an error. */
export interface ThreadReplyResult {
  readonly reply: JsonObject;
}

export interface ThreadListParams extends CoreRequestParams {
  readonly options: JsonObject;
}

/** Reads the live conversation of a loop, or a saved one by its id. */
export interface ThreadReadParams extends CoreRequestParams {
  readonly loop?: CoreTurnLoop;
  readonly threadId?: string;
  readonly before?: string;
}

export interface ThreadIdParams extends CoreRequestParams {
  readonly threadId: string;
}

export interface ThreadOpenParams extends ThreadIdParams {
  readonly loop: CoreTurnLoop;
}

export interface ThreadStartParams extends CoreRequestParams {
  readonly loop: CoreTurnLoop;
  /** The session options today's session channel takes. */
  readonly options: JsonObject;
}

/**
 * Which conversation loop a turn runs in: `main`, `side`, `pane:<id>` or `group:<id>`.
 * @pattern ^(?:main|side|pane:.+|group:.+)$
 */
export type CoreTurnLoop = "main" | "side" | `pane:${string}` | `group:${string}`;

/** Main's single-use record that the user typed or clicked this. The core spends it on arrival, against the text it received. */
export interface CoreKeyboardIntent {
  readonly intentId: string;
  readonly origin: "user-keyboard";
  readonly textDigest: string;
}

export interface CoreKeyboardProof {
  readonly intent: CoreKeyboardIntent;
  /** The window surface the gesture came from. */
  readonly surface: CoreSurfaceRef;
}

/** A turn the window asks for. Main has checked the sender; `keyboard` in the params proves the gesture. */
export type CoreTurnRequest =
  | { readonly kind: "send"; readonly payload: JsonObject; readonly interrupt?: "check-session" | "take-over"; readonly ownerInput: boolean; readonly typedAfar?: boolean }
  | { readonly kind: "routine"; readonly input: string }
  | { readonly kind: "edit"; readonly messageId: string; readonly text: string }
  | { readonly kind: "continue"; readonly threadId: string }
  /** A side chat send. The core picks the rail or the pane from the surface in the payload. */
  | { readonly kind: "side"; readonly windowId: number; readonly payload: JsonObject }
  | { readonly kind: "retry"; readonly enableThinking?: boolean; readonly thinkingBudgetTokens?: number };

/** The attachments of a send, in order. The core resolves each reference once, for this sender and loop only. */
export interface CoreTurnAttachments {
  readonly senderId: number;
  readonly refs: readonly CoreArtifactRef[];
}

export interface TurnStartParams extends CoreRequestParams {
  readonly loop: CoreTurnLoop;
  readonly request: CoreTurnRequest;
  readonly attachments?: CoreTurnAttachments;
  readonly keyboard?: CoreKeyboardProof;
}

/** Sent when the turn settles; its events arrive on the way as `turn/event`. A refusal is an outcome, not an error. */
export interface TurnStartResult {
  readonly outcome: JsonObject;
}

export interface TurnSteerParams extends CoreRequestParams {
  readonly loop: CoreTurnLoop;
  readonly guidance: string;
  /** The addresses of this computer in the text that were typed in the composer. */
  readonly typedAddresses?: readonly string[];
  /** Present when the text is the user's own words. */
  readonly keyboard?: CoreKeyboardProof;
}

export interface TurnSteerResult {
  readonly outcome: string;
}

/** The side chat is shared by windows, so its callers say which window asks and what they mean. */
export interface CoreSideTurnOwner {
  readonly windowId: number;
  readonly threadId?: string;
  readonly sendRequestId?: string;
}

export interface TurnCancelParams extends CoreRequestParams {
  readonly loop: CoreTurnLoop;
  readonly side?: CoreSideTurnOwner;
}

export interface TurnInputParams extends CoreRequestParams {
  readonly loop: CoreTurnLoop;
  readonly side?: CoreSideTurnOwner;
  readonly command: JsonValue;
  readonly keyboard?: CoreKeyboardProof;
  /** Typed in a window of the owner's other computer; no keyboard proof of this one. */
  readonly typedAfar?: boolean;
}

export interface TurnInputResult {
  readonly reply: JsonObject;
}

/**
 * Every kind of canonical conversation event. The engine's conversation
 * platform protocol owns the kinds; a drift test fails until a kind it adds
 * is listed here too.
 */
export type CoreConversationEventKind =
  | "turn.started"
  | "user.message"
  | "assistant.reasoning.delta"
  | "assistant.text.delta"
  | "assistant.text.replaced"
  | "assistant.round.completed"
  | "tool.started"
  | "tool.completed"
  | "tool.output.delta"
  | "permission.reviewed"
  | "turn.error"
  | "permission.mode.changed"
  | "compaction.started"
  | "resume.progress"
  | "compaction.failed"
  | "compaction.recovery.exhausted"
  | "compaction.completed"
  | "usage.reported"
  | "model.status"
  | "model.fallback"
  | "guidance.applied"
  | "guidance.dropped"
  | "loop.decision"
  | "suggestions.updated"
  | "turn.completed"
  | "privacy.redacted";

/**
 * One canonical conversation event. The contract fixes the discriminant; the
 * engine's conversation platform protocol owns each kind's fields.
 */
export interface CoreConversationEvent {
  readonly kind: CoreConversationEventKind;
  readonly [field: string]: JsonValue;
}

export interface TurnEventParams {
  readonly epoch: number;
  readonly loop: CoreTurnLoop;
  readonly threadId: string;
  /** Absent for an event outside a turn, such as a manual compaction. */
  readonly turnId?: string;
  /** Dense per thread; a reloaded consumer re-requests from its last applied seq. */
  readonly seq: number;
  readonly event: CoreConversationEvent;
}

/** The host-owned input queue of one loop, as its composer shows it. */
export interface TurnQueueParams {
  readonly loop: CoreTurnLoop;
  readonly state: JsonObject;
}

/** The engine turn ended, before its last frames reach the window. Main stops typing for it. */
export interface TurnCompletedParams {
  readonly turnId: string;
}

export interface ThreadReplayParams extends CoreRequestParams {
  readonly threadId: string;
  readonly afterSeq: number;
}

export interface ThreadReplayResult {
  /** A bounded run of events after `afterSeq`. */
  readonly events: TurnEventParams[];
}

// ── Surfaces and approvals ──────────────────────────────────────────────────

export interface SurfaceNoticeParams {
  readonly surface: CoreSurfaceRef;
  readonly kind: "main-window" | "floating-dock";
  readonly windowId: number;
  readonly sessionIds: string[];
  readonly projectRoot?: string;
}

/** Main's proof that a human produced the answer; single use per `(epoch, inputSeq)`. */
export interface CoreNativeInputAttestation {
  readonly kind: "native-input";
  readonly inputSeq: number;
  readonly receivedAt: number;
}

export interface ApprovalAnswerParams extends CoreRequestParams {
  readonly decision: JsonObject;
  readonly answerer: {
    readonly surface: CoreSurfaceRef;
    readonly attestation?: CoreNativeInputAttestation;
  };
}

// ── Browser ─────────────────────────────────────────────────────────────────

export interface BrowserTabsQueryParams extends CoreRequestParams {
  readonly query: JsonObject;
}

export interface BrowserTabsResult {
  readonly tabs: JsonObject[];
}

export interface BrowserTabOpParams extends CoreRequestParams {
  readonly windowId: number;
  readonly op: JsonObject;
}

/** The exact page an action was approved for. Main finds it again and refuses any other. */
export interface BrowserActionTarget {
  readonly windowId: number;
  readonly tabId: string;
  readonly guestId: number;
  readonly actor?: { readonly sessionId: string; readonly directParentSessionId?: string };
  readonly leaseId?: string;
  readonly approval?: { readonly tabId: string; readonly origin: string; readonly documentId: number; readonly controlGeneration: number };
}

export interface BrowserActionParams extends CoreRequestParams {
  readonly target: BrowserActionTarget;
  readonly action: "prepare" | "snapshot" | "readText" | "screenshot" | "capturePreview" | "waitFor" | "hover" | "drag" | "select" | "scroll"
    | "upload" | "click" | "clickAt" | "type" | "pressKey" | "evalPage" | "navigate" | "fetchPage";
  /** `args`: the action's own arguments in order; an absent one is null. */
  readonly input: JsonObject;
  /** Main asks core before each page load and popup of this action. */
  readonly gated?: true;
  /** Main names the element it is about to reach with `browser/action.target`. */
  readonly observed?: true;
}

/** `done`: the action's `value`, and as `page` where an input action left the tab. */
export type BrowserActionResult = { readonly done: JsonObject }
  | { readonly code: string; readonly message: string; readonly committed: boolean };

export interface BrowserObservedTargetParams {
  readonly leaseId: string;
  readonly element: JsonObject;
  readonly downloadUrl?: string;
}

export interface BrowserSiteAuthorizeParams extends CoreRequestParams {
  readonly tabId: string;
  readonly request: JsonObject;
}

export interface BrowserHandbackParams {
  readonly notices: JsonObject[];
}

export interface BrowserCodeCallParams extends CoreRequestParams {
  readonly call: JsonObject;
}

// ── Dialogs, notifications, settings, secrets, power ────────────────────────

export interface DialogPickParams extends CoreRequestParams {
  readonly pluginId?: string;
  readonly parentWindowId?: number;
  /** Title, filters and what may be picked. */
  readonly options?: JsonObject;
}

export interface DialogPickResult {
  readonly paths: string[];
}

export interface DialogSaveParams extends CoreRequestParams {
  readonly parentWindowId?: number;
  readonly options: JsonObject;
}

export interface DialogSaveResult {
  /** Absent when the person cancelled. */
  readonly path?: string;
}

export interface DialogMessageParams extends CoreRequestParams {
  readonly parentWindowId?: number;
  readonly message: JsonObject;
}

export interface DialogMessageResult {
  readonly response: number;
}

export interface NotifyShowParams extends CoreRequestParams {
  readonly notification: JsonObject;
}

export interface NotifyShowResult {
  readonly accepted?: boolean;
  readonly toastGeneration?: number;
  readonly toastSurfaceId?: string;
}

export interface NotifyActivatedParams {
  readonly toastSurfaceId: string;
}

export interface SettingsSnapshotResult {
  readonly snapshot: JsonObject;
}

export interface SettingsPatchParams extends CoreRequestParams {
  readonly patch: JsonObject;
  /** Paths of the settings this patch clears. JSON has no "undefined", so a cleared member is named here and left out of the patch. */
  readonly cleared: readonly string[][];
  /** The window layout. Main checks which window sent it and binds its tabs, so it never travels inside the patch. */
  readonly mainLayout?: JsonObject;
}

/** The new snapshot, or the refusal. */
export interface SettingsPatchResult {
  readonly reply: JsonValue;
}

export interface SettingsChangedParams {
  readonly snapshot: JsonObject;
}

/** What the operating system holds for Ave: the global shortcut and the login item. */
export interface AppStartupParams {
  readonly shortcuts: JsonObject;
  readonly launchAtStartup: boolean;
  readonly launchMinimized: boolean;
}

/** A hint that a subscription runtime's status changed: windows read it again. */
export interface SubscriptionChangedParams {
  readonly provider: string;
  readonly revision: number;
}

export interface ResolveProxyParams extends CoreRequestParams {
  readonly url: string;
}

/** Frame logging records method and size only. */
export interface SecretEncryptParams extends CoreRequestParams {
  readonly plaintext: string;
}

export interface SecretEncryptResult {
  readonly ciphertextB64: string;
}

export interface SecretDecryptParams extends CoreRequestParams {
  readonly ciphertextB64: string;
}

export interface SecretDecryptResult {
  readonly plaintext: string;
  readonly shouldReEncrypt: boolean;
}

export interface PowerChangedParams {
  readonly thermalState?: string;
  readonly onBatteryPower?: boolean;
  readonly event: string;
}

export interface PowerIdleTimeResult {
  readonly seconds: number;
}

// ── UI surfaces for plugins ─────────────────────────────────────────────────

export interface UiPartitionClearParams extends CoreRequestParams {
  readonly partition: string;
}

export interface DockAppearance {
  readonly terminalFontFamily: string;
  readonly font?: { readonly family?: string; readonly sizeScale?: number };
}

export interface DockSurfaceDeclaration {
  readonly pluginId: string;
  readonly extensionId: string;
  readonly title: string;
  readonly authStatusTool?: string;
  readonly payload: { serverId: string; generationId: string; resourceUri: string };
}

export type DockCommandParams = CoreRequestParams & (
  | { kind: "attach"; surface: DockSurfaceDeclaration; height?: number; appearance: DockAppearance }
  | { kind: "detach"; panelId: string; reason: "requested" | "plugin-stopped" }
  | { kind: "retitle"; panelId: string; title: string }
  | { kind: "appearance"; appearance: DockAppearance }
);

export type DockCommandResult = { panelId: string; height: number } | { error: string; message: string } | null;

export type DockSlotUpdate =
  | { panelId: string; height: number }
  | { panelId: string; reason: "requested" | "user-closed" | "renderer-gone" | "plugin-stopped" | "host-shutdown" };

export interface UiOpenPathParams extends CoreRequestParams {
  readonly path: string;
}

export interface UiOpenExternalParams extends CoreRequestParams {
  readonly url: string;
}

// ── State the user keeps ────────────────────────────────────────────────────

export interface MemoryProgressParams {
  /** The number main gave the request; main knows the page behind it. */
  readonly request: number;
  readonly of: "build" | "model";
  readonly progress: JsonObject;
}

export type StateChangedParams =
  /** Only "read it again": pairing codes, bot names and conversations stay out of notices. */
  | { readonly change: "telegram" | "tailnetSharing" | "ownComputers" | "prompts" | "workApprovals" | "workTemplates" }
  | { readonly change: "sessionTasks" | "sessionGoal" | "workItem" | "workRunStarted" | "workRunFinished"; readonly payload: JsonObject }
  /** Only for windows whose board shows this project. */
  | { readonly change: "workRunFailed"; readonly payload: { readonly itemId: number; readonly reason: string; readonly at: string }; readonly projectRoot?: string };

// ── MCP, terminal, app state ────────────────────────────────────────────────

export interface McpServerDisconnectedParams {
  readonly serverId: string;
}

/** What changed about the installed extensions, for the windows that list them. */
export type ExtensionChangedParams =
  | { readonly change: "enabled"; readonly payload: { readonly pluginId: string; readonly enabled: boolean } }
  | { readonly change: "uninstalled"; readonly payload: { readonly slug: string; readonly success: boolean; readonly error?: string } }
  | { readonly change: "runtime"; readonly payload: { readonly pluginId: string } }
  /** Installed content or the catalog changed; windows read it again. */
  | { readonly change: "content" | "catalog" }
  | { readonly change: "syncProgress" | "installProgress" | "updates" | "updateStatus"; readonly payload: JsonValue }
  /** What the start-up pass installed, and how it stands. Main keeps both for windows that open later. */
  | { readonly change: "bootInstalls" | "bootstrap"; readonly payload: JsonObject };

export interface TerminalTarget {
  readonly windowId: number;
  readonly tabId: string;
  readonly terminalSessionId: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export interface TerminalRuleVersion {
  readonly filePath: string;
  readonly digest: string | null;
  readonly withheld?: true;
}

/** The shell, directory and control an approved command was sealed to. */
export interface TerminalTypeTarget extends TerminalTarget {
  readonly shell: "zsh" | "bash" | "pwsh";
  readonly cwd: string;
  readonly physicalCwd: string;
  readonly cwdDevice: string;
  readonly cwdInode: string;
  readonly controlGeneration: number;
}

export interface TerminalTypeParams extends CoreRequestParams {
  readonly target: TerminalTypeTarget;
  readonly command: string;
  /** Main refuses each write once one of these files changed. */
  readonly rules: readonly TerminalRuleVersion[];
}

export interface TerminalDisclosureWaitParams extends CoreRequestParams {
  readonly target: TerminalTarget;
  readonly blockId: number;
  readonly waitMs: number;
}

export interface TerminalBlocksParams {
  readonly sessionId: string;
  readonly blocks: JsonObject[];
}

export interface AppStateParams {
  readonly shutdownStarted: boolean;
  readonly updateInstallIntent: boolean;
  readonly relaunchPending: boolean;
}

export interface AppInvokeParams extends CoreRequestParams {
  /** An app command id from the shared app command table. */
  readonly commandId: string;
  readonly args: JsonObject;
  /** Present for a command only the user may give; its digest covers the command id and the arguments. */
  readonly keyboard?: CoreKeyboardProof;
}

/** A permission state windows show has changed. Except for the mode and the suggestion it is a hint: windows read again. */
export type PermissionChangedParams =
  | { readonly change: "config" | "sandbox" | "home-trust" }
  | { readonly change: "mode"; readonly mode: string }
  | { readonly change: "review-suggestion"; readonly suggestion: JsonObject };

// ── Flow control ────────────────────────────────────────────────────────────

export interface AckParams {
  /** The highest non-terminal notification seq main has applied. */
  readonly seq: number;
}

export interface CancelRequestParams {
  readonly id: string | number;
}

export interface PluginWindowParams extends CoreRequestParams {
  readonly options: JsonObject;
}

export interface PartitionCookiesParams extends UiPartitionClearParams {
  readonly url: string;
  readonly format: "cookies" | "header";
}

export interface CardPresentationParams extends CoreRequestParams {
  readonly target: CoreSurfaceRef;
  readonly kind: "approval" | "question";
  readonly card: JsonObject;
}

export interface CardRetirementParams extends CoreRequestParams {
  readonly target: CoreSurfaceRef;
  readonly kind: "approval" | "question";
  readonly requestId: string;
  readonly resolution?: "desk" | "tailnet-surface" | "expired";
}

export interface EffectCheckParams extends CoreRequestParams {
  readonly requestId: number;
  /** A page the effect would load, or open as a popup. Absent, the request itself is checked again. */
  readonly question?: { readonly url: string; readonly popup?: true };
}

export interface QuestionAnswerParams extends CoreRequestParams {
  readonly target: CoreSurfaceRef;
  readonly response: JsonObject;
}

export interface SurfaceRecoveryParams extends CoreRequestParams {
  readonly target: CoreSurfaceRef;
}

export interface OAuthPresentationParams extends CoreRequestParams {
  readonly url: string;
  readonly configPath?: string;
}

export interface AudioCaptureStartResult {
  readonly captureId: string;
  readonly opened: { readonly microphone: boolean; readonly systemAudio: boolean };
}

export interface AudioCaptureEventParams {
  readonly event: JsonObject;
}
