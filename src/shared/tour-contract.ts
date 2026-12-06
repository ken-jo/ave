export interface TourState {
  lastSeenScenario: string | null;
  completedScenarios: string[];
  dismissedAt: string | null;
}

type TourFailure = { ok: false; error: string; message: string };

/** `ok: false` means the state is unreadable; callers must not replay a completed tour on it. */
export type TourStateResult = { ok: true; state: TourState } | TourFailure;

export type TourStartResult = { ok: true; scenarioId: string } | TourFailure;

export interface TourApi {
  getState: () => Promise<TourStateResult>;
  markComplete: (scenarioId: string) => Promise<TourStateResult>;
  dismiss: (scenarioId: string) => Promise<TourStateResult>;
  start: (scenarioId: string) => Promise<TourStartResult>;
  onStart: (handler: (payload: { scenarioId: string }) => void) => () => void;
}
