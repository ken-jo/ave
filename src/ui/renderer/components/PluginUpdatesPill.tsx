import { Puzzle, X } from "lucide-react";
import { updateViewNeedsUser, type PackageUpdateView } from "../../../shared/git-marketplace.js";
import { useTranslation } from "../../../i18n/react.js";
import { ToolbarStatusPill } from "./ToolbarStatusPill.js";
import type { ToolbarStatusItem } from "./ToolbarStatusIndicator.js";

export interface PluginUpdatesPillProps {
  updates: PackageUpdateView[];
  /** Open the update review in Settings → Marketplace (design §15.6). */
  onReview: (updates: PackageUpdateView[]) => void;
  onSkip: () => void | Promise<void>;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The updates that wait for the user (design §18.7.5), as the band's status slot and the pill both show them. An update
 * applying or already applied needs nothing from them, and one waiting for idle only once it has waited 30 minutes, for
 * *Apply now* (§18.7.4). */
export function pluginUpdatesItem(t: Translate, { updates: offered, onReview, onSkip }: PluginUpdatesPillProps): ToolbarStatusItem | null {
  const updates = offered.filter(updateViewNeedsUser);
  if (updates.length === 0) return null;
  const one = updates.length === 1;
  const summary = one ? t("pluginUpdatesPill.summaryOne") : t("pluginUpdatesPill.summaryMany", { count: updates.length });
  // A required update ignores a skipped version (§18.7.2): with only those shown there is nothing to skip.
  const skippable = updates.some((update) => update.required !== true);
  return {
    id: "extension-updates",
    tone: "info",
    icon: Puzzle,
    label: one ? t("pluginUpdatesPill.pillLabelOne") : t("pluginUpdatesPill.pillLabelMany", { count: updates.length }),
    message: `${summary} ${updates.map((update) => `${update.displayName} → ${update.to}`).join(", ")}`,
    actions: [
      { label: t("pluginUpdatesPill.review"), onClick: () => onReview(updates), testId: "marketplace-update-action" },
      ...(skippable ? [{ label: t("pluginUpdatesPill.skip"), onClick: () => void onSkip(), testId: "marketplace-update-skip" }] : []),
    ],
  };
}

/**
 * Toolbar pill for package updates that need the user. An update installs only through
 * its review — commit range, version and authority change — so a click opens
 * that review in the marketplace tab rather than installing from here.
 *
 * The full list lives in the pill's hover text — the band has room for a
 * count, and a count is what the user acts on.
 */
export function PluginUpdatesPill(props: PluginUpdatesPillProps) {
  const { t } = useTranslation();
  const item = pluginUpdatesItem(t, props);
  if (!item) return null;
  const [review, skip] = item.actions ?? [];
  return (
    <ToolbarStatusPill
      tone={item.tone}
      icon={item.icon}
      label={item.label}
      title={item.message}
      ariaLabel={t("pluginUpdatesPill.pillAriaLabel")}
      onClick={review?.onClick}
      testId="marketplace-update-action"
      secondaryAction={skip && {
        icon: X,
        title: t("pluginUpdatesPill.skipTitle"),
        ariaLabel: t("pluginUpdatesPill.skipAriaLabel"),
        onClick: skip.onClick,
        testId: skip.testId,
      }}
    />
  );
}
