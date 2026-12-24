/** Host declarations share the plugin alert pipeline and its consent rules. */
import type { AlertKindDeclaration } from "../plugins/public-contract.js";
import { en } from "../i18n/messages/en.js";

export const DUE_SOON_ALERT_KIND = "due-soon";
export const DUE_SOON_TITLE_MAX_LENGTH = 200;

/** Korean loads only here, when the host registers its kinds, never at module load. */
export async function hostAlertKinds(): Promise<AlertKindDeclaration[]> {
  const { ko } = await import("../i18n/messages/ko.js");
  const text = (key: keyof typeof en) => ({ en: en[key], ko: ko[key] });
  return [{
    id: DUE_SOON_ALERT_KIND,
    label: text("be_alerts.dueSoonLabel"),
    description: text("be_alerts.dueSoonBody"),
    // On from the start: the person set the due date themselves (docs/design/plugin-alerts.md, "Opt-in is the rule").
    defaultEnabled: true,
    visibility: "user-visible",
    osNotification: { defaultEnabled: true, body: text("be_alerts.dueSoonBody") },
    actionLabel: text("be_alerts.dueSoonAction"),
    slots: {
      title: { kind: "text", maxLength: DUE_SOON_TITLE_MAX_LENGTH },
      itemId: { kind: "ref" },
    },
    summary: text("be_alerts.dueSoonSummary"),
    prompt: text("be_alerts.dueSoonPrompt"),
  }];
}
