import { useContext, useEffect, useMemo } from "react";
import type { ReleaseScenarioId } from "../../../shared/tour-contract.js";
import { useTranslation } from "../../../i18n/react.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import { RELEASE_NOTES } from "../onboarding/release-notes.js";

/** Keeps the release's "what's new" entry in the notices history until it is opened or cleared; the tour state remembers which. */
export function ReleaseNotice({ scenarioId, onOpen, onDismiss }: {
  scenarioId: ReleaseScenarioId | null;
  onOpen: (id: ReleaseScenarioId) => void;
  onDismiss: (id: ReleaseScenarioId) => void;
}) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const notice = useMemo<NoticeInput | null>(() => scenarioId && {
    severity: "info",
    message: t("releaseNotes.title", { version: RELEASE_NOTES[scenarioId].version }),
    actions: [{ key: "open", label: t("releaseNotes.open"), run: () => onOpen(scenarioId) }],
    onClear: () => onDismiss(scenarioId),
  }, [scenarioId, onOpen, onDismiss, t]);
  const id = "release-notes";
  useBannerNotice(id, notice);
  // Settled here or in another window: nothing is left to open, so the entry goes instead of staying as history.
  useEffect(() => { if (!notice) history?.clear(id); }, [history, notice]);
  return null;
}
