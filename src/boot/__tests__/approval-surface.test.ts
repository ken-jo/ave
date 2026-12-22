import { testSurface } from "../../__tests__/support/approval-surface.js";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setWorkBoardProjectScope } from "../../ipc/work-board-project-scope.js";
import { getDefaultWorkspaceRoot } from "../../main/default-workspace-root.js";
import type { MainWindow } from "../../main/main-window-host.js";
import { ApprovalSurfaceRegistry, updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { ApprovalGate, IPC_APPROVAL_SETTLED, isHostApprovalRejectedDecision, isHostApprovalTimeoutDecision, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { approvalSurfaceResolver } from "../approval-surface.js";
import { makeTestPolicy } from "../../permissions/__tests__/test-helpers.js";
import { createExtensionStartAsker } from "../../permissions/extension-start-asker.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";

function surfaceFixture() {
  const state = { destroyed: false };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => state.destroyed, send: vi.fn(), mainFrame: {},
  }) as unknown as WebContents;
  const surface = testSurface(contents);
  const destroy = () => {
    state.destroyed = true;
    updateApprovalSurface({ kind: "surface/detached", surface });
  };
  return { state, contents, destroy };
}

function gateFixture(registry: ApprovalSurfaceRegistry) {
  return new ApprovalGate(approvalSurfaceResolver(registry), makeTestPolicy(), 5 * 60 * 1000);
}

const request = (id: string) => ({
  id, sessionId: "board-root", category: "tool" as const, toolName: "write_probe",
  toolCategory: "write" as const, source: "builtin" as const, args: {},
  reason: "write requires approval", createdAt: Date.now(),
});

afterEach(() => vi.useRealTimers());

describe("registered approval surface resolution", () => {
  it("reads only registrations for arbitrary run identities and ignores unrelated owners", () => {
    const registry = new ApprovalSurfaceRegistry();
    const first = surfaceFixture();
    const second = surfaceFixture();
    registry.registerUnattributed(testSurface(second.contents));
    const resolve = approvalSurfaceResolver(registry);
    expect(resolve("board-root")).toBeNull();
    registry.register("board-root", testSurface(first.contents));
    expect(resolve("board-root")).toBe(testSurface(first.contents));
    expect(resolve(undefined)).toBe(testSurface(second.contents));
    registry.register("board-root", testSurface(second.contents));
    expect(resolve("board-root")).toBe(testSurface(second.contents));
    second.destroy();
    expect(resolve("board-root")).toBeNull();
  });

  it("denies an unregistered run explicitly instead of issuing an undeliverable card", async () => {
    const registry = new ApprovalSurfaceRegistry();
    registry.registerUnattributed(testSurface(surfaceFixture().contents));
    const gate = gateFixture(registry);
    const decision = await gate.requestAndWait(request("no-owner"));
    expect(decision).toMatchObject({ choice: "deny-once", rememberPattern: "Nobody can approve this request; do not retry." });
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect(gate.pendingCount).toBe(0);
  });

  it("authorizes only the newly registered owner after transfer, including an existing child", async () => {
    const registry = new ApprovalSurfaceRegistry();
    const first = surfaceFixture();
    const second = surfaceFixture();
    registry.register("board-root", testSurface(first.contents));
    registry.inherit("child", "board-root");
    const gate = gateFixture(registry);
    const pending = gate.requestAndWait({ ...request("transfer"), sessionId: "child" });
    await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
    registry.register("board-root", testSurface(second.contents));
    expect(gate.listPendingRendererRequests(testSurface(first.contents))).toEqual([]);
    const [card] = gate.listPendingRendererRequests(testSurface(second.contents));
    const response = { requestId: card.id, choice: "allow-once" as const, nonce: card.nonce, hmac: card.hmac };
    gate.resolveFromDesktopRenderer(card.id, response, testSurface(first.contents));
    expect(gate.pendingCount).toBe(1);
    gate.resolveFromDesktopRenderer(card.id, response, testSurface(second.contents));
    expect(await pending).toMatchObject({ choice: "allow-once" });
  });

  it("names the missing surface when the registered owner disappears just before delivery", async () => {
    const registry = new ApprovalSurfaceRegistry();
    const owner = surfaceFixture();
    registry.register("board-root", testSurface(owner.contents));
    const gate = new ApprovalGate(approvalSurfaceResolver(registry), makeTestPolicy(), undefined, {
      fire: () => registry.releaseOwner(testSurface(owner.contents)),
    } as never);
    const decision = await gate.requestAndWait(request("owner-lost-before-send"));
    expect(decision).toMatchObject({ choice: "deny-once", rememberPattern: "Nobody can approve this request; do not retry." });
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect(gate.pendingCount).toBe(0);
    expect(owner.contents.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks project delivery with the originally registered root and hung recipient %s", async hung => {
    vi.useFakeTimers();
    const owner = surfaceFixture();
    const window = { webContents: owner.contents, isDestroyed: () => owner.state.destroyed } as MainWindow;
    const gate = new ApprovalGate(approvalSurfaceResolver(undefined, () => [window]), makeTestPolicy());
    const sessionId = "pending-project-snapshot";
    const projectRoot = getDefaultWorkspaceRoot();
    const project = { itemId: 1, projectRoot };
    updateApprovalSurface({ kind: "attach-project", sessionId, project });
    try {
      const pending = gate.requestAndWait({ ...request("parked-project"), sessionId });
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.pendingCount).toBe(1);
      expect(owner.contents.send).not.toHaveBeenCalled();

      project.projectRoot = `${projectRoot}/another-project`;
      expect(setWorkBoardProjectScope(owner.contents, projectRoot)).toBe(true);
      if (hung) owner.contents.emit("unresponsive");
      gate.reconcileWorkBoardProjectApprovals();

      if (hung) {
        expect(owner.contents.send).not.toHaveBeenCalled();
        expect(gate.pendingCount).toBe(0);
        const result = await pending;
        expect(isHostApprovalRejectedDecision(result)).toBe(true);
        expect(result).toMatchObject({ choice: "deny-once", reasonCode: "approval-recipient-unresponsive" });
        return;
      }
      const [card] = gate.listPendingRendererRequests(testSurface(owner.contents));
      expect(card?.workBoardProjectApproval).toEqual({ itemId: 1, projectRoot, parked: true });
      expect(owner.contents.send).toHaveBeenCalledWith("ave:approval:request", card);
      gate.resolveFromDesktopRenderer(card.id, {
        requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac,
      }, testSurface(owner.contents));
      await expect(pending).resolves.toMatchObject({ choice: "allow-once" });
    } finally {
      gate.disposeAll();
      updateApprovalSurface({ kind: "release", sessionId });
    }
  });

  it.each([
    { lifecycle: "same document", processGone: false, reloaded: false },
    { lifecycle: "renderer exit", processGone: true, reloaded: false },
    { lifecycle: "renderer exit and reload", processGone: true, reloaded: true },
    { lifecycle: "reload", processGone: false, reloaded: true },
    { lifecycle: "main-frame error page", processGone: false, reloaded: false, loadFailure: "main-frame" },
    { lifecycle: "subframe error page", processGone: false, reloaded: false, loadFailure: "subframe" },
    { lifecycle: "uncommitted cancellation", processGone: false, reloaded: false, loadFailure: "canceled" },
  ])("settles a hung former project recipient on recovery only in the same document ($lifecycle)", async ({ processGone, reloaded, loadFailure }) => {
    vi.useFakeTimers();
    const first = surfaceFixture();
    const second = surfaceFixture();
    const windows = [first, second].map(({ contents, state }) =>
      ({ webContents: contents, isDestroyed: () => state.destroyed }) as MainWindow);
    const gate = new ApprovalGate(approvalSurfaceResolver(undefined, () => windows), makeTestPolicy());
    const sessionId = "returning-project-recipient";
    const id = "returning-project-card";
    const projectRoot = getDefaultWorkspaceRoot();
    updateApprovalSurface({ kind: "attach-project", sessionId, project: { itemId: 1, projectRoot } });
    const batchEvents = ["responsive", "destroyed", "render-process-gone", "did-navigate", "did-fail-provisional-load"];
    const listenerCounts = () => batchEvents.map((event) => first.contents.listenerCount(event));
    try {
      expect(setWorkBoardProjectScope(first.contents, projectRoot)).toBe(true);
      const pending = gate.requestAndWait({ ...request(id), sessionId });
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.listPendingRendererRequests(testSurface(first.contents))).toMatchObject([{ id }]);

      setWorkBoardProjectScope(first.contents, null);
      expect(setWorkBoardProjectScope(second.contents, projectRoot)).toBe(true);
      gate.reconcileWorkBoardProjectApprovals();
      expect(gate.listPendingRendererRequests(testSurface(second.contents))).toMatchObject([{ id }]);
      vi.mocked(first.contents.send).mockClear();
      vi.mocked(second.contents.send).mockClear();

      first.contents.emit("unresponsive");
      const countsBeforeDeferral = listenerCounts();
      setWorkBoardProjectScope(second.contents, null);
      expect(setWorkBoardProjectScope(first.contents, projectRoot)).toBe(true);
      gate.reconcileWorkBoardProjectApprovals();

      await expect(pending).resolves.toMatchObject({ choice: "deny-once", reasonCode: "approval-recipient-unresponsive" });
      expect(first.contents.send).not.toHaveBeenCalled();
      expect(second.contents.send).toHaveBeenCalledWith(IPC_APPROVAL_SETTLED, { requestId: id });

      if (processGone) first.contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
      if (reloaded) first.contents.emit("did-navigate", {}, "file:///index.html", -1, "");
      if (loadFailure === "main-frame" || loadFailure === "subframe") {
        first.contents.emit("did-fail-provisional-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///missing.html", loadFailure === "main-frame", 1, 1);
      }
      if (loadFailure === "canceled") {
        first.contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "file:///index.html", true);
      }
      const countsBeforeRecovery = listenerCounts();
      first.contents.emit("responsive");
      first.contents.emit("responsive");
      await vi.advanceTimersByTimeAsync(0);
      if (processGone || reloaded || loadFailure === "main-frame") {
        expect(first.contents.send).not.toHaveBeenCalled();
        expect(countsBeforeRecovery).toEqual(countsBeforeDeferral);
      } else {
        expect(first.contents.send).toHaveBeenCalledExactlyOnceWith(IPC_APPROVAL_SETTLED, { requestId: id });
      }
      expect(listenerCounts()).toEqual(countsBeforeDeferral);
      expect(gate.listPendingRendererRequests(testSurface(first.contents))).toEqual([]);
    } finally {
      gate.disposeAll();
      updateApprovalSurface({ kind: "release", sessionId });
    }
  });

  it("denies a parked project card when its presentation reaches an unattended stage", async () => {
    vi.useFakeTimers();
    const owner = surfaceFixture();
    const window = { webContents: owner.contents, isDestroyed: () => owner.state.destroyed } as MainWindow;
    const gate = new ApprovalGate(approvalSurfaceResolver(undefined, () => [window]), makeTestPolicy());
    const sessionId = "pending-project-unattended-presentation";
    const projectRoot = getDefaultWorkspaceRoot();
    updateApprovalSurface({ kind: "attach-project", sessionId, project: { itemId: 1, projectRoot } });
    try {
      const pending = gate.requestAndWait({ ...request("parked-project-unattended"), sessionId });
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.pendingCount).toBe(1);
      expect(setWorkBoardProjectScope(owner.contents, projectRoot)).toBe(true);
      turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () => {
        gate.reconcileWorkBoardProjectApprovals();
      });

      expect(owner.contents.send).not.toHaveBeenCalled();
      expect(gate.listPendingRendererRequests(testSurface(owner.contents))).toEqual([]);
      expect(gate.pendingCount).toBe(0);
      await expect(pending).resolves.toMatchObject({ choice: "deny-once", reasonCode: "unattended-approval-denied" });
    } finally {
      gate.disposeAll();
      updateApprovalSurface({ kind: "release", sessionId });
    }
  });

  it("reports an extension start card nobody answered as unanswered, never as a person's no", async () => {
    vi.useFakeTimers();
    const registry = new ApprovalSurfaceRegistry();
    registry.register("board-root", testSurface(surfaceFixture().contents));
    const asker = createExtensionStartAsker({ approvalGate: gateFixture(registry), reason: () => "start it?", notify: vi.fn() });
    const answer = asker.ask([{ key: "mcp-stdio:files", identity: "fixture", kind: "mcp-stdio", label: "files", cause: "no-backend" }], { sessionId: "board-root" });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await expect(answer).resolves.toBe("expired");
  });

  it("keeps an ownerless parked card pending until the normal five-minute deny timeout", async () => {
    vi.useFakeTimers();
    const registry = new ApprovalSurfaceRegistry();
    const owner = surfaceFixture();
    const foreign = surfaceFixture();
    registry.register("board-root", testSurface(owner.contents));
    const gate = gateFixture(registry);
    const pending = gate.requestAndWait(request("close-without-abort"));
    await vi.advanceTimersByTimeAsync(0);
    const [card] = gate.listPendingRendererRequests(testSurface(owner.contents));
    expect(card).toBeDefined();
    registry.releaseOwner(testSurface(owner.contents));
    owner.destroy();
    expect(gate.listPendingRendererRequests(testSurface(foreign.contents))).toEqual([]);
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(foreign.contents));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(gate.pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const decision = await pending;
    expect(decision.choice).toBe("deny-once");
    expect(isHostApprovalTimeoutDecision(decision)).toBe(true);
    expect(gate.pendingCount).toBe(0);
    expect(owner.contents.send).toHaveBeenCalledWith("ave:approval:request", expect.objectContaining({ id: card.id } satisfies Partial<ApprovalRequest>));
  });
});
