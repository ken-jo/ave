import { mkdirSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { checkReplayRootBinding } from "../reviewer/replay-root-binding.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import type { RecentlyDeniedEntry } from "../../shared/recently-denied.js";
import { createRecentlyDeniedReplayResolver, makeRecentlyDeniedInvocationRef, normalizeRecentlyDeniedInvocationRef } from "../reviewer/recently-denied-replay.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { makeBasicConversationLoopDeps } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import { makeSubagentLoopDeps } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { ConversationLoop, type TurnResult } from "../../engine/conversation-loop.js";
import { SubAgentRunner } from "../../engine/subagent-runner.js";
import { turnStartOf } from "../../engine/turn/trust-origin.js";
import { nobodyToAsk, type TurnStart } from "../../shared/turn-start.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { PermissionManager } from "../permission-manager.js";
import { PermissionTestResources } from "./test-resources.js";

const SESSION_ID = "c8f40ac1-4139-45c2-b470-809c5c1e1272";
const CALL_ID = "tool-call-original";
const REPLAY_ORIGIN = { trustOrigin: "agent-message" as const, otherPrincipal: true, remoteController: false };
const resources = new PermissionTestResources();
afterEach(async () => { vi.restoreAllMocks(); await resources.cleanup(); });

async function subject() {
  const root = resources.makeTmpDir("ave-persisted-replay-");
  const project = join(root, "project");
  mkdirSync(project);
  const memory = new MemoryManager({ aveDir: root });
  const input = { message: "bounded message", password: "not-in-denial-file" };
  const tool = createDynamicTool({ name: "send_probe", source: "builtin", category: "network", description: "Sends a bounded message.", pathFields: [],
    jsonSchema: { type: "object", properties: { message: { type: "string" }, password: { type: "string" } }, required: ["message"] },
    execute: async () => ({ output: "done", isError: false }),
  });
  const registry = new ToolRegistry();
  registry.register(tool);
  const call = { id: CALL_ID, name: tool.name, input, source: tool.source, category: tool.category };
  const messages = [{ role: "assistant", content: "", toolCalls: [call] }];
  await memory.sessions.saveSession(SESSION_ID, messages);
  await memory.sessions.saveSessionMetadata(SESSION_ID, { projectRoot: project });
  const executeAll = vi.fn(async () => [{ tool_use_id: "fresh", content: "done", is_error: false, durationMs: 0 }]);
  const resolver = createRecentlyDeniedReplayResolver({ memoryManager: memory, toolRegistry: registry, executeAll });
  const invocationRef = makeRecentlyDeniedInvocationRef(input, { cwd: project, toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN });
  expect(invocationRef).toBeDefined();
  const entry: RecentlyDeniedEntry = {
    id: "730b7e85-ffbd-47c3-97bd-97af131701d4", ts: "2026-10-30T00:00:00.000Z", sessionId: SESSION_ID,
    toolName: tool.name, source: tool.source, category: tool.category,
    inputSummary: "redacted summary", reason: "Nobody can approve this request; do not retry.", rerunAvailable: true, invocationRef,
  };
  return { root, project, memory, input, tool, call, messages, registry, executeAll, resolver, entry, invocationRef };
}

describe("persisted denial invocation references", () => {
  it("starts a helper from a refused call that the person runs again, with them there and with what that call held", async () => {
    const { root, project, memory, entry } = await subject();
    const registry = new ToolRegistry(), permissionManager = new PermissionManager(join(root, "permissions.json"));
    const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "allow-once" as const }));
    const approvalGate = { requestAndWait, hasToolApprovalRecipient: () => true } as never;
    const runner = new SubAgentRunner({ parentDeps: makeSubagentLoopDeps(registry, { permissionManager, approvalGate }), toolRegistry: registry, subAgentMemoryManager: new MemoryManager({ aveDir: join(root, "helpers") }) });
    const tool = createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined });
    registry.register(tool);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry: registry, permissionManager, approvalGate }));
    vi.spyOn(ConversationLoop.prototype, "hasProvider").mockReturnValue(true);
    vi.spyOn(ConversationLoop.prototype, "refreshProvider").mockResolvedValue(undefined);
    const there: boolean[] = [], begun: TurnStart[] = [];
    vi.spyOn(ConversationLoop.prototype, "runTurn").mockImplementation(async function (this: ConversationLoop, _input, _callbacks, _signal, options) {
      there.push(!nobodyToAsk(this.deps));
      begun.push(turnStartOf({ sessionId: this.sessionId, subagent: this.sessionKind === "subagent", host: this.deps, options }));
      return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" } satisfies TurnResult;
    });
    const input = { title: "Helper", instructions: "Do it" };
    await memory.sessions.saveSession(SESSION_ID, [{ role: "assistant", content: "", toolCalls: [{ id: CALL_ID, name: tool.name, input, source: tool.source, category: tool.category }] }]);
    const resolver = createRecentlyDeniedReplayResolver({ memoryManager: memory, toolRegistry: registry, executeAll: (...args) => loop.toolExecutor.executeAll(...args) });
    const invocationRef = makeRecentlyDeniedInvocationRef(input, { cwd: project, toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN });
    expect(await resolver({ ...entry, toolName: tool.name, category: tool.category, invocationRef })).toEqual({ ok: true });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(there).toEqual([true]);
    // The refused call came from a message of another agent, and the helper begins with that.
    expect(begun).toEqual([{ startedBy: "message", answers: "person", caller: { content: expect.objectContaining({ speaks: "others", before: "external" }) } }]);
  });

  it("reconstructs only the original call on explicit click after store restart without raw arguments in history", async () => {
    const current = await subject();
    const file = join(current.root, "recently-denied.json");
    const initial = makeRecentlyDeniedStore(file);
    const id = await initial.append(current.entry);
    const persisted = readFileSync(file, "utf8");
    expect(persisted).not.toContain(current.input.password);
    expect(persisted).not.toContain(current.project);
    const restarted = makeRecentlyDeniedStore(file);
    restarted.setReplayResolver(current.resolver);
    expect((await restarted.list())[0].rerunAvailable).toBe(true);
    expect(current.executeAll).not.toHaveBeenCalled();
    expect(await restarted.rerun(id)).toEqual({ ok: true });
    const [calls, options] = current.executeAll.mock.calls[0] as unknown as [Array<{ id: string; name: string; input: unknown }>, Record<string, unknown>];
    expect(calls[0]).toMatchObject({ name: "send_probe", input: current.input });
    expect(calls[0].id).not.toBe(CALL_ID);
    expect(options).toEqual({ sessionId: SESSION_ID, executionCwd: current.project, replayRootBinding: expect.any(Object), permissionContext: { trustOrigin: REPLAY_ORIGIN.trustOrigin, otherPrincipal: REPLAY_ORIGIN.otherPrincipal, manualRerun: true, headless: false } });
    expect(checkReplayRootBinding(options.replayRootBinding)).toEqual({ valid: true });
    expect(JSON.stringify(options.replayRootBinding)).toBe("{}");
    expect(options.sessionId).toBe(SESSION_ID);
    expect(options).not.toHaveProperty("abortSignal");
  });

  it.each(["overlay:meeting-detection", "app:status-card", "mcp-prompt:workspace", "plugin-prompt:extension:notes:summary"])("carries the validated %s source through persisted replay", async (overlayTriggerOrigin) => {
    const current = await subject();
    const replayOrigin = { ...REPLAY_ORIGIN, otherPrincipal: false, overlayTriggerOrigin };
    const invocationRef = makeRecentlyDeniedInvocationRef(current.input, { cwd: current.project, toolUseId: CALL_ID, replayOrigin });
    expect(invocationRef?.replayOrigin).toEqual(replayOrigin);
    expect(await current.resolver({ ...current.entry, invocationRef })).toEqual({ ok: true });
    expect(current.executeAll).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
      sessionId: SESSION_ID, overlayTriggerOrigin,
      permissionContext: { trustOrigin: replayOrigin.trustOrigin, otherPrincipal: false, manualRerun: true, headless: false },
    }));
  });

  it.each([null, 42, {}, "user-keyboard", "app:", "overlay:notes\nprivate-content", `overlay:${"x".repeat(257)}`])("refuses an invalid staged source tag %j", async (overlayTriggerOrigin) => {
    const current = await subject();
    const ref = { ...current.invocationRef!, replayOrigin: { ...REPLAY_ORIGIN, overlayTriggerOrigin } };
    expect(normalizeRecentlyDeniedInvocationRef(ref)).toBeUndefined();
    expect(await current.resolver({ ...current.entry, invocationRef: ref as never })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it.each(["missing-session", "duplicate-call", "changed-input", "changed-name", "changed-source", "invalid-input", "missing-root", "changed-root"])("refuses %s without entering the executor", async (kind) => {
    const current = await subject();
    if (kind === "missing-session") vi.spyOn(current.memory.sessions, "loadSession").mockReturnValue(null);
    if (kind === "duplicate-call") await current.memory.sessions.saveSession(SESSION_ID, [...current.messages, ...current.messages]);
    if (kind === "changed-input") await current.memory.sessions.saveSession(SESSION_ID, [{ ...current.messages[0], toolCalls: [{ ...current.call, input: { message: "changed" } }] }]);
    if (kind === "changed-name") await current.memory.sessions.saveSession(SESSION_ID, [{ ...current.messages[0], toolCalls: [{ ...current.call, name: "another_tool" }] }]);
    if (kind === "changed-source") await current.memory.sessions.saveSession(SESSION_ID, [{ ...current.messages[0], toolCalls: [{ ...current.call, source: "plugin" }] }]);
    if (kind === "invalid-input") await current.memory.sessions.saveSession(SESSION_ID, [{ ...current.messages[0], toolCalls: [{ ...current.call, invalidInput: { raw: "bad" } }] }]);
    if (kind === "missing-root") await current.memory.sessions.saveSessionMetadata(SESSION_ID, {});
    if (kind === "changed-root") { const other = join(current.root, "other"); mkdirSync(other); await current.memory.sessions.saveSessionMetadata(SESSION_ID, { projectRoot: other }); }
    expect(await current.resolver(current.entry)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it("refuses a replaced directory even when its path and metadata stay the same", async () => {
    const current = await subject();
    renameSync(current.project, join(current.root, "original-project"));
    mkdirSync(current.project);
    expect(await current.resolver(current.entry)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it("marks an unresolved persisted pointer unavailable without reading raw input during listing", async () => {
    const current = await subject();
    const store = makeRecentlyDeniedStore(join(current.root, "history.json"));
    const id = await store.append(current.entry);
    const load = vi.spyOn(current.memory.sessions, "loadSession").mockReturnValue(null);
    store.setReplayResolver(current.resolver);
    expect((await store.list())[0].rerunAvailable).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(await store.rerun(id)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect((await store.list())[0].rerunAvailable).toBe(false);
    expect(load).toHaveBeenCalledOnce();
  });

  it("requires an exact current registry owner and valid current schema", async () => {
    const current = await subject();
    vi.spyOn(current.registry, "findByName").mockReturnValue({ ...current.tool, pluginId: "another-plugin" });
    expect(await current.resolver(current.entry)).toEqual({ ok: false, error: "rerun-unavailable" });
    vi.mocked(current.registry.findByName).mockReturnValue({ ...current.tool, toJsonSchema: () => ({ type: "object", required: ["newRequiredField"] }) });
    expect(await current.resolver(current.entry)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it.each(["plugin", "mcp"] as const)("preserves exact %s ownership through the persisted pointer", async (source) => {
    const current = await subject();
    const origin = source === "plugin" ? { pluginId: "message-provider" } : { mcpServerId: "message-server" };
    const ownedTool = { ...current.tool, source, ...origin };
    vi.spyOn(current.registry, "findByName").mockReturnValue(ownedTool);
    await current.memory.sessions.saveSession(SESSION_ID, [{ ...current.messages[0], toolCalls: [{ ...current.call, source, ...origin }] }]);
    const invocationRef = makeRecentlyDeniedInvocationRef(current.input, { cwd: current.project, toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN, ...origin });
    const entry = { ...current.entry, source, invocationRef };
    expect(await current.resolver(entry)).toEqual({ ok: true });
    current.executeAll.mockClear();
    vi.mocked(current.registry.findByName).mockReturnValue({ ...ownedTool, ...(source === "plugin" ? { pluginId: "another-provider" } : { mcpServerId: "another-server" }) });
    expect(await current.resolver(entry)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it.each(["tailnet-surface", "platform-bridge", "llm-tool-arg"] as const)("cannot reconstruct live remote-controller authority for a persisted %s replay", async (trustOrigin) => {
    const current = await subject();
    const invocationRef = makeRecentlyDeniedInvocationRef(current.input, { cwd: current.project, toolUseId: CALL_ID,
      replayOrigin: { trustOrigin, otherPrincipal: true, remoteController: true } });
    expect(await current.resolver({ ...current.entry, invocationRef })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it("refuses legacy or invalid provenance instead of promoting it to a user action", async () => {
    const current = await subject();
    const { replayOrigin: _origin, ...legacy } = current.invocationRef!;
    expect(await current.resolver({ ...current.entry, invocationRef: legacy })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(await current.resolver({ ...current.entry, invocationRef: { ...current.invocationRef!, replayOrigin: { trustOrigin: "invented", otherPrincipal: false } } as never })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it("does not execute a display-only row, malformed pointer or missing legacy transcript", async () => {
    const current = await subject();
    writeFileSync(join(current.root, "deferred-queue.jsonl"), JSON.stringify({ status: "approved", args: current.input }));
    expect(await current.resolver({ ...current.entry, invocationRef: undefined })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(await current.resolver({ ...current.entry, invocationRef: { ...current.invocationRef!, inputDigest: "malformed" } })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(await current.resolver({ ...current.entry, sessionId: "../../outside" })).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(current.executeAll).not.toHaveBeenCalled();
  });

  it("rejects non-JSON or non-directory fingerprints and reflects a failed fresh execution", async () => {
    const current = await subject();
    expect(makeRecentlyDeniedInvocationRef({ value: Infinity }, { cwd: current.project, toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN })).toBeUndefined();
    expect(makeRecentlyDeniedInvocationRef(current.input, { cwd: "relative", toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN })).toBeUndefined();
    let nested: Record<string, unknown> = { leaf: "value" };
    for (let index = 0; index < 70; index += 1) nested = { nested };
    expect(makeRecentlyDeniedInvocationRef(nested, { cwd: current.project, toolUseId: CALL_ID, replayOrigin: REPLAY_ORIGIN })).toBeUndefined();
    current.executeAll.mockResolvedValue([{ tool_use_id: "fresh", content: "denied", is_error: true, durationMs: 0 }]);
    expect(await current.resolver(current.entry)).toEqual({ ok: false, error: "rerun-failed" });
  });
});
