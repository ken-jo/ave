import { useEffect } from "react";
import type { AveApi } from "../../types.js";
import type { StatusBarSeverity, NotificationToastMeta } from "./types.js";
import { sanitizeToastField } from "./toast-field.js";
import { NOTIFICATION_BODY_MAX_CHARS } from "../../../../shared/notification-types.js";

interface Options {
  api: AveApi;
  receiveToast: (id: string, input: {
    createdAt: number;
    severity: StatusBarSeverity;
    message: string;
    ttlMs?: number;
    sticky?: boolean;
    notification?: NotificationToastMeta;
  }) => string;
}

export function useStatusBarNotifications({ api, receiveToast }: Options): void {
  useEffect(() => {
    if (typeof api.onNotificationToast !== "function") return;
    const unsub = api.onNotificationToast((p) => {
      if (p.kind === "approval" || p.kind === "ask-user") return;
      if (typeof p.id !== "string" || p.id.length === 0 || !Number.isFinite(p.createdAt)) return;
      const severity: StatusBarSeverity = p.kind === "routine" ? "success" : "info";
      // Main owns the body cap; the extra code point is the "…" it appends to a cut body.
      receiveToast(`notification:${p.id}`, {
        createdAt: p.createdAt,
        severity,
        message: `${sanitizeToastField(p.title, 64)}: ${sanitizeToastField(p.body, NOTIFICATION_BODY_MAX_CHARS + 1)}`,
        ttlMs: 5_000,
        ...(p.sticky === true ? { sticky: true } : {}),
        notification: { kind: p.kind, contextRef: p.contextRef },
      });
    });
    return () => {
      unsub();
    };
  }, [api, receiveToast]);
}
