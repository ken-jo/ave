import { type RefObject, useEffect, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { DisplayPage, PageBinding, PageRequests, TranscriptPages } from "../../../shared/transcript-pages.js";
import { TranscriptStore } from "../state/transcript-store.js";

type Selection = Omit<PageRequests["open"], "requestId">;
type Direction = "before" | "after";
interface PageWindow {
  /** Original immutable deliveries in document order. A turn can span page boundaries. */
  pages: readonly DisplayPage[];
  loading?: Direction;
  limited: boolean;
  load(direction: Direction): Promise<void>;
  /** Release only pages outside the mounted range, after the view has preserved its anchor. */
  retain(first: DisplayPage, last: DisplayPage): void;
}
type View = { state: "building"; bytes: number; cancel(): void }
  | { state: "ready"; store: TranscriptStore; page: DisplayPage; watermark: number; pendingEvents: NonNullable<PageBinding["pendingEvents"]>; window?: PageWindow }
  | { state: "unavailable" } | { state: "cancelled" };

// Tied schedules can fill a whole page without advancing the message ordinal.
function adjacent(left: DisplayPage, right: DisplayPage) {
  return left.active === right.active && left.after !== undefined && right.before !== undefined
    && left.end === right.start && left.preceding.schedules + left.schedules.length === right.preceding.schedules;
}

function validStart(page: DisplayPage) {
  return (page.before !== undefined) === (page.start > 0 || page.preceding.schedules > 0);
}

/** Consumers opt in with a stable selection before entry. Invalidations discard the entire joined revision. */
export function useTranscriptPages(api: TranscriptPages, selection?: Selection, viewport?: RefObject<HTMLElement | null>) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ api: TranscriptPages; selection: Selection; view: View }>();
  useEffect(() => {
    if (!selection) {
      setResult(undefined);
      return;
    }
    let live = true;
    let building = true;
    const publish = (view: View) => { if (live) setResult({ api, selection, view }); };
    const stop = (state: "unavailable" | "cancelled") => {
      if (!live) return;
      publish({ state });
      live = false;
      store.close();
    };
    const failed = () => stop("unavailable");
    const cancel = () => { if (building) stop("cancelled"); };
    const progress = (bytes: number) => publish({ state: "building", bytes, cancel });
    const store = new TranscriptStore(api, document, failed, progress);
    progress(0);
    void store.open(selection).then(async opened => {
      if (!live) return;
      if ("error" in opened) return failed();
      const page = await store.read({ direction: "latest" });
      if (!live) return;
      building = false;
      if ("error" in page || page.after || !validStart(page) || (page.before && !page.entries.length && !page.schedules.length)) return failed();
      const ready = { state: "ready" as const, store, watermark: opened.watermark };
      // The live turn owns its event join. Reading history must never drain events for it.
      if (page.active || selection.surface.kind === "live") return publish({ ...ready, page, pendingEvents: store.pendingEvents });
      let pages: readonly DisplayPage[] = [page];
      let loading: Direction | undefined;
      const show = (limited = false) => publish({
        ...ready, page: pages[pages.length - 1], pendingEvents: store.pendingEvents,
        window: { pages, loading, limited, load, retain },
      });
      function retain(first: DisplayPage, last: DisplayPage) {
        if (!live || loading) return;
        const from = pages.indexOf(first);
        const to = pages.indexOf(last);
        if (from < 0 || to < from || (from === 0 && to === pages.length - 1)) return;
        pages.forEach((held, i) => { if (i < from || i > to) store.release(held); });
        pages = pages.slice(from, to + 1);
        show();
      }
      async function load(direction: Direction) {
        if (!live || loading) return;
        const before = direction === "before";
        const edge = before ? pages[0] : pages[pages.length - 1];
        const cursor = edge[direction];
        if (!cursor) return;
        loading = direction;
        show();
        const next = await store.read({ direction, cursor });
        if (!live) return;
        loading = undefined;
        if ("error" in next) {
          // Keep the displayed window on pressure; a view can release offscreen deliveries before retrying.
          if (next.error === "resource") return show(true);
          return failed();
        }
        if (!validStart(next) || !(next.entries.length || next.schedules.length)
          || !(before ? adjacent(next, edge) : adjacent(edge, next))) return failed();
        pages = before ? [next, ...pages] : [...pages, next];
        show();
      }
      show();
    }).catch(failed);
    return () => { live = false; store.close(); };
  }, [api, selection]);
  const view = selection && result?.selection === selection && result.api === api ? result.view : undefined;
  usePageDemand(view?.state === "ready" ? view.window : undefined, viewport);
  return view?.state === "unavailable" && selection
    ? { ...view, message: t("app.sessionLoadFailed", { requested: selection.sessionId }) } : view;
}

/** Opt-in only. The transcript window owns anchoring and releases pages after unmounting their last visible rows. */
function usePageDemand(range?: PageWindow, viewport?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = viewport?.current;
    if (!root || !range || range.loading || range.limited) return;
    const first = range.pages[0];
    const last = range.pages[range.pages.length - 1];
    const fill = () => {
      // Three maximum envelopes leave room for acquisition and acknowledgements in the first-screen IPC budget.
      if (root.clientHeight > 0 && root.scrollHeight <= root.clientHeight && first.before && range.pages.length < 3) {
        void range.load("before");
      }
    };
    const scroll = () => {
      if (!root.clientHeight) return;
      if (root.scrollTop <= 96 && first.before) void range.load("before");
      else if (root.scrollHeight - root.scrollTop - root.clientHeight <= 96 && last.after) void range.load("after");
    };
    const wheel = (event: WheelEvent) => {
      if (root.clientHeight && root.scrollHeight <= root.clientHeight && event.deltaY < 0 && first.before) void range.load("before");
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fill);
    observer?.observe(root);
    root.addEventListener("scroll", scroll);
    root.addEventListener("wheel", wheel, { passive: true });
    fill();
    return () => {
      observer?.disconnect();
      root.removeEventListener("scroll", scroll);
      root.removeEventListener("wheel", wheel);
    };
  }, [range, viewport]);
}
