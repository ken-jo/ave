import { t } from "../../../i18n/runtime.js";
import { stagedOriginForInput } from "../../../shared/staged-origins.js";

export function trustOriginLabel(origin: string | undefined): string {
  const staged = stagedOriginForInput(origin);
  if (staged) return t(staged.labelKey);
  switch (origin) {
    case "user-keyboard":
      return t("trustOriginLabel.userKeyboard");
    case "llm-tool-arg":
      return t("trustOriginLabel.llmToolArg");
    case "file-content":
      return t("trustOriginLabel.fileContent");
    case "surface-user":
      return t("trustOriginLabel.surfaceUser");
    case "tailnet-surface":
      return t("trustOriginLabel.tailnetSurface");
    case "platform-bridge":
      return t("trustOriginLabel.platformBridge");
    case "own-computer":
      return t("trustOriginLabel.ownComputer");
    case "agent-message":
      return t("trustOriginLabel.agentMessage");
    default:
      return t("trustOriginLabel.unknown");
  }
}

export function isNonUserTrustOrigin(origin: string | undefined): boolean {
  return origin !== "user-keyboard";
}
