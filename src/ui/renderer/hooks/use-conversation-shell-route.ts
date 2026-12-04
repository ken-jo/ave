import { useEffect, useRef, useState } from "react";
import type { ConversationShellRoute, ConversationShellRouteResult, ConversationShellRouteStatus } from "../../../shared/conversation-shell-route.js";

type RouteError = Extract<ConversationShellRouteResult, { ok: false }>["error"];

export function useConversationShellRoute(sessionId: string | undefined) {
  const permission = window.ave?.permission;
  const [status, setStatus] = useState<ConversationShellRouteStatus>();
  const [busySession, setBusySession] = useState<string>();
  const [failure, setFailure] = useState<{ sessionId: string; error: RouteError }>();
  const request = useRef(0);
  const view = useRef(0);

  useEffect(() => {
    const currentView = ++view.current;
    if (!sessionId || !permission?.getConversationShellRoute) return;
    setBusySession(undefined);
    const refresh = async () => {
      const currentRequest = ++request.current;
      const answer = await permission.getConversationShellRoute(sessionId).catch(() => undefined);
      if (view.current !== currentView || request.current !== currentRequest) return;
      if (answer !== undefined) setStatus(answer.ok && answer.status.sessionId === sessionId ? answer.status : undefined);
    };
    const stopConfig = permission.onConfigChanged?.(() => { void refresh(); });
    const stopRoute = permission.onConversationShellRouteChanged?.(next => {
      if (next.sessionId !== sessionId) return;
      request.current += 1;
      setStatus(next);
    });
    void refresh();
    return () => {
      view.current += 1;
      stopConfig?.();
      stopRoute?.();
    };
  }, [permission, sessionId]);

  const current = status?.sessionId === sessionId ? status : undefined;
  const busy = busySession !== undefined && busySession === sessionId;
  const change = async (route: ConversationShellRoute) => {
    if (!sessionId || !permission?.setConversationShellRoute || busy || current?.availability !== "available") return;
    const currentView = view.current;
    const currentRequest = ++request.current;
    setBusySession(sessionId);
    setFailure(undefined);
    const answer = await permission.setConversationShellRoute(sessionId, route).catch(() => undefined);
    if (view.current !== currentView) return;
    setBusySession(undefined);
    if (answer?.ok) {
      if (request.current === currentRequest && answer.status.sessionId === sessionId) setStatus(answer.status);
    } else {
      setFailure({ sessionId, error: answer?.error ?? "conversation-shell-route-unavailable" });
    }
  };

  return { current, busy, error: failure?.sessionId === sessionId ? failure?.error : undefined, change };
}
