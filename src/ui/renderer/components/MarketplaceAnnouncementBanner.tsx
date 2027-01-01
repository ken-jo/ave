import { useBannerNotice } from "../context/NotificationHistoryContext.js";
import { Button } from "../../../components/ui/button.js";
import {
  announcementActionLabel,
  type MarketplaceAnnouncement,
  type MarketplaceAnnouncementActionTarget,
} from "../../../shared/marketplace-announcements.js";
import { TruncatedText } from "./TruncatedText.js";
import { useTranslation } from "../../../i18n/react.js";

export function MarketplaceAnnouncementBanner({
  announcements,
  onDismiss,
  onAction,
}: {
  announcements: MarketplaceAnnouncement[];
  onDismiss: (id: number) => void;
  /** Take the reader to the action's destination. Navigation only — the banner has no way to change a setting, and neither
   * does the announcement. */
  onAction: (target: MarketplaceAnnouncementActionTarget) => void;
}) {
  const { t, locale } = useTranslation();

  const visible = announcements[0];
  const announcedByHistory = useBannerNotice(`banner:marketplace:${visible?.id}`, visible ? {
    severity: visible.level === "critical" ? "error" : visible.level,
    message: `${visible.title} ${visible.body}`,
    actions: visible.actions.map((action) => ({ key: JSON.stringify(action.target), label: announcementActionLabel(action, locale), run: () => onAction(action.target) })),
  } : null);
  if (announcements.length === 0) return null;

  const [current, ...rest] = announcements;
  const palette = LEVEL_PALETTE[current.level];
  const moreCount = rest.length;

  return (
    <div
      className={`flex h-11 items-center justify-between gap-2 overflow-hidden text-body-sm px-4 py-1.5 rounded-md mx-2 mt-2 shadow-[var(--elevation-floating)] ave-anim-slide-down text-popover-foreground ${palette.container}`}
      data-testid="marketplace-announcement-banner"
      data-level={current.level}
      // Severity sets the role, as for every notice: a critical announcement is an alert, the rest are status.
      role={announcedByHistory ? undefined : current.level === "critical" ? "alert" : "status"}
    >
      <span className="min-w-0 flex-1">
        <TruncatedText
          text={
            moreCount > 0
              ? `${current.title}  ·  ${t("marketplaceAnnouncementBanner.moreCount", { count: moreCount })}`
              : current.title
          }
          className="leading-4 font-medium"
          data-testid="marketplace-announcement-title"
        />
        <TruncatedText
          text={current.body}
          className="text-dense leading-3"
          data-testid="marketplace-announcement-body"
        />
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {current.actions.map((action, index) => (
          <Button
            key={index}
            variant="outline"
            size="sm"
            onClick={() => onAction(action.target)}
            className={`h-auto px-2 py-0.5 text-micro ${palette.action}`}
            data-testid={`marketplace-announcement-action-${index}`}
          >
            {announcementActionLabel(action, locale)}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onDismiss(current.id)}
          aria-label={t("marketplaceAnnouncementBanner.dismissAriaLabel")}
          className="h-auto p-1"
          data-testid="marketplace-announcement-dismiss"
        >
          ✕
        </Button>
      </div>
    </div>
  );
}

const LEVEL_PALETTE: Record<
  MarketplaceAnnouncement["level"],
  { container: string; action: string }
> = {
  info: {
    container: "ave-banner-info",
    action: "border-info-fill text-foreground [&>svg]:text-info-fill hover:text-info/(--opacity-intense)",
  },
  warning: {
    container: "ave-banner-warning",
    action:
      "border-warning-fill text-foreground [&>svg]:text-warning-fill hover:text-warning/(--opacity-intense)",
  },
  critical: {
    container: "ave-banner-critical",
    action:
      "border-destructive-fill text-foreground [&>svg]:text-destructive-fill "
      + "hover:text-destructive/(--opacity-intense)",
  },
};
