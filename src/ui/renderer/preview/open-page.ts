import { createContext, useCallback, useMemo, useRef, useState } from "react";
import type { RenderHtmlPayload } from "../types.js";
import { htmlPageTarget, type HtmlPreviewTarget } from "./preview-targets.js";

/** Opens a page the conversation made, or fronts its tab. */
export interface PageOpener {
  open: (toolUseId: string, payload: RenderHtmlPayload) => void;
  /** The page was just finished in `sessionId`: it opens only where that conversation is on screen and nobody types elsewhere. */
  openFinished?: (toolUseId: string, payload: RenderHtmlPayload, sessionId: string | undefined) => void;
}

/** The side panel of the chat around a card. A chat or transcript drawn without one shows the page itself. */
export const PageOpenerContext = createContext<PageOpener | null>(null);

/** For a surface without a side panel: the one page opened there last, for the surface to draw. */
export function useOwnPage(onOpen?: () => void): { page: HtmlPreviewTarget | null; opener: PageOpener; close: () => void } {
  const [page, setPage] = useState<HtmlPreviewTarget | null>(null);
  const opened = useRef(onOpen);
  opened.current = onOpen;
  const opener = useMemo<PageOpener>(() => ({
    open: (toolUseId, payload) => { setPage(htmlPageTarget(toolUseId, payload)); opened.current?.(); },
  }), []);
  return { page, opener, close: useCallback(() => setPage(null), []) };
}
