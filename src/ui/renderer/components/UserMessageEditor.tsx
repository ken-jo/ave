import { type TranscriptControl, useControlValue } from "../state/transcript-view.js";
import { useLayoutEffect, useRef } from "react";
import { Button } from "../../../components/ui/button.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { useTranslation } from "../../../i18n/react.js";

/** Inline editor for resending a user message. Renders as a compact Textarea over the original bubble with Save/Cancel
 * controls. */
export function UserMessageEditor({
  control,
  initialText,
  onCancel,
  onSave,
  busy,
}: {
  control: TranscriptControl;
  initialText: string;
  onCancel: () => void;
  onSave: (next: string) => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const saved = useControlValue(control, (view, key) => view.editing?.key === key ? view.editing : undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const { view, key } = control;
  useLayoutEffect(() => {
    const caret = view.editing?.key === key ? view.editing.caret : undefined;
    if (caret) input.current?.setSelectionRange(caret.start, caret.end, caret.direction);
  }, [view, key]);
  const overLimit = useControlValue({ view, key: "edit-limit" }, owner => owner.editLimitReached);
  const draft = saved?.text ?? initialText;
  const setDraft = (text: string) => {
    if (saved) view.edit({ ...saved, text, focus: false });
  };
  return (
    /** The bubble IS the input frame: a shadow-only plate that owns the padding and the 2px focus outline. The Textarea
     * inside stays chromeless (no sink, no outline of its own), so there is never a second box inside this one. */
    <div
      data-testid="user-message-editor"
      className="ml-auto w-full max-w-[75%] rounded-lg bg-message-user p-2 text-body-sm text-message-user-foreground shadow-(--depth-plane) focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring"
    >
      <Textarea
        ref={input}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        data-depth={undefined}
        data-depth-role={undefined}
        className="min-h-[60px] resize-none border-0 bg-transparent p-0 text-body-sm text-message-user-foreground shadow-none placeholder:text-message-user-muted focus-visible:outline-none"
      />
      {overLimit && <div role="alert">{t("userMessageEditor.tooLarge")}</div>}
      <div className="mt-1 flex justify-end gap-1">
        <Button size="sm" variant="ghost" className="h-6 text-caption text-message-user-action hover:bg-message-user-action/(--opacity-subtle) hover:text-message-user-action" onClick={onCancel} disabled={busy}>{t("userMessageEditor.cancelButton")}</Button>
        <Button size="sm" data-testid="user-message-editor-save" className="h-6 text-caption" onClick={() => onSave(draft)} disabled={busy || !draft.trim()}>{t("userMessageEditor.saveAndResendButton")}</Button>
      </div>
    </div>
  );
}
