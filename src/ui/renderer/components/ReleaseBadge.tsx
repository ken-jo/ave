import { X } from "lucide-react";
import type { CSSProperties } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ReleaseScenarioId } from "../../../shared/tour-contract.js";
import { RELEASE_NOTES } from "../onboarding/release-notes.js";

interface ReleaseBadgeProps {
  scenarioId: ReleaseScenarioId;
  onOpen: (id: ReleaseScenarioId) => void;
  onDismiss: (id: ReleaseScenarioId) => void;
}

export function ReleaseBadge({ scenarioId, onOpen, onDismiss }: ReleaseBadgeProps) {
  const { t } = useTranslation();
  const title = t("releaseNotes.title", { version: RELEASE_NOTES[scenarioId].version });
  return (
    <div
      className="hidden min-w-[26px] max-w-full items-center rounded-full border border-divider bg-accent @min-[26px]/toolbar-spare:flex"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
    >
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="w-[24px] min-w-0 rounded-full px-0 @min-[160px]/toolbar-spare:w-auto @min-[160px]/toolbar-spare:rounded-r-none @min-[160px]/toolbar-spare:px-2"
        data-testid="release-badge:open"
        title={title}
        aria-label={title}
        onClick={() => onOpen(scenarioId)}
      >
        <span aria-hidden="true">✦</span>
        <span className="hidden truncate @min-[160px]/toolbar-spare:block">{title}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="hidden size-6 shrink-0 rounded-r-full @min-[160px]/toolbar-spare:inline-flex"
        data-testid="release-badge:dismiss"
        aria-label={t("releaseNotes.dismissBadge")}
        onClick={() => onDismiss(scenarioId)}
      >
        <X aria-hidden="true" className="size-3" />
      </Button>
    </div>
  );
}
