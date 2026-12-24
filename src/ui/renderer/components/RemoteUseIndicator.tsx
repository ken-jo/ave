import { MonitorSmartphone } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { useOwnComputers } from "../hooks/use-own-computers.js";
import type { AveApi } from "../types.js";
import { describeRemoteUse } from "../utils/remote-use.js";
import { ToolbarStatusIndicator } from "./ToolbarStatusIndicator.js";

/** Says in the title band that another of the person's computers works here, and ends it. */
export function RemoteUseIndicator({ api, iconOnly }: { api: AveApi; iconOnly: boolean }) {
  const { t } = useTranslation();
  const items = (useOwnComputers(api)?.incoming ?? []).flatMap(({ id, name, use }) => use === null ? [] : [{
    id,
    tone: "info" as const,
    icon: MonitorSmartphone,
    label: use.connected ? t("connections.usedFrom", { name }) : t("connections.openFrom", { name }),
    message: `${describeRemoteUse(t, use)}. ${t("connections.cutStopsUse")} ${t("connections.cutIncoming", { name })}`,
    actions: [{
      label: t("ownComputers.cut"),
      ariaLabel: t("connections.cutNamed", { name, kind: t("connections.remote") }),
      onClick: () => { void api.ownComputers.cut(id); },
      testId: "remote-use-cut",
    }],
  }]);
  return <ToolbarStatusIndicator items={items} iconOnly={iconOnly} testId="remote-use-indicator" />;
}
