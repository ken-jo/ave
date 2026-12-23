import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { captureWorkBoardTestGesture } from "../../../__tests__/support/work-board-ipc.js";
import { LoopbackTransport } from "../../../core-protocol/loopback-transport.js";
import { ROUTINES, WORK_APPROVALS, WORK_BOARD } from "../../../shared/ipc-channels.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { planHashOf } from "../../../main/work-board-store.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import type { IpcDeps } from "../../types.js";
import { expectForeignFramesRefused, pageInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: never[]) => unknown>();
const authorized = vi.hoisted(() => new Set<string>());
const openPath = vi.hoisted(() => vi.fn(async () => ""));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: never[]) => unknown) => handlers.set(channel, handler) },
  shell: { openPath },
}));
vi.mock("../../../main/project-root-authorization.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../main/project-root-authorization.js")>()),
  resolveAuthorizedWorkspaceProject: (projectRoot = "/work/a") =>
    authorized.has(projectRoot) ? { authorized: true, project: { projectRoot, projectName: "a" } } : { authorized: false, project: null },
  listAuthorizedWorkspaceProjects: () => [...authorized].map(projectRoot => ({ projectRoot, projectName: "a" })),
}));

import { registerWorkApprovalsHandlers } from "../work-approvals.js";
import { registerWorkBoardHandlers } from "../work-board.js";

const RUN = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const invoke = pageInvoker(handlers);
const item = { id: 7, title: "Plan", detail: "the whole detail", status: "todo", projectRoot: "/work/a", runId: RUN };

function setup(extra: object = {}) {
  const send = vi.fn();
  const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, isFocused: () => true, send });
  testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  const store = {
    get: vi.fn(async () => ({ status: "found", itemId: 7, item })),
    list: vi.fn(async () => ({ status: "ok", items: [item] })),
    update: vi.fn(async () => ({ status: "updated", itemId: 7, item })),
    create: vi.fn(async (input: object) => ({ status: "created", itemId: 7, item: { ...item, ...input } })),
  };
  const engine = {
    projectTemplateRuns: vi.fn(async (items: unknown[]) => items),
    runItem: vi.fn(async () => ({ status: "completed", output: "secret output" })),
    decidePlan: vi.fn(async () => ({ result: { ok: true, status: "approved" } })),
    retryStage: vi.fn(async () => ({ ok: true })),
    decideStageGate: vi.fn(async () => ({ ok: true, status: "approved" })),
    cancelRun: vi.fn(() => ({ ok: true })),
    steerRun: vi.fn(() => ({ ok: true, messageId: "m" })),
    openStageJoin: vi.fn(async (_id: number, _input: object, open: (path: string) => Promise<boolean>) => ({ ok: await open("/work/a/join") })),
    runBriefing: vi.fn(async () => ({ status: "ok", kind: "daily" })),
  };
  const deps = {
    workBoardStore: store, workBoardEngine: engine, conversationLoop: {}, settingsService: { get: () => undefined },
    getMainWindow: () => null, getAppWindows: () => [{ isDestroyed: () => false, webContents: contents }], ...extra,
  } as unknown as IpcDeps;
  registerWorkBoardHandlers(deps);
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const show = (root: string) => invoke(WORK_BOARD.setProjectScope, event, root);
  const press = () => contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
  const token = (channel: Parameters<typeof captureWorkBoardTestGesture>[2], id: unknown, input: unknown) =>
    captureWorkBoardTestGesture(name => (...args) => invoke(name, ...args as [unknown]), event as never, channel, id, input);
  return { contents, event, store, engine, deps, show, press, token, send };
}

// As main does at start-up: on Windows a project folder is compared with the help of a program found there.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(() => { handlers.clear(); authorized.clear(); authorized.add("/work/a").add("/work/b"); openPath.mockClear(); });

it("the board, its templates and the approvals refuse a foreign page on every registered channel and send the core nothing", async () => {
  registerWorkBoardHandlers({ getMainWindow: () => null } as never);
  registerWorkApprovalsHandlers({} as never);
  expect(handlers.has(ROUTINES.add)).toBe(false);
  // The two that answer yes or no refuse with no.
  await expectForeignFramesRefused(handlers, 30, { [WORK_BOARD.captureDecisionIntent]: false, [WORK_BOARD.setProjectScope]: false });
});

describe("a reply about an item of the project the board shows", () => {
  const readers = [
    ["list", (event: unknown) => invoke(WORK_BOARD.list, event), "projectTemplateRuns"],
    ["get", (event: unknown) => invoke(WORK_BOARD.get, event, 7), "projectTemplateRuns"],
    ["run", (event: unknown) => invoke(WORK_BOARD.run, event, 7), "runItem"],
  ] as const;

  it.each(readers)("%s: carries its content", async (_name, read) => {
    const { event, show } = setup();
    await show("/work/a");
    expect(JSON.stringify(await read(event))).toMatch(/the whole detail|secret output/u);
  });

  it.each(readers.flatMap(([name, read, step]) => ([
    ["the board moved to another project", ({ show }: ReturnType<typeof setup>) => show("/work/b")],
    ["the page navigated away", ({ contents }: ReturnType<typeof setup>) => contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })],
    ["the project lost its authorization", () => authorized.delete("/work/a")],
  ] as const).map(([when, change]) => [name, when, read, step, change] as const)))("%s: carries none once %s meanwhile", async (_name, _when, read, step, change) => {
    const fixture = setup();
    await fixture.show("/work/a");
    const [entered, gate] = [deferred<void>(), deferred<void>()];
    const actual = fixture.engine[step].getMockImplementation() as (...args: unknown[]) => Promise<never>;
    fixture.engine[step].mockImplementation((async (...args: unknown[]) => { entered.resolve(); await gate.promise; return actual(...args); }) as never);
    const reply = read(fixture.event);
    await entered.promise;
    await change(fixture);
    gate.resolve();
    expect(JSON.stringify(await reply)).not.toMatch(/the whole detail|secret output/u);
  });
});

/** Runs with every frame to the core rewritten, as if main had been asked for something else than the person confirmed. */
const swapped = async (replace: (frame: string) => string, run: () => Promise<unknown>) => {
  const send = LoopbackTransport.prototype.send;
  const frames = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame: string) { return send.call(this, replace(frame)); });
  try { return await run(); } finally { frames.mockRestore(); }
};

describe("a decision on the board", () => {
  const plan = { runId: RUN, planHash: HASH, decision: "approve" };

  it("counts once and only for the card it was made on", async () => {
    const { event, engine, token } = setup();
    const intent = await token(WORK_BOARD.decidePlan, 7, plan);
    expect(await invoke(WORK_BOARD.decidePlan, event, 8, plan, intent)).toEqual({ ok: false, reason: "user-gesture-required" });
    const next = await token(WORK_BOARD.decidePlan, 7, plan);
    expect(await invoke(WORK_BOARD.decidePlan, event, 7, plan, next)).toMatchObject({ ok: true });
    expect(await invoke(WORK_BOARD.decidePlan, event, 7, plan, next)).toEqual({ ok: false, reason: "user-gesture-required" });
    expect(engine.decidePlan).toHaveBeenCalledOnce();
  });

  const other = RUN.replaceAll("1", "2");
  const toOtherRun = (frame: string) => frame.replaceAll(RUN, other);

  it.each([
    ["decidePlan", plan], ["retryStage", { runId: RUN, stageId: "a", attempt: 1 }],
    ["openJoin", { runId: RUN, joinId: "j", conflictHash: HASH, generation: 1 }],
  ] as const)("%s: is refused when the core receives another one than the person made", async (name, input) => {
    const { event, engine, token } = setup();
    const intent = await token(WORK_BOARD[name], 7, input);
    expect(await swapped(toOtherRun, async () => invoke(WORK_BOARD[name], event, 7, input, intent))).toEqual({ ok: false, reason: "user-gesture-required" });
    expect(engine.decidePlan).not.toHaveBeenCalled();
    expect(engine.retryStage).not.toHaveBeenCalled();
    expect(engine.openStageJoin).not.toHaveBeenCalled();
  });

  it("Create and run: is refused when the core receives another item than the person made", async () => {
    const { event, store, engine, token } = setup();
    // The project folder is looked up on disk.
    const projectRoot = realpathSync(import.meta.dirname);
    authorized.add(projectRoot);
    const input = { title: "Plan", templateId: "weekly", projectRoot };
    const launch = { templateId: "weekly", version: 1, graphHash: HASH, projectRoot };
    const add = async (replace: (frame: string) => string) => {
      const intent = await token(WORK_BOARD.add, input, launch);
      return swapped(replace, async () => invoke(WORK_BOARD.add, event, input, launch, intent));
    };
    expect(await add(frame => frame.replaceAll('"title":"Plan"', '"title":"Other"'))).toEqual({ status: "invalid", reason: "user-gesture-required" });
    expect(store.create).not.toHaveBeenCalled();
    expect(engine.runItem).not.toHaveBeenCalled();
    expect(await add(frame => frame)).toMatchObject({ status: "created" });
    expect(engine.runItem).toHaveBeenCalledOnce();
  });

  it("approves an output only for a project the board shows", async () => {
    const { event, engine, show, token } = setup();
    const output = { runId: RUN, stageId: "a", attempt: 1, resultHash: HASH, outputHash: HASH, decision: "approve" };
    const approve = async () => invoke(WORK_BOARD.decideStage, event, 7, output, await token(WORK_BOARD.decideStage, 7, output));
    await show("/work/b");
    expect(await approve()).toEqual({ ok: false, reason: "not_found" });
    expect(engine.decideStageGate).not.toHaveBeenCalled();
    await show("/work/a");
    expect(await approve()).toMatchObject({ ok: true });
    expect(engine.decideStageGate).toHaveBeenCalledOnce();
  });

  it("stops or steers only the run and with the words the person confirmed", async () => {
    const { event, engine, press } = setup();
    press();
    expect(await swapped(frame => frame.replaceAll('"id":7,"text"', '"id":8,"text"'), async () => invoke(WORK_BOARD.steerRun, event, 7, "use tabs"))).toEqual({ ok: false, reason: "user-gesture-required" });
    press();
    expect(await swapped(frame => frame.replaceAll("use tabs", "use spaces"), async () => invoke(WORK_BOARD.steerRun, event, 7, "use tabs"))).toEqual({ ok: false, reason: "user-gesture-required" });
    expect(engine.steerRun).not.toHaveBeenCalled();
    press();
    expect(await invoke(WORK_BOARD.steerRun, event, 7, "use tabs")).toEqual({ ok: true, messageId: "m" });
    expect(await invoke(WORK_BOARD.cancelRun, event, 7)).toEqual({ ok: false, reason: "user-gesture-required" });
    press();
    expect(await swapped(frame => frame.replaceAll('"id":7', '"id":8'), async () => invoke(WORK_BOARD.cancelRun, event, 7))).toEqual({ ok: false, reason: "user-gesture-required" });
    expect(engine.cancelRun).not.toHaveBeenCalled();
  });

  it("opens a join's folder through main", async () => {
    const { event, token } = setup();
    const input = { runId: RUN, joinId: "j", conflictHash: HASH, generation: 1 };
    expect(await invoke(WORK_BOARD.openJoin, event, 7, input, await token(WORK_BOARD.openJoin, 7, input))).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith("/work/a/join");
  });
});

describe("the owner's words for a new item", () => {
  const input = { title: "Plan", detail: "Always run the tests", projectRoot: "/work/a" };
  const add = async (ownerInput: boolean | undefined, pressed: boolean, replace?: (frame: string) => string) => {
    const recordWorkBoardOwnerInput = vi.fn();
    const { event, press } = setup({ conversationLoop: { deps: { skillMemory: { recordWorkBoardOwnerInput } } } });
    if (pressed) press();
    const send = LoopbackTransport.prototype.send;
    const frames = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame: string) { return send.call(this, replace?.(frame) ?? frame); });
    try { expect(await invoke(WORK_BOARD.add, event, input, undefined, undefined, ownerInput)).toMatchObject({ status: "created" }); } finally { frames.mockRestore(); }
    return recordWorkBoardOwnerInput.mock.calls.length;
  };

  it("are remembered as the owner's only with the input that confirmed exactly them", async () => {
    expect(await add(true, true)).toBe(1);
    expect(await add(true, false)).toBe(0);
    expect(await add(undefined, true)).toBe(0);
    expect(await add(true, true, frame => frame.replaceAll("Always run the tests", "Never run the tests"))).toBe(0);
  });
});

it("tells of a failed run only the window that shows its project", async () => {
  const { event, engine, show, send } = setup();
  const told = deferred<void>();
  send.mockImplementation((channel: string) => { if (channel === WORK_BOARD.runFailed) told.resolve(); });
  engine.runItem.mockRejectedValueOnce(new Error("shown elsewhere")).mockRejectedValueOnce(new Error("shown here"));
  await show("/work/b");
  await invoke(WORK_BOARD.run, event, 7);
  await show("/work/a");
  await invoke(WORK_BOARD.run, event, 7);
  await told.promise;
  // Both runs were announced in order, so the first one's failure would have come before.
  expect(send.mock.calls.filter(([channel]) => channel === WORK_BOARD.runStarted)).toHaveLength(2);
  expect(send.mock.calls.filter(([channel]) => channel === WORK_BOARD.runFailed)).toEqual([[WORK_BOARD.runFailed, { itemId: 7, reason: "shown here", at: expect.any(String) }]]);
});

it.each([["still shows", true], ["moved on from", false]])("lists a waiting plan with its text only to a board that %s its project", async (_name, stays) => {
  const text = "the whole plan";
  const plan = {
    ...item, status: "in_progress", runStatus: "awaiting_approval", plan: text,
    planApproval: { runId: RUN, planHash: planHashOf(text), status: "pending", revision: 0, requestedAt: "2026-01-01T00:00:00.000Z" },
  };
  const gate = deferred<void>();
  const { event, show } = setup();
  registerWorkApprovalsHandlers({
    workBoardStore: { listProposals: async () => ({ status: "ok", proposals: [] }), readApprovalItems: async () => { await gate.promise; return [plan]; } },
    routinesStore: { list: () => [], listInvalid: () => [] },
  } as never);
  await show("/work/a");
  const reply = invoke(WORK_APPROVALS.list, event, { projectRoot: "/work/a" });
  if (!stays) await show("/work/b");
  gate.resolve();
  expect(await reply).toMatchObject({ ok: true, total: 1, items: [stays ? { kind: "plan", plan: text } : { kind: "navigation", targetKind: "plan" }] });
  expect(JSON.stringify(await reply).includes(text)).toBe(stays);
});

describe("a decision about a template", () => {
  const confirm = { expectedGraphHash: HASH, expectedDraftRevision: "draft-1" };
  const attach = { templateId: "t", version: 1, graphHash: HASH, expectedScope: { kind: "all" }, scheduleId: "daily" };

  it("is refused when the core receives another one than the person made", async () => {
    const templates = {
      changed: { subscribe: vi.fn() }, get: vi.fn(), getAttachment: vi.fn(), confirmDraft: vi.fn(), attachSchedule: vi.fn(), detachSchedule: vi.fn(),
    };
    const { event, press, token } = setup({ workflowTemplateStore: templates, routinesStore: {} });
    const swap = (from: string, to: string, run: () => Promise<unknown>) => swapped(frame => frame.replaceAll(from, to), run);
    const intent = await token(WORK_BOARD.templateConfirm, "t", confirm);
    expect(await swap("draft-1", "draft-2", async () => invoke(WORK_BOARD.templateConfirm, event, "t", confirm, intent))).toEqual({ ok: false, error: "user-gesture-required" });
    press();
    expect(await swap("daily", "hourly", async () => invoke(WORK_BOARD.templateAttachSchedule, event, attach))).toEqual({ ok: false, error: "user-keyboard-required" });
    press();
    expect(await swap("attachment-1", "attachment-2", async () => invoke(WORK_BOARD.templateDetachSchedule, event, "attachment-1"))).toEqual({ ok: false, error: "user-gesture-required" });
    for (const touched of [templates.get, templates.getAttachment, templates.confirmDraft, templates.attachSchedule, templates.detachSchedule]) expect(touched).not.toHaveBeenCalled();
  });
});
