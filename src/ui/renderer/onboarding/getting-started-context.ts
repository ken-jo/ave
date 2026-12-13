import { createContext, useContext } from "react";
import type { ReleaseScenarioId, TourState } from "../../../shared/tour-contract.js";
import type { GuideDestination } from "./getting-started.js";
import type { SurfaceGuideId } from "./surface-guides.js";

/** What the Getting Started panel needs from the app: the host state and the ways to act on it. */
export interface GettingStartedModel {
  /** Null until the host state has been read. */
  state: TourState | null;
  open: (destination: GuideDestination) => void;
  setHidden: (hidden: boolean) => Promise<boolean>;
  replayWelcome: () => void;
  /** Opens one surface guide in this window, on its surface. */
  replayGuide: (lesson: SurfaceGuideId, invoker?: HTMLElement) => void;
  setTipsEnabled: (enabled: boolean) => Promise<boolean>;
  /** This version's release card, null when it has none. */
  whatsNew: ReleaseScenarioId | null;
  /** Opens a release card in this window. */
  replayRelease: (scenarioId: ReleaseScenarioId, invoker?: HTMLElement) => void;
}

export const GettingStartedContext = createContext<GettingStartedModel | null>(null);

export function useGettingStarted(): GettingStartedModel {
  const model = useContext(GettingStartedContext);
  if (model === null) throw new Error("Getting Started is rendered outside its GettingStartedContext provider");
  return model;
}
