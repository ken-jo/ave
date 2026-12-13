import { createContext, useContext } from "react";
import type { TourState } from "../../../shared/tour-contract.js";
import type { GuideDestination } from "./getting-started.js";

/** What the Getting Started panel needs from the app: the host state and the ways to act on it. */
export interface GettingStartedModel {
  /** Null until the host state has been read. */
  state: TourState | null;
  open: (destination: GuideDestination) => void;
  setHidden: (hidden: boolean) => Promise<boolean>;
  replayWelcome: () => void;
  /** Bumped when the app asks for focus to move into the guide (Welcome finishing into it). */
  focusRequestSeq: number;
  /** Whether a focus request is outstanding; taking it clears it, so a later remount of the guide does not take focus. */
  takeFocusRequest: () => boolean;
}

export const GettingStartedContext = createContext<GettingStartedModel | null>(null);

export function useGettingStarted(): GettingStartedModel {
  const model = useContext(GettingStartedContext);
  if (model === null) throw new Error("Getting Started is rendered outside its GettingStartedContext provider");
  return model;
}
