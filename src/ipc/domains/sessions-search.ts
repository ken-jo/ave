import type { IpcMainInvokeEvent, WebContents } from "electron";
import { isDeepStrictEqual } from "node:util";
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import type { SessionSearchUnanswered } from "../../shared/session-search.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { MemoryMapScopeResolver } from "./memory-map-entry.js";

type SearchRefusal = typeof UNAUTHORIZED_FRAME | SessionSearchUnanswered;

// A reader can refuse early. Release matches synchronously after the last sender check.
export type SessionSearchReader = (request: {
  query: string;
  opts?: unknown;
  intent?: unknown;
  signal: AbortSignal;
  checkSender(): SearchRefusal | undefined;
}) => Promise<(() => unknown) | SearchRefusal | [] | { deferred: true }>;

export function createCoreSessionSearchReader(
  sessions: SessionRepository,
  parseMemoryProjectOptions: MemoryMapScopeResolver,
): SessionSearchReader {
  // Keep the ordinary reader behind the core boundary. Only the request's cancellation
  // crosses that boundary, never the renderer identity or a saved permission decision.
  const read = desktopCalls.request("main", "app/invoke", async ({ args }, signal) => {
    const project = parseMemoryProjectOptions(args.opts);
    if (!project.ok || typeof args.query !== "string") return wireObject({ reply: [] });
    const matches = await sessions.searchSessionsIncludingHistory(args.query, project.options, signal);
    const current = parseMemoryProjectOptions(args.opts);
    if (signal.aborted || !current.ok || !isDeepStrictEqual(project.options, current.options)) return wireObject({ reply: { unanswered: "busy" } });
    return wireObject({ reply: matches });
  }, { settleAfterCancel: true });
  return async ({ query, opts, signal }) => {
    const result = await read({
      commandId: CHANNELS.memory.sessionsSearch, deadlineMs: Number.MAX_SAFE_INTEGER, args: wireObject({ query, opts }),
    }, signal);
    return () => (result as { reply: unknown }).reply;
  };
}

export function createSessionsSearchHandler(
  read: SessionSearchReader,
  watchDocument: (sender: WebContents) => AbortSignal,
) {
  const searches = new WeakMap<WebContents, AbortController>();
  return async (e: IpcMainInvokeEvent, query: string, opts?: unknown, intent?: unknown) => {
    if (!e.sender || typeof query !== "string") return [];
    // Different windows can search the same project. Only a later edit in this
    // window supersedes the scan, including an edit after changing projects.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, watchDocument(e.sender)]);
    const previous = searches.get(e.sender);
    searches.set(e.sender, controller);
    previous?.abort();
    const changed: SessionSearchUnanswered = { unanswered: "busy" };
    const checkSender = () => {
      if (!admitHostRendererSender(e, CHANNELS.memory.sessionsSearch)) return UNAUTHORIZED_FRAME;
      if (signal.aborted) return changed;
    };
    try {
      const reply = await read({ query, opts, intent, signal, checkSender });
      return typeof reply === "function" ? checkSender() ?? reply() : reply;
    } finally {
      if (searches.get(e.sender) === controller) searches.delete(e.sender);
    }
  };
}
