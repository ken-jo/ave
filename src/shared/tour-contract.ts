import { FIRST_BOOT_SCENARIO_ID } from "./first-boot-tour.js";

export const APPROVAL_HELP_SCENARIO_ID = "approval-card-v1";

const TOUR_SCENARIO_IDS = [
  FIRST_BOOT_SCENARIO_ID,
  APPROVAL_HELP_SCENARIO_ID,
  "terminal-tab-v1",
  "browser-tab-v1",
  "marketplace-v1",
  "work-board-v1",
  "memory-v1",
] as const;
export type TourScenarioId = (typeof TOUR_SCENARIO_IDS)[number];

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

export interface TourApi {
  getState: () => Promise<TourStateReadResult>;
  claimApprovalHelp: (token: string) => Promise<ApprovalHelpClaimResult>;
  ackApprovalHelp: (token: string) => Promise<ApprovalHelpAckResult>;
  releaseApprovalHelp: (token: string) => Promise<ApprovalHelpReleaseResult>;
  markSeen: (scenarioId: string) => Promise<TourStateResult>;
  markComplete: (scenarioId: string) => Promise<TourStateResult>;
  dismiss: (scenarioId: string) => Promise<TourStateResult>;
  setGuideHidden: (hidden: boolean) => Promise<TourStateResult>;
  completeMilestone: (milestoneId: GuideMilestoneId) => Promise<TourStateResult>;
  start: (scenarioId: string) => Promise<TourStartResult>;
  onStart: (handler: (payload: { scenarioId: string }) => void) => () => void;
}
