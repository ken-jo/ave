import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { __resetSandboxRequestedAtBootForTest, setShellSandboxRequestedAtBoot } from "../../../permissions/sandbox-capability.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { registerPermissionsHandlers } from "../permissions.js";
import { remoteConnectionFixture } from "../../../__tests__/support/remote-connection.js";
import { attachApprovalSurface } from "../../../main/approval-surfaces.js";
import { notePressFromAfar } from "../../../main/remote-press.js";
import type { RemoteControllerAuthority } from "../../../shared/chat-origin.js";
import { withholdSessionAuthorityFor } from "../../../shared/turn-extension-policy.js";

const { handlers, ownerForSession, homeTrustPending, brokerActive } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  ownerForSession: vi.fn(),
  homeTrustPending: vi.fn(() => false),
  brokerActive: vi.fn(() => false),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
  session: {},
}));
vi.mock("../../../main/app-state.js", async original => ({
  ...await original<typeof import("../../../main/app-state.js")>(),
  findSessionMainWindowContents: ownerForSession,
}));
vi.mock("../../../shared/ave-home-trust.js", async original => ({
  ...await original<typeof import("../../../shared/ave-home-trust.js")>(),
  isAveHomeTrustPendingAtBoot: homeTrustPending,
}));

vi.mock("../../../workload/runtime.js", async original => ({
  ...await original<typeof import("../../../workload/runtime.js")>(),
  isWorkloadBrokerActive: brokerActive,
}));

const SESSION = "a0000000-0000-4000-8000-000000000001";
const OTHER = "a0000000-0000-4000-8000-000000000002";
const ORIGINAL_PLATFORM = process.platform;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ave-conversation-route-ipc-"));
  brokerActive.mockReturnValue(false);
  handlers.clear();
  setProcessPlatform("darwin");
  setShellSandboxRequestedAtBoot(true);
  vi.stubEnv("AVE_SANDBOX_ENABLED", undefined);
  homeTrustPending.mockReturnValue(false);
});
const remoteWindows: ReturnType<typeof attachApprovalSurface>[] = [];
afterEach(async () => {
  for (const window of remoteWindows.splice(0)) window.detach();
  await cleanupTmpDir(root);
  setProcessPlatform(ORIGINAL_PLATFORM);
  __resetSandboxRequestedAtBootForTest();
  vi.unstubAllEnvs();
});

function fixture(connection?: RemoteControllerAuthority, manager = new PermissionManager(join(root, "permissions.json"))) {
  const frame = { url: "file:///app/index.html" };
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send: vi.fn() });
  const window = { webContents: contents, isDestroyed: () => false };
  ownerForSession.mockImplementation(sessionId => sessionId === SESSION ? contents : null);
  const setRoute = vi.spyOn(manager, "setConversationShellRoute");
  registerPermissionsHandlers({
    conversationLoop: { permissionManager: manager },
    getMainWindow: () => window,
  } as never);
  if (connection) remoteWindows.push(attachApprovalSurface(contents as never, 900 + remoteWindows.length, { connection }));
  else testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  const event = { sender: contents, senderFrame: frame };
  const invoke = (channel: string, payload: unknown, sender = event) =>
    requiredFixture(handlers.get(channel))(sender, payload);
  const nativeClick = () => contents.emit("before-mouse-event", {}, { type: "mouseUp" });
  const request = { sessionId: SESSION, route: "host", intent: { inputOrigin: "user-keyboard", userActivation: true } };
  return { manager, setRoute, event, contents, invoke, nativeClick, request };
}

describe("the switch on the person's own other computer", () => {
  const set = PERMISSIONS.setConversationShellRoute;
  const afar = () => {
    const connection = remoteConnectionFixture();
    const f = fixture(connection.authority);
    return { ...f, authority: connection.authority, pairing: connection.pairing, press: (channel: string = set) => notePressFromAfar(f.contents as never, channel) };
  };

  it("takes the press that computer vouched for, once for each change", async () => {
    const f = afar();
    f.press();
    expect(await f.invoke(set, f.request)).toMatchObject({ ok: true, status: { route: "host", availability: "available" } });
    const contained = { ...f.request, route: "contained" };
    expect(await f.invoke(set, contained)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.press();
    expect(await f.invoke(set, contained)).toMatchObject({ ok: true, status: { route: "contained" } });
    expect(f.manager.conversationShellRoute(SESSION)).toBe("contained");
  });

  it("refuses without a press, with one for another call, and for a conversation its window does not show", async () => {
    const f = afar();
    expect(await f.invoke(set, f.request)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.press(PERMISSIONS.updateSecuritySettings);
    expect(await f.invoke(set, f.request)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.press();
    expect(await f.invoke(set, { ...f.request, sessionId: OTHER })).toEqual({ ok: false, error: "session-changed" });
    expect(f.setRoute).not.toHaveBeenCalled();
  });

  it("refuses in a schedule's run and where the environment requires isolation", async () => {
    const f = afar();
    const release = withholdSessionAuthorityFor(SESSION);
    f.press();
    expect(await f.invoke(set, f.request)).toEqual({ ok: false, error: "session-authority-withheld" });
    release();
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    f.press();
    expect(await f.invoke(set, f.request)).toEqual({ ok: false, error: "environment-forced" });
    expect(f.setRoute).not.toHaveBeenCalled();
  });

  it("is isolated again when the pairing ends, also for a command that was being prepared", async () => {
    const f = afar();
    f.press();
    await f.invoke(set, f.request);
    const prepared = f.manager.selectConversationShellRoute(SESSION);
    expect([f.manager.conversationShellRoute(SESSION), f.manager.conversationShellRoute(OTHER), prepared.isCurrent()]).toEqual(["host", "contained", true]);
    f.pairing.current = false;
    expect([f.manager.conversationShellRoute(SESSION), prepared.isCurrent()]).toEqual(["contained", false]);
  });

  it("shows each window what holds for its own turns", async () => {
    const f = afar();
    f.press();
    await f.invoke(set, f.request);
    const routeIn = async (connection?: RemoteControllerAuthority) => {
      const answer = await fixture(connection, f.manager).invoke(PERMISSIONS.getConversationShellRoute, SESSION);
      return (answer as { status: { route: string } }).status.route;
    };
    expect(await routeIn(f.authority)).toBe("host");
    expect(await routeIn()).toBe("host");
    expect(await routeIn(remoteConnectionFixture({ share: "another" }).authority)).toBe("contained");
  });

  it("leaves what was turned off at this computer alone when the pairing ends, and this computer turns on what was turned off from there", async () => {
    const f = afar();
    f.manager.setConversationShellRoute(SESSION, "host");
    f.pairing.current = false;
    expect(f.manager.conversationShellRoute(SESSION)).toBe("host");
    f.manager.setConversationShellRoute(SESSION, "contained");
    f.pairing.current = true;
    f.press();
    await f.invoke(set, f.request);
    const running = f.manager.selectConversationShellRoute(SESSION);
    f.manager.setConversationShellRoute(SESSION, "contained");
    expect([f.manager.conversationShellRoute(SESSION), running.invalidated.aborted]).toEqual(["contained", true]);
  });
});

describe("desktop conversation shell route IPC", () => {
  it("requires the registered frame, exact session, preload intent and one native gesture for either direction", async () => {
    const f = fixture();
    const set = PERMISSIONS.setConversationShellRoute;
    expect(await f.invoke(set, f.request)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.nativeClick();
    expect(await f.invoke(set, { ...f.request, intent: undefined })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await f.invoke(set, { ...f.request, sessionId: OTHER })).toEqual({ ok: false, error: "session-changed" });
    expect(await f.invoke(set, f.request, { ...f.event, senderFrame: { ...f.event.senderFrame } })).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(await f.invoke(set, f.request, { ...f.event, senderFrame: { url: "https://guest.invalid" } })).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(await f.invoke(set, f.request)).toMatchObject({ ok: true, status: { sessionId: SESSION, route: "host" } });
    expect(f.contents.send).toHaveBeenCalledWith(PERMISSIONS.conversationShellRouteChanged, { sessionId: SESSION, route: "host", availability: "available" });
    expect(await f.invoke(PERMISSIONS.getConversationShellRoute, SESSION)).toMatchObject({ ok: true, status: { route: "host" } });
    const contained = { ...f.request, route: "contained" };
    expect(await f.invoke(set, contained)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.nativeClick();
    expect(await f.invoke(set, contained)).toMatchObject({ ok: true, status: { route: "contained" } });
    expect(f.setRoute.mock.calls).toEqual([[SESSION, "host", undefined], [SESSION, "contained", undefined]]);
  });

  it("reports the exclusive broker and refuses the host route on the desktop", async () => {
    const f = fixture();
    f.manager.setConversationShellRoute(SESSION, "host");
    brokerActive.mockReturnValue(true);
    f.setRoute.mockClear();
    setShellSandboxRequestedAtBoot(false);
    f.nativeClick();
    expect(await f.invoke(PERMISSIONS.getConversationShellRoute, SESSION)).toEqual({
      ok: true, status: { sessionId: SESSION, route: "contained", availability: "workload-broker-active" },
    });
    expect(await f.invoke(PERMISSIONS.setConversationShellRoute, f.request)).toEqual({ ok: false, error: "workload-broker-active" });
    expect(f.setRoute).not.toHaveBeenCalled();
    expect(f.contents.send.mock.calls.some(([channel]) => channel === PERMISSIONS.conversationShellRouteChanged)).toBe(false);
  });

  it("refuses Windows, boot-off, environment-forced, pending home trust and withheld sessions", async () => {
    const f = fixture();
    const check = async (availability: string, error: string) => {
      f.nativeClick();
      expect(await f.invoke(PERMISSIONS.getConversationShellRoute, SESSION)).toMatchObject({ status: { availability } });
      expect(await f.invoke(PERMISSIONS.setConversationShellRoute, f.request)).toEqual({ ok: false, error });
    };
    setProcessPlatform("win32");
    await check("hidden", "conversation-shell-route-unavailable");
    setProcessPlatform("linux");
    setShellSandboxRequestedAtBoot(false);
    await check("hidden", "conversation-shell-route-unavailable");
    setShellSandboxRequestedAtBoot(true);
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    await check("environment-forced", "environment-forced");
    vi.stubEnv("AVE_SANDBOX_ENABLED", undefined);
    homeTrustPending.mockReturnValue(true);
    await check("home-trust-pending", "home-trust-pending");
    homeTrustPending.mockReturnValue(false);
    vi.spyOn(f.manager, "conversationShellRouteBlocker").mockReturnValue("session-authority-withheld");
    await check("session-authority-withheld", "session-authority-withheld");
    expect(f.setRoute).not.toHaveBeenCalled();
  });
});
