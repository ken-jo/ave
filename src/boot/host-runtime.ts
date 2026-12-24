import type { ProviderFetch } from "../engine/llm/marketplace-provider-fetch.js";
import type { ProxySettingSource } from "./desktop-proxy.js";
import type { ResolveProxyRoutes } from "../main/subscription-proxy.js";
import type { SurfaceRef } from "../permissions/approval-surface-registry.js";
import type { MainWindow } from "../main/main-window-host.js";
import type { WebContents } from "electron";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { desktopAudioCapture } from "./desktop-audio-capture.js";
import type { desktopFloatingDock } from "./desktop-loopback.js";
import type { PowerMonitorLike } from "../main/idle-scheduler.js";
import type { NotificationServiceOptions } from "../main/notification-service.js";
import type { DesktopPluginWindows } from "./desktop-plugin-windows.js";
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
interface LiveDesktopEffects {
  pluginWindows: DesktopPluginWindows;
  shellOpenExternal(url: string): Promise<void>;
  powerMonitor: PowerMonitorLike;
  serverDisconnected(serverId: string): void;
  hasSingleInstanceLock(): boolean;
  getAppWindows(): MainWindow[];
  openOAuthLogin: OpenOAuthLogin;
  deviceCodePresentation: DeviceCodePresentation;
  /** The live renderer hosting this exact session, or null when it is unhosted. */
  findSessionSurface(sessionId: string | undefined): WebContents | null;
  onBootShutdown(run: () => Promise<void>, needed: () => boolean): void;
  audioCapture: ReturnType<typeof desktopAudioCapture>;
  resolveQuestionSurface(sessionId: string): SurfaceRef | null;
  dock: ReturnType<typeof desktopFloatingDock>["port"];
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
  /** Sites in the browser may send system notifications only while this says so. */
  gateSiteNotifications: (isAllowed: () => boolean) => void;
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
  readonly providerFetch: ProviderFetch;
  readonly resolveProviderRoutes: ResolveProxyRoutes;
  /** Sends this host's traffic along the stored proxy setting, now and after each change. */
  followProxySetting(source: ProxySettingSource): Promise<void>;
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
