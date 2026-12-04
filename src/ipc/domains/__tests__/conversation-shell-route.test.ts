import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { __resetSandboxRequestedAtBootForTest, setShellSandboxRequestedAtBoot } from "../../../permissions/sandbox-capability.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { registerPermissionsHandlers } from "../permissions.js";

const { handlers, ownerForSession, homeTrustPending } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  ownerForSession: vi.fn(),
  homeTrustPending: vi.fn(() => false),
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

const SESSION = "a0000000-0000-4000-8000-000000000001";
const OTHER = "a0000000-0000-4000-8000-000000000002";
const ORIGINAL_PLATFORM = process.platform;

beforeEach(() => {
  handlers.clear();
  setProcessPlatform("darwin");
  setShellSandboxRequestedAtBoot(true);
  vi.stubEnv("AVE_SANDBOX_ENABLED", undefined);
  homeTrustPending.mockReturnValue(false);
});
afterEach(() => {
  setProcessPlatform(ORIGINAL_PLATFORM);
  __resetSandboxRequestedAtBootForTest();
  vi.unstubAllEnvs();
});

function fixture() {
  const frame = { url: "file:///app/index.html" };
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send: vi.fn() });
  const window = { webContents: contents, isDestroyed: () => false };
  ownerForSession.mockImplementation(sessionId => sessionId === SESSION ? contents : null);
  let choice = "contained";
  const manager = {
    canSetConversationShellRoute: vi.fn(() => true),
    conversationShellRoute: () => choice,
    setConversationShellRoute: vi.fn((_sessionId: string, route: string) => { choice = route; }),
  };
  registerPermissionsHandlers({
    conversationLoop: { permissionManager: manager },
    getMainWindow: () => window,
  } as never);
  securitySettingsGestures.observe(contents as never);
  const event = { sender: contents, senderFrame: frame };
  const invoke = (channel: string, payload: unknown, sender = event) =>
    requiredFixture(handlers.get(channel))(sender, payload);
  const nativeClick = () => contents.emit("before-mouse-event", {}, { type: "mouseUp" });
  const request = { sessionId: SESSION, route: "host", intent: { inputOrigin: "user-keyboard", userActivation: true } };
  return { manager, event, contents, invoke, nativeClick, request };
}

describe("desktop conversation shell route IPC", () => {
  it("requires the registered frame, exact session, preload intent and one native gesture for either direction", () => {
    const f = fixture();
    const set = PERMISSIONS.setConversationShellRoute;
    expect(f.invoke(set, f.request)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.nativeClick();
    expect(f.invoke(set, { ...f.request, intent: undefined })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(f.invoke(set, { ...f.request, sessionId: OTHER })).toEqual({ ok: false, error: "session-changed" });
    expect(f.invoke(set, f.request, { ...f.event, senderFrame: { ...f.event.senderFrame } })).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(f.invoke(set, f.request, { ...f.event, senderFrame: { url: "https://guest.invalid" } })).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(f.invoke(set, f.request)).toMatchObject({ ok: true, status: { sessionId: SESSION, route: "host" } });
    expect(f.contents.send).toHaveBeenCalledWith(PERMISSIONS.conversationShellRouteChanged, { sessionId: SESSION, route: "host", availability: "available" });
    expect(f.invoke(PERMISSIONS.getConversationShellRoute, SESSION)).toMatchObject({ ok: true, status: { route: "host" } });
    const contained = { ...f.request, route: "contained" };
    expect(f.invoke(set, contained)).toEqual({ ok: false, error: "user-keyboard-required" });
    f.nativeClick();
    expect(f.invoke(set, contained)).toMatchObject({ ok: true, status: { route: "contained" } });
    expect(f.manager.setConversationShellRoute.mock.calls).toEqual([[SESSION, "host"], [SESSION, "contained"]]);
  });

  it("refuses Windows, boot-off, environment-forced, pending home trust and withheld sessions", () => {
    const f = fixture();
    const check = (availability: string, error: string) => {
      f.nativeClick();
      expect(f.invoke(PERMISSIONS.getConversationShellRoute, SESSION)).toMatchObject({ status: { availability } });
      expect(f.invoke(PERMISSIONS.setConversationShellRoute, f.request)).toEqual({ ok: false, error });
    };
    setProcessPlatform("win32");
    check("hidden", "conversation-shell-route-unavailable");
    setProcessPlatform("linux");
    setShellSandboxRequestedAtBoot(false);
    check("hidden", "conversation-shell-route-unavailable");
    setShellSandboxRequestedAtBoot(true);
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    check("environment-forced", "environment-forced");
    vi.stubEnv("AVE_SANDBOX_ENABLED", undefined);
    homeTrustPending.mockReturnValue(true);
    check("home-trust-pending", "home-trust-pending");
    homeTrustPending.mockReturnValue(false);
    f.manager.canSetConversationShellRoute.mockReturnValue(false);
    check("session-authority-withheld", "session-authority-withheld");
    expect(f.manager.setConversationShellRoute).not.toHaveBeenCalled();
  });
});
