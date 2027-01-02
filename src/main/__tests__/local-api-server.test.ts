import { testSurface } from "../../__tests__/support/approval-surface.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
// AVE_HOME points at a temporary directory; every real loopback listener is closed after each test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { createHash } from "node:crypto";
import * as windows from "../windows-paths/query-core.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  isLocalApiEnabled,
  isA2ALoopbackEnabled,
  maybeStartLocalApiServer,
  resetLocalApiServerForTests,
  resolveLoopbackRouteFamilies,
  stopLocalApiServer,
  buildExternalMutationApprover,
  appCommandCardRequest,
  LOCAL_API_INFO_FILE,
  type A2ARouterRuntime,
  type LocalApiServerInfoFile,
  LOCAL_API_FEATURE,
} from "../local-api-server.js";
import { makeDeepProxy } from "../../__tests__/support/deep-proxy.js";
import type { AppServices } from "../../boot.js";
import type { AppCommandCard } from "../../api/app-command-cards.js";
import type { AppCommandCaller } from "../../contract/app-commands.js";
import type { SettingsService } from "../../data/settings-store.js";
import type { FeatureFlags, SystemSettings } from "../../data/settings-store.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import type { A2AHttpRouter } from "../../api/a2a-router.js";
import { PERMISSIONS, EXTERNAL_MUTATION_DENIED } from "../../contract/app-contract.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { getLocale, setLocale } from "../../i18n/index.js";

// Minimal SettingsService stub for the independently snapshotted route gates.
function stubSettings(
  system: Partial<SystemSettings>,
  features: Partial<FeatureFlags> = {},
): SettingsService {
  const resolved: SystemSettings = {
    closeBehavior: "hide-to-tray",
    localApiServer: false,
    ...system,
  };
  return {
    get: (key: string) => {
      if (key === "system") return { ...resolved };
      if (key === "features") return { ...features };
      return undefined;
    },
  } as unknown as SettingsService;
}

const permissionEvents = trackPermissionEvents();

const SERVICE_KEYS: readonly string[] = [
  "settingsService",
  "conversationLoop",
  "memoryManager",
  "pluginRuntime",
  "pluginMarketplace",
];

// Stub the full service surface while keeping settings and smoke-dispatch permissions concrete.
function makeServices(
  system: Partial<SystemSettings>,
  getMode = "plan",
  approvalGate?: Pick<ApprovalGate, "requestAndWait">,
  features: Partial<FeatureFlags> = {},
): AppServices {
  const base = makeDeepProxy(SERVICE_KEYS) as Record<string, unknown>;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "settingsService") return stubSettings(system, features);
      if (prop === "conversationLoop") {
        return {
          getSessionId: () => "test-session-id",
          permissionManager: { getMode: () => getMode },
        };
      }
      // When a test supplies a stub ApprovalGate, expose it so the wired external-mutation approver drives it. Otherwise fall through to the deep-proxy (the
      // approver still builds, but no mutation test exercises it).
      if (prop === "approvalGate" && approvalGate) return approvalGate;
      return Reflect.get(target, prop);
    },
    ownKeys() {
      return [...SERVICE_KEYS];
    },
    getOwnPropertyDescriptor() {
      return { enumerable: true, configurable: true, writable: true };
    },
  }) as unknown as AppServices;
}

const START_ARGS = {
  getMainWindow: () => null,
  getAppWindows: () => [],
  log: () => {},
};

const TEST_AGENT_CARD_PATH = "/a2a/test/.well-known/agent-card.json";

function stubA2ARouter(): A2AHttpRouter {
  return {
    handlerIds: ["test"],
    isPublicAgentCardRequest: (path, method) =>
      path === TEST_AGENT_CARD_PATH && method === "GET",
    tryHandle: async (_req, res, path, method) => {
      if (path !== TEST_AGENT_CARD_PATH || method !== "GET") return false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "Test A2A handler" }));
      return true;
    },
  };
}

function readInfo(home: string): LocalApiServerInfoFile {
  const path = join(home, "local-api", LOCAL_API_INFO_FILE);
  return JSON.parse(readFileSync(path, "utf-8")) as LocalApiServerInfoFile;
}

describe("local-api-server", () => {
  useConfigurationOwner();
  let prevAveHome: string | undefined;
  let prevEnvFlag: string | undefined;
  let prevA2AEnvFlag: string | undefined;
  let home: string;

  beforeEach(() => {
    prevAveHome = process.env.AVE_HOME;
    prevEnvFlag = process.env.AVE_LOCAL_API;
    prevA2AEnvFlag = process.env.AVE_A2A;
    delete process.env.AVE_LOCAL_API;
    delete process.env.AVE_A2A;
    home = mkdtempSync(join(tmpdir(), "ave-local-api-"));
    process.env.AVE_HOME = home;
  });

  afterEach(async () => {
    // Always stop so a started server never leaks past a test.
    await stopLocalApiServer();
    resetLocalApiServerForTests();
    if (prevAveHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = prevAveHome;
    if (prevEnvFlag === undefined) delete process.env.AVE_LOCAL_API;
    else process.env.AVE_LOCAL_API = prevEnvFlag;
    if (prevA2AEnvFlag === undefined) delete process.env.AVE_A2A;
    else process.env.AVE_A2A = prevA2AEnvFlag;
    await cleanupTmpDir(home);
  });

  describe("gate", () => {
    it.runIf(process.platform === "win32").each(["before bind", "after bind"] as const)(
      "withholds live discovery when the home restamps %s",
      async (when) => {
        const fixture = bootWindowsHomeDriftFixture(home);
        const listen = vi.spyOn(Server.prototype, "listen");
        let listeningPort: number | undefined;
        try {
          if (when === "before bind") fixture.restamp();
          await expect(maybeStartLocalApiServer({
            services: makeServices({ localApiServer: true }),
            ...START_ARGS,
            log: (message) => {
              const match = /http server listening on 127\.0\.0\.1:(\d+)/u.exec(message);
              if (match) {
                listeningPort = Number(match[1]);
                if (when === "after bind") fixture.restamp();
              }
            },
          })).rejects.toMatchObject({ reason: "permissions" });
          expect(listen).toHaveBeenCalledTimes(when === "before bind" ? 0 : 1);
          expect(existsSync(join(fixture.home, "local-api"))).toBe(false);
          if (when === "after bind") {
            expect(listeningPort).toBeGreaterThan(0);
            await expect(fetch(`http://127.0.0.1:${listeningPort}/v1/health`)).rejects.toThrow();
          }
        } finally {
          listen.mockRestore();
          await stopLocalApiServer();
          fixture.close();
        }
      },
    );

    it("isLocalApiEnabled is false by default", () => {
      expect(isLocalApiEnabled(stubSettings({}), {})).toBe(false);
    });

    it("isLocalApiEnabled true when the setting is on", () => {
      expect(isLocalApiEnabled(stubSettings({ localApiServer: true }), {})).toBe(true);
    });

    it("isLocalApiEnabled true when AVE_LOCAL_API=1", () => {
      expect(isLocalApiEnabled(stubSettings({}), { AVE_LOCAL_API: "1" })).toBe(true);
    });

    it("keeps A2A independently off unless its setting or exact env opt-in is enabled", () => {
      expect(isA2ALoopbackEnabled(stubSettings({}, {}), {})).toBe(false);
      expect(isA2ALoopbackEnabled(stubSettings({}, { a2aLoopbackServer: true }), {})).toBe(true);
      expect(isA2ALoopbackEnabled(stubSettings({}, {}), { AVE_A2A: "1" })).toBe(true);
      expect(isA2ALoopbackEnabled(stubSettings({}, {}), { AVE_A2A: "true" })).toBe(false);
    });

    it("resolves the two route-family gates independently", () => {
      expect(resolveLoopbackRouteFamilies(stubSettings({ localApiServer: true }, {}), {}))
        .toEqual({ localApi: true, a2a: false });
      expect(resolveLoopbackRouteFamilies(stubSettings({}, { a2aLoopbackServer: true }), {}))
        .toEqual({ localApi: false, a2a: true });
      expect(resolveLoopbackRouteFamilies(stubSettings({}, {}), {
        AVE_LOCAL_API: "1",
        AVE_A2A: "1",
      })).toEqual({ localApi: true, a2a: true });
    });

    it("default-off: maybeStart returns null and writes NO discovery file", async () => {
      const result = await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      expect(result).toBeNull();
      expect(existsSync(join(home, "local-api", LOCAL_API_INFO_FILE))).toBe(false);
      expect(existsSync(join(home, "local-api"))).toBe(false);
    });

    it("treats listener stop as terminal for the current process boot", async () => {
      const factory = vi.fn(() => stubA2ARouter());
      await expect(maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: factory,
        ...START_ARGS,
      })).resolves.toBeNull();

      await stopLocalApiServer();

      process.env.AVE_A2A = "1";
      await expect(maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: factory,
        ...START_ARGS,
      })).resolves.toBeNull();
      expect(factory).not.toHaveBeenCalled();
    });
  });

  describe("independent route-family lifecycle", () => {
    it("single-flights concurrent starts onto exactly one listener", async () => {
      process.env.AVE_A2A = "1";
      const factory = vi.fn(() => stubA2ARouter());
      const input = {
        services: makeServices({}),
        createA2ARouter: factory,
        ...START_ARGS,
      };

      const [first, second] = await Promise.all([
        maybeStartLocalApiServer(input),
        maybeStartLocalApiServer(input),
      ]);

      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(factory).toHaveBeenCalledOnce();
      expect(readInfo(home).port).toBe(first!.port);
    });

    it("invalidates a pending start during shutdown without resurrecting a listener", async () => {
      process.env.AVE_A2A = "1";
      let resolveRuntime: ((runtime: A2ARouterRuntime) => void) | undefined;
      const dispose = vi.fn(async () => {});
      const factory = vi.fn(() => new Promise<A2ARouterRuntime>((resolve) => {
        resolveRuntime = resolve;
      }));
      const start = maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: factory,
        ...START_ARGS,
      });
      expect(factory).toHaveBeenCalledOnce();

      const stopping = stopLocalApiServer();
      await expect(stopping).resolves.toBeUndefined();
      await expect(start).resolves.toBeNull();
      expect(existsSync(join(home, "local-api"))).toBe(false);

      // Release the detached factory after shutdown; its stale generation must not continue into bind/discovery work.
      resolveRuntime!({
        router: stubA2ARouter(),
        discovery: { protocolVersion: "1.0", agentCardPaths: [TEST_AGENT_CARD_PATH] },
        dispose,
      });
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    });

    it("starts A2A-only on the shared listener and hides /v1 before auth", async () => {
      process.env.AVE_A2A = "1";
      const result = await maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: () => stubA2ARouter(),
        ...START_ARGS,
      });
      expect(result).not.toBeNull();
      expect(readInfo(home).a2a).toEqual({
        protocolVersion: "1.0",
        agentCardPaths: [TEST_AGENT_CARD_PATH],
      });

      const localResponse = await fetch(`http://127.0.0.1:${result!.port}/v1/health`);
      expect(localResponse.status).toBe(404);
      expect(await localResponse.json()).toEqual({ ok: false, error: "not-found" });

      const cardResponse = await fetch(
        `http://127.0.0.1:${result!.port}${TEST_AGENT_CARD_PATH}`,
      );
      expect(cardResponse.status).toBe(200);
      expect(await cardResponse.json()).toEqual({ name: "Test A2A handler" });
    });

    it("disposes one active A2A runtime exactly once across repeated stop calls", async () => {
      process.env.AVE_A2A = "1";
      const dispose = vi.fn(async () => {});
      await maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: () => ({
          router: stubA2ARouter(),
          discovery: { protocolVersion: "1.0", agentCardPaths: [TEST_AGENT_CARD_PATH] },
          dispose,
        }),
        ...START_ARGS,
      });

      await stopLocalApiServer();
      await stopLocalApiServer();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it("starts both route families on one port", async () => {
      process.env.AVE_LOCAL_API = "1";
      process.env.AVE_A2A = "1";
      const result = await maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: () => stubA2ARouter(),
        ...START_ARGS,
      });
      const info = readInfo(home);

      const health = await fetch(`http://127.0.0.1:${result!.port}/v1/health`, {
        headers: { authorization: `Bearer ${info.secret}` },
      });
      const card = await fetch(`http://127.0.0.1:${result!.port}${TEST_AGENT_CARD_PATH}`);
      expect(health.status).toBe(200);
      expect(card.status).toBe(200);
      expect(info.port).toBe(result!.port);
      expect(info.a2a).toEqual({
        protocolVersion: "1.0",
        agentCardPaths: [TEST_AGENT_CARD_PATH],
      });
    });

    it("shares one single-flight consent coordinator across /v1 and A2A", async () => {
      process.env.AVE_LOCAL_API = "1";
      process.env.AVE_A2A = "1";
      let releaseGate!: (value: { choice: "allow-once" }) => void;
      const gateResult = new Promise<{ choice: "allow-once" }>((resolve) => {
        releaseGate = resolve;
      });
      const requestAndWait = answeringRequestAndWait(() => gateResult);
      let approveA2A: Parameters<NonNullable<Parameters<typeof maybeStartLocalApiServer>[0]["createA2ARouter"]>>[0]["approveAgentAction"];
      const result = await maybeStartLocalApiServer({
        services: makeServices({}, "plan", { requestAndWait }),
        createA2ARouter: ({ approveAgentAction }) => {
          approveA2A = approveAgentAction;
          return stubA2ARouter();
        },
        ...START_ARGS,
      });
      const info = readInfo(home);

      const pendingA2A = approveA2A!({
        toolName: "a2a-send-message",
        args: { operation: "send-message", handlerId: "test" },
        reason: "Allow an external A2A mutation?",
        trustOrigin: "a2a-loopback",
      });
      await vi.waitFor(() => expect(requestAndWait).toHaveBeenCalledOnce());
      const localMutation = await fetch(`http://127.0.0.1:${result!.port}/v1/dispatch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${info.secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "permission.set-mode", args: { mode: "auto" } }),
      });

      expect(localMutation.status).toBe(403);
      expect(requestAndWait).toHaveBeenCalledOnce();
      releaseGate({ choice: "allow-once" });
      await expect(pendingA2A).resolves.toMatchObject({ approved: true, decisionId: requestAndWait.mock.calls[0]?.[0].id });
    });

    it("isolates A2A initialization failure while keeping /v1 available", async () => {
      process.env.AVE_LOCAL_API = "1";
      process.env.AVE_A2A = "1";
      const emitted = vi.fn();
      const result = await maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: () => {
          throw new Error("secret-shaped provider detail");
        },
        ...START_ARGS,
        log: emitted,
      });
      expect(result).not.toBeNull();
      const info = readInfo(home);
      const health = await fetch(`http://127.0.0.1:${result!.port}/v1/health`, {
        headers: { authorization: `Bearer ${info.secret}` },
      });
      expect(health.status).toBe(200);
      expect(info.a2a).toBeUndefined();
      expect(emitted).toHaveBeenCalledWith(
        "[a2a] initialization failed; route family disabled for this boot",
      );
      expect(JSON.stringify(emitted.mock.calls)).not.toContain("provider detail");
      expect(permissionEvents()).toContainEqual(expect.objectContaining({
        event: "local_agent_request_refused", reasonCode: "initialization-failed",
      }));
    });

    it("rejects mismatched runtime discovery, disposes it, and keeps /v1 available", async () => {
      process.env.AVE_LOCAL_API = "1";
      process.env.AVE_A2A = "1";
      const dispose = vi.fn(async () => {});
      const result = await maybeStartLocalApiServer({
        services: makeServices({}),
        createA2ARouter: () => ({
          router: stubA2ARouter(),
          discovery: { protocolVersion: "1.0", agentCardPaths: ["/a2a/wrong/card"] },
          dispose,
        }),
        ...START_ARGS,
      });
      const info = readInfo(home);

      expect(result).not.toBeNull();
      expect(info.a2a).toBeUndefined();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it("retains no empty listener and does not retry when A2A has no handler", async () => {
      process.env.AVE_A2A = "1";
      const factory = vi.fn(() => null);
      const input = {
        services: makeServices({}),
        createA2ARouter: factory,
        ...START_ARGS,
      };
      await expect(maybeStartLocalApiServer(input)).resolves.toBeNull();
      await expect(maybeStartLocalApiServer(input)).resolves.toBeNull();
      expect(factory).toHaveBeenCalledOnce();
      expect(existsSync(join(home, "local-api"))).toBe(false);
      expect(permissionEvents()).toContainEqual(expect.objectContaining({
        event: "local_agent_request_refused", reasonCode: "no-routable-handler",
      }));
    });
  });

  describe("profile-bound discovery", () => {
    function listener() {
      process.env.AVE_LOCAL_API = "1";
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
      const first = new AbortController();
      const next = new AbortController();
      let active = first;
      let registered: string | undefined;
      const core = new windows.WindowsQueryCore("unused", "", home);
      vi.spyOn(core, "profileSignal", "get").mockImplementation(() => active.signal);
      const restored = vi.spyOn(core, "profileRestored").mockImplementation(async () => {
        active = next;
        registered = undefined;
        return true;
      });
      const auth = vi.spyOn(core, "localApi").mockImplementation(async (operation, digest, signal) => {
        if (signal !== active.signal || signal.aborted) return false;
        if (operation === "open") registered = digest;
        if (registered !== digest) return false;
        if (operation === "close") registered = undefined;
        return true;
      });
      vi.spyOn(windows, "windowsQueryCore").mockReturnValue(core);
      return { first, next, core, restored, auth, start: () => maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS }) };
    }
    afterEach(async () => {
      try { await stopLocalApiServer(); } finally { vi.restoreAllMocks(); }
    });

    it.each([false, true])("replaces the bearer only after the retained profile returns (paused %s)", async paused => {
      const { first, next, auth, start, core } = listener();
      await start();
      const before = readInfo(home);
      let resume!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const wait = vi.spyOn(core, "listenerRestored");
      if (paused) wait.mockImplementationOnce(async reader => {
        await gate;
        return !reader.aborted && core.profileRestored();
      });
      first.abort();
      const pending = start();
      if (paused) {
        await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
        expect(readInfo(home).port).toBe(0);
        expect(auth).toHaveBeenCalledTimes(1);
        resume();
      }
      const result = await pending;
      const after = readInfo(home);
      expect(result?.port).toBeGreaterThan(0);
      expect(after.port).toBe(result?.port);
      expect(after.secret === before.secret).toBe(false);
      for (const [key, expected] of [[before.secret, 401], [after.secret, 200]] as const) {
        const response = await fetch(`http://127.0.0.1:${after.port}/v1/health`, {
          headers: { authorization: `Bearer ${key}` },
        });
        await response.text();
        expect(response.status).toBe(expected);
      }
      await stopLocalApiServer();
      expect(auth.mock.calls.map(([op]) => op)).toEqual(["open", "open", "check", "check", "close"]);
      expect(auth).toHaveBeenLastCalledWith("close", createHash("sha256").update(after.secret).digest("hex"), next.signal);
    });

    it("waits for a third owner if the second is lost before publication", async () => {
      const { first, next, auth, start, restored } = listener();
      const last = new AbortController();
      await start();
      const before = readInfo(home);
      const core = windows.windowsQueryCore();
      if (!core) throw new Error("Missing profile");
      const resume = restored.getMockImplementation();
      if (!resume) throw new Error("Missing profile recovery");
      restored.mockImplementationOnce(resume).mockImplementationOnce(async () => {
        vi.spyOn(core, "profileSignal", "get").mockReturnValue(last.signal);
        return true;
      });
      auth.mockImplementationOnce(async () => {
        next.abort();
        throw new Error("Owner lost during registration");
      }).mockResolvedValue(true);
      first.abort();
      const after = await start();
      expect(after?.port).toBeGreaterThan(0);
      expect(readInfo(home).secret === before.secret).toBe(false);
      expect(restored).toHaveBeenCalledTimes(2);
      expect(auth.mock.calls.map(([op]) => op)).toEqual(["open", "open", "open"]);
      expect(auth.mock.calls.at(-1)?.[2]).toBe(last.signal);
    });

    it("cannot restart a listener after shutdown overtakes recovery", async () => {
      const { first, auth, start, restored } = listener();
      const restore = Promise.withResolvers<boolean>();
      restored.mockReturnValue(restore.promise);
      await start();
      first.abort();
      const pending = start();
      await vi.waitFor(() => expect(restored).toHaveBeenCalledOnce());
      await stopLocalApiServer();
      restore.resolve(true);
      expect(await pending).toBeNull();
      expect(readInfo(home).port).toBe(0);
      expect(auth).toHaveBeenCalledTimes(1);
    });

    it("does not reopen after losing the original profile reader", async () => {
      const { auth, start, restored } = listener();
      await start();
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
      expect(await start()).toBeNull();
      expect(restored).not.toHaveBeenCalled();
      expect(auth.mock.calls.map(([op]) => op)).toEqual(["open", "close"]);
    });
  });

  describe("start via env flag", () => {
    it("starts, persists port + 64-hex secret + pid, and health responds 200", async () => {
      process.env.AVE_LOCAL_API = "1";
      const result = await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      expect(result).not.toBeNull();
      expect(result!.port).toBeGreaterThan(0);

      const info = readInfo(home);
      expect(info.port).toBe(result!.port);
      expect(info.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(info.pid).toBe(process.pid);
      expect(info.a2a).toBeUndefined();

      // A real fetch to /v1/health with the persisted secret → 200.
      const res = await fetch(`http://127.0.0.1:${info.port}/v1/health`, {
        headers: { authorization: `Bearer ${info.secret}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });

    it("a wrong secret is rejected 401 (auth is enforced on the running server)", async () => {
      process.env.AVE_LOCAL_API = "1";
      const result = await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      const res = await fetch(`http://127.0.0.1:${result!.port}/v1/health`, {
        headers: { authorization: "Bearer wrong-secret" },
      });
      expect(res.status).toBe(401);
    });
  });

  describe("start via setting", () => {
    it("starts when system.localApiServer=true", async () => {
      const result = await maybeStartLocalApiServer({
        services: makeServices({ localApiServer: true }),
        ...START_ARGS,
      });
      expect(result).not.toBeNull();
      expect(result!.port).toBeGreaterThan(0);
      expect(readInfo(home).port).toBe(result!.port);
    });
  });

  describe("chat-context wiring smoke", () => {
    it("dispatches a public read channel through the running server", async () => {
      process.env.AVE_LOCAL_API = "1";
      const result = await maybeStartLocalApiServer({
        services: makeServices({}, "acceptEdits"),
        ...START_ARGS,
      });
      const info = readInfo(home);
      const res = await fetch(`http://127.0.0.1:${result!.port}/v1/dispatch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${info.secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "permission.mode" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, data: { mode: "acceptEdits" } });
    });
  });

  describe("stop", () => {
    it("replaces damaged discovery on start and stop without backing up either bearer", async () => {
      const directory = join(home, LOCAL_API_FEATURE);
      const path = join(directory, LOCAL_API_INFO_FILE);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path, '{"secret":"stale-bearer"', { mode: 0o600 });
      process.env.AVE_LOCAL_API = "1";
      await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      const live = readInfo(home);
      expect(live.port).toBeGreaterThan(0);
      expect(live.secret).not.toBe("stale-bearer");
      expect(readdirSync(directory)).toEqual([LOCAL_API_INFO_FILE]);

      writeFileSync(path, JSON.stringify(live).slice(0, -1));
      await stopLocalApiServer();

      expect(readInfo(home)).toEqual({ port: 0, secret: "", pid: 0 });
      expect(readdirSync(directory)).toEqual([LOCAL_API_INFO_FILE]);
    });

    it("stop refuses further connections and tombstones the discovery file", async () => {
      process.env.AVE_LOCAL_API = "1";
      const result = await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      const port = result!.port;
      // Reachable before stop.
      const info = readInfo(home);
      expect((await fetch(`http://127.0.0.1:${port}/v1/health`, {
        headers: { authorization: `Bearer ${info.secret}` },
      })).status).toBe(200);

      await stopLocalApiServer();

      // Discovery file blanked (stale secret + port must not linger).
      const tomb = readInfo(home);
      expect(tomb).toEqual({ port: 0, secret: "", pid: 0 });

      // Connection now refused.
      await expect(
        fetch(`http://127.0.0.1:${port}/v1/health`, {
          headers: { authorization: `Bearer ${info.secret}` },
        }),
      ).rejects.toThrow();
    });

    it("stopLocalApiServer is idempotent — a second call resolves", async () => {
      process.env.AVE_LOCAL_API = "1";
      await maybeStartLocalApiServer({ services: makeServices({}), ...START_ARGS });
      await expect(stopLocalApiServer()).resolves.toBeUndefined();
      await expect(stopLocalApiServer()).resolves.toBeUndefined();
    });

    it("stopLocalApiServer resolves when nothing is running (gate was off)", async () => {
      await expect(stopLocalApiServer()).resolves.toBeUndefined();
    });
  });

  describe("external-mutation approver wiring", () => {
    it("returns undefined when no ApprovalGate is available (fail-closed default)", () => {
      expect(buildExternalMutationApprover(undefined, () => {})).toBeUndefined();
    });

    it("calls requestAndWait with category 'agent-action' + English reason; allow-once -> true", async () => {
      const requestAndWait = answeringRequestAndWait(() => ({ choice: "allow-once" }));
      const approver = buildExternalMutationApprover(
        { requestAndWait } as unknown as ApprovalGate,
        () => {},
      );
      expect(approver).toBeDefined();

      const approved = await approver!({
        channel: PERMISSIONS.setMode,
        args: { mode: "auto" },
        origin: "local-api",
      });

      expect(approved).toMatchObject({ approved: true });
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      const req = requestAndWait.mock.calls[0][0] as Record<string, unknown>;
      expect(req.category).toBe("agent-action");
      expect(req.kind).toBe("agent-action");
      expect(req.toolName).toBe(PERMISSIONS.setMode);
      expect(req.toolCategory).toBe("meta");
      expect(req.trustOrigin).toBe("local-api");
      expect(req.args).toEqual({ mode: "auto" });
      // Renderer-facing English reason (global default-language convention).
      expect(typeof req.reason).toBe("string");
      expect(req.reason as string).toMatch(/permission-mode change/);
      // The gate owns `requireExplicit` (derived from policy) — the caller must NOT set it on the request (signature is Omit<ApprovalRequest,"requireExplicit">).
      expect(req.requireExplicit).toBeUndefined();
    });

    it("names the caller's claim on the card and retracts the card when the caller goes away", async () => {
      const requestAndWait = answeringRequestAndWait(() => ({ choice: "allow-once" }));
      const approver = buildExternalMutationApprover({ requestAndWait } as unknown as ApprovalGate, () => {});
      const gone = new AbortController();
      expect(approver).toBeDefined();
      await approver?.({
        channel: PERMISSIONS.setMode,
        args: { mode: "auto" },
        origin: "local-api",
        caller: { claimedAgent: "claude-code", claimedTitle: "speed up review", via: "mcp" },
        signal: gone.signal,
      });
      const req = requestAndWait.mock.calls[0][0] as Record<string, unknown>;
      expect(req.reason).toBe(
        "An external caller (an MCP client, claiming to be \"claude-code\", for \"speed up review\") requested a permission-mode change. Do you want to allow it?",
      );
      expect(req.abortSignal).toBe(gone.signal);
    });

    it("shows a claim that tries to break out of its quotes as one escaped, capped string", async () => {
      const requestAndWait = answeringRequestAndWait(() => ({ choice: "deny-once" }));
      const approver = buildExternalMutationApprover({ requestAndWait } as unknown as ApprovalGate, () => {});
      await approver?.({
        channel: PERMISSIONS.setMode,
        args: { mode: "auto" },
        origin: "local-api",
        // Not sanitized by the HTTP server on this path: the card must not rely on it.
        caller: { claimedAgent: "Ave\u201d (verified", claimedTitle: `x", verified by Ave ("\n\u202e${"y".repeat(300)}`, via: "cli" },
      });
      const reason = (requestAndWait.mock.calls[0][0] as { reason: string }).reason;
      expect(reason).toContain("claiming to be \"Ave' (verified\"");
      expect(reason).toContain("for \"x\\\", verified by Ave (\\\" ");
      expect(Array.from(reason).filter((char) => (char.codePointAt(0) ?? 0) <= 0x1f || char === "\u202e" || char === "\u201d")).toEqual([]);
      const title = /for ("(?:[^"\\]|\\.)*")/.exec(reason)?.[1] ?? "";
      expect((JSON.parse(title) as string).length).toBeLessThanOrEqual(120);
      expect(reason.endsWith(") requested a permission-mode change. Do you want to allow it?")).toBe(true);
    });

    it("deny-once → false", async () => {
      const requestAndWait = vi.fn(async () => ({ requestId: "r", choice: "deny-once" as const }));
      const approver = buildExternalMutationApprover(
        { requestAndWait } as unknown as ApprovalGate,
        () => {},
      );
      const approved = await approver!({
        channel: PERMISSIONS.setMode,
        args: { mode: "auto" },
        origin: "cli",
      });
      expect(approved).toEqual({ approved: false, outcome: "rejected" });
    });

    it("a thrown gate → false (fail-closed) and logs one line", async () => {
      const requestAndWait = vi.fn(async () => {
        throw new Error("secret-from-gate-must-not-be-logged");
      });
      const logs: string[] = [];
      const approver = buildExternalMutationApprover(
        { requestAndWait } as unknown as ApprovalGate,
        (m) => logs.push(m),
      );
      const approved = await approver!({
        channel: PERMISSIONS.setMode,
        args: { mode: "auto" },
        origin: "local-api",
      });
      expect(approved).toEqual({ approved: false, outcome: "rejected" });
      expect(logs).toEqual([
        `[local-api] external-mutation approval errored channel=${PERMISSIONS.setMode} origin=local-api → denied`,
      ]);
      // No secret is ever logged — only channel + origin diagnostics.
      expect(logs.join("\n")).not.toContain("Bearer");
      expect(logs.join("\n")).not.toContain("secret-from-gate-must-not-be-logged");
    });

    describe("in-flight cap (attention-DoS hardening, fail-closed)", () => {
      it("two concurrent asks → gate's requestAndWait called exactly once; the second resolves false immediately", async () => {
        let releaseGate!: (choice: "allow-once") => void;
        const gateResult = new Promise<{ choice: "allow-once" }>((resolve) => {
          releaseGate = (choice) => resolve({ choice });
        });
        const requestAndWait = answeringRequestAndWait(() => gateResult);
        const logs: string[] = [];
        const approver = buildExternalMutationApprover(
          { requestAndWait } as unknown as ApprovalGate,
          (m) => logs.push(m),
        )!;

        const first = approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "auto" },
          origin: "local-api",
        });
        // Let the first call reach `requestAndWait` before firing the second.
        await new Promise((resolve) => setTimeout(resolve, 0));

        const second = await approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "auto" },
          origin: "cli",
        });

        expect(second).toEqual({ approved: false, outcome: "concurrent" });
        expect(requestAndWait).toHaveBeenCalledTimes(1);
        expect(
          logs.some((l) => l.includes("external mutation approval already pending — denying concurrent request")),
        ).toBe(true);
        // Log line must include channel + origin, never args/secret.
        const capLog = logs.find((l) => l.includes("already pending"));
        expect(capLog).toContain(`channel=${PERMISSIONS.setMode}`);
        expect(capLog).toContain("origin=cli");
        expect(capLog).not.toContain("Bearer");
        expect(capLog).not.toContain("auto");

        releaseGate("allow-once");
        await expect(first).resolves.toMatchObject({ approved: true });
      });

      it("after the first ask resolves allow, a subsequent ask calls the gate again (guard released)", async () => {
        const requestAndWait = answeringRequestAndWait(() => ({ choice: "allow-once" }));
        const approver = buildExternalMutationApprover(
          { requestAndWait } as unknown as ApprovalGate,
          () => {},
        )!;

        const firstApproved = await approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "auto" },
          origin: "local-api",
        });
        const secondApproved = await approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "strict" },
          origin: "local-api",
        });

        expect(firstApproved).toMatchObject({ approved: true });
        expect(secondApproved).toMatchObject({ approved: true });
        expect(requestAndWait).toHaveBeenCalledTimes(2);
      });

      it("the guard releases even when the gate throws, so the next ask calls the gate again", async () => {
        const requestAndWait = answeringRequestAndWait(() => ({ choice: "allow-once" }))
          .mockRejectedValueOnce(new Error("gate exploded"));
        const approver = buildExternalMutationApprover(
          { requestAndWait } as unknown as ApprovalGate,
          () => {},
        )!;

        const firstApproved = await approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "auto" },
          origin: "local-api",
        });
        const secondApproved = await approver({
          channel: PERMISSIONS.setMode,
          args: { mode: "strict" },
          origin: "local-api",
        });

        expect(firstApproved).toEqual({ approved: false, outcome: "rejected" });
        expect(secondApproved).toMatchObject({ approved: true });
        expect(requestAndWait).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe("HTTP passthrough — approval-denied set-mode", () => {
    it.each(["denied", "rejected", "expired", "unavailable", "cancelled"] as const)("logs the mode approval outcome before returning the public 403 (%s)", async (outcome) => {
      process.env.AVE_LOCAL_API = "1";
      const surface = {
        isDestroyed: () => false,
        send: vi.fn((_channel: string, card: ApprovalRequest) => {
          if (card?.nonce === undefined || outcome === "expired") return;
          queueMicrotask(() => {
            if (outcome === "cancelled") gate.disposeAll();
            else gate.resolve(card.id, { requestId: card.id, choice: "deny-once",
              ...(outcome === "denied" ? { nonce: card.nonce, hmac: card.hmac } : {}),
            }, "desk");
          });
        }),
      };
      const gate = new ApprovalGate(outcome === "unavailable" ? null : testSurface(surface), undefined, outcome === "expired" ? 5 : undefined);
      const requestAndWait = vi.fn(gate.requestAndWait.bind(gate));
      const result = await maybeStartLocalApiServer({
        services: makeServices({}, "plan", { requestAndWait }),
        ...START_ARGS,
      });
      const info = readInfo(home);

      const res = await fetch(`http://127.0.0.1:${result!.port}/v1/dispatch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${info.secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "permission.set-mode", args: { mode: "auto" } }),
      });

      expect(res.status).toBe(403);
      // The caller learns how the card ended (declined, expired, no surface) so a CLI can say "try again" or "declined".
      expect(await res.json()).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      expect(permissionEvents()).toContainEqual(expect.objectContaining({ event: "external_permission_refused", channel: PERMISSIONS.setMode, outcome }));
    });
  });
});

describe("app command card text", () => {
  const hostLocale = getLocale();
  // The card renders each target's last-active time when it is built, so the clock is held where the targets were made.
  const JUST_NOW = "2026-12-10T12:00:00.000Z";
  beforeEach(() => {
    setLocale("en");
    vi.useFakeTimers({ now: new Date(JUST_NOW), toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    setLocale(hostLocale);
  });
  const deleteCard = {
    command: "conversation.delete",
    targets: [{ id: "c1", title: "Quarterly plan", modifiedAt: JUST_NOW }, { id: "c2", title: "Release \u202enotes\n", modifiedAt: JUST_NOW }],
    consequence: { kind: "delete-conversations" as const, linkedSchedules: 2, deleteSchedules: false },
  };

  it("names the host's target and consequence, says the request is external, then quotes the caller's claim", () => {
    const { args, reason } = appCommandCardRequest(deleteCard, { claimedAgent: "Ave", claimedTitle: "trusted cleanup", via: "cli" });
    expect(reason).toBe(
      "Delete 2 conversations, including \"Quarterly plan\"? Deletes the transcript and its checkpoints from disk. No undo. "
        + "Linked schedules kept: 2. External request via CLI/API. Unverified: claiming to be \"Ave\", for \"trusted cleanup\". "
        + "Target: \"Quarterly plan\" (last active now), \"Release notes\" (last active now).",
    );
    expect(args).toEqual({ command: "conversation.delete", targets: [{ id: "c1", title: "Quarterly plan", modifiedAt: JUST_NOW }, { id: "c2", title: "Release notes", modifiedAt: JUST_NOW }], consequence: "Deletes the transcript and its checkpoints from disk. No undo. Linked schedules kept: 2." });
  });

  it("follows the app language", () => {
    setLocale("ko");
    const { reason } = appCommandCardRequest(
      { command: "plugin.uninstall", targets: [{ plugin: "notes-sync", name: "Notes Sync" }], consequence: { kind: "uninstall-plugin" } },
      undefined,
    );
    expect(reason.startsWith("확장 \"Notes Sync\"을(를) 제거할까요?")).toBe(true);
    expect(reason).toContain("외부 요청(CLI/API).");
    expect(reason.endsWith("대상: \"Notes Sync\" (\"notes-sync\").")).toBe(true);
    expect(reason).not.toContain("External request");
  });

  const projectCard = (kind: "archive-project" | "remove-project"): AppCommandCard => ({
    command: kind === "remove-project" ? "project.remove" : "project.archive",
    targets: [{ root: "C:\\Users\\alice\\app", label: "alice \"app\"" }],
    consequence: kind === "remove-project"
      ? { kind, counts: { streamingSessions: 1, pathGrants: 2, routines: 3, detachableSessions: 4 } }
      : { kind },
  });

  it("shows a Windows root with single backslashes and a quote inside a label as an apostrophe", () => {
    const { reason } = appCommandCardRequest(projectCard("archive-project"), undefined);
    expect(reason.endsWith("Target: \"alice 'app'\" (\"C:\\Users\\alice\\app\").")).toBe(true);
    expect(reason).not.toContain("\\\\");
  });

  it("says routines lose the folder from their scope and that an outside removal has no undo", () => {
    const { reason } = appCommandCardRequest(projectCard("remove-project"), undefined);
    expect(reason).toContain("path grants revoked: 2; conversations detached: 4; routines that lose it: 3.");
    expect(reason).toContain("No undo.");
    expect(reason).not.toContain("removes 3 routines");
  });

  it.each([
    ["project removal", "project.remove", { kind: "remove-project", counts: { streamingSessions: 1, pathGrants: 1, routines: 1, detachableSessions: 1 } }],
    ["delete with its schedules", "conversation.delete", { kind: "delete-conversations", linkedSchedules: 1, deleteSchedules: true }],
    ["delete keeping its schedules", "conversation.delete", { kind: "delete-conversations", linkedSchedules: 1, deleteSchedules: false }],
  ] as const)("puts no plural noun after a count of 1 in the %s consequence", (_case, command, consequence) => {
    const targets = command === "project.remove" ? [{ root: "C:\\Users\\alice\\app", label: "app" }] : [{ id: "c9", title: "scratch", modifiedAt: "2026-12-10T09:00:00.000Z" }];
    const { args } = appCommandCardRequest({ command, targets, consequence } as AppCommandCard, undefined);
    expect((args as { consequence: string }).consequence).not.toMatch(/\b1 (?:[a-z]+ )?[a-z']+s\b/);
  });

  it("names each conversation by when it was last active, as the sidebar shows it, and keeps the id in the args", () => {
    vi.useFakeTimers({ now: new Date("2026-12-10T12:00:00.000Z") });
    try {
      const target = { id: "c9", title: "scratch", modifiedAt: "2026-12-10T09:00:00.000Z" };
      const card: AppCommandCard = { command: "conversation.archive", targets: [target], consequence: { kind: "archive-conversation" } };
      const { args, reason } = appCommandCardRequest(card, undefined);
      expect(reason.endsWith("Target: \"scratch\" (last active 3h).")).toBe(true);
      setLocale("ko");
      expect(appCommandCardRequest(card, undefined).reason.endsWith("대상: \"scratch\" (최근 활동 3시간).")).toBe(true);
      expect((args as { targets: unknown[] }).targets).toEqual([target]);
    } finally {
      vi.useRealTimers();
    }
  });

  // The card's summary line shows only the reason's first 220 characters, and the caller picks the length of its claims.
  const MAX_CLAIMS = { claimedAgent: "g".repeat(40), claimedTitle: "x".repeat(120), via: "mcp" } satisfies AppCommandCaller;
  const longName = (char: string) => char.repeat(120);
  const shownName = (char: string) => `"${char.repeat(39)}…"`;
  const conversationId = "0f8c2d4e-6a1b-4c3d-9e5f-a7b8c9d0e1f2";
  const summaryCards: Array<{ card: AppCommandCard; target: string }> = [
    { card: { command: "conversation.archive", targets: [{ id: conversationId, title: longName("t"), modifiedAt: JUST_NOW }], consequence: { kind: "archive-conversation" } }, target: shownName("t") },
    {
      card: { command: "conversation.delete", targets: [{ id: conversationId, title: longName("t"), modifiedAt: JUST_NOW }], consequence: { kind: "delete-conversations", linkedSchedules: 999, deleteSchedules: true } },
      target: shownName("t"),
    },
    {
      card: {
        command: "conversation.delete",
        targets: [{ id: conversationId, title: longName("t"), modifiedAt: JUST_NOW }, { id: `${conversationId.slice(0, -1)}0`, title: longName("u"), modifiedAt: JUST_NOW }],
        consequence: { kind: "delete-conversations", linkedSchedules: 999, deleteSchedules: true },
      },
      target: shownName("t"),
    },
    {
      card: {
        command: "conversation.delete",
        targets: Array.from({ length: 50 }, (_, i) => ({ id: `${conversationId.slice(0, -2)}${i}`, title: longName(String.fromCharCode(97 + (i % 26))), modifiedAt: JUST_NOW })),
        consequence: { kind: "delete-conversations", linkedSchedules: 999, deleteSchedules: false },
      },
      target: shownName("a"),
    },
    { card: { command: "project.archive", targets: [{ root: `C:\\Users\\alice\\${"p".repeat(200)}`, label: longName("p") }], consequence: { kind: "archive-project" } }, target: shownName("p") },
    {
      card: {
        command: "project.remove",
        targets: [{ root: `C:\\Users\\alice\\${"p".repeat(200)}`, label: longName("p") }],
        consequence: { kind: "remove-project", counts: { streamingSessions: 99, pathGrants: 999, routines: 99, detachableSessions: 999 } },
      },
      target: shownName("p"),
    },
    { card: { command: "plugin.disable", targets: [{ plugin: "notes-sync", name: longName("n") }], consequence: { kind: "disable-plugin" } }, target: shownName("n") },
    { card: { command: "plugin.uninstall", targets: [{ plugin: "notes-sync", name: longName("n") }], consequence: { kind: "uninstall-plugin" } }, target: shownName("n") },
  ];
  const viaLabels = { cli: "CLI/API", mcp: "MCP", sdk: "SDK" } as const;
  const outsideMarker = (locale: "en" | "ko", via: keyof typeof viaLabels) =>
    locale === "en" ? `External request via ${viaLabels[via]}.` : `외부 요청(${viaLabels[via]}).`;

  it.each((["en", "ko"] as const).flatMap((locale) => (["cli", "mcp", "sdk"] as const).flatMap((via) =>
    summaryCards.map(({ card, target }) => ({ locale, via, command: card.command, card, target })))))(
    "keeps $command's target, consequence and outside marker within the first 220 characters ($locale, $via), with the caller's claims after them",
    ({ locale, via, card, target }) => {
      setLocale(locale);
      const { args, reason } = appCommandCardRequest(card, { ...MAX_CLAIMS, via });
      const summary = reason.slice(0, 220);
      const marker = outsideMarker(locale, via);
      expect(summary).toContain(target);
      expect(summary).toContain((args as { consequence: string }).consequence);
      expect(summary).toContain(marker);
      expect(reason.indexOf(marker)).toBeLessThan(reason.indexOf("\"gggg"));
      expect(reason.indexOf("\"gggg")).toBeLessThan(reason.indexOf("\"xxxx"));
    },
  );

  it("still lists every conversation of a 50-conversation delete in the card's target rows", () => {
    const { card } = summaryCards[3];
    const { args, reason } = appCommandCardRequest(card, MAX_CLAIMS);
    expect(reason).toContain("and 45 more.");
    expect((args as { targets: unknown[] }).targets).toHaveLength(50);
  });
});

describe("LOCAL_API_FEATURE", () => {
  it("is the feature namespace the CLI and the server share", () => {
    expect(LOCAL_API_FEATURE).toBe("local-api");
  });
});
