import { useEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { useTranslation } from "../../../i18n/react.js";
import { composeErrorReport, issueAddress, type ErrorReportScope, type ReportedProblem } from "../../../shared/error-report.js";
import { getApi } from "../api-client.js";

type Outcome = "copied" | "copy-failed" | "open-failed" | "pasting";

/** The person edits the text and posts it on the public issue tracker in their own browser. Ave itself sends nothing. */
export function ReportProblemDialog({ problem, scope = "current", open, onOpenChange }: {
  problem: ReportedProblem;
  scope?: ErrorReportScope;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; platform: string } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // The text is composed once per opening; later renders must not replace what the person wrote.
  const latest = useRef({ problem, scope, t });
  latest.current = { problem, scope, t };

  useEffect(() => {
    if (!open) { setDraft(null); setOutcome(null); return; }
    let current = true;
    void (async () => {
      const { problem, scope, t } = latest.current;
      const result = await getApi().getErrorReportContext(scope, problem.at).catch(() => null);
      if (!current) return;
      const context = result?.ok ? result.context : null;
      const words = { heading: t("errorReport.whatHappened"), facts: t("errorReport.facts") };
      setDraft({ text: composeErrorReport(problem, context, words, new URL(".", document.baseURI).href), platform: context?.platform ?? "win32" });
    })();
    return () => { current = false; };
  }, [open]);

  useEffect(() => {
    const field = textRef.current;
    if (!draft || !field || document.activeElement === field) return;
    // Below the first heading, where the person writes.
    const start = field.value.indexOf("\n") + 2;
    field.focus();
    field.setSelectionRange(start, start);
    field.scrollTop = 0;
  }, [draft]);

  const address = draft && issueAddress(problem, draft.text, draft.platform);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };
  const handleOpen = async () => {
    if (!draft || !address) return;
    if (!address.complete && !await copy(draft.text)) { setOutcome("copy-failed"); return; }
    const result = await getApi().openExternalUrl(address.url).catch(() => null);
    setOutcome(!result?.ok ? "open-failed" : address.complete ? null : "pasting");
  };
  const failed = outcome === "copy-failed" || outcome === "open-failed";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" data-testid="error-report" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t("errorReport.title")}</DialogTitle>
          <DialogDescription>{t("errorReport.publicNotice")}</DialogDescription>
        </DialogHeader>
        <Textarea
          ref={textRef}
          className="min-h-64 font-mono text-micro"
          aria-label={t("errorReport.textLabel")}
          value={draft?.text ?? ""}
          readOnly={!draft}
          spellCheck={false}
          onChange={(event) => { setOutcome(null); setDraft(draft && { ...draft, text: event.target.value }); }}
          data-testid="error-report-text"
        />
        {address && !address.complete && outcome === null && (
          <p className="text-micro text-muted-foreground" data-testid="error-report-too-long">{t("errorReport.tooLong")}</p>
        )}
        {outcome && <p role={failed ? "alert" : "status"} className={`text-micro ${failed ? "ave-mark-destructive" : "text-muted-foreground"}`}>{t(`errorReport.outcome.${outcome}`)}</p>}
        <DialogFooter className="gap-2">
          <Button variant="secondary" disabled={!draft} onClick={() => void (async () => {
            if (draft) setOutcome(await copy(draft.text) ? "copied" : "copy-failed");
          })()}>{t("errorReport.copy")}</Button>
          <Button disabled={!draft} onClick={() => void handleOpen()} data-testid="error-report-open">{t("errorReport.open")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Opens the report window from the place that shows the problem. */
export function ReportProblemButton({ problem, className, variant = "outline" }: {
  problem: ReportedProblem;
  className?: string;
  variant?: "outline" | "link" | "secondary";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // A surface that knows no time shows its problem as soon as it happens.
  const [shownAt] = useState(() => Date.now());
  return (
    <>
      <Button type="button" variant={variant} size="sm" className={className} onClick={() => setOpen(true)} data-testid="error-report-button">
        {t("errorReport.button")}
      </Button>
      <ReportProblemDialog problem={{ at: shownAt, ...problem }} open={open} onOpenChange={setOpen} />
    </>
  );
}
