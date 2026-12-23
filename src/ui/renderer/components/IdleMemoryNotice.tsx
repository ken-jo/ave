import { useContext, useEffect, useMemo } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";

const NOTICE_ID = "idle-memory";

/** Says once, in the notices, that Ave tidies memory while the person is away, until the entry is opened or cleared. */
export function IdleMemoryNotice({ visible, onOpenSettings, onOpenMemory, onSeen }: {
  visible: boolean;
  onOpenSettings: () => void;
  onOpenMemory: () => void;
  onSeen: () => void;
}) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const notice = useMemo<NoticeInput | null>(() => visible ? {
    severity: "info",
    message: t("idleMemoryNotice.message"),
    actions: [
      { key: "settings", label: t("idleMemoryNotice.openSettings"), run: () => { onSeen(); onOpenSettings(); } },
      { key: "memory", label: t("idleMemoryNotice.openMemory"), run: () => { onSeen(); onOpenMemory(); } },
    ],
    onClear: onSeen,
  } : null, [visible, onOpenSettings, onOpenMemory, onSeen, t]);
  useBannerNotice(NOTICE_ID, notice);
  // Seen here or in another window: nothing is left to say, so the entry goes instead of staying as history.
  useEffect(() => { if (!notice) history?.clear(NOTICE_ID); }, [history, notice]);
  return null;
}
