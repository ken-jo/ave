import { useTranslation } from "../../../i18n/react.js";
import { NGROK_SIGN_IN_COMMAND } from "../../../shared/ngrok-setup.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";
import { InstallCommandRow } from "./InstallCommandRow.js";

/** ngrok's own sign-in to copy. The token goes into the person's terminal and never into the app. */
export function NgrokSignInHelp({ testId }: { testId: string }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-2 rounded-md border border-dashed px-3 py-2 text-micro text-muted-foreground" data-testid={testId}>
      <p role="alert" className="font-medium text-foreground">{t(isRemoteMainWindow() ? "ngrokSetup.signInNeededFromAfar" : "ngrokSetup.signInNeeded")}</p>
      <InstallCommandRow command={`${NGROK_SIGN_IN_COMMAND} <${t("ngrokSetup.tokenPlaceholder")}>`} testIdPrefix="ngrok-sign-in" />
    </div>
  );
}
