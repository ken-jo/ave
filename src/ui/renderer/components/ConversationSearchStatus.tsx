import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import { useTranslation } from "../../../i18n/react.js";
import { SESSION_SEARCH_LIMIT, type SessionSearchGap } from "../../../shared/session-search.js";

const GAP_TEXT = {
  busy: "conversationSearch.busy",
  unavailable: "conversationSearch.unavailable",
  off: "sessionIndexing.disabled",
} as const satisfies Record<SessionSearchGap, string>;

// The heading and the first line of the first result; with less than that in the list, no conversation is seen.
const SEEN_FROM_PX = 64;

/** Stays mounted while empty: a live region that appears together with its text is not always read out. */
export function ConversationSearchStatus({ loading, delayed, gap, found, onRetry, section }: {
  loading: boolean;
  delayed: boolean;
  gap: SessionSearchGap | undefined;
  found: number | undefined;
  /** Present once the search no longer repeats itself. */
  onRetry: (() => void) | undefined;
  /** The results when they are part of a longer list. The line then keeps its height during a search and leads to them. */
  section?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const line = useRef<HTMLDivElement>(null);
  const [outOfView, setOutOfView] = useState(false);
  const hasResults = !loading && !gap && !!found;
  useEffect(() => {
    const node = section?.current;
    if (!hasResults || !node) return;
    const observer = new IntersectionObserver((entries) => {
      const inView = entries.at(-1)?.isIntersecting === true;
      // The button goes away; keep the keyboard where it was.
      if (inView && line.current?.contains(document.activeElement)) line.current.focus();
      setOutOfView(!inView);
    }, { root: node.closest(".overflow-y-auto"), rootMargin: `0px 0px -${SEEN_FROM_PX}px 0px` });
    observer.observe(node);
    return () => {
      observer.disconnect();
      setOutOfView(false);
    };
  }, [hasResults, section]);
  const showSection = () => {
    section?.current?.scrollIntoView({ block: "nearest" });
    section?.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  const count = String(found);
  const limited = found === SESSION_SEARCH_LIMIT;
  const text = gap ? t(onRetry ? "conversationSearch.stopped" : GAP_TEXT[gap])
    : loading ? t(delayed ? "conversationSearch.waiting" : "conversationSearch.searching")
      : found !== undefined && t(limited ? "conversationSearch.foundAtLeast" : "conversationSearch.found", { count });
  return (
    <div ref={line} tabIndex={-1} className={gap || delayed || (section && found !== undefined) ? "flex min-h-8 items-center gap-2 px-3 py-1 text-micro text-muted-foreground" : "sr-only"}>
      {delayed && <Loader size={12} />}
      <p role="status" className={gap || loading ? undefined : "sr-only"}>{text}</p>
      {hasResults && outOfView && (
        <Button type="button" size="compact" variant="secondary" onClick={showSection}>
          <ArrowDown aria-hidden="true" className="h-3 w-3" />
          {t(limited ? "conversationSearch.goToAtLeast" : "conversationSearch.goTo", { count })}
        </Button>
      )}
      {onRetry && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            // The button goes away with this click; keep the keyboard where it was.
            line.current?.focus();
            onRetry();
          }}
        >
          {t("common.retry")}
        </Button>
      )}
    </div>
  );
}
