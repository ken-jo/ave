import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";
import { registerTerminalBlockTracker, TerminalBlockTracker, unregisterTerminalBlockTracker } from "../../main/terminal/terminal-blocks.js";
import type { HostTerminalTypingRequest } from "../../main/terminal/pty-manager.js";
import { canonicalizePathForMatch } from "../../permissions/sensitive-paths.js";
import { capturePersistedPolicyVersion } from "../../permissions/persisted-policy-version.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { requiredValue } from "../../__tests__/support/required-value.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { terminalSessionFixture } from "../../__tests__/support/terminal-session-fixtures.js";
import { TERMINAL_TEST_NONCE, terminalMarker as mark } from "../../__tests__/support/terminal-markers.js";
import { currentHostTerminalTurn, runWithHostTerminalTurn, type HostTerminalTurn } from "../../tools/host-terminal-turn.js";
import { desktopTerminalCommands } from "../desktop-terminal-commands.js";

const resources = new PermissionTestResources();
const TURN = { sessionId: "pane", turnId: "turn-1" };
const session = terminalSessionFixture("terminal:0000c0de-9", "manual");
let dir: string;

// The directory check reads through the shipped path-kind helper on Windows; boot configures its resources first.
withSourceHostResources();
beforeEach(() => {
  dir = realpathSync(resources.makeTmpDir("ave-terminal-commands-"));
  const tracker = new TerminalBlockTracker({ nonce: TERMINAL_TEST_NONCE, marksPromptEnd: true });
  tracker.recordOutput(`${mark("D;0")}${mark(`P;Cwd=${dir};Keys=emacs;Paste=1`)}${mark("A")}% ${mark("B")}`);
  registerTerminalBlockTracker(session, tracker, 7);
});
afterEach(async () => { unregisterTerminalBlockTracker(session); await resources.cleanup(); });

function fixture(options: { type?: (request: HostTerminalTypingRequest, signal?: AbortSignal) => Promise<unknown>; bound?: () => string } = {}) {
  const typeCommand = vi.fn(async (_ref: unknown, _windowId: number, request: HostTerminalTypingRequest, signal?: AbortSignal) =>
    await options.type?.(request, signal) ?? { ok: true, firstBlockId: 3 });
  const waitDisclosure = vi.fn(async () => ({
    requestingSessionId: "pane", turnId: "turn-1", command: "true", cwd: dir, blockId: 3, state: "running", exitCode: null,
    output: "", outputChars: 0, truncated: false, interruption: undefined,
  }));
  const commands = desktopTerminalCommands({
    boundSurface: () => ({ kind: "terminal", tabId: options.bound?.() ?? session.tabId }),
    placement: () => "workspace", shellName: () => "zsh",
    control: () => ({ mode: "available", generation: 1, agentInput: "supported" }),
    typeCommand: typeCommand as never, waitDisclosure: waitDisclosure as never,
  }, createLoopbackCalls());
  const rulesFile = join(dir, "permissions.json");
  writeFileSync(rulesFile, "{}");
  const identity = requiredValue(captureShellWorkingDirectoryIdentity(dir));
  const type = (effectCheck: HostTerminalTypingRequest["effectCheck"], versions = [requiredValue(capturePersistedPolicyVersion(rulesFile))] as never, signal?: AbortSignal, turn?: HostTerminalTurn) =>
    runWithHostTerminalTurn(TURN, () => commands.typeCommand(session, 7, {
      requestingSessionId: "pane", turn: turn ?? requiredValue(currentHostTerminalTurn("pane")), line: "true", expectedCwd: dir, bound: () => true, effectCheck,
    }, signal, {
      kind: "terminal-command", lane: "manual", commandSha256: "0", tabId: session.tabId, terminalSessionId: session.terminalSessionId, ...TURN,
      shell: "zsh", cwd: dir, physicalCwd: canonicalizePathForMatch(identity.realpath), cwdDevice: identity.dev.toString(), cwdInode: identity.ino.toString(), controlGeneration: 1, cwdForMatch: dir,
    }, versions));
  return { commands, type, typeCommand, waitDisclosure, rulesFile };
}

describe("host terminal commands over the desktop protocol", () => {
  it("asks core at each check and refuses a write once a sealed rule file changed", async () => {
    const seen: unknown[] = [];
    const effectCheck = vi.fn(async () => ({ ok: true as const }));
    const f = fixture({ type: async request => {
      seen.push(await request.effectCheck(), request.writeFence?.(), request.bound());
      writeFileSync(f.rulesFile, '{"changed":true}');
      seen.push(request.writeFence?.(), await request.effectCheck());
      return { ok: false, reason: "effect-refused", message: "stopped" };
    } });
    await expect(f.type(effectCheck)).resolves.toEqual({ ok: false, reason: "effect-refused", message: "stopped" });
    const refusal = "Permission rules changed before typing.";
    expect(seen).toEqual([{ ok: true }, undefined, true, refusal, { ok: false, message: refusal }]);
    expect(effectCheck).toHaveBeenCalledTimes(2);
  });

  it("carries core's refusal back to the typing step", async () => {
    const f = fixture({ type: async request => ({ reason: "effect-refused", ...await request.effectCheck() }) });
    await expect(f.type(async () => ({ ok: false, message: "the approval was withdrawn" }))).resolves.toMatchObject({ message: "the approval was withdrawn" });
  });

  it("types nothing without current rules or in a terminal the conversation left", async () => {
    let tabId = session.tabId;
    const f = fixture({ bound: () => tabId });
    await expect(f.type(async () => ({ ok: true }), undefined as never)).resolves.toMatchObject({ ok: true });
    await expect(f.type(async () => ({ ok: true }), null as never)).resolves.toMatchObject({ ok: false, reason: "effect-refused" });
    tabId = "terminal:other";
    await expect(f.type(async () => ({ ok: true }))).resolves.toMatchObject({ ok: false, reason: "no-terminal" });
    expect(f.typeCommand).toHaveBeenCalledOnce();
  });

  it("tells the typing terminal when the turn ends, and types nothing for an ended turn", async () => {
    let typed!: HostTerminalTypingRequest;
    const ended = vi.fn();
    const f = fixture({ type: async request => {
      typed = request;
      request.turn.onEnd(ended);
      expect(request.turn.isCurrent()).toBe(true);
      return { ok: true, firstBlockId: 3 };
    } });
    let kept!: HostTerminalTurn;
    await runWithHostTerminalTurn(TURN, async () => { kept = requiredValue(currentHostTerminalTurn("pane")); await f.type(async () => ({ ok: true })); });
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
    expect(typed.turn.isCurrent()).toBe(false);
    const late = vi.fn();
    typed.turn.onEnd(late);
    expect(late).toHaveBeenCalledOnce();
    await expect(f.type(async () => ({ ok: true }), undefined, undefined, kept)).resolves.toMatchObject({ ok: false, reason: "aborted" });
    expect(f.typeCommand).toHaveBeenCalledOnce();
  });

  it("returns main's own result for typing stopped halfway", async () => {
    const stop = new AbortController();
    const f = fixture({ type: async (_request, signal) => {
      stop.abort();
      expect(signal?.aborted).toBe(true);
      return { ok: false, reason: "aborted", message: "Enter was not pressed", pasteUncleared: true };
    } });
    await expect(f.type(async () => ({ ok: true }), undefined, stop.signal)).resolves.toMatchObject({ reason: "aborted", pasteUncleared: true });
  });

  it("returns the output so far when the turn stopped before the wait began", async () => {
    const f = fixture();
    const span = await f.commands.waitDisclosure(session, 7, "pane", "turn-1", 3, 60_000, AbortSignal.abort());
    expect(span).toMatchObject({ state: "running", exitCode: null });
    expect(span).not.toHaveProperty("interruption");
    f.waitDisclosure.mockResolvedValueOnce(undefined as never);
    await expect(f.commands.waitDisclosure(session, 7, "pane", "turn-1", 4, 0)).resolves.toBeUndefined();
  });
});
