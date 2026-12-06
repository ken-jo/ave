import type { IpcMainInvokeEvent } from "electron";
import { isDeepStrictEqual } from "node:util";
import { CHANNELS } from "../../contract/app-contract.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { commitUnderAdmission } from "../../shared/admission-commit.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { MemoryMapScopeResolver } from "./memory-map-entry.js";

export function createWindowsSessionsSearchHandler(sessions: SessionRepository, parseMemoryProjectOptions: MemoryMapScopeResolver) {
  return async (e: IpcMainInvokeEvent, query: string, opts?: unknown) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return [];
    if (!(sessions instanceof WindowsSessionRepository)) return [];
    let assertReply: (() => void) | undefined;
    const matches = await sessions.searchSessionsWithCurrentPolicy(query, project.options, assertLive => { assertReply = assertLive; });
    if (!admitHostRendererSender(e, CHANNELS.memory.sessionsSearch)) return UNAUTHORIZED_FRAME;
    const latest = parseMemoryProjectOptions(opts);
    if (!latest.ok || !isDeepStrictEqual(latest.options, project.options) || !assertReply) return [];
    try { return commitUnderAdmission(assertReply, () => matches); } catch { return []; }
  };
}
