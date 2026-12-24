import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import type { AveApi } from "../types.js";

/** Keeps a line in the notices while another of the person's computers waits to be allowed. */
export function OwnComputerRequestNotice({ api, onOpen }: { api: AveApi; onOpen: () => void }) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const [name, setName] = useState<string>();
  useEffect(() => {
    const refresh = async () => {
      const result = await api.ownComputers.snapshot().catch(() => null);
      setName(result?.ok ? (result.snapshot.request ?? result.snapshot.environmentRequest)?.name : undefined);
    };
    void refresh();
    return api.ownComputers.onChanged(() => { void refresh(); });
  }, [api]);
  const notice = useMemo<NoticeInput | null>(() => name === undefined ? null : {
    severity: "info",
    message: t("ownComputers.requestTitle", { name }),
    actions: [{ key: "open", label: t("ownComputers.openRequest"), run: onOpen }],
  }, [name, onOpen, t]);
  const id = "own-computer-request";
  useBannerNotice(id, notice);
  // Answered, withdrawn or expired: there is nothing left to open.
  useEffect(() => { if (!notice) history?.clear(id); }, [history, notice]);
  return null;
}
