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
  /** Why the action is unavailable beyond the plain draft state, such as the draft being over the queue limit. Disables it. */
  disabledReason?: string;
  hasQueueSelection?: boolean;
}

export function BusyEnterModeRow({ mode, onSendOtherMode, disabled, disabledReason, hasQueueSelection }: BusyEnterModeRowProps) {
  const { t } = useTranslation();
  const enterHint = useShortcutHint("composer.send");
  const otherHint = useShortcutHint("composer.sendOtherMode");
  const otherBinding = resolveShortcut("composer.sendOtherMode", useShortcutSettings(), rendererShortcutPlatform());
  const sendNowHint = useShortcutHint("composer.sendNow");
  const otherLabel = t(mode === "steer" ? "composerBusyEnter.queueAction" : "composerBusyEnter.steerAction");
  // While a reason blocks the queue (the draft is over the limit), neither Enter, Send now nor the action will take it:
  // both hints dim and the action's label mutes, since the shared disabled secondary style only dashes the border.
  const blocked = disabledReason !== undefined;
  const hintTone = blocked ? "text-muted-foreground/(--opacity-half)" : "";
  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 pt-1 text-micro text-muted-foreground"
      data-testid="composer-busy-enter-row"
      data-busy-enter-mode={mode}
    >
      <span
        className={`inline-flex items-center gap-1 break-keep ${hintTone}`}
        data-testid="composer-busy-enter-mode"
      >
        {enterHint && <Kbd>{enterHint}</Kbd>}
        {t(mode === "steer" ? "composerBusyEnter.enterSteers" : "composerBusyEnter.enterQueues")}
      </span>
      {sendNowHint && !hasQueueSelection && (
        <span className={`inline-flex items-center gap-1 break-keep ${hintTone}`} data-testid="composer-busy-enter-send-now">
          <Kbd>{sendNowHint}</Kbd>
          {t("composerBusyEnter.sendNow")}
        </span>
      )}
      {/* A disabled button takes no pointer events, so the reason's tooltip sits on a wrapper that does. */}
      <span className="inline-flex" title={disabledReason} data-testid="composer-busy-enter-other-wrapper">
        <Button
          type="button"
          variant="secondary"
          size="compact"
          onClick={onSendOtherMode}
          disabled={disabled || blocked}
          className={blocked ? "text-muted-foreground" : undefined}
          aria-label={otherLabel}
          aria-description={disabledReason}
          aria-keyshortcuts={otherBinding ?? undefined}
          data-testid="composer-busy-enter-other"
        >
          {otherLabel}
          {otherHint && <Kbd tone="inherit">{otherHint}</Kbd>}
        </Button>
      </span>
    </div>
  );
}
