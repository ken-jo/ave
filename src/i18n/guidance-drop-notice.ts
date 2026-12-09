import type { GuidanceDropReason } from "../shared/chat-origin.js";
import { t } from "./runtime.js";

export function guidanceDropNotice(reason: GuidanceDropReason | undefined, text?: string): string {
  const notice = reason === "step-limit" ? t("guidanceDrop.stepLimit")
    : reason === "joined-limit" ? t("guidanceDrop.joinedLimit")
      : t("guidanceDrop.turnEnded");
  return text === undefined ? notice : t("guidanceDrop.transcript", { notice, text });
}
