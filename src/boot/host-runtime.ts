import { surfaceForContents } from "../main/approval-surfaces.js";
import type { SurfaceRef } from "../permissions/approval-surface-registry.js";
import type { MainWindow } from "../main/main-window-host.js";
import type { BaseWindow, Session, WebContents } from "electron";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { AudioCaptureSurface } from "../main/audio-capture.js";
import type { FloatingDockSurface } from "../main/floating-dock.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";
import type { NotificationServiceOptions } from "../main/notification-service.js";
import type { InitPluginRuntimeInput } from "./steps/plugin-runtime.js";
import type { ReleasePrepInput, ReleasePrepOutput } from "./steps/post-boot.js";
import type { HostFetchTransport } from "../main/host-fetch-guard.js";
import type { BrowserUploadPickerRequest } from "../main/browser/browser-upload.js";
import type { AgentPreviewHost } from "../main/browser/browser-agent-preview.js";
import type { DeviceCodePresentation } from "../auth/oauth-device-code.js";
import type { OpenOAuthLogin } from "../main/oauth-login.js";

/**
 * Direct effects whose final live check and dispatch share a stack. Keep together:
 * - active plugin incarnation and controller → links, auth, cookies, folder chooser, viewer,
 *   plugin partition clear, capture, dock, trigger overlays and alerts
 * - session, approval or extension owner → question routing, cards, launch and settlement
 * - site grant, tab or pane binding → browser actions, uploads, capture and terminal writes
 * - presentation admission and cancellation → login and device windows
 * - live policy → secret backend selection, alert delivery and configuration ownership
 * - server and partition ownership → broadcast retirement and reserve cleanup
 * - native power observations → current listeners before shutdown can detach them
 * - shutdown and gesture authority → quit, document close and relaunch
 */
interface LiveDesktopEffects extends Pick<InitPluginRuntimeInput,
  "openAuthWindowService" | "openLinkWindowService" | "openAuthPartitionViewerService"
  | "clearAuthPartitionService" | "shellOpenExternal"> {
  powerMonitor: PowerMonitorLike;
  serverDisconnected(serverId: string): void;
  clearRetiredPartition(partition: string): Promise<void>;
  hasSingleInstanceLock(): boolean;
  getAppWindows(): MainWindow[];
  openOAuthLogin: OpenOAuthLogin;
  deviceCodePresentation: DeviceCodePresentation;
  getFocusedWindow(): BaseWindow | null;
  /** The live renderer hosting this exact session, or null when it is unhosted. */
  findSessionSurface(sessionId: string | undefined): WebContents | null;
  getAuthPartition(partition: string): Session;
  onBootShutdown(run: () => Promise<void>, needed: () => boolean): void;
  createAudioCaptureSurface(): AudioCaptureSurface;
  createFloatingDockSurface(settings: import("../data/settings-store.js").SettingsService): FloatingDockSurface;
  pickFolders(pluginId: string, parent: () => BaseWindow | null): Promise<{ canceled: boolean; folders: readonly string[] }>;
  pickBrowserUploadFiles(request: BrowserUploadPickerRequest): Promise<readonly string[] | null>;
  browserGuestContentOrigin(guest: WebContents): { x: number; y: number; windowId: number } | null;
  browserCapturePixelRatio(guest: WebContents): number;
  /** Thumbnails of what the agent's browser tools captured: decoding and keeping them both need Electron. */
  browserAgentPreview: AgentPreviewHost;
  beforeShutdown(): void;
  closeDocuments(signal: AbortSignal): Promise<void>;
}

/** Desktop-owned lifecycle wiring and serializable core calls. */
export interface DesktopHostCapabilities extends LiveDesktopEffects {
  initializeNotificationPresenter(): Promise<boolean>;
  notificationOptions: Partial<NotificationServiceOptions>;
  prepareRelease(input: ReleasePrepInput): ReleasePrepOutput;
}

/** Runtime services required before any host state or outbound connection exists. */
export interface BootHost {
  readonly execPath: string;
  readonly userDataPath: string;
  readonly queryWindowsDocumentsPath?: (signal?: AbortSignal) => Promise<string>;
  readonly resourcePath: string;
  readonly systemLocale: string;
  readonly isPackaged: boolean;
  readonly encryption: SecretEncryption;
  readonly networkFetch: typeof fetch;
  readonly singleHopNetworkFetch: HostFetchTransport;
  readonly llmFetch: typeof fetch;
  resolveProxy?: (url: string) => Promise<string>;
  readonly desktop?: DesktopHostCapabilities;
  exit(code: number): never | void;
  relaunch(): void;
  close(): Promise<void>;
}

export function requireDesktopHost(host: Pick<BootHost, "desktop">): DesktopHostCapabilities {
  if (!host.desktop) throw new Error("desktop-surface-unavailable");
  return host.desktop;
}

/** Resolve each prompt against live windows: session owner, then active main window, or null when headless. */
export function promptSurfaceResolver(
  host: Pick<BootHost, "desktop">,
  getMainWindow: () => Pick<MainWindow, "webContents"> | null,
): (sessionId: string | undefined) => SurfaceRef | null {
  return (sessionId) => {
    const holder = host.desktop?.findSessionSurface(sessionId) ?? null;
    return surfaceForContents(holder ?? getMainWindow()?.webContents);
  };
}
