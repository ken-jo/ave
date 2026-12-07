import { Loader, useLoadingReveal } from "../../../../components/ui/loader.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatLocalClock } from "../../../../shared/format-time.js";
import { NEXT_DAY_SLOTS, type NextDay, type NextDayEvent, type NextDayMark, type NextDayRow } from "./next-day.js";

type Translate = ReturnType<typeof useTranslation>["t"];

/** One event in words: its time, its name, and whether it is a due date. */
function eventText(event: NextDayEvent, t: Translate): string {
  const name = event.kind === "due" ? t("projectHome.nextDayDueTitle", { title: event.title }) : event.title;
  return `${formatLocalClock(event.at)} ${name}${event.needsYou ? ` · ${t("projectHome.statusNeedsYou")}` : ""}`;
}

/**
 * A mark's silhouette (docs/DESIGN.md, Depth role `run-track`): a schedule item's fire is the full bar, a work item's due time the
 * short bar, and anything that needs the user the signal diamond, so no kind is told by colour alone. Each colour clears 3:1 on the
 * strip's sink (schemes.test.ts).
 */
function MarkShape({ mark }: { mark: NextDayMark }) {
  if (mark.needsYou) {
    return (
      <span aria-hidden="true" className="flex h-4 w-[8px] items-center justify-center" data-mark-shape="diamond">
        <span className="block size-[6px] rotate-45 rounded-(--shape-radius-xs) bg-signal-fill" />
      </span>
    );
  }
  if (mark.events.every((event) => event.kind === "due")) {
    return <span aria-hidden="true" className="block h-[8px] w-[4px] rounded-sm bg-muted-foreground" data-mark-shape="short" />;
  }
  return <span aria-hidden="true" className="block h-4 w-[4px] rounded-sm bg-muted-foreground" data-mark-shape="bar" />;
}

/**
 * The strip from now to +24 hours: a sink (concave, like the run track) with a mark for each half hour that holds anything. Each
 * mark is a labelled image naming everything in its half hour; the list under the strip says the same and is how the keyboard
 * reaches each item.
 */
function NextDayStrip({ day }: { day: NextDay }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <fieldset
        aria-label={t("projectHome.nextDayStripLabel", { count: day.marks.length })}
        className="relative h-[28px] min-w-0 rounded-md bg-sink shadow-(--depth-sink)"
        data-depth="sink"
        data-depth-role="track"
        data-testid="home-next-day-strip"
      >
        {day.marks.map((mark) => (
          <span
            key={mark.slot}
            role="img"
            aria-label={mark.events.map((event) => eventText(event, t)).join(", ")}
            title={mark.events.map((event) => eventText(event, t)).join("\n")}
            className="absolute top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center"
            style={{ left: `${((mark.slot + 0.5) / NEXT_DAY_SLOTS) * 100}%` }}
            data-testid="home-next-day-mark"
            data-slot={mark.slot}
            data-needs-you={mark.needsYou ? "true" : undefined}
          >
            <MarkShape mark={mark} />
          </span>
        ))}
      </fieldset>
      <div aria-hidden="true" className="flex justify-between text-micro text-muted-foreground">
        <span>{t("projectHome.nextDayNow")}</span>
        <span>{t("projectHome.nextDayHalf")}</span>
        <span>{t("projectHome.nextDayEnd")}</span>
      </div>
    </div>
  );
}

function NextDayRowButton({ row, onOpen }: { row: NextDayRow; onOpen: (row: NextDayRow) => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-center gap-3 rounded-md px-1 py-1.5 text-left text-body-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => onOpen(row)}
      data-testid="home-next-day-row"
      data-kind={row.kind}
      data-id={row.id}
    >
      <span className="w-12 shrink-0 text-muted-foreground tabular-nums">{formatLocalClock(row.at)}</span>
      <span className="min-w-0 flex-1 truncate" title={row.title}>{row.title}</span>
      {row.kind === "due" ? (
        <span className="shrink-0 rounded-sm border border-border px-1.5 text-micro text-muted-foreground">{t("projectHome.nextDayDue")}</span>
      ) : null}
      {row.more > 0 ? <span className="shrink-0 text-micro text-muted-foreground tabular-nums">{t("projectHome.nextDayMore", { count: row.more })}</span> : null}
      {row.needsYou ? (
        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-signal-wash px-2 py-0.5 text-micro font-medium text-foreground" data-signal="next-day">
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" />
          {t("projectHome.statusNeedsYou")}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The project home's 앞으로 24시간 card: the schedule's fires and the board's due dates from now to +24 hours, on the strip and
 * in a list of times. A source that needs the user is the signal. Until the schedule's first read it says it is loading; a
 * source that could not be read says so.
 */
export function HomeNextDayCard({ loaded, errors, day, onOpen }: {
  loaded: boolean;
  errors: readonly string[];
  day: NextDay;
  onOpen: (row: NextDayRow) => void;
}) {
  const { t } = useTranslation();
  const loading = useLoadingReveal(!loaded);
  const body = (() => {
    if (loading === "waiting") return <div aria-busy="true" className="min-h-8" data-testid="home-next-day-waiting" />;
    if (loading === "shown") {
      return (
        <p role="status" aria-busy="true" className="flex items-center gap-1.5 text-micro text-muted-foreground" data-testid="home-next-day-loading">
          <Loader size={12} />
          {t("projectHome.routinesLoading")}
        </p>
      );
    }
    return (
      <>
        {errors.map((error) => <p key={error} role="alert" className="text-micro text-destructive" data-testid="home-next-day-error">{error}</p>)}
        {day.events.length === 0 ? (
          <p className="text-body-sm text-muted-foreground" data-testid="home-next-day-empty">{t("projectHome.nextDayEmpty")}</p>
        ) : (
          <>
            <NextDayStrip day={day} />
            <ul className="min-w-0">
              {day.rows.map((row) => (
                <li key={row.key} className="min-w-0 border-b border-border last:border-b-0">
                  <NextDayRowButton row={row} onOpen={onOpen} />
                </li>
              ))}
            </ul>
            {day.hiddenRows > 0 ? <p className="text-micro text-muted-foreground">{t("projectHome.nextDayHiddenRows", { count: day.hiddenRows })}</p> : null}
          </>
        )}
      </>
    );
  })();
  return (
    <section aria-labelledby="home-next-day-title" className="flex min-w-0 flex-col gap-2" data-testid="home-next-day">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        <h3 id="home-next-day-title" className="text-body-sm font-semibold">{t("projectHome.nextDayTitle")}</h3>
        {loaded && day.events.length > 0 ? (
          <span className="text-micro text-muted-foreground" data-testid="home-next-day-counts">
            {t("projectHome.nextDayCounts", { fires: day.routineFires, due: day.dueItems })}
          </span>
        ) : null}
      </div>
      {body}
    </section>
  );
}
