import { useEffect, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { NoticeInput } from "../notification-history.js";
import type { AveApi } from "../types.js";
import { fileManagerRevealKey } from "../utils/file-manager-reveal-key.js";

/** Says once that this start could not read the settings file and reset it. Main answers true to one window only. */
export function useSettingsResetNotice(api: AveApi, pushToast: (notice: NoticeInput) => void): void {
  const { t } = useTranslation();
  const [tell, setTell] = useState(false);
  useEffect(() => {
    void api.takeDamagedSettingsNotice().then((answer) => { if (answer === true) setTell(true); }, () => undefined);
  }, [api]);
  useEffect(() => {
    if (!tell) return;
    setTell(false);
    pushToast({
      severity: "warning",
      message: t("app.settingsReset"),
      action: { label: t(fileManagerRevealKey()), run: () => { void api.revealDamagedSettings().catch(() => undefined); } },
    });
  }, [tell, api, pushToast, t]);
}
