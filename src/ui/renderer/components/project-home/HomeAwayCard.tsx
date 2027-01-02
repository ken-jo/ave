import { Loader, useLoadingReveal } from "../../../../components/ui/loader.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { awayHasNews, type AwaySummary } from "./away-summary.js";

/** What the card has to say: still reading; the home was never left before; a read failed; or what happened since. */
export type HomeAwayState =
  | { kind: "loading" }
  | { kind: "first-visit" }
  /** The record of the last visit could not be read: no span to count, and nothing is said about one. */
  | { kind: "unreadable" }
  | { kind: "summary"; summary: AwaySummary; errors: readonly string[] };

const PILL = "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-micro font-medium tabular-nums";

/**
 * The project home's 자리 비운 사이 card: since the user last left this home, how many runs finished, broke or came to need the
 * user, each in words beside its count. A failure is destructive and needing the user the signal pill (docs/DESIGN.md, Signal),
 * as on the routine card. The first visit says so rather than show zeros; a source that could not be read says so beside the
 * counts from the other, and counts that may be short (records already let go of older runs) say that too.
 */
export function HomeAwayCard({ state }: { state: HomeAwayState }) {
  const { t, locale } = useTranslation();
  const loading = useLoadingReveal(state.kind === "loading");
  const body = (() => {
    if (state.kind === "loading") {
      if (loading !== "shown") return <div aria-busy="true" className="min-h-8" data-testid="home-away-waiting" />;
      return (
        <p role="status" aria-busy="true" className="flex items-center gap-1.5 text-micro text-muted-foreground" data-testid="home-away-loading">
          <Loader size={12} />
          {t("projectHome.awayLoading")}
        </p>
      );
    }
    if (state.kind === "unreadable") {
      return <p role="alert" className="text-micro ave-mark-destructive" data-testid="home-away-error">{t("projectHome.awayUnreadable")}</p>;
    }
    if (state.kind === "first-visit") {
      return <p className="text-body-sm text-muted-foreground" data-testid="home-away-first-visit">{t("projectHome.awayFirstVisit")}</p>;
    }
    const { summary, errors } = state;
    const rows = [
      { key: "completed", count: summary.completed, pill: (
          <span className={`${PILL} text-foreground`}>
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-success-fill" />
            {t("projectHome.awayCompleted", { count: summary.completed })}
          </span>
        ),
        detail: t("projectHome.awayCompletedDetail") },
      {
        key: "failed", count: summary.failed,
        pill: (
          <span className={`${PILL} ave-mark-destructive`}>
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive-fill" />
            {t("projectHome.awayFailed", { count: summary.failed })}
          </span>
        ),
        detail: t("projectHome.awayFailedDetail"),
      },
      {
        key: "needs-you", count: summary.needsYou,
        pill: (
          <span className={`${PILL} bg-signal-wash text-foreground`} data-signal="away">
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" />
            {t("projectHome.awayNeedsYou", { count: summary.needsYou })}
          </span>
        ),
        detail: t("projectHome.awayNeedsYouDetail"),
      },
    ].filter((row) => row.count > 0);
    return (
      <>
        {errors.map((error) => <p key={error} role="alert" className="text-micro ave-mark-destructive" data-testid="home-away-error">{error}</p>)}
        {awayHasNews(summary) ? (
          <ul className="min-w-0">
            {rows.map((row) => (
              <li key={row.key} className="flex min-w-0 items-center gap-3 border-b border-border py-1.5 last:border-b-0" data-testid="home-away-row" data-away={row.key} data-count={row.count}>
                {row.pill}
                <span className="min-w-0 flex-1 truncate text-body-sm">{row.detail}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-body-sm text-muted-foreground" data-testid="home-away-nothing">{t("projectHome.awayNothing")}</p>
        )}
        {summary.partial ? <p className="text-micro text-muted-foreground" data-testid="home-away-partial">{t("projectHome.awayPartial")}</p> : null}
      </>
    );
  })();
  return (
    <section aria-labelledby="home-away-title" className="flex min-w-0 flex-col gap-2" data-testid="home-away">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        <h3 id="home-away-title" className="text-body-sm font-semibold">{t("projectHome.awayTitle")}</h3>
        {state.kind === "summary" ? (
          <span className="text-micro text-muted-foreground" data-testid="home-away-since">
            {t("projectHome.awaySince", { when: formatMediumDateTime(state.summary.since, locale) })}
          </span>
        ) : null}
      </div>
      {body}
    </section>
  );
}
