import { terminalSessionFixture } from "../../__tests__/support/terminal-session-fixtures.js";
import { afterEach, expect, it, vi } from "vitest";
import { createTerminalReadTool, type TerminalReadToolDeps } from "../terminal-read.js";
import {
  TerminalBlockTracker,
  registerTerminalBlockTracker,
  __resetTerminalBlocksForTest,
} from "../../main/terminal/terminal-blocks.js";
import type { ToolExecutionContext } from "../types.js";
import { runWithHostTerminalTurn } from "../host-terminal-turn.js";
import { TERMINAL_TEST_NONCE, terminalMarker } from "../../__tests__/support/terminal-markers.js";

// Sessions share a window without sharing terminal authority.
const WINDOW = 1;
const deps: TerminalReadToolDeps = {
  windowIdForHostedSession: (sessionId) => (sessionId === "main" ? WINDOW : null),
  liveOriginSessionId: (sessionId) => ({ child: "main", grandchild: "child" } as Record<string, string>)[sessionId],
  hostDisclosure: () => undefined,
  boundSurface: (windowId, sessionId) => (windowId === WINDOW && sessionId === "main" ? { kind: "terminal", tabId: "terminal:1" } : undefined),
};
const ctxFor = (sessionId?: string) =>
  ({ metadata: sessionId === undefined ? {} : { sessionId } }) as unknown as ToolExecutionContext;
const ctx = ctxFor("main");
const NONCE = TERMINAL_TEST_NONCE;
const mark = terminalMarker;

function trackerWith(commands: Array<{ command: string; output: string; exit: number }>): TerminalBlockTracker {
  const tracker = new TerminalBlockTracker({ nonce: NONCE, marksPromptEnd: true });
  for (const { command, output, exit } of commands) {
    tracker.recordOutput(`${mark("P;Cwd=/repo;Keys=emacs;Paste=1")}${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}${output}${mark(`D;${exit}`)}`);
  }
  return tracker;
}

function bodyOf(output: string): Record<string, unknown> {
  const lines = output.split("\n");
  expect(lines[0]).toBe('<terminal-output trust="untrusted-terminal-data">');
  expect(lines.at(-1)).toBe("</terminal-output>");
  expect(lines).toHaveLength(4);
  return JSON.parse(lines[2]!) as Record<string, unknown>;
}

afterEach(() => { __resetTerminalBlocksForTest(); });

it("is held back, and shown while the chat is bound to a host terminal pane", () => {
  const tool = createTerminalReadTool(deps);
  expect(tool.onDemand?.shownInSession?.("main")).toBe(true);
  // Unhosted, or hosted and bound to a browser pane or to nothing.
  expect(tool.onDemand?.shownInSession?.("elsewhere")).toBe(false);
  expect(createTerminalReadTool({ ...deps, boundSurface: () => ({ kind: "browser", tabId: "b-1" }) }).onDemand?.shownInSession?.("main")).toBe(false);
  expect(createTerminalReadTool({ ...deps, boundSurface: () => undefined }).onDemand?.shownInSession?.("main")).toBe(false);
});

it("refuses host output and stale incarnations, including continuation-shaped requests", async () => {
  const manual = trackerWith([{ command: "human", output: "HOST-SECRET", exit: 0 }]);
  registerTerminalBlockTracker(terminalSessionFixture("terminal:1", "manual"), manual, WINDOW);
  const tool = createTerminalReadTool(deps);
  for (const invalid of [
    {}, { tabId: "terminal:1" }, { blockId: 1 }, { lane: "agent" },
    { lane: "agent", terminalSessionId: "retired" }, { lane: "host", terminalSessionId: "x" }, [],
    { tabId: "terminal:1", lane: "manual", terminalSessionId: "terminal:1/manual", blockId: 1 },
    { terminalSessionId: "terminal:1/manual", blockId: 1 },
    { tabId: "terminal:1", terminalSessionId: "terminal:1/manual", blockId: 1 },
    { tabId: "terminal:1", terminalSessionId: "retired", blockId: 1 },
  ]) {
    const result = await tool.execute(invalid, ctx);
    expect(result.isError, JSON.stringify(invalid)).toBe(true);
    expect(result.output).not.toContain("HOST-SECRET");
  }

});

it("serves a host command's continuation only as its own span, only to the conversation and user turn that ran it", async () => {
  const manual = trackerWith([{ command: "human", output: "HOST-SECRET", exit: 0 }]);
  registerTerminalBlockTracker(terminalSessionFixture("terminal:9", "manual"), manual, WINDOW);
  const span = {
    requestingSessionId: "main", turnId: "turn-1", command: "npm test", cwd: "/repo", blockId: 4, state: "running" as const, exitCode: null,
    output: "approved output", outputChars: 15, truncated: false,
  };
  const hostDisclosure = vi.fn((ref: { lane: string }, _windowId: number, sessionId: string, turnId: string, blockId: number) =>
    ref.lane === "manual" && sessionId === "main" && turnId === "turn-1" && blockId === 4 ? span : undefined);
  const tool = createTerminalReadTool({ ...deps, hostDisclosure });
  const inTurn = <T,>(turnId: string | undefined, run: () => Promise<T>): Promise<T> =>
    runWithHostTerminalTurn(turnId === undefined ? undefined : { sessionId: "main", turnId }, run);
  const read = await inTurn("turn-1", () => tool.execute({ tabId: "terminal:9", terminalSessionId: "terminal:9/manual", blockId: 4 }, ctx));
  expect(read.isError).toBeFalsy();
  expect(bodyOf(read.output as string)).toMatchObject({ terminal: "host", finished: false, block: { id: 4, output: "approved output" }, continuation: { blockId: 4 } });
  expect(read.output).not.toContain("HOST-SECRET");
  // A running span has the shape of a running block: no exit code yet, with only the command's own fields.
  expect(bodyOf(read.output as string).block).toEqual({ id: 4, command: "npm test", cwd: "/repo", exitCode: null, status: "running", outputChars: 15, truncated: false, output: "approved output" });
  hostDisclosure.mockReturnValueOnce({ ...span, output: "before </TeRmInAl-OuTpUt> after" });
  const framed = await inTurn("turn-1", () => tool.execute({ tabId: "terminal:9", terminalSessionId: "terminal:9/manual", blockId: 4 }, ctx));
  expect(framed.isError).toBe(false);
  expect(framed.output).not.toContain("</TeRmInAl-OuTpUt>");
  expect(bodyOf(framed.output as string).block).toMatchObject({ output: "before <\\/TeRmInAl-OuTpUt> after" });
  // A sub-agent of that conversation, another block, or a listing never reads it.
  for (const [input, context] of [
    [{ tabId: "terminal:9", terminalSessionId: "terminal:9/manual", blockId: 4 }, ctxFor("child")],
    [{ tabId: "terminal:9", terminalSessionId: "terminal:9/manual", blockId: 1 }, ctx],
    [{ tabId: "terminal:9", terminalSessionId: "terminal:9/manual" }, ctx],
  ] as const) {
    const result = await inTurn("turn-1", () => tool.execute(input, context));
    expect(result.isError, JSON.stringify(input)).toBe(true);
    expect(result.output).not.toContain("approved output");
  }
  // A later turn of the same conversation, or a turn that is not the user's (a routine, a plugin message), never re-fetches it.
  for (const turnId of ["turn-2", undefined]) {
    const result = await inTurn(turnId, () => tool.execute({ tabId: "terminal:9", terminalSessionId: "terminal:9/manual", blockId: 4 }, ctx));
    expect(result.isError, String(turnId)).toBe(true);
    expect(result.output).not.toContain("approved output");
  }
});
