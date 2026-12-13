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
      className="relative flex min-w-0 items-center rounded-full border border-divider bg-accent"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
    >
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="min-w-0 rounded-l-full"
        data-testid="release-badge:open"
        title={title}
        aria-label={title}
        onClick={() => onOpen(scenarioId)}
      >
        <span aria-hidden="true">✦</span>
        <span className="truncate">{title}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="size-6 shrink-0 rounded-r-full"
        data-testid="release-badge:dismiss"
        aria-label={t("releaseNotes.dismissBadge")}
        onClick={() => onDismiss(scenarioId)}
      >
        <X aria-hidden="true" className="size-3" />
      </Button>
    </div>
  );
}
