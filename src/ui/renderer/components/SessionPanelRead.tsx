import { useEffect, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { isRecord } from "../../../shared/is-record.js";
import { chatSurface } from "./chat-surface.js";

/** An empty value is a successful read. Only a failed read offers a retry.
 * Live updates supersede every outstanding read, including a retry. */
export function useSessionPanelRead<T>(
  sessionId: string | undefined,
  read: (id: string) => Promise<T>,
  subscribe: (listener: (payload: unknown) => void) => () => void,
  field: "goal" | "items",
  valid: (value: unknown) => value is T,
) {
  const [state, setState] = useState<{ id: string; value: T } | { id: string; retry: () => void; busy: boolean }>();
  useEffect(() => {
    setState(undefined);
    const id = sessionId ?? "";
    let current = true;
    let pushed = false;
    const refresh = async () => {
      try {
        const value = await read(id);
        if (!current || pushed) return;
        setState(valid(value) ? { id, value } : { id, retry, busy: false });
      } catch {
        if (current && !pushed) setState({ id, retry, busy: false });
      }
    };
    const retry = () => {
      if (!current || pushed) return;
      setState({ id, retry, busy: true });
      void refresh();
    };
    const unsubscribe = subscribe(payload => {
      if (!current || !id.trim() || !isRecord(payload) || payload.sessionId !== id) return;
      const value = payload[field];
      if (!valid(value)) return;
      pushed = true;
      setState({ id, value });
    });
    if (id.trim()) void refresh();
    return () => {
      current = false;
      unsubscribe();
    };
  }, [sessionId, read, subscribe, field, valid]);
  return state?.id === sessionId ? state : undefined;
}

export function SessionPanelRetry({ label, onRetry, busy }: { label: string; onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={`${chatSurface({ shape: "chip", elevation: "flat" })} inline-flex min-w-10 shrink items-center gap-1 px-1.5 ave-mark-destructive hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring`}
      title={label}
      aria-label={`${label} ${t("common.retry")}`}
      disabled={busy}
      aria-busy={busy}
      onClick={onRetry}
    >
      <span className="min-w-0 truncate">{label}</span>
      <span className="shrink-0 underline">{t("common.retry")}</span>
    </button>
  );
}
