import { Badge } from "../../../components/ui/badge.js";
import { useTranslation } from "../../../i18n/react.js";
import { localeText } from "../../../alerts/render.js";
import type { PluginBackgroundWork } from "../../../shared/plugin-background-work.js";

/** What an extension does by itself, in plain words. With `installed` (what the installed version does, or what is already allowed), each part it lacks is marked new. */
export function BackgroundWorkList({ work, installed = null }: { work: PluginBackgroundWork; installed?: PluginBackgroundWork | null }) {
  const { t, locale } = useTranslation();
  const isNew = (known: (before: PluginBackgroundWork) => boolean) => installed !== null && !known(installed);
  const newBadge = <Badge variant="secondary" className="ml-1.5 h-5 px-1.5 text-tiny" data-testid="background-work:new">{t("backgroundWork.new")}</Badge>;
  return (
    <ul className="list-disc space-y-1.5 pl-5" data-testid="background-work">
      {work.networkHosts.length > 0 && (
        <li data-testid="background-work:network">
          {t("backgroundWork.network")}
          <ul className="space-y-0.5 pt-0.5">
            {work.networkHosts.map((host) => (
              <li key={host}>
                <code className="break-all font-mono text-micro">{host}</code>
                {isNew((before) => before.networkHosts.includes(host)) && newBadge}
              </li>
            ))}
          </ul>
          {work.networkReason && (
            <p className="line-clamp-3 pt-0.5 text-micro text-muted-foreground [overflow-wrap:anywhere]" title={work.networkReason}>
              {t("backgroundWork.networkReason", { reason: work.networkReason })}
            </p>
          )}
        </li>
      )}
      {work.llm && <li>{t("backgroundWork.llm")}{isNew((before) => before.llm) && newBadge}</li>}
      {work.alerts.length > 0 && (
        <li data-testid="background-work:alerts">
          {t("backgroundWork.alerts")}
          <ul className="space-y-0.5 pt-0.5">
            {work.alerts.map(({ id, label }) => (
              <li key={id}>
                {localeText(label, locale)}
                {isNew((before) => before.alerts.some((alert) => alert.id === id)) && newBadge}
              </li>
            ))}
          </ul>
        </li>
      )}
      {work.suggestions.length > 0 && (
        <li>{t("backgroundWork.suggestions")}{isNew((before) => work.suggestions.every((source) => before.suggestions.includes(source))) && newBadge}</li>
      )}
      {work.workers && <li>{t("backgroundWork.workers")}{isNew((before) => before.workers) && newBadge}</li>}
    </ul>
  );
}
