import { FIRST_BOOT_SCENARIO_ID } from "./first-boot-tour.js";

export const APPROVAL_HELP_SCENARIO_ID = "approval-card-v1";

const SURFACE_GUIDE_IDS = [
  "terminal-tab-v1",
  "browser-tab-v1",
  "marketplace-v1",
  "work-board-v1",
  "memory-v1",
] as const;
export type SurfaceGuideId = (typeof SURFACE_GUIDE_IDS)[number];

const RUNNABLE_TOUR_SCENARIO_IDS = [FIRST_BOOT_SCENARIO_ID, ...SURFACE_GUIDE_IDS] as const;

const TOUR_SCENARIO_IDS = [
  ...RUNNABLE_TOUR_SCENARIO_IDS,
  APPROVAL_HELP_SCENARIO_ID,
  // What's new, one ID per app release that has notes: the seen state of one release never carries over to the next.
  "release-0.16.0",
] as const;
export type TourScenarioId = (typeof TOUR_SCENARIO_IDS)[number];
export type AutomaticScenarioId = Exclude<TourScenarioId, typeof FIRST_BOOT_SCENARIO_ID | ReleaseScenarioId>;

/** A release's seen-history scenario: `release-<app version>`. */
export type ReleaseScenarioId = Extract<TourScenarioId, `release-${string}`>;

export function isReleaseScenarioId(value: unknown): value is ReleaseScenarioId {
  return isTourScenarioId(value) && value.startsWith("release-");
}

/** The release notes' scenario for an app version, or null when that version has no notes. */
export function releaseScenarioId(version: string): ReleaseScenarioId | null {
  const id = `release-${version}`;
  return isReleaseScenarioId(id) ? id : null;
}

/**
 * Scenarios that may open on their own: surface lessons and approval help. Welcome is decided by the host at boot
 * and never spends the per-launch budget.
 */
export function isAutomaticScenarioId(value: unknown): value is AutomaticScenarioId {
  return isTourScenarioId(value) && value !== FIRST_BOOT_SCENARIO_ID && !isReleaseScenarioId(value);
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

export function isRunnableTourScenarioId(value: unknown): value is (typeof RUNNABLE_TOUR_SCENARIO_IDS)[number] {
  return RUNNABLE_TOUR_SCENARIO_IDS.some((id) => id === value);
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

export type ApprovalHelpAckResult = { ok: true; acknowledged: boolean; state: TourState } | TourFailure;
export type ApprovalHelpReleaseResult = { ok: true } | TourFailure;
export type ApprovalHelpClaimResult = { ok: true; claimed: boolean; state: TourState } | TourFailure;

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

/** Why an automatic tip may not open now. */
export type AutoTipRefusal = "tips-disabled" | "already-seen" | "budget-reserved" | "budget-spent";

/** A granted token reserves the launch slot for its owner's document until acknowledgement, release, or teardown. */
export type AutoTipClaimResult =
  | { ok: true; granted: true; token: string }
  | { ok: true; granted: false; reason: AutoTipRefusal }
  | TourFailure;

export type AutoTipReleaseResult = { ok: true } | TourFailure;

export interface TourApi {
  getState: () => Promise<TourStateReadResult>;
  claimApprovalHelp: (token: string) => Promise<ApprovalHelpClaimResult>;
  ackApprovalHelp: (token: string) => Promise<ApprovalHelpAckResult>;
  releaseApprovalHelp: (token: string) => Promise<ApprovalHelpReleaseResult>;
  markSeen: (scenarioId: string) => Promise<TourStateResult>;
  markComplete: (scenarioId: string) => Promise<TourStateResult>;
  dismiss: (scenarioId: string) => Promise<TourStateResult>;
  setGuideHidden: (hidden: boolean) => Promise<TourStateResult>;
  setTipsEnabled: (enabled: boolean) => Promise<TourStateResult>;
  claimAutoTip: (scenarioId: AutomaticScenarioId) => Promise<AutoTipClaimResult>;
  /** Spend the slot at the first rendering opportunity with visible content. */
  ackShown: (token: string) => Promise<TourStateResult>;
  /** Return an unused reservation, including a grant that arrives after its candidate was withdrawn. */
  release: (token: string) => Promise<AutoTipReleaseResult>;
  onAutoTipAvailable: (handler: () => void) => () => void;
  onReleaseSeen: (handler: (scenarioId: ReleaseScenarioId) => void) => () => void;
  onTipsEnabledChanged: (handler: (enabled: boolean) => void) => () => void;
  completeMilestone: (milestoneId: GuideMilestoneId) => Promise<TourStateResult>;
  start: (scenarioId: string) => Promise<TourStartResult>;
  onStart: (handler: (payload: { scenarioId: string }) => void) => () => void;
}
