// The project home's record of the user's last visit, for the 자리 비운 사이 card.
import { useEffect, useRef, useState } from "react";
import { projectRootKey, type ProjectIdentity } from "../../../../shared/project-identity.js";

/** Which home: one project's, every project's, or not known yet (the window's project selection has not loaded). */
export type HomeScope = { kind: "root"; project: ProjectIdentity } | { kind: "all" } | undefined;
/** When the user last left a home (a root, or undefined for the all-projects home): ISO, null for the first visit, undefined until
 * the saved settings have loaded. */
export type HomeSeenAt = (root: string | undefined) => string | null | undefined;
export type RecordHomeSeen = (root: string | undefined, at: string) => void;

/** The span the 자리 비운 사이 card counts: from when the home was last left to when it was opened (or shown again). */
export interface AwaySpan {
  /** ISO, or null for the first visit. */
  since: string | null;
  /** When this visit began: the span ends here, so runs that happen while the home is watched are not "while away". */
  until: Date;
}

/**
 * When the user last left this home, frozen when the home opens so the card's span does not move while it is on screen: it runs
 * from that moment to when this visit began. The home counts as left when it closes, when the window switches it to another
 * project, when the window is hidden and when it loses focus (the last write before a quit that may not deliver one); a window
 * shown again starts a new span from when it was hidden. Nothing is recorded for a home whose last visit was never known (the
 * settings did not load), so an unread record is not written over.
 */
export function useAwaySince(scope: HomeScope, homeSeenAt: HomeSeenAt, recordHomeSeen: RecordHomeSeen, now: () => Date): AwaySpan | undefined {
  const root = scope?.kind === "root" ? scope.project.projectRoot : undefined;
  const key = scope === undefined ? null : scope.kind === "all" ? "all" : `root:${projectRootKey(root) ?? ""}`;
  const stored = key === null ? undefined : homeSeenAt(root);
  const [baseline, setBaseline] = useState<{ key: string; span: AwaySpan } | null>(null);
  const baselineKey = useRef<string | null>(null);
  const clock = useRef(now);
  clock.current = now;
  useEffect(() => {
    if (key === null || stored === undefined || baselineKey.current === key) return;
    baselineKey.current = key;
    setBaseline({ key, span: { since: stored, until: clock.current() } });
  }, [key, stored]);
  const record = useRef(recordHomeSeen);
  record.current = recordHomeSeen;
  useEffect(() => {
    if (key === null) return undefined;
    let hiddenAt: string | undefined;
    const leave = () => {
      if (baselineKey.current !== key) return;
      const at = clock.current().toISOString();
      record.current(root, at);
      return at;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") hiddenAt = leave();
      else if (hiddenAt !== undefined) {
        setBaseline({ key, span: { since: hiddenAt, until: clock.current() } });
        hiddenAt = undefined;
      }
    };
    const onBlur = () => { leave(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onBlur);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onBlur);
      window.removeEventListener("blur", onBlur);
      leave();
      if (baselineKey.current === key) baselineKey.current = null;
    };
  }, [key, root]);
  return baseline !== null && baseline.key === key ? baseline.span : undefined;
}
