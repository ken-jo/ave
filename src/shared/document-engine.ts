/**
 * `app-missing`: LibreOffice, which the user installs like any other app, is not installed. `absent`: it is, and Ave's
 * import extension is not. `verifying-installation`: the found app's admission is running; it is not cancellable.
 */
type DocumentEngineInstallationPhase = "app-missing" | "absent" | "downloading" | "verifying" | "installing"
  | "verifying-installation" | "ready" | "cancelling" | "error" | "unsupported";

export type DocumentEngineInstallationError = "download-failed" | "integrity-failed" | "signature-failed"
  | "install-failed" | "unsupported-platform" | "linux-socket-filter-unavailable" | "cancelled" | "app-missing";

export interface DocumentEngineInstallationState {
  phase: DocumentEngineInstallationPhase;
  version: string;
  downloadBytes: number;
  downloadedBytes: number;
  installedBytes: number;
  error?: DocumentEngineInstallationError;
  /**
   * Linux only: a confined payload an earlier Ave installed is still on disk and may be removed.
   */
  legacyPayload?: true;
  /** Linux only: the import extension can be removed even when the engine is unavailable. */
  removableExtension?: true;
}
