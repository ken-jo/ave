import { randomUUID } from "node:crypto";
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { UNAUTHORIZED_FRAME, admitHostRendererSender, auditUnauthorized } from "../gated.js";
import { validateAppWindowMainFrameSender } from "../app-window-sender.js";
import { CHANNELS } from "../../contract/app-contract.js";
import {
  APPROVAL_HELP_SCENARIO_ID,
  isAutomaticScenarioId,
  isGuideMilestoneId,
  isReleaseScenarioId,
  isRunnableTourScenarioId,
  isTourScenarioId,
  type AutoTipClaimResult,
  type AutoTipReleaseResult,
  type AutomaticScenarioId,
  type OnboardingDecision,
  type TourScenarioId,
  type TourStartResult,
  type TourState,
  type TourStateReadResult,
  type TourStateResult,
} from "../../shared/tour-contract.js";
import { createCoreCommands } from "../core-command.js";
import { isRecord } from "../../shared/is-record.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../shared/first-boot-tour.js";
import { LLM_VENDORS, llmVendorSecretKey } from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { createLogger } from "../../lib/logger.js";
import { hasPriorUsage } from "../../main/onboarding-prior-usage.js";
import {
  readTourState,
  markScenarioComplete,
  markScenarioSeen,
  completeGuideMilestone,
  setGuideHidden,
  setTipsEnabled,
  dismissScenario,
} from "../../main/tour-state-store.js";
import {
  isOnboardingProposalDisposition,
  type OnboardingProposalDisposition,
  pendingOnboardingProposals,
  readOnboardingProposalState,
  recordOnboardingProposalAnswer,
  type OnboardingProposalSource,
  type PendingOnboardingProposal,
} from "../../main/onboarding-proposal-store.js";
import { OVERLAY_V1 } from "../../shared/ipc-channels.js";
import { sendToWebContents, sendToWindow } from "../safe-send.js";
import { broadcastToAppWindows } from "../window-fanout.js";
import { onEvent } from "../../boot/types.js";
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
const MAX_APPROVAL_HELP_RESERVATIONS = 2;

function readLocale(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= LOCALE_TAG_MAX_LENGTH
    ? value
    : DEFAULT_LOCALE;
}

export function registerTourHandlers(deps: IpcDeps): void {
  // The core keeps the tour's state and the proposals. Main keeps the tip slot, which lives and ends with a page.
  const { command } = createCoreCommands();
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

  type Staged = { pending: PendingOnboardingProposal[]; card?: Record<string, unknown> & { id: string; source: Record<string, unknown> & { pluginId: string } } };
  // One unanswered proposal at a time, from state that includes prior answers.
  const stagePendingProposals = async (locale: string): Promise<Staged> => {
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
    return {
      pending,
      ...(head ? {
        card: {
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
      } : {}),
    };
  };
  // Card id to extension. Main takes a card back when its extension is switched off or removed: nobody would be there to do
  // the work. No answer is stored. An update or a restart announces neither.
  const shownProposals = new Map<string, string>();
  const withdrawProposals = (data: unknown) => {
    const { pluginId, enabled } = data as { pluginId: string; enabled?: boolean };
    if (enabled) return;
    for (const [id, owner] of shownProposals) {
      if (owner !== pluginId) continue;
      shownProposals.delete(id);
      broadcastToAppWindows(deps, OVERLAY_V1.dismiss, id, { logger: log });
    }
  };
  onEvent("plugin.enabled-changed", withdrawProposals);
  onEvent("plugin.uninstalled", withdrawProposals);
  const showStaged = (sender: WebContents, reply: ({ ok: true } & Staged) | { ok: false; error: string; message: string }) => {
    if (!reply.ok) return reply;
    if (reply.card) {
      shownProposals.set(reply.card.id, reply.card.source.pluginId);
      sendToWebContents(sender, OVERLAY_V1.show, reply.card, log);
    }
    return { ok: true as const, pending: reply.pending };
  };

  const listPending = command(CHANNELS.onboarding.listPending, async ({ locale }: { locale: string }) => {
    try {
      return { ok: true as const, ...await stagePendingProposals(locale) };
    } catch (err) {
      log.error({ err: errorMessage(err) }, "list-pending failed");
      return { ok: false as const, error: "read-failed", message: err instanceof Error ? err.message : "unknown read failure" };
    }
  });
  const answer = command(CHANNELS.onboarding.answer, async (
    { key, disposition, locale }: { key: string; disposition: OnboardingProposalDisposition; locale: string },
  ) => {
    try {
      await recordOnboardingProposalAnswer(key, disposition);
      answeredThisLaunch.add(key);
      return { ok: true as const, ...await stagePendingProposals(locale) };
    } catch (err) {
      log.error({ err: errorMessage(err) }, "answer failed");
      return { ok: false as const, error: "write-failed", message: err instanceof Error ? err.message : "unknown write failure" };
    }
  });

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
      return showStaged(e.sender, await listPending({ locale: readLocale(payload?.locale) }));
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
      return showStaged(e.sender, await answer({ key, disposition, locale: readLocale(payload?.locale) }));
    },
  );

  const unauthorized = { ...UNAUTHORIZED_FRAME, ok: false, message: "sender frame is not authorized" } as const;
  const getState = command(CHANNELS.tour.getState, async (): Promise<TourStateReadResult> => {
    try {
      const initial = await readTourState(readLegacyCompletion);
      const priorUsage = initial.legacyCompleted || await readPriorUsage();
      const provider = priorUsage === true ? false : await hasConfiguredProvider().catch(() => undefined);
      if (provider === undefined) {
        log.warn("Unable to check provider setup; automatic Welcome skipped");
      }
      const freshProfile = priorUsage === false && provider === false;
      // A window can acknowledge Welcome while the provider probe is in flight.
      const { state, canonicalReadable, legacyCompleted } = freshProfile && initial.canonicalReadable
        ? await readTourState(readLegacyCompletion)
        : initial;
      const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
      const welcomeOutcome = welcome?.completedAt ? "completed" : welcome?.dismissedAt ? "dismissed" : null;
      const returning = priorUsage === true || provider === true || legacyCompleted;
      const autoWelcome = freshProfile && !returning && canonicalReadable && !welcome?.seenAt && !welcomeOutcome;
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
  });
  ipcMain.handle(CHANNELS.tour.getState, (e): Promise<TourStateReadResult> | TourStateReadResult =>
    admitTourSender(e, CHANNELS.tour.getState) ? getState({}) : unauthorized);

  const handleMutation = <T>(
    channel: (typeof CHANNELS.tour)[keyof typeof CHANNELS.tour],
    key: string,
    validate: (value: unknown) => value is T,
    invalidError: string,
    invalidMessage: string,
    mutate: (value: T, readLegacy: typeof readLegacyCompletion) => Promise<TourState>,
    /** What main does before asking, and what it tells the windows once the core has saved it. */
    { before, saved }: { before?: (value: T) => void; saved?: (value: T, state: TourState) => void } = {},
  ): void => {
    const save = command(channel, async ({ value }: { value: T }): Promise<TourStateResult> => {
      try {
        return { ok: true, state: await mutate(value, readLegacyCompletion) };
      } catch (err) {
        log.error({ channel, err: errorMessage(err) }, "Tour state mutation failed");
        return { ok: false, error: "write-failed", message: "Unable to save tour state" };
      }
    });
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
      before?.(value);
      const reply = await save({ value });
      if (reply.ok) saved?.(value, reply.state);
      return reply;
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
    handleMutation(channel, "scenarioId", isTourScenarioId, "invalid-scenario-id", "Unknown tour scenario", mutate, channel === CHANNELS.tour.markSeen ? {
      before: scenarioId => { if (isAutomaticScenarioId(scenarioId)) explicitlySeen.add(scenarioId); },
      saved: scenarioId => { if (isReleaseScenarioId(scenarioId)) broadcastTourEvent(CHANNELS.tour.releaseSeen, { scenarioId }); },
    } : {});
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
    setTipsEnabled,
    { saved: (_enabled, { tipsEnabled }) => broadcastTourEvent(CHANNELS.tour.tipsEnabledChanged, { enabled: tipsEnabled }) },
  );

  interface AutoTipGrant {
    owner: WebContents;
    scenarioId: TourScenarioId;
    token: string;
    stopWatching: () => void;
  }
  const readTipState = command(`${CHANNELS.tour.claimAutoTip}:state`, () => readTourState(readLegacyCompletion));
  const markTipSeen = command(`${CHANNELS.tour.ackShown}:seen`, ({ scenarioId }: { scenarioId: TourScenarioId }) => markScenarioSeen(scenarioId, readLegacyCompletion));
  let autoTipGrant: AutoTipGrant | null = null;
  let autoTipSpent = false;
  let approvalHelpReservations = 0;
  const clearGrant = (grant: AutoTipGrant) => {
    autoTipGrant = null;
    grant.stopWatching();
    if (!autoTipSpent) broadcastTourEvent(CHANNELS.tour.autoTipAvailable);
  };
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
        const snapshot = await readTipState({}).catch(() => {
          log.warn("Unable to read tour state");
          return null;
        });
        if (invalidated || !admitTourSender(event, CHANNELS.tour.claimAutoTip)) return unauthorized;
        if (!snapshot?.canonicalReadable) {
          return { ok: false, error: "read-failed", message: "Unable to read tour state" };
        }
        const state = snapshot.state;
        if (scenarioId !== FIRST_BOOT_SCENARIO_ID && !state.tipsEnabled) {
          return { ok: true, granted: false, reason: "tips-disabled" };
        }
        const scenario = state.scenarios[scenarioId];
        if (explicitlySeen.has(scenarioId) || scenario?.seenAt || scenario?.completedAt || scenario?.dismissedAt) {
          return { ok: true, granted: false, reason: "already-seen" };
        }
        // The eligibility read is asynchronous. Checking and taking the slot happen in the same turn.
        if (autoTipSpent) return { ok: true, granted: false, reason: "budget-spent" };
        if (scenarioId === APPROVAL_HELP_SCENARIO_ID && approvalHelpReservations >= MAX_APPROVAL_HELP_RESERVATIONS) {
          return { ok: true, granted: false, reason: "budget-spent" };
        }
        if (autoTipGrant) return { ok: true, granted: false, reason: "budget-reserved" };
        const token = randomUUID();
        grant = { owner, scenarioId, token, stopWatching };
        autoTipGrant = grant;
        // Allow a retry after an interrupted opening. Reservations also cover
        // renderer loss before a release arrives, and only a visible ack writes history.
        if (scenarioId === APPROVAL_HELP_SCENARIO_ID) approvalHelpReservations++;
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
      return { ok: true, state: await markTipSeen({ scenarioId: grant.scenarioId }) };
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
