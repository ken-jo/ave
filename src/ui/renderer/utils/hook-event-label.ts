import type { TranslateFn } from "../../../i18n/translate.js";

const EVENTS = new Set(["pre", "post", "perm", "PostToolUseFailure", "PermissionDenied", "SessionStart", "SessionEnd", "Notification", "Stop",
  "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "UserPromptSubmit"]);

/** When a hook runs, in the person's words ("before a tool runs"); an event this app does not know keeps its own name. */
export function hookEventLabel(t: TranslateFn, event: string): string {
  return EVENTS.has(event) ? t(`hookEvent.${event}`) : event;
}

/** A hook named by what it does ("hook before a tool runs"): a package's hooks have no names of their own. */
export function hookNameByEvent(t: TranslateFn, event: string): string {
  return t("hookEvent.named", { when: hookEventLabel(t, event) });
}
