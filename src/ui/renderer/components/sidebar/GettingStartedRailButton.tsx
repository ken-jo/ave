import { useTranslation } from "../../../../i18n/react.js";
import type { TourState } from "../../../../shared/tour-contract.js";
import { guideProgress, showGuideRow } from "../../onboarding/getting-started.js";
import { ProgressRingGlyph } from "../ProgressRingGlyph.js";
import { RailButton } from "./Rail.js";

/** The sidebar's Getting Started entry: a progress ring that opens the guide. Gone once the guide is done or hidden. */
export function GettingStartedRailButton({ state, current, onOpen }: { state: TourState | null; current: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  if (!showGuideRow(state) || state === null) return null;
  const { completed, total } = guideProgress(state);
  return (
    <RailButton
      label={t("gettingStarted.railLabel", { completed: String(completed), total: String(total) })}
      icon={<ProgressRingGlyph pct={(completed / total) * 100} stroke="hsl(var(--primary))" className="h-4 w-4" />}
      current={current}
      onClick={onOpen}
      data-testid="sidebar-getting-started"
    />
  );
}
