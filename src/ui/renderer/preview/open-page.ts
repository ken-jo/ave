import { createContext } from "react";
import type { RenderHtmlPayload } from "../types.js";

/** Opens a page the conversation made, or fronts its tab. */
export interface PageOpener {
  open: (toolUseId: string, payload: RenderHtmlPayload) => void;
  /** The page was just finished in `sessionId`: it opens only where that conversation is on screen and nobody types elsewhere. */
  openFinished: (toolUseId: string, payload: RenderHtmlPayload, sessionId: string | undefined) => void;
}

/** The side panel of the chat around a card; the side chat and a sub-agent's transcript use the panel they are in. */
export const PageOpenerContext = createContext<PageOpener | null>(null);
