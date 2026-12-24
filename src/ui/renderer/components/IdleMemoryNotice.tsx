import { useContext, useEffect, useMemo } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";

const NOTICE_ID = "idle-memory";

/** Says once, in the notices, that Ave tidies memory while the person is away, until the entry is opened or cleared. */
export function IdleMemoryNotice({ visible, dueSoonReminderOn, onOpenSettings, onOpenMemory, onSeen, onDelivered }: {
  visible: boolean;
  /** Both came on by default in the same release, so one entry says both. */
  dueSoonReminderOn: boolean;
  onOpenSettings: () => void;
  onOpenMemory: () => void;
  onSeen: () => void;
  /** The person used the window while the entry was in the inbox; absent once that is recorded. */
  onDelivered?: () => void;
}) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const notice = useMemo<NoticeInput | null>(() => visible ? {
    severity: "info",
    message: t(dueSoonReminderOn ? "idleMemoryNotice.messageWithDueSoon" : "idleMemoryNotice.message"),
    actions: [
      { key: "settings", label: t("idleMemoryNotice.openSettings"), run: () => { onSeen(); onOpenSettings(); } },
      { key: "memory", label: t("idleMemoryNotice.openMemory"), run: () => { onSeen(); onOpenMemory(); } },
    ],
    onClear: onSeen,
  } : null, [visible, dueSoonReminderOn, onOpenSettings, onOpenMemory, onSeen, t]);
  useBannerNotice(NOTICE_ID, notice);
  useEffect(() => {
    if (!notice || !onDelivered) return;
    const events = ["pointerdown", "keydown"] as const;
    const stop = () => { for (const event of events) window.removeEventListener(event, record, true); };
    const record = () => { stop(); onDelivered(); };
    for (const event of events) window.addEventListener(event, record, true);
    return stop;
  }, [notice, onDelivered]);
  // Seen here or in another window: nothing is left to say, so the entry goes instead of staying as history.
  useEffect(() => { if (!notice) history?.clear(NOTICE_ID); }, [history, notice]);
  return null;
}
