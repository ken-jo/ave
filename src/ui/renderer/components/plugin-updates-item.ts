import { Puzzle } from "lucide-react";
import { updateViewNeedsUser, type PackageUpdateView } from "../../../shared/git-marketplace.js";
import type { ToolbarStatusItem } from "./ToolbarStatusIndicator.js";

export interface PluginUpdatesProps {
  updates: PackageUpdateView[];
  /** Open the update review in Settings → Marketplace (design §15.6). */
  onReview: (updates: PackageUpdateView[]) => void;
  onSkip: () => void | Promise<void>;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * The updates that wait for the user (design §18.7.5). An update applying or already applied needs nothing from them, and one
 * waiting for idle only once it has waited 30 minutes, for *Apply now* (§18.7.4). An update installs only through its review —
 * commit range, version and authority change — so the action opens that review in the marketplace tab.
 */
export function pluginUpdatesItem(t: Translate, { updates: offered, onReview, onSkip }: PluginUpdatesProps): ToolbarStatusItem | null {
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
    actions: [{ label: t("pluginUpdatesPill.review"), onClick: () => onReview(updates), testId: "marketplace-update-action" }],
    ...(skippable ? { dismiss: {
      label: t("pluginUpdatesPill.skip"), ariaLabel: t("pluginUpdatesPill.skipAriaLabel"), title: t("pluginUpdatesPill.skipTitle"),
      onClick: () => void onSkip(), testId: "marketplace-update-skip",
    } } : {}),
  };
}
