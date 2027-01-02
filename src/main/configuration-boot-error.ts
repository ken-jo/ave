import { SessionCoreStartupError } from "./session-core.js";
import { showNativeError } from "./desktop-approval-presentation.js";
import { t } from "../i18n/index.js";
import { AveHomeConfigurationUntrustedError, WindowsSessionDirectoryError } from "../shared/ave-home.js";

export async function showConfigurationBootError(error: unknown): Promise<void> {
  if (error instanceof SessionCoreStartupError) {
    await showNativeError(t("be_main.ipcLoadErrorTitle"), t("be_main.sessionCoreErrorDetail"));
    return;
  }
  if (error instanceof WindowsSessionDirectoryError) {
    await showNativeError(t("homePrivacy.contentPendingTitle"), t("homePrivacy.sessionFolderNotice"));
    return;
  }
  if (!(error instanceof AveHomeConfigurationUntrustedError)) return;
  await showNativeError(t("homePrivacy.configurationUntrustedTitle"), t("homePrivacy.configurationUntrusted", {
    path: error.path,
    reason: error.reason,
  }));
}
