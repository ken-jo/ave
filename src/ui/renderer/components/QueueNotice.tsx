import { Pause, Play, TriangleAlert } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { RefusedConversationDraft } from "../state/refused-conversation-drafts.js";
import { deliveryUnconfirmed, queueRefusalMessage } from "../utils/queue-refusal-message.js";

interface QueueNoticeProps {
  messages: readonly string[];
  /** A changing figure (the over-limit draft count). It sits outside the live region, so typing does not re-announce. */
  count?: string;
  paused?: boolean;
  rowRefused?: boolean;
  onResume?: () => void;
  resumeDisabled?: boolean;
  drafts?: readonly RefusedConversationDraft[];
  canRestoreDraft?: boolean;
  onRestoreDraft?: (id: number) => void;
}

export function QueueNotice({
  messages, count, paused, rowRefused, onResume, resumeDisabled, drafts, canRestoreDraft, onRestoreDraft,
}: QueueNoticeProps) {
  const { t } = useTranslation();
  if (!messages.length && !paused && !rowRefused && !drafts?.length) return null;
  const Icon = paused ? Pause : TriangleAlert;
  return (
    <div
      className="m-2 flex min-w-0 items-start gap-2 rounded border border-warning-fill bg-warning-wash px-2 py-1 text-micro text-foreground [&>svg]:text-warning-fill"
      data-testid="message-queue-notice"
    >
      <Icon className="mt-1 size-3 shrink-0 text-warning-fill" aria-hidden="true" />
      <div role="status" className="min-w-0 flex-1 space-y-1 break-keep [overflow-wrap:anywhere]">
        {(paused || rowRefused) && (
          <div className="flex items-center justify-between gap-2">
            <span data-testid={paused ? "message-queue-paused-notice" : "message-queue-row-refusal-notice"}>
              {t(paused ? "messageQueuePanel.pausedNotice" : "messageQueuePanel.rowRefusalNotice")}
            </span>
            {onResume && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onResume}
                disabled={resumeDisabled}
                aria-label={t("messageQueuePanel.resumeAriaLabel")}
                data-testid="message-queue-resume"
              >
                <Play className="size-3" aria-hidden="true" />
                {t("messageQueuePanel.resume")}
              </Button>
            )}
          </div>
        )}
        {messages.map(message => <div key={message}>{message}</div>)}
        {drafts && drafts.length > 0 && (
          <ul className="max-h-[20vh] space-y-1 overflow-y-auto">
            {drafts.map(draft => (
              <li className="flex min-w-0 items-center gap-2" key={draft.id}>
                <div className="min-w-0 flex-1">
                  <div>{deliveryUnconfirmed(draft.error)
                    ? queueRefusalMessage(draft.error)
                    : t("messageQueuePanel.draftRefused", { reason: queueRefusalMessage(draft.error) })}</div>
                  <div className="truncate">{draft.question}</div>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={!canRestoreDraft} onClick={() => onRestoreDraft?.(draft.id)}>
                  {t("messageQueuePanel.restoreDraft")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {count !== undefined && (
        <span className="shrink-0 tabular-nums" data-testid="message-queue-notice-count">{count}</span>
      )}
    </div>
  );
}
