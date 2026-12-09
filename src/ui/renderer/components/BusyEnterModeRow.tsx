import { Button } from "../../../components/ui/button.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { useTranslation } from "../../../i18n/react.js";
import type { BusyEnterMode } from "../hooks/use-settings-orchestration.js";
import { resolveShortcut } from "../../../shared/shortcuts.js";
import { rendererShortcutPlatform, useShortcutHint, useShortcutSettings } from "../hooks/use-shortcuts.js";

interface BusyEnterModeRowProps {
  mode: BusyEnterMode;
  onSendOtherMode: () => void;
  disabled: boolean;
  hasQueueSelection?: boolean;
}

export function BusyEnterModeRow({ mode, onSendOtherMode, disabled, hasQueueSelection }: BusyEnterModeRowProps) {
  const { t } = useTranslation();
  const enterHint = useShortcutHint("composer.send");
  const otherHint = useShortcutHint("composer.sendOtherMode");
  const otherBinding = resolveShortcut("composer.sendOtherMode", useShortcutSettings(), rendererShortcutPlatform());
  const sendNowHint = useShortcutHint("composer.sendNow");
  const otherLabel = t(mode === "steer" ? "composerBusyEnter.queueAction" : "composerBusyEnter.steerAction");
  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 pt-1 text-micro text-muted-foreground"
      data-testid="composer-busy-enter-row"
      data-busy-enter-mode={mode}
    >
      <span className="inline-flex items-center gap-1 break-keep" data-testid="composer-busy-enter-mode">
        {enterHint && <Kbd>{enterHint}</Kbd>}
        {t(mode === "steer" ? "composerBusyEnter.enterSteers" : "composerBusyEnter.enterQueues")}
      </span>
      {sendNowHint && !hasQueueSelection && (
        <span className="inline-flex items-center gap-1 break-keep">
          <Kbd>{sendNowHint}</Kbd>
          {t("composerBusyEnter.sendNow")}
        </span>
      )}
      <Button
        type="button"
        variant="secondary"
        size="compact"
        onClick={onSendOtherMode}
        disabled={disabled}
        aria-label={otherLabel}
        aria-keyshortcuts={otherBinding ?? undefined}
        data-testid="composer-busy-enter-other"
      >
        {otherLabel}
        {otherHint && <Kbd tone="inherit">{otherHint}</Kbd>}
      </Button>
    </div>
  );
}
