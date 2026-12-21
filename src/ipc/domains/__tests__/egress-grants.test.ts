import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { foreignFrameEvent, hostFrameEvent, sentApprovalCards } from "../../../__tests__/test-helpers.js";
import { ApprovalGate, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import { createEgressAskRuntimeCallback } from "../../../permissions/egress-runtime.js";
import { openEgressInvocation } from "../../../permissions/egress-invocations.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";

const revokeWindowsExtensionTrust = vi.hoisted(() => vi.fn());
vi.mock("../../../permissions/windows-extension-launch.js", () => ({ revokeWindowsExtensionTrust }));

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({ ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) } }));

const { registerPermissionsHandlers } = await import("../permissions.js");
const originalPlatform = process.platform;
afterEach(() => { vi.unstubAllEnvs(); setProcessPlatform(originalPlatform); });

describe("domain grant management boundary", () => {
  it("revokes Windows trust only from an authorized keyboard action", async () => {
    setProcessPlatform("win32");
    revokeWindowsExtensionTrust.mockClear();
    registerPermissionsHandlers({} as never);
    const revoke = handlers.get(PERMISSIONS.windowsExtensionTrustRevoke);
    expect(revoke).toBeTypeOf("function");
    const intent = { inputOrigin: "user-keyboard", userActivation: true };
    expect(await revoke?.(foreignFrameEvent("ave-mcp-app://s-66697874757265/proxy.html?t=fixture"), { intent }))
      .toMatchObject({ error: "unauthorized-frame" });
    expect(await revoke?.(hostFrameEvent(), {})).toMatchObject({ error: "user-keyboard-required" });
    expect(revokeWindowsExtensionTrust).not.toHaveBeenCalled();
    expect(await revoke?.(hostFrameEvent(), { intent })).toEqual({ ok: true });
    expect(revokeWindowsExtensionTrust).toHaveBeenCalledOnce();
  });
  it("lists a dock-approved Always grant, revokes it through the guarded handler, and asks again", async ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), "ave-domain-ipc-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("AVE_HOME", home);
    setProcessPlatform("linux");
    const wc = { send: vi.fn(), isDestroyed: () => false };
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const gate = new ApprovalGate(testSurface(wc), undefined, 5_000);
    const permissionManager = new PermissionManager(join(home, "permissions.json"));
    permissionManager.setMode("strict");
    registerPermissionsHandlers({ conversationLoop: { permissionManager }, approvalGate: gate, settingsService: { get: () => undefined } } as never);
    const ask = createEgressAskRuntimeCallback({ approvalGate: gate, permissionManager, shellAskEnabled: () => true });
    const owner = { kind: "shell" as const, toolName: "bash" as const, toolUseId: undefined, context: { sessionId: "domain-session", workspaceRoot: home, approvalSurface: "interactive" as const } };
    const first = openEgressInvocation(owner);
    const second = openEgressInvocation(owner);
    const destination = { host: "downloads.example.com", port: 443 };
    const call = (channel: string, payload?: unknown, event = hostFrameEvent()) => handlers.get(channel)!(event, payload);
    try {
      const pending = ask(destination, { attributionKey: first.token, identity: "listener", phase: "name" });
      await vi.waitFor(() => expect(sentApprovalCards(wc)).toHaveLength(1));
      const card = sentApprovalCards<ApprovalRequest>(wc)[0]!;
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", egressScope: "always", nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
      expect(await pending).toBe(true);
      expect(await ask(destination, { attributionKey: first.token, identity: "listener", phase: "resolved", addresses: ["93.184.215.14"], resolution: "pinned" })).toBe(true);
      const target = { scope: "always", origin: "shell", ...destination, network: "public" };
      expect(await call(PERMISSIONS.egressGrantsList)).toEqual({ ok: true, grants: [expect.objectContaining(target)] });
      expect(await call(PERMISSIONS.egressGrantsList, undefined, foreignFrameEvent("ave-mcp-app://s-66697874757265/proxy.html?t=fixture"))).toMatchObject({ error: "unauthorized-frame" });
      expect(await call(PERMISSIONS.egressGrantRevoke, target)).toMatchObject({ error: "user-keyboard-required" });
      const intent = { inputOrigin: "user-keyboard", userActivation: true };
      expect(await call(PERMISSIONS.egressGrantRevoke, { ...target, intent }, foreignFrameEvent("ave-mcp-app://s-66697874757265/proxy.html?t=fixture"))).toMatchObject({ error: "unauthorized-frame" });
      for (const override of [{ host: "Downloads.example.com" }, { port: 0 }, { port: 65536 }, { network: "reserved" }, { scope: "once" }, { origin: "worker" }]) {
        expect(await call(PERMISSIONS.egressGrantRevoke, { ...target, ...override, intent })).toMatchObject({ ok: false });
      }
      expect(await call(PERMISSIONS.egressGrantRevoke, { ...target, intent: { inputOrigin: "user-keyboard", userActivation: true } })).toEqual({ ok: true });
      expect(await call(PERMISSIONS.egressGrantsList)).toEqual({ ok: true, grants: [] });
      const afterRevoke = ask(destination, { attributionKey: second.token, identity: "listener", phase: "name" });
      await vi.waitFor(() => expect(sentApprovalCards(wc)).toHaveLength(2));
      const next = sentApprovalCards<ApprovalRequest>(wc)[1]!;
      gate.resolveFromDesktopRenderer(next.id, { requestId: next.id, choice: "deny-once", nonce: next.nonce, hmac: next.hmac }, testSurface(wc));
      expect(await afterRevoke).toEqual({ allow: false, reason: "denied by the user" });
      expect(capture.events).toContainEqual(expect.objectContaining({ event: "egress_grant_revoked", scope: "always", removed: true }));
    } finally {
      first.release();
      second.release();
    }
    expect(capture.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "sandbox_egress_decision", decision: "allow", scope: "always" }),
      expect.objectContaining({ event: "sandbox_egress_decision", decision: "deny" }),
    ]));
    expect(JSON.stringify(capture.events)).not.toContain(destination.host);
  });
});
