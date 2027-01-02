import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { getLocale, loadLocaleMessages, setLocale, t } from "../../i18n/index.js";
/**
 * RoutineEngine.runRoutine — unit tests.
 */
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { HEADLESS_HOST_RULE_REQUIRED_CODE, HEADLESS_HOST_RULE_REQUIRED_MESSAGE } from "../../permissions/decision-pipeline.js";
import type { TurnCallbacks } from "../../engine/turn/types.js";
import type { ToolCallMeta } from "../../tools/executor-contract.js";
import { RoutineEngine } from "../routine-engine.js";
import { planWorkspaceRootRevocation } from "../../engine/turn/session.js";
import { bindRemoteControllerToSession, isRemoteControllerAuthorityCurrent } from "../../shared/chat-origin.js";
import { resolveTurnExtensionPolicy, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { isDefaultWorkspaceRoot } from "../../main/default-workspace-root.js";
import { configureHostResources } from "../../main/host-resources.js";

vi.unmock("../../shared/windows-drive-locality.js");

beforeAll(() => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
});

function makeLoop(opts: { text?: string; throws?: boolean } = {}) {
  return {
    deps: { settingsService: { get: () => undefined } },
    getSessionId: vi.fn(() => "test-session-id"),
    startRoutineConversation: vi.fn(async () => "test-session-id"),
    runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
      if (opts.throws) throw new Error("loop crashed");
      callbacks.onInputAdmitted?.();
      return { text: opts.text ?? "루틴 완료 메시지", toolCalls: [], route: "llm" };
    }),
    cleanupSession: vi.fn(async (): Promise<void> => {}),
    dispose: vi.fn(),
  };
}

describe("RoutineEngine.runRoutine", () => {
  it.each([false, true])("isolates delegated routine work from controller revocation (remote=%s)", async (remote) => {
    let current = true;
    const authority = remote ? bindRemoteControllerToSession({
      kind: "tailnet-controller", actorId: "tailnet:routine-test",
      pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => current, refreshCurrent: async () => current },
    }, "parent-session") : undefined;
    const floor = { code: "other-principal" as const, reason: "External guidance" };
    const policy = { allowExternalHooks: false, headless: true, start: COMMAND_LINE, floor, remoteControllerAuthority: authority };
    const observe = () => {
      const delegated = turnExtensionPolicyContext.getStore();
      expect(delegated).toMatchObject({ allowExternalHooks: false, headless: true, start: COMMAND_LINE, floor });
      expect(delegated?.remoteControllerAuthority).toBeUndefined();
      expect(isRemoteControllerAuthorityCurrent(delegated?.remoteControllerAuthority)).toBe(true);
    };
    const loop = makeLoop();
    loop.runTurn.mockImplementation(async (_prompt, callbacks) => {
      callbacks.onInputAdmitted?.();
      observe();
      current = false;
      await Promise.resolve();
      observe();
      if (authority) expect(isRemoteControllerAuthorityCurrent(authority)).toBe(false);
      return { text: "<summary>done</summary>", toolCalls: [], route: "llm" };
    });
    loop.cleanupSession.mockImplementation(async () => { observe(); });
    const engine = new RoutineEngine({ createConversationLoop: () => { observe(); return loop as never; } });
    await turnExtensionPolicyContext.run(policy, async () => {
      expect(await engine.runRoutine({ id: "delegation", trigger: "schedule", prePrompt: "run" })).toMatchObject({ summary: "done" });
      expect(turnExtensionPolicyContext.getStore()).toBe(policy);
    });
    expect(loop.runTurn).toHaveBeenCalledWith("run", expect.objectContaining({ onToolEnd: expect.any(Function) }), undefined, { inputOrigin: "plugin-emitted" });
  });

  it("returns RoutineResult with correct routineId, trigger, and generatedAt", async () => {
    const loop = makeLoop({ text: "완료" });
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });

    const result = await engine.runRoutine({
      id: "schedule-daily",
      trigger: "schedule",
      prePrompt: "오늘 하루 알려줘.",
    });

    expect(result.routineId).toBe("schedule-daily");
    expect(result.trigger).toBe("schedule");
    expect(typeof result.generatedAt).toBe("string");
    expect(result.sessionId).toBe("test-session-id");
    expect(loop.startRoutineConversation).toHaveBeenCalledWith(
      "schedule-daily",
      "schedule-daily",
      expect.any(String),
    );
    expect(loop.runTurn).toHaveBeenCalledWith(
      "오늘 하루 알려줘.",
      expect.objectContaining({ onToolEnd: expect.any(Function) }),
      undefined,
      { inputOrigin: "plugin-emitted" },
    );
  });

  it.each([
    ["en", HEADLESS_HOST_RULE_REQUIRED_MESSAGE],
    ["ko", "승인할 사람이 없고 일치하는 저장된 허용 규칙도 없어 호스트 명령을 건너뛰었습니다. 다시 시도하지 마세요. 승인할 수 있는 세션에서 실행하거나 적용할 허용 규칙을 저장하세요."],
  ] as const)("includes one saved-rule notice per denied host call in the summary (%s)", async (locale, notice) => {
    await loadLocaleMessages(locale);
    const previousLocale = getLocale();
    setLocale(locale);
    onTestFinished(() => { setLocale(previousLocale); });
    const loop = {
      ...makeLoop(),
      runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
        callbacks.onInputAdmitted?.();
        const meta: ToolCallMeta = { groupId: "routine-turn", toolUseId: "host-call", displayOrder: 0, hostDenial: HEADLESS_HOST_RULE_REQUIRED_CODE };
        callbacks.onToolEnd?.("bash", HEADLESS_HOST_RULE_REQUIRED_MESSAGE, true, meta, undefined, 0);
        callbacks.onToolEnd?.("bash", HEADLESS_HOST_RULE_REQUIRED_MESSAGE, true, meta, undefined, 0);
        return { text: "<summary>Finished</summary>", toolCalls: [], route: "llm" };
      }),
    };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });

    const result = await engine.runRoutine({ id: "scheduled-notice", trigger: "schedule", prePrompt: "Run" });

    expect(result.summary).toBe(`Finished\n${notice}`);
  });

  it("uses <summary> tag content as summary", async () => {
    const loop = makeLoop({ text: "본문\n<summary>오늘 할 일 요약 텍스트</summary>" });
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });

    const result = await engine.runRoutine({
      id: "shutdown",
      trigger: "shutdown",
      prePrompt: "정리해줘",
    });

    expect(result.summary).toBe("오늘 할 일 요약 텍스트");
  });

  it("returns missing-tag marker when runTurn returns no <summary> tag", async () => {
    const loop = makeLoop({ text: "" });
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });

    const result = await engine.runRoutine({ id: "schedule", trigger: "schedule", prePrompt: "" });

    expect(result.summary).toBe("[요약 형식 누락]");
  });

  it("redacts the scheduled prompt when personal data redaction is on", async () => {
    const loop = Object.assign(makeLoop(), { deps: { settingsService: { get: () => ({ piiRedactEnabled: true }) } } });
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });

    await engine.runRoutine({ id: "schedule", trigger: "schedule", prePrompt: "Write to alice@example.com", displayText: "To alice@example.com" });

    expect(loop.runTurn).toHaveBeenCalledOnce();
    expect(JSON.stringify(loop.runTurn.mock.calls[0])).not.toContain("alice@example.com");
  });

  it("keeps the existing error summary when a turn throws", async () => {
    const loop = makeLoop({ throws: true });
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });

    const result = await engine.runRoutine({ id: "shutdown-daily", trigger: "shutdown", prePrompt: "" });
    expect(result.summary).toContain("loop crashed");
    expect(loop.cleanupSession).toHaveBeenCalled();
  });

  it("does not resolve a routine until session cleanup is proven", async () => {
    let finishCleanup!: () => void;
    const loop = makeLoop({ text: "<summary>done</summary>" });
    loop.cleanupSession.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishCleanup = resolve; }),
    );
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });
    let settled = false;
    const pending = engine.runRoutine({
      id: "cleanup-order",
      trigger: "schedule",
      prePrompt: "run",
    }).then((result) => {
      settled = true;
      return result;
    });

    await vi.waitFor(() => expect(loop.cleanupSession).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    finishCleanup();
    await expect(pending).resolves.toMatchObject({ routineId: "cleanup-order" });
  });
});

describe("RoutineEngine workspace lifecycle", () => {
  it("filters a revoked root and its children from future fires until an allow", async () => {
    const inputs: Array<{ scope?: { directories: string[] } }> = [];
    const engine = new RoutineEngine({
      createConversationLoop: (input) => {
        inputs.push(input);
        return makeLoop({ text: "<summary>done</summary>" }) as any;
      },
    });
    const removedRoot = resolve("routine-removed-root");
    const child = resolve(removedRoot, "child");
    const otherChild = resolve(removedRoot, "other-child");
    const segmentSibling = `${removedRoot}-sibling`;
    engine.revokeWorkspaceRoot(removedRoot);

    await engine.runRoutine({
      id: "filtered",
      trigger: "schedule",
      prePrompt: "run",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [removedRoot, child, segmentSibling],
      },
    });
    expect(inputs[0]?.scope?.directories).toEqual([segmentSibling]);

    engine.allowWorkspaceRoot(child);
    await engine.runRoutine({
      id: "child-readded",
      trigger: "schedule",
      prePrompt: "run",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [child, otherChild],
      },
    });
    expect(inputs[1]?.scope?.directories).toEqual([child]);
  });

  it("keeps a separately registered child authorized after its parent is revoked", async () => {
    const inputs: Array<{ scope?: { directories: string[] } }> = [];
    const engine = new RoutineEngine({
      createConversationLoop: (input) => {
        inputs.push(input);
        return makeLoop({ text: "<summary>done</summary>" }) as any;
      },
    });
    const parentRoot = resolve("routine-parent-root");
    const preservedChild = resolve(parentRoot, "child");
    const childDeep = resolve(preservedChild, "src");
    const parentOnly = resolve(parentRoot, "parent-only");
    const childPrefixSibling = resolve(parentRoot, "child-old");
    engine.revokeWorkspaceRoot(parentRoot, {
      preserveRoots: [preservedChild, resolve("unrelated-root")],
    });

    await engine.runRoutine({
      id: "nested-preserved",
      trigger: "schedule",
      prePrompt: "run",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [
          parentRoot,
          parentOnly,
          preservedChild,
          childDeep,
          childPrefixSibling,
        ],
      },
    });
    expect(inputs[0]?.scope?.directories).toEqual([
      preservedChild,
      childDeep,
    ]);

    engine.revokeWorkspaceRoot(preservedChild);
    await engine.runRoutine({
      id: "nested-later-removed",
      trigger: "schedule",
      prePrompt: "run",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [preservedChild, childDeep],
      },
    });
    expect(inputs[1]?.scope?.directories).toEqual([]);
  });

  it("counts the running routine turns a removal would abort, asking each active loop with revocation's arguments, and records nothing", async () => {
    let releaseTurn: ((value: { text: string; toolCalls: never[]; route: string }) => void) | undefined;
    const wouldWorkspaceRootRemovalAbortTurn = vi.fn(() => true);
    const loop = {
      ...makeLoop(),
      wouldWorkspaceRootRemovalAbortTurn,
      runTurn: vi.fn(() => new Promise<{ text: string; toolCalls: never[]; route: string }>((resolveTurn) => { releaseTurn = resolveTurn; })),
    };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });
    expect(engine.countTurnsAbortedByWorkspaceRootRemoval(resolve("routine-count-root"))).toBe(0);
    const pending = engine.runRoutine({ id: "active", trigger: "schedule", prePrompt: "run" });
    await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(1));

    const options = { preserveRoots: [resolve("routine-count-root", "child")], globalScopeWasAuthorized: true };
    expect(engine.countTurnsAbortedByWorkspaceRootRemoval(resolve("routine-count-root"), options)).toBe(1);
    expect(wouldWorkspaceRootRemovalAbortTurn).toHaveBeenCalledWith(expect.any(String), {
      preserveRoots: [expect.any(String)],
      globalScopeWasAuthorized: true,
    });
    wouldWorkspaceRootRemovalAbortTurn.mockReturnValueOnce(false);
    expect(engine.countTurnsAbortedByWorkspaceRootRemoval(resolve("routine-count-root"), options)).toBe(0);
    // A preview is not a revocation: future fires under the root are still allowed.
    expect((engine as unknown as { workspaceRootPolicy: Map<string, unknown> }).workspaceRootPolicy.size).toBe(0);

    releaseTurn?.({ text: "<summary>done</summary>", toolCalls: [], route: "llm" });
    await pending;
    expect(engine.countTurnsAbortedByWorkspaceRootRemoval(resolve("routine-count-root"), options)).toBe(0);
  });

  it("revokes an active loop and stops visiting it after completion", async () => {
    let releaseTurn: ((value: { text: string; toolCalls: never[]; route: string }) => void) | undefined;
    const revokeWorkspaceRoot = vi.fn((_root: string, _options: unknown) => ({
      sessionDirectoriesRemoved: 1,
      turnDirectoriesRemoved: 2,
      projectRebound: true,
    }));
    const loop = {
      ...makeLoop(),
      revokeWorkspaceRoot,
      planWorkspaceRootRevocation: (root: string, options: unknown) => () => revokeWorkspaceRoot(root, options),
      runTurn: vi.fn(() => new Promise<{
        text: string;
        toolCalls: never[];
        route: string;
      }>((resolveTurn) => {
        releaseTurn = resolveTurn;
      })),
    };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as any });
    const pending = engine.runRoutine({
      id: "active",
      trigger: "schedule",
      prePrompt: "run",
    });
    await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(1));

    expect(engine.revokeWorkspaceRoot(resolve("routine-active-root"), {
      preserveRoots: [resolve("routine-active-root", "child")],
      globalScopeWasAuthorized: true,
    })).toEqual({
      activeLoopsVisited: 1,
      liveScopesRevoked: 3,
    });
    expect(revokeWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(revokeWorkspaceRoot).toHaveBeenCalledWith(expect.any(String), {
      preserveRoots: [expect.any(String)],
      globalScopeWasAuthorized: true,
    });

    releaseTurn?.({ text: "<summary>done</summary>", toolCalls: [], route: "llm" });
    await pending;
    expect(engine.revokeWorkspaceRoot(resolve("routine-active-root"))).toEqual({
      activeLoopsVisited: 0,
      liveScopesRevoked: 0,
    });
    expect(revokeWorkspaceRoot).toHaveBeenCalledTimes(1);
  });

  it("attempts every active loop before surfacing aggregate revoke failures", () => {
    const first = vi.fn(() => ({
      sessionDirectoriesRemoved: 1,
      turnDirectoriesRemoved: 0,
      projectRebound: false,
    }));
    const failing = vi.fn(() => {
      throw new Error("routine child revoke failed");
    });
    const last = vi.fn(() => ({
      sessionDirectoriesRemoved: 0,
      turnDirectoriesRemoved: 1,
      projectRebound: false,
    }));
    const engine = new RoutineEngine({} as never);
    const activeLoops = (engine as unknown as {
      activeLoops: Set<{ revokeWorkspaceRoot: () => unknown; planWorkspaceRootRevocation: () => () => unknown }>;
    }).activeLoops;
    for (const revoke of [first, failing, last]) {
      activeLoops.add({ revokeWorkspaceRoot: revoke, planWorkspaceRootRevocation: () => revoke });
    }

    let thrown: unknown;
    try {
      engine.revokeWorkspaceRoot(resolve("routine-failing-root"));
    } catch (error: unknown) {
      thrown = error;
    }

    expect(first).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(last).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown).toMatchObject({ code: "ROUTINE_WORKSPACE_ROOT_REVOKE_FAILED" });
    expect((thrown as AggregateError).errors).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("changes no routine policy or live scope when project rebound cannot judge a drive", () => {
    const root = resolve(tmpdir(), "revoked-project");
    const otherDrive = root.toUpperCase().startsWith("Z:") ? "Y:" : "Z:";
    const rebound = `${otherDrive}\\fallback`;
    const updatePrompt = vi.fn();
    const abort = vi.fn();
    const owner = {
      sessionProjectRoot: root,
      sessionProjectName: "project",
      sessionProjectIsDefault: false,
      sessionAdditionalDirectories: [root],
      turnAdditionalDirectories: [root],
      revokeProjectWork: abort,
      deps: {
        authorizeProject: () => {
          isDefaultWorkspaceRoot(rebound, root);
          return { projectRoot: rebound, projectName: "fallback", isDefault: true };
        },
        systemPromptBuilder: { setProjectContext: updatePrompt },
      },
      planWorkspaceRootRevocation: (path: string) => planWorkspaceRootRevocation(owner as never, path),
    };
    const later = vi.fn(() => () => ({ sessionDirectoriesRemoved: 0, turnDirectoriesRemoved: 0, projectRebound: false }));
    const engine = new RoutineEngine({} as never);
    const internals = engine as unknown as { activeLoops: Set<unknown>; workspaceRootPolicy: Map<string, unknown> };
    internals.activeLoops.add(owner);
    internals.activeLoops.add({ planWorkspaceRootRevocation: later });
    setWindowsDriveQueryForTest((drive) => {
      if (drive.toUpperCase() === otherDrive) throw new Error("rebound drive failed");
      return String.raw`\Device\HarddiskVolume1`;
    });
    try {
      expect(() => engine.revokeWorkspaceRoot(root)).toThrow("rebound drive failed");
      expect(internals.workspaceRootPolicy.size).toBe(0);
      expect(owner.sessionAdditionalDirectories).toEqual([root]);
      expect(owner.turnAdditionalDirectories).toEqual([root]);
      expect(abort).not.toHaveBeenCalled();
      expect(updatePrompt).not.toHaveBeenCalled();
      expect(later).not.toHaveBeenCalled();
    } finally {
      setWindowsDriveQueryForTest();
    }
  });
});

describe("RoutineEngine.runRoutine — a schedule connected to a chat", () => {
  const TARGET = "22222222-2222-4222-8222-222222222222";

  it.each([TARGET, undefined])("requires a fresh admission for every scheduled fire (chat %s)", async (targetSessionId) => {
    const loop = { ...makeLoop({ text: "<summary>ok</summary>" }), loadSession: vi.fn(async () => true) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const fire = () => engine.runRoutine({ id: "scheduled", trigger: "schedule", prePrompt: "check", ...(targetSessionId ? { targetSessionId } : {}) });
    expect((await fire()).failureReason).toBeUndefined();
    loop.runTurn.mockResolvedValueOnce({ text: "<summary>not accepted</summary>", toolCalls: [], route: "llm" });
    expect(await fire()).toMatchObject({ failureReason: t("be_routineEngine.inputRefused"), summary: "" });
    loop.runTurn.mockRejectedValueOnce(new Error("test refusal"));
    expect(await fire()).toMatchObject({ failureReason: "test refusal" });
    expect(loop.cleanupSession).toHaveBeenCalledTimes(3);
  });

  it.each(["round-cap", "max_tokens", "input-required", "stream-error"])("preserves standalone scheduled results after admission (%s)", async (stopReason) => {
    const loop = { ...makeLoop(), runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
      callbacks.onInputAdmitted?.();
      return { text: "<summary>partial</summary>", toolCalls: [], route: "llm", stopReason };
    }) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const result = await engine.runRoutine({ id: "scheduled", trigger: "schedule", prePrompt: "check" });
    expect(result.failureReason).toBeUndefined();
    expect(result.summary).toBe("partial");
  });

  it("records a failed connected answer separately from a refused scheduled message", async () => {
    const loop = { ...makeLoop(), loadSession: vi.fn(async () => true), runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
      callbacks.onInputAdmitted?.();
      return { text: "", toolCalls: [], route: "llm", stopReason: "stream-error" };
    }) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    expect(await engine.runRoutine({ id: "scheduled", trigger: "schedule", prePrompt: "check", targetSessionId: TARGET }))
      .toMatchObject({ failureReason: "stream-error" });
  });

  it("loads the connected chat instead of starting a routine conversation, and runs the same unattended turn", async () => {
    const loop = { ...makeLoop({ text: "<summary>checked</summary>" }), loadSession: vi.fn(async () => true), getSessionId: vi.fn(() => TARGET) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const result = await engine.runRoutine({ id: "linked", trigger: "schedule", prePrompt: "check", targetSessionId: TARGET, displayText: "Scheduled prompt · check" });
    expect(loop.loadSession).toHaveBeenCalledWith(TARGET);
    expect(loop.startRoutineConversation).not.toHaveBeenCalled();
    // The chat shows the scheduled-prompt marker, as it does when the turn runs in an open tile.
    expect(loop.runTurn).toHaveBeenCalledWith("check", expect.objectContaining({ onToolEnd: expect.any(Function) }), undefined, { inputOrigin: "plugin-emitted", displayText: "Scheduled prompt · check" });
    expect(result).toMatchObject({ summary: "checked", sessionId: TARGET });
    expect(loop.cleanupSession).toHaveBeenCalledOnce();
  });

  it.each([TARGET, undefined])("fails a fire whose every tool call the host refused, and only that fire (chat %s)", async (targetSessionId) => {
    const turn = { text: "I could not write the file.", toolCalls: [{ name: "write_file" }, { name: "bash" }], route: "llm", stopReason: "end_turn" as const };
    const runTurn = vi.fn<(_prompt: string, callbacks: TurnCallbacks) => Promise<typeof turn & { allToolCallsRefused?: boolean }>>();
    const loop = { ...makeLoop(), runTurn, loadSession: vi.fn(async () => true), getSessionId: vi.fn(() => TARGET) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const fire = () => engine.runRoutine({ id: "linked", trigger: "schedule", prePrompt: "check", ...(targetSessionId ? { targetSessionId } : {}) });
    runTurn.mockImplementationOnce(async (_prompt, callbacks) => {
      callbacks.onInputAdmitted?.();
      return { ...turn, allToolCallsRefused: true };
    });
    expect(await fire()).toMatchObject({ failureReason: "routine-tool-calls-blocked" });
    runTurn.mockImplementationOnce(async (_prompt, callbacks) => {
      callbacks.onInputAdmitted?.();
      callbacks.onToolEnd?.("write_file", "blocked", true, {
        groupId: "routine-turn", toolUseId: "write", displayOrder: 0, hostDenial: "no-approver",
      }, undefined, 0);
      return { ...turn, allToolCallsRefused: true };
    });
    expect(await fire()).toMatchObject({ failureReason: "routine-approval-needed" });
    runTurn.mockImplementationOnce(async (_prompt, callbacks) => {
      callbacks.onInputAdmitted?.();
      return turn;
    });
    expect((await fire()).failureReason).toBeUndefined();
  });

  it("names once in its record the hook or the rules file that refused its calls", async () => {
    const notice = "The hook pre-guard.sh judges this call";
    const loop = { ...makeLoop(), runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
      callbacks.onInputAdmitted?.();
      for (const toolUseId of ["one", "two"]) {
        callbacks.onToolEnd?.("write_file", "blocked", true, { groupId: "routine-turn", toolUseId, displayOrder: 0, refusalNotice: notice }, undefined, 0);
      }
      return { text: "<summary>Nothing done</summary>", toolCalls: [], route: "llm", stopReason: "end_turn", allToolCallsRefused: true };
    }) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    expect(await engine.runRoutine({ id: "night", trigger: "schedule", prePrompt: "check" }))
      .toMatchObject({ failureReason: "routine-tool-calls-blocked", summary: `Nothing done\n${notice}` });
  });

  it.each([
    { targetSessionId: TARGET, locale: "en", explicitAskNotice: "A person must approve this request. Run it in an attended session.", editRule: "Can change files in this project", approval: "needs someone here", shellRule: "project allow rule", attended: "attended session" },
    { targetSessionId: undefined, locale: "ko", explicitAskNotice: "이 요청은 사람이 승인해야 합니다. 승인할 수 있는 세션에서 실행하세요.", editRule: "이 프로젝트의 파일을 고칠 수 있음", approval: "승인할 사람", shellRule: "프로젝트 허용 규칙", attended: "승인할 수 있는 세션" },
  ] as const)("gives one localized remedy per refused call and leaves the fire needing attention ($locale)", async ({ targetSessionId, locale, explicitAskNotice, editRule, approval, shellRule, attended }) => {
    await loadLocaleMessages(locale);
    const previousLocale = getLocale();
    setLocale(locale);
    onTestFinished(() => { setLocale(previousLocale); });
    const loop = {
      ...makeLoop(), loadSession: vi.fn(async () => true), getSessionId: vi.fn(() => TARGET),
      runTurn: vi.fn(async (_prompt: string, callbacks: TurnCallbacks) => {
        callbacks.onInputAdmitted?.();
        const denied = (toolUseId: string): ToolCallMeta => ({ groupId: "routine-turn", toolUseId, displayOrder: 0, hostDenial: "no-approver" });
        callbacks.onToolEnd?.("write_file", "blocked", true, denied("write"), undefined, 0);
        callbacks.onToolEnd?.("write_file", "blocked", true, denied("write"), undefined, 0);
        callbacks.onToolEnd?.("powershell", "blocked", true, denied("shell"), undefined, 0);
        const explicitAsk = { ...denied("explicit-ask"), hostDenialReason: "rule-ask-no-approver" as const };
        callbacks.onToolEnd?.("write_file", t("be_executor.headlessExplicitAsk"), true, explicitAsk, undefined, 0);
        callbacks.onToolEnd?.("read_file", "ok", false, { groupId: "routine-turn", toolUseId: "read", displayOrder: 1 }, undefined, 0);
        return { text: "<summary>Finished</summary>", toolCalls: [], route: "llm", stopReason: "end_turn" };
      }),
    };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const result = await engine.runRoutine({ id: "linked", trigger: "schedule", prePrompt: "check", ...(targetSessionId ? { targetSessionId } : {}) });
    const editNotice = t("be_executor.headlessEditNoApprover");
    const shellNotice = t("be_executor.headlessShellNoApprover");
    expect(result.summary).toBe(`Finished\n${editNotice}\n${shellNotice}\n${explicitAskNotice}`);
    expect(editNotice).toContain(editRule);
    expect(editNotice).toContain(approval);
    expect(shellNotice).toContain(shellRule);
    expect(shellNotice).toContain(attended);
    expect(result.failureReason).toBe("routine-approval-needed");
  });

  it.each([TARGET, undefined])("hands the files switch to the run's own session only (chat %s)", async (targetSessionId) => {
    const holds = () => true;
    let seen: unknown;
    const loop = { ...makeLoop(), loadSession: vi.fn(async () => true), runTurn: vi.fn(async () => {
      const policy = resolveTurnExtensionPolicy(undefined, true);
      seen = [policy.scheduleFiles, policy.scheduleOwnAddresses];
      return { text: "", toolCalls: [], route: "llm", stopReason: "end_turn" };
    }) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const result = await engine.runRoutine({ id: "r", trigger: "schedule", prePrompt: "tidy", projectFiles: { projectRoot: "/work/notes", holds }, ownAddresses: ["localhost 3000"], ...(targetSessionId ? { targetSessionId } : {}) });
    expect(seen).toEqual([{ projectRoot: "/work/notes", holds, sessionId: result.sessionId }, { sessionId: result.sessionId, addresses: ["localhost 3000"] }]);
  });

  it("skips without a turn when another conversation holds the chat", async () => {
    const loop = { ...makeLoop(), loadSession: vi.fn(async () => false) };
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const result = await engine.runRoutine({ id: "linked", trigger: "schedule", prePrompt: "check", targetSessionId: TARGET });
    expect(result).toMatchObject({ skipped: "chat-busy" });
    expect(result.sessionId).toBeUndefined();
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.cleanupSession).toHaveBeenCalledOnce();
  });

  it("lists the chats its live loops hold, so no other loop opens one mid-run", async () => {
    let release!: () => void;
    const loop = { ...makeLoop(), loadSession: vi.fn(async () => true), getSessionId: vi.fn(() => TARGET) };
    loop.runTurn.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ text: "", toolCalls: [], route: "llm" }); }));
    const engine = new RoutineEngine({ createConversationLoop: () => loop as never });
    const running = engine.runRoutine({ id: "linked", trigger: "schedule", prePrompt: "check", targetSessionId: TARGET });
    await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalled());
    expect([...engine.liveLoops()].map((l) => l.getSessionId())).toEqual([TARGET]);
    release();
    await running;
    expect([...engine.liveLoops()]).toEqual([]);
  });
});
