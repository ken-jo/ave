



import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { UNAUTHORIZED_FRAME, admitHostRendererSender, auditUnauthorized } from "../gated.js";
import { validateAppWindowMainFrameSender } from "../app-window-sender.js";
import { CHANNELS } from "../../contract/app-contract.js";
import {
  isGuideMilestoneId,
  isTourScenarioId,
  type TourStartResult,
  type TourState,
  type TourStateReadResult,
  type TourStateResult,
} from "../../shared/tour-contract.js";
import { isRecord } from "../../shared/is-record.js";
import { createLogger } from "../../lib/logger.js";
import { hasPriorUsage } from "../../main/onboarding-prior-usage.js";
import {
  readTourState,
  TourStateImportError,
  markScenarioComplete,
  markScenarioSeen,
  completeGuideMilestone,
  setGuideHidden,
  dismissScenario,
} from "../../main/tour-state-store.js";
import {
  isOnboardingProposalDisposition,
  pendingOnboardingProposals,
  readOnboardingProposalState,
  recordOnboardingProposalAnswer,
  type OnboardingProposalSource,
  type PendingOnboardingProposal,
} from "../../main/onboarding-proposal-store.js";
import { OVERLAY_V1 } from "../../shared/ipc-channels.js";
import { sendToWebContents } from "../safe-send.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import type { IpcDeps } from "../types.js";
import { errorMessage } from "../../shared/error-message.js";
import { resolvePluginDisplayName } from "../../shared/plugin-provenance.js";

const log = createLogger("tour-ipc");

export const TOUR_START_CHANNEL = CHANNELS.tour.start;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Bound proposal keys before they become persisted object keys.
const PROPOSAL_KEY_PATTERN = /^[a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+$/;
const PROPOSAL_KEY_MAX_LENGTH = 200;

const LOCALE_TAG_MAX_LENGTH = 35;

function readLocale(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= LOCALE_TAG_MAX_LENGTH
    ? value
    : DEFAULT_LOCALE;
}

export function registerTourHandlers(deps: IpcDeps): void {

  const readLegacyCompletion = () => deps.settingsService.get("features")?.onboardingCompleted === true;
  const priorUsageError = new Error("Unable to check prior conversation usage");
  let priorUsageUnavailable = false;
  const readPriorUsage = async (): Promise<boolean> => {
    if (!priorUsageUnavailable) {
      try {
        return await hasPriorUsage();
      } catch {
        priorUsageUnavailable = true;
        log.warn("Unable to check prior conversation usage; automatic Welcome skipped");
      }
    }
    throw priorUsageError;
  };
  const admitTourSender = (event: IpcMainInvokeEvent, channel: string): boolean => {
    if (validateAppWindowMainFrameSender(event, deps)) return true;
    auditUnauthorized(channel);
    return false;
  };

  // Persist later answers for the next launch; a registration-local set prevents reasking during this launch.
  const answeredThisLaunch = new Set<string>();

  // Stage one unanswered proposal at a time from state that includes prior answers.
  const stagePendingProposals = async (
    sender: WebContents,
    locale: string,
  ): Promise<PendingOnboardingProposal[]> => {
    const pluginCards = deps.pluginRuntime.listPluginCards(deps.toolRegistry);
    const sources: OnboardingProposalSource[] = pluginCards
      .flatMap((card) =>
        card.loadStatus === "loaded" && card.active === true && card.onboarding !== undefined
          ? [{ pluginId: card.id, onboarding: card.onboarding }]
          : [],
      );
    const state = await readOnboardingProposalState();
    const pending = pendingOnboardingProposals(sources, state, answeredThisLaunch, locale);
    const head = pending[0];
    if (head) {
      sendToWebContents(
        sender,
        OVERLAY_V1.show,
        {
          id: `proposal:${head.key}`,
          pluginDisplayName: resolvePluginDisplayName(
            head.pluginId,
            pluginCards.find((card) => card.id === head.pluginId)?.name,
          ),
          source: {
            kind: "proposal" as const,
            pluginId: head.pluginId,
            proposalId: head.proposalId,
            action: head.action,
          },
          title: head.headline,
          summary: head.body,
          running: false,
          primaryActionLabel: head.actionLabel,
          createdAt: new Date().toISOString(),
        },
        log,
      );
    }
    return pending;
  };

  ipcMain.handle(
    CHANNELS.onboarding.listPending,
    async (
      e,
      payload: { locale?: unknown },
    ): Promise<
      | { ok: true; pending: PendingOnboardingProposal[] }
      | { ok: false; error: string; message: string }
    > => {
      if (!admitHostRendererSender(e, CHANNELS.onboarding.listPending)) {
        return {
          ok: false,
          error: UNAUTHORIZED_FRAME.error,
          message: "sender frame is not authorized",
        };
      }
      try {
        const pending = await stagePendingProposals(e.sender, readLocale(payload?.locale));
        return { ok: true, pending };
      } catch (err) {
        log.error({ err: errorMessage(err) }, "list-pending failed");
        return {
          ok: false,
          error: "read-failed",
          message: err instanceof Error ? err.message : "unknown read failure",
        };
      }
    },
  );

  ipcMain.handle(
    CHANNELS.onboarding.answer,
    async (
      e,
      payload: { key?: unknown; disposition?: unknown; locale?: unknown },
    ): Promise<
      | { ok: true; pending: PendingOnboardingProposal[] }
      | { ok: false; error: string; message: string }
    > => {
      if (!admitHostRendererSender(e, CHANNELS.onboarding.answer)) {
        return {
          ok: false,
          error: UNAUTHORIZED_FRAME.error,
          message: "sender frame is not authorized",
        };
      }
      const key = payload?.key;
      if (
        !isNonEmptyString(key)
        || key.length > PROPOSAL_KEY_MAX_LENGTH
        || !PROPOSAL_KEY_PATTERN.test(key)
      ) {
        return {
          ok: false,
          error: "invalid-proposal-key",
          message: "key must be shaped <pluginId>:<proposalId>",
        };
      }
      const disposition = payload?.disposition;
      if (!isOnboardingProposalDisposition(disposition)) {
        return {
          ok: false,
          error: "invalid-disposition",
          message: "disposition must be accepted, never, or later",
        };
      }
      try {
        await recordOnboardingProposalAnswer(key, disposition);
        answeredThisLaunch.add(key);
        const pending = await stagePendingProposals(e.sender, readLocale(payload?.locale));
        return { ok: true, pending };
      } catch (err) {
        log.error({ err: errorMessage(err) }, "answer failed");
        return {
          ok: false,
          error: "write-failed",
          message: err instanceof Error ? err.message : "unknown write failure",
        };
      }
    },
  );

  ipcMain.handle(
    CHANNELS.tour.getState,
    async (
      e,
    ): Promise<TourStateReadResult> => {
      if (!admitTourSender(e, CHANNELS.tour.getState)) {
        return {
          ok: false,
          error: UNAUTHORIZED_FRAME.error,
          message: "sender frame is not authorized",
          settled: false,
        };
      }
      try {
        return { ok: true, ...await readTourState(readLegacyCompletion, readPriorUsage) };
      } catch (err) {
        if (err !== priorUsageError) log.warn("Unable to read or import tour state");
        return {
          ok: false,
          error: "read-failed",
          message: "Unable to read tour state",
          settled: err instanceof TourStateImportError && err.settled,
        };
      }
    },
  );

  const handleMutation = <T>(
    channel: (typeof CHANNELS.tour)[keyof typeof CHANNELS.tour],
    key: string,
    validate: (value: unknown) => value is T,
    invalidError: string,
    invalidMessage: string,
    mutate: (value: T, readLegacy: typeof readLegacyCompletion) => Promise<TourState>,
  ): void => {
    ipcMain.handle(channel, async (e, payload: unknown): Promise<TourStateResult> => {
      if (!admitTourSender(e, channel)) {
        return {
          ok: false,
          error: UNAUTHORIZED_FRAME.error,
          message: "sender frame is not authorized",
        };
      }
      const value = isRecord(payload) ? payload[key] : undefined;
      if (!validate(value)) return { ok: false, error: invalidError, message: invalidMessage };
      try {
        return { ok: true, state: await mutate(value, readLegacyCompletion) };
      } catch (err) {
        log.error({ channel, err: errorMessage(err) }, "Tour state mutation failed");
        return { ok: false, error: "write-failed", message: "Unable to save tour state" };
      }
    });
  };

  const scenarioMutations = [
    [CHANNELS.tour.markSeen, markScenarioSeen],
    [CHANNELS.tour.markComplete, markScenarioComplete],
    [CHANNELS.tour.dismiss, dismissScenario],
  ] as const;
  for (const [channel, mutate] of scenarioMutations) {
    handleMutation(channel, "scenarioId", isTourScenarioId, "invalid-scenario-id", "Unknown tour scenario", mutate);
  }
  handleMutation(
    CHANNELS.tour.setGuideHidden,
    "hidden",
    (value): value is boolean => typeof value === "boolean",
    "invalid-guide-hidden",
    "Guide visibility requires a boolean",
    setGuideHidden,
  );
  handleMutation(
    CHANNELS.tour.completeMilestone,
    "milestoneId",
    isGuideMilestoneId,
    "invalid-milestone-id",
    "Unknown guide milestone",
    completeGuideMilestone,
  );

  ipcMain.handle(
    CHANNELS.tour.start,
    async (e, payload: unknown): Promise<TourStartResult> => {
      if (!admitTourSender(e, CHANNELS.tour.start)) {
        return {
          ok: false,
          error: UNAUTHORIZED_FRAME.error,
          message: "sender frame is not authorized",
        };
      }
      const scenarioId = isRecord(payload) ? payload.scenarioId : undefined;
      if (!isTourScenarioId(scenarioId)) {
        return { ok: false, error: "invalid-scenario-id", message: "Unknown tour scenario" };
      }
      if (!sendToWebContents(e.sender, TOUR_START_CHANNEL, { scenarioId }, log)) {
        return { ok: false, error: "start-failed", message: "Unable to open tour in this window" };
      }
      return { ok: true, scenarioId };
    },
  );
}
