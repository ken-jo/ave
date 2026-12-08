import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatIpcError } from "../format-ipc-error.js";
import type { RefusedConversationDraft } from "../state/refused-conversation-drafts.js";

interface RefusedConversationDraftsProps {
  drafts: readonly RefusedConversationDraft[];
  canRestore: boolean;
  onRestore: (id: number) => void;
}

export function RefusedConversationDrafts({ drafts, canRestore, onRestore }: RefusedConversationDraftsProps) {
  const { t } = useTranslation();
  if (!drafts.length) return null;
  return (
    <ul className="mb-2 space-y-1" aria-live="polite">
      {drafts.map(draft => (
        <li className="flex min-w-0 items-center gap-2 rounded border border-border px-2 py-1 text-micro" key={draft.id}>
          <div className="min-w-0 flex-1">
            <div className="text-warning">{t("messageQueuePanel.draftRefused", { reason: formatIpcError(draft.error, undefined) })}</div>
            <div className="truncate">{draft.question}</div>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={!canRestore} onClick={() => onRestore(draft.id)}>
            {t("messageQueuePanel.restoreDraft")}
          </Button>
        </li>
      ))}
    </ul>
  );
}
