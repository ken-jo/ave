import { badgeVariants } from "../../../components/ui/badge.js";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";

/** Marks a model whose maker took out what it had learned to refuse. A fact about the model, no warning and no question. */
export function SafeguardsRemoved() {
  const { t } = useTranslation();
  return (
    <span className={cn(badgeVariants({ variant: "outline" }), "shrink-0")} title={t("localModels.unguardedDetail")} data-testid="safeguards-removed">
      {t("localModels.unguarded")}<span className="sr-only">: {t("localModels.unguardedDetail")}</span>
    </span>
  );
}
