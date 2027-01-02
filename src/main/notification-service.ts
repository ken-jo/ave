import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { surfaceForContents } from "./approval-surfaces.js";
import type { SurfaceRef } from "../permissions/approval-surface-registry.js";
import { logPermissionEvent } from "../lib/permission-log.js";
import type { MainWindow } from "./main-window-host.js";
import { showMainWindowFromNotification } from "./main-window-presentation.js";
// Host lifecycle events enter window notification history; unfocused events additionally use OS delivery. Requests use their cards in-app.
// Audit metadata only, never body text; test mode and pre-ready calls have no side effects.
import type { ActivationArguments, WebContents } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import { createLogger } from "../lib/logger.js";
import { capTitle, notificationTexts, stripControlChars, truncateBody } from "../shared/notification-preview.js";
import { errorMessage } from "../shared/error-message.js";
import { noticeOpensPlace, NOTIFICATION_BODY_MAX_CHARS, NOTIFICATION_HISTORY_LIMIT } from "../shared/notification-types.js";
import type { NotificationKind, NotificationContextRef, NotificationToastPayload as ToastPayload } from "../shared/notification-types.js";
export type { NotificationKind, NotificationContextRef } from "../shared/notification-types.js";
const log = createLogger("ave");

// Closed enumeration of valid `NotificationKind` values. Exported so IPC handlers can validate untrusted renderer payloads without re-listing the kinds
// inline. The `plugin` kind remains available to explicit plugin notification requests.
export const NOTIFICATION_KINDS: ReadonlySet<NotificationKind> = new Set([
  "turn-end",
  "turn-failed",
  "routine",
  "ask-user",
  "approval",
  "plugin",
  "alert",
  "system",
]);

export interface FireOptions {
  kind: NotificationKind;
  title: string;
  // Raw text — service caps at 80 chars + ellipsis; the inbox row gets the rest.
  body: string;
  // The file this notice is about, such as a kept copy: the inbox row offers to show it in its folder.
  file?: string;
  contextRef?: NotificationContextRef;
  // Approval defaults true; rest default false.
  urgent?: boolean;
  // Opt out of the focus-suppression gate. When true, the OS notification fires regardless of focus state. Other kinds follow `urgent` for sound; turn-end
  // and approval are always silent, because the renderer's accessibility signals own those sounds.
  bypassFocusGate?: boolean;
  // Keep the in-app toast until the user dismisses it, instead of letting it time out. The OS path ignores it. Used for `high` priority alerts.
  sticky?: boolean;
}

// Host notification delivery belongs only to trusted window chrome.
export const IPC_NOTIFICATION_TOAST = CHANNELS.notification.toast;
// IPC channel — renderer → main; fired when the user clicks an in-app toast (via the renderer's status-bar bridge) or when an OS notification's click
// handler triggers focus.
export const IPC_NOTIFICATION_CLICKED = CHANNELS.notification.clicked;

// Cooldowns reset on restart and bound bursts; zero-cooldown lifecycle kinds always fire.
const COOLDOWN_MS_BY_KIND: Record<NotificationKind, number> = {
  "turn-end": 30_000,
  // Apart from turn-end, so a success just before cannot hide a failure; a session goal can fail many rounds in a row.
  "turn-failed": 30_000,
  approval: 2_000,
  routine: 0,
  "ask-user": 0,
  // Explicit plugin notifications retain a 5s cooldown. It is lower than turn-end so unrelated plugin requests are not coalesced for long.
  plugin: 5_000,
  alert: 5_000,
  system: 0,
};

// Kinds whose sound is a renderer accessibility signal (`src/shared/accessibility-signals.ts`); their OS banners are silent.
const SIGNAL_OWNED_SOUND_KINDS: ReadonlySet<NotificationKind> = new Set(["turn-end", "turn-failed", "approval"]);

// Minimal Electron Notification surface used by the service. Exposed as an injectable factory so tests can stub it without spinning Electron.
interface NotificationLike {
  show(): void;
  on(event: "click", handler: () => void): void;
}

type NotificationActivationRegistration = (
  handler: (details: ActivationArguments) => void,
) => void;

export interface NotificationServiceOptions {
  // Read the OS notification master at delivery time for turn-end cues.
  isOsNotificationsEnabled?: () => boolean;
  // Live MainWindow getter. Service tolerates null (e.g. window closed).
  getMainWindow: () => MainWindow | null;
  notificationFactory?: (opts: {
    title: string;
    body: string;
    silent: boolean;
    urgency: "normal" | "critical" | "low";
  }) => NotificationLike;
  // Persisted or cold-start notifications need the central activation bridge in addition to per-instance clicks.
  // Undefined selects the default handler; null disables registration for tests.
  notificationActivationRegistration?: NotificationActivationRegistration | null;
  isReady?: () => boolean;
  // Test override of NODE_ENV check. Default: read process.env.NODE_ENV.
  isTestEnv?: () => boolean;
  // Detect focus across every live app window so focused auxiliary viewers do not trigger an OS notification.
  isAnyWindowFocused?: () => boolean;
}

function defaultIsTestEnv(): boolean {
  return process.env.NODE_ENV === "test";
}

function unavailableNotificationFactory(): never {
  throw new Error("desktop-notification-unavailable");
}

/** There, below Ave's home, and reached without a link: each step is looked at itself and must be a folder, the last one a file or a folder. */
function isPlainPathInHome(path: string): boolean {
  const home = resolve(aveHome());
  const inside = relative(home, resolve(path));
  if (inside === "" || isAbsolute(inside)) return false;
  const steps = inside.split(sep);
  let at = home;
  try {
    return steps.every((step, index) => {
      if (step === "..") return false;
      at = join(at, step);
      const entry = lstatSync(at);
      return entry.isDirectory() || (index === steps.length - 1 && entry.isFile());
    });
  } catch {
    return false;
  }
}

export class NotificationService {
  private readonly getMainWindow: () => MainWindow | null;

  private readonly notificationFactory: NonNullable<NotificationServiceOptions["notificationFactory"]>;
  private readonly isOsNotificationsEnabled: () => boolean;
  private readonly isReady: () => boolean;
  private readonly isTestEnv: () => boolean;
  private readonly isAnyWindowFocused: () => boolean;
  // Use monotonic time for cooldowns to survive wall-clock jumps; audit timestamps remain wall-clock time.
  private readonly lastFiredAt = new Map<NotificationKind, number>();
  private readonly historyRecords: ToastPayload[] = [];
  private readonly historyFiles = new Map<string, string>();
  private historySequence = 0;
  private historySubscriber: WebContents | null = null;
  private readonly observedHistoryContents = new WeakSet<WebContents>();

  constructor(opts: NotificationServiceOptions) {
    this.getMainWindow = opts.getMainWindow;
    this.notificationFactory = opts.notificationFactory ?? unavailableNotificationFactory;
    this.isOsNotificationsEnabled = opts.isOsNotificationsEnabled ?? (() => true);
    this.isReady = opts.isReady ?? (() => false);
    this.isTestEnv = opts.isTestEnv ?? defaultIsTestEnv;
    this.isAnyWindowFocused = opts.isAnyWindowFocused ?? (() => false);

    const activationRegistration = opts.notificationActivationRegistration;
    if (activationRegistration && !this.isTestEnv()) {
      try {
        activationRegistration((details) => {
          this.handleNotificationActivation(details);
        });
      } catch (err) {
        log.warn(
          "notification activation handler registration failed: %s",
          (err as Error).message,
        );
      }
    }
  }

  /** Only the current main renderer may restore session history after installing its listener. */
  setHistorySubscriber(target: WebContents, ready: boolean): boolean {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents !== target || target.isDestroyed()) return false;
    if (!ready) {
      if (this.historySubscriber === target) this.historySubscriber = null;
      return true;
    }
    if (!this.observedHistoryContents.has(target)) {
      this.observedHistoryContents.add(target);
      target.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace && this.historySubscriber === target) this.historySubscriber = null;
      });
      target.on("render-process-gone", () => {
        if (this.historySubscriber === target) this.historySubscriber = null;
      });
      target.once("destroyed", () => {
        if (this.historySubscriber === target) this.historySubscriber = null;
      });
    }
    this.historySubscriber = target;
    for (const payload of this.historyRecords) {
      try {
        target.send(IPC_NOTIFICATION_TOAST, payload);
      } catch (err) {
        this.historySubscriber = null;
        log.warn("notification history replay failed: %s", errorMessage(err));
        break;
      }
    }
    return true;
  }

  private retainHistory(payload: ToastPayload): void {
    this.historyRecords.push(payload);
    if (this.historyRecords.length <= NOTIFICATION_HISTORY_LIMIT) return;
    const dropped = this.historyRecords.shift();
    if (dropped) this.historyFiles.delete(dropped.id);
  }

  /** The file a recorded notice is about: `null` when it can no longer be shown, `undefined` for a notice without one. */
  noticeFile(id: string): string | null | undefined {
    const file = this.historyFiles.get(id);
    return file === undefined || isPlainPathInHome(file) ? file : null;
  }

  // Never let dependency, window, or delivery failures escape fire(); passive cues must not interrupt host lifecycle. Returns the window that received
  // the history record, so a caller can retract it there, including when an OS notification also fired.
  fire(opts: FireOptions): SurfaceRef | null {
    return this.deliver(opts).toast ?? null;
  }

  deliver(opts: FireOptions): { accepted: boolean; toast?: SurfaceRef } {
    // Captured outside the try: a toast already on screen stays retractable even if a later step (the audit) throws.
    let toast: SurfaceRef | undefined;
    try {
      const accepted = this.fireUnguarded(opts, (target) => { toast = surfaceForContents(target) ?? undefined; });
      return { accepted, ...(toast !== undefined ? { toast } : {}) };
    } catch (err) {
      // Delivery failure must never propagate into the calling flow. The inner OS/toast paths already degrade individually; this catch is the structural
      // backstop for everything else (probe callbacks, window races, sanitizer edge cases).
      log.warn("notification fire failed: %s", (err as Error)?.message ?? String(err));
      return { accepted: false, ...(toast !== undefined ? { toast } : {}) };
    }
  }

  private fireUnguarded(opts: FireOptions, onToast: (target: WebContents) => void): boolean {
    // Test-mode + pre-ready hard guard — never pop a notification before the app is ready or inside a vitest run.
    if (this.isTestEnv() || !this.isReady()) return false;

    const win = this.getMainWindow();
    const focusGateActive = !opts.bypassFocusGate && this.canShowToast(win);
    // The master setting stops every OS notification. A turn's outcome is always recorded in history, and its OS cue remains background-only.
    const turnOutcome = opts.kind === "turn-end" || opts.kind === "turn-failed";
    const osSuppression = !this.isOsNotificationsEnabled() ? "os-notifications-disabled"
      : turnOutcome && focusGateActive ? "foreground" : undefined;

    // Audit cooldown suppression; bypass escapes it while consuming the next slot. History-only completions leave the OS slot untouched.
    // Use monotonic elapsed time so clock changes cannot suppress later notifications.
    const cooldownMs = COOLDOWN_MS_BY_KIND[opts.kind] ?? 0;
    if (cooldownMs > 0 && !(turnOutcome && osSuppression !== undefined)) {
      const last = this.lastFiredAt.get(opts.kind) ?? 0;
      const now = performance.now();
      const elapsedMs = now - last;
      if (last !== 0 && elapsedMs < cooldownMs && opts.bypassFocusGate !== true) {
        this.logSuppression(opts.kind, elapsedMs);
        return false;
      }
      this.lastFiredAt.set(opts.kind, now);
    }

    // Every surface shows the body as a one-line plain preview: strip markup and fold line breaks before the visible-text cap.
    const cleanTitle = capTitle(opts.title);
    const { preview: truncatedPlainBody, detail: fullText } = notificationTexts(opts.body);
    // Critical bypass implies urgency unless the caller explicitly sets urgent:false.
    const urgent =
      opts.urgent ??
      (opts.kind === "approval" || opts.bypassFocusGate === true);

    if (focusGateActive && (opts.kind === "approval" || opts.kind === "ask-user")) {
      // The request card owns attention; hidden cards already have a pending-answer indicator.
      this.logDelivery("in-app", opts.kind, "card");
      return true;
    }

    // The session ring survives renderer replacement; delivery does not remove records.
    let recorded = false;
    if (opts.kind !== "approval" && opts.kind !== "ask-user") {
      // No button for a path it could not show.
      const file = opts.file !== undefined && isPlainPathInHome(opts.file) ? opts.file : undefined;
      const detail = noticeOpensPlace(opts) ? undefined : fullText;
      const payload: ToastPayload = {
        id: `main:${++this.historySequence}`,
        createdAt: Date.now(),
        kind: opts.kind,
        title: cleanTitle,
        body: truncatedPlainBody,
        ...(detail !== undefined ? { detail } : {}),
        ...(file !== undefined ? { hasFile: true as const } : {}),
        contextRef: opts.contextRef,
        ...(opts.sticky === true ? { sticky: true as const } : {}),
      };
      if (file !== undefined) this.historyFiles.set(payload.id, file);
      this.retainHistory(payload);
      if (!win || win.isDestroyed() || this.historySubscriber !== win.webContents) {
        recorded = true;
      } else {
        try {
          win.webContents.send(IPC_NOTIFICATION_TOAST, payload);
          recorded = true;
          onToast(win.webContents);
        } catch (err) {
          this.historySubscriber = null;
          log.warn("notification history send failed: %s", errorMessage(err));
        }
      }
    }

    if (osSuppression !== undefined && !(focusGateActive && recorded && !turnOutcome)) {
      // A history-only outcome must not consume the OS cooldown or prevent a later background cue.
      this.logSuppression(opts.kind, 0, osSuppression);
      if (recorded) this.logDelivery("in-app", opts.kind);
      return recorded;
    }

    // Focus gating includes every app-owned window; bypass forces OS delivery. A failed foreground record retains the OS fallback.
    if (focusGateActive && recorded) {
      this.logDelivery("in-app", opts.kind);
      return true;
    }
    const osDelivered = this.fireOsNotification(opts, cleanTitle, truncatedPlainBody, urgent);
    if (osDelivered || recorded) this.logDelivery(osDelivered ? "os" : "in-app", opts.kind);
    // OS-selected delivery acknowledges only the OS outcome: a send can precede the renderer subscription during boot.
    return osDelivered;
  }

  // Whether a cue fired now without `bypassFocusGate` would be an in-app toast rather than an OS notification — so a caller can choose between the two
  // before it fires. Never throws, like {@link fire}: a failed window probe reads as "not focused".
  isFocusGateActive(): boolean {
    try {
      return this.canShowToast(this.getMainWindow());
    } catch (err) {
      log.warn("notification focus probe failed: %s", errorMessage(err));
      return false;
    }
  }

  // The main window can show an in-app toast (alive and not minimized, so the user can see it) and some Ave window has focus.
  private canShowToast(win: MainWindow | null): boolean {
    const mainAlive = win !== null && !win.isDestroyed() && !win.isMinimized();
    return mainAlive && this.isAnyWindowFocused();
  }

  private fireOsNotification(opts: FireOptions, title: string, body: string, urgent: boolean): boolean {
    try {
      const n = this.notificationFactory({
        title,
        body,
        // The renderer's accessibility signals own the turn-finished and approval-needed sounds (each user-set to off, when
        // unfocused, or on); an audible OS banner too would sound twice.
        silent: SIGNAL_OWNED_SOUND_KINDS.has(opts.kind) || !urgent,
        urgency: urgent ? "critical" : "normal",
      });
      n.on("click", () => {
        this.restoreMainWindowFromNotification({
          kind: opts.kind,
          contextRef: opts.contextRef,
        });
      });
      n.show();
      return true;
    } catch (err) {
      // OS notification can fail on Linux without libnotify, on Windows without AppUserModelId, etc. Never let a failed notification block the lifecycle event that fired it.
      log.warn(
        "OS notification fire failed: %s",
        (err as Error).message,
      );
      return false;
    }
  }

  private handleNotificationActivation(details: ActivationArguments): void {
    void details;
    this.restoreMainWindowFromNotification();
  }

  private restoreMainWindowFromNotification(payload?: {
    kind: NotificationKind;
    contextRef?: NotificationContextRef;
  }): void {
    // Entirely inside the try — this runs from OS notification click / Action Center activation callbacks, where a throw would surface as an unhandled
    // exception in the main process. `getMainWindow()` is an injected getter and shares fire()'s never-throw contract (#2103).
    try {
      const win = this.getMainWindow();
      if (!win || win.isDestroyed()) return;
      showMainWindowFromNotification(win);
      if (payload) {
        win.webContents.send(IPC_NOTIFICATION_CLICKED, payload);
      }
    } catch (err) {
      log.warn(
        "notification click handler failed: %s",
        (err as Error).message,
      );
    }
  }

  private logDelivery(gate: "os" | "in-app", kind: NotificationKind, surface?: "card"): void {
    logPermissionEvent("notification_created", { kind, gate, surface });
  }

  private logSuppression(
    kind: NotificationKind,
    elapsedMs: number,
    reason: "cooldown" | "foreground" | "os-notifications-disabled" = "cooldown",
  ): void {
    logPermissionEvent("notification_suppressed", { kind, elapsedMs, reasonCode: reason });
  }
}

export const __test = {
  truncateBody,
  capTitle,
  stripControlChars,
  BODY_MAX_CHARS: NOTIFICATION_BODY_MAX_CHARS,
  COOLDOWN_MS_BY_KIND,
};
