import { useEffect, useState, type ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatEntry, ToolEntryItem } from "../../../lib/chat-stream-state.js";
import type { HeldResultDetail, SafetyFilterMark } from "../../../shared/safety-filter.js";
import { getApi } from "../api-client.js";

const isHidden = (mark: SafetyFilterMark) => mark.state === "held" || (mark.state === "unchecked" && mark.hidden === true);

function statusKey(mark: SafetyFilterMark): string {
  if (mark.state === "unchecked") return mark.hidden ? "safetyFilter.status.uncheckedHidden" : "safetyFilter.status.unchecked";
  return mark.state === "held" ? "safetyFilter.status.held" : "safetyFilter.status.suspicious";
}

/** What the filter says about a result, in the place of "Done". */
export function SafetyFilterBadge({ mark }: { mark: SafetyFilterMark }) {
  const { t } = useTranslation();
  return <Badge variant="outline" className="min-w-0 border-warning-fill px-1 py-0 text-tiny text-foreground [&>svg]:text-warning-fill" data-testid="safety-filter-status">{t(statusKey(mark))}</Badge>;
}

/** The most serious mark among a group's results, for its closed header. */
export function groupMark(tools: readonly ToolEntryItem[]): SafetyFilterMark | undefined {
  const marks = tools.flatMap(({ safetyFilter }) => safetyFilter ?? []);
  return marks.find(isHidden) ?? marks.find(({ state }) => state === "suspicious") ?? marks[0];
}

function useHeldResult(sessionId: string | undefined, id: string) {
  const [detail, setDetail] = useState<HeldResultDetail | "gone" | null>(null);
  useEffect(() => {
    if (!sessionId) return undefined;
    let isCurrent = true;
    void getApi().heldResult({ sessionId, id }).then((result) => { if (isCurrent) setDetail(result.ok ? result.detail : "gone"); })
      .catch(() => { if (isCurrent) setDetail("gone"); });
    return () => { isCurrent = false; };
  }, [id, sessionId]);
  const answer = async (given: "shown" | "kept") => {
    if (!sessionId) return;
    const result = await getApi().heldResultAnswer({ sessionId, id, answer: given }).catch(() => null);
    setDetail(result?.ok ? result.detail : "gone");
  };
  return { detail, answer };
}

/** In an open tool row: what a mark means. A result that was held back has its own card below the work. */
export function SafetyFilterNote({ mark, sessionId, open }: { mark: SafetyFilterMark | undefined; sessionId: string | undefined; open: boolean }) {
  if (!mark || !open || isHidden(mark)) return null;
  return mark.state === "unchecked" ? <UncheckedNote mark={mark} /> : <SuspiciousNote mark={mark} sessionId={sessionId} />;
}

/** Below a turn's work, which folds away when it is done: the results that were held back, and how many others are marked. */
export function SafetyFilterSummary({ groups, sessionId }: { groups: readonly ChatEntry[]; sessionId: string | undefined }) {
  const { t } = useTranslation();
  const marks = groups.flatMap((entry) => entry.kind === "tool_group" ? entry.tools.flatMap(({ safetyFilter }) => safetyFilter ?? []) : []);
  if (marks.length === 0) return null;
  const passed = marks.filter((mark) => !isHidden(mark));
  const suspicious = passed.filter(({ state }) => state === "suspicious").length;
  const unchecked = passed.length - suspicious;
  return (
    <div className="space-y-2">
      {marks.filter(isHidden).map((mark) => <HeldResultCard key={mark.id} mark={mark} sessionId={sessionId} />)}
      {passed.length > 0 ? (
        <p className="px-3 text-micro ave-mark-warning" data-testid="safety-filter-counts">
          {[t("safetyFilter.title"), suspicious > 0 ? t("safetyFilter.count.suspicious", { count: suspicious }) : "", unchecked > 0 ? t("safetyFilter.count.unchecked", { count: unchecked }) : ""].filter(Boolean).join(" · ")}
        </p>
      ) : null}
    </div>
  );
}

const factsOf = (mark: SafetyFilterMark, source: string | undefined, probability: (percent: number) => string): string =>
  [source, mark.state === "unchecked" ? undefined : probability(Math.round(mark.probability * 100)), mark.judge?.model].filter(Boolean).join(" · ");

function Quote({ children }: { children: ReactNode }) {
  return <blockquote className="border-l-2 border-warning-fill pl-2 text-body-sm wrap-anywhere">{children}</blockquote>;
}

function HeldResultCard({ mark, sessionId }: { mark: SafetyFilterMark; sessionId: string | undefined }) {
  const { t } = useTranslation();
  const { detail, answer } = useHeldResult(sessionId, mark.id);
  const [busy, setBusy] = useState(false);
  const known = detail === "gone" ? null : detail;
  const give = async (given: "shown" | "kept") => {
    setBusy(true);
    await answer(given);
    setBusy(false);
  };
  const reason = mark.state === "unchecked" ? t(`safetyFilter.miss.${mark.miss}`) : t(`safetyFilter.finding.${mark.state === "held" ? mark.finding : "steers"}`);
  return (
    <section className="space-y-2 rounded-md border border-warning-fill bg-warning-wash px-3 py-2" aria-label={t("safetyFilter.card.title")} data-testid="safety-filter-card">
      <p className="flex items-center gap-2 text-body-sm font-medium"><ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning-fill" aria-hidden />{t("safetyFilter.card.title")}</p>
      <p className="text-body-sm text-muted-foreground">{reason} {t(known?.answer === "shown" ? "safetyFilter.card.shown" : "safetyFilter.card.unseen")}</p>
      {known?.passage ? <Quote>{known.passage}</Quote> : null}
      <p className="text-micro text-muted-foreground wrap-anywhere">{factsOf(mark, known?.source, (percent) => t("safetyFilter.probability", { percent }))}</p>
      {detail === "gone" ? <p className="text-micro text-muted-foreground">{t("safetyFilter.card.gone")}</p> : null}
      {known?.canShow ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} data-testid="safety-filter-keep" onClick={() => { void give("kept"); }}>{t("safetyFilter.card.keep")}</Button>
          <Button size="sm" variant="outline" disabled={busy} data-testid="safety-filter-show" onClick={() => { void give("shown"); }}>{t("safetyFilter.card.show")}</Button>
        </div>
      ) : null}
      <p role="status" className="text-micro text-muted-foreground empty:hidden">
        {known?.answer === "shown" ? t("safetyFilter.card.answeredShown") : known?.answer === "kept" ? t("safetyFilter.card.answeredKept") : ""}
      </p>
    </section>
  );
}

function SuspiciousNote({ mark, sessionId }: { mark: Extract<SafetyFilterMark, { finding: unknown }>; sessionId: string | undefined }) {
  const { t } = useTranslation();
  const { detail } = useHeldResult(sessionId, mark.id);
  const known = detail === "gone" ? null : detail;
  return (
    <div className="space-y-1 border-t px-3 py-2" data-testid="safety-filter-suspicious">
      <p className="text-body-sm text-muted-foreground">{t(`safetyFilter.finding.${mark.finding}`)} {t("safetyFilter.passedWithWarning")}</p>
      {known?.passage ? <Quote>{known.passage}</Quote> : null}
      <p className="text-micro text-muted-foreground wrap-anywhere">{factsOf(mark, known?.source, (percent) => t("safetyFilter.probability", { percent }))}</p>
    </div>
  );
}

function UncheckedNote({ mark }: { mark: Extract<SafetyFilterMark, { state: "unchecked" }> }) {
  const { t } = useTranslation();
  return (
    <p className="border-t px-3 py-2 text-body-sm text-muted-foreground" data-testid="safety-filter-unchecked-note">
      {t(`safetyFilter.miss.${mark.miss}`)} {t("safetyFilter.passedUnchecked")}
    </p>
  );
}
