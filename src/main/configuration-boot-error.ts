import { SessionCoreStartupError } from "./session-core.js";
import { showNativeError } from "./desktop-approval-presentation.js";
import { normalizeLocale, tryLoadLocaleMessages } from "../i18n/index.js";
import { translate } from "../i18n/translate.js";
import { AveHomeConfigurationUntrustedError, WindowsSessionDirectoryError } from "../shared/ave-home.js";

export async function showConfigurationBootError(error: unknown, systemLocale: string): Promise<void> {
  if (!(error instanceof SessionCoreStartupError || error instanceof WindowsSessionDirectoryError ||
      error instanceof AveHomeConfigurationUntrustedError)) return;
  // The settings store may itself be untrusted or unavailable during startup.
  const locale = normalizeLocale(systemLocale);
  await tryLoadLocaleMessages(locale);
  if (error instanceof SessionCoreStartupError) {
    await showNativeError(translate(locale, "be_main.ipcLoadErrorTitle"), translate(locale, "be_main.sessionCoreErrorDetail"));
    return;
  }
  if (error instanceof WindowsSessionDirectoryError) {
    await showNativeError(translate(locale, "homePrivacy.contentPendingTitle"), translate(locale, "homePrivacy.sessionFolderNotice"));
    return;
  }
  await showNativeError(translate(locale, "homePrivacy.configurationUntrustedTitle"), translate(locale, "homePrivacy.configurationUntrusted", {
    path: error.path,
    reason: error.reason,
  }));
}
