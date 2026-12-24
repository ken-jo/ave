import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { NGROK_INSTALL_GUIDANCE, NGROK_INSTALL_PAGES } from "../../../shared/ngrok-setup.js";
import { installCommandsForPlatform } from "../../../shared/subscription-runtime.js";
import { hostPlatform } from "../utils/host-platform.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";
import { InstallCommandRow } from "./InstallCommandRow.js";

/** How to install ngrok on the system of the computer that shares. The app downloads nothing: the user runs the command or opens the page. */
export function NgrokInstallGuide({ onCheckAgain, checking, onRun }: { onCheckAgain: () => void; checking: boolean; onRun?: () => void }) {
  const { t } = useTranslation();
  const platform = hostPlatform();
  const { store, download } = NGROK_INSTALL_PAGES[platform];
  const openPage = (url: string) => void window.aveApi.openExternalUrl(url);
  return (
    <div className="space-y-2 rounded-md border border-dashed px-3 py-2 text-micro text-muted-foreground" data-testid="ngrok-install-guide">
      <p className="font-medium text-foreground">{t(isRemoteMainWindow() ? "ngrokSetup.installTitleFromAfar" : "ngrokSetup.installTitle")}</p>
      {installCommandsForPlatform(NGROK_INSTALL_GUIDANCE, platform).map(({ commandIndex, command, label }) => (
        <div key={commandIndex} className="space-y-1">
          <p>{label}</p>
          <InstallCommandRow place={{ program: "ngrok", commandIndex }} command={command} testIdPrefix="ngrok-setup" onRun={onRun} />
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5">
        {store ? <Button type="button" size="sm" variant="outline" onClick={() => openPage(store)}>{t("ngrokSetup.openStore")}</Button> : null}
        <Button type="button" size="sm" variant="ghost" onClick={() => openPage(download)}>{t("ngrokSetup.openDownloadPage")}</Button>
        <Button type="button" size="sm" variant="outline" disabled={checking} onClick={onCheckAgain} data-testid="ngrok-setup:check-again">
          {t(checking ? "subscriptionProvidersSection.checkingAgain" : "subscriptionProvidersSection.checkAgain")}
        </Button>
      </div>
      <p>{t(isRemoteMainWindow() ? "ngrokSetup.restartHintFromAfar" : "ngrokSetup.restartHint")}</p>
    </div>
  );
}
