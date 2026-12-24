import { t } from "../../i18n/index.js";
import type { NotificationService } from "../../main/notification-service.js";
import type { PluginBackgroundEffectSubject } from "../../plugins/plugin-background-effects.js";
import { postNotice } from "../desktop-loopback.js";

const STOPPED: Readonly<Record<string, Parameters<typeof t>[0]>> = {
  hostFetch: "backgroundWork.stopped.network",
  callLlm: "backgroundWork.stopped.llm",
  raiseAlert: "backgroundWork.stopped.alert",
  triggerConversation: "backgroundWork.stopped.suggestion",
  spawnWorker: "backgroundWork.stopped.worker",
};

/** Says once per run which work of an extension was stopped because nobody allowed it; the notice opens that extension's settings. */
export function backgroundRefusalNotice(service: () => Pick<NotificationService, "deliver">) {
  const said = new Set<string>();
  return ({ pluginName, methodPath, subject }: { pluginName: string; methodPath: string; subject: PluginBackgroundEffectSubject }): void => {
    const what = STOPPED[methodPath];
    if (what === undefined || said.has(subject.reviewSha256)) return;
    said.add(subject.reviewSha256);
    void postNotice(service(), {
      kind: "system",
      title: t("backgroundWork.stoppedTitle", { name: pluginName }),
      body: t(subject.source === null ? "backgroundWork.stoppedBodyUnpinned" : "backgroundWork.stoppedBody", { what: t(what) }),
      contextRef: { pluginId: subject.pluginId },
    });
  };
}
