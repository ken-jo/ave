import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpSubscriptionRuntimeConfigStore } from "../acp-subscription-runtime-config.js";
import { AcpSubscriptionRuntimeClient } from "../acp-subscription-runtime-client.js";
import {
  AcpSubscriptionRuntimeRegistry,
  SubscriptionRuntimeService,
  type AcpSubscriptionSessionClientFactory,
  type AcpSubscriptionSessionTransport,
} from "../subscription-runtime-service.js";
import type { AcpSubscriptionPromptHandle } from "../acp-subscription-session-client.js";
import type { AcpSubscriptionProviderId } from "../../shared/acp-subscription.js";
import type { AcpSubscriptionMcpServerConfig } from "../acp-subscription-runtime-config.js";
import type { FeatureNamespaceHandle } from "../storage/feature-namespace.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { CodexAppServerClient } from "../codex-app-server-client.js";
import { RuntimeProcessFixture } from "./support/runtime-process.js";

const roots: string[] = [];

function testNamespace(root: string): FeatureNamespaceHandle {
  return {
    get dir(): string {
      return root;
    },
    async readJson<T>(_name: string, fallback: T): Promise<T> {
      return fallback;
    },
    async writeJson<T>(_name: string, _value: T): Promise<void> {},
    createFile: refuseNamespaceFileCreation,
    async childDir(name: string): Promise<string> {
      const directory = join(root, name);
      mkdirSync(directory, { recursive: true });
      return directory;
    },
  };
}

function configuredClient(provider: AcpSubscriptionProviderId, root: string): AcpSubscriptionRuntimeClient {
  return new AcpSubscriptionRuntimeClient({
    provider,
    runtimeHome: join(root, `client-${provider}-home`),
    workspaceDir: join(root, `client-${provider}-workspace`),
    runtimeTempDir: join(root, `client-${provider}-tmp`),
    executablePath: `C:\\approved\\${provider}.exe`,
    platform: "win32",
  });
}

class FakeSession implements AcpSubscriptionSessionTransport {
  readonly start = vi.fn(async (): Promise<unknown> => ({}));
  readonly cancelActivePrompt = vi.fn(async (): Promise<void> => {});
  readonly stop = vi.fn(async (): Promise<void> => {});

  async startPrompt(_input: { readonly text: string; readonly abortSignal?: AbortSignal }): Promise<AcpSubscriptionPromptHandle> {
    return {
      events: (async function* () {
        yield { type: "text_delta", text: "connected answer" } as const;
        yield { type: "message_complete", stopReason: "end_turn" } as const;
      })(),
      completion: Promise.resolve({ stopReason: "end_turn" }),
      cancel: async (): Promise<void> => {},
    };
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
  vi.restoreAllMocks();
});

describe("AcpSubscriptionRuntimeRegistry text sessions", () => {
  it("prepares an isolated v6 Grok runtime, streams through one session, and stops it with the registry", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-acp-registry-"));
    roots.push(root);
    const namespace = testNamespace(root);
    const sessions: FakeSession[] = [];
    const receivedOptions: Parameters<AcpSubscriptionSessionClientFactory>[0][] = [];
    const sessionClientFactory: AcpSubscriptionSessionClientFactory = (options) => {
      receivedOptions.push(options);
      const session = new FakeSession();
      sessions.push(session);
      return session;
    };
    const registry = await AcpSubscriptionRuntimeRegistry.create({
      namespace,
      configStore: new AcpSubscriptionRuntimeConfigStore(namespace),
      clients: {
        "kimi-code": configuredClient("kimi-code", root),
        "grok-build": configuredClient("grok-build", root),
      },
      sessionClientFactory,
    });
    const onHostRequest = vi.fn();

    const mcpServers: readonly AcpSubscriptionMcpServerConfig[] = [{
      name: "ave-subscription-tools",
      command: process.execPath,
      args: ["--ave-acp-mcp", "--stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    }];
    const session = await registry.openTextSession("grok-build", { onHostRequest, mcpServers });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.start).toHaveBeenCalledOnce();
    expect(receivedOptions[0]).toMatchObject({
      provider: "grok-build",
      resolveExecutable: expect.any(Function),
      runtimeHome: join(root, "acp-v8-grok-build-home"),
      workspaceDir: join(root, "acp-v8-grok-build-workspace"),
      runtimeTempDir: join(root, "acp-v8-grok-build-tmp"),
      mcpServers,
    });
    expect(receivedOptions[0]?.onHostRequest).toBe(onHostRequest);
    expect(readFileSync(join(root, "acp-v8-grok-build-home", "requirements.toml"), "utf8"))
      .toContain('auto_update = false');

    const events = [];
    for await (const event of session.streamTurn("hello")) events.push(event);
    expect(events).toEqual([
      { type: "text_delta", text: "connected answer" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await session.cancelActiveTurn();
    expect(sessions[0]?.cancelActivePrompt).toHaveBeenCalledOnce();

    await registry.stopAll();
    expect(sessions[0]?.stop).toHaveBeenCalledOnce();
  });
});

describe.each(["kimi-code", "grok-build"] as const)("a %s program the person updates", (provider) => {
  const installed = (path: string, time: number) => {
    writeFileSync(path, `fixture ${time}`, { mode: 0o755 });
    utimesSync(path, time, time);
  };

  // Real clients and registry; only the program itself is a stand-in.
  async function service() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-acp-service-")));
    roots.push(root);
    const namespace = testNamespace(root);
    const program = join(root, process.platform === "win32" ? "cli.exe" : "cli");
    installed(program, 1_700_000_000);
    const checks: string[] = [];
    let signedIn = true;
    const client = (name: AcpSubscriptionProviderId): AcpSubscriptionRuntimeClient => {
      const folder = (part: string) => {
        const path = join(root, `client-${name}-${part}`);
        mkdirSync(path);
        return path;
      };
      return new AcpSubscriptionRuntimeClient({
        provider: name, runtimeHome: folder("home"), workspaceDir: folder("workspace"), runtimeTempDir: folder("tmp"),
        executablePath: name === provider ? program : null,
        spawn: (_command, args) => {
          const child = new RuntimeProcessFixture();
          if (args.includes("--version")) {
            checks.push("version");
            setImmediate(() => { child.stdout.write("cli 1.0.0\n"); setImmediate(() => child.emit("close", 0)); });
          }
          if (args[0] === "logout") setImmediate(() => child.emit("close", 0));
          child.stdin.on("data", (chunk: Buffer) => {
            for (const line of String(chunk).split("\n").filter(Boolean)) {
              const { id, method } = JSON.parse(line) as { id: number; method: string };
              if (method === "authenticate" && !signedIn) {
                child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } })}\n`);
              } else {
                const result = method === "initialize" ? { authMethods: [{ id: provider === "kimi-code" ? "login" : "cached_token" }] } : {};
                child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
              }
            }
          });
          return child as unknown as ChildProcess;
        },
      });
    };
    const registry = await AcpSubscriptionRuntimeRegistry.create({
      namespace, configStore: new AcpSubscriptionRuntimeConfigStore(namespace),
      clients: { "kimi-code": client("kimi-code"), "grok-build": client("grok-build") },
      sessionClientFactory: () => new FakeSession(),
    });
    const created = await SubscriptionRuntimeService.create(async () => undefined, {
      claudeCodeReleaseFetch: vi.fn<typeof fetch>(), namespace, claimRuntimeDirectories: async () => undefined,
      codexClient: { stop: () => undefined } as unknown as CodexAppServerClient, acpRegistry: registry,
    });
    const turn = async () => { await (await created.openTextSession({ kind: "subscription", provider })).stop(); };
    return { program, checks, turn, status: () => created.getStatus(provider), logout: () => created.logout(provider), signOut: () => { signedIn = false; } };
  }

  it("answers the first turn after a restart, and the next one without a new check", async () => {
    const { turn, checks } = await service();
    await turn();
    await turn();
    expect(checks).toHaveLength(1);
  });

  it("answers the next turn after its file was replaced, with one new check", async () => {
    const { turn, checks, program, status } = await service();
    await turn();
    installed(program, 1_700_000_100);
    await turn();
    await turn();
    expect(checks).toHaveLength(2);
    await expect(status()).resolves.toMatchObject({ runtime: "ready", connection: "connected" });
  });

  it.runIf(provider === "grok-build")("is not offered as merely unproven after a sign-out, until its file changes", async () => {
    const { turn, logout, program, status } = await service();
    await turn();
    await logout();
    await expect(status()).resolves.toMatchObject({ connection: "signed-out" });
    await expect(turn()).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    installed(program, 1_700_000_100);
    await expect(status()).resolves.toMatchObject({ runtime: "unverified", connection: "unknown" });
  });

  it("refuses the turn when the new program finds no sign-in", async () => {
    const { turn, program, signOut } = await service();
    await turn();
    installed(program, 1_700_000_100);
    signOut();
    await expect(turn()).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
  });
});

it.runIf(canCreateSymlinks()).each(["kimi-code", "grok-build"] as const)("keeps the link the person picked for %s and follows it to a new version", async (provider) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-acp-picked-")));
  roots.push(root);
  const versions = ["1", "2"].map((name) => join(root, process.platform === "win32" ? `cli-${name}.exe` : `cli-${name}`)) as [string, string];
  for (const path of versions) writeFileSync(path, "fixture", { mode: 0o755 });
  const link = join(root, process.platform === "win32" ? "cli.exe" : "cli");
  symlinkSync(versions[0], link);
  for (const folder of ["home", "workspace", "tmp"]) mkdirSync(join(root, folder));
  const saved = new Map<string, unknown>();
  const namespace: FeatureNamespaceHandle = {
    ...testNamespace(root), dir: root,
    readJson: async <T>(name: string, fallback: T) => (saved.get(name) as T | undefined) ?? fallback,
    writeJson: async (name, value) => { saved.set(name, value); },
  };
  const client = (executablePath: string | null) => new AcpSubscriptionRuntimeClient({
    provider, executablePath, runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "tmp"),
    spawn: () => {
      const child = new RuntimeProcessFixture();
      setImmediate(() => { child.stdout.write("cli 1.0.0\n"); setImmediate(() => child.emit("close", 0)); });
      return child as unknown as ChildProcess;
    },
  });
  const configStore = new AcpSubscriptionRuntimeConfigStore(namespace);
  const picked = client(null);
  const registry = await AcpSubscriptionRuntimeRegistry.create({
    namespace, configStore, sessionClientFactory: () => new FakeSession(),
    clients: { "kimi-code": picked, "grok-build": picked },
  });
  await registry.setExecutable(provider, link);
  const restarted = client(await configStore.getExecutable(provider));
  await expect(restarted.checkedExecutable()).resolves.toBe(versions[0]);
  rmSync(link);
  symlinkSync(versions[1], link);
  rmSync(versions[0]);
  await expect(restarted.checkedExecutable()).resolves.toBe(versions[1]);
});
