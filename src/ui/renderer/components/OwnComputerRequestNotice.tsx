import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import type { AveApi } from "../types.js";

const REQUEST_ID = "own-computer-request";
const PAIRED_ID = "own-computer-paired";

/** Keeps a line in the notices while another of the person's computers waits to be allowed, or has used a key and was not seen yet. */
export function OwnComputerRequestNotice({ api, onOpen }: { api: AveApi; onOpen: () => void }) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const [name, setName] = useState<string>();
  const [newcomer, setNewcomer] = useState<string>();
  useEffect(() => {
    const refresh = async () => {
      const result = await api.ownComputers.snapshot().catch(() => null);
      setName(result?.ok ? (result.snapshot.request ?? result.snapshot.environmentRequest)?.name : undefined);
      setNewcomer(result?.ok ? result.snapshot.incoming.find(({ isNew }) => isNew)?.name : undefined);
    };
    void refresh();
    return api.ownComputers.onChanged(() => { void refresh(); });
  }, [api]);
  const notice = useMemo<NoticeInput | null>(() => name === undefined ? null : {
    severity: "info",
    message: t("ownComputers.requestTitle", { name }),
    actions: [{ key: "open", label: t("ownComputers.openRequest"), run: onOpen }],
  }, [name, onOpen, t]);
  const paired = useMemo<NoticeInput | null>(() => newcomer === undefined ? null : {
    severity: "info",
    message: t("connections.pairedTitle", { name: newcomer }),
    actions: [{ key: "open", label: t("connections.show"), run: onOpen }],
  }, [newcomer, onOpen, t]);
  useBannerNotice(REQUEST_ID, notice);
  useBannerNotice(PAIRED_ID, paired);
  // Answered, withdrawn or expired: there is nothing left to open.
  useEffect(() => { if (!notice) history?.clear(REQUEST_ID); }, [history, notice]);
  useEffect(() => { if (!paired) history?.clear(PAIRED_ID); }, [history, paired]);
  return null;
}
