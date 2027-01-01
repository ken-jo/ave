/** Keep draft and committed values separate; normalize only when saving, and preserve edits across unchanged settings
 * broadcasts. */
import { useState, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Label } from "../../../components/ui/label.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { useTranslation } from "../../../i18n/react.js";

export interface SettingsTextFieldProps {
  /** DOM id, shared with the label's `htmlFor`. Also the input's test id. */
  readonly id: string;
  readonly label: string;
  /** Sentence under the field. Omitted renders no paragraph. */
  readonly help?: string;
  /** The committed value — what the app is running on right now. */
  readonly value: string;
  /** Called only when the normalized draft differs from {@link value}. */
  readonly onCommit: (next: string) => void;
  /** An invalid draft remains editable and cannot be committed. */
  readonly validate?: (raw: string) => string | null;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  /** Defaults to trimming. Return the value the store should hold. */
  readonly normalize?: (raw: string) => string;
  /** One entry per line in a text area; Enter adds a line and only Save commits. */
  readonly multiline?: boolean;
  /** Spacing for the surrounding layout — the field's own styling is fixed. */
  readonly className?: string;
  /** Rendered under the help line — env-forced notices, bounds, warnings. */
  readonly children?: ReactNode;
}

const trimOnly = (raw: string): string => raw.trim();

export function SettingsTextField({
  id,
  label,
  help,
  value,
  onCommit,
  disabled,
  placeholder,
  normalize = trimOnly,
  validate,
  multiline = false,
  className,
  children,
}: SettingsTextFieldProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value);

  // The committed value can move without the user touching the field — a
  // settings broadcast, another window, the first load resolving. The draft
  // follows it; anything the user typed against the old value was aimed at a
  // state the app has left. It follows in the same render: an effect runs after
  // the new value is on screen and would undo an edit made in between.
  const [followed, setFollowed] = useState(value);
  if (followed !== value) {
    setFollowed(value);
    setDraft(value);
  }

  // Save means "apply what is in the box", so it is disabled only when the box
  // already shows the stored value EXACTLY. Comparing the normalized draft
  // instead would disable Save on a field the user has cleared — leaving it
  // visibly empty, unable to commit, and with no way back to showing the value
  // the app is actually running on.
  const validationError = validate?.(draft) ?? null;
  const commit = () => {
    if (validationError !== null || disabled) return;
    const normalized = normalize(draft);
    setDraft(normalized);
    if (normalized !== value) onCommit(normalized);
  };

  return (
    <div className={`space-y-2${className ? ` ${className}` : ""}`}>
      <Label className="text-body-sm font-medium" htmlFor={id}>{label}</Label>
      <div className={`flex gap-2 ${multiline ? "items-end" : "items-center"}`}>
        {multiline ? (
          <Textarea
            id={id}
            value={draft}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            disabled={disabled}
            aria-invalid={validationError !== null}
            aria-describedby={validationError !== null ? `${id}-error` : undefined}
            className="flex-1 font-mono"
            rows={3}
            spellCheck={false}
            data-testid={id}
          />
        ) : (
          <Input
            id={id}
            value={draft}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
            disabled={disabled}
            aria-invalid={validationError !== null}
            aria-describedby={validationError !== null ? `${id}-error` : undefined}
            className="flex-1"
            data-testid={id}
          />
        )}
        <Button
          type="button"
          size="sm"
          onClick={commit}
          disabled={disabled || validationError !== null || draft === value}
          data-testid={`${id}-save`}
        >
          {t("common.save")}
        </Button>
      </div>
      {validationError !== null ? <p role="alert" id={`${id}-error`} className="text-micro ave-mark-destructive">{validationError}</p> : null}
      {help ? (
        <p className="text-micro text-muted-foreground" data-testid={`${id}-help`}>{help}</p>
      ) : null}
      {children}
    </div>
  );
}
