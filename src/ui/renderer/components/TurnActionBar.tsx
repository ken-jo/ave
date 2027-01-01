import { Copy, Check, RefreshCw, GitBranch, Pin } from "lucide-react";
import { createContext, type ReactNode, use, useMemo } from "react";
import { CONFIRM_CLASS, useToggleConfirm } from "../../../components/ui/motion/use-toggle-confirm.js";
import { Button } from "../../../components/ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { TokenCostBadge, type TokenCostBadgePricing, type TokenCostBadgeProps } from "./TokenCostBadge.js";
import type { LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { formatHhMm } from "../../../shared/format-time.js";
import { useTranslation } from "../../../i18n/react.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";

const ACTION_SIZE = "size-[max(24px,1.75rem)] shrink-0";
const ACTION_CLASS = `${ACTION_SIZE} text-muted-foreground hover:text-foreground`;

export type TurnSummaryForBadge = Pick<
  TokenCostBadgeProps,
  "tokensIn" | "freshInputTokens" | "tokensOut" | "cacheReadTokens" | "cacheWriteTokens" | "usageByModel" | "subscriptionUsage"
>;

/** The line under an answer that is still being written. The action bar takes this line when the turn ends, so nothing moves. */
export function TurnActionBarPlace({ children }: { children?: ReactNode }) {
  return <div className="mt-0.5 flex h-[max(24px,1.75rem)] items-center" data-testid="turn-action-place">{children}</div>;
}

// Starting another turn changes retry and rewind availability, not the transcript content.
export const TranscriptStreamingContext = createContext(false);

export function TurnActionBar({
  timestamp,
  turnSummary,
  pricing,
  vendor,
  isStarred,
  copyText,
  index = 0,
  actions,
  mark,
}: {
  /**
   * Wall-clock epoch ms when this turn's assistant message was created.
   * Sourced from `ChatEntry.createdAt` (persisted on the assistant message's
   * meta and propagated through historyToEntries). Undefined for legacy
   * sessions written before per-message timestamps were stored — those
   * render WITHOUT a time stamp (CLAUDE.md "No Fallback Code": better to
   * show nothing than fake the load time as the original turn time).
   */
  timestamp?: number;
  turnSummary?: TurnSummaryForBadge;
  pricing?: TokenCostBadgePricing;
  /** Active vendor — selects cache-cost branching in TokenCostBadge. */
  vendor?: LLMVendor;
  isStarred?: boolean;
  /** Plain text of this turn's assistant message (the same cleaned text the user sees rendered). When provided, a leading
   * Copy button writes it to the clipboard. Omitted in view-mode / when there is nothing to copy. */
  copyText?: string;
  index?: number;
  actions?: { onRetry?: () => void; onFork?: (index: number) => void; onToggleStar?: (index: number) => void };
  /** How the turn ended, when it did not end by itself. */
  mark?: ReactNode;
}) {
  const { t, locale } = useTranslation();
  const { copied, copy } = useCopyFlash();
  const copyConfirm = useToggleConfirm(copied);
  const starConfirm = useToggleConfirm(isStarred === true);
  const { onRetry, onFork, onToggleStar } = actions ?? {};

  // Streaming toggles retry on every answer. Keep the other tooltips stable.
  const copyButton = useMemo(() => copyText ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={copied ? `${ACTION_SIZE} text-success` : ACTION_CLASS}
          title={t("turnActionBar.copyButton")}
          aria-label={t("turnActionBar.copyButton")}
          onClick={() => copy(copyText)}
        >
          {copied ? (
            <Check className={`h-3 w-3 ${copyConfirm ? CONFIRM_CLASS : ""}`} />
          ) : (
            <Copy key="off" className="h-3 w-3" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t("turnActionBar.copyButton")}</TooltipContent>
    </Tooltip>
  ) : null, [copyText, copy, copied, copyConfirm, t]);
  const messageActions = useMemo(() => (
    <>
      {onFork && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={ACTION_CLASS}
              aria-label={t("turnActionBar.forkButton")}
              onClick={() => onFork(index)}
            >
              <GitBranch className="h-3 w-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("turnActionBar.forkButton")}</TooltipContent>
        </Tooltip>
      )}
      {onToggleStar && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="turn-pin-button"
              className={ACTION_CLASS}
              aria-label={t("turnActionBar.starButton")}
              aria-pressed={isStarred === true}
              onClick={() => onToggleStar(index)}
            >
              <Pin className={`h-3 w-3 ${isStarred ? "fill-emphasis text-emphasis" : ""} ${starConfirm ? CONFIRM_CLASS : ""}`} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t(isStarred ? "turnActionBar.unstarButton" : "turnActionBar.starButton")}</TooltipContent>
        </Tooltip>
      )}
    </>
  ), [index, isStarred, onFork, onToggleStar, starConfirm, t]);

  // The shared formatter, so this label reads the same clock as every other time in the transcript.
  const timestampLabel = useMemo(() => formatHhMm(timestamp, locale), [timestamp, locale]);

  return (
    <div className="flex items-center gap-1 text-micro text-muted-foreground mt-0.5 px-3">
      {timestampLabel ? <span className="shrink-0">{timestampLabel}</span> : null}
      {turnSummary ? <TokenCostBadge {...turnSummary} pricing={pricing} vendor={vendor} /> : null}
      {mark}
      <div className="flex-1" />
      {copyButton}
      {onRetry && !use(TranscriptStreamingContext) && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={ACTION_CLASS}
              title={t("turnActionBar.retryButton")}
              onClick={() => onRetry()}
            >
              <RefreshCw className="h-3 w-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("turnActionBar.retryButton")}</TooltipContent>
        </Tooltip>
      )}
      {messageActions}
    </div>
  );
}
