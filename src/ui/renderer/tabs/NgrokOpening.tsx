/** Opening this computer over ngrok: for how long, and whatever ngrok still needs. */
import { Segmented } from "../../../components/ui/segmented.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatMediumDateTime } from "../../../shared/format-time.js";
import type { OwnComputersApi, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { useArtifactShare } from "../artifact-share/share-store.js";
import { NgrokInstallGuide } from "../components/NgrokInstallGuide.js";
import { NgrokSignInHelp } from "../components/NgrokSignInHelp.js";

export type Ngrok = NonNullable<OwnComputersSnapshot["ngrok"]>;
export type OpenTime = Parameters<OwnComputersApi["openNgrok"]>[0];

const OPEN_TIMES: readonly { readonly time: OpenTime; readonly labelKey: string }[] = [
  { time: 1, labelKey: "connections.openTime1" },
  { time: 8, labelKey: "connections.openTime8" },
  { time: 24, labelKey: "connections.openTime24" },
  { time: "until-stopped", labelKey: "connections.openTimeUntilStopped" },
];

const PROBLEM_KEYS = {
  "limit-reached": "artifactShare.failed.limit-reached",
  "shared-artifact": "ngrokSetup.inUse.artifact-share",
  "start-failed": "connections.openFailed",
  "close-failed": "connections.closeFailed",
} as const;

/** What stands in the way of opening now. */
type OpenProblem = "not-installed" | "not-signed-in" | keyof typeof PROBLEM_KEYS | null;

export function useOpenProblem(ngrok: Ngrok | null): OpenProblem {
  const { snapshot: share } = useArtifactShare();
  if (ngrok === null) return null;
  if (ngrok.state === "close-failed") return "close-failed";
  if (ngrok.state !== "closed") return null;
  if (!ngrok.installed) return "not-installed";
  const { failure } = ngrok;
  // It was installed since.
  if (failure === null || failure.code === "not-installed") return null;
  if (failure.code !== "in-use") return failure.code;
  if (failure.usedBy !== "artifact-share") return "start-failed";
  // Over once that share has ended, though the failure stays until the next try.
  return share.state === "idle" || share.state === "ended" ? null : "shared-artifact";
}

/** Until when it is open, or that it has no end. */
export function useOpenUntil(ngrok: Ngrok | null): string {
  const { t, locale } = useTranslation();
  const until = ngrok?.until ?? null;
  return until === null ? t("connections.openUntilStopped") : t("connections.openUntil", { time: formatMediumDateTime(until, locale) });
}

export function NgrokOpening({ ngrok, problem, time, onTime, busy, checking, onCheckAgain, onRun }: {
  ngrok: Ngrok;
  problem: OpenProblem;
  time: OpenTime;
  onTime: (time: OpenTime) => void;
  /** It is being opened. */
  busy: boolean;
  checking: boolean;
  onCheckAgain: () => void;
  /** The terminal opened to install ngrok. */
  onRun: () => void;
}) {
  const { t } = useTranslation();
  const openUntil = useOpenUntil(ngrok);
  return (
    <>
      {ngrok.state === "open" ? <p className="text-body-sm">{openUntil}</p> : (
        <div className="grid justify-items-start gap-2 text-body-sm">
          <span className="font-medium">{t("connections.openTime")}</span>
          <Segmented
            aria-label={t("connections.openTime")}
            size="sm"
            value={String(time)}
            onValueChange={(value) => onTime(OPEN_TIMES.find((entry) => String(entry.time) === value)?.time ?? time)}
            options={OPEN_TIMES.map((entry) => ({ value: String(entry.time), label: t(entry.labelKey), disabled: busy || ngrok.state === "closing" }))}
          />
        </div>
      )}
      <p className="text-micro text-muted-foreground">{t("connections.openHow")}</p>
      {busy ? <p role="status" className="text-body-sm text-muted-foreground">{t("connections.opening")}</p>
        : ngrok.state === "closing" ? <p role="status" className="text-body-sm text-muted-foreground">{t("connections.closing")}</p>
        : problem === null ? null
        : problem === "not-installed" ? <NgrokInstallGuide checking={checking} onCheckAgain={onCheckAgain} onRun={onRun} />
        : problem === "not-signed-in" ? <NgrokSignInHelp testId="work-ngrok-sign-in" />
        : <p role="alert" className="text-body-sm ave-mark-destructive" data-testid="work-ngrok-problem">{t(PROBLEM_KEYS[problem])}</p>}
    </>
  );
}
