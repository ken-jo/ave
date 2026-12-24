import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { table } from "../../__tests__/support/preview-table-fixture.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../host-resources.js";
import type { DocumentObservationEvent, DocumentObservationEngine } from "../../shared/agent-observation.js";
import { observeAgentDocumentMutation, runWithAgentObservationInvocation, runWithAgentObservationTurn } from "../../tools/agent-observation-context.js";
import { createSandboxProcessHome } from "../../permissions/sandbox-process-home.js";
import { parseObservedTextDocument } from "../../observation/text-document.js";
import type { ObservationDaemon } from "../../observation/daemon.js";
import { OBSERVATION_LIMITS, type TerminalObservationEvent } from "../../shared/agent-observation.js";

const state = vi.hoisted(() => ({ defaultSession: {}, holder: null as unknown, root: "", registered: true, policyReads: 0 }));
vi.mock("electron", () => ({ session: { defaultSession: state.defaultSession } }));
vi.mock("../app-state.js", () => ({ findSessionMainWindowContents: (id: string) => id === "session-one" || id.startsWith("deleted") ? state.holder : null }));
vi.mock("../../permissions/permission-settings-store.js", () => ({ readPermissionSettings: () => {
  state.policyReads += 1;
  return { permissions: { additionalDirectories: [state.root] } };
} }));
import { endDocumentEngineStandby } from "../document-engine-standby.js";
import { endSessionScopedPermissions } from "../../permissions/session-scope-end.js";
import { DocumentObservationRuntime } from "../document-observation.js";
import * as documentInput from "../../tools/preview-document-input.js";

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

const engine: DocumentObservationEngine = { id: "table-reader", parse: async (bytes) => table(bytes.toString("utf8")) };
let runtime: DocumentObservationRuntime;
let path: string;
const frame = { url: "file:///app/index.html", detached: false, isDestroyed: () => false };
const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: frame, isDestroyed: (): boolean => false,
  getType: () => "window", session: state.defaultSession, send: vi.fn() });
const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
const deps = { getAppWindows: () => state.registered ? [{ isDestroyed: () => false, webContents: sender }] : [], getMainWindow: () => null } as never;
const events = (): DocumentObservationEvent[] => sender.send.mock.calls.flatMap((call) => call[1] as DocumentObservationEvent[]);
const identity = { sessionId: "session-one", turnId: "turn-one", toolUseId: "tool-one" };

function baseline() {
  const binding = runtime.registerView(event, "session-one", path, Buffer.from("old"), table("old"));
  if (!binding) throw new Error("Missing observation baseline");
  expect(runtime.acknowledge(event, { action: "rendered", ...binding })).toEqual({ ok: true });
  return binding;
}
async function agentWrite(value: string) {
  return runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, () =>
    observeAgentDocumentMutation([{ path, content: value }], async () => { writeFileSync(path, value); })));
}

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "ave-observation-host-"));
  path = join(state.root, "values.csv");
  writeFileSync(path, "old");
  state.holder = sender;
  state.registered = true;
  sender.send.mockClear();
  runtime = new DocumentObservationRuntime(deps, engine);
});
afterEach(async () => { runtime.dispose(); await cleanupTmpDir(state.root); });

describe("document observation desktop ownership", () => {
  it("releases prepared runtimes after the final opening lease when no rendered view exists", async () => {
    runtime.dispose();
    const releaseSession = vi.fn();
    const prepare = vi.fn().mockResolvedValue(undefined);
    runtime = new DocumentObservationRuntime(deps, { ...engine, prepare, releaseSession });
    const first = runtime.acquireEnginePreparation("session-one", path, new AbortController().signal)!;
    const second = runtime.acquireEnginePreparation("session-one", path, new AbortController().signal)!;
    await Promise.all([first.ready, second.ready]);
    first.release();
    expect(releaseSession).not.toHaveBeenCalled();
    second.release();
    expect(releaseSession).toHaveBeenCalledExactlyOnceWith("session-one");
    expect(events()).toEqual([]);
  });

  it("keeps a prepared runtime owned by the rendered view after opening completes", async () => {
    runtime.dispose();
    const releaseSession = vi.fn();
    runtime = new DocumentObservationRuntime(deps, { ...engine, prepare: async () => {}, releaseSession });
    const preparation = runtime.acquireEnginePreparation("session-one", path, new AbortController().signal)!;
    await preparation.ready;
    const binding = baseline();
    preparation.release();
    expect(releaseSession).not.toHaveBeenCalled();
    runtime.release(binding.targetId);
    expect(releaseSession).toHaveBeenCalledExactlyOnceWith("session-one");
  });

  describe("the engine session after the last preview closed", () => {
    const releaseSession = vi.fn();
    const reusable = vi.fn();
    const use = (sessionId: string) => {
      const lease = runtime.acquireEnginePreparation(sessionId, path, new AbortController().signal);
      if (!lease) throw new Error("Missing engine preparation");
      return lease;
    };
    beforeEach(() => {
      vi.useFakeTimers();
      releaseSession.mockReset();
      reusable.mockReset().mockReturnValue(true);
      runtime.dispose();
      runtime = new DocumentObservationRuntime(deps, { ...engine, prepare: async () => {}, releaseSession, hasReusableSession: reusable });
    });
    afterEach(() => { endDocumentEngineStandby(() => true); vi.useRealTimers(); });

    it("waits one minute for the conversation's next document, then stops", () => {
      use("one").release();
      vi.advanceTimersByTime(59_999);
      expect(releaseSession).not.toHaveBeenCalled();
      const next = use("one");
      vi.advanceTimersByTime(120_000);
      expect(releaseSession).not.toHaveBeenCalled();
      next.release();
      vi.advanceTimersByTime(60_000);
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith("one");
    });

    it("stops as soon as another conversation opens a document, so only one waits", () => {
      use("one").release();
      const other = use("two");
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith("one");
      other.release();
      vi.advanceTimersByTime(60_000);
      expect(releaseSession.mock.calls).toEqual([["one"], ["two"]]);
    });

    it("stops when its conversation ends, not when another one does", () => {
      use("ending").release();
      endSessionScopedPermissions("unrelated", undefined);
      expect(releaseSession).not.toHaveBeenCalled();
      endSessionScopedPermissions("ending", undefined);
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith("ending");
      vi.advanceTimersByTime(60_000);
      expect(releaseSession).toHaveBeenCalledOnce();
    });

    it.each(["view", "opening lease"])("does not wait when the conversation ended before its %s is released", (held) => {
      const sessionId = `deleted with an open ${held}`;
      const lease = use(sessionId);
      let release = lease.release;
      if (held === "view") {
        const binding = runtime.registerView(event, sessionId, path, Buffer.from("old"), table("old"));
        if (!binding) throw new Error("Missing observation view");
        lease.release();
        release = () => { runtime.release(binding.targetId); };
      }
      endSessionScopedPermissions(sessionId, undefined);
      expect(releaseSession).not.toHaveBeenCalled();
      release();
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith(sessionId);
    });

    it("never waits after a preview without a conversation", () => {
      runtime.acquirePreviewEngine(event, undefined, path, vi.fn()).release();
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^preview:/));
    });

    it("never waits with a failed instance, after its window closed, or after the app's documents closed", () => {
      reusable.mockReturnValue(false);
      use("one").release();
      expect(releaseSession).toHaveBeenCalledTimes(1);
      reusable.mockReturnValue(true);
      baseline();
      const destroyed = vi.spyOn(sender, "isDestroyed").mockReturnValue(true);
      sender.emit("destroyed");
      destroyed.mockRestore();
      expect(releaseSession).toHaveBeenCalledTimes(2);
      use("one").release();
      runtime.dispose();
      expect(releaseSession).toHaveBeenCalledTimes(3);
    });
  });

  function textBaseline(engineAvailable = true) {
    runtime.dispose();
    runtime = new DocumentObservationRuntime(deps, engineAvailable ? {
      id: "text-reader", parse: async (bytes) => parseObservedTextDocument(bytes),
    } : null);
    path = join(state.root, "value.ts");
    const bytes = Buffer.from("const value = 1;\nexport { value };\n");
    writeFileSync(path, bytes);
    const binding = runtime.registerView(event, "session-one", path, bytes, parseObservedTextDocument(bytes))!;
    expect(runtime.acknowledge(event, { action: "rendered", ...binding })).toEqual({ ok: true });
    return binding;
  }

  it("streams native agent text edits as lines through the existing observation binding", async () => {
    textBaseline();
    await agentWrite("const value = 42;\nexport const ready = true;\n");
    await vi.waitFor(() => expect(events().some((entry) => entry.kind === "snapshot")).toBe(true));
    expect(events().filter((entry) => entry.kind === "element")).toMatchObject([
      { actor: "agent", before: "const value = 1;", after: "const value = 42;", advisory: false, element: { kind: "line", line: 1 } },
      { actor: "agent", before: "export { value };", after: "export const ready = true;", advisory: false, element: { kind: "line", line: 2 } },
    ]);
    expect(events().find((entry) => entry.kind === "snapshot")).toMatchObject({ after: {
      format: "text", content: "const value = 42;\nexport const ready = true;", lines: ["const value = 42;", "export const ready = true;"],
      totalLines: 2, truncated: false,
    } });
  });

  it("never streams a user-only text save or another session's mutation", async () => {
    textBaseline();
    writeFileSync(path, "private user line");
    await runWithAgentObservationTurn({ ...identity, sessionId: "another-session" }, () =>
      runWithAgentObservationInvocation({ ...identity, sessionId: "another-session", commandRoute: undefined }, () =>
        observeAgentDocumentMutation([{ path, content: "other session" }], async () => { writeFileSync(path, "other session"); })));
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(events()).toEqual([]);
  });

  it("refuses a prior user text revision without publishing its contents", async () => {
    textBaseline();
    writeFileSync(path, "private user line");
    await agentWrite("agent line");
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ kind: "status", after: { code: "reload-required" } })));
    expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    expect(JSON.stringify(events())).not.toContain("private user line");
  });

  it("uses the explicit existing-viewer fallback when the text engine is absent", async () => {
    textBaseline(false);
    await agentWrite("agent line");
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ kind: "status", after: { code: "engine-unavailable" } })));
    expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("agent line");
  });

  it("holds an agent table open until the initial grid is acknowledged as rendered", async () => {
    let settled = false;
    const binding = runtime.registerView(event, "session-one", path, Buffer.from("old"), table("old"))!;
    // The deadline starts after registration, whose Windows path admission can take over a second under load.
    const ready = runtime.waitForRendered(identity, path, Date.now() + 1_000).then((value) => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(runtime.acknowledge(event, { action: "rendered", ...binding })).toEqual({ ok: true });
    expect(await ready).toBe(true);
    expect(await runtime.waitForRendered(identity, path, Date.now() + 1_000)).toBe(true);
  });

  it("expires a missing initial grid within the original open deadline", async () => {
    vi.useFakeTimers();
    try {
      const ready = runtime.waitForRendered(identity, path, Date.now() + 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await ready).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("rejects expired readiness even when timers have not run and a baseline exists", async () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 100;
      const ready = runtime.waitForRendered(identity, path, deadline);
      vi.setSystemTime(deadline + 1);
      baseline();
      expect(await ready).toBe(false);
      expect(await runtime.waitForRendered(identity, path, deadline)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("releases cancelled readiness waiters before admitting another open", async () => {
    // Windows path admission during baseline registration can outlast the readiness deadline.
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 1_000;
      for (let index = 0; index < 20; index++) {
        const controller = new AbortController();
        const ready = runtime.waitForRendered(identity, path, deadline, controller.signal);
        controller.abort();
        expect(await ready).toBe(false);
      }
      const ready = runtime.waitForRendered(identity, path, deadline);
      baseline();
      expect(await ready).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("does not turn a user-opened baseline or user save into agent content", async () => {
    baseline();
    writeFileSync(path, "private user value");
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(events()).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("private user value");
  });

  it("enrolls an already open file when the admitted agent actually writes it", async () => {
    baseline();
    await agentWrite("agent value");
    await vi.waitFor(() => expect(events().some((entry) => entry.kind === "snapshot")).toBe(true));
    expect(events().find((entry) => entry.kind === "element")).toMatchObject({ source: "document", actor: "agent", sessionId: "session-one",
      before: "old", after: "agent value", advisory: false, element: { kind: "cell", sheet: "Sheet1", row: 0, column: 0 } });
    expect(events().find((entry) => entry.kind === "snapshot")).toMatchObject({ after: { sheet: { rows: [["agent value"]] } } });
  });

  it("retains exact known mutation targets only until their agent turn ends", async () => {
    runtime.dispose();
    runtime = new DocumentObservationRuntime(deps, null);
    let binding!: ReturnType<DocumentObservationRuntime["registerView"]>;
    await runWithAgentObservationTurn(identity, async () => {
      await runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, () => observeAgentDocumentMutation([{ path, content: "agent value" }], async () => {
        writeFileSync(path, "agent value");
      }));
      // A previously unopened target gains scope when its actual view is rendered.
      binding = runtime.registerView(event, "session-one", path, Buffer.from("agent value"), table("agent value"));
      expect(binding).toBeDefined();
      expect(runtime.acknowledge(event, { action: "rendered", ...binding })).toEqual({ ok: true });
      await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ kind: "status", after: { code: "engine-unavailable" } })));
    });
    expect(runtime.acknowledge(event, { action: "release", ...binding })).toEqual({ ok: true });
    sender.send.mockClear();
    const userView = runtime.registerView(event, "session-one", path, Buffer.from("agent value"), table("agent value"))!;
    expect(runtime.acknowledge(event, { action: "rendered", ...userView })).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events()).toEqual([]);
  });

  it("refuses to fold a prior user save into an agent diff", async () => {
    baseline();
    writeFileSync(path, "private user value");
    await agentWrite("agent value");
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ kind: "status", after: { code: "reload-required" } })));
    expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    expect(JSON.stringify(events())).not.toContain("private user value");
  });

  it("does not attribute a user save merely because an agent tool is running", async () => {
    baseline();
    runtime.markAgentDocument(identity, path);
    await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, async () => {
      writeFileSync(path, "private concurrent save");
      await new Promise((resolve) => setTimeout(resolve, 140));
    }));
    expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    expect(JSON.stringify(events())).not.toContain("private concurrent save");
  });

  it("cannot acknowledge another frame or session and accepts no extra path field", () => {
    const binding = baseline();
    const subframe = { ...event, senderFrame: { ...frame } } as unknown as IpcMainInvokeEvent;
    expect(runtime.acknowledge(subframe, { action: "rendered", ...binding })).toEqual({ ok: false, error: "unauthorized" });
    expect(runtime.acknowledge(event, { action: "rendered", ...binding, sessionId: "other-session" })).toEqual({ ok: false, error: "unauthorized" });
    expect(runtime.acknowledge(event, { action: "rendered", ...binding, path: "/outside/other.csv" })).toEqual({ ok: false, error: "bad-request" });
  });

  it("frees the view and the engine session when the page closes it after its conversation changed", () => {
    runtime.dispose();
    const releaseSession = vi.fn();
    runtime = new DocumentObservationRuntime(deps, { ...engine, releaseSession });
    const binding = baseline();
    state.holder = null;
    expect(runtime.acknowledge(event, { action: "release", ...binding })).toEqual({ ok: false, error: "unauthorized" });
    expect(releaseSession).toHaveBeenCalledExactlyOnceWith("session-one");
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it.each(["the wait before the read", "a busy parse"])("reads and parses nothing more when the permission is lost during %s", async (moment) => {
    const allowedRoot = state.root;
    const lose = (): void => { state.root = join(allowedRoot, "elsewhere"); };
    runtime.dispose();
    const parse = vi.fn(async (bytes: Buffer) => {
      if (parse.mock.calls.length > 1) return table(bytes.toString("utf8"));
      lose();
      throw Object.assign(new Error("busy"), { code: "busy" });
    });
    runtime = new DocumentObservationRuntime(deps, { ...engine, parse });
    baseline();
    const read = vi.spyOn(documentInput, "readPreviewDocumentInput");
    try {
      await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, () =>
        observeAgentDocumentMutation([{ path, content: "new" }], async () => {
          writeFileSync(path, "new");
          read.mockClear();
          if (moment !== "a busy parse") setImmediate(lose);
        })));
      const inBusyParse = moment === "a busy parse" ? 1 : 0;
      expect(read).toHaveBeenCalledTimes(inBusyParse);
      expect(parse).toHaveBeenCalledTimes(inBusyParse);
    } finally {
      state.root = allowedRoot;
      read.mockRestore();
    }
  });

  it("opens no view for a conversation that the window no longer shows", () => {
    state.holder = null;
    expect(runtime.registerView(event, "session-one", path, Buffer.from("old"), table("old"))).toBeUndefined();
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("frees a view whose file may no longer be read when another file opens", () => {
    const allowedRoot = state.root;
    baseline();
    state.root = join(allowedRoot, "inner");
    try {
      mkdirSync(state.root);
      const inner = join(state.root, "values.csv");
      writeFileSync(inner, "old");
      const binding = runtime.registerView(event, "session-one", inner, Buffer.from("old"), table("old"));
      expect(binding).toBeDefined();
      expect([...(runtime as unknown as { views: Map<string, unknown> }).views.keys()]).toEqual([binding?.targetId]);
      expect(sender.listenerCount("destroyed")).toBe(1);
    } finally { state.root = allowedRoot; }
  });

  it("sends nothing after its conversation changed, even when the daemon delivers without asking", () => {
    const binding = baseline();
    state.holder = null;
    // Ending a target is the daemon's one delivery that does not ask the view first.
    (runtime as unknown as { daemon: ObservationDaemon }).daemon.endTarget(binding.targetId);
    expect(sender.send).not.toHaveBeenCalled();
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("does not report a rendered view as ready once its conversation changed", async () => {
    vi.useFakeTimers();
    try {
      baseline();
      state.holder = null;
      const ready = runtime.waitForRendered(identity, path, Date.now() + 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await ready).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("reads no further file before an agent write once the conversation changed during the first read", async () => {
    baseline();
    const second = join(state.root, "second.csv");
    writeFileSync(second, "old");
    expect(runtime.registerView(event, "session-one", second, Buffer.from("old"), table("old"))).toBeDefined();
    const original = documentInput.readPreviewDocumentInput;
    const read = vi.spyOn(documentInput, "readPreviewDocumentInput").mockImplementation((...args) => {
      state.holder = null;
      return original(...args);
    });
    try {
      await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, () =>
        observeAgentDocumentMutation([{ path, content: "new" }, { path: second, content: "new" }], async () => {})));
      expect(read.mock.calls.map(([file]) => file)).toEqual([path]);
    } finally { read.mockRestore(); }
  });

  it.each(["the agent's turn ends", "the agent writes another file"])("frees a view that lost its permission when %s", async (moment) => {
    const allowedRoot = state.root;
    runtime.dispose();
    const releaseSession = vi.fn();
    runtime = new DocumentObservationRuntime(deps, { ...engine, releaseSession });
    baseline();
    const expectFreed = (): void => {
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith("session-one");
      expect(sender.listenerCount("destroyed")).toBe(0);
    };
    state.root = join(allowedRoot, "elsewhere");
    try {
      await runWithAgentObservationTurn(identity, async () => {
        expect(releaseSession).not.toHaveBeenCalled();
        if (moment !== "the agent writes another file") return;
        // Checked while the turn still runs: its end would free the view as well.
        await runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, () =>
          observeAgentDocumentMutation([{ path: join(allowedRoot, "other.csv"), content: "new" }], async () => { expectFreed(); }));
      });
      expectFreed();
    } finally { state.root = allowedRoot; }
  });

  it("re-evaluates the read policy once the reused verdict's microtask has run", async () => {
    const binding = baseline();
    const allowedRoot = state.root;
    state.root = mkdtempSync(join(tmpdir(), "ave-observation-elsewhere-"));
    try {
      await Promise.resolve();
      expect(runtime.acknowledge(event, { action: "rendered", ...binding })).toEqual({ ok: false, error: "unauthorized" });
    } finally {
      await cleanupTmpDir(state.root);
      state.root = allowedRoot;
    }
  });

  it("rechecks live registration before delivering a completed parse", async () => {
    runtime.dispose();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    let parseEntered!: () => void;
    const parseStarted = new Promise<void>((resolve) => { parseEntered = resolve; });
    const parse = vi.fn(async (bytes: Buffer) => { parseEntered(); await gate; return table(bytes.toString()); });
    runtime = new DocumentObservationRuntime(deps, { id: "table-reader", parse });
    baseline();
    const saving = agentWrite("agent value");
    // Await the parse callback being entered, not a deadline: the reconcile debounce and the
    // pre-image read that precede it can be starved under full-suite worker load, which raced the
    // old timed waitFor (the flake). If the mutation is never observed, scheduleReconciliation
    // returns early and `saving` settles first, so the count assertion fails fast instead of hanging.
    await Promise.race([parseStarted, saving]);
    expect(parse, "the agent write was never observed, so parse was not entered").toHaveBeenCalledTimes(1);
    state.registered = false;
    sender.send.mockClear();
    finish();
    await saving;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events()).toEqual([]);
  });

  it("answers busy at the limit it shares with terminal and browser targets, leaving no view owner behind", () => {
    // The runtime's one daemon also holds terminal and browser targets; fill it with non-document ones.
    const daemon = (runtime as unknown as { daemon: ObservationDaemon }).daemon;
    const others = Array.from({ length: OBSERVATION_LIMITS.maxViews }, (_, index) => `terminal-target-${index}`);
    for (const id of others) daemon.registerTarget<TerminalObservationEvent>({ id, path: "terminal-activity" }, "session-one", () => true, () => {}, "terminal");
    const listeners = () => ["destroyed", "render-process-gone", "did-frame-navigate"].map((name) => sender.listenerCount(name));
    const before = listeners();
    const open = () => runtime.registerView(event, "session-one", path, Buffer.from("old"), table("old"));
    expect(open).toThrow(expect.objectContaining({ code: "busy" }));
    // Admission refused after the precheck (a target taken in between) rolls back the same way.
    vi.spyOn(daemon, "hasCapacity").mockReturnValueOnce(true);
    expect(open).toThrow(expect.objectContaining({ code: "busy" }));
    expect(listeners()).toEqual(before);
    expect((runtime as unknown as { views: Map<string, unknown> }).views.size).toBe(0);
    // Room freed by another source admits the document view.
    daemon.release(others[0]!);
    expect(open()).toMatchObject({ sessionId: "session-one", seq: 0 });
    expect(listeners()).toEqual(before.map((count) => count + 1));
  });

  it("keeps a deterministic existing-viewer fallback when the engine is absent", async () => {
    runtime.dispose();
    runtime = new DocumentObservationRuntime(deps, null);
    baseline();
    runtime.markAgentDocument(identity, path);
    await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ kind: "status", after: { code: "engine-unavailable" } })));
    expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("old");
  });

  it("drains more than one journal read before the actual shell HOME is removed", async () => {
    baseline();
    let drainPolicyReads = -1;
    await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, async () => {
      const home = createSandboxProcessHome();
      try {
        const records: unknown[] = [{ v: 1, kind: "begin", editId: "burst-edit", target: path,
          beforeHash: "cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4" }];
        for (let index = 0; index < 100; index++) records.push({ v: 1, kind: "cell", editId: "burst-edit",
          sheet: "Sheet1", cell: "A1", before: "old", after: "a".repeat(1_000) });
        records.push({ v: 1, kind: "commit", editId: "burst-edit",
          afterHash: "62186ad02cb3a125b134d34741cc3b149846733e5cbdb0ded4edd2361e409d91" });
        const journal = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
        expect(Buffer.byteLength(journal)).toBeGreaterThan(65_536);
        writeFileSync(home.env.AVE_DOCUMENT_JOURNAL!, journal);
        writeFileSync(path, "agent value");
      } finally {
        // The cleanup drains all 102 records synchronously, before any journal poll timer can run.
        const before = state.policyReads;
        home.cleanup();
        drainPolicyReads = state.policyReads - before;
      }
    }));
    await vi.waitFor(() => expect(events().some((entry) => entry.kind === "snapshot")).toBe(true));
    expect(events().findLast((entry) => entry.kind === "snapshot")).toMatchObject({ after: { sheet: { rows: [["agent value"]] } } });
    expect(events().filter((entry) => entry.kind === "status").map((entry) => entry.after.code)).not.toContain("observation-error");
    // The drain publishes ~200 events in one task; the filesystem-backed read policy runs at most once for that task
    // (here the baseline earlier in the same task already decided it), never once per record or event.
    expect(drainPolicyReads).toBeLessThanOrEqual(1);
  });

  it("revokes an existing journal when its model turn ends before the tool settles", async () => {
    baseline();
    let started!: () => void;
    let finish!: () => void;
    let homePath = "";
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    let pending!: Promise<void>;
    await runWithAgentObservationTurn(identity, async () => {
      pending = runWithAgentObservationInvocation({ ...identity, commandRoute: undefined }, async () => {
        const home = createSandboxProcessHome();
        homePath = home.path;
        started();
        try { await gate; }
        finally { home.cleanup(); }
      });
      await ready;
    });
    try {
      writeFileSync(join(homePath, "document-observation", "journal.jsonl"), [
        { v: 1, kind: "begin", editId: "late-edit", target: path, beforeHash: "cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4" },
        { v: 1, kind: "cell", editId: "late-edit", sheet: "Sheet1", cell: "A1", before: "old", after: "agent value" },
        { v: 1, kind: "commit", editId: "late-edit", afterHash: "62186ad02cb3a125b134d34741cc3b149846733e5cbdb0ded4edd2361e409d91" },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      writeFileSync(path, "agent value");
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(events().filter((entry) => entry.kind !== "status")).toEqual([]);
    } finally { finish(); await pending; }
  });
});
