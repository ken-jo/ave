/** Validate host-derived variables and shared bounds; use Map and Object.fromEntries against prototype keys. Require every
 * variable and let main expand the URI so omitted fields or user input cannot redirect the resource read. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog.js";
import { MCP_FIELD_LABEL_MAX_CHARS, McpValueField } from "./McpValueField.js";
import {
  isUsableTemplateVariableName,
  MCP_RESOURCE_TEMPLATE_MAX_VARIABLES,
  MCP_RESOURCE_TEMPLATE_VALUE_MAX_CHARS,
} from "../../../shared/mcp-resource-template-bounds.js";
import { displaySafeLabel } from "../../../shared/display-safe-text.js";
import { useTranslation } from "../../../i18n/react.js";
import type { PendingResourceTemplate } from "../hooks/use-resource-mention.js";

/**
 * The variables this form will offer.
 *
 * De-duplicated because one name is one field substituted at every occurrence, and capped
 * at the number main will carry. A name that fails the shape check is dropped — the host
 * derived this list from a template it had already validated, so a failure here means the
 * two disagree, and the honest response is to offer no field rather than one whose value
 * the expansion would ignore.
 */
function usableVariables(variables: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const name of variables) {
    if (!isUsableTemplateVariableName(name) || seen.has(name)) continue;
    if (kept.length >= MCP_RESOURCE_TEMPLATE_MAX_VARIABLES) break;
    seen.add(name);
    kept.push(name);
  }
  return kept;
}

export interface McpResourceTemplateDialogProps {
  /** The template awaiting values, or null when the dialog is closed. */
  pending: PendingResourceTemplate | null;
  onCancel: () => void;
  onSubmit: (values: Record<string, string>) => void;
}

export function McpResourceTemplateDialog({
  pending,
  onCancel,
  onSubmit,
}: McpResourceTemplateDialogProps) {
  const { t } = useTranslation();
  const [values, setValues] = useState<ReadonlyMap<string, string>>(() => new Map());

  const fields = useMemo(
    () => (pending ? usableVariables(pending.variables) : []),
    [pending],
  );

  // A fresh template starts from an empty form — never inherit the previous one's answers, which could send one server's
  // input to another's.
  useEffect(() => {
    setValues(new Map());
  }, [pending]);

  // Every variable is required (see the header): an unfilled one is a refusal in main. A template with no usable field is
  // not runnable at all rather than submitted empty.
  const runnable =
    fields.length > 0
    && fields.every((name) => (values.get(name) ?? "").trim().length > 0);

  const submit = useCallback(() => {
    if (!pending || !runnable) return;
    onSubmit(Object.fromEntries(fields.map((name) => [name, values.get(name) ?? ""])));
  }, [fields, onSubmit, pending, runnable, values]);

  if (!pending) return null;

  const unrunnable = fields.length === 0;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent size="md" data-testid="mcp-resource-template-dialog">
        <DialogHeader>
          <DialogTitle>
            {t("app.mcpResourceTemplateTitle", {
              name: displaySafeLabel(pending.label, MCP_FIELD_LABEL_MAX_CHARS),
            })}
          </DialogTitle>
          <DialogDescription>
            {t("app.mcpResourceTemplateDescription", {
              serverId: displaySafeLabel(pending.serverId, MCP_FIELD_LABEL_MAX_CHARS),
            })}
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <p className="text-micro text-muted-foreground">{t("app.mcpResourceTemplateUntrusted")}</p>

          {unrunnable ? (
            <p
              className="text-micro ave-mark-destructive"
              data-testid="mcp-resource-template-unrunnable"
              role="alert"
            >
              {t("app.mcpResourceTemplateUnrunnable")}
            </p>
          ) : null}

          {fields.map((name) => (
            <McpValueField
              key={name}
              id={`mcp-resource-template-var-${name}`}
              label={displaySafeLabel(name, MCP_FIELD_LABEL_MAX_CHARS)}
              caption={t("app.mcpResourceTemplateRequired")}
              data-testid={`mcp-resource-template-input-${name}`}
              maxLength={MCP_RESOURCE_TEMPLATE_VALUE_MAX_CHARS}
              onValueChange={(value) => setValues((previous) => new Map(previous).set(name, value))}
              value={values.get(name) ?? ""}
            />
          ))}

          <DialogFooter>
            <Button
              data-testid="mcp-resource-template-cancel"
              onClick={onCancel}
              type="button"
              variant="ghost"
            >
              {t("app.mcpResourceTemplateCancel")}
            </Button>
            <Button
              data-testid="mcp-resource-template-submit"
              disabled={!runnable}
              type="submit"
            >
              {t("app.mcpResourceTemplateSubmit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
