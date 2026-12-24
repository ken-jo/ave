import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { AvePreviewApi, RenderHtmlPayload } from "../types.js";
import type { WorkspaceTabsStore } from "./workspace-tabs.js";
import { htmlPageTarget, type ChatPreviewTarget } from "./preview-targets.js";
import { registerDocumentPanelHost } from "./agent-document-bridge.js";
import type { PageOpener } from "./open-page.js";

interface DocumentPanelOptions {
  api: AvePreviewApi | undefined;
  sessionId: string | undefined;
  workspaceTabs: WorkspaceTabsStore;
  panelVisible: boolean;
  panelHidden: boolean;
  element: () => HTMLElement | null;
  targets: readonly ChatPreviewTarget[];
  addTarget: (sessionId: string, target: ChatPreviewTarget) => void;
  openPanel: () => void;
}
interface PendingDocument {
  sessionId: string;
  targetId: string;
  expiresAt: number;
  finish: (opened: boolean) => void;
}

function onScreen({ element, panelHidden }: DocumentPanelOptions): boolean {
  const root = element();
  const style = root ? getComputedStyle(root) : null;
  return !!root?.isConnected && root.closest("[inert]") === null
    && root.getClientRects().length > 0 && style?.visibility !== "hidden" && style?.display !== "none" && !panelHidden;
}

/** The front tab changing would take the caret from a field or a web page outside the message box. */
function typingElsewhere(): boolean {
  const focused = document.activeElement;
  return focused?.matches("input, textarea, webview, [contenteditable]") === true && focused.closest('[data-composer-surface="main"]') === null;
}

/** Commit the existing preview tab selection before acknowledging a session-bound document request. */
export function useAgentDocumentPanel(options: DocumentPanelOptions): Required<PageOpener> {
  const current = useRef(options);
  const pendingRef = useRef<PendingDocument | null>(null);
  useLayoutEffect(() => { current.current = options; });
  useEffect(() => registerDocumentPanelHost(options.api, {
    sessionId: () => current.current.sessionId ?? null,
    isVisible: () => document.visibilityState === "visible" && onScreen(current.current),
    openDocument: (path, expiresAt) => {
      const { sessionId, workspaceTabs, addTarget, openPanel } = current.current;
      if (!sessionId || Date.now() >= expiresAt) return Promise.resolve(false);
      const existing = current.current.targets.find((target) => target.kind === "file" && target.path === path && target.inlineText === undefined);
      const targetId = existing?.id ?? `document:${path}`;
      pendingRef.current?.finish(false);
      const result = new Promise<boolean>((resolve) => {
        const finish = (opened: boolean): void => {
          clearTimeout(timer);
          if (pendingRef.current?.finish === finish) pendingRef.current = null;
          resolve(opened);
        };
        const timer = setTimeout(() => finish(false), Math.max(0, expiresAt - Date.now()));
        pendingRef.current = { sessionId, targetId, expiresAt, finish };
      });
      if (!existing) addTarget(sessionId, { id: targetId, kind: "file", path, title: path.split(/[\\/]/u).at(-1) ?? path,
        sourceLabel: "open_document", createdOrder: 0, canOpenExternal: false });
      workspaceTabs.openInEphemeral({ source: "preview", targetId });
      openPanel();
      return result;
    },
  }), [options.api]);
  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    if (pending.sessionId !== options.sessionId || Date.now() >= pending.expiresAt) {
      pending.finish(false); return;
    }
    const active = options.workspaceTabs.tabs.find((tab) => tab.id === options.workspaceTabs.activeTabId);
    if (options.panelVisible && active?.content?.source === "preview" && active.content.targetId === pending.targetId
      && options.targets.some((target) => target.id === pending.targetId)) pending.finish(true);
  }, [options]);
  useEffect(() => () => { pendingRef.current?.finish(false); }, []);
  return useMemo<Required<PageOpener>>(() => {
    const show = (sessionId: string, toolUseId: string, payload: RenderHtmlPayload, open: "openPinned" | "openByItself"): void => {
      const { targets, addTarget, workspaceTabs, openPanel } = current.current;
      const page = htmlPageTarget(toolUseId, payload);
      // The side chat's and a sub-agent's pages are not among this conversation's own.
      if (!targets.some((target) => target.id === page.id)) addTarget(sessionId, page);
      const tab = { source: "preview", targetId: page.id } as const;
      if (open === "openPinned") workspaceTabs.openPinned(tab);
      else workspaceTabs.openByItself(tab);
      openPanel();
    };
    return {
      open: (toolUseId, payload) => {
        const { sessionId } = current.current;
        if (sessionId) show(sessionId, toolUseId, payload, "openPinned");
      },
      openFinished: (toolUseId, payload, finishedIn) => {
        const { sessionId } = current.current;
        if (sessionId && finishedIn === sessionId && onScreen(current.current) && !typingElsewhere()) show(sessionId, toolUseId, payload, "openByItself");
      },
    };
  }, []);
}
