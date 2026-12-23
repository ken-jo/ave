import { errorMessage } from "../shared/error-message.js";
import { execFile } from "node:child_process";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { CHANNELS } from "../contract/app-contract.js";
import { createRequire } from "node:module";
import { app, shell } from "electron";
import { showNativeMessage } from "./desktop-approval-presentation.js";
import type { BaseWindow, IpcMain, IpcMainInvokeEvent, Session } from "electron";
import { auditUnauthorized, validateHostRendererSender } from "../ipc/gated.js";
import { createLogger } from "../lib/logger.js";
import { t } from "../i18n/index.js";
import type { AppUpdateCheckResult } from "../shared/restart-settings.js";
import type { UpdateState } from "../shared/update-state.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { compareSemver, isStableSemver, SEMVER_CORE_PATTERN } from "../shared/semver-compare.js";
import {
  beginAppUpdateInstallRequest,
  clearAppUpdateInstallRequested,
} from "./app-update-install-intent.js";
import { hasPluginInstallInFlight } from "../plugins/install-lifecycle.js";
import { isAppRelaunchRequested, onAppRelaunchChanged } from "./app-relaunch-state.js";
export type { UpdateState };
const log = createLogger("auto-updater");

const _require = createRequire(import.meta.url);

export interface AutoUpdaterDeps {
  // Read all live main windows per broadcast; the boot window may close while others remain.
  getWindows: () => Array<BaseWindow & { readonly webContents: import("electron").WebContents }>;
  // The window the install confirmation is parented to — the one in use — or null.
  getDialogParent: () => BaseWindow | null;
  isEnabled: () => boolean;
  // Signs the updater's session in to a proxy that asks for a password; does nothing without one.
  signInToProxy?: (session: Session) => Promise<void>;
  // Injectable updater (test seam). In production we dynamically require `electron-updater` so unit tests don't need the native dep.
  updaterFactory?: () => UpdaterLike;
  // Test seam for the native destructive-action confirmation dialog.
  confirmInstallForTest?: () => Promise<boolean>;
  // Production self-install capability requires a signing probe; tests inject the result across unsigned platforms.
  canSelfInstall?: () => boolean | Promise<boolean>;
  // Test seam for opening the manual-update guide. Defaults to shell.openExternal.
  openExternal?: (url: string) => void;
  // Persisted app-update skip state. Exact-version only; a newer version surfaces again.
  getSkippedVersion?: () => string | undefined;
  setSkippedVersion?: (version: string) => Promise<void> | void;
  // Use the shared running-version source; injection lets tests offer an older feed version.
  getRunningVersion?: () => string;
  client?: Pick<NodeJS.Process, "platform" | "arch">;
}

interface UpdateFeed {
  version: string;
  files?: Array<{ url: string }>;
}

// Minimal surface of electron-updater.autoUpdater we rely on.
export interface UpdaterLike {
  on(event: "update-available", cb: (info: UpdateFeed) => void): void;
  on(event: "update-not-available", cb: (info: { version: string }) => void): void;
  on(event: "download-progress", cb: (p: { percent: number; transferred: number; total: number }) => void): void;
  on(event: "update-downloaded", cb: (info: { version: string }) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "login", cb: (auth: unknown, answer: () => void) => void): void;
  // The updater's own session.
  netSession?: Session;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
  // Hardening: explicit anti-downgrade + channel pin + manual-download flag. Optional on the type so tests can pass minimal fakes.
  allowDowngrade?: boolean;
  allowPrerelease?: boolean;
  isUpdateSupported?: (info: UpdateFeed) => boolean | Promise<boolean>;
  channel?: string;
  // When false (our choice), `checkForUpdates` only detects — caller must invoke `downloadUpdate()` explicitly. Default in electron-updater is `true`,
  // which would silently fetch ~100MB on every app start.
  autoDownload?: boolean;
  autoInstallOnAppQuit?: boolean;
}

// Keep the last good state on transient feed or download errors; log failures without inventing a renderer state.

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

// macOS self-install requires matching developer signing; unsigned builds need manual installation. Cache the immutable running signature.
let _canSelfInstall: Promise<boolean> | undefined;
function canSelfInstall(platform: NodeJS.Platform): boolean | Promise<boolean> {
  if (platform !== "darwin") return true;
  _canSelfInstall ??= new Promise<boolean>((resolve) => {
    execFile("/usr/bin/codesign", ["-dv", "--verbose=2", app.getPath("exe")], {
      encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.globalCeilingMs, killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      // The report normally arrives on stderr. A failed or timed-out probe may have written a partial report.
      resolve(!error && /Authority=Developer ID Application/.test(stdout + stderr));
    });
  }).catch(() => false);
  return _canSelfInstall;
}

// Ave homepage — hosts the manual update guide (download + replace steps). Opening it is the unsigned-build fallback for "apply update": the user
// finishes their work, quits, and follows the guide there since the app can't self-install an unsigned macOS build.
const UPDATE_GUIDE_URL = "https://ave.agent-connector.ai";

function isClientZip(file: { url: string }, arch: string): boolean {
  if (arch !== "arm64" && arch !== "x64") return false;
  const url = URL.parse(file.url, "https://localhost");
  const filename = url?.pathname.split("/").at(-1)?.toLowerCase();
  return filename?.match(/-(arm64|x64)(?:-mac)?\.zip$/u)?.[1] === arch;
}

function feedMatchesClientArch(files: UpdateFeed["files"], platform: NodeJS.Platform, arch: string): boolean {
  return platform !== "darwin" || files?.some((file) => isClientZip(file, arch)) === true;
}

export function createAutoUpdater(deps: AutoUpdaterDeps): {
  start: () => void;
  stop: () => void;
  triggerCheck: () => Promise<void>;
  // Expose private updater operations and IPC wrappers only for gate tests; registered handlers remain runtime authority.
  _testOnly: {
    checkNow: () => Promise<AppUpdateCheckResult>;
    ipcCheckNow: (event: IpcMainInvokeEvent) => Promise<AppUpdateCheckResult>;
    downloadNow: () => Promise<{ ok: boolean; reason?: string }>;
    installNow: () => Promise<{ ok: boolean; reason?: string }>;
    ipcDownloadNow: (event: IpcMainInvokeEvent) => Promise<{ ok: boolean; reason?: string }>;
    ipcInstallNow: (event: IpcMainInvokeEvent) => Promise<{ ok: boolean; reason?: string }>;
    ipcSkipVersion: (event: IpcMainInvokeEvent) => Promise<{ ok: boolean; reason?: string }>;
    skipVersion: () => Promise<{ ok: boolean; reason?: string }>;
    confirmInstall: () => Promise<{ confirmed: boolean }>;
    getState: () => UpdateState;
  };
} {
  let timer: NodeJS.Timeout | undefined;
  let updater: UpdaterLike | null = null;
  let wired = false;
  let lastState: UpdateState = { kind: "idle" };
  let latestFeed: UpdateFeed | undefined;
  let downloadingFeed: UpdateFeed | undefined;
  let installInProgress = false;
  let pendingSignature: symbol | undefined;
  let autoInstallOnAppQuit: boolean | undefined;
  let downloadedVersionEligible = false;
  let unsubscribeRelaunch: (() => void) | undefined;
  const { platform, arch } = deps.client ?? process;

  const loadUpdater = (): UpdaterLike | null => {
    if (updater) return updater;
    try {
      updater = deps.updaterFactory
        ? deps.updaterFactory()
        : (_require("electron-updater").autoUpdater as UpdaterLike);
      return updater;
    } catch (err) {
      log.warn("electron-updater unavailable: %s", (err as Error).message);
      return null;
    }
  };

  const broadcast = (state: UpdateState): void => {
    lastState = state;
    for (const win of deps.getWindows()) {
      try {
        if (win.isDestroyed()) continue;
        win.webContents.send(CHANNELS.update.state, state);
      } catch (err) {
        log.warn("state broadcast failed: %s", (err as Error).message);
      }
    }
  };

  const onGetState = (): UpdateState => lastState;

  const skippedVersion = (): string | undefined => {
    const value = deps.getSkippedVersion?.()?.trim();
    return value ? value : undefined;
  };

  const isSkippedVersion = (version: string): boolean => skippedVersion() === version.trim();

  const runningVersion = (): string => deps.getRunningVersion?.() ?? getAveAppVersion();

  // Require a provably newer version against the app’s version authority; feed labels and allowDowngrade alone do not prevent stale offers.
  // An unparseable running version refuses the offer.
  const isNewerThanRunning = (version: string): boolean => {
    const running = runningVersion();
    if (!SEMVER_CORE_PATTERN.test(running)) {
      log.warn(
        "update v%s refused: the running version (%s) is not a version this host can compare",
        version,
        running,
      );
      return false;
    }
    return compareSemver(version.trim(), running) > 0;
  };

  const broadcastOrSkip = (state: UpdateState): void => {
    if (state.kind === "available" || state.kind === "downloaded") {
      if (!isStableSemver(state.version)) {
        log.warn("update v%s refused: the stable feed requires a stable version", state.version);
        broadcast({ kind: "idle" });
        return;
      }
      if (!isNewerThanRunning(state.version)) {
        log.warn(
          "update v%s refused: not newer than the running v%s",
          state.version,
          runningVersion(),
        );
        broadcast({ kind: "idle" });
        return;
      }
      if (isSkippedVersion(state.version)) {
        log.info("update v%s hidden because the user skipped this version", state.version);
        broadcast({ kind: "idle" });
        return;
      }
    }
    broadcast(state);
  };

  const refreshQuitInstall = (u: UpdaterLike): void => {
    u.autoInstallOnAppQuit = downloadedVersionEligible && !isAppRelaunchRequested()
      ? autoInstallOnAppQuit
      : false;
  };

  const wire = (u: UpdaterLike) => {
    if (!wired) autoInstallOnAppQuit = u.autoInstallOnAppQuit;
    if (!unsubscribeRelaunch) {
      unsubscribeRelaunch = onAppRelaunchChanged(() => refreshQuitInstall(u));
    }
    if (wired) return;
    wired = true;
    // Reject downgrades and pin the stable channel: feed integrity alone cannot prevent forged older metadata or channel redirection.
    u.channel = "latest";
    u.allowDowngrade = false;
    u.allowPrerelease = false;
    const isUpdateSupported = u.isUpdateSupported?.bind(u);
    // The generic feed may contain any SemVer. This hook runs before the library caches the offer.
    u.isUpdateSupported = (info) => isStableSemver(info.version)
      && isNewerThanRunning(info.version)
      && (isUpdateSupported?.(info) ?? true);
    // 사용자 명시 클릭 전엔 다운로드 금지 — electron-updater의 default (autoDownload=true) 를 끄지 않으면 checkForUpdates 가 새 버전을 감지한 즉시 ~100MB 를 백그라운드로 받아버린다.
    u.autoDownload = false;
    // The updater waits for this answer. Its session has signed in by now, so a question means that no password helps.
    u.on("login", (_auth, answer) => answer());
    u.on("update-available", (info) => {
      latestFeed = info;
      if (!feedMatchesClientArch(info.files, platform, arch)) {
        log.info("update v%s has no ZIP for %s", info.version, arch);
        return;
      }
      log.info("update-available: v%s", info.version);
      broadcastOrSkip({ kind: "available", version: info.version });
    });
    u.on("update-not-available", (info) => {
      log.info("update-not-available: at v%s", info.version);
      // No state change — keep whatever the user last saw (e.g. a previously-detected available update across reconnects).
    });
    u.on("download-progress", (p) => {
      // Broadcast progress only during a user-gated download; updater probe events otherwise have no version to display.
      if (downloadingFeed && downloadingFeed !== latestFeed) return;
      if (lastState.kind !== "downloading" && lastState.kind !== "available") {
        return;
      }
      const version = (lastState as { version: string }).version;
      broadcast({ kind: "downloading", version, percent: Math.round(p.percent) });
    });
    u.on("update-downloaded", (info) => {
      log.info("update-downloaded: v%s", info.version);
      // The dependency reads this flag immediately after the downloaded event.
      downloadedVersionEligible = isStableSemver(info.version) && isNewerThanRunning(info.version);
      refreshQuitInstall(u);
      broadcastOrSkip({ kind: "downloaded", version: info.version });
    });
    u.on("error", (err) => {
      log.warn("error (non-fatal): %s", err.message);
      pendingSignature = undefined;
      installInProgress = false;
      clearAppUpdateInstallRequested();
    });
  };

  const triggerCheck = async (): Promise<void> => {
    if (!deps.isEnabled()) return;
    await checkNow();
  };

  const signIn = async (u: UpdaterLike): Promise<void> => {
    if (deps.signInToProxy && u.netSession) await deps.signInToProxy(u.netSession);
  };

  const checkNow = async (): Promise<AppUpdateCheckResult> => {
    const u = loadUpdater();
    if (!u) return { ok: false, reason: "updater-unavailable" };
    wire(u);
    try {
      await signIn(u);
      await u.checkForUpdates();
      return { ok: true };
    } catch (error) {
      log.warn("update check failed: %s", (error as Error).message);
      return { ok: false, reason: "update-check-failed" };
    }
  };

  // Remove IPC handlers on stop to avoid duplicate registration after restart; commands are inert when the updater is unavailable.
  const rejectUnauthorizedIpc = (
    channel: typeof CHANNELS.update.checkNow | typeof CHANNELS.update.downloadNow | typeof CHANNELS.update.installNow | typeof CHANNELS.update.skipVersion,
    _event: IpcMainInvokeEvent,
  ): { ok: false; reason: "unauthorized-frame" } => {
    auditUnauthorized(channel);
    return { ok: false, reason: "unauthorized-frame" };
  };

  const isAuthorizedHostRenderer = (
    event: IpcMainInvokeEvent,
  ): boolean => {
    return validateHostRendererSender(event);
  };

  const downloadAvailableUpdate = async (): Promise<{ ok: boolean; reason?: string }> => {
    const u = loadUpdater();
    if (!u) return { ok: false, reason: "updater-unavailable" };
    // Before the offer is read: a check that lands during the wait may replace it.
    if (deps.signInToProxy) {
      try {
        await signIn(u);
      } catch (error) {
        log.warn("downloadUpdate failed: %s", errorMessage(error));
        return { ok: false, reason: "update-check-failed" };
      }
    }
    if (lastState.kind !== "available") {
      return { ok: false, reason: `not-available (state=${lastState.kind})` };
    }
    if (downloadingFeed) return { ok: false, reason: "download-in-progress" };
    const candidate = latestFeed;
    const { version } = lastState;
    if (candidate?.version !== version || !isStableSemver(version) || !isNewerThanRunning(version)
      || !feedMatchesClientArch(candidate.files, platform, arch)) {
      return { ok: false, reason: "update-check-failed" };
    }
    if (platform === "darwin") {
      // The downloader reads this same record and may prefer the hardware architecture on a translated process.
      candidate.files = candidate.files?.filter((file) => isClientZip(file, arch));
    }
    if (isSkippedVersion(lastState.version)) {
      broadcast({ kind: "idle" });
      return { ok: false, reason: "update-skipped" };
    }
    log.info("user-initiated download for v%s", lastState.version);
    // Promote state immediately so the badge flips to "다운로드 중…" even before electron-updater emits the first progress event.
    downloadingFeed = candidate;
    broadcast({ kind: "downloading", version, percent: 0 });
    try {
      await u.downloadUpdate();
      return { ok: true };
    } catch (err) {
      log.warn("downloadUpdate failed: %s", (err as Error).message);
      if (onGetState().kind === "downloading") {
        broadcastOrSkip(latestFeed === candidate ? { kind: "available", version } : { kind: "idle" });
      }
      return { ok: false, reason: (err as Error).message };
    } finally {
      downloadingFeed = undefined;
    }
  };

  const installCandidate = (): { ok: false; reason: string } | { ok: true; u: UpdaterLike; download: Extract<UpdateState, { kind: "downloaded" }> } => {
    if (isAppRelaunchRequested()) return { ok: false, reason: "relaunch-in-progress" };
    const u = loadUpdater();
    if (!u) return { ok: false, reason: "updater-unavailable" };
    if (installInProgress || pendingSignature) {
      return { ok: false, reason: "install-in-progress" };
    }
    if (lastState.kind !== "downloaded") {
      return { ok: false, reason: `not-downloaded (state=${lastState.kind})` };
    }
    if (!isStableSemver(lastState.version) || !isNewerThanRunning(lastState.version)) {
      return { ok: false, reason: "update-check-failed" };
    }
    if (hasPluginInstallInFlight()) {
      return { ok: false, reason: "plugin-install-in-progress" };
    }
    if (isSkippedVersion(lastState.version)) {
      broadcast({ kind: "idle" });
      return { ok: false, reason: "update-skipped" };
    }
    return { ok: true, u, download: lastState };
  };

  const installDownloadedUpdate = async (): Promise<{ ok: boolean; reason?: string }> => {
    const candidate = installCandidate();
    if (!candidate.ok) return candidate;
    const { u, download } = candidate;
    const { version } = download;
    log.info("user-initiated install for v%s", version);
    // Open the Ave homepage update guide (test-seamed). Wrapped so a missing shell binding can never turn the fallback into an unhandled throw.
    const openUpdateGuide = (): void => {
      try {
        (deps.openExternal ?? ((url: string) => void shell.openExternal(url)))(UPDATE_GUIDE_URL);
      } catch (err) {
        log.warn("failed to open update guide: %s", (err as Error).message);
      }
    };
    // Unsigned macOS builds cannot self-install; return manual-install-required and open the update guide.
    let selfInstallable = deps.canSelfInstall ? deps.canSelfInstall() : canSelfInstall(platform);
    if (typeof selfInstallable !== "boolean") {
      const request = Symbol();
      pendingSignature = request;
      try {
        selfInstallable = await selfInstallable;
        if (pendingSignature !== request) return { ok: false, reason: "update-check-failed" };
      } finally {
        if (pendingSignature === request) pendingSignature = undefined;
      }
      const current = installCandidate();
      if (!current.ok) return current;
      // Each completed download publishes a fresh state, even for the same version.
      if (current.download !== download) return { ok: false, reason: "update-check-failed" };
    }
    if (!selfInstallable) {
      log.info("self-install unsupported (unsigned build) — opening update guide for v%s", version);
      openUpdateGuide();
      return { ok: false, reason: "manual-install-required" };
    }
    try {
      // After native confirmation, let the updater close windows, intercept its first quit for bounded cleanup, then resume the prepared quit.
      installInProgress = true;
      beginAppUpdateInstallRequest();
      u.quitAndInstall();
      return { ok: true };
    } catch (err) {
      installInProgress = false;
      clearAppUpdateInstallRequested();
      // Reactive safety net: if quitAndInstall throws despite the signature check passing (e.g. a partially-signed bundle), still hand the user a working
      // install path instead of swallowing the failure silently.
      log.warn("quitAndInstall failed: %s — opening update guide", (err as Error).message);
      openUpdateGuide();
      return { ok: false, reason: "manual-install-required" };
    }
  };

  const onDownloadNow = async (
    event: IpcMainInvokeEvent,
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!isAuthorizedHostRenderer(event)) {
      return rejectUnauthorizedIpc(CHANNELS.update.downloadNow, event);
    }
    return downloadAvailableUpdate();
  };

  // Use a main-process native dialog to avoid renderer blocking and focus problems; only an explicit restart click confirms.
  const onConfirmInstall = async (): Promise<{ confirmed: boolean }> => {
    if (lastState.kind !== "downloaded") {
      return { confirmed: false };
    }
    if (deps.confirmInstallForTest) {
      return { confirmed: await deps.confirmInstallForTest() };
    }
    try {
      const parent = deps.getDialogParent();
      const options = {
        type: "question" as const,
        buttons: [t("common.cancel"), t("mainDialog.restart")],
        defaultId: 1,
        cancelId: 0,
        title: t("mainDialog.updateApplyTitle"),
        message: t("mainDialog.updateRestartMessage", { version: lastState.version }),
        detail: t("mainDialog.updateRestartDetail"),
      };
      const result = await (parent && !parent.isDestroyed() ? showNativeMessage(parent, options) : showNativeMessage(options));
      return { confirmed: result?.response === 1 };
    } catch (err) {
      log.warn("confirm-install dialog failed: %s", (err as Error).message);
      return { confirmed: false };
    }
  };

  const onInstallNow = async (
    event: IpcMainInvokeEvent,
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!isAuthorizedHostRenderer(event)) {
      return rejectUnauthorizedIpc(CHANNELS.update.installNow, event);
    }
    if (lastState.kind !== "downloaded") {
      return { ok: false, reason: `not-downloaded (state=${lastState.kind})` };
    }
    if (hasPluginInstallInFlight()) {
      return { ok: false, reason: "plugin-install-in-progress" };
    }
    const confirmation = await onConfirmInstall();
    if (!confirmation.confirmed) {
      return { ok: false, reason: "not-confirmed" };
    }
    return installDownloadedUpdate();
  };

  const skipCurrentVersion = async (): Promise<{ ok: boolean; reason?: string }> => {
    if (lastState.kind !== "available" && lastState.kind !== "downloaded") {
      return { ok: false, reason: `no-skippable-update (state=${lastState.kind})` };
    }
    const version = lastState.version;
    try {
      await deps.setSkippedVersion?.(version);
      broadcast({ kind: "idle" });
      return { ok: true };
    } catch (err) {
      log.warn("skip update v%s failed: %s", version, (err as Error).message);
      return { ok: false, reason: (err as Error).message };
    }
  };

  const onSkipVersion = async (
    event: IpcMainInvokeEvent,
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!isAuthorizedHostRenderer(event)) {
      return rejectUnauthorizedIpc(CHANNELS.update.skipVersion, event);
    }
    return skipCurrentVersion();
  };

  const onCheckNow = async (event: IpcMainInvokeEvent): Promise<AppUpdateCheckResult> => {
    if (!isAuthorizedHostRenderer(event)) return rejectUnauthorizedIpc(CHANNELS.update.checkNow, event);
    return checkNow();
  };

  // Load IPC at start and skip absent APIs so unit tests can use the updater outside the desktop runtime.
  let ipcRegistered = false;
  const loadIpcMain = (): IpcMain | null => {
    try {
      const m = _require("electron") as { ipcMain?: IpcMain };
      return typeof m.ipcMain?.handle === "function" ? m.ipcMain : null;
    } catch {
      return null;
    }
  };
  const registerIpc = () => {
    if (ipcRegistered) return;
    const ipc = loadIpcMain();
    if (!ipc) return;
    ipcRegistered = true;
    ipc.handle(CHANNELS.update.checkNow, onCheckNow);
    ipc.handle(CHANNELS.update.downloadNow, onDownloadNow);
    ipc.handle(CHANNELS.update.installNow, onInstallNow);
    ipc.handle(CHANNELS.update.skipVersion, onSkipVersion);
    ipc.handle(CHANNELS.update.getState, onGetState);
  };
  const unregisterIpc = () => {
    // Always clear the flag, even if loadIpcMain returns null — otherwise a future start() would skip re-registration because the gate would stay stuck on `true`.
    if (!ipcRegistered) return;
    ipcRegistered = false;
    const ipc = loadIpcMain();
    if (!ipc) return;
    ipc.removeHandler(CHANNELS.update.checkNow);
    ipc.removeHandler(CHANNELS.update.downloadNow);
    ipc.removeHandler(CHANNELS.update.installNow);
    ipc.removeHandler(CHANNELS.update.skipVersion);
    ipc.removeHandler(CHANNELS.update.getState);
  };

  return {
    start() {
      if (timer) return;
      registerIpc();
      void triggerCheck();
      timer = setInterval(() => void triggerCheck(), CHECK_INTERVAL_MS);
      if (timer.unref) timer.unref();
    },
    stop() {
      pendingSignature = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
      unregisterIpc();
      unsubscribeRelaunch?.();
      unsubscribeRelaunch = undefined;
    },
    triggerCheck,
    _testOnly: {
      checkNow,
      ipcCheckNow: onCheckNow,
      downloadNow: downloadAvailableUpdate,
      installNow: installDownloadedUpdate,
      ipcDownloadNow: onDownloadNow,
      ipcInstallNow: onInstallNow,
      ipcSkipVersion: onSkipVersion,
      skipVersion: skipCurrentVersion,
      confirmInstall: onConfirmInstall,
      getState: onGetState,
    },
  };
}
