import { useEffect, useRef } from "react";
import type { AveApi } from "../../types.js";
import type { StatusBarSeverity } from "./types.js";
import { sanitizeToastField } from "./toast-field.js";
import { NOTIFICATION_BODY_MAX_CHARS, NOTIFICATION_DETAIL_MAX_CHARS } from "../../../../shared/notification-types.js";
import { useTranslation } from "../../../../i18n/react.js";
import { fileManagerRevealKey } from "../../utils/file-manager-reveal-key.js";
import type { NoticeInput } from "../../notification-history.js";

interface Options {
  api: AveApi;
  receiveToast: (id: string, input: NoticeInput & { ttlMs?: number; sticky?: boolean }) => string;
  pushToast: (notice: NoticeInput) => unknown;
}

export function useStatusBarNotifications({ api, receiveToast, pushToast }: Options): void {
  const { t } = useTranslation();
  // Subscribing again replays the history: a new language must not do that.
  const translate = useRef(t);
  translate.current = t;
  useEffect(() => {
    if (typeof api.onNotificationToast !== "function") return;
    const unsub = api.onNotificationToast((p) => {
      if (p.kind === "approval" || p.kind === "ask-user") return;
      if (typeof p.id !== "string" || p.id.length === 0 || !Number.isFinite(p.createdAt)) return;
      const severity: StatusBarSeverity = p.kind === "routine" ? "success" : "info";
      // Main owns the body cap; the extra code point is the "…" it appends to a cut body.
      const title = sanitizeToastField(p.title, NOTIFICATION_BODY_MAX_CHARS);
      const reveal = (): void => {
        void api.revealNoticeFile?.(p.id).then(
          (answer) => { if (answer === "gone") pushToast({ severity: "info", message: translate.current("notificationCenter.copyGone") }); },
          () => { pushToast({ severity: "error", message: translate.current("folderView.revealFailed") }); },
        );
      };
      receiveToast(`notification:${p.id}`, {
        createdAt: p.createdAt,
        severity,
        message: `${title}: ${sanitizeToastField(p.body, NOTIFICATION_BODY_MAX_CHARS + 1)}`,
        title,
        detail: sanitizeToastField(p.detail ?? p.body, NOTIFICATION_DETAIL_MAX_CHARS + 1),
        ...(p.hasFile === true ? { action: { label: translate.current(fileManagerRevealKey()), run: reveal } } : {}),
        ttlMs: 5_000,
        ...(p.sticky === true ? { sticky: true } : {}),
        notification: { kind: p.kind, contextRef: p.contextRef },
      });
    });
    return () => {
      unsub();
    };
  }, [api, receiveToast, pushToast]);
}
