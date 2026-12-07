import { useBannerNotice } from "../context/NotificationHistoryContext.js";
// Removed routes block API chat until reconfigured; deprecated models remain usable and show a dismissible catalog notice.

import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { isRetiredLlmModelMarker, type LlmRouteRetirement } from "../../../shared/llm-vendor-defaults.js";
import { modelDeprecationKey, type ModelDeprecation } from "../../../shared/model-deprecation.js";

export function RetiredProviderNotice({
  retiredProvider,
  onChooseProvider,
}: {
  retiredProvider: LlmRouteRetirement | null;
  onChooseProvider: () => void;
}) {
  const { t } = useTranslation();
  const retiredModel = isRetiredLlmModelMarker(retiredProvider) ? retiredProvider : null;
  const title = retiredModel
    ? t("app.retiredModelNoticeTitle", { model: retiredModel.model })
    : t("app.retiredProviderNoticeTitle");
  const body = retiredModel ? t("app.retiredModelNoticeBodyUnlisted") : t("app.retiredProviderNoticeBody");
  const announcedByHistory = useBannerNotice("banner:retired-provider", retiredProvider ? {
    severity: "warning", message: `${title} ${body}`,
    actions: [{ label: retiredModel ? t("app.retiredModelNoticeAction") : t("app.retiredProviderNoticeAction"), run: onChooseProvider }],
  } : null);
  if (!retiredProvider) return null;
  return (
    <div
      role={announcedByHistory ? undefined : "alert"}
      className="flex items-center justify-between gap-3 rounded-md mx-2 mt-2 border border-transparent bg-popover px-4 py-2 text-body-sm text-warning shadow-[var(--elevation-floating)]"
      data-testid="retired-provider-notice"
      {...(retiredModel
        ? { "data-retired-model": retiredModel.model, "data-retired-reason": retiredModel.reason }
        : { "data-retired-provider": retiredProvider })}
    >
      <span className="min-w-0 flex-1">
        <span className="block font-medium leading-5 [overflow-wrap:anywhere]">{title}</span>
        <span className="block text-dense leading-4 text-warning/(--opacity-emphatic)">
          {body}
        </span>
      </span>
      <Button
        variant="outline"
        size="sm"
        onClick={onChooseProvider}
        className="h-auto shrink-0 px-2 py-0.5 text-micro"
        data-testid="retired-provider-notice-action"
      >
        {retiredModel ? t("app.retiredModelNoticeAction") : t("app.retiredProviderNoticeAction")}
      </Button>
    </div>
  );
}

export function DeprecatedModelNotice({
  deprecation,
  onChooseModel,
  onDismiss,
}: {
  deprecation: ModelDeprecation | null;
  onChooseModel: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const model = deprecation?.model;
  const bannerId = deprecation ? `banner:deprecated-model:${modelDeprecationKey(deprecation)}` : "banner:deprecated-model";
  const announcedByHistory = useBannerNotice(bannerId, model ? {
    severity: "info", message: `${t("app.deprecatedModelNoticeTitle", { model })} ${t("app.deprecatedModelNoticeBody")}`,
    actions: [{ label: t("app.retiredModelNoticeAction"), run: onChooseModel }],
  } : null);
  if (!model) return null;
  return (
    <div
      role={announcedByHistory ? undefined : "status"}
      className="flex items-center justify-between gap-3 rounded-md mx-2 mt-2 border border-transparent bg-popover px-4 py-2 text-body-sm text-info shadow-[var(--elevation-floating)]"
      data-testid="deprecated-model-notice"
      data-deprecated-model={model}
    >
      <span className="min-w-0 flex-1">
        <span className="block font-medium leading-5 [overflow-wrap:anywhere]">
          {t("app.deprecatedModelNoticeTitle", { model })}
        </span>
        <span className="block text-dense leading-4 text-info/(--opacity-emphatic)">
          {t("app.deprecatedModelNoticeBody")}
        </span>
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          onClick={onChooseModel}
          className="h-auto px-2 py-0.5 text-micro"
          data-testid="deprecated-model-notice-action"
        >
          {t("app.retiredModelNoticeAction")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          aria-label={t("app.deprecatedModelNoticeDismiss")}
          className="h-auto p-1"
          data-testid="deprecated-model-notice-dismiss"
        >
          ✕
        </Button>
      </div>
    </div>
  );
}
