import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { requestSettingsSection } from "../utils/app-shell-requests.js";

/** Left where settings used to be, for a person who looks for them there. */
export function AgentSetupLink({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/(--opacity-medium) py-4 text-body-sm text-muted-foreground">
      <span className="min-w-0">{text}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => requestSettingsSection({ tab: "agent-setup" })}>{t("agentSetup.openPage")}</Button>
    </p>
  );
}
