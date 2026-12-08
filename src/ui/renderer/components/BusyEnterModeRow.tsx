import { CornerDownLeft } from "lucide-react";
import { Kbd } from "../../../components/ui/kbd.js";
import { useTranslation } from "../../../i18n/react.js";
import { busyEnterOtherShortcutLabel } from "../utils/composer-placeholder.js";
import type { BusyEnterMode } from "../hooks/use-settings-orchestration.js";

interface BusyEnterModeRowProps {
  mode: BusyEnterMode;
  /** Sends the draft with the mode Enter does not use; the same path as Alt+Enter. */
  onSendOtherMode: () => void;
  disabled: boolean;
}

/** Shown while a turn runs: what Enter does now, and the opposite action. */
export function BusyEnterModeRow({ mode, onSendOtherMode, disabled }: BusyEnterModeRowProps) {
  const { t } = useTranslation();
  const shortcut = busyEnterOtherShortcutLabel();
  const other: BusyEnterMode = mode === "steer" ? "queue" : "steer";
  const otherLabel = t(other === "steer" ? "composerBusyEnter.steerActionAria" : "composerBusyEnter.queueActionAria", { shortcut });
  return (
    <div
      className="flex min-w-0 items-center justify-between gap-2 px-4 pt-1 text-micro text-muted-foreground"
      data-testid="composer-busy-enter-row"
      data-busy-enter-mode={mode}
    >
      <span className="flex min-w-0 items-center gap-1 truncate" data-testid="composer-busy-enter-mode">
        <CornerDownLeft className="h-3 w-3 shrink-0" aria-hidden="true" />
        {t(mode === "steer" ? "composerBusyEnter.enterSteers" : "composerBusyEnter.enterQueues")}
      </span>
      <button
        type="button"
        onClick={onSendOtherMode}
        disabled={disabled}
        aria-label={otherLabel}
        aria-keyshortcuts="Alt+Enter"
        title={otherLabel}
        data-testid="composer-busy-enter-other"
        className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded border border-border px-1.5 text-tiny font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
      >
        {t(other === "steer" ? "composerBusyEnter.steerAction" : "composerBusyEnter.queueAction")}
        <Kbd tone="plain">{shortcut}</Kbd>
      </button>
    </div>
  );
}
