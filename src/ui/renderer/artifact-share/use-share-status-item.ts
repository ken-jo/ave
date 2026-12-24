import { Link } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import type { ToolbarStatusItem } from "../components/ToolbarStatusIndicator.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";
import { artifactShareApi, dismissShareNotice, openShareDialog, useArtifactShare } from "./share-store.js";
import { useTimeLeft } from "./use-time-left.js";

/** The title band's sign for a share: which kind runs and for how long still, how it ended, or that its setup waits. */
export function useShareStatusItem(): ToolbarStatusItem | null {
  const { t } = useTranslation();
  const { snapshot, dialogOpen, installing } = useArtifactShare();
  const left = useTimeLeft(snapshot.state === "running" ? snapshot.endsAt : null);
  const base = { id: "artifact-share", icon: Link };
  const show = { onClick: () => openShareDialog(), testId: "artifact-share-show" };
  if (snapshot.state === "running") {
    return {
      ...base,
      tone: snapshot.mode === "public" ? "warning" : "info",
      label: t(`artifactShare.${snapshot.mode}Running`, { left }),
      message: t(`artifactShare.${snapshot.mode}Audience`),
      actions: [
        { ...show, label: t("artifactShare.showLink") },
        { label: t("artifactShare.stop"), onClick: () => void artifactShareApi()?.stop(), testId: "artifact-share-stop" },
      ],
    };
  }
  if (snapshot.state === "stop-failed") {
    return {
      ...base,
      tone: "warning",
      label: t("artifactShare.stopFailedTitle"),
      message: t("artifactShare.stopFailed"),
      actions: [{ label: t("artifactShare.stopAgain"), onClick: () => void artifactShareApi()?.stop(), testId: "artifact-share-stop" }],
    };
  }
  const dismiss = { label: t("artifactShare.close"), onClick: dismissShareNotice, testId: "artifact-share-dismiss" };
  if (snapshot.state === "ended" && snapshot.reason !== "stopped" && !dialogOpen) {
    return { ...base, tone: "warning", label: t("artifactShare.endedTitle"), message: t(`artifactShare.ended.${snapshot.reason}`), actions: [{ ...show, label: t("artifactShare.show") }], dismiss };
  }
  if (installing) {
    return { ...base, tone: "info", label: t("artifactShare.setupWaiting"), message: t(isRemoteMainWindow() ? "ngrokSetup.installTitleFromAfar" : "ngrokSetup.installTitle"), actions: [{ ...show, label: t("artifactShare.continue") }], dismiss };
  }
  return null;
}
