import { randomUUID } from "node:crypto";




import { ipcMain, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from "electron";
import { UNAUTHORIZED_FRAME, admitHostRendererSender, auditUnauthorized } from "../gated.js";
import { validateAppWindowMainFrameSender } from "../app-window-sender.js";
import { CHANNELS } from "../../contract/app-contract.js";
import {
  isAutomaticScenarioId,
  isGuideMilestoneId,
  isReleaseScenarioId,
  isRunnableTourScenarioId,
  isTourScenarioId,
  type AutoTipClaimResult,
  type AutoTipReleaseResult,
  type AutomaticScenarioId,
  type ApprovalHelpAckResult,
  type ApprovalHelpClaimResult,
  type ApprovalHelpReleaseResult,
  type OnboardingDecision,
  type TourScenarioId,
  type TourStartResult,
  type TourState,
  type TourStateReadResult,
  type TourStateResult,
} from "../../shared/tour-contract.js";
import { isRecord } from "../../shared/is-record.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../shared/first-boot-tour.js";
import { LLM_VENDORS, llmVendorSecretKey } from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { createLogger } from "../../lib/logger.js";
import { hasPriorUsage } from "../../main/onboarding-prior-usage.js";
import {
  readTourState,
  ackApprovalHelp,
  claimApprovalHelp,
  releaseApprovalHelp,
  markScenarioComplete,
  markScenarioSeen,
  completeGuideMilestone,
  setGuideHidden,
  setTipsEnabled,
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
import { sendToWebContents, sendToWindow } from "../safe-send.js";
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
const APPROVAL_HELP_TOKEN_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function readLocale(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= LOCALE_TAG_MAX_LENGTH
    ? value
    : DEFAULT_LOCALE;
}

export function registerTourHandlers(deps: IpcDeps): void {

  const readLegacyCompletion = () => deps.settingsService.get("features")?.onboardingCompleted === true;
  let priorUsageUnavailable = false;
  const readPriorUsage = async (): Promise<boolean | undefined> => {
    if (!priorUsageUnavailable) {
      try {
        return await hasPriorUsage();
      } catch {
        priorUsageUnavailable = true;
        log.warn("Unable to check prior conversation usage; automatic Welcome skipped");
      }
    }
    return undefined;
  };
  const hasConfiguredProvider = async (): Promise<boolean | undefined> => {
    const { settingsService } = deps;
    if (settingsService.get("llm").activeChatRuntime.kind === "subscription") return true;
    const presetKeys = (settingsService.get("marketplace").installedProviderPresets ?? [])
      .map((preset) => marketplaceProviderPresetSecretKey(preset.providerId));
    const stored = await Promise.allSettled([...LLM_VENDORS.map(llmVendorSecretKey), ...presetKeys]
      .map(async (key) => settingsService.hasStoredSecret(key)));
    if (stored.some((result) => result.status === "fulfilled" && result.value)) return true;
    return stored.some((result) => result.status === "rejected") ? undefined : false;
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
        };
      }
      try {
        const { state, canonicalReadable, legacyCompleted } = await readTourState(readLegacyCompletion);
        const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
        const welcomeOutcome = welcome?.completedAt ? "completed" : welcome?.dismissedAt ? "dismissed" : null;
        const priorUsage = legacyCompleted || await readPriorUsage();
        const provider = priorUsage === true ? false : await hasConfiguredProvider().catch(() => undefined);
        if (provider === undefined) {
          log.warn("Unable to check provider setup; automatic Welcome skipped");
        }
        const returning = priorUsage === true || provider === true;
        const autoWelcome = !welcomeOutcome && canonicalReadable && priorUsage === false && provider === false;
        const decision: OnboardingDecision = { welcomeOutcome, returning, autoWelcome, releaseProposals: !autoWelcome };
        return { ok: true, state, decision };
      } catch {
        log.warn("Unable to read tour state");
        return {
          ok: false,
          error: "read-failed",
          message: "Unable to read tour state",
        };
      }
    },
  );

  const handleApprovalHelp = <T extends ApprovalHelpClaimResult | ApprovalHelpAckResult | ApprovalHelpReleaseResult>(
    channel: typeof CHANNELS.tour.claimApprovalHelp | typeof CHANNELS.tour.ackApprovalHelp | typeof CHANNELS.tour.releaseApprovalHelp,
    handle: (token: string, owner: WebFrameMain, event: IpcMainInvokeEvent) => Promise<T>,
  ): void => {
    ipcMain.handle(channel, async (e, ...args: unknown[]): Promise<T | { ok: false; error: string; message: string }> => {
      if (!admitTourSender(e, channel) || !e.senderFrame) {
        return { ok: false, error: UNAUTHORIZED_FRAME.error, message: "sender frame is not authorized" };
      }
      const owner = e.senderFrame;
      const [token] = args;
      if (args.length !== 1 || typeof token !== "string" || token.length !== 36 || !APPROVAL_HELP_TOKEN_PATTERN.test(token)) {
        return { ok: false, error: "invalid-token", message: "Invalid approval help token" };
      }
      try {
        return await handle(token, owner, e);
      } catch {
        log.warn("Unable to update approval help state");
        return { ok: false, error: "write-failed", message: "Unable to update approval help state" };
      }
    });
  };

  handleApprovalHelp<ApprovalHelpClaimResult>(CHANNELS.tour.claimApprovalHelp, async (token, owner, event) => ({
    ok: true,
    ...await claimApprovalHelp({
      token, owner,
      isCurrent: () => validateAppWindowMainFrameSender(event, deps),
    }, readLegacyCompletion),
  }));
  handleApprovalHelp<ApprovalHelpAckResult>(CHANNELS.tour.ackApprovalHelp, async (token, owner) => ({
    ok: true, ...await ackApprovalHelp(token, owner, readLegacyCompletion),
  }));
  handleApprovalHelp<ApprovalHelpReleaseResult>(CHANNELS.tour.releaseApprovalHelp, async (token, owner) => {
    await releaseApprovalHelp(token, owner);
    return { ok: true };
  });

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

  const broadcastTourEvent = (channel: string, payload?: unknown) => {
    for (const window of deps.getAppWindows?.() ?? [deps.getMainWindow()]) {
      sendToWindow(window, channel, payload, log);
    }
  };

  const explicitlySeen = new Set<AutomaticScenarioId>();
  const scenarioMutations = [
    [CHANNELS.tour.markSeen, markScenarioSeen],
    [CHANNELS.tour.markComplete, markScenarioComplete],
    [CHANNELS.tour.dismiss, dismissScenario],
  ] as const;
  for (const [channel, mutate] of scenarioMutations) {
    handleMutation(channel, "scenarioId", isTourScenarioId, "invalid-scenario-id", "Unknown tour scenario", async (scenarioId, readLegacy) => {
      if (channel === CHANNELS.tour.markSeen && isAutomaticScenarioId(scenarioId)) explicitlySeen.add(scenarioId);
      const state = await mutate(scenarioId, readLegacy);
      if (channel === CHANNELS.tour.markSeen && isReleaseScenarioId(scenarioId)) {
        broadcastTourEvent(CHANNELS.tour.releaseSeen, { scenarioId });
      }
      return state;
    });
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

  handleMutation(
    CHANNELS.tour.setTipsEnabled,
    "enabled",
    (value): value is boolean => typeof value === "boolean",
    "invalid-tips-enabled",
    "Tips require a boolean",
    async (enabled, readLegacy) => {
      const state = await setTipsEnabled(enabled, readLegacy);
      broadcastTourEvent(CHANNELS.tour.tipsEnabledChanged, { enabled: state.tipsEnabled });
      return state;
    },
  );

  interface AutoTipGrant {
    owner: WebContents;
    scenarioId: TourScenarioId;
    token: string;
    stopWatching: () => void;
  }
  let autoTipGrant: AutoTipGrant | null = null;
  let autoTipSpent = false;
  const clearGrant = (grant: AutoTipGrant) => {
    autoTipGrant = null;
    grant.stopWatching();
    if (!autoTipSpent) broadcastTourEvent(CHANNELS.tour.autoTipAvailable);
  };
  const unauthorized = { ...UNAUTHORIZED_FRAME, ok: false, message: "sender frame is not authorized" } as const;
  const invalidToken = { ok: false, error: "invalid-auto-tip-token", message: "Invalid automatic tip token" } as const;
  const matchesGrant = (grant: AutoTipGrant, event: IpcMainInvokeEvent, payload: unknown) =>
    grant.owner === event.sender && isRecord(payload) && grant.token === payload.token;

  ipcMain.handle(
    CHANNELS.tour.claimAutoTip,
    async (event, payload: unknown): Promise<AutoTipClaimResult> => {
      if (!admitTourSender(event, CHANNELS.tour.claimAutoTip)) return unauthorized;
      const scenarioId = isRecord(payload) ? payload.scenarioId : undefined;
      if (!isAutomaticScenarioId(scenarioId)) {
        return { ok: false, error: "invalid-scenario-id", message: "Unknown automatic scenario" };
      }
      const owner = event.sender;
      let invalidated = false;
      let grant: AutoTipGrant | undefined;
      const abandon = () => {
        invalidated = true;
        if (grant && autoTipGrant === grant) clearGrant(grant);
      };
      const onNavigationStart = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) abandon();
      };
      const stopWatching = () => {
        owner.removeListener("did-start-navigation", onNavigationStart);
        owner.removeListener("did-navigate", abandon);
        owner.removeListener("destroyed", abandon);
        owner.removeListener("render-process-gone", abandon);
      };
      owner.on("did-start-navigation", onNavigationStart);
      owner.once("did-navigate", abandon);
      owner.once("destroyed", abandon);
      owner.once("render-process-gone", abandon);
      try {
        const snapshot = await readTourState(readLegacyCompletion).catch(() => {
          log.warn("Unable to read tour state");
          return null;
        });
        if (invalidated || !admitTourSender(event, CHANNELS.tour.claimAutoTip)) return unauthorized;
        if (!snapshot?.canonicalReadable) {
          return { ok: false, error: "read-failed", message: "Unable to read tour state" };
        }
        const state = snapshot.state;
        if (!state.tipsEnabled) return { ok: true, granted: false, reason: "tips-disabled" };
        const scenario = state.scenarios[scenarioId];
        if (explicitlySeen.has(scenarioId) || scenario?.seenAt || scenario?.completedAt || scenario?.dismissedAt) {
          return { ok: true, granted: false, reason: "already-seen" };
        }
        // The eligibility read is asynchronous. Checking and taking the slot happen in the same turn.
        if (autoTipSpent) return { ok: true, granted: false, reason: "budget-spent" };
        if (autoTipGrant) return { ok: true, granted: false, reason: "budget-reserved" };
        const token = randomUUID();
        grant = { owner, scenarioId, token, stopWatching };
        autoTipGrant = grant;
        return { ok: true, granted: true, token };
      } finally {
        if (!grant) stopWatching();
      }
    },
  );

  ipcMain.handle(CHANNELS.tour.ackShown, async (event, payload: unknown): Promise<TourStateResult> => {
    if (!admitTourSender(event, CHANNELS.tour.ackShown)) return unauthorized;
    const grant = autoTipGrant;
    if (!grant || !matchesGrant(grant, event, payload)) return invalidToken;
    // First paint spends the launch slot even if persisting the seen timestamp fails.
    autoTipSpent = true;
    clearGrant(grant);
    try {
      return { ok: true, state: await markScenarioSeen(grant.scenarioId, readLegacyCompletion) };
    } catch (err) {
      log.error({ err: errorMessage(err) }, "Unable to save automatic tip history");
      return { ok: false, error: "write-failed", message: "Unable to save tour state" };
    }
  });

  ipcMain.handle(CHANNELS.tour.release, (event, payload: unknown): AutoTipReleaseResult => {
    if (!admitTourSender(event, CHANNELS.tour.release)) return unauthorized;
    const grant = autoTipGrant;
    if (!grant || !matchesGrant(grant, event, payload)) return invalidToken;
    clearGrant(grant);
    return { ok: true };
  });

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
      if (!isRunnableTourScenarioId(scenarioId)) {
        return { ok: false, error: "invalid-scenario-id", message: "Tour scenario cannot be started" };
      }
      if (!sendToWebContents(e.sender, TOUR_START_CHANNEL, { scenarioId }, log)) {
        return { ok: false, error: "start-failed", message: "Unable to open tour in this window" };
      }
      return { ok: true, scenarioId };
    },
  );
}
