import { FIRST_BOOT_SCENARIO_ID } from "./first-boot-tour.js";

const TOUR_SCENARIO_IDS = [
  FIRST_BOOT_SCENARIO_ID,
  "approval-card-v1",
  "terminal-tab-v1",
  "browser-tab-v1",
  "marketplace-v1",
  "work-board-v1",
  "memory-v1",
  // What's new, one ID per app release that has a card: the seen state of one release never carries over to the next.
  "release-0.16.0",
] as const;
export type TourScenarioId = (typeof TOUR_SCENARIO_IDS)[number];

/** A release card's scenario: `release-<app version>`. */
export type ReleaseScenarioId = Extract<TourScenarioId, `release-${string}`>;

export function isReleaseScenarioId(value: unknown): value is ReleaseScenarioId {
  return isTourScenarioId(value) && value.startsWith("release-");
}

/** The release card's scenario for an app version, or null when that version has no card. */
export function releaseScenarioId(version: string): ReleaseScenarioId | null {
  const id = `release-${version}`;
  return isReleaseScenarioId(id) ? id : null;
}

/**
 * Scenarios that may open on their own: the surface lessons and the release cards. Welcome is decided by the host at boot
 * and never spends the per-launch budget.
 */
export function isAutomaticScenarioId(value: unknown): value is TourScenarioId {
  return isTourScenarioId(value) && value !== FIRST_BOOT_SCENARIO_ID;
}

const GUIDE_MILESTONE_IDS = [
  "provider-ready",
  "first-reply",
  "first-tool-tab",
  "first-knowledge-view",
] as const;
export type GuideMilestoneId = (typeof GUIDE_MILESTONE_IDS)[number];

export function isTourScenarioId(value: unknown): value is TourScenarioId {
  return TOUR_SCENARIO_IDS.some((id) => id === value);
}

export function isGuideMilestoneId(value: unknown): value is GuideMilestoneId {
  return GUIDE_MILESTONE_IDS.some((id) => id === value);
}

export interface TourScenarioState {
  seenAt?: string;
  completedAt?: string;
  dismissedAt?: string;
  source?: "inferred";
}

export interface TourState {
  schemaVersion: 2;
  scenarios: Partial<Record<TourScenarioId, TourScenarioState>>;
  guideHidden: boolean;
  guideMilestones: Partial<Record<GuideMilestoneId, { completedAt: string }>>;
  tipsEnabled: boolean;
}

export const DEFAULT_TOUR_STATE: TourState = {
  schemaVersion: 2,
  scenarios: {},
  guideHidden: false,
  guideMilestones: {},
  tipsEnabled: true,
};

type TourFailure = { ok: false; error: string; message: string };

export type TourStateResult = { ok: true; state: TourState } | TourFailure;

export interface OnboardingDecision {
  welcomeOutcome: "completed" | "dismissed" | null;
  returning: boolean;
  autoWelcome: boolean;
  releaseProposals: boolean;
}

export type TourStateReadResult =
  | { ok: true; state: TourState; decision: OnboardingDecision }
  | TourFailure;

export type TourStartResult = { ok: true; scenarioId: string } | TourFailure;

/** Why an automatic lesson or release card may not open now. */
export type AutoTipRefusal = "tips-disabled" | "already-seen" | "budget-spent";

/**
 * The host's answer to "may this scenario open on its own?". At most one automatic lesson or release card opens per launch,
 * across every window; the scenario that won the claim may claim again (a moved surface), no other may.
 */
export type AutoTipClaimResult =
  | { ok: true; granted: true }
  | { ok: true; granted: false; reason: AutoTipRefusal }
  | TourFailure;

export interface TourApi {
  getState: () => Promise<TourStateReadResult>;
  markSeen: (scenarioId: string) => Promise<TourStateResult>;
  markComplete: (scenarioId: string) => Promise<TourStateResult>;
  dismiss: (scenarioId: string) => Promise<TourStateResult>;
  setGuideHidden: (hidden: boolean) => Promise<TourStateResult>;
  setTipsEnabled: (enabled: boolean) => Promise<TourStateResult>;
  claimAutoTip: (scenarioId: string) => Promise<AutoTipClaimResult>;
  completeMilestone: (milestoneId: GuideMilestoneId) => Promise<TourStateResult>;
  start: (scenarioId: string) => Promise<TourStartResult>;
  onStart: (handler: (payload: { scenarioId: string }) => void) => () => void;
}
