import { createDynamicTool, type Tool } from "./base.js";
import type { TerminalSessionRef } from "../shared/terminal-session.js";
import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";
import { t } from "../i18n/index.js";
import { resolveSessionWindow, type SessionWindowScopeDeps } from "./session-window-scope.js";
import type { HostTerminalDisclosure } from "../main/terminal/host-terminal-control.js";
import { currentHostTerminalTurn } from "./host-terminal-turn.js";

export interface TerminalReadToolDeps extends SessionWindowScopeDeps {
  /** The span one approved host command disclosed to `sessionId` in user turn `turnId` (pty-manager); undefined for anything else. */
  hostDisclosure: (ref: TerminalSessionRef, windowId: number, sessionId: string, turnId: string, blockId: number) => HostTerminalDisclosure | undefined;
  /** The pane the conversation is bound to, as terminal_run reads it. */
  boundSurface: (windowId: number, hostSessionId: string) => { kind: "terminal" | "browser"; tabId: string } | undefined;
}

export function terminalToolFailure(error: string) {
  return { output: JSON.stringify({ error }), isError: true };
}

/** The open tag of the fence every successful result is framed in. */
const TERMINAL_OUTPUT_FENCE_OPEN = '<terminal-output trust="untrusted-terminal-data">';

/** Frame a result as untrusted terminal data. Everything in it; command text, output, directories; is whatever programs printed, so no field may close the frame: a
 * forged `</terminal-output>` is neutralized in every string before the JSON is built (afterwards, the inserted backslash could form an invalid JSON escape such as `\ `). */
export function fenceTerminalData(payload: unknown) {
  return {
    output: [
      TERMINAL_OUTPUT_FENCE_OPEN,
      t("be_terminalRead.untrusted"),
      JSON.stringify(neutralizeStrings(payload)),
      "</terminal-output>",
    ].join("\n"),
    isError: false,
  };
}

function neutralizeStrings(value: unknown): unknown {
  if (typeof value === "string") return neutralizeFenceClose(value, "terminal-output");
  if (Array.isArray(value)) return value.map(neutralizeStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, neutralizeStrings(entry)]));
  }
  return value;
}

export function createTerminalReadTool(deps: TerminalReadToolDeps): Tool {
  return createDynamicTool({
    name: "terminal_read",
    // Its result is content Ave does not author: memory writes and capture stop for the turn (owner decision 2026-12-21).
    externalContentResult: true,
    description: t("be_terminalRead.toolDescription"),
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    parallelSafe: true,
    onDemand: {
      when: t("be_terminalRead.when"),
      searchWords: "terminal output pane block 터미널 출력 화면",
      // It only reads what terminal_run disclosed, which needs a bound host terminal pane.
      shownInSession: (sessionId) => {
        const window = resolveSessionWindow(sessionId, deps);
        return window !== null && deps.boundSurface(window.windowId, sessionId)?.kind === "terminal";
      },
    },
    jsonSchema: {
      type: "object",
      properties: {
        terminalSessionId: { type: "string", description: t("be_terminalRead.sessionDescription") },
        tabId: { type: "string", description: t("be_terminalRead.tabIdDescription") },
        blockId: { type: "integer", minimum: 1, description: t("be_terminalRead.blockIdDescription") },
      },
      required: ["tabId", "terminalSessionId", "blockId"],
      additionalProperties: false,
    },
    execute: async (rawInput, ctx) => {
      if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return terminalToolFailure("terminal_read expects a continuation object from terminal_run");
      const input = rawInput as Record<string, unknown>;
      if (Object.keys(input).some((key) => !["tabId", "terminalSessionId", "blockId"].includes(key))) return terminalToolFailure("unknown terminal_read argument");
      const { tabId, terminalSessionId, blockId } = input;
      if (typeof tabId !== "string" || !tabId || typeof terminalSessionId !== "string" || !terminalSessionId || typeof blockId !== "number" || !Number.isInteger(blockId) || blockId < 1) {
        return terminalToolFailure("terminal_read requires the tabId, terminalSessionId and blockId returned by terminal_run");
      }
      const sessionId = typeof ctx?.metadata?.sessionId === "string" ? ctx.metadata.sessionId : undefined;
      const scope = resolveSessionWindow(sessionId, deps);
      const turn = sessionId === undefined ? undefined : currentHostTerminalTurn(sessionId);
      const span = scope === null || sessionId === undefined || turn === undefined ? undefined
        : deps.hostDisclosure({ tabId, lane: "manual", terminalSessionId }, scope.windowId, sessionId, turn.turnId, blockId);
      if (span === undefined) return terminalToolFailure("No matching host terminal command output is available for this pane chat and turn.");
      return fenceTerminalData({ tabId, terminalSessionId, terminal: "host", ...hostSpanResult(span, tabId, terminalSessionId) });
    },
  });
}

/** What a host command's own span tells the model: its output only while the lease held, the exit code only when the authenticated exit
 * marker arrived under it, and why it stopped otherwise. Never the terminal's scrollback or another period. Status is `interrupted`
 * when the user took the terminal back before the command finished. */
export function hostSpanResult(span: HostTerminalDisclosure, tabId: string, terminalSessionId: string): Record<string, unknown> {
  const block = {
    id: span.blockId, command: span.command, cwd: span.cwd,
    exitCode: span.state === "done" ? span.exitCode : null,
    status: span.state, outputChars: span.outputChars, truncated: span.truncated, output: span.output,
  };
  if (span.state === "done") return { finished: true, block };
  if (span.state === "interrupted") {
    return { finished: false, block, interrupted: span.interruption, note: t("be_terminalRun.hostInterrupted", { tabId }) };
  }
  return {
    finished: false, block,
    note: t("be_terminalRun.stillRunning", { tabId, blockId: span.blockId }),
    continuation: { tabId, terminalSessionId, blockId: span.blockId },
  };
}
