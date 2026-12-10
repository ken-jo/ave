/**
 * cli/http-client — #1436 HTTP transport + discovery-file reader tests.
 *
 * Three layers, all exercised WITHOUT spawning the tsx entry as a subprocess
 * (slow/flaky). The entry (`scripts/ave-cli.ts`) is deliberately thin — parse →
 * connect → run → print — so the transport tests here plus the command-table
 * `runCommand` test below cover its real logic. That boundary is intentional:
 * do NOT add a subprocess smoke of the entry to this suite.
 *
 *   1. `createHttpAppCommandApi` against a REAL `startLocalApiHttpServer` on port 0
 *      with a stub dispatcher: public read passthrough, gesture-gated 403
 *      passthrough, wrong-secret 401, and a closed server → server-unavailable.
 *   2. `readLocalApiConnection` with a per-test AVE_HOME temp override: missing
 *      file → null, tombstone → null, valid file → { port, secret }.
 *   3. End-to-end: `runCommand(["permission:mode"], createAveClient(httpApi,
 *      "cli"))` over the real server + a REAL `createLocalApi` (deep-proxy deps).
 *
 * Every started server is torn down in afterEach so vitest exits clean.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { tmpdir } from "node:os";
import {
  startLocalApiHttpServer,
  type LocalApiHttpServer,
} from "../../api/http-server.js";
import { createStreamBroadcaster } from "../../api/stream-broadcaster.js";
import { createLocalApi } from "../../api/local-api.js";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../../api/app-command-runner.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import type { IpcDeps } from "../../ipc/types.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { LOCAL_API_INFO_FILE, type LocalApiServerInfoFile } from "../../main/local-api-server.js";
import { makeDeepProxy } from "../../__tests__/support/deep-proxy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { createAveClient } from "../../sdk/index.js";
import {
  CLI_SERVER_UNAVAILABLE,
  CLI_TIMEOUT,
  createHttpAppCommandApi,
  readLocalApiConnection,
  type CliConnection,
} from "../http-client.js";

const TRANSPORT_SECRET = "cli-transport-secret-abcdef0123456789";
const LOCAL_API_FEATURE = "local-api";

/** Runner stub whose result depends on the requested command (per-test wire). */
function commandSwitchedApi(): AppCommandApi {
  const run = async (req: AppCommandRequest): Promise<AppCommandResult> => {
    if (req.command === "permission.mode") return { ok: true, data: { mode: "plan" } };
    if (req.command === "permission.set-mode") return { ok: false, error: "external-mutation-denied", approvalOutcome: "denied" };
    return { ok: false, error: "command-unknown" };
  };
  return { run };
}

let liveServers: LocalApiHttpServer[] = [];
beforeEach(() => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
});

/** Boot a tracked loopback server over `api`, resolving its bound connection. */
async function bootServer(api: AppCommandApi, secret = TRANSPORT_SECRET): Promise<CliConnection> {
  const broadcaster = createStreamBroadcaster();
  const server = await startLocalApiHttpServer({ api, secret, broadcaster, port: 0 });
  liveServers.push(server);
  return { port: server.port, secret };
}

afterEach(async () => {
  const pending = liveServers;
  liveServers = [];
  for (const one of pending) {
    await one.close();
  }
});

describe("createHttpAppCommandApi — commands over a real loopback server", () => {
  it("passes a read success (200) through verbatim", async () => {
    const conn = await bootServer(commandSwitchedApi());
    const result = await createHttpAppCommandApi(conn).run({ command: "permission.mode", origin: "cli" });
    expect(result).toEqual({ ok: true, data: { mode: "plan" } });
  });

  it("passes a declined approval (403) through with its outcome", async () => {
    const conn = await bootServer(commandSwitchedApi());
    const result = await createHttpAppCommandApi(conn).run({ command: "permission.set-mode", args: { mode: "auto" }, origin: "cli" });
    expect(result).toEqual({ ok: false, error: "external-mutation-denied", approvalOutcome: "denied" });
  });

  it("maps a wrong secret (401) to the unauthorized code", async () => {
    const conn = await bootServer(commandSwitchedApi());
    const result = await createHttpAppCommandApi({ port: conn.port, secret: "the-wrong-secret" })
      .run({ command: "permission.mode", origin: "cli" });
    expect(result).toEqual({ ok: false, error: "unauthorized" });
  });

  it("returns server-unavailable when the server is closed (network error, no throw)", async () => {
    const conn = await bootServer(commandSwitchedApi());
    const [server] = liveServers;
    liveServers = [];
    await server.close();
    const result = await createHttpAppCommandApi(conn).run({ command: "permission.mode", origin: "cli" });
    expect(result).toEqual({ ok: false, error: CLI_SERVER_UNAVAILABLE });
  });

  it("gives up after its own timeout and closes the request, which aborts the host side", async () => {
    let hostSignal: AbortSignal | undefined;
    const conn = await bootServer({
      run: async (req) => {
        hostSignal = req.signal;
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { ok: false, error: "external-mutation-denied", approvalOutcome: "cancelled" };
      },
    });
    const result = await createHttpAppCommandApi(conn, { timeoutMs: 50 })
      .run({ command: "permission.set-mode", args: { mode: "auto" }, origin: "cli" });
    expect(result).toEqual({ ok: false, error: CLI_TIMEOUT });
    await vi.waitFor(() => expect(hostSignal?.aborted).toBe(true));
  });
});

describe("readLocalApiConnection — discovery via AVE_HOME override", () => {
  let prevHome: string | undefined;
  let homeDir: string;

  beforeEach(() => {
    prevHome = process.env.AVE_HOME;
    homeDir = mkdtempSync(join(tmpdir(), "ave-cli-conn-"));
    process.env.AVE_HOME = homeDir;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = prevHome;
    await cleanupTmpDir(homeDir);
  });

  it("returns null when the discovery file is missing", async () => {
    expect(await readLocalApiConnection()).toBeNull();
  });

  it("returns null for a tombstone (port 0, empty secret)", async () => {
    const tomb: LocalApiServerInfoFile = { port: 0, secret: "", pid: 0 };
    await openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" }).writeJson(LOCAL_API_INFO_FILE, tomb);
    expect(await readLocalApiConnection()).toBeNull();
  });

  it("returns { port, secret } for a valid discovery file (live pid)", async () => {
    // The test process itself is the canonical "alive" pid.
    const info: LocalApiServerInfoFile = {
      port: 51789,
      secret: "deadbeef".repeat(8),
      pid: process.pid,
    };
    await openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" }).writeJson(LOCAL_API_INFO_FILE, info);
    expect(await readLocalApiConnection()).toEqual({ port: 51789, secret: info.secret });
  });

  it("returns null when the recorded pid is no longer alive (stale after crash)", async () => {
    // Spawn-and-reap a real child so its pid is guaranteed dead (a fixed fake
    // pid could collide with a live process on a busy machine).
    const { spawnSync } = await import("node:child_process");
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = dead.pid ?? 0;
    expect(deadPid).toBeGreaterThan(0);
    const info: LocalApiServerInfoFile = {
      port: 51789,
      secret: "deadbeef".repeat(8),
      pid: deadPid,
    };
    await openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" }).writeJson(LOCAL_API_INFO_FILE, info);
    expect(await readLocalApiConnection()).toBeNull();
  });
});

describe("runCommand over the real transport (cli origin, end-to-end)", () => {
  // `permission:mode` never sends chat; keep the command port inert.
  const inertConversationCommandPort: ConversationCommandPort = {
    execute: async () => ({ ok: false, error: "not-exercised" }),
  };

  it("dispatches permission:mode through cli → http → dispatcher → handler", async () => {
    // Deep-proxy stands in for the full IpcDeps; only permissionManager.getMode
    // is consulted by handleGetMode, so override just that leaf.
    const base = makeDeepProxy(["conversationLoop", "memoryManager"]) as Record<string, unknown>;
    const ipc = new Proxy(base, {
      get(target, prop) {
        if (prop === "conversationLoop") {
          return { getSessionId: () => "cli-session", permissionManager: { getMode: () => "acceptEdits" } };
        }
        return Reflect.get(target, prop);
      },
    }) as unknown as IpcDeps;

    const conn = await bootServer(createLocalApi({ ipc, conversationCommandPort: inertConversationCommandPort }));
    const client = createAveClient(createHttpAppCommandApi(conn), "cli");

    const { runCommand } = await import("../commands.js");
    const result = await runCommand(["permission:mode"], client);
    expect(result).toEqual({ ok: true, command: "permission:mode", data: { mode: "acceptEdits" } });
  });
});

// ── US-104: permission:set-mode over the real transport ─────────────────────

describe("permission:set-mode over the real transport (approval-mediated external mutation)", () => {
  const inertConversationCommandPort: ConversationCommandPort = {
    execute: async () => ({ ok: false, error: "not-exercised" }),
  };

  /**
   * Deps sufficient for `handleSetPermissionMode` to run end-to-end (mirrors
   * `local-api.test.ts`'s `makeMutationDeps`): a permission manager (getMode +
   * setModePersist), a ready audit-log chain, and a main-window stub for the
   * post-apply broadcast. `externalMutationApprover` resolves per-test.
   */
  function mutationIpc(): IpcDeps {
    let mode = "default";
    return {
      conversationLoop: {
        getSessionId: () => "s",
        permissionManager: {
          getMode: () => mode,
          setMode: (next: string) => {
            mode = next;
          },
          setModePersist: async (next: string) => {
            mode = next;
          },
        },
      },
      approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ requestId: "x", choice: "allow-once" })) },
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: () => {} } }),
    } as unknown as IpcDeps;
  }

  it("approver true → set-mode succeeds end-to-end (cli → http → dispatcher → handler)", async () => {
    const conn = await bootServer(
      createLocalApi({
        ipc: mutationIpc(),
        conversationCommandPort: inertConversationCommandPort,
        externalMutationApprover: async () => ({ approved: true }),
      }),
    );
    const client = createAveClient(createHttpAppCommandApi(conn), "cli");

    const { runCommand } = await import("../commands.js");
    const result = await runCommand(["permission:set-mode", "auto"], client);
    expect(result).toEqual({
      ok: true,
      command: "permission:set-mode",
      data: { ok: true, mode: "auto" },
    });
  });

  it("approver false → 403 external-mutation-denied surfaces through createHttpLocalApi + AveClientError", async () => {
    const conn = await bootServer(
      createLocalApi({
        ipc: mutationIpc(),
        conversationCommandPort: inertConversationCommandPort,
        externalMutationApprover: async () => ({ approved: false, outcome: "denied" }),
      }),
    );
    const httpApi = createHttpAppCommandApi(conn);

    const direct = await httpApi.run({ command: "permission.set-mode", args: { mode: "auto" }, origin: "cli" });
    expect(direct).toEqual({ ok: false, error: "external-mutation-denied", approvalOutcome: "denied" });

    const client = createAveClient(httpApi, "cli");
    await expect(client.setPermissionMode("auto")).rejects.toMatchObject({
      code: "external-mutation-denied",
      command: "permission.set-mode",
      detail: { approvalOutcome: "denied" },
    });
  });

  it("runCommand denial rejects with AveClientError (maps to CLI exit 1)", async () => {
    const conn = await bootServer(
      createLocalApi({
        ipc: mutationIpc(),
        conversationCommandPort: inertConversationCommandPort,
        externalMutationApprover: async () => ({ approved: false, outcome: "denied" }),
      }),
    );
    const client = createAveClient(createHttpAppCommandApi(conn), "cli");

    const { runCommand } = await import("../commands.js");
    await expect(runCommand(["permission:set-mode", "auto"], client)).rejects.toMatchObject({
      code: "external-mutation-denied",
      command: "permission.set-mode",
    });
  });

  it("runCommand with no <mode> argument short-circuits as usage-error (maps to CLI exit 2, dispatcher never reached)", async () => {
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    const client = createAveClient({ run }, "cli");

    const { runCommand } = await import("../commands.js");
    const result = await runCommand(["permission:set-mode"], client);
    expect(result).toEqual({
      ok: false,
      error: "usage-error",
      command: "permission:set-mode",
      message: "permission:set-mode requires a <mode> argument",
    });
    expect(run).not.toHaveBeenCalled();
  });
});
