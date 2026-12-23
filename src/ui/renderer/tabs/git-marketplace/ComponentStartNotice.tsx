import { useTranslation } from "../../../../i18n/react.js";
import type { ComponentStartConfinement } from "../../../../shared/git-marketplace.js";
import type { AgentPluginComponents } from "../../../../marketplace/catalog/types.js";

/** Says how the listed hooks and servers start on this machine: once for programs, once for web addresses. */
export function ComponentStartNotice({ confinement, servers, hooks }: {
  confinement: ComponentStartConfinement;
  servers: ReadonlyArray<AgentPluginComponents["mcpServers"][string]>;
  hooks: AgentPluginComponents["hooks"];
}) {
  const { t } = useTranslation();
  const hookPrograms = hooks.some((hook) => hook.handlerType !== "http");
  const programs = hookPrograms || servers.some((server) => server.transport === "stdio");
  // The "Run once" question needs a chat turn. Hooks start in one, servers ordinarily do not.
  const state = confinement === "contained-or-ask" && !hookPrograms ? "contained-or-refused" : confinement;
  const remote = servers.some((server) => server.transport !== "stdio") || hooks.some((hook) => hook.handlerType === "http");
  if (!programs && !remote) return null;
  return <div className="space-y-1 text-micro text-muted-foreground" data-testid="component-start-notice">
    {programs && <p>{t(`gitMarketplace.review.programStart.${state}`)}</p>}
    {remote && <p>{t("gitMarketplace.review.remoteStart")}</p>}
  </div>;
}
