import { surfaceForContents } from "../approval-surfaces.js";
import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { withoutTestApprovalCardPresenters } from "../../__tests__/vitest-approval-presentation.js";
import { approvalSurfaceResolver } from "../../boot/approval-surface.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, IPC_APPROVAL_SETTLED, isHostApprovalRejectedDecision, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { NO_APPROVER_MESSAGE } from "../../permissions/decision-pipeline.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { getMainWindow, getMainWindows, markMainWindowFocused, registerMainWindow, resetMainWindowsForTests, unregisterMainWindow } from "../app-state.js";


function mainWindow(id: number) {
  const state = { destroyed: false };
  const contents = Object.assign(new EventEmitter(), {
    id, isDestroyed: () => state.destroyed, send: vi.fn(),
  });
  const window = { id, webContents: contents, isDestroyed: () => state.destroyed } as unknown as BrowserWindow;
  const cards = () => contents.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_REQUEST).map(([, request]) => request as ApprovalRequest);
  const settled = () => contents.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_SETTLED).map(([, payload]) => payload.requestId as string);
  return { window, contents: contents as unknown as WebContents, state, cards, settled, listenerCount: () => contents.listenerCount("destroyed") };
}

function registeredOwner(contents: WebContents) {
  const surface = surfaceForContents(contents);
  if (!surface) throw new Error("Missing window registration");
  return surface;
}

const gates: ApprovalGate[] = [];
beforeEach(() => resetMainWindowsForTests());
afterEach(() => { for (const gate of gates.splice(0)) gate.disposeAll(); resetMainWindowsForTests(); });

function fixture() {
  const first = mainWindow(101);
  const second = mainWindow(102);
  registerMainWindow(first.window, "primary");
  registerMainWindow(second.window, "secondary");
  markMainWindowFocused(first.window);
  const gate = new ApprovalGate(approvalSurfaceResolver(), undefined, undefined);
  gates.push(gate);
  const request = { id: "panel-request", category: "tool", toolName: "panel_status", toolCategory: "write",
    source: "plugin", sourcePluginId: "sample-panel", args: {}, reason: "Panel request", createdAt: Date.now() } as const;
  const pending = gate.requestAndWait(request);
  const answer = (owner: WebContents) => {
    const card = first.cards()[0];
    const surface = surfaceForContents(owner);
    if (!surface) return null;
    return gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, surface);
  };
  return { first, second, gate, pending, request, answer };
}

describe("main-window lifecycle for unattributed approvals", () => {
  it("refuses an unresponsive registered recipient and delivers the next request after recovery", async () => {
    const { window, contents, cards } = mainWindow(101);
    registerMainWindow(window, "primary");
    const gate = new ApprovalGate(approvalSurfaceResolver());
    gates.push(gate);
    const request = { id: "panel-request", category: "tool", toolName: "panel_status", toolCategory: "write",
      source: "plugin", sourcePluginId: "sample-panel", args: {}, reason: "Panel request", createdAt: Date.now() } as const;

    contents.emit("unresponsive");
    const blocked = gate.requestAndWait(request);
    expect(gate.pendingCount).toBe(0);
    expect(cards()).toEqual([]);
    expect(isHostApprovalRejectedDecision(await blocked)).toBe(true);
    await expect(blocked).resolves.toMatchObject({ choice: "deny-once", reasonCode: "approval-recipient-unresponsive" });

    contents.emit("responsive");
    const pending = gate.requestAndWait(request);
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, registeredOwner(contents));
    await expect(pending).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("keeps the receiving window authorized after focus changes and rejects other senders", async () => {
    const h = fixture();
    markMainWindowFocused(h.second.window);
    expect(h.second.cards()).toHaveLength(0);
    expect(h.gate.listPendingRendererRequests(registeredOwner(h.second.contents))).toEqual([]);
    expect(h.gate.listPendingRendererRequests(registeredOwner(h.first.contents))).toHaveLength(1);
    expect(h.answer(h.second.contents)).toBeNull();
    expect(h.answer(mainWindow(103).contents)).toBeNull();
    expect(h.gate.pendingCount).toBe(1);
    expect(h.answer(h.first.contents)?.choice).toBe("allow-once");
    expect(await h.pending).toMatchObject({ choice: "allow-once" });
    expect(h.first.listenerCount()).toBe(1);
  });

  it("re-sends to the next main window on unregister without requiring a pending-list refresh", async () => {
    const h = fixture();
    markMainWindowFocused(h.second.window);
    unregisterMainWindow(h.first.window);
    expect(h.first.settled()).toEqual(["panel-request"]);
    expect(h.second.cards()).toEqual(h.first.cards());
    expect(h.answer(h.first.contents)).toBeNull();
    expect(h.answer(h.second.contents)?.choice).toBe("allow-once");
    expect(await h.pending).toMatchObject({ choice: "allow-once" });
    expect(h.second.settled()).toEqual(["panel-request"]);
    expect(h.first.listenerCount()).toBe(0);
    expect(h.second.listenerCount()).toBe(1);
  });

  it("hands off once when destruction is followed by window unregistration", async () => {
    const h = fixture();
    markMainWindowFocused(h.second.window);
    h.first.state.destroyed = true;
    h.first.contents.emit("destroyed");
    unregisterMainWindow(h.first.window);
    await Promise.resolve();
    expect(h.second.cards()).toHaveLength(1);
    expect(h.answer(h.second.contents)?.choice).toBe("allow-once");
    await h.pending;
  });

  it("refuses a pending approval at handoff to an unresponsive successor", async () => {
    const h = fixture();
    expect(h.first.cards()).toHaveLength(1);
    markMainWindowFocused(h.second.window);
    h.second.contents.emit("unresponsive");
    unregisterMainWindow(h.first.window);

    expect(h.gate.pendingCount).toBe(0);
    expect(h.second.contents.send).not.toHaveBeenCalled();
    expect(h.answer(h.second.contents)).toBeNull();
    const result = await h.pending;
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(result).toMatchObject({ choice: "deny-once", reasonCode: "approval-recipient-unresponsive" });

    h.second.contents.emit("responsive");
    const pending = h.gate.requestAndWait({ ...h.request, id: "panel-recovery" });
    expect(h.second.cards()).toHaveLength(1);
    const card = h.second.cards()[0];
    h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, registeredOwner(h.second.contents));
    await expect(pending).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("denies a pending approval when an unattended handoff cannot present the card", async () => {
    const h = fixture();
    expect(h.first.cards()).toHaveLength(1);
    markMainWindowFocused(h.second.window);
    turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () => unregisterMainWindow(h.first.window));
    expect(h.gate.pendingCount).toBe(0);
    const result = await h.pending;
    expect(result).toMatchObject({ choice: "deny-once", reasonCode: "unattended-approval-denied" });
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(h.second.cards()).toEqual([]);
  });

  it("audits an unattended handoff when the card presenter is uninstalled", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const h = fixture();
    expect(h.first.cards()).toHaveLength(1);
    markMainWindowFocused(h.second.window);
    await withoutTestApprovalCardPresenters(async () => {
      turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () => unregisterMainWindow(h.first.window));
      expect(capture.events).toContainEqual(expect.objectContaining({
        event: "approval_response_refused", requestId: "panel-request", reasonCode: "unattended-approval-denied",
      }));
      expect(capture.events.some(({ event }) => event === "approval_send_failed")).toBe(false);
      await expect(h.pending).resolves.toMatchObject({ choice: "deny-once", reasonCode: "unattended-approval-denied" });
      expect(h.gate.pendingCount).toBe(0);
      expect(h.second.cards()).toEqual([]);
    });
  });

  it("hands off a destroyed recipient even before an explicit unregister callback", async () => {
    const h = fixture();
    markMainWindowFocused(h.second.window);
    h.first.state.destroyed = true;
    h.first.contents.emit("destroyed");
    await Promise.resolve();
    expect(h.second.cards()).toHaveLength(1);
    expect(h.answer(h.second.contents)?.choice).toBe("allow-once");
    await h.pending;
  });

  it("hands off the focused bound owner before the window closed callback", async () => {
    const h = fixture();
    expect(getMainWindow()).toBe(h.first.window);
    expect(h.first.cards()).toHaveLength(1);
    h.first.contents.isDestroyed = () => true;
    h.first.contents.emit("destroyed");
    await Promise.resolve();
    expect(getMainWindow()).toBe(h.second.window);
    expect(getMainWindows()).toEqual([h.second.window]);
    expect(h.second.cards()).toEqual(h.first.cards());
    expect(h.answer(h.first.contents)).toBeNull();
    expect(h.answer(h.second.contents)?.choice).toBe("allow-once");
    await expect(h.pending).resolves.toMatchObject({ choice: "allow-once" });
    unregisterMainWindow(h.first.window);
    expect(h.second.cards()).toHaveLength(1);
  });

  it("denies immediately with no-approver feedback when all main windows close", async () => {
    const h = fixture();
    unregisterMainWindow(h.first.window);
    unregisterMainWindow(h.second.window);
    const result = await h.pending;
    expect(result).toMatchObject({ choice: "deny-once", rememberPattern: NO_APPROVER_MESSAGE });
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(h.gate.pendingCount).toBe(0);
    expect(h.answer(h.second.contents)).toBeNull();
  });

  it("denies if the successor cannot receive the card", async () => {
    const h = fixture();
    vi.spyOn(h.second.contents, "send").mockImplementation(() => { throw new Error("Window unavailable"); });
    unregisterMainWindow(h.first.window);
    expect(await h.pending).toMatchObject({ choice: "deny-once", rememberPattern: NO_APPROVER_MESSAGE });
    expect(h.gate.pendingCount).toBe(0);
  });
});

describe("approval lifecycle replay", () => {
  it("keeps focus, hand-off, refusal and recovery verdicts in order", async () => {
    const h = fixture();
    const trace: unknown[] = [];
    markMainWindowFocused(h.second.window);
    trace.push(h.answer(h.second.contents), h.second.cards().length);
    h.first.state.destroyed = true;
    h.first.contents.emit("destroyed");
    trace.push(h.second.cards().length, h.answer(h.first.contents));
    h.answer(h.second.contents);
    trace.push((await h.pending).choice);
    h.second.contents.emit("unresponsive");
    trace.push((await h.gate.requestAndWait({ ...h.request, id: "hung" })).reasonCode);
    h.second.contents.emit("responsive");
    const last = h.gate.requestAndWait({ ...h.request, id: "recovered" });
    trace.push(h.second.cards().map(card => card.id));
    h.second.state.destroyed = true;
    h.second.contents.emit("destroyed");
    trace.push((await last).choice, h.gate.pendingCount);
    expect(trace).toEqual([null, 0, 1, null, "allow-once", "approval-recipient-unresponsive",
      ["panel-request", "recovered"], "deny-once", 0]);
  });

  it("denies a destroyed surface without a successor", async () => {
    const h = fixture();
    unregisterMainWindow(h.second.window);
    h.first.state.destroyed = true;
    h.first.contents.emit("destroyed");
    await expect(h.pending).resolves.toMatchObject({ choice: "deny-once", rememberPattern: NO_APPROVER_MESSAGE });
  });

  it("revokes an unattributed card bound directly to a destroyed surface", async () => {
    const owner = mainWindow(103);
    registerMainWindow(owner.window, "primary");
    const gate = new ApprovalGate(registeredOwner(owner.contents));
    gates.push(gate);
    const pending = gate.requestAndWait({ id: "direct", category: "tool", toolName: "panel_status",
      toolCategory: "write", source: "plugin", sourcePluginId: "sample-panel", args: {}, reason: "Panel request", createdAt: Date.now() });
    expect(owner.cards()).toHaveLength(1);
    owner.state.destroyed = true;
    owner.contents.emit("destroyed");
    expect(gate.pendingCount).toBe(0);
    await expect(pending).resolves.toMatchObject({ choice: "deny-once", rememberPattern: NO_APPROVER_MESSAGE });
  });

  it("does not accept a signed answer from an unregistered sender with the owner's id", async () => {
    const h = fixture();
    expect(h.answer(mainWindow(h.first.window.id).contents)).toBeNull();
    expect(h.gate.pendingCount).toBe(1);
    h.answer(h.first.contents);
    await expect(h.pending).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("denies headless requests even when a different gate has a desktop", async () => {
    const h = fixture();
    const gate = new ApprovalGate(null);
    await expect(gate.requestAndWait({ ...h.request, id: "no-desktop" })).resolves.toMatchObject({ choice: "deny-once" });
    expect(gate.pendingCount).toBe(0);
    expect(h.first.cards()).toHaveLength(1);
  });

  it("ignores late events from a closed window when its id is reused", async () => {
    const h = fixture();
    const { updateApprovalSurface } = await import("../../permissions/approval-surface-registry.js");
    const stale = structuredClone(registeredOwner(h.first.contents));
    unregisterMainWindow(h.first.window);
    h.answer(h.second.contents);
    await h.pending;
    const replacement = mainWindow(h.first.window.id);
    registerMainWindow(replacement.window, "primary");
    const current = registeredOwner(replacement.contents);
    expect(current.surfaceId).toBe(stale.surfaceId);
    expect(current.generation).not.toBe(stale.generation);
    updateApprovalSurface({ kind: "surface/unresponsive", surface: stale });
    updateApprovalSurface({ kind: "surface/detached", surface: stale });
    const pending = h.gate.requestAndWait({ ...h.request, id: "replacement" });
    const card = replacement.cards()[0];
    const answer = { requestId: card.id, choice: "allow-once" as const, nonce: card.nonce, hmac: card.hmac };
    expect(await h.gate.resolveWithFreshIdentity(card.id, answer, { frame: "main", surface: stale })).toBeNull();
    await h.gate.resolveWithFreshIdentity(card.id, answer, { frame: "main", surface: current });
    await expect(pending).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("checks cloned surface references and rejects a retired generation through the approval port", async () => {
    const h = fixture();
    const surface = registeredOwner(h.first.contents);
    expect(structuredClone(surface)).toEqual({ surfaceId: expect.any(String), generation: expect.any(Number) });
    const card = h.first.cards()[0];
    const decision = { requestId: card.id, choice: "allow-once" as const, nonce: card.nonce, hmac: card.hmac };
    const port: import("../../permissions/approval-gate.js").ApprovalPort = h.gate;
    const answer = (generation: number) => port.resolveWithFreshIdentity(card.id, decision, {
      frame: "main", surface: { ...surface, generation },
    });
    expect(h.gate.listPendingRendererRequests(structuredClone(surface))).toHaveLength(1);
    expect(await answer(surface.generation - 1)).toBeNull();
    expect((await answer(surface.generation))?.choice).toBe("allow-once");
    await h.pending;
    expect(h.first.settled()).toEqual(["panel-request"]);
  });
});
