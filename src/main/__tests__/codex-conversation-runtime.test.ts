import { configureSubscriptionProxy } from "../subscription-proxy.js";
import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();
vi.mock("../managed-child-processes.js", async original => (await import("../../__tests__/support/made-up-child.js")).withDirectTreeKill(await original()));
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));
import { RuntimeProcessFixture as FakeAppServerProcess } from "./support/runtime-process.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configureHostResources } from "../host-resources.js";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { makeRecordedSpawn } from "../../__tests__/test-helpers.js";
import { buildImagePreparationEntry } from "../../__tests__/support/image-preparation-runtime.js";
import {
  CodexConversationRuntime,
  attachCodexStdioTransport,
  CODEX_APP_SERVER_ARGV,
  CODEX_MAX_RPC_LINE_BYTES,
  CODEX_RPC_REQUEST_TIMEOUT_MS,
  isCodexAppServerRequestId,
  sanitizedCodexConversationEnvironment,
  type CodexConversationRuntimeOptions,
} from "../codex-conversation-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { arrivalBeforeCompletion } from "../../__tests__/support/arrival-before-completion.js";
import { advanceFakeClock, waitOnRealClock } from "../../__tests__/support/fake-clock-wait.js";
beforeEach(() => {
  vi.stubEnv("SystemRoot", "C:\\Windows");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
});
afterEach(() => { vi.unstubAllEnvs(); });
import { SUBSCRIPTION_TOOL_BRIDGE_CONTRACT } from "../../shared/subscription-runtime.js";
import { ViewImageTool } from "../../tools/file-tools.js";
import { createSubscriptionLlmProvider, serializeSubscriptionConversationPayload } from "../subscription-llm-provider.js";
import { MAX_SUBSCRIPTION_ATTACHMENT_BYTES, MAX_SUBSCRIPTION_PROMPT_ATTACHMENTS } from "../subscription-attachment-input.js";
import { SubscriptionRuntimeService, type AcpSubscriptionRuntimeRegistry } from "../subscription-runtime-service.js";
import type { CodexAppServerClient } from "../codex-app-server-client.js";
import { FallbackProvider } from "../../engine/llm/vercel/fallback-chain.js";
import { collectRoundStream } from "../../engine/turn/stream-collector.js";
import type { ProviderTransportDiagnostics } from "../../engine/llm/provider-error-diagnostics.js";
import * as managedChildProcesses from "../managed-child-processes.js";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import { makeConversationLoopDeps } from "../../engine/__tests__/conversation-loop-test-helpers.js";
import { createStepTracer } from "../../engine/telemetry/tracing.js";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { codexExecutableFixture, NATIVE_LOCATION_WAIT, NATIVE_PROBE_HEAVY_TIMEOUT_MS, normalizeFixtureAncestorPermissions } from "../../__tests__/support/native-executable.js";
import { createPrivateDirectory } from "../codex-executable-location.js";
import type { LLMProvider } from "../../engine/llm/types.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

// Release metadata is fetched only by real Linux publisher verification; these services never reach it.
const RELEASE_FETCH = (async () => { throw new Error("Unexpected release metadata request"); }) as unknown as typeof fetch;

vi.mock("node:child_process", async (importOriginal) =>
  (await import("../../__tests__/support/native-executable.js")).fakeFixtureAcl(await importOriginal()));

const imageRuntime = vi.hoisted(() => ({ directory: undefined as string | undefined }));
vi.mock("../main-paths.js", async (original) => {
  const paths = await original<typeof import("../main-paths.js")>();
  return { ...paths, get mainDir() { return imageRuntime.directory ?? paths.mainDir; } };
});

type Spawn = NonNullable<CodexConversationRuntimeOptions["spawn"]>;
type JsonRecord = Record<string, unknown>;


interface Harness {
  runtime: CodexConversationRuntime;
  child: FakeAppServerProcess;
  runtimeRoot: string;
  workspaceDir: string;
  spawnCalls: Array<{ command: string; args: ReadonlyArray<string>; options: SpawnOptions }>;
  messages: JsonRecord[];
  executable: string;
}

const harnesses: Harness[] = [];
const TEST_RUNTIME_PARENT = tmpdir();

async function createHarness(onMessage?: (message: JsonRecord, harness: Harness) => boolean | void,
  onPlanUsage?: CodexConversationRuntimeOptions["onPlanUsage"]): Promise<Harness> {
  const runtimeRoot = mkdtempSync(join(TEST_RUNTIME_PARENT, "ave-codex-conversation-runtime-"));
  if (process.platform !== "win32") normalizeFixtureAncestorPermissions(runtimeRoot);
  const runtimeHome = join(runtimeRoot, "home");
  const sqliteHome = join(runtimeRoot, "sqlite");
  const workspaceDir = join(runtimeRoot, "workspace");
  await createPrivateDirectory(runtimeHome);
  await createPrivateDirectory(sqliteHome);
  await createPrivateDirectory(workspaceDir);
  const { executable } = await codexExecutableFixture(runtimeHome);

  const child = new FakeAppServerProcess();
  const spawnCalls: Harness["spawnCalls"] = [];
  const messages: JsonRecord[] = [];
  const spawn: Spawn = makeRecordedSpawn(child as unknown as ChildProcess, spawnCalls);
  const runtime = new CodexConversationRuntime({
    runtimeHome,
    sqliteHome,
    workspaceDir,
    resolveRuntime: async () => {
      await programCheck?.();
      return { executable };
    },
    spawn,
    clientVersion: "test-version",
    onPlanUsage,
  });
  const harness = { runtime, child, runtimeRoot, workspaceDir, spawnCalls, messages, executable };
  child.stdin.on("data", (chunk: Buffer | string) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.trim()) continue;
      const message = JSON.parse(line) as JsonRecord;
      messages.push(message);
      const handled = onMessage?.(message, harness) === true;
      if (!handled && message.method === "windowsSandbox/readiness") {
        reply(child, requestId(message), { status: "ready" });
      }
    }
  });
  harnesses.push(harness);
  return harness;
}

function createInitializedHarness(onMessage: NonNullable<Parameters<typeof createHarness>[0]>) {
  return createHarness((message, current) => {
    if (message.method === "initialize") {
      reply(current.child, requestId(message), {});
      return;
    }
    return onMessage(message, current);
  });
}

function createTurnHarness(onMessage: NonNullable<Parameters<typeof createHarness>[0]>) {
  return createInitializedHarness((message, current) => {
    if (message.method === "thread/start") {
      reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      return;
    }
    return onMessage(message, current);
  });
}

function reply(child: FakeAppServerProcess, id: unknown, result: unknown): void {
  child.stdout.write(`${JSON.stringify({ id, result })}\n`);
}

function notify(child: FakeAppServerProcess, method: string, params: unknown): void {
  child.stdout.write(`${JSON.stringify({ method, params })}\n`);
}

function serverRequest(
  child: FakeAppServerProcess,
  id: string | number,
  method: string,
  params: unknown,
): void {
  child.stdout.write(`${JSON.stringify({ id, method, params })}\n`);
}

function methodMessages(harness: Harness, method: string): JsonRecord[] {
  return harness.messages.filter((message) => message.method === method);
}

function requestId(message: JsonRecord): number {
  expect(typeof message.id).toBe("number");
  return message.id as number;
}

// What the next start of the program waits for, in place of a real check.
let programCheck: (() => Promise<void>) | null = null;
afterEach(() => { programCheck = null; });

function holdExecutableVerification() {
  const entered = deferred<void>();
  const released = deferred<void>();
  programCheck = async () => {
    entered.resolve();
    await released.promise;
  };
  return {
    async advancePastPollingDeadline(completion: Promise<unknown>, signal: AbortSignal, checkWhileHeld?: () => void) {
      try {
        await arrivalBeforeCompletion(entered.promise, completion);
        await advanceFakeClock(NATIVE_LOCATION_WAIT.timeout + 1, signal);
        checkWhileHeld?.();
      } finally {
        released.resolve();
      }
    },
  };
}

async function createServiceForRuntimes(harness: Harness, runtimes: CodexConversationRuntime[]) {
  const audit = vi.fn();
  const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
    audit,
    namespace: {
      dir: harness.runtimeRoot,
      childDir: async (name) => {
        const directory = join(harness.runtimeRoot, name);
        mkdirSync(directory);
        return directory;
      },
      readJson: async (_name, fallback) => fallback,
      writeJson: async () => { throw new Error("Unexpected profile write"); },
      createFile: refuseNamespaceFileCreation,
    },
    codexClient: {
      getStatus: async () => ({ runtime: "ready", connection: "connected", planType: "plus", pendingLogin: null, pendingDeviceCode: null }),
      stop: vi.fn(),
    } as unknown as CodexAppServerClient,
    acpRegistry: { stopAll: async () => undefined } as unknown as AcpSubscriptionRuntimeRegistry,
    createCodexConversationRuntime: () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected runtime creation");
      return runtime;
    },
  });
  return { service, runtimes, audit };
}

afterEach(async () => {
  // The clock is restored here rather than in a test body. A body that outlives its timeout keeps running, and its own restore would
  // remove the next test's fake clock.
  vi.useRealTimers();
  for (const harness of harnesses.splice(0)) {
    harness.runtime.stop();
    harness.child.stdin.destroy();
    harness.child.stdout.destroy();
    harness.child.stderr.destroy();
    await cleanupTmpDir(harness.runtimeRoot);
  }
  if (imageRuntime.directory) {
    await cleanupTmpDir(imageRuntime.directory);
    imageRuntime.directory = undefined;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("app-server argv", () => {
  it.each(["win32", "darwin", "linux"] as const)("selects a frozen boundary for %s", async (platform) => {
    vi.resetModules();
    vi.stubGlobal("process", { ...process, platform });
    try {
      const { CODEX_APP_SERVER_ARGV: args } = await import("../codex-conversation-runtime.js");
      const override = 'windows.sandbox="unelevated"';
      expect(Object.isFrozen(args)).toBe(true);
      expect(args.filter((arg) => arg === override)).toHaveLength(platform === "win32" ? 1 : 0);
      if (platform === "win32") {
        expect(args[args.indexOf(override) - 1]).toBe("-c");
        expect(args.indexOf(override)).toBeLessThan(args.indexOf("--strict-config"));
      }
      expect(args).not.toContain('windows.sandbox="elevated"');
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("isCodexAppServerRequestId", () => {
  // Both Codex transports share this predicate. It is the only gate between a subprocess-supplied reverse-RPC id and code that echoes or forwards that id,
  // so the accepted set is pinned here rather than left to either call site.
  it("accepts integers and plain bounded strings", () => {
    expect(isCodexAppServerRequestId(0)).toBe(true);
    expect(isCodexAppServerRequestId(-7)).toBe(true);
    expect(isCodexAppServerRequestId("req-1")).toBe(true);
    expect(isCodexAppServerRequestId("a".repeat(512))).toBe(true);
  });

  it("rejects C0 control characters and DEL inside a string id", () => {
    expect(isCodexAppServerRequestId("req\u0000end")).toBe(false);
    expect(isCodexAppServerRequestId("req\u0007end")).toBe(false);
    expect(isCodexAppServerRequestId("req\u001bend")).toBe(false);
    expect(isCodexAppServerRequestId("req\nend")).toBe(false);
    expect(isCodexAppServerRequestId("req\u007fend")).toBe(false);
  });

  it("rejects over-long strings and non-integer or non-string values", () => {
    expect(isCodexAppServerRequestId("a".repeat(513))).toBe(false);
    expect(isCodexAppServerRequestId(1.5)).toBe(false);
    expect(isCodexAppServerRequestId(Number.NaN)).toBe(false);
    expect(isCodexAppServerRequestId(null)).toBe(false);
    expect(isCodexAppServerRequestId(undefined)).toBe(false);
    expect(isCodexAppServerRequestId({ id: "req-1" })).toBe(false);
  });
});

describe("native RPC timeout context", () => {
  // The first native admission in a file starts the memoized system-directory and current-account lookups as real processes.
  // On a loaded Windows runner that cold start has outlasted a whole test budget. Pay it here on the real clock with the native budget,
  // so no test below spends its budget on it under a fake clock.
  beforeAll(async () => {
    const home = mkdtempSync(join(TEST_RUNTIME_PARENT, "ave-codex-native-admission-"));
    try {
      if (process.platform !== "win32") normalizeFixtureAncestorPermissions(home);
      await codexExecutableFixture(home);
    } finally {
      await cleanupTmpDir(home);
    }
  }, NATIVE_PROBE_HEAVY_TIMEOUT_MS);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  // Clock advances stop once the test's signal aborts so a timed-out body cannot move a later test's clock.
  it.for(["initialize", "account/read", "thread/start", "turn/start"] as const)(
    "retains the actual unacknowledged %s operation and closes its transport",
    async (operation, { signal }) => {
      const gate = holdExecutableVerification();
      const requestReceived = deferred<void>();
      const harness = await createHarness((message, current) => {
        if (message.method === operation) { requestReceived.resolve(); return; }
        if (message.method === "initialize") reply(current.child, requestId(message), {});
        if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      });
      const pending = operation === "account/read"
        ? harness.runtime.verifyIsolation()
        : harness.runtime.startTurn({ text: "private request" });
      const arrival = arrivalBeforeCompletion(requestReceived.promise, pending);
      const failureReady = pending.catch((error: unknown) => error);
      await gate.advancePastPollingDeadline(pending, signal);
      await arrival;
      expect(methodMessages(harness, operation)).toHaveLength(1);
      await advanceFakeClock(CODEX_RPC_REQUEST_TIMEOUT_MS, signal);
      const failure = await failureReady;
      expect(failure).toMatchObject({ providerError: {
        transport: { phase: "rpc-timeout", kind: "timeout", operation },
      } });
      expect(JSON.stringify(failure)).not.toMatch(/private|requestId|params/);
      expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(harness.runtime.isTurnActive()).toBe(false);
    },
  );

  it("says that the configured proxy cannot be used instead of starting", async () => {
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080, auth: { username: "someone", password: "s3cret" } }]);
    onTestFinished(() => configureSubscriptionProxy(async () => [{ kind: "direct" }]));
    const harness = await createInitializedHarness(() => undefined);
    await expect(harness.runtime.startTurn({ text: "private request" })).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    await expect(harness.runtime.verifyIsolation()).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    expect(harness.spawnCalls).toHaveLength(0);
  });

  it("keeps an inherited proxy out of the child when Ave resolves a direct route", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const harness = await createInitializedHarness(() => undefined);
    harness.runtime.startTurn({ text: "private request" }).catch(() => undefined);
    await vi.waitFor(() => expect(harness.spawnCalls).toHaveLength(1));
    harness.runtime.stop();

    expect(Object.keys(harness.spawnCalls[0]?.options.env ?? {}).filter((name) => /proxy/iu.test(name))).toEqual([]);
  });

  it("starts the child on the proxy Ave resolved, not the inherited one", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080 }]);
    onTestFinished(() => { vi.unstubAllEnvs(); configureSubscriptionProxy(async () => [{ kind: "direct" }]); });
    const harness = await createInitializedHarness(() => undefined);
    harness.runtime.startTurn({ text: "private request" }).catch(() => undefined);
    await vi.waitFor(() => expect(harness.spawnCalls).toHaveLength(1));
    harness.runtime.stop();

    expect(harness.spawnCalls[0]?.options.env).toMatchObject({ HTTPS_PROXY: "http://proxy.test:8080" });
  });

  it("does not apply the RPC response deadline to an acknowledged running turn", async ({ signal }) => {
    const gate = holdExecutableVerification();
    const turnStarted = deferred<void>();
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        turnStarted.resolve();
      }
    });
    const settled = vi.fn();
    const pending = harness.runtime.startTurn({ text: "continue normally" }).then((result) => { settled(); return result; });
    const arrival = arrivalBeforeCompletion(turnStarted.promise, pending);
    await gate.advancePastPollingDeadline(pending, signal);
    await arrival;
    await advanceFakeClock(CODEX_RPC_REQUEST_TIMEOUT_MS * 2, signal);
    expect(settled).not.toHaveBeenCalled();
    expect(harness.child.kill).not.toHaveBeenCalled();
    notify(harness.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await expect(pending).resolves.toMatchObject({ status: "completed", turnId: "turn-1" });
  });

  it("writes an actual missing RPC response through the provider and collector to the error trace", async ({ signal }) => {
    const gate = holdExecutableVerification();
    const turnStarted = deferred<void>();
    const verification = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "account/read") reply(current.child, requestId(message), { account: { type: "chatgpt" } });
    });
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method === "turn/start") turnStarted.resolve();
    });
    const { service, audit } = await createServiceForRuntimes(harness, [verification.runtime, harness.runtime]);
    try {
      const provider = createSubscriptionLlmProvider({ selection: { kind: "subscription", provider: "codex" }, service });
      const deps = makeConversationLoopDeps();
      const getSetting = deps.settingsService.get;
      vi.spyOn(deps.settingsService, "get").mockImplementation((key) => key === "llm"
        ? { ...getSetting("llm"), activeChatRuntime: provider.subscriptionRuntime }
        : getSetting(key));
      const loop = new ConversationLoop(deps);
      (loop as { provider: LLMProvider | null }).provider = provider;
      const exporter = new InMemorySpanExporter();
      const spanProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
      const tracer = createStepTracer("rpc-timeout", spanProvider.getTracer("test"));
      loop.setTracer(tracer);
      const pending = loop.runTurn("private-user-input", undefined, undefined, { ...userKeyboardTurn() });
      const arrival = arrivalBeforeCompletion(turnStarted.promise, pending);
      await gate.advancePastPollingDeadline(pending, signal);
      await arrival;
      await advanceFakeClock(CODEX_RPC_REQUEST_TIMEOUT_MS, signal);
      await expect(pending).resolves.toMatchObject({ stopReason: "stream-error" });
      const events = exporter.getFinishedSpans().flatMap(span => span.events);
      expect(events).toContainEqual(expect.objectContaining({
        name: "ave.step", attributes: expect.objectContaining({ "ave.step": "LLM_STREAM_ERROR" }),
      }));
      const raw = JSON.stringify(events);
      expect(raw).not.toContain("providerError");
      expect(raw).not.toContain("private-user-input");
      await spanProvider.shutdown();
      expect(audit).toHaveBeenCalledExactlyOnceWith({ provider: "codex", outcome: "session-failed" });
      expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      await service.stop();
    }
  });
});

describe("CodexConversationRuntime", () => {
  it("observes account quota notifications without treating them as turn-scoped usage", async () => {
    const records = JSON.parse(readFileSync(new URL("./fixtures/subscription-plan-usage-events.json", import.meta.url), "utf8"));
    const onPlanUsage = vi.fn();
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "account/read") {
        reply(current.child, requestId(message), { account: { type: "chatgpt" } });
        notify(current.child, records.accountUpdated.method, records.accountUpdated.params);
      }
    }, onPlanUsage);
    await expect(harness.runtime.verifyIsolation()).resolves.toBeUndefined();
    expect(onPlanUsage).toHaveBeenCalledWith([
      { id: "codex:primary", usedPercent: 31, resetsAt: 1730948100000, windowDurationMins: 15 },
    ]);
    expect(harness.runtime.isTurnActive()).toBe(false);
    notify(harness.child, "account/rateLimits/updated", { rateLimits: { limitId: "codex", secondary: null } });
    expect(onPlanUsage).toHaveBeenLastCalledWith([{ id: "codex:secondary", removed: true }]);
    onPlanUsage.mockClear();
    notify(harness.child, "account/rateLimits/updated", { rateLimits: { limitId: "other" } });
    expect(onPlanUsage).not.toHaveBeenCalled();
    onPlanUsage.mockImplementation(() => { throw new Error("Observer failed"); });
    expect(() => notify(harness.child, records.accountUpdated.method, records.accountUpdated.params)).not.toThrow();
  });

  it("releases executable verification when a held assertion fails", async ({ signal }) => {
    vi.useFakeTimers();
    const gate = holdExecutableVerification();
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "account/read") reply(current.child, requestId(message), { account: { type: "chatgpt" } });
    });
    const pending = harness.runtime.verifyIsolation();
    const failure = new Error("Held assertion failed");
    await expect(gate.advancePastPollingDeadline(pending, signal, () => { throw failure; })).rejects.toBe(failure);
    await expect(pending).resolves.toBeUndefined();
    expect(harness.spawnCalls).toHaveLength(1);
  });

  it("rejects a non-string method envelope before it can consume a pending response", async () => {
    const harness = await createHarness((message, current) => {
      if (message.method !== "initialize") return;
      current.child.stdout.write(`${JSON.stringify({
        id: requestId(message),
        method: 7,
        result: {},
      })}\n`);
      reply(current.child, requestId(message), {});
      return true;
    });

    await expect(harness.runtime.startTurn({ text: "Do not accept a malformed response." })).rejects.toMatchObject({
      code: "codex-runtime-start-failed",
      providerError: {
        transport: { phase: "stdout-parse", kind: "protocol" },
      },
    });
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("distinguishes a running process error from a start failure after initialization", async () => {
    vi.spyOn(managedChildProcesses, "forceKillManagedChildProcess").mockImplementation(() => undefined);
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") {
        current.child.pid = MADE_UP_PID;
        reply(current.child, requestId(message), {});
      }
      if (message.method === "thread/start") {
        current.child.emit("error", new Error("secret signal-delivery error"));
      }
    });
    await expect(harness.runtime.startTurn({ text: "private prompt" })).rejects.toMatchObject({
      code: "codex-runtime-start-failed",
      providerError: {
        origin: "unknown", classification: "unknown", messagePreview: "subscription runtime transport failure",
        transport: { phase: "process-error", kind: "process" },
      },
    });
    expect(methodMessages(harness, "initialized")).toHaveLength(1);
  });

  it.each([
    { phase: "stdout-parse", kind: "protocol", trigger: (child: FakeAppServerProcess) => child.stdout.write("secret invalid JSON\n") },
    { phase: "stdout-frame", kind: "protocol", trigger: (child: FakeAppServerProcess) => child.stdout.write("x".repeat(CODEX_MAX_RPC_LINE_BYTES + 1)) },
    { phase: "stdout-read", kind: "process", trigger: (child: FakeAppServerProcess) => child.stdout.emit("error", new Error("secret stdout")) },
    { phase: "stdin-write", kind: "process", trigger: (child: FakeAppServerProcess) => child.stdin.emit("error", new Error("secret stdin")) },
    { phase: "stderr-read", kind: "process", trigger: (child: FakeAppServerProcess) => child.stderr.emit("error", new Error("secret stderr")) },
    { phase: "process-start", kind: "process", trigger: (child: FakeAppServerProcess) => child.emit("error", new Error("secret executable")) },
    { phase: "process-exit", kind: "process", exitCode: 1, signal: null, trigger: (child: FakeAppServerProcess) => child.emit("exit", 1, null) },
    { phase: "process-exit", kind: "process", exitCode: null, signal: "SIGKILL", trigger: (child: FakeAppServerProcess) => child.emit("exit", null, "SIGKILL") },
  ] as const)("preserves $phase process diagnostics without runtime text", ({ trigger, ...transport }) => {
    const child = new FakeAppServerProcess();
    if (transport.phase === "process-start") child.pid = undefined;
    const aborted = vi.fn();
    attachCodexStdioTransport(child as unknown as Parameters<typeof attachCodexStdioTransport>[0], vi.fn(), aborted);
    child.stderr.write("secret authentication and prompt\n");
    expect(aborted).not.toHaveBeenCalled();
    trigger(child);
    expect(aborted).toHaveBeenCalledExactlyOnceWith(
      transport.phase === "process-start" ? "codex-runtime-start-failed" : "codex-operation-failed",
      { origin: "unknown", classification: "unknown", messagePreview: "subscription runtime transport failure", transport },
    );
    expect(JSON.stringify(aborted.mock.calls)).not.toContain("secret");
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });

  it.each([
    { phase: "process-exit", kind: "process", exitCode: null, signal: "SIGKILL" },
    { phase: "stdout-parse", kind: "protocol" },
    { phase: "turn-completion", kind: "server", statusCode: 503 },
  ] satisfies ProviderTransportDiagnostics[])("carries $phase failure through the service and provider to the collector", async (transport) => {
    const verification = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "account/read") reply(current.child, requestId(message), { account: { type: "chatgpt" } });
    });
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method !== "turn/start") return;
      current.child.stderr.write("secret runtime stderr\n");
      if (transport.phase === "process-exit") current.child.emit("exit", transport.exitCode, transport.signal);
      else if (transport.phase === "stdout-parse") current.child.stdout.write("secret malformed response\n");
      else {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "turn/completed", { threadId: "thread-1", turn: {
          id: "turn-1", status: "failed", error: { statusCode: 503, message: "secret server failure" },
        } });
      }
    });
    const reverification = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "account/read") reply(current.child, requestId(message), { account: { type: "chatgpt" } });
    });
    const nextRuntime = await createHarness();
    const { service, runtimes, audit } = await createServiceForRuntimes(harness, [
      verification.runtime, harness.runtime, reverification.runtime, nextRuntime.runtime,
    ]);
    try {
      const provider = createSubscriptionLlmProvider({ selection: { kind: "subscription", provider: "codex" }, service });
      const result = await collectRoundStream({
        provider, model: "default", systemPrompt: "private system prompt",
        messages: [{ role: "user", content: "private user prompt" }], toolSchemas: [],
        llmSettings: { streamSmoothing: "none", enableThinking: false },
      });
      expect(result).toMatchObject({ kind: "stream_error", classification: "unknown", providerError: { transport } });
      expect(result).toHaveProperty("userMessage", expect.stringContaining("Subscription runtime could not complete."));
      expect(JSON.stringify(result)).not.toMatch(/secret|private/);
      expect(methodMessages(harness, "turn/start")).toHaveLength(1);
      expect(audit).toHaveBeenCalledExactlyOnceWith({ provider: "codex", outcome: "session-failed" });
      expect(methodMessages(reverification, "account/read")).toHaveLength(0);
      const nextSession = await service.openTextSession({ kind: "subscription", provider: "codex" });
      expect(methodMessages(reverification, "account/read")).toHaveLength(1);
      expect(runtimes).toHaveLength(0);
      await nextSession.stop();
    } finally {
      await service.stop();
    }
  });

  const signedInHarness = () => createHarness((message, current) => {
    if (message.method === "initialize") reply(current.child, requestId(message), {});
    if (message.method === "account/read") reply(current.child, requestId(message), { account: { type: "chatgpt" } });
  });
  const turnHarness = (
    beforeReply: readonly (readonly [string, JsonRecord])[],
    records: readonly (readonly [string, JsonRecord])[],
    turn: JsonRecord,
  ) => createHarness((message, current) => {
    if (message.method === "initialize") reply(current.child, requestId(message), {});
    if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
    if (message.method !== "turn/start") return;
    const identity = { threadId: "thread-1", turnId: "turn-1" };
    for (const [method, payload] of beforeReply) notify(current.child, method, { ...identity, ...payload });
    reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
    // Let the response bind the turn, as it does before a model can answer.
    setImmediate(() => {
      for (const [method, payload] of records) notify(current.child, method, { ...identity, ...payload });
      notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", ...turn } });
    });
  });

  // One turn from App Server records through the runtime, the service and the provider to the conversation collector.
  async function collectTurn(
    beforeReply: readonly (readonly [string, JsonRecord])[],
    records: readonly (readonly [string, JsonRecord])[],
    turn: JsonRecord = { status: "completed" },
  ) {
    const verification = await signedInHarness();
    const harness = await turnHarness(beforeReply, records, turn);
    const { service, runtimes } = await createServiceForRuntimes(harness, [verification.runtime, harness.runtime]);
    const textDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    try {
      const provider = createSubscriptionLlmProvider({
        selection: { kind: "subscription", provider: "codex" },
        service,
      });
      const result = await collectRoundStream({
        provider,
        model: "default",
        systemPrompt: "Keep the response formatting.",
        messages: [{ role: "user", content: "Return the formatted response." }],
        toolSchemas: [],
        llmSettings: { streamSmoothing: "none", enableThinking: true },
        onTextDelta: (delta) => textDeltas.push(delta),
        onReasoningDelta: (delta) => reasoningDeltas.push(delta),
      });
      expect(runtimes).toHaveLength(0);
      expect(methodMessages(harness, "turn/start")).toHaveLength(1);
      expect(harness.child.kill).toHaveBeenCalled();
      return { result, textDeltas, reasoningDeltas };
    } finally {
      await service.stop();
    }
  }
  const partial = (itemId: string, delta: string) => ["item/agentMessage/delta", { itemId, delta }] as const;
  const complete = (id: string, text: string) => ["item/completed", { item: { id, type: "agentMessage", text, phase: null } }] as const;

  it.each([
    { label: "complete fragments", text: ["alpha\n \tbeta\r\n\ngamma "], reasoning: ["first\n\tsecond\r\n third "] },
    {
      label: "split whitespace fragments",
      text: ["alpha", "\n", " ", "\t", "beta", "\r\n", "\n", "gamma", " "],
      reasoning: ["first", "\n", "\t", "second", "\r\n", " ", "third", " "],
    },
    { label: "only whitespace fragments", text: ["\n", " ", "\t", "\r\n"], reasoning: ["\t", "\n", " "] },
  ])("preserves $label through the runtime, provider and conversation collector", async ({ text, reasoning }) => {
    const items = [
      { id: "message-1", type: "agentMessage", text: text.join(""), phase: null, memoryCitation: null },
      { id: "reasoning-1", type: "reasoning", summary: [reasoning.join("")], content: [] },
    ];
    const { result, textDeltas, reasoningDeltas } = await collectTurn(
      text.map((delta) => partial("message-1", delta)),
      [
        ...reasoning.map((delta) => ["item/reasoning/summaryTextDelta", { itemId: "reasoning-1", summaryIndex: 0, delta }] as const),
        ...items.map((item) => ["item/completed", { item }] as const),
      ],
      { status: "completed", items },
    );
    expect(result).toMatchObject({ kind: "ok", text: text.join(""), thought: reasoning.join(""), stopReason: "end_turn" });
    expect(textDeltas).toEqual(text);
    expect(reasoningDeltas).toEqual(reasoning);
  });

  it.each([
    { label: "adds an answer that came only whole", records: [complete("m1", "whole")], text: "whole" },
    { label: "adds the missing end", records: [partial("m1", "one "), complete("m1", "one two")], text: "one two" },
    { label: "replaces wrong text", records: [complete("m1", "kept "), partial("m2", "wrong"), complete("m2", "right")], text: "kept right" },
    {
      label: "keeps two messages apart and shows a repeated one once",
      records: [partial("m1", "one "), complete("m1", "one "), complete("m1", "one "), partial("m1", "one "), partial("m2", "two"), complete("m2", "two")],
      text: "one two",
    },
    {
      label: "drops the half message of an announced retry",
      records: [
        complete("m1", "kept "), partial("m2", "half"),
        ["error", { willRetry: true, error: { message: "Reconnecting... 1/5" } }] as const,
      ],
      text: "kept ",
    },
    { label: "drops the half message of a silent retry", records: [partial("m1", "half"), partial("m2", "wh"), complete("m2", "whole")], text: "whole" },
  ])("$label", async ({ records, text }) => {
    const { result } = await collectTurn([], records);
    expect(result).toMatchObject({ kind: "ok", text, stopReason: "end_turn" });
  });

  it.each([
    { codexErrorInfo: "usageLimitExceeded", code: "subscription-usage-limit" },
    { codexErrorInfo: "unauthorized", code: "subscription-sign-in-rejected" },
    { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }, code: "subscription-sign-in-rejected" },
    { codexErrorInfo: "cyberPolicy", code: "subscription-request-declined" },
    { codexErrorInfo: "modelNotFound", code: "subscription-model-not-supported" },
  ])("names $code from $codexErrorInfo and sends the message once", async ({ codexErrorInfo, code }) => {
    const { result } = await collectTurn([], [], { status: "failed", error: { message: "private detail", codexErrorInfo } });
    expect(result).toMatchObject({ kind: "stream_error", providerError: { providerCode: code, isRetryable: false } });
    expect(JSON.stringify(result)).not.toContain("private detail");
  });

  it("sends the message again after a short rate limit", async () => {
    const verification = await signedInHarness();
    const limited = await turnHarness([], [], {
      status: "failed", error: { message: "private detail", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
    });
    const answering = await turnHarness([], [partial("m1", "answer"), complete("m1", "answer")], { status: "completed" });
    const { service } = await createServiceForRuntimes(answering, [verification.runtime, limited.runtime, answering.runtime]);
    try {
      const provider = createSubscriptionLlmProvider({ selection: { kind: "subscription", provider: "codex" }, service });
      const result = await collectRoundStream({
        provider: new FallbackProvider(provider, [], () => ""), model: "default", systemPrompt: "Answer.",
        messages: [{ role: "user", content: "Hello" }], toolSchemas: [], llmSettings: { streamSmoothing: "none", enableThinking: false },
      });
      expect(result).toMatchObject({ kind: "ok", text: "answer" });
      expect([limited, answering].map((harness) => methodMessages(harness, "turn/start").length)).toEqual([1, 1]);
    } finally {
      await service.stop();
    }
  });

  it.each(["", "stream disconnected before completion: "])("keeps an answer cut at the output limit and says so (%j)", async (prefix) => {
    const { result } = await collectTurn([], [partial("m1", "cut ans")], {
      status: "failed", error: { message: `${prefix}Incomplete response returned, reason: max_output_tokens`, codexErrorInfo: "other" },
    });
    expect(result).toMatchObject({ kind: "ok", text: "cut ans", stopReason: "max_tokens" });
  });

  it.each(["item/agentMessage/delta", "item/reasoning/summaryTextDelta"])(
    "keeps byte and metadata bounds for %s",
    async (method) => {
      const deltas: string[] = [];
      const accepted = [" ".repeat(256_000), "\u00a0".repeat(128_000), "é".repeat(128_000)];
      const harness = await createHarness((message, current) => {
        if (message.method === "initialize") reply(current.child, requestId(message), {});
        if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
        if (message.method !== "turn/start") return;
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        // Let the response bind the authoritative turn before testing mismatches.
        setImmediate(() => {
          const payload = { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", summaryIndex: 0, delta: "\n" };
          for (const field of ["threadId", "turnId", "itemId"]) {
            for (const invalid of ["", " \t\n", "bad\nid", "x".repeat(513), null, 7]) {
              notify(current.child, method, { ...payload, [field]: invalid });
            }
          }
          notify(current.child, method, { ...payload, threadId: "other-thread" });
          notify(current.child, method, { ...payload, turnId: "other-turn" });
          if (method === "item/reasoning/summaryTextDelta") {
            for (const summaryIndex of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1]) {
              notify(current.child, method, { ...payload, summaryIndex });
            }
          }
          for (const delta of ["", null, 42, {}, [], ...accepted.map((value) => `${value} `)]) {
            notify(current.child, method, { ...payload, delta });
          }
          for (const delta of accepted) notify(current.child, method, { ...payload, delta });
          notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
          notify(current.child, method, payload);
        });
      });

      await expect(harness.runtime.startTurn({ text: "Preserve bounded fragments." }, {
        onTextDelta: ({ delta }) => deltas.push(delta),
        onReasoningDelta: ({ delta }) => deltas.push(delta),
      })).resolves.toMatchObject({ status: "completed" });
      expect(deltas).toHaveLength(accepted.length);
      for (const [index, expected] of accepted.entries()) expect(deltas[index]).toBe(expected);
    },
  );

  it.each(["", " \t\r\n"])("still rejects a blank complete input %j before spawning", async (text) => {
    const harness = await createHarness();
    await expect(harness.runtime.startTurn({ text })).rejects.toMatchObject({ code: "codex-operation-failed" });
    expect(harness.spawnCalls).toHaveLength(0);
  });

  it("initializes an isolated blank-workspace thread and streams text and reasoning through callbacks", async () => {
    const textDeltas: unknown[] = [];
    const reasoningDeltas: unknown[] = [];
    const completions: unknown[] = [];
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") {
        reply(current.child, requestId(message), { userAgent: "test" });
        return;
      }
      if (message.method === "thread/start") {
        reply(current.child, requestId(message), { thread: { id: "thread-1" } });
        return;
      }
      if (message.method === "turn/start") {
        // Notifications can arrive before the turn/start response. The client must correlate them to the pending active turn without losing deltas.
        notify(current.child, "item/agentMessage/delta", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "Hello ",
        });
        notify(current.child, "item/reasoning/summaryTextDelta", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "reasoning-1",
          delta: "Checking context",
          summaryIndex: 0,
        });
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "item/agentMessage/delta", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "world",
        });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    const result = await harness.runtime.startTurn(
      { text: "Say hello", model: "gpt-5.4" },
      {
        onTextDelta: (event) => textDeltas.push(event),
        onReasoningDelta: (event) => reasoningDeltas.push(event),
        onTurnCompleted: (event) => completions.push(event),
      },
    );

    expect(result).toEqual({ threadId: "thread-1", turnId: "turn-1", status: "completed" });
    expect(textDeltas).toEqual([
      { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "Hello " },
      { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "world" },
    ]);
    expect(reasoningDeltas).toEqual([
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "reasoning-1",
        delta: "Checking context",
        summaryIndex: 0,
      },
    ]);
    expect(completions).toEqual([result]);

    expect(harness.spawnCalls).toHaveLength(1);
    expect(harness.spawnCalls[0]?.args).toBe(CODEX_APP_SERVER_ARGV);
    expect(harness.spawnCalls[0]).toMatchObject({
      command: harness.executable,
      options: {
        cwd: harness.workspaceDir,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    });
    expect(harness.spawnCalls[0]?.args).toEqual([
      "app-server",
      "-c",
      'cli_auth_credentials_store="file"',
      "-c",
      'web_search="disabled"',
      ...(process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : []),
      "--strict-config",
      "--disable",
      "plugins",
      "--disable",
      "remote_control",
      "--disable",
      "remote_plugin",
      "--disable",
      "hooks",
      ...[
        "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access",
        "code_mode", "computer_use", "goals", "image_generation", "multi_agent",
        "shell_snapshot", "shell_tool", "shell_zsh_fork", "unified_exec",
        "skill_mcp_dependency_install", "skill_search", "sleep_tool", "tool_suggest",
        "view_image", "workspace_dependencies",
      ].flatMap((feature) => ["--disable", feature]),
      "--listen",
      "stdio://",
    ]);

    const initializedIndex = harness.messages.findIndex((message) => message.method === "initialized");
    const threadStart = methodMessages(harness, "thread/start")[0];
    const turnStart = methodMessages(harness, "turn/start")[0];
    expect(initializedIndex).toBeGreaterThan(harness.messages.findIndex((message) => message.method === "initialize"));
    expect(threadStart?.params).toMatchObject({
      model: "gpt-5.4",
      cwd: harness.workspaceDir,
      environments: [],
      config: { include_permissions_instructions: false },
      approvalPolicy: "untrusted",
      sandbox: "read-only",
      ephemeral: true,
    });
    expect(turnStart?.params).toMatchObject({
      threadId: "thread-1",
      model: "gpt-5.4",
      approvalPolicy: "untrusted",
      cwd: harness.workspaceDir,
      environments: [],
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
      input: [{ type: "text", text: "Say hello" }],
    });
    expect(JSON.stringify({ threadStart, turnStart })).not.toContain("workspace-write");
    expect(JSON.stringify({ threadStart, turnStart })).not.toContain("writableRoots");
    expect(JSON.stringify({ threadStart, turnStart })).not.toContain("danger-full-access");
    expect(methodMessages(harness, "windowsSandbox/setupStart")).toHaveLength(0);
  });

  it("counts an exact usage snapshot with a null window and rejects malformed replacements", async () => {
    const harness = await createTurnHarness((message, current) => {
      if (message.method !== "turn/start") return;
      reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
      for (const [modelContextWindow, inputTokens] of [[null, 17], [0, 64], ["128000", 80], [null, -1]] as const) {
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: { modelContextWindow, last: { inputTokens, outputTokens: 9, totalTokens: inputTokens + 9 } },
        });
      }
      notify(current.child, "turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      });
    });

    const result = await harness.runtime.startTurn({ text: "Count tokens without a window." });
    expect(result.tokenUsage).toStrictEqual({ inputTokens: 17, outputTokens: 9, totalTokens: 26 });
  });

  it("keeps only the newest exact Codex last usage snapshot across the turn/start reply race", async () => {
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "other-thread",
          turnId: "turn-1",
          tokenUsage: { last: { inputTokens: 800, outputTokens: 80, totalTokens: 880 } },
        });
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "thread-1",
          turnId: "historic-turn",
          tokenUsage: { last: { inputTokens: 700, outputTokens: 70, totalTokens: 770 } },
        });
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: { last: { inputTokens: -1, outputTokens: 2, totalTokens: 1 } },
        });
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: { inputTokens: 4_000, outputTokens: 400, totalTokens: 4_400 },
            last: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
          },
        });
        notify(current.child, "thread/tokenUsage/updated", {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: { inputTokens: 9_999, outputTokens: 999, totalTokens: 10_998 },
            last: {
              inputTokens: 17,
              outputTokens: 9,
              totalTokens: 31,
              cachedInputTokens: 11,
              cacheWriteInputTokens: 2,
              reasoningOutputTokens: 5,
            },
            modelContextWindow: 128_000,
          },
        });
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    const result = await harness.runtime.startTurn({ text: "Record only this turn's token use." });
    notify(harness.child, "thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: "turn-1",
      tokenUsage: { last: { inputTokens: 500, outputTokens: 50, totalTokens: 550 } },
    });

    expect(result).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      status: "completed",
      tokenUsage: {
        inputTokens: 17,
        outputTokens: 9,
        totalTokens: 31,
        cachedInputTokens: 11,
        cacheWriteInputTokens: 2,
        reasoningOutputTokens: 5,
        modelContextWindow: 128_000,
      },
    });
  });

  it("stages a subscription image as localImage bytes and removes it after completion", async () => {
    let stagedPath: string | undefined;
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        const input = (message.params as { input?: Array<{ type?: string; path?: string }> }).input;
        stagedPath = input?.find((part) => part.type === "localImage")?.path;
        expect(stagedPath).toBeTruthy();
        expect(readFileSync(stagedPath as string)).toEqual(Buffer.from("iVBORw0KGgo=", "base64"));
        expect(JSON.stringify(message)).not.toContain("iVBORw0KGgo=");
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    await expect(harness.runtime.startTurn({
      text: "Inspect this image.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    })).resolves.toMatchObject({ status: "completed" });
    await vi.waitFor(() => expect(existsSync(stagedPath as string)).toBe(false), NATIVE_LOCATION_WAIT);
  });

  it("frames governed image results with original user pixels in order and cleans staged files", async () => {
    imageRuntime.directory = await buildImagePreparationEntry("codex-conversation-image-runtime");
    const red = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const blue = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
    const green = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==";
    const stagedPaths: string[] = [];
    const stagedImages: Buffer[] = [];
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method !== "turn/start") return;
      const turnParams = message.params as { input: Array<{ type: string; text?: string; path?: string }>; cwd: string; environments: unknown[]; sandboxPolicy: { networkAccess: boolean } };
      const inputImages = turnParams.input.filter((part) => part.type === "localImage");
      expect(inputImages).toHaveLength(3);
      stagedPaths.push(...inputImages.map((part) => part.path!));
      stagedImages.push(...stagedPaths.map((path) => readFileSync(path)));
      const text = turnParams.input.find((part) => part.type === "text")?.text ?? "";
      const requestJson = text.match(/<ave-request-json>\s*([\s\S]*?)\s*<\/ave-request-json>/)?.[1];
      const rows = JSON.parse(requestJson!).messages;
      expect(rows.filter((row: { role: string }) => row.role === "tool_result").map((row: { toolUseId: string; image: { attachmentIndex: number } }) => [row.toolUseId, row.image.attachmentIndex])).toEqual([
        ["red-call", 1], ["blue-call", 2],
      ]);
      for (const data of [red, blue, green, redResult.image!.data, blueResult.image!.data]) expect(JSON.stringify(message)).not.toContain(data);
      expect(turnParams.cwd).toBe(current.workspaceDir);
      expect(turnParams.environments).toEqual([]);
      expect(turnParams.sandboxPolicy.networkAccess).toBe(false);
      reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
      notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    });
    const projectDir = join(harness.runtimeRoot, "project");
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, "red.png"), Buffer.from(red, "base64"));
    writeFileSync(join(projectDir, "blue.png"), Buffer.from(blue, "base64"));
    const tool = new ViewImageTool();
    const context = { cwd: projectDir, extraAllowedDirectories: [], metadata: {} };
    const redResult = await tool.execute({ path: "red.png" }, context);
    const blueResult = await tool.execute({ path: "blue.png" }, context);
    expect(redResult.isError, redResult.output).toBeFalsy();
    expect(blueResult.isError, blueResult.output).toBeFalsy();
    expect(redResult.image).toMatchObject({ mimeType: "image/png", width: 1, height: 1 });
    expect(blueResult.image).toMatchObject({ mimeType: "image/png", width: 1, height: 1 });
    const denied = await tool.execute({ path: "../outside.png" }, context);
    expect(denied.isError).toBe(true);
    expect(denied.image).toBeUndefined();
    const payload = serializeSubscriptionConversationPayload({
      model: "default", systemPrompt: "Use the governed host tools.",
      messages: [
        { role: "user", content: [{ type: "image", image: `data:image/png;base64,${green}` }] },
        { role: "assistant", content: "", toolCalls: [
          { id: "red-call", name: "view_image", input: { path: "red.png" } },
          { id: "blue-call", name: "view_image", input: { path: "blue.png" } },
        ] },
        { role: "tool_result", toolUseId: "red-call", toolName: "view_image", content: redResult.output, image: redResult.image },
        { role: "tool_result", toolUseId: "blue-call", toolName: "view_image", content: blueResult.output, image: blueResult.image },
      ],
    });
    await expect(harness.runtime.startTurn(payload)).resolves.toMatchObject({ status: "completed" });
    // User bytes remain untouched; governed images may be re-encoded, so their contract is the decoded pixels and attachment order, not PNG compression.
    expect(stagedImages[0]).toEqual(Buffer.from(green, "base64"));
    const stagedPixels = [];
    for (const image of stagedImages) {
      const decoded = await sharp(image, { failOn: "warning" }).raw().toBuffer({ resolveWithObject: true });
      expect(decoded.info).toMatchObject({ width: 1, height: 1, channels: 4 });
      stagedPixels.push([...decoded.data]);
    }
    expect(stagedPixels).toEqual([[0, 255, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255]]);
    await vi.waitFor(() => expect(stagedPaths.every((path) => !existsSync(path))).toBe(true), NATIVE_LOCATION_WAIT);
    expect(readFileSync(join(projectDir, "red.png"))).toEqual(Buffer.from(red, "base64"));
    expect(readFileSync(join(projectDir, "blue.png"))).toEqual(Buffer.from(blue, "base64"));
  });

  it("rejects unprojected native image counts above the limit before spawning", async () => {
    const harness = await createHarness();
    await expect(harness.runtime.startTurn({
      text: "Inspect the loaded images.",
      attachments: Array.from({ length: MAX_SUBSCRIPTION_PROMPT_ATTACHMENTS + 1 }, () => ({
        type: "image" as const, mimeType: "image/png" as const, data: "iVBORw0KGgo=",
      })),
    })).rejects.toMatchObject({ code: "subscription-attachment-too-large" });
    expect(harness.spawnCalls).toHaveLength(0);
  });

  it("rejects unprojected native image bytes above the limit before staging", async () => {
    const harness = await createHarness();
    const bytes = Buffer.alloc(Math.floor(MAX_SUBSCRIPTION_ATTACHMENT_BYTES / 2) + 1);
    Buffer.from("iVBORw0KGgo=", "base64").copy(bytes);
    const data = bytes.toString("base64");
    await expect(harness.runtime.startTurn({
      text: "Inspect the loaded images.",
      attachments: Array.from({ length: 2 }, () => ({ type: "image" as const, mimeType: "image/png" as const, data })),
    })).rejects.toMatchObject({ code: "subscription-attachment-too-large" });
    expect(harness.spawnCalls).toHaveLength(0);
  });

  it.each(["count", "bytes"] as const)("stages a projected request with a recoverable tool image %s overflow", async (limit) => {
    const bytes = limit === "bytes"
      ? Buffer.alloc(Math.floor(MAX_SUBSCRIPTION_ATTACHMENT_BYTES / 2) + 1)
      : Buffer.from("iVBORw0KGgo=", "base64");
    Buffer.from("iVBORw0KGgo=", "base64").copy(bytes);
    const data = bytes.toString("base64");
    const userImageCount = limit === "count" ? MAX_SUBSCRIPTION_PROMPT_ATTACHMENTS : 1;
    const stagedPaths: string[] = [];
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method !== "turn/start") return;
      const input = (message.params as { input: Array<{ type: string; text?: string; path?: string }> }).input;
      const images = input.filter((part) => part.type === "localImage");
      expect(images).toHaveLength(userImageCount);
      stagedPaths.push(...images.map((part) => part.path!));
      const text = input.find((part) => part.type === "text")!.text!;
      const requestJson = text.match(/<ave-request-json>\s*([\s\S]*?)\s*<\/ave-request-json>/)![1];
      const result = JSON.parse(requestJson!).messages.find((row: { role: string }) => row.role === "tool_result");
      expect(result).toMatchObject({ toolUseId: "tool-image", isError: true });
      expect(result.image).toBeUndefined();
      expect(result.content).toContain("Image delivery failed");
      expect(result.content).toContain("image loaded");
      reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
      notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    });
    const payload = serializeSubscriptionConversationPayload({
      model: "default", systemPrompt: "Inspect the loaded images.",
      messages: [
        { role: "user", content: Array.from({ length: userImageCount }, () => ({ type: "image", image: `data:image/png;base64,${data}` })) },
        { role: "tool_result", toolUseId: "tool-image", content: "image loaded", image: { data, mimeType: "image/png" } },
      ],
    });
    await expect(harness.runtime.startTurn(payload)).resolves.toMatchObject({ status: "completed" });
    expect(harness.spawnCalls).toHaveLength(1);
    await vi.waitFor(() => expect(stagedPaths.every((path) => !existsSync(path))).toBe(true), NATIVE_LOCATION_WAIT);
  });

  it("removes a staged localImage when turn/start fails", async () => {
    let stagedPath: string | undefined;
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        const input = (message.params as { input?: Array<{ type?: string; path?: string }> }).input;
        stagedPath = input?.find((part) => part.type === "localImage")?.path;
        current.child.stdout.write(JSON.stringify({
          id: requestId(message),
          error: { code: -32_000, message: "turn start rejected" },
        }) + "\n");
      }
    });

    await expect(harness.runtime.startTurn({
      text: "Fail after staging.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    })).rejects.toMatchObject({ code: "codex-operation-failed" });
    await vi.waitFor(() => expect(existsSync(stagedPath as string)).toBe(false), NATIVE_LOCATION_WAIT);
  });

  it("removes a staged localImage when an active turn is interrupted", async ({ signal }) => {
    vi.useFakeTimers();
    const gate = holdExecutableVerification();
    const turnStarted = deferred<void>();
    let stagedPath: string | undefined;
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        const input = (message.params as { input?: Array<{ type?: string; path?: string }> }).input;
        stagedPath = input?.find((part) => part.type === "localImage")?.path;
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        turnStarted.resolve();
        return;
      }
      if (message.method === "turn/interrupt") {
        reply(current.child, requestId(message), {});
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted" },
        });
      }
    });

    const pending = harness.runtime.startTurn({
      text: "Interrupt after staging.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    });
    const arrival = arrivalBeforeCompletion(turnStarted.promise, pending);
    await gate.advancePastPollingDeadline(pending, signal);
    await arrival;
    expect(stagedPath).toBeTruthy();
    expect(existsSync(stagedPath as string)).toBe(true);
    await harness.runtime.interrupt();
    await expect(pending).resolves.toMatchObject({ status: "interrupted" });
    await waitOnRealClock(() => expect(existsSync(stagedPath as string)).toBe(false), { signal, ...NATIVE_LOCATION_WAIT });
  });

  for (const [terminalEvent, closeTransport] of [
    ["stop()", (harness: Harness) => harness.runtime.stop()],
    ["child exit", (harness: Harness) => harness.child.emit("exit", 1, null)],
  ] as const) {
    it("removes a staged localImage when " + terminalEvent + " races its write", async () => {
      let stagedPath: string | undefined;
      let releaseWrite: () => void = () => {};
      const writeReleased = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      let signalWriteStarted: () => void = () => {};
      const writeStarted = new Promise<void>((resolve) => {
        signalWriteStarted = resolve;
      });
      const open = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
        const path = args[0];
        if (!String(path).includes("ave-subscription-image-")) return open(...args);
        stagedPath = String(path);
        writeFileSync(stagedPath, "staged", { mode: 0o600 });
        return {
          writeFile: async () => {
            signalWriteStarted();
            await writeReleased;
          },
          close: async () => undefined,
        } as unknown as fs.FileHandle;
      }) as unknown as typeof fs.open);
      const harness = await createHarness((message, current) => {
        if (message.method === "initialize") {
          reply(current.child, requestId(message), {});
          return;
        }
        if (message.method === "thread/start") {
          reply(current.child, requestId(message), { thread: { id: "thread-1" } });
        }
      });

      const pending = harness.runtime.startTurn({
        text: "Stop while staging this image.",
        attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
      });
      await arrivalBeforeCompletion(writeStarted, pending);
      expect(existsSync(stagedPath as string)).toBe(true);
      closeTransport(harness);
      releaseWrite();

      await expect(pending).rejects.toMatchObject({ code: "codex-operation-failed" });
      await vi.waitFor(() => expect(existsSync(stagedPath as string)).toBe(false), NATIVE_LOCATION_WAIT);
      expect(methodMessages(harness, "turn/start")).toHaveLength(0);
    });
  }

  it("removes only stale exact staged image files before a new staging session", async () => {
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });
    const runtimeHome = join(harness.runtimeRoot, "home");
    const staleImage = join(runtimeHome, "ave-subscription-image-11111111-1111-4111-8111-111111111111.png");
    const unrelatedFile = join(runtimeHome, "ave-subscription-image-not-a-uuid.png");
    writeFileSync(staleImage, "old image", { mode: 0o600 });
    utimesSync(staleImage, new Date(0), new Date(0));
    writeFileSync(unrelatedFile, "keep", { mode: 0o600 });

    await expect(harness.runtime.startTurn({
      text: "Start a new image turn.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    })).resolves.toMatchObject({ status: "completed" });

    expect(existsSync(staleImage)).toBe(false);
    expect(existsSync(unrelatedFile)).toBe(true);
  });

  it("projects a safe TPM diagnostic from a turn/start response error", async () => {
    const rawDetail = "429 rate limit for private-plan: tokens per minute account=secret";
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        current.child.stdout.write(`${JSON.stringify({
          id: requestId(message),
          error: {
            message: rawDetail,
            statusCode: 429,
            data: {
              rateLimit: {
                kind: "tokens_per_minute",
                limit: 200_000,
                used: 190_000,
                requested: 30_000,
                retryAfterSeconds: 2.5,
                secret: "must-not-leak",
              },
            },
          },
        })}\n`);
      }
    });

    const failure = await harness.runtime.startTurn({ text: "recover safely" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: "codex-operation-failed",
      providerError: {
        providerCode: "rate_limit_exceeded",
        classification: "rate-limit",
        rateLimit: {
          kind: "tokens-per-minute",
          limit: 200_000,
          used: 190_000,
          requested: 30_000,
          retryAfterSeconds: 2.5,
        },
      },
    });
    expect(JSON.stringify(failure)).not.toContain(rawDetail);
    expect(JSON.stringify(failure)).not.toContain("private-plan");
    expect(JSON.stringify(failure)).not.toContain("must-not-leak");
  });

  it("projects a safe context diagnostic from a failed turn completion", async () => {
    const rawDetail = "context_length_exceeded for private conversation history";
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: { message: rawDetail, data: { status: 413 } },
          },
        });
      }
    });

    const result = await harness.runtime.startTurn({ text: "compact safely" });
    expect(result).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      status: "failed",
      providerError: {
        origin: "provider",
        statusCode: 413,
        classification: "context-length",
        messagePreview: "context window exceeded",
      },
    });
    expect(JSON.stringify(result)).not.toContain(rawDetail);
    expect(JSON.stringify(result)).not.toContain("private conversation history");
  });

  it.skipIf(process.platform !== "win32").each([
    { response: { status: "notConfigured" }, readiness: "notConfigured" },
    { response: { status: "updateRequired" }, readiness: "updateRequired" },
    { response: { status: "private-provider-text\n".repeat(100) }, readiness: "unknown" },
    { response: { status: 42 }, readiness: "unknown" },
    { response: {}, readiness: "unknown" },
    { response: null, readiness: "unknown" },
  ])("fails closed with bounded internal readiness $readiness", async ({ response, readiness }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const harness = await createInitializedHarness((message, current) => {
      if (message.method === "windowsSandbox/readiness") {
        reply(current.child, requestId(message), response);
        return true;
      }
    });

    await expect(harness.runtime.startTurn({ text: "Fail closed" })).rejects.toMatchObject({
      code: "codex-runtime-start-failed",
      message: "codex-runtime-start-failed",
      detail: `Windows sandbox readiness: ${readiness}`,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Windows sandbox readiness failed"), { readiness });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-provider-text");

    expect(methodMessages(harness, "windowsSandbox/setupStart")).toHaveLength(0);
    expect(methodMessages(harness, "thread/start")).toHaveLength(0);
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("verifies the shared ChatGPT account without creating a thread or a billable turn", async () => {
    const harness = await createInitializedHarness((message, current) => {
      if (message.method === "account/read") {
        reply(current.child, requestId(message), {
          account: { type: "chatgpt" },
        });
      }
    });

    await expect(harness.runtime.verifyIsolation()).resolves.toBeUndefined();

    expect(methodMessages(harness, "initialize")).toHaveLength(1);
    expect(methodMessages(harness, "account/read")[0]?.params).toEqual({ refreshToken: false });
    const accountReadIndex = harness.messages.findIndex((message) => message.method === "account/read");
    expect(accountReadIndex).toBeGreaterThan(harness.messages.findIndex((message) => message.method === "initialize"));
    if (process.platform === "win32") {
      expect(accountReadIndex).toBeGreaterThan(
        harness.messages.findIndex((message) => message.method === "windowsSandbox/readiness"),
      );
    }
    expect(methodMessages(harness, "thread/start")).toHaveLength(0);
    expect(methodMessages(harness, "turn/start")).toHaveLength(0);
    expect(harness.runtime.getThreadId()).toBeNull();
    expect(harness.runtime.isTurnActive()).toBe(false);
  });

  it("fails closed when the shared runtime does not report ChatGPT authentication", async () => {
    const harness = await createInitializedHarness((message, current) => {
      if (message.method === "account/read") {
        reply(current.child, requestId(message), { account: null });
      }
    });

    await expect(harness.runtime.verifyIsolation()).rejects.toMatchObject({
      code: "codex-operation-failed",
    });

    expect(methodMessages(harness, "account/read")).toHaveLength(1);
    expect(methodMessages(harness, "thread/start")).toHaveLength(0);
    expect(methodMessages(harness, "turn/start")).toHaveLength(0);
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(harness.runtime.getThreadId()).toBeNull();
    expect(harness.runtime.isTurnActive()).toBe(false);
  });
  it.each([
    { type: "userMessage", clientId: null, content: [{ type: "text", text: "Say hello", text_elements: [] }] },
    { type: "agentMessage", text: "Hello", phase: null, memoryCitation: null },
    { type: "reasoning", summary: [], content: [] },
    { type: "plan", text: "Reply to the user." },
    { type: "contextCompaction" },
  ])("keeps $type lifecycle events passive before and after turn acknowledgement", async (item) => {
    let turnStart: JsonRecord | undefined;
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolve) => { signalTurnStart = resolve; });
    const onTextDelta = vi.fn();
    const onDynamicToolCall = vi.fn(async () => "must not run");
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") {
        reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      }
      if (message.method === "turn/start") {
        turnStart = message;
        signalTurnStart();
      }
    });
    const outcome = harness.runtime.startTurn(
      { text: "Say hello" },
      { onTextDelta, onDynamicToolCall },
    ).catch((error: unknown) => error);
    await arrivalBeforeCompletion(turnStartReceived, outcome);

    // A replayed descriptive item must not bind the pending turn's identity.
    const historicalItem = { threadId: "thread-1", turnId: "historic-turn", item: { id: "historic-item", ...item } };
    notify(harness.child, "item/started", { ...historicalItem, startedAtMs: 1000 });
    notify(harness.child, "item/completed", { ...historicalItem, completedAtMs: 1001 });
    expect(harness.runtime.isTurnActive()).toBe(true);
    notify(harness.child, "item/agentMessage/delta", {
      threadId: "thread-1", turnId: "turn-live", itemId: "message-1", delta: "Hello",
    });
    expect(onTextDelta).toHaveBeenCalledExactlyOnceWith({
      threadId: "thread-1", turnId: "turn-live", itemId: "message-1", delta: "Hello",
    });

    if (!turnStart) throw new Error("missing-turn-start-request");
    reply(harness.child, requestId(turnStart), { turn: { id: "turn-live", status: "inProgress" } });
    // Resume startTurn so these events follow authoritative acknowledgement.
    await Promise.resolve();
    const liveItem = { threadId: "thread-1", turnId: "turn-live", item: { id: "live-item", ...item } };
    notify(harness.child, "item/started", { ...liveItem, startedAtMs: 2000 });
    notify(harness.child, "item/completed", { ...liveItem, completedAtMs: 2001 });
    notify(harness.child, "turn/completed", {
      threadId: "thread-1", turn: { id: "turn-live", status: "completed" },
    });

    await expect(outcome).resolves.toEqual({ threadId: "thread-1", turnId: "turn-live", status: "completed" });
    expect(onTextDelta).toHaveBeenCalledTimes(1);
    expect(onDynamicToolCall).not.toHaveBeenCalled();
    expect(methodMessages(harness, "turn/interrupt")).toHaveLength(0);
    expect(harness.child.kill).not.toHaveBeenCalled();
  });

  it.each([
    "hookPrompt", "commandExecution", "fileChange", "mcpToolCall", "collabAgentToolCall",
    "subAgentActivity", "webSearch", "imageView", "sleep", "imageGeneration",
    "enteredReviewMode", "exitedReviewMode", "unknownNativeItem",
  ])("terminates the transport when an ungoverned %s item starts", async (type) => {
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "item/started", {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { id: "native-item-1", type },
        });
      }
    });

    await expect(harness.runtime.startTurn({ text: "Do not execute tools" })).rejects.toMatchObject({
      code: "codex-operation-failed",
    });

    expect(methodMessages(harness, "turn/interrupt")[0]?.params).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("constructs a credential-free, isolated Windows child environment", () => {
    const environment = sanitizedCodexConversationEnvironment(
      "C:\\isolated\\home",
      "C:\\isolated\\sqlite",
      "C:\\isolated\\temp",
      {
        PATH: "C:\\host-tools",
        OPENAI_API_KEY: "secret-api-key",
        CODEX_HOME: "C:\\host-home",
        HTTP_PROXY: "http://proxy.example",
        NODE_OPTIONS: "--require C:\\host-hook.js",
        SystemRoot: "C:\\host-windows",
        LANG: "ko_KR.UTF-8",
        LC_CTYPE: "en_US.UTF-8",
      },
      "win32",
    );

    expect(environment).toMatchObject({
      CODEX_HOME: "C:\\isolated\\home",
      CODEX_SQLITE_HOME: "C:\\isolated\\sqlite",
      HOME: "C:\\isolated\\home",
      USERPROFILE: "C:\\isolated\\home",
      APPDATA: "C:\\isolated\\home",
      LOCALAPPDATA: "C:\\isolated\\home",
      TEMP: "C:\\isolated\\temp",
      TMP: "C:\\isolated\\temp",
      TMPDIR: "C:\\isolated\\temp",
      LANG: "ko_KR.UTF-8",
      LC_CTYPE: "en_US.UTF-8",
    });
    expect(environment.PATH).not.toContain("host-tools");
    expect(JSON.stringify(environment)).not.toContain("secret-api-key");
    expect(JSON.stringify(environment)).not.toContain("host-home");
    expect(JSON.stringify(environment)).not.toContain("proxy.example");
    expect(JSON.stringify(environment)).not.toContain("host-hook.js");
    expect(JSON.stringify(environment)).not.toContain("host-windows");
  });
  it("declines all server approvals and rejects unsupported reverse-RPC without exposing raw request payloads", async () => {
    const observations: unknown[] = [];
    let sentRequests = false;
    let repliesSeen = 0;
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        sentRequests = true;
        serverRequest(current.child, "command-1", "item/commandExecution/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "command-1",
          command: "type C:\\Users\\secret.txt",
          cwd: "C:\\Users\\sensitive-project",
        });
        serverRequest(current.child, "file-1", "item/fileChange/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-1",
          grantRoot: "C:\\Users\\sensitive-project",
        });
        serverRequest(current.child, "permission-1", "item/permissions/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "permission-1",
          cwd: "C:\\Users\\sensitive-project",
          permissions: { filesystem: { roots: ["C:\\Users\\sensitive-project"] } },
        });
        serverRequest(current.child, "tool-1", "item/tool/call", {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "tool-1",
          namespace: null,
          tool: "untrusted_tool",
          arguments: { token: "runtime-secret" },
        });
        return;
      }
      if (typeof message.id === "string" && sentRequests) {
        repliesSeen += 1;
        if (repliesSeen === 4) {
          notify(current.child, "turn/completed", {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "completed" },
          });
        }
      }
    });

    await expect(harness.runtime.startTurn(
      { text: "Work safely" },
      { onServerRequest: (request) => observations.push(request) },
    )).resolves.toMatchObject({ status: "completed" });

    const serverReplies = harness.messages.filter((message) => typeof message.id === "string");
    expect(serverReplies).toEqual(expect.arrayContaining([
      { id: "command-1", result: { decision: "decline" } },
      { id: "file-1", result: { decision: "decline" } },
      { id: "permission-1", result: { permissions: [], scope: "turn" } },
      { id: "tool-1", error: { code: -32601, message: "Unsupported request" } },
    ]));
    expect(observations).toEqual([
      {
        kind: "command-approval",
        method: "item/commandExecution/requestApproval",
        requestId: "command-1",
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "command-1",
      },
      {
        kind: "file-change-approval",
        method: "item/fileChange/requestApproval",
        requestId: "file-1",
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "file-1",
      },
      {
        kind: "permissions-approval",
        method: "item/permissions/requestApproval",
        requestId: "permission-1",
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "permission-1",
      },
      {
        kind: "dynamic-tool",
        method: "item/tool/call",
        requestId: "tool-1",
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: null,
      },
    ]);
    const observationJson = JSON.stringify(observations);
    expect(observationJson).not.toContain("secret.txt");
    expect(observationJson).not.toContain("sensitive-project");
    expect(observationJson).not.toContain("runtime-secret");
  });

  it("serializes the shared UTF-8 description budget unchanged and rejects excess before spawning", async () => {
    const description = "é".repeat(SUBSCRIPTION_TOOL_BRIDGE_CONTRACT.maxDescriptionBytes / 2);
    const dynamicTools = [{ name: "describe_project", description, inputSchema: { type: "object", properties: {} } }];
    const harness = await createHarness((message, current) => {
      if (message.method === "initialize") reply(current.child, requestId(message), {});
      if (message.method === "thread/start") reply(current.child, requestId(message), { thread: { id: "thread-1" } });
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1" } });
        notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
      }
    });
    const onDynamicToolCall = vi.fn();
    await expect(harness.runtime.startTurn({ text: "Describe the project", dynamicTools }, { onDynamicToolCall }))
      .resolves.toMatchObject({ status: "completed" });
    expect(methodMessages(harness, "thread/start")[0]?.params).toMatchObject({ dynamicTools: [{ description }] });
    expect(onDynamicToolCall).not.toHaveBeenCalled();
    const invalid = await createHarness();
    await expect(invalid.runtime.startTurn({
      text: "Describe the project", dynamicTools: [{ ...dynamicTools[0]!, description: description + "x" }],
    }, { onDynamicToolCall })).rejects.toMatchObject({ code: "codex-operation-failed" });
    expect(invalid.spawnCalls).toHaveLength(0);
  });

  it("keeps native command, file, and permission approvals deny-only with dynamic tools enabled", async () => {
    const dynamicTools = [{
      name: "ave_echo",
      description: "Returns a value only through the Ave host bridge.",
      inputSchema: { type: "object" as const, properties: {} },
    }] as const;
    const onDynamicToolCall = vi.fn(async () => "must not run");
    let nativeReplies = 0;
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        serverRequest(current.child, "native-command", "item/commandExecution/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "native-command",
          command: "unsafe command must never reach Ave",
        });
        serverRequest(current.child, "native-file", "item/fileChange/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "native-file",
          changes: [],
        });
        serverRequest(current.child, "native-permission", "item/permissions/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "native-permission",
          permissions: { network: true },
        });
        return;
      }
      if (
        message.id === "native-command"
        || message.id === "native-file"
        || message.id === "native-permission"
      ) {
        nativeReplies += 1;
        if (nativeReplies === 3) {
          notify(current.child, "turn/completed", {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "completed" },
          });
        }
      }
    });

    await expect(harness.runtime.startTurn(
      { text: "Keep native capabilities denied", dynamicTools },
      { onDynamicToolCall },
    )).resolves.toEqual({ threadId: "thread-1", turnId: "turn-1", status: "completed" });

    expect(methodMessages(harness, "thread/start")[0]?.params).toMatchObject({
      dynamicTools: [{ type: "function", name: "ave_echo" }],
    });
    expect(harness.messages).toEqual(expect.arrayContaining([
      { id: "native-command", result: { decision: "decline" } },
      { id: "native-file", result: { decision: "decline" } },
      { id: "native-permission", result: { permissions: [], scope: "turn" } },
    ]));
    expect(onDynamicToolCall).not.toHaveBeenCalled();
  });

  it("uses turn/interrupt and waits for the authoritative interrupted completion", async () => {
    let turnStartSeen: (() => void) | null = null;
    const waitForTurnStart = new Promise<void>((resolveTurnStart) => {
      turnStartSeen = resolveTurnStart;
    });
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        turnStartSeen?.();
        return;
      }
      if (message.method === "turn/interrupt") {
        reply(current.child, requestId(message), {});
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted" },
        });
      }
    });

    const turn = harness.runtime.startTurn({ text: "Cancel this turn" });
    await arrivalBeforeCompletion(waitForTurnStart, turn);
    await new Promise<void>((resolveTurnStart) => setImmediate(resolveTurnStart));
    await harness.runtime.interrupt();

    await expect(turn).resolves.toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      status: "interrupted",
    });
    expect(methodMessages(harness, "turn/interrupt")[0]?.params).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });
  });

  it("dispatches turn/interrupt when cancellation races the turn/start response", async () => {
    const interruptReceived = deferred<void>();
    let deferredTurnStart: JsonRecord | null = null;
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolveTurnStart) => {
      signalTurnStart = resolveTurnStart;
    });
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        deferredTurnStart = message;
        signalTurnStart();
        return;
      }
      if (message.method === "turn/interrupt") {
        interruptReceived.resolve();
        reply(current.child, requestId(message), {});
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted" },
        });
      }
    });

    const turn = harness.runtime.startTurn({ text: "Cancel before the turn starts" });
    await arrivalBeforeCompletion(turnStartReceived, turn);
    const interrupt = harness.runtime.interrupt();
    const interrupted = arrivalBeforeCompletion(interruptReceived.promise, Promise.all([turn, interrupt]));
    await Promise.resolve();
    expect(methodMessages(harness, "turn/interrupt")).toHaveLength(0);

    const turnStart = deferredTurnStart;
    if (!turnStart) throw new Error("missing-turn-start-request");
    reply(harness.child, requestId(turnStart), { turn: { id: "turn-1", status: "inProgress" } });

    await interrupted;
    expect(methodMessages(harness, "turn/interrupt")).toHaveLength(1);
    await interrupt;
    await expect(turn).resolves.toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      status: "interrupted",
    });
  });

  it("waits for turn/start identity before consuming a matching early completion", async () => {
    let deferredTurnStart: JsonRecord | null = null;
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolveTurnStart) => {
      signalTurnStart = resolveTurnStart;
    });
    const harness = await createTurnHarness((message) => {
      if (message.method === "turn/start") {
        deferredTurnStart = message;
        signalTurnStart();
      }
    });

    const turn = harness.runtime.startTurn({ text: "Complete before the start response" });
    await arrivalBeforeCompletion(turnStartReceived, turn);
    const interrupt = harness.runtime.interrupt();
    notify(harness.child, "turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "interrupted" },
    });
    notify(harness.child, "turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "failed" },
    });

    const turnStart = deferredTurnStart;
    if (!turnStart) throw new Error("missing-turn-start-request");
    reply(harness.child, requestId(turnStart), { turn: { id: "turn-1", status: "inProgress" } });
    await interrupt;
    expect(methodMessages(harness, "turn/interrupt")).toHaveLength(0);
    await expect(turn).resolves.toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      status: "interrupted",
    });
  });

  it("ignores historic completion and usage before the authoritative turn/start response", async () => {
    let deferredTurnStart: JsonRecord | null = null;
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolveTurnStart) => {
      signalTurnStart = resolveTurnStart;
    });
    const completed = vi.fn();
    const harness = await createTurnHarness((message) => {
      if (message.method === "turn/start") {
        deferredTurnStart = message;
        signalTurnStart();
      }
    });

    const turn = harness.runtime.startTurn(
      { text: "Do not bind a resumed historic turn." },
      { onTurnCompleted: completed },
    );
    await arrivalBeforeCompletion(turnStartReceived, turn);
    notify(harness.child, "item/agentMessage/delta", {
      threadId: "thread-1",
      turnId: "historic-turn",
      itemId: "historic-message",
      delta: "old response",
    });
    notify(harness.child, "thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: "historic-turn",
      tokenUsage: {
        total: { inputTokens: 80_000, outputTokens: 8_000, totalTokens: 88_000 },
        last: { inputTokens: 800, outputTokens: 80, totalTokens: 880 },
      },
    });
    notify(harness.child, "turn/completed", {
      threadId: "thread-1",
      turn: { id: "historic-turn", status: "completed" },
    });
    expect(completed).not.toHaveBeenCalled();

    const turnStart = deferredTurnStart;
    if (!turnStart) throw new Error("missing-turn-start-request");
    reply(harness.child, requestId(turnStart), { turn: { id: "turn-live", status: "inProgress" } });
    notify(harness.child, "thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: "turn-live",
      tokenUsage: { last: { inputTokens: 17, outputTokens: 9, totalTokens: 26 } },
    });
    notify(harness.child, "turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-live", status: "completed" },
    });

    await expect(turn).resolves.toEqual({
      threadId: "thread-1",
      turnId: "turn-live",
      status: "completed",
      tokenUsage: { inputTokens: 17, outputTokens: 9, totalTokens: 26 },
    });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledWith({
      threadId: "thread-1",
      turnId: "turn-live",
      status: "completed",
      tokenUsage: { inputTokens: 17, outputTokens: 9, totalTokens: 26 },
    });
  });

  it("fails closed when pre-authoritative completion identity capacity overflows", async () => {
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolveTurnStart) => {
      signalTurnStart = resolveTurnStart;
    });
    const harness = await createTurnHarness((message) => {
      if (message.method === "turn/start") signalTurnStart();
    });

    const turn = harness.runtime.startTurn({ text: "Do not lose the live terminal signal" });
    await arrivalBeforeCompletion(turnStartReceived, turn);
    for (const turnId of ["historic-one", "historic-two", "turn-live"]) {
      notify(harness.child, "turn/completed", {
        threadId: "thread-1",
        turn: { id: turnId, status: "completed" },
      });
    }

    await expect(turn).rejects.toMatchObject({ code: "codex-operation-failed" });
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(harness.runtime.isTurnActive()).toBe(false);
  });

  it("rejects a pending turn and force-kills the managed child on shutdown", async () => {
    let turnStartSeen: (() => void) | null = null;
    const waitForTurnStart = new Promise<void>((resolveTurnStart) => {
      turnStartSeen = resolveTurnStart;
    });
    const harness = await createTurnHarness((message) => {
      if (message.method === "turn/start") {
        turnStartSeen?.();
      }
    });

    const turn = harness.runtime.startTurn({ text: "Do not leave a child alive" });
    await arrivalBeforeCompletion(waitForTurnStart, turn);
    const rejectedTurn = expect(turn).rejects.toMatchObject({ code: "codex-operation-failed" });
    harness.runtime.stop();

    await rejectedTurn;
    expect(harness.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(harness.runtime.getThreadId()).toBeNull();
    expect(harness.runtime.isTurnActive()).toBe(false);
  });
  it("passes on what the raw events say about the calls, also when they come before the turn is proven", async () => {
    const onRawEvent = vi.fn();
    const harness = await createTurnHarness((message, current) => {
      if (message.method !== "turn/start") return;
      const raw = (turnId: string, item: object) => notify(current.child, "rawResponseItem/completed", { threadId: "thread-1", turnId, item });
      raw("turn-1", { type: "function_call", name: "ave_echo", arguments: "{}", call_id: "call-1" });
      raw("turn-0", { type: "function_call", name: "ave_echo", arguments: "{}", call_id: "call-0" });
      reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
      raw("turn-1", { type: "message" });
      raw("turn-1", { type: "function_call_output", call_id: "call-1" });
      notify(current.child, "rawResponse/completed", { threadId: "thread-1", turnId: "turn-1" });
      notify(current.child, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    });
    const dynamicTools = [{ name: "ave_echo", description: "Echo.", inputSchema: { type: "object" as const, properties: {} } }];
    await harness.runtime.startTurn({ text: "Use the Ave tool", dynamicTools }, { onRawEvent, onDynamicToolCall: vi.fn() });
    expect(methodMessages(harness, "thread/start")[0]?.params).toMatchObject({ experimentalRawEvents: true });
    expect(onRawEvent.mock.calls.flat()).toEqual([
      { kind: "call", callId: "call-1", tool: "ave_echo", input: "{}" }, { kind: "other" }, { kind: "answered", callId: "call-1" }, { kind: "end" },
    ]);
  });
  it("bridges a declared Ave ToolSchema call through the active turn only", async () => {
    const dynamicTools = [{
      name: "ave_echo",
      description: "Returns the provided value through Ave governance.",
      inputSchema: {
        type: "object" as const,
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    }] as const;
    const onDynamicToolCall = vi.fn(async (call) => {
      expect(call).toEqual({
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: null,
        tool: "ave_echo",
        arguments: { value: "hello" },
      });
      return "Ave tool result.";
    });
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "item/started", {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "dynamic-item-1",
            type: "dynamicToolCall",
            namespace: null,
            tool: "ave_echo",
            arguments: { value: "hello" },
          },
        });
        serverRequest(current.child, "ave-rpc-1", "item/tool/call", {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: null,
          tool: "ave_echo",
          arguments: { value: "hello" },
        });
        return;
      }
      if (message.id === "ave-rpc-1") {
        expect(message).toEqual({
          id: "ave-rpc-1",
          result: {
            contentItems: [{ type: "inputText", text: "Ave tool result." }],
            success: true,
          },
        });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    await expect(harness.runtime.startTurn(
      { text: "Use the Ave tool", dynamicTools },
      { onDynamicToolCall },
    )).resolves.toEqual({ threadId: "thread-1", turnId: "turn-1", status: "completed" });

    expect(onDynamicToolCall).toHaveBeenCalledTimes(1);
    expect(methodMessages(harness, "initialize")[0]?.params).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    expect(methodMessages(harness, "thread/start")[0]?.params).toMatchObject({
      dynamicTools: [{
        type: "function",
        name: "ave_echo",
        description: "Returns the provided value through Ave governance.",
        inputSchema: dynamicTools[0].inputSchema,
      }],
    });
    expect(harness.child.kill).not.toHaveBeenCalled();
  });

  it("rejects a same-thread dynamic tool request before turn/start proves its identity", async () => {
    const toolReplyReceived = deferred<void>();
    const dynamicTools = [{
      name: "ave_echo",
      description: "Returns a value only through the Ave host bridge.",
      inputSchema: { type: "object" as const, properties: {} },
    }] as const;
    const onDynamicToolCall = vi.fn(async () => "must not run");
    let deferredTurnStart: JsonRecord | null = null;
    let signalTurnStart: () => void = () => {};
    const turnStartReceived = new Promise<void>((resolveTurnStart) => {
      signalTurnStart = resolveTurnStart;
    });
    const harness = await createTurnHarness((message) => {
      if (message.method === "turn/start") {
        deferredTurnStart = message;
        signalTurnStart();
        return;
      }
      if (message.id === "historic-tool-rpc") {
        expect(message).toEqual({
          id: "historic-tool-rpc",
          error: { code: -32602, message: "Invalid dynamic tool request" },
        });
        toolReplyReceived.resolve();
      }
    });

    const turn = harness.runtime.startTurn(
      { text: "Reject a replayed tool call", dynamicTools },
      { onDynamicToolCall },
    );
    await arrivalBeforeCompletion(turnStartReceived, turn);
    notify(harness.child, "item/started", {
      threadId: "thread-1",
      turnId: "historic-turn",
      item: {
        id: "historic-tool-item",
        type: "dynamicToolCall",
        namespace: null,
        tool: "ave_echo",
        arguments: {},
      },
    });
    serverRequest(harness.child, "historic-tool-rpc", "item/tool/call", {
      threadId: "thread-1",
      turnId: "historic-turn",
      callId: "historic-call",
      namespace: null,
      tool: "ave_echo",
      arguments: {},
    });
    await Promise.resolve();
    expect(onDynamicToolCall).not.toHaveBeenCalled();

    const turnStart = deferredTurnStart;
    if (!turnStart) throw new Error("missing-turn-start-request");
    reply(harness.child, requestId(turnStart), { turn: { id: "turn-live", status: "inProgress" } });
    await arrivalBeforeCompletion(toolReplyReceived.promise, turn);
    expect(harness.messages).toContainEqual({
      id: "historic-tool-rpc",
      error: { code: -32602, message: "Invalid dynamic tool request" },
    });
    notify(harness.child, "turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-live", status: "completed" },
    });

    await expect(turn).resolves.toEqual({ threadId: "thread-1", turnId: "turn-live", status: "completed" });
    expect(onDynamicToolCall).not.toHaveBeenCalled();
  });

  it("rejects malformed dynamic tool requests without invoking Ave", async () => {
    const onDynamicToolCall = vi.fn(async () => "must not run");
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        serverRequest(current.child, "malformed-rpc", "item/tool/call", {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: null,
          tool: "ave_echo",
        });
        return;
      }
      if (message.id === "malformed-rpc") {
        expect(message).toEqual({
          id: "malformed-rpc",
          error: { code: -32602, message: "Invalid dynamic tool request" },
        });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    await expect(harness.runtime.startTurn(
      {
        text: "Reject malformed request",
        dynamicTools: [{
          name: "ave_echo",
          description: "Ave only",
          inputSchema: { type: "object", properties: {} },
        }],
      },
      { onDynamicToolCall },
    )).resolves.toMatchObject({ status: "completed" });

    expect(onDynamicToolCall).not.toHaveBeenCalled();
  });

  it("rejects a dynamic tool request for another thread or turn", async () => {
    const onDynamicToolCall = vi.fn(async () => "must not run");
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        notify(current.child, "item/agentMessage/delta", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "assistant-item-1",
          delta: "Primed active turn.",
        });
        serverRequest(current.child, "mismatch-thread-rpc", "item/tool/call", {
          threadId: "thread-other",
          turnId: "turn-1",
          callId: "call-1",
          namespace: null,
          tool: "ave_echo",
          arguments: { value: "untrusted" },
        });
        return;
      }
      if (message.id === "mismatch-thread-rpc") {
        expect(message).toEqual({
          id: "mismatch-thread-rpc",
          error: { code: -32602, message: "Invalid dynamic tool request" },
        });
        serverRequest(current.child, "mismatch-turn-rpc", "item/tool/call", {
          threadId: "thread-1",
          turnId: "turn-other",
          callId: "call-2",
          namespace: null,
          tool: "ave_echo",
          arguments: { value: "untrusted" },
        });
        return;
      }
      if (message.id === "mismatch-turn-rpc") {
        expect(message).toEqual({
          id: "mismatch-turn-rpc",
          error: { code: -32602, message: "Invalid dynamic tool request" },
        });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    await expect(harness.runtime.startTurn(
      {
        text: "Reject mismatched request",
        dynamicTools: [{
          name: "ave_echo",
          description: "Ave only",
          inputSchema: { type: "object", properties: {} },
        }],
      },
      { onDynamicToolCall },
    )).resolves.toMatchObject({ status: "completed" });

    expect(onDynamicToolCall).not.toHaveBeenCalled();
  });

  it("rejects unknown dynamic tools even for the active Ave turn", async () => {
    const onDynamicToolCall = vi.fn(async () => "must not run");
    const harness = await createTurnHarness((message, current) => {
      if (message.method === "turn/start") {
        reply(current.child, requestId(message), { turn: { id: "turn-1", status: "inProgress" } });
        serverRequest(current.child, "unknown-rpc", "item/tool/call", {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: null,
          tool: "unknown_ave_tool",
          arguments: { value: "untrusted" },
        });
        return;
      }
      if (message.id === "unknown-rpc") {
        expect(message).toEqual({
          id: "unknown-rpc",
          error: { code: -32601, message: "Unsupported request" },
        });
        notify(current.child, "turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
    });

    await expect(harness.runtime.startTurn(
      {
        text: "Reject unknown tool",
        dynamicTools: [{
          name: "ave_echo",
          description: "Ave only",
          inputSchema: { type: "object", properties: {} },
        }],
      },
      { onDynamicToolCall },
    )).resolves.toMatchObject({ status: "completed" });

    expect(onDynamicToolCall).not.toHaveBeenCalled();
  });
  it.for(["initialize", "thread/start"] as const)(
    "does not advance startup when aborted during %s after delayed executable verification",
    async (operation, { signal }) => {
      vi.useFakeTimers();
      const gate = holdExecutableVerification();
      const requestReceived = deferred<JsonRecord>();
      const harness = await createHarness((message, current) => {
        if (message.method === operation) requestReceived.resolve(message);
        else if (message.method === "initialize") reply(current.child, requestId(message), {});
      });
      const abortController = new AbortController();
      const pendingTurn = harness.runtime.startTurn({
        text: "cancel during startup",
        abortSignal: abortController.signal,
      });
      // Observe startup failure immediately, including while waiting for the request.
      const requestReady = arrivalBeforeCompletion(requestReceived.promise, pendingTurn);

      await gate.advancePastPollingDeadline(pendingTurn, signal, () => {
        expect(harness.spawnCalls).toHaveLength(0);
      });
      const request = await requestReady;
      abortController.abort();
      reply(harness.child, requestId(request), operation === "initialize" ? {} : { thread: { id: "thread-1" } });

      await expect(pendingTurn).rejects.toMatchObject({ name: "AbortError" });
      expect(methodMessages(harness, "thread/start")).toHaveLength(operation === "initialize" ? 0 : 1);
      expect(methodMessages(harness, "turn/start")).toHaveLength(0);
      expect(harness.runtime.isTurnActive()).toBe(false);
    },
  );
});
