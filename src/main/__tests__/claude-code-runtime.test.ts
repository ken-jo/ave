import { configureSubscriptionProxy } from "../subscription-proxy.js";
import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import * as authenticity from "../claude-code-authenticity.js";
import { NATIVE_LOCATION_WAIT, NATIVE_PROBE_HEAVY_TEST, normalizeFixtureAncestorPermissions, writeNativeExecutable } from "../../__tests__/support/native-executable.js";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { StreamEvent, ToolSchema } from "../../engine/llm/types.js";
import { ClaudeCodeConversationRuntime } from "../claude-code-conversation-runtime.js";
import {
  claudeCodeExecutableCandidates,
  ClaudeCodeSubscriptionClient,
  resolveClaudeCodeSubscriptionExecutable,
  missingClaudeCodeAuthCommands,
  parseClaudeCodeVersion,
} from "../claude-code-subscription-client.js";
import { ClaudeCodeCacheMarks, CLAUDE_CODE_MAX_OUTPUT_BYTES } from "../claude-code-stream.js";
import type { CodexAppServerClient } from "../codex-app-server-client.js";
import * as managed from "../managed-child-processes.js";
import * as subscriptionClient from "../claude-code-subscription-client.js";
import * as executableLocation from "../codex-executable-location.js";
import { CodexExecutableLocationError } from "../codex-executable-location.js";
import type { FeatureNamespaceHandle } from "../storage/feature-namespace.js";
import { onSubscriptionRuntimeStatusChanged, SubscriptionRuntimeService, type AcpSubscriptionRuntimeRegistry } from "../subscription-runtime-service.js";
import { SubscriptionToolBridge } from "../subscription-tool-bridge.js";
import { CLAUDE_CODE_CLI_MINIMUM_VERSION, claudeCodeSubscriptionStatus } from "../../shared/claude-code-subscription.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { arrivalBeforeCompletion } from "../../__tests__/support/arrival-before-completion.js";
import { advanceFakeClock } from "../../__tests__/support/fake-clock-wait.js";

// Release metadata is fetched only by real Linux publisher verification; these fixtures never reach it.
const RELEASE_FETCH = (async () => { throw new Error("Unexpected release metadata request"); }) as unknown as typeof fetch;

vi.mock("node:child_process", async (importOriginal) =>
  (await import("../../__tests__/support/native-executable.js")).maskFixtureAncestorAcl(await importOriginal()));

const SESSION = "550e8400-e29b-41d4-a716-446655440000";
const HOST_TOOL = "mcp__ave-host-tools__read_project_file";
const TOOL: ToolSchema = {
  name: "read_project_file", description: "Read a file through the host",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
};
const init = (tools: string[] = []) => ({ type: "system", subtype: "init", session_id: SESSION,
  tools, mcp_servers: tools.length ? [{ name: "ave-host-tools", status: "connected" }] : [], plugins: [] });
const assistant = (content: unknown[] = [{ type: "text", text: "hello" }]) => ({
  type: "assistant", session_id: SESSION, parent_tool_use_id: null, message: { content },
});
const result = (extra = {}) => ({ type: "result", subtype: "success", is_error: false,
  result: "hello", session_id: SESSION, ...extra });
const partial = (event: Record<string, unknown>, extra = {}) => ({ type: "stream_event", session_id: SESSION, parent_tool_use_id: null, event, ...extra });
const textPart = (text: string) => partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
// Every request in the recordings states 1 input token, and the result adds them up; the count is the last request's own.
const recordedContext = { model: "claude-opus-5-5", inputTokens: 1, contextWindow: 1_000_000 };
const messageStart = partial({ type: "message_start", message: { content: [] } });
const auth = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" };

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = -1;
  exitCode: number | null = null;
  readonly kill = vi.fn(() => true);
  input = "";
  readonly promptReceived = deferred<string>();
  constructor() {
    super();
    this.stdin.on("data", (chunk) => { this.input += String(chunk); });
    this.stdin.once("finish", () => this.promptReceived.resolve(this.input));
  }
  send(event: unknown): void { this.stdout.write(`${JSON.stringify(event)}\n`); }
  close(code = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
  dispose(): void { for (const stream of [this.stdin, this.stdout, this.stderr]) stream.destroy(); }
}

const roots: string[] = [];
const children: FakeChild[] = [];
const owners: Array<{ stop(): Promise<void> }> = [];
beforeEach(() => {
  // Block the complete tree-kill boundary, not just ChildProcess.kill: fake children must never trigger native PID discovery or process signalling.
  vi.spyOn(managed, "forceKillManagedChildProcess").mockImplementation((child) => { child.kill(); });
  vi.spyOn(managed, "spawnManaged").mockImplementation(() => { throw new Error("Unexpected real process launch"); });
});
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.stop();
  for (const child of children.splice(0)) child.dispose();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function readyClientHarness() {
  return clientHarness((child, args) => {
    if (args[0] === "auth") child.send(auth);
    else { child.send(init()); child.send(result()); }
    child.close();
  });
}

async function paths() {
  const root = mkdtempSync(join(tmpdir(), "ave-claude-runtime-"));
  roots.push(root);
  normalizeFixtureAncestorPermissions(root);
  const made = { runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "tmp") };
  // One request for all three: on Windows each request goes to another process.
  await executableLocation.createPrivateDirectories(Object.values(made));
  return made;
}

const QUALIFYING_AUTH_HELP = "Commands:\n  login [options]   Sign in\n  logout            Log out\n  status [options]  Show status\n";

interface Qualification {
  version?: string;
  authHelp?: string;
}

function isQualificationProbe(args: readonly string[]): boolean {
  return (args.length === 2 && args[0] === "--bare" && args[1] === "--version")
    || (args.length === 2 && args[0] === "auth" && args[1] === "--help");
}

// Fake CLI processes. With `qualification`, the discovery probes (`--bare --version`, `auth --help`) are answered here and recorded in `probes`, so
// `calls` and `started` describe only the account and chat commands a test drives.
function spawnHarness(
  script?: (child: FakeChild, args: readonly string[]) => void,
  qualification?: Qualification,
) {
  let ready!: (child: FakeChild) => void;
  const started = new Promise<FakeChild>((resolve) => { ready = resolve; });
  let nextSpawn = deferred<FakeChild>();
  const calls: Array<{ child: FakeChild; args: readonly string[]; options: SpawnOptions }> = [];
  const probes: string[][] = [];
  const spawn = vi.fn((_command: string, args: readonly string[], options: SpawnOptions) => {
    const child = new FakeChild(); children.push(child);
    if (qualification && isQualificationProbe(args)) {
      probes.push([...args]);
      setImmediate(() => {
        const output = args.includes("--version")
          ? `${qualification.version ?? "2.1.311"} (Claude Code)\n`
          : qualification.authHelp ?? QUALIFYING_AUTH_HELP;
        child.stdout.write(output);
        child.close();
      });
      return child as unknown as ChildProcess;
    }
    calls.push({ child, args, options }); ready(child);
    nextSpawn.resolve(child);
    nextSpawn = deferred<FakeChild>();
    if (script) setImmediate(() => script(child, args));
    return child as unknown as ChildProcess;
  });
  return { spawn, calls, started, probes, nextStarted: () => nextSpawn.promise };
}

async function conversation(tools: readonly ToolSchema[] = [], resolveRuntime = async () => "/approved/claude",
  onPlanUsage?: ConstructorParameters<typeof ClaudeCodeConversationRuntime>[0]["onPlanUsage"], cacheMarks?: ClaudeCodeCacheMarks) {
  const directories = await paths();
  const harness = spawnHarness();
  const bridge = new SubscriptionToolBridge(tools);
  vi.spyOn(bridge, "startMcpServer").mockResolvedValue({
    name: "ave-host-tools", command: "/host/mcp", args: [], env: { TEST_BRIDGE_TOKEN: "ephemeral-only" },
  });
  const runtime = new ClaudeCodeConversationRuntime({ ...directories, bridge, ...harness,
    onPlanUsage, resolveRuntime, ...(cacheMarks ? { cacheMarks } : {}) });
  owners.push(runtime);
  return { ...harness, ...directories, runtime, bridge };
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// The turn's rejection reason, observed from the moment the turn starts. A test that fails while it drives the fake CLI then reports that failure alone,
// not also an unawaited assertion or an unhandled turn rejection.
function rejection(turn: Promise<unknown>): Promise<unknown> {
  return turn.then(
    (value) => { throw new Error(`Expected the turn to reject, but it resolved with ${JSON.stringify(value)}`); },
    (error: unknown) => error,
  );
}

describe("CLI conversation boundary", () => {
  it("observes reported stream quota independently from the successful model result", async () => {
    const records = JSON.parse(readFileSync(new URL("./fixtures/subscription-plan-usage-events.json", import.meta.url), "utf8"));
    const onPlanUsage = vi.fn();
    const h = await conversation([], undefined, onPlanUsage);
    const done = collect(h.runtime.streamTurn("hello"));
    const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init());
    child.send(records.rateLimitEvent);
    child.send(records.rateLimitAllowed);
    child.send(assistant()); child.send(result()); child.close();
    await expect(done).resolves.toEqual([
      { type: "text_delta", text: "hello" }, { type: "message_complete", stopReason: "end_turn" },
    ]);
    expect(onPlanUsage.mock.calls).toEqual([
      [[{ id: "five_hour", usedPercent: 85, resetsAt: 1730947200000 }]],
      [[{ id: "seven_day", resetsAt: 1730950800000 }]],
    ]);
  });

  it("retains native ancestor rules and reports a location rejection before spawning", async () => {
    const directories = await paths();
    const harness = spawnHarness();
    const validate = vi.spyOn(subscriptionClient, "validateClaudeCodeRuntimeDirectories").mockResolvedValue();
    const runtime = new ClaudeCodeConversationRuntime({ ...directories, ...harness, bridge: new SubscriptionToolBridge([]),
      resolveRuntime: async () => { throw new CodexExecutableLocationError("Rejected fixture location"); },
    });
    owners.push(runtime);
    await expect(collect(runtime.streamTurn("hello"))).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
    expect(validate.mock.calls).toEqual([[[directories.runtimeHome, directories.workspaceDir, directories.runtimeTempDir]]]);
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("says that the configured proxy cannot be used instead of starting", async () => {
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080, auth: { username: "someone", password: "s3cret" } }]);
    onTestFinished(() => configureSubscriptionProxy(async () => [{ kind: "direct" }]));
    const h = await conversation();
    await expect(collect(h.runtime.streamTurn("prompt"))).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    expect(h.calls).toHaveLength(0);
  });

  it("keeps an inherited proxy out of the child when Ave resolves a direct route", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const h = await conversation();
    const done = collect(h.runtime.streamTurn("prompt"));
    const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init()); child.send(assistant()); child.send(result()); child.close();
    await done;

    expect(Object.keys(h.calls[0]?.options.env ?? {}).filter((name) => /proxy/iu.test(name))).toEqual([]);
  });

  it("starts the child on the proxy Ave resolved, not the inherited one", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080 }]);
    onTestFinished(() => { vi.unstubAllEnvs(); configureSubscriptionProxy(async () => [{ kind: "direct" }]); });
    const h = await conversation();
    const done = collect(h.runtime.streamTurn("prompt"));
    const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init()); child.send(assistant()); child.send(result()); child.close();
    await done;

    expect(h.calls[0]?.options.env).toMatchObject({ HTTPS_PROXY: "http://proxy.test:8080" });
  });

  it("keeps prompts off argv, disables built-ins, verifies result, and cleans its config", async () => {
    const h = await conversation();
    const done = collect(h.runtime.streamTurn("private prompt"));
    const child = await arrivalBeforeCompletion(h.started, done);
    expect(child.input).toBe("private prompt");
    const { args, options } = h.calls[0]!;
    expect(args).not.toContain("private prompt");
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("bypassPermissions");
    expect(options).toMatchObject({ cwd: h.workspaceDir, stdio: ["pipe", "pipe", "pipe"], shell: false });
    child.send(init()); child.send(assistant()); child.send(result()); child.close();
    expect(await done).toEqual([{ type: "text_delta", text: "hello" }, { type: "message_complete", stopReason: "end_turn" }]);
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
    // A closed root may still own a live descendant group. Its exact handle must reach the registry, which decides whether a group remains.
    expect(managed.forceKillManagedChildProcess).toHaveBeenCalledWith(child, "claude-code-turn-cancel");
  });

  it("reads stdout arriving after exit and a valid final frame without newline", async () => {
    const h = await conversation(); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init()); child.emit("exit", 0, null); child.send(assistant());
    child.stdout.write(JSON.stringify(result())); child.emit("close", 0, null);
    expect((await done).at(-1)).toEqual({ type: "message_complete", stopReason: "end_turn" });
  });

  it.each([
    ["empty output", []],
    ["missing result", [init(), assistant()]],
    ["failed result", [init(), result({ subtype: "error_during_execution", is_error: true })]],
    ["missing is_error", [init(), result({ is_error: undefined })]],
    ["native tool", [init(), assistant([{ type: "tool_use", id: "call", name: "Bash", input: {} }])]],
    ["native catalog", [init(["Bash"])]],
    ["missing init", [result()]],
    ["session changed", [init(), result({ session_id: "another-session" })]],
    ["denied permission", [init(), result({ permission_denials: [{ tool_name: "Bash" }] })]],
    ["startup hook", [{ type: "system", subtype: "hook_started", session_id: SESSION }]],
    ["sub-agent", [init(), { type: "system", subtype: "task_started", session_id: SESSION }]],
    ["native permission decision", [init(), { type: "system", subtype: "permission_denied", session_id: SESSION }]],
    ["continuation inside an agent", [init(), { type: "user", isSynthetic: true, parent_tool_use_id: "toolu_1", session_id: SESSION, message: { role: "user", content: [{ type: "text", text: "Resume" }] } }]],
    ["unmarked user text", [init(), { type: "user", session_id: SESSION, message: { role: "user", content: [{ type: "text", text: "Resume" }] } }]],
    ["agent answer", [init(), { ...assistant(), parent_tool_use_id: "toolu_1" }]],
    ["unknown record", [init(), { type: "tool_progress", session_id: SESSION }]],
    ["plugin", [{ ...init(), plugins: [{ name: "unexpected" }] }]],
    ["plugin with a built-in name", [{ ...init(), plugins: [{ name: "cc-plugin-privacy", path: "/home/example/cc-plugin-privacy", source: "cc-plugin-privacy@inline" }] }]],
    ["disabled built-in plugin", [{ ...init(), plugins: [{ name: "cc-plugin-agents-md", path: "builtin", source: "cc-plugin-agents-md@builtin" }] }]],
    ["extra result", [init(), result(), result()]],
  ])("rejects %s instead of synthesizing success", async (name, records) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello")));
    const child = await h.started; for (const record of records) child.send(record); child.close();
    expect(await failure).toMatchObject({ code: ["empty output", "missing result", "failed result", "missing is_error"].includes(name)
      ? "claude-code-operation-failed" : "claude-code-runtime-incompatible", reason: expect.stringMatching(/^[a-z][a-z_-]{1,60}$/u) });
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  // Lines the CLI wrote for a local fake service, started with Ave's own arguments; only paths are replaced.
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/claude-code-stream-2.1.357.json", import.meta.url), "utf8")) as
    Record<"answer" | "signInRejected" | "continued" | "declined" | "badRequest" | "tooLong", unknown[]>;

  it("completes a recorded conversation with metadata before init and between answers", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    for (const record of recorded.answer) child.send(record); child.close();
    expect(await done).toEqual([
      { type: "reasoning_delta", text: "hm" }, { type: "text_delta", text: "pong" },
      { type: "message_complete", stopReason: "end_turn", subscriptionContext: recordedContext },
    ]);
  });

  it("keeps every part of a recorded answer that the CLI continued at the output limit", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    for (const record of recorded.continued) child.send(record); child.close();
    expect(await done).toEqual([
      { type: "reasoning_delta", text: "hm" },
      ...["part1 ", "part2 ", "part3"].map((text) => ({ type: "text_delta", text })),
      { type: "message_complete", stopReason: "end_turn", subscriptionContext: recordedContext },
    ]);
  });

  it.each([
    ["signInRejected", [], "claude-code-sign-in-rejected", "service-authentication_failed"],
    ["declined", [TOOL], "claude-code-request-declined", "service-refusal"],
    ["badRequest", [], "claude-code-request-rejected", "service-bad_request"],
    ["tooLong", [], "claude-code-input-too-long", "service-context_full"],
  ] as const)("reports the recorded failure %s as such", async (name, tools, code, reason) => {
    const h = await conversation([...tools]); const failure = rejection(collect(h.runtime.streamTurn("hello"))); const child = await h.started;
    for (const record of recorded[name]) child.send(record); child.close();
    expect(await failure).toMatchObject({ code, reason });
  });

  it.each(["model_refusal_fallback", "model_fallback", "model_consent_fallback"])("stops an answer from another model (%s)", async (subtype) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello"))); const child = await h.started;
    child.send(init()); child.send({ type: "system", subtype, session_id: SESSION }); child.close();
    expect(await failure).toMatchObject({ code: "claude-code-model-changed", reason: `system-${subtype}` });
  });

  it("ignores metadata with a name it does not know, before init, between records and after the result", async () => {
    const h = await conversation(); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    const metadata = { type: "system", subtype: "added_by_a_later_release", session_id: "another-session" };
    for (const record of [metadata, init(), metadata, assistant(), result(), metadata]) child.send(record); child.close();
    expect(await done).toEqual([{ type: "text_delta", text: "hello" }, { type: "message_complete", stopReason: "end_turn" }]);
  });

  it.each([
    ["rate_limit", "claude-code-usage-limit", "service-rate_limit"],
    ["model_not_found", "claude-code-model-unavailable", "service-model_not_found"],
    ["invalid_request", "claude-code-request-rejected", "service-invalid_request"],
    ["server_error", "claude-code-operation-failed", "service-server_error"],
    ["Private text: 401", "claude-code-operation-failed", "service-unknown"],
  ])("maps the service error %s to a fixed code without its text", async (error, code, reason) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello"))); const child = await h.started;
    child.send(init()); child.send({ ...assistant([{ type: "text", text: "private service text" }]), error }); child.close();
    const thrown = await failure;
    expect(thrown).toMatchObject({ code, reason });
    expect(JSON.stringify(thrown)).not.toContain("rivate");
  });

  it("names a refused system record only by a plain subtype", async () => {
    for (const [subtype, reason] of [["hook_started", "system-hook_started"], ["hook Private/path", "system-unknown"]]) {
      const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello"))); const child = await h.started;
      child.send({ type: "system", subtype, session_id: SESSION }); child.close();
      expect(await failure).toMatchObject({ code: "claude-code-runtime-incompatible", reason });
    }
  });

  it.each(["not json\n", "{\"type\":", "garbage"]) ("rejects malformed tail %s after a valid result", async (tail) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello")));
    const child = await h.started; child.send(init()); child.send(result()); child.stdout.write(tail); child.close();
    expect(await failure).toMatchObject({ code: "claude-code-operation-failed" });
  });

  it("preserves split Unicode and refuses a truncated UTF-8 character", async () => {
    for (const invalid of [false, true]) {
      const h = await conversation(); const done = collect(h.runtime.streamTurn("hello"));
      const failure = invalid ? rejection(done) : null;
      const child = await arrivalBeforeCompletion(h.started, done); child.send(init());
      const message = Buffer.from(`${JSON.stringify(assistant([{ type: "text", text: "한글" }]))}\n`);
      for (const byte of message) child.stdout.write(Buffer.from([byte]));
      child.send(result()); if (invalid) child.stdout.write(Buffer.from([0xed])); child.close();
      if (failure) expect(await failure).toMatchObject({ code: "claude-code-operation-failed" });
      else expect((await done)[0]).toEqual({ type: "text_delta", text: "한글" });
    }
  });

  it.each([
    ["a made-up name", "calculator_placeholder", {}, "calculator_placeholder", "unknown-tool"],
    ["a built-in of the CLI", "Bash", { command: "x" }, "Bash", "unknown-tool"],
    ["a name with Ave's prefix and other characters", "mcp__ave-host-tools__no such", {}, "no_such", "unknown-tool"],
    ["arguments that are no object", HOST_TOOL, "a", "read_project_file", "non-object"],
  ])("hands %s to the engine as a call that cannot run", async (_case, name, input, shown, reason) => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(assistant([{ type: "tool_use", id: "call", name, input }]));
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    const events = await done;
    expect(events).toEqual([
      { type: "tool_call", id: expect.any(String), name: shown, input: {}, invalidInput: { raw: JSON.stringify(input), rawChars: JSON.stringify(input).length, reason } },
      { type: "message_complete", stopReason: "tool_use" }]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(h.bridge.invoke("read_project_file", { path: "b" })).rejects.toThrow();
  });

  const GOOD = { type: "tool_use", id: "good", name: HOST_TOOL, input: { path: "a" } };
  const BAD = { type: "tool_use", id: "bad", name: "made_up", input: {} };
  const notRun = { type: "tool_call", id: expect.any(String), name: "read_project_file", input: {}, invalidInput: { raw: "", rawChars: 0, reason: "not-run" } };
  const refusal = { type: "tool_call", id: expect.any(String), name: "made_up", input: {}, invalidInput: { raw: "{}", rawChars: 2, reason: "unknown-tool" } };
  it.each([["good first", [GOOD, BAD]], ["bad first", [BAD, GOOD]]])("hands over both calls of a mixed answer once, %s", async (_case, parts) => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); for (const part of parts) child.send(assistant([part]));
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    // The CLI answers the bad call itself, before or after it calls the good one.
    child.send({ type: "user", session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "bad", is_error: true, content: "No such tool" }] } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.kill).not.toHaveBeenCalled();
    void h.bridge.invoke("read_project_file", { path: "a" }).catch(() => undefined);
    const good = { type: "tool_call", id: expect.any(String), name: "read_project_file", input: { path: "a" } };
    expect(await done).toEqual([...parts.map((part) => part === BAD ? refusal : good), { type: "message_complete", stopReason: "tool_use" }]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(h.bridge.invoke("read_project_file", { path: "a" })).rejects.toThrow();
  });

  const use = (id: string) => ({ type: "tool_use", id, name: HOST_TOOL, input: { path: id } });
  const start = (id: string) => partial({ type: "message_start", message: { id } });
  const answerOf = (messageId: string, ...parts: unknown[]) => ({ ...assistant(), message: { role: "assistant", id: messageId, content: parts } });
  const callIn = (id: string) => ({ type: "tool_call", id: expect.any(String), name: "read_project_file", input: { path: id } });

  it.each([2, 3])("hands over %i calls once, in the order of the answer", async (count) => {
    const ids = ["a", "b", "c"].slice(0, count);
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(start("m"));
    // The bridge may see a call before the record, and in another order.
    for (const id of [...ids].reverse()) void h.bridge.invoke("read_project_file", { path: id }, id).catch(() => undefined);
    for (const id of ids) child.send(answerOf("m", use(id)));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.kill).not.toHaveBeenCalled();
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(await done).toEqual([...ids.map(callIn), { type: "message_complete", stopReason: "tool_use" }]);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("waits for the end of the answer while the next call is still being written", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(start("m")); child.send(answerOf("m", use("a")));
    void h.bridge.invoke("read_project_file", { path: "a" }, "a").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.kill).not.toHaveBeenCalled();
    child.send(answerOf("m", use("b")));
    void h.bridge.invoke("read_project_file", { path: "b" }, "b").catch(() => undefined);
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(await done).toEqual([callIn("a"), callIn("b"), { type: "message_complete", stopReason: "tool_use" }]);
  });

  it("runs only the calls of the last try of an answer", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(start("old")); child.send(answerOf("old", use("a")));
    void h.bridge.invoke("read_project_file", { path: "a" }, "a").catch(() => undefined);
    child.send(start("new")); child.send(answerOf("old", use("late"))); child.send(answerOf("new", use("b")));
    void h.bridge.invoke("read_project_file", { path: "b" }, "b").catch(() => undefined);
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(await done).toEqual([callIn("b"), { type: "message_complete", stopReason: "tool_use" }]);
  });

  it("runs no call of an answer that was cut off", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(start("m")); child.send(answerOf("m", use("a")));
    void h.bridge.invoke("read_project_file", { path: "a" }, "a").catch(() => undefined);
    child.send(partial({ type: "message_delta", delta: { stop_reason: "max_tokens" } }));
    expect(await done).toEqual([notRun, { type: "message_complete", stopReason: "tool_use" }]);
  });

  it("runs no call when the person stops between the end of the answer and the hand-over", async () => {
    const controller = new AbortController();
    const h = await conversation([TOOL]); const failed = rejection(collect(h.runtime.streamTurn("x", controller.signal))); const child = await h.started;
    child.send(init([HOST_TOOL])); child.send(start("m")); child.send(answerOf("m", use("a"), use("b")));
    for (const id of ["a", "b"]) void h.bridge.invoke("read_project_file", { path: id }, id).catch(() => undefined);
    await Promise.resolve();
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    controller.abort();
    expect(await failed).toMatchObject({ name: "AbortError" });
  });

  it("does not wait past the answer for a good call that never reaches Ave", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("x")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL])); child.send(assistant([GOOD, BAD]));
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(await done).toEqual([notRun, refusal, { type: "message_complete", stopReason: "tool_use" }]);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("only a validated bridge call produces a host tool event", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("read file")); const child = await arrivalBeforeCompletion(h.started, done);
    const { args } = h.calls[0]!;
    expect(args.slice(args.indexOf("--allowedTools"), args.indexOf("--allowedTools") + 2)).toEqual(["--allowedTools", HOST_TOOL]);
    const config = args[args.indexOf("--mcp-config") + 1]!;
    expect(readFileSync(config, "utf8")).toContain("ephemeral-only");
    if (process.platform !== "win32") expect(statSync(config).mode & 0o777).toBe(0o600);
    child.send(init([HOST_TOOL, "EndConversation"]));
    child.send(assistant([{ type: "tool_use", id: "announced", name: HOST_TOOL, input: { path: "a" } }]));
    expect(child.kill).not.toHaveBeenCalled();
    const answered = vi.fn();
    void h.bridge.invoke("read_project_file", { path: "a" }).then(answered, answered);
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    const events = await done;
    expect(events).toEqual([{ type: "tool_call", id: expect.any(String), name: "read_project_file", input: { path: "a" } },
      { type: "message_complete", stopReason: "tool_use" }]);
    expect(child.kill).toHaveBeenCalledTimes(1); expect(readdirSync(h.runtimeTempDir)).toEqual([]);
    await expect(h.bridge.invoke("read_project_file", { path: "b" })).rejects.toThrow();
    // An answer would start another model request in the CLI.
    expect(answered).not.toHaveBeenCalled();
  });

  it("states the input of the last request at a tool call, with cached tokens and each request once", async () => {
    const usage = { input_tokens: 5, cache_read_input_tokens: 700, cache_creation_input_tokens: 30, output_tokens: 1 };
    const message = { model: "claude-opus-5-5", usage, content: [{ type: "tool_use", id: "announced", name: HOST_TOOL, input: { path: "a" } }] };
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("read file")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL]));
    child.send(partial({ type: "message_start", message: { ...message, usage: { ...usage, input_tokens: 9 }, content: [] } }));
    child.send(partial({ type: "message_start", message: { ...message, content: [] } }));
    child.send({ ...assistant(), message }); child.send({ ...assistant(), message });
    void h.bridge.invoke("read_project_file", { path: "a" }).catch(() => undefined);
    child.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect((await done).at(-1)).toEqual({
      type: "message_complete", stopReason: "tool_use", subscriptionContext: { model: "claude-opus-5-5", inputTokens: 735, cacheReadTokens: 700, cacheWriteTokens: 30 },
    });
  });

  it("states the last request of a call that sent several, not the sum its result holds", async () => {
    const message = (input_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number) => ({
      ...assistant().message, model: "claude-opus-5-5",
      usage: { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens: 1 },
    });
    const h = await conversation(); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init());
    child.send({ ...assistant(), message: message(10, 0, 4_000) }); child.send({ ...assistant(), message: message(20, 4_000, 300) });
    child.send(result({
      usage: { input_tokens: 30, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 4_300, output_tokens: 2 },
      modelUsage: { "claude-opus-5-5": { contextWindow: 200_000 } },
    })); child.close();
    expect((await done).at(-1)).toMatchObject({ subscriptionContext: { model: "claude-opus-5-5", inputTokens: 4_320, cacheReadTokens: 4_000, cacheWriteTokens: 300, contextWindow: 200_000 } });
  });

  describe("the cache marker on the chat", () => {
    const blocks = ["head [", "round one", ",round two", "] tail"];
    const text = blocks.join("");
    const written = (short: number, long: number) => ({ ...assistant(), message: { ...assistant().message, model: "claude-opus-5-5", usage: {
      input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: short + long,
      cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long }, output_tokens: 1,
    } } });
    const setup = async () => {
      const notes: string[] = [];
      const h = await conversation([], undefined, undefined, new ClaudeCodeCacheMarks((reason) => notes.push(reason)));
      const turn = async (answer: (child: FakeChild) => void, refusal?: Record<string, unknown>) => {
        let started = h.nextStarted();
        const done = collect(h.runtime.streamTurn(text, undefined, undefined, blocks));
        const children = [await arrivalBeforeCompletion(started, done)];
        if (refusal) {
          started = h.nextStarted();
          const refusedChild = requiredFixture(children[0]);
          refusedChild.send(init());
          refusedChild.send({ ...assistant(), ...refusal });
          children.push(await arrivalBeforeCompletion(started, done));
        }
        const last = requiredFixture(children.at(-1));
        last.send(init()); answer(last); last.send(result()); last.close();
        const events = await done;
        return { events, sent: await Promise.all(children.map((child) => child.promptReceived.promise)) };
      };
      return { h, notes, turn };
    };
    const marked = (ttl: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: "head [" }, { type: "text", text: "round one" },
      { type: "text", text: ",round two", cache_control: { type: "ephemeral", ttl } }, { type: "text", text: "] tail" },
    ] } })}\n`;

    it.each([["5m", 9, 0], ["1h", 0, 9]] as const)("starts with one hour and follows the CLI's own %s lifetime once an answer showed it", async (ttl, short, long) => {
      const { h, notes, turn } = await setup();
      expect((await turn((child) => child.send(written(short, long)))).sent).toEqual([marked("1h")]);
      // An answer that wrote nothing says nothing new.
      expect((await turn((child) => child.send(written(0, 0)))).sent).toEqual([marked(ttl)]);
      expect(requiredFixture(h.calls[1]).args.join(" ")).toContain("--input-format stream-json");
      expect((await turn((child) => child.send(written(short, long)))).sent).toEqual([marked(ttl)]);
      expect(notes).toEqual([]);
    });

    it("pays one refusal where the CLI uses five minutes, then marks with those", async () => {
      const { h, notes, turn } = await setup();
      const answer = (child: FakeChild) => child.send(written(9, 0));
      expect((await turn(answer, { error: "unknown", api_error_status: 400 })).sent).toEqual([marked("1h"), text]);
      expect(requiredFixture(h.calls[1]).args).not.toContain("--input-format");
      expect((await turn(answer)).sent).toEqual([marked("5m")]);
      expect(notes).toEqual(["refused"]);
    });

    it("stays out when the CLI mixes lifetimes", async () => {
      const { turn } = await setup();
      await turn((child) => child.send(written(5, 4)));
      expect((await turn((child) => child.send(written(5, 4)))).sent).toEqual([text]);
    });

    // What the CLI reports for a refused request: before 2.1.300 no status, later the 400.
    it.each([
      ["2.1.89 to 2.1.250", { error: "unknown" }],
      ["2.1.300 and later", { error: "unknown", api_error_status: 400 }],
    ])("sends the plain chat when CLI %s refuses the marker, and stops marking after a second refusal in a row", async (_cli, refusal) => {
      const { notes, turn } = await setup();
      const answer = (child: FakeChild) => child.send(written(9, 0));
      await turn(answer);
      const first = await turn(answer, refusal);
      expect(first.sent).toEqual([marked("5m"), text]);
      expect(first.events.map(({ type }) => type)).not.toContain("error");
      expect(first.events.at(-1)).toMatchObject({ type: "message_complete", stopReason: "end_turn" });
      expect((await turn(answer, refusal)).sent).toEqual([marked("5m"), text]);
      expect((await turn(answer)).sent).toEqual([text]);
      expect(notes).toEqual(["refused", "refused", "refused-twice"]);
    });

    it("does not hold a refusal against the marker when the plain chat fails too", async () => {
      const { h, turn } = await setup();
      const answer = (child: FakeChild) => child.send(written(9, 0));
      await turn(answer);
      for (let round = 0; round < 2; round += 1) {
        let started = h.nextStarted();
        const failure = rejection(collect(h.runtime.streamTurn(text, undefined, undefined, blocks)));
        for (let request = 0; request < 2; request += 1) {
          const child = await arrivalBeforeCompletion(started, failure);
          started = h.nextStarted();
          child.send(init()); child.send({ ...assistant(), error: "unknown" });
        }
        expect(await failure).toMatchObject({ code: "claude-code-operation-failed", reason: "service-unknown" });
        // The lifetime is shown again by the next answer.
        expect((await turn(answer)).sent).toEqual([text]);
      }
      expect((await turn(answer)).sent).toEqual([marked("5m")]);
    });

    it.each([
      ["rate_limit", "claude-code-usage-limit"], ["authentication_failed", "claude-code-sign-in-rejected"], ["server_error", "claude-code-operation-failed"],
    ])("does not repeat a marked request that failed with %s", async (error, code) => {
      const { h, turn } = await setup();
      await turn((child) => child.send(written(9, 0)));
      const started = h.nextStarted();
      const failure = rejection(collect(h.runtime.streamTurn(text, undefined, undefined, blocks)));
      const child = await arrivalBeforeCompletion(started, failure);
      child.send(init()); child.send({ ...assistant(), error });
      expect(await failure).toMatchObject({ code });
      expect(h.calls).toHaveLength(2);
    });

    it("does not repeat a cancelled marked request", async () => {
      const { h, turn } = await setup();
      await turn((child) => child.send(written(9, 0)));
      const started = h.nextStarted();
      const cancel = new AbortController();
      const failure = rejection(collect(h.runtime.streamTurn(text, cancel.signal, undefined, blocks)));
      await arrivalBeforeCompletion(started, failure);
      cancel.abort();
      expect(await failure).toMatchObject({ name: "AbortError" });
      expect(h.calls).toHaveLength(2);
    });
  });

  it("answers without a stated count when the CLI's numbers cannot be read", async () => {
    const h = await conversation(); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init());
    child.send({ ...assistant(), message: { ...assistant().message, model: "claude-opus-5-5", usage: { input_tokens: -1 } } });
    child.send(result({ modelUsage: { "claude-opus-5-5": { contextWindow: 200_000 } } })); child.close();
    expect((await done).at(-1)).toEqual({ type: "message_complete", stopReason: "end_turn" });
  });

  it("does not treat an announced but uncalled MCP tool as completion", async () => {
    const h = await conversation([TOOL]); const failure = rejection(collect(h.runtime.streamTurn("read file")));
    const child = await h.started;
    child.send(init([HOST_TOOL])); child.send(assistant([{ type: "tool_use", id: "call", name: HOST_TOOL, input: {} }]));
    child.send(result()); child.close(); expect(await failure).toBeInstanceOf(Error);
  });

  it("allows the CLI termination control without turning it into a host call", async () => {
    const h = await conversation([TOOL]); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init([HOST_TOOL, "EndConversation"]));
    child.send(assistant([{ type: "tool_use", id: "end", name: "EndConversation", input: {} }]));
    child.send(result({ result: "" })); child.close(); expect(await done).toEqual([{ type: "message_complete", stopReason: "end_turn" }]);
  });

  it("rejects a second stream, cancels the first, and drops late output", async () => {
    const h = await conversation(); const controller = new AbortController();
    const failure = rejection(collect(h.runtime.streamTurn("hello", controller.signal)));
    const child = await h.started;
    await expect(collect(h.runtime.streamTurn("concurrent"))).rejects.toThrow();
    controller.abort(); child.send(init()); child.send(result()); expect(await failure).toMatchObject({ name: "AbortError" });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("does not spawn after cancellation during asynchronous executable validation", async () => {
    const entered = deferred<void>(); const released = deferred<string>();
    const h = await conversation([], () => { entered.resolve(); return released.promise; }); const controller = new AbortController();
    const failure = rejection(collect(h.runtime.streamTurn("hello", controller.signal)));
    await arrivalBeforeCompletion(entered.promise, failure);
    controller.abort(); released.resolve("/approved/claude"); expect(await failure).toMatchObject({ name: "AbortError" });
    expect(h.spawn).not.toHaveBeenCalled(); expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it.each(["stdin", "stdout", "stderr", "process"])("owns %s errors and cleanup", async (surface) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello")));
    const child = await h.started;
    const target: EventEmitter = surface === "process" ? child : child[surface as "stdin" | "stdout" | "stderr"];
    target.emit("error", new Error("private failure"));
    expect(await failure).toBeInstanceOf(Error); expect(child.kill).toHaveBeenCalledTimes(1); expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it("bounds actual combined output bytes", async () => {
    const megabyte = "x".repeat(1024 * 1024);
    for (const flood of ["stderr", "complete records", "partial text"]) {
      const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello")));
      const child = await h.started; child.send(init());
      if (flood === "stderr") child.stderr.write(Buffer.alloc(CLAUDE_CODE_MAX_OUTPUT_BYTES + 1));
      else for (let index = 0; index < 9; index++) {
        child.send(flood === "partial text" ? textPart(megabyte) : assistant([{ type: "thinking", thinking: megabyte }]));
      }
      expect(await failure).toMatchObject({ code: "claude-code-operation-failed" }); expect(child.kill).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects unsupported attachments before creating a process", async () => {
    const h = await conversation(); await expect(collect(h.runtime.streamTurn("hello", undefined, [{}])))
      .rejects.toMatchObject({ code: "subscription-attachment-not-supported" });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("cancels timed-out children through the owned process boundary", async () => {
    vi.useFakeTimers();
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello")));
    const child = await h.started; vi.advanceTimersByTime(TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs);
    expect(await failure).toBeInstanceOf(Error); expect(child.kill).toHaveBeenCalledTimes(1); expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it("runs no waiting call when the end of the answer never comes, and names it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await conversation([TOOL]); const events: unknown[] = [];
    const failure = rejection((async () => { for await (const event of h.runtime.streamTurn("x")) events.push(event); })());
    const child = await h.started;
    child.send(init([HOST_TOOL])); child.send(start("m")); child.send(answerOf("m", use("a")));
    void h.bridge.invoke("read_project_file", { path: "a" }, "a").catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs - 1_000);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await failure).toBeInstanceOf(Error);
    expect(events).toEqual([notRun]);
  });

  it("does not replay a native session when supplied the next full history envelope", async ({ signal }) => {
    vi.useFakeTimers();
    let gate = { entered: deferred<void>(), released: deferred<void>() };
    const h = await conversation([], async () => {
      const current = gate;
      current.entered.resolve();
      await current.released.promise;
      return "/approved/claude";
    });
    for (const text of ["complete history: first request", "complete history: first request, first answer, second request"]) {
      gate = { entered: deferred<void>(), released: deferred<void>() };
      const nextChild = h.nextStarted();
      const completed = collect(h.runtime.streamTurn(text));
      const arriving = arrivalBeforeCompletion(nextChild, completed);
      try {
        await arrivalBeforeCompletion(gate.entered.promise, completed);
        await advanceFakeClock(NATIVE_LOCATION_WAIT.timeout + 1, signal);
      } finally { gate.released.resolve(); }
      const child = await arriving;
      expect(await arrivalBeforeCompletion(child.promptReceived.promise, completed)).toBe(text);
      const call = h.calls.at(-1)!;
      expect(call.child).toBe(child);
      child.send(init()); child.send(result()); child.close(); await completed;
      expect(call.args).not.toContain("--resume"); expect(call.args).toContain("--no-session-persistence");
      expect(call.child.input).toBe(text);
    }
  });

  it("aborts buffered output even after the process completed", async () => {
    const h = await conversation(); const controller = new AbortController();
    const iterator = h.runtime.streamTurn("hello", controller.signal)[Symbol.asyncIterator]();
    const first = iterator.next(); const child = await arrivalBeforeCompletion(h.started, first);
    child.send(init()); child.send(assistant()); child.send(result()); child.close(); await first;
    controller.abort(); await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("cleans a config and handler when spawn throws", async () => {
    const h = await conversation(); h.spawn.mockImplementationOnce(() => { throw new Error("private spawn path"); });
    await expect(collect(h.runtime.streamTurn("hello"))).rejects.toMatchObject({ code: "claude-code-operation-failed" });
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it("preserves terminal-only text and the provider's length stop", async () => {
    const h = await conversation(); const done = collect(h.runtime.streamTurn("hello")); const child = await arrivalBeforeCompletion(h.started, done);
    child.send(init()); child.send(result({ result: "actual final text", stop_reason: "max_tokens" })); child.close();
    expect(await done).toEqual([{ type: "text_delta", text: "actual final text" }, { type: "message_complete", stopReason: "max_tokens" }]);
  });
});

// The text a reader has on screen after each event.
function shownText(events: readonly StreamEvent[]): string {
  return events.reduce((text, event) => event.type === "text_delta" ? text + event.text : event.type === "text_replaced" ? event.text : text, "");
}

describe("an answer while it is written", () => {
  interface Recorded {
    readonly type: string;
    readonly error?: unknown;
    readonly event?: { readonly type: string; readonly message?: object; readonly delta?: { readonly stop_reason?: string | null } };
    readonly abandoned_blocks?: object;
    readonly message?: { readonly stop_reason?: string | null; readonly content: readonly object[] };
  }
  // Records the CLI wrote for a local fake service, from the first request on; the session id is replaced.
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/claude-code-partial-stream-2.1.351.json", import.meta.url), "utf8")) as
    Record<"answer" | "continued" | "declinedOnce" | "retried" | "repeatedWhole" | "resumed" | "toolCut" | "gaveUp", readonly Recorded[]>;

  async function turn(tools: readonly ToolSchema[] = []) {
    const h = await conversation(tools);
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    const done = (async () => { for await (const event of h.runtime.streamTurn("hello", controller.signal)) events.push(event); return events; })();
    done.catch(() => undefined);
    const child = await h.started;
    child.send(init(tools.length ? [HOST_TOOL] : []));
    // Sends one record and lets the reader take what it brought.
    const send = async (record: object) => { child.send(record); await new Promise((next) => setImmediate(next)); await new Promise((next) => setImmediate(next)); };
    return { ...h, child, events, done, controller, send };
  }

  it("shows each piece as it arrives and nothing twice, whatever else the partial records hold", async () => {
    const h = await turn();
    for (const record of recorded.answer) await h.send(record);
    h.child.close();
    expect(await h.done).toEqual([
      { type: "reasoning_delta", text: "hmm" },
      ...["one ", "two ", "three ", "four ", "five"].map((text) => ({ type: "text_delta", text })),
      { type: "message_complete", stopReason: "end_turn", subscriptionContext: recordedContext },
    ]);
  });

  it.each([
    ["continued", "aaa bbb ccc ddd"], ["declinedOnce", "some textagain whole answer"], ["retried", "again whole answer"],
    ["repeatedWhole", "non-stream answer"], ["resumed", "done block again whole answer"], ["toolCut", "say again whole answer"],
  ] as const)("ends a recorded answer with several requests (%s) with the text the CLI kept", async (name, text) => {
    const h = await turn(name === "toolCut" ? [TOOL] : []);
    for (const record of recorded[name]) await h.send(record);
    h.child.close();
    expect(shownText(await h.done)).toBe(text);
    // Only an answer that lost a part on the way takes text back.
    expect(h.events.some((event) => event.type === "text_replaced")).toBe(["retried", "repeatedWhole", "resumed"].includes(name));
  });

  // The recorded shapes with a finished call in every try: "old" in a broken one, "new" and "new too" in the answer that counts.
  it.each([
    ["continued", "aaa bbb ccc ddd"], ["retried", "again whole answer"], ["repeatedWhole", "non-stream answer"],
    ["resumed", "done block again whole answer"], ["toolCut", "say again whole answer"],
  ] as const)("runs each call of the valid answer once and none of a broken try (%s)", async (name, text) => {
    const h = await turn([TOOL]);
    const replies: string[] = [];
    let tries = 0;
    const calls = async (...ids: string[]) => {
      const content = ids.map((id) => ({ type: "tool_use", id, name: HOST_TOOL, input: { path: id } }));
      await h.send({ ...assistant(), message: { role: "assistant", id: `m${tries}`, stop_reason: null, content } });
      arrive(ids);
    };
    const arrive = (ids: readonly string[]) => {
      for (const id of ids) h.bridge.invoke("read_project_file", { path: id }, id).catch(() => { replies.push(id); });
    };
    for (const record of recorded[name]) {
      const event = record.event;
      if (record.type === "result") continue;
      if (event?.type === "message_start") tries += 1;
      if (event?.type === "message_start") await h.send({ ...record, event: { ...event, message: { ...event.message, id: `m${tries}` } } });
      else if (record.abandoned_blocks) {
        await calls("old");
        await h.send(record);
        // The CLI may wait for this answer before it asks again.
        expect(replies).toEqual(["old"]);
      } else if (event?.type === "message_delta" && event.delta?.stop_reason === "end_turn") {
        await calls("new", "new too");
        await h.send({ ...record, event: { ...event, delta: { ...event.delta, stop_reason: "tool_use" } } });
      } else if (record.message?.stop_reason) {
        const ids = ["new", "new too"];
        // The bridge may see the calls before the record.
        arrive(ids);
        await h.send({ ...record, message: { ...record.message, id: "whole", stop_reason: "tool_use", content: [...record.message.content,
          ...ids.map((id) => ({ type: "tool_use", id, name: HOST_TOOL, input: { path: id } }))] } });
      } else if (record.type === "assistant") await h.send({ ...record, message: { ...record.message, id: `m${tries}` } });
      else await h.send(record);
    }
    const events = await h.done;
    expect(replies.includes("old")).toBe(name !== "continued");
    expect(shownText(events)).toBe(text);
    expect(events.filter(({ type }) => type === "tool_call")).toMatchObject([{ input: { path: "new" } }, { input: { path: "new too" } }]);
    expect(events.at(-1)).toMatchObject({ type: "message_complete", stopReason: "tool_use" });
  });

  it("knows the recorded difference between a streamed record and a whole answer", () => {
    const reasons = (name: keyof typeof recorded) => recorded[name]
      .filter(({ type, error }) => type === "assistant" && !error).map(({ message }) => message?.stop_reason);
    for (const name of ["answer", "continued", "declinedOnce", "retried", "resumed", "toolCut"] as const) {
      expect(new Set(reasons(name))).toEqual(new Set([null]));
    }
    expect(reasons("repeatedWhole")).toEqual(["end_turn"]);
  });

  it("reports the failure after a part was shown and every repetition failed", async () => {
    const h = await turn(); const failure = rejection(h.done);
    for (const record of recorded.gaveUp) await h.send(record);
    h.child.close(1);
    expect(shownText(h.events)).toContain("first ");
    expect(await failure).toMatchObject({ code: "claude-code-operation-failed", reason: expect.stringMatching(/^service-/u) });
  });

  it.each([
    ["a part of the record", ["he"], [{ type: "text", text: "hello" }], [{ type: "text_delta", text: "he" }, { type: "text_delta", text: "llo" }]],
    ["several blocks in one record", ["he", "llo"], [{ type: "text", text: "hel" }, { type: "text", text: "lo" }], [{ type: "text_delta", text: "he" }, { type: "text_delta", text: "llo" }]],
    ["other text than the record", ["draft"], [{ type: "text", text: "hello" }], [{ type: "text_delta", text: "draft" }, { type: "text_replaced", text: "hello" }]],
    ["text the record does not have", ["draft"], [{ type: "thinking", thinking: "hm" }], [{ type: "text_delta", text: "draft" }, { type: "reasoning_delta", text: "hm" }, { type: "text_replaced", text: "" }, { type: "text_delta", text: "hello" }]],
  ])("follows the complete record when the partial records held %s", async (_name, parts, content, expected) => {
    const h = await turn();
    for (const part of parts) await h.send(textPart(part));
    await h.send(assistant(content)); await h.send(result()); h.child.close();
    expect(await h.done).toEqual([...expected, { type: "message_complete", stopReason: "end_turn" }]);
  });

  it.each([
    ["streamed whole", ["Let me ", "see."], "Let me see.", ["Let me ", "see."]],
    ["streamed in part", ["Let me "], "Let me see.", ["Let me ", "see."]],
    ["only in the complete record", [], "Let me see.", ["Let me see."]],
    ["other than the complete record", ["Hm."], "Let me see.", ["Hm."]],
    ["left out by the service", [""], "", []],
  ])("shows thinking once: %s", async (_name, parts, complete, shown) => {
    const h = await turn(); await h.send(messageStart);
    for (const thinking of parts) await h.send(partial({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } }));
    await h.send(partial({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque" } }));
    await h.send(assistant([{ type: "thinking", thinking: complete, signature: "opaque" }]));
    await h.send(assistant([{ type: "redacted_thinking", data: "opaque" }]));
    await h.send(textPart("hello")); await h.send(assistant()); await h.send(result()); h.child.close();
    expect(await h.done).toEqual([
      ...shown.map((text) => ({ type: "reasoning_delta", text })),
      { type: "text_delta", text: "hello" }, { type: "message_complete", stopReason: "end_turn" },
    ]);
  });

  const thinkingPart = (thinking: string) => partial({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } });
  const thinkingRecord = (thinking: string) => assistant([{ type: "thinking", thinking, signature: "opaque" }]);
  it.each([
    ["a new message", [thinkingPart("Hm"), messageStart, thinkingPart("Let"), thinkingRecord("Let me")], ["Hm", "Let", " me"]],
    ["a complete record", [thinkingPart("one"), thinkingRecord("one"), thinkingPart("tw"), thinkingRecord("two")], ["one", "tw", "o"]],
  ])("completes the thinking that follows %s", async (_name, records, shown) => {
    const h = await turn(); await h.send(messageStart);
    for (const record of records) await h.send(record);
    await h.send(assistant()); await h.send(result()); h.child.close();
    expect((await h.done).filter(({ type }) => type === "reasoning_delta")).toEqual(shown.map((text) => ({ type: "reasoning_delta", text })));
  });

  it("takes the text of the result when no complete record came", async () => {
    const h = await turn(); await h.send(textPart("he")); await h.send(result()); h.child.close();
    expect(await h.done).toEqual([{ type: "text_delta", text: "he" }, { type: "text_delta", text: "llo" }, { type: "message_complete", stopReason: "end_turn" }]);
  });

  it("shows the refusal and stops when it follows visible text", async () => {
    const h = await turn(); const failure = rejection(h.done);
    await h.send(textPart("some text"));
    await h.send({ ...assistant([]), message: { content: [], stop_reason: "refusal" }, error: "invalid_request" });
    expect(h.events).toEqual([{ type: "text_delta", text: "some text" }]);
    expect(await failure).toMatchObject({ code: "claude-code-request-declined", reason: "service-refusal" });
  });

  it.each([
    ["before the session starts", [textPart("a")], "before-init-stream_event"],
    ["from another session", [init(), { ...textPart("a"), session_id: "another-session" }], "session"],
    ["from an agent", [init(), { ...textPart("a"), parent_tool_use_id: "toolu_1" }], "stream-agent"],
    ["after the result", [init(), result(), textPart("a")], "after-result-stream_event"],
    ["without an event", [init(), { ...textPart("a"), event: "text" }], "stream-event"],
    ["with text that is no text", [init(), partial({ type: "content_block_delta", delta: { type: "text_delta", text: 1 } })], "stream-event"],
  ])("refuses a partial record %s", async (_name, records, reason) => {
    const h = await conversation(); const failure = rejection(collect(h.runtime.streamTurn("hello"))); const child = await h.started;
    for (const record of records) child.send(record); child.close();
    expect(await failure).toMatchObject({ code: "claude-code-runtime-incompatible", reason });
  });

  it("gets no tool call from a partial record, and still holds the real one open", async () => {
    const h = await turn([TOOL]);
    await h.send(textPart("I look"));
    await h.send(assistant([{ type: "text", text: "I look" }]));
    await h.send(partial({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "announced", name: HOST_TOOL, input: {} } }));
    await h.send(partial({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\":\"a\"}" } }));
    expect(h.events).toEqual([{ type: "text_delta", text: "I look" }]);
    await h.send(assistant([{ type: "tool_use", id: "announced", name: HOST_TOOL, input: { path: "a" } }]));
    const answered = vi.fn();
    void h.bridge.invoke("read_project_file", { path: "a" }).then(answered, answered);
    await h.send(partial({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    expect(await h.done).toEqual([{ type: "text_delta", text: "I look" },
      { type: "tool_call", id: expect.any(String), name: "read_project_file", input: { path: "a" } }, { type: "message_complete", stopReason: "tool_use" }]);
    expect(h.child.kill).toHaveBeenCalledTimes(1);
    expect(answered).not.toHaveBeenCalled();
  });

  it("stops in mid-answer", async () => {
    const h = await turn(); const failure = rejection(h.done);
    await h.send(textPart("first "));
    h.controller.abort(); h.child.send(textPart("late"));
    expect(await failure).toMatchObject({ name: "AbortError" });
    expect(h.events).toEqual([{ type: "text_delta", text: "first " }]);
    expect(h.child.kill).toHaveBeenCalledTimes(1);
  });

  it("does not fail on the number or size of partial records, also when they arrive at once", async () => {
    const h = await turn();
    const words = Array.from({ length: 2_000 }, (_, index) => `word${index} `);
    const json = partial({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "x".repeat(4_000) } });
    const lines = [...words.map(textPart), ...Array.from({ length: 2_500 }, () => json), assistant([{ type: "text", text: words.join("") }]), result()];
    const output = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    expect(output.length).toBeGreaterThan(CLAUDE_CODE_MAX_OUTPUT_BYTES);
    h.child.stdout.write(output); h.child.close();
    const events = await h.done;
    expect(shownText(events)).toBe(words.join(""));
    expect(events.at(-1)).toEqual({ type: "message_complete", stopReason: "end_turn" });
  });

  it("takes an unfinished block back when the request is repeated, before the new text arrives", async () => {
    const h = await turn();
    for (const record of [textPart("draft"), messageStart, textPart("hel"), textPart("lo"), assistant(), result()]) h.child.send(record);
    h.child.close();
    await h.done;
    expect(h.events).toEqual([
      { type: "text_delta", text: "draft" },
      { type: "text_replaced", text: "" },
      { type: "text_delta", text: "hel" },
      { type: "text_delta", text: "lo" },
      expect.objectContaining({ type: "message_complete" }),
    ]);
  });
});

// An installed `claude`, and the one place this client is told to look.
function installedCli(root: string, install = true): { executable: string; candidates: () => string[] } {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, "claude");
  if (install) writeCli(executable);
  return { executable, candidates: () => [join(root, "missing", "claude"), executable] };
}

const admitForTest = async (): Promise<void> => undefined;

function writeCli(path: string, body = "#!/bin/sh\n"): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

async function clientHarness(
  script: (child: FakeChild, args: readonly string[]) => void,
  qualification: Qualification = {},
) {
  const directories = await paths(); const harness = spawnHarness(script, qualification);
  const cli = installedCli(directories.runtimeHome);
  const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...harness,
    candidates: cli.candidates, resolveExecutable: async (path) => path, _admitExecutableForTest: admitForTest });
  owners.push(client); return { ...directories, ...harness, ...cli, client };
}

describe("CLI account and verification boundary", () => {
  it("says that the configured proxy cannot be used for status, verification and sign-in", async () => {
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080, auth: { username: "someone", password: "s3cret" } }]);
    onTestFinished(() => configureSubscriptionProxy(async () => [{ kind: "direct" }]));
    const h = await clientHarness((child) => { child.send({ loggedIn: false }); child.close(1); });
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    await expect(h.client.verify()).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    await expect(h.client.startBrowserLogin()).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    expect(h.calls).toHaveLength(0);
  });

  it("asks for the account status on the proxy Ave resolved", async () => {
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080 }]);
    onTestFinished(() => configureSubscriptionProxy(async () => [{ kind: "direct" }]));
    const h = await clientHarness((child) => { child.send({ loggedIn: false }); child.close(1); });
    await h.client.getStatus();
    expect(h.calls[0]?.options.env).toMatchObject({ HTTPS_PROXY: "http://proxy.test:8080" });
  });

  it("classifies the documented logged-out exit 1 as signed out", async () => {
    const h = await clientHarness((child) => { child.send({ loggedIn: false }); child.close(1); });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unverified", connection: "signed-out" });
    expect(managed.forceKillManagedChildProcess).toHaveBeenCalledWith(h.calls[0]!.child, "claude-code-command-complete");
  });

  it.each([
    ["API key", { ...auth, authMethod: "api_key" }, 0],
    ["unknown auth", { loggedIn: true }, 0],
    ["missing subscription", { ...auth, subscriptionType: null }, 0],
    ["inconsistent exit", auth, 1],
    ["malformed JSON", "not-json", 0],
  ])("does not claim connected for %s", async (_name, payload, code) => {
    const h = await clientHarness((child) => { child.send(payload); child.close(code); });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unavailable", connection: "unknown" });
  });

  it("does not parse credential-bearing stderr as an auth response", async () => {
    const h = await clientHarness((child) => { child.stderr.write(JSON.stringify(auth)); child.close(); });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unavailable", connection: "unknown" });
  });

  it("detects and verifies a connected account without any model prompt or account-home capability probe", async () => {
    const h = await clientHarness((child, args) => {
      expect(args).toEqual(["auth", "status"]);
      child.send(auth);
      child.close();
    });
    const spawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((command, args, options) => {
      if (isQualificationProbe(args)) {
        const home = options.env!.HOME!;
        expect(home).not.toBe(h.runtimeHome);
        expect(home.startsWith(join(h.runtimeTempDir, "probe-"))).toBe(true);
        expect(options.env!.CLAUDE_CONFIG_DIR).toBe(home);
        expect(readdirSync(home)).toEqual([]);
        if (process.platform !== "win32") expect(statSync(home).mode & 0o777).toBe(0o700);
      }
      return spawn(command, args, options);
    });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unverified", connection: "connected" });
    expect(await h.client.verify()).toMatchObject({ runtime: "ready", connection: "connected", version: "2.1.311" });
    expect(h.probes).toEqual([["--bare", "--version"], ["auth", "--help"]]);
    for (const [, args, options] of h.spawn.mock.calls) {
      expect(args).not.toContain("-p"); expect(args).not.toContain("--print");
      expect(options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    }
    for (const call of h.calls) {
      expect(call.args).toEqual(["auth", "status"]);
      expect(call.options.env!.HOME).toBe(h.runtimeHome);
      expect(call.child.input).toBe("");
    }
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it("does not retain verification after the account signs out", async () => {
    let loggedIn = true;
    const h = await clientHarness((child) => {
      child.send(loggedIn ? auth : { loggedIn: false }); child.close(loggedIn ? 0 : 1);
    });
    await h.client.verify();
    loggedIn = false;
    expect(await h.client.verify()).toMatchObject({ runtime: "unverified", connection: "signed-out" });
    await expect(h.client.verifiedRuntime()).rejects.toMatchObject({ code: "claude-code-runtime-unverified" });
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it.each(["none", "directories"] as const)(
    "admits directories before sign-in (%s rejected)",
    async (rejected) => {
      const directories = await paths();
      const harness = spawnHarness((child) => { child.send({ loggedIn: false }); child.close(1); }, {});
      const cli = installedCli(directories.runtimeHome);
      const events: string[] = [];
      const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...harness,
        candidates: cli.candidates, resolveExecutable: async (path) => path, _admitExecutableForTest: admitForTest,
      });
      owners.push(client);
      expect(await client.getStatus()).toMatchObject({ runtime: "unverified", connection: "signed-out" });
      events.length = 0;
      const directoryRequests: string[][] = [];
      const assertLocations = executableLocation.assertCodexLocations;
      vi.spyOn(executableLocation, "assertCodexLocations").mockImplementation(async (requests, trustInputs) => {
        if (requests.length > 0 && requests.every((request) => request.kind === "private-directory")) {
          events.push("directories");
          directoryRequests.push(requests.map((request) => request.path));
          if (rejected === "directories") throw new CodexExecutableLocationError("Rejected directories");
        }
        await assertLocations(requests, trustInputs);
      });
      const spawn = harness.spawn.getMockImplementation()!;
      harness.spawn.mockImplementation((command, args, options) => {
        events.push("spawn");
        return spawn(command, args, options);
      });
      harness.spawn.mockClear();
      harness.calls.length = 0;
      if (rejected === "none") {
        expect(await client.startBrowserLogin()).toMatchObject({ connection: "pending" });
        expect(events).toEqual(["directories", "spawn"]);
        expect(harness.spawn).toHaveBeenCalledOnce();
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0]!.args).toEqual(["auth", "login"]);
        await expect(client.verifiedRuntime()).rejects.toMatchObject({ code: "claude-code-runtime-unverified" });
      } else {
        await expect(client.startBrowserLogin()).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
        expect(events).toEqual(["directories"]);
        expect(harness.spawn).not.toHaveBeenCalled();
        expect(harness.calls).toHaveLength(0);
      }
      expect(directoryRequests).toEqual([[directories.runtimeHome, directories.workspaceDir, directories.runtimeTempDir]]);
    },
  );

  it("stop cancels captured commands and prevents future launches", async () => {
    const h = await clientHarness(() => undefined); const pending = h.client.getStatus(); const child = await arrivalBeforeCompletion(h.started, pending);
    await h.client.stop(); expect(await pending).toMatchObject({ runtime: "unavailable" });
    await expect(h.client.verify()).rejects.toThrow(); expect(h.calls).toHaveLength(1); expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid captured UTF-8 rather than replacing protocol bytes", async () => {
    const h = await clientHarness((child) => { child.stdout.write(Buffer.from([0xed])); child.close(); });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unavailable", connection: "unknown" });
  });

  it("opens a complete trusted login URL once and ignores cancelled output", async () => {
    const directories = await paths(); const h = spawnHarness(undefined, {}); const openAuthorizationUrl = vi.fn();
    const cli = installedCli(directories.runtimeHome);
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...h, candidates: cli.candidates,
      resolveExecutable: async (path) => path, _admitExecutableForTest: admitForTest, openAuthorizationUrl }); owners.push(client);
    await client.startBrowserLogin(); const child = await h.started;
    expect(h.calls[0]!.args).toEqual(["auth", "login"]);
    child.stdout.write("See https://untrusted.invalid/help\nhttps://user:secret@claude.ai/oauth\n");
    child.stdout.write("https://claude.ai/oauth/"); await Promise.resolve(); expect(openAuthorizationUrl).not.toHaveBeenCalled();
    child.stdout.write("authorize?code=private\n"); await Promise.resolve();
    child.stderr.write("https://claude.ai/oauth/authorize?code=second\n"); await Promise.resolve();
    expect(openAuthorizationUrl).toHaveBeenCalledTimes(1);
    const login = openAuthorizationUrl.mock.calls[0][1] as import("../oauth-login.js").OAuthLoginOptions;
    await client.stop(); child.stdout.write("https://claude.ai/oauth/authorize?code=late\n");
    await expect(login.completion).resolves.toBeUndefined();
    await Promise.resolve(); expect(openAuthorizationUrl).toHaveBeenCalledTimes(1);
  });

  it("terminates the CLI and reports failure when its login window cancels", async () => {
    const directories = await paths();
    const h = spawnHarness(undefined, {});
    const authorizationOpened = deferred<import("../oauth-login.js").OAuthLoginOptions>();
    const openAuthorizationUrl = vi.fn((_url: string, options: import("../oauth-login.js").OAuthLoginOptions) => {
      authorizationOpened.resolve(options);
    });
    const cli = installedCli(directories.runtimeHome);
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...h, candidates: cli.candidates,
      resolveExecutable: async (path) => path, _admitExecutableForTest: admitForTest, openAuthorizationUrl });
    owners.push(client);
    await client.startBrowserLogin();
    const child = await h.started;
    const killed = deferred<void>();
    child.kill.mockImplementation(() => { killed.resolve(); return true; });
    child.stdout.write("https://claude.ai/oauth/authorize?state=cancel\n");
    const login = await authorizationOpened.promise;
    expect(openAuthorizationUrl).toHaveBeenCalledOnce();
    login.onCancel();
    await killed.promise;
    expect(child.kill).toHaveBeenCalled();
    await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-login-failed" });
  });
});

describe("Claude Code CLI discovery", () => {
  it.runIf(process.platform === "win32")("refuses an earlier package shim without selecting a later native executable", async () => {
    const directories = await paths();
    const npm = join(directories.runtimeHome, "npm");
    const native = join(directories.runtimeHome, "native");
    mkdirSync(npm); mkdirSync(native);
    const executable = join(native, "claude.exe");
    writeCli(join(npm, "claude.cmd")); writeNativeExecutable(executable);
    const harness = spawnHarness((child) => { child.send({ loggedIn: false }); child.close(1); }, {});
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...harness,
      candidates: () => claudeCodeExecutableCandidates({ platform: "win32", env: { PATH: `${npm};${native}` }, homeDir: directories.runtimeHome }),
      resolveExecutable: async (path) => path });
    owners.push(client);
    await expect(client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-native-required" });
    expect(harness.spawn).not.toHaveBeenCalled();
    expect(readdirSync(directories.runtimeTempDir)).toEqual([]);
  });

  it("preserves directory precedence when enumerating native and package launchers", () => {
    const candidates = claudeCodeExecutableCandidates({ platform: "win32",
      env: { PATH: "C:\\npm;C:\\native", USERPROFILE: "C:\\Users\\example", APPDATA: "C:\\Users\\example\\AppData\\Roaming" },
      homeDir: "C:\\Users\\example" });
    expect(candidates.indexOf("C:\\npm\\claude.cmd")).toBeLessThan(candidates.indexOf("C:\\native\\claude.exe"));
    expect(candidates.indexOf("C:\\npm\\claude.cmd")).toBeLessThan(candidates.indexOf("C:\\Users\\example\\.local\\bin\\claude.exe"));
  });

  async function discoveryHarness(qualification: Qualification = {}, install = true) {
    const directories = await paths();
    const harness = spawnHarness((child) => { child.send({ loggedIn: false }); child.close(1); }, qualification);
    const cli = installedCli(directories.runtimeHome, install);
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...harness,
      candidates: cli.candidates, resolveExecutable: async (path) => path, _admitExecutableForTest: admitForTest });
    owners.push(client);
    return { ...directories, ...harness, ...cli, client };
  }

  it("looks on PATH first, then in the official install locations", () => {
    expect(claudeCodeExecutableCandidates({
      platform: "darwin", env: { PATH: "/opt/tools:relative/bin:/usr/bin" }, homeDir: "/Users/example",
    })).toEqual([
      "/opt/tools/claude",
      "/usr/bin/claude",
      "/Users/example/.local/bin/claude",
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]);
    expect(claudeCodeExecutableCandidates({
      platform: "win32", env: { Path: "C:\\Tools;relative", USERPROFILE: "C:\\Users\\example" }, homeDir: "C:\\ignored",
    })).toEqual(["C:\\Tools\\claude.exe", "C:\\Tools\\claude.cmd", "C:\\Users\\example\\.local\\bin\\claude.exe"]);
  });

  it("checks the runtime version identity and advertised auth commands", () => {
    expect(parseClaudeCodeVersion("2.1.303 (Claude Code)\n")).toBe("2.1.303");
    expect(parseClaudeCodeVersion("claude 2.1.303\n")).toBeNull();
    expect(missingClaudeCodeAuthCommands(QUALIFYING_AUTH_HELP)).toEqual([]);
    expect(missingClaudeCodeAuthCommands("Commands:\n  login\n  status\n")).toEqual(["logout"]);
  });

  it("reports a missing CLI as not configured without running anything", async () => {
    const h = await discoveryHarness({}, false);
    expect(await h.client.getStatus()).toMatchObject({ runtime: "not-configured" });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("finds a CLI installed after it reported none, without being pointed at it", async () => {
    const h = await discoveryHarness({}, false);
    expect(await h.client.getStatus()).toMatchObject({ runtime: "not-configured" });
    writeCli(h.executable);
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unverified", connection: "signed-out", version: "2.1.311" });
  });

  it("probes a found CLI once and again only when the file changes", async () => {
    const h = await discoveryHarness();
    await h.client.getStatus();
    await h.client.getStatus();
    expect(h.probes).toEqual([["--bare", "--version"], ["auth", "--help"]]);
    writeCli(h.executable, "#!/bin/sh\n# updated\n");
    await h.client.getStatus();
    expect(h.probes).toHaveLength(4);
  });

  it.each<[string, Qualification, boolean]>([
    ["is not Claude Code", {}, true],
    ["lacks an auth command", { authHelp: "Commands:\n  login\n  status\n" }, false],
  ])("reports a CLI that %s as incompatible and remembers that verdict", async (_name, qualification, foreignVersion) => {
    const h = await discoveryHarness(qualification);
    if (foreignVersion) {
      // A version line in another format is not Claude Code's.
      h.spawn.mockImplementationOnce((_command, args) => {
        const child = new FakeChild(); children.push(child); h.probes.push([...args]);
        setImmediate(() => { child.stdout.write("claude 9.9.9\n"); child.close(); });
        return child as unknown as ChildProcess;
      });
    }
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-incompatible" });
    // The error response still describes the card: the CLI is there but unusable.
    expect(h.client.getCachedStatus()).toMatchObject({
      runtime: "unavailable",
      version: foreignVersion ? null : "2.1.311",
    });
    const probed = h.probes.length;
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-incompatible" });
    expect(h.probes).toHaveLength(probed);
    expect(h.calls).toEqual([]);
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it("reports a CLI whose probe exits non-zero as incompatible, not as a failed operation", async () => {
    // An old CLI without an `auth` subcommand answers `auth --help` with an error.
    const h = await discoveryHarness();
    h.spawn.mockImplementation((_command, args) => {
      const child = new FakeChild(); children.push(child); h.probes.push([...args]);
      setImmediate(() => {
        if (args.includes("--version")) child.stdout.write("2.1.311 (Claude Code)\n");
        child.close(args[0] === "auth" ? 1 : 0);
      });
      return child as unknown as ChildProcess;
    });
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-incompatible" });
    expect(h.client.getCachedStatus()).toMatchObject({ runtime: "unavailable", version: "2.1.311" });
  });

  it.each(["2.1.88", "2.0.76", "2.1.89-beta.1"])("refuses an authenticated release %s below the supported minimum before any other probe and remembers it", async (version) => {
    const h = await discoveryHarness({ version });
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-version-unsupported" });
    expect(h.client.getCachedStatus()).toMatchObject({ runtime: "unavailable", version });
    expect(h.probes).toEqual([["--bare", "--version"]]);
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-version-unsupported" });
    expect(h.probes).toHaveLength(1);
    expect(h.calls).toEqual([]);
  });

  it("admits the supported minimum release itself", async () => {
    const h = await discoveryHarness({ version: CLAUDE_CODE_CLI_MINIMUM_VERSION });
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unverified", version: CLAUDE_CODE_CLI_MINIMUM_VERSION });
  });

  // POSIX execute bits decide "runnable" here; Windows admits only a native `.exe`.
  it.runIf(process.platform !== "win32")("passes over an entry that is not a runnable file, as a shell would", async () => {
    const directories = await paths();
    const harness = spawnHarness((child) => { child.send({ loggedIn: false }); child.close(1); }, {});
    const cli = installedCli(directories.runtimeHome);
    const broken = join(directories.runtimeHome, "stale", "claude");
    mkdirSync(join(directories.runtimeHome, "stale"), { recursive: true });
    writeFileSync(broken, "not runnable");
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, ...harness,
      candidates: () => [broken, cli.executable],
      resolveExecutable: (path) => resolveClaudeCodeSubscriptionExecutable(path), _admitExecutableForTest: admitForTest });
    owners.push(client);
    expect(await client.getStatus()).toMatchObject({ runtime: "unverified", version: "2.1.311" });
    expect(harness.spawn).toHaveBeenCalledWith(cli.executable, expect.anything(), expect.anything());
    expect(harness.spawn).not.toHaveBeenCalledWith(expect.stringContaining("stale"), expect.anything(), expect.anything());
  });

  it("asks again after a probe that could not run", async () => {
    const h = await discoveryHarness();
    h.spawn.mockImplementationOnce((_command, args) => {
      const child = new FakeChild(); children.push(child); h.probes.push([...args]);
      setImmediate(() => child.emit("error", new Error("spawn EACCES")));
      return child as unknown as ChildProcess;
    });
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unavailable" });
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
    expect(await h.client.getStatus()).toMatchObject({ runtime: "unverified", version: "2.1.311" });
  });

  it("checks a changed file again and keeps the sign-in confirmation", async () => {
    const h = await readyClientHarness();
    await expect(h.client.verifiedRuntime()).rejects.toMatchObject({ code: "claude-code-runtime-unverified" });
    await h.client.verify();
    await expect(h.client.verifiedRuntime()).resolves.toBe(h.executable);
    writeCli(h.executable, "#!/bin/sh\n# reinstalled\n");
    await expect(h.client.verifiedRuntime()).resolves.toBe(h.executable);
    expect(h.probes).toHaveLength(4);
    expect(await h.client.getStatus()).toMatchObject({ runtime: "ready", connection: "connected" });
  });

  it("does not require a complete help inventory or a model response before chat", async () => {
    const h = await readyClientHarness();
    await h.client.verify();
    expect(h.probes).not.toContainEqual(["--help"]);
    expect(h.calls.every((call) => call.args[0] === "auth")).toBe(true);
    await expect(h.client.verifiedRuntime()).resolves.toBe(h.executable);
  });

  it("reports unsupported startup options on the first real turn without a synthetic model request", async () => {
    const h = await clientHarness((child, args) => {
      if (args[0] === "auth") { child.send(auth); child.close(); }
      else { child.stderr.write("error: unknown op"); child.stderr.write("tion '--include-partial-messages'\n"); child.close(1); }
    });
    await h.client.verify();
    expect(h.calls.every((call) => call.args[0] === "auth")).toBe(true);
    const runtime = new ClaudeCodeConversationRuntime({ ...h.client.getRuntimePaths(), ...h,
      bridge: new SubscriptionToolBridge([]), resolveRuntime: () => h.client.verifiedRuntime() });
    owners.push(runtime);
    await expect(collect(runtime.streamTurn("the user's first actual request")))
      .rejects.toMatchObject({ code: "claude-code-runtime-incompatible" });
    const turns = h.calls.filter((call) => call.args[0] === "-p");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.child.input).toBe("the user's first actual request");
    expect(readdirSync(h.runtimeTempDir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each(["runtimeHome", "workspaceDir", "runtimeTempDir"] as const)(
    "refuses a session turn after the %s loses its private permissions", async (directory) => {
      const h = await conversation();
      chmodSync(h[directory], 0o777);
      await expect(collect(h.runtime.streamTurn("hello"))).rejects.toMatchObject({ code: "claude-code-runtime-unsafe-location" });
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );

  it("has no way to set or clear a path", async () => {
    const h = await discoveryHarness();
    expect("setExecutable" in h.client).toBe(false);
    expect("clearExecutable" in h.client).toBe(false);
  });
});

describe("Claude service integration", () => {
  it.each([
    ["failed result", "subscription-operation-failed", "result-success"],
    ["unsupported startup", "subscription-runtime-incompatible", "arguments"],
    ["unsupported catalog", "subscription-runtime-incompatible", "init-mcp-server"],
    ["provider startup", "subscription-operation-failed", "exit-code"],
    ["rejected sign-in", "subscription-sign-in-rejected", "service-authentication_failed"],
    ["usage limit", "subscription-usage-limit", "service-rate_limit"],
    ["model change", "subscription-model-changed", "system-model_fallback"],
    ["declined request", "subscription-request-declined", "service-refusal"],
    ["long input", "subscription-input-too-long", "service-context_full"],
  ])("revokes %s and re-verifies before the next session", async (failure, code, reason) => {
    const directories = await paths(); const h = spawnHarness(); const audit = vi.fn();
    const namespace: FeatureNamespaceHandle = {
      dir: directories.runtimeHome,
      async childDir(name) { const path = join(directories.runtimeHome, name); mkdirSync(path, { recursive: true }); return path; },
      async readJson(_name, fallback) { return fallback; }, async writeJson() {},
      createFile: refuseNamespaceFileCreation,
    };
    const status = claudeCodeSubscriptionStatus("ready", "connected", "2.1.311");
    const verify = vi.fn(async () => status);
    const client = {
      getStatus: vi.fn(async () => status), verify, verifiedRuntime: async () => "/approved/claude",
      getRuntimePaths: () => directories, stop: vi.fn(async () => undefined),
    } as unknown as ClaudeCodeSubscriptionClient;
    const service = await SubscriptionRuntimeService.create(async () => undefined, {
      namespace, audit, claudeCodeClient: client,
      codexClient: { stop: vi.fn() } as unknown as CodexAppServerClient,
      acpRegistry: { stopAll: vi.fn() } as unknown as AcpSubscriptionRuntimeRegistry,
      createClaudeCodeConversationRuntime: (options) => new ClaudeCodeConversationRuntime({ ...options, ...h }),
    });
    owners.push(service);
    await service.verify("claude-code");
    const session = await service.openTextSession({ kind: "subscription", provider: "claude-code" });
    const failed = rejection(collect(session.streamTurn("hello")));
    const child = await arrivalBeforeCompletion(h.started, failed);
    if (failure === "unsupported startup") { child.stderr.write("error: unknown option '--strict-mcp-config'\n"); child.close(1); }
    else if (failure === "provider startup") { child.stderr.write("Error: service unavailable\n"); child.close(1); }
    else if (failure === "unsupported catalog") child.send(init(["Bash"]));
    else if (failure === "rejected sign-in") { child.send(init()); child.send({ ...assistant(), error: "authentication_failed" }); child.close(); }
    else if (failure === "model change") { child.send(init()); child.send({ type: "system", subtype: "model_fallback" }); child.close(); }
    else if (failure === "declined request") { for (const record of [init(), { ...assistant(), message: { content: [], stop_reason: "refusal" }, error: "invalid_request" }]) child.send(record); child.close(); }
    else if (failure === "long input") { child.send(init()); child.send({ ...assistant(), error: "invalid_request", api_error_params: { context_full: "single_exchange" } }); child.close(); }
    else if (failure === "usage limit") { child.send(init()); child.send({ ...assistant(), error: "rate_limit" }); child.close(); }
    else { child.send(init()); child.send(result({ is_error: true })); child.close(); }
    expect(await failed).toMatchObject({ code });
    expect(audit).toHaveBeenCalledExactlyOnceWith({ provider: "claude-code", outcome: "session-failed", reason });
    expect((await service.getStatus("claude-code")).capabilities.chat).toBe(false);
    await service.openTextSession({ kind: "subscription", provider: "claude-code" });
    expect(verify).toHaveBeenCalledTimes(2);
  });
});

describe("Claude chat after a restart", () => {
  const SELECTION = { kind: "subscription", provider: "claude-code" } as const;

  // A new service over a new client holds no proof, exactly as after an app restart; only the CLI's own sign-in survives.
  async function restarted(authAnswers: () => unknown = () => auth) {
    const h = await clientHarness((child, args) => {
      if (args[0] === "auth") {
        const answer = authAnswers() as { loggedIn: boolean };
        child.send(answer); child.close(answer.loggedIn ? 0 : 1);
      } else { child.send(init()); child.send(result()); child.close(); }
    });
    const service = await SubscriptionRuntimeService.create(async () => undefined, {
      namespace: {
        dir: h.runtimeHome,
        async childDir(name) { const path = join(h.runtimeHome, name); mkdirSync(path, { recursive: true }); return path; },
        async readJson(_name, fallback) { return fallback; }, async writeJson() {},
        createFile: refuseNamespaceFileCreation,
      },
      claimRuntimeDirectories: async () => undefined,
      claudeCodeClient: h.client,
      codexClient: { stop: vi.fn() } as unknown as CodexAppServerClient,
      acpRegistry: { stopAll: vi.fn() } as unknown as AcpSubscriptionRuntimeRegistry,
      createClaudeCodeConversationRuntime: (options) => new ClaudeCodeConversationRuntime({ ...options, spawn: h.spawn }),
    });
    owners.push(service);
    const announced: string[] = [];
    owners.push({ stop: async () => unsubscribe() });
    const unsubscribe = onSubscriptionRuntimeStatusChanged((provider) => announced.push(provider));
    return { service, announced, executable: h.executable, probes: h.probes, verify: vi.spyOn(h.client, "verify"), commands: () => h.calls.map(({ args }) => args[0] === "auth" ? "auth" : "prompt") };
  }

  it("proves a signed-in runtime on the first turn, before the prompt is sent", async () => {
    const h = await restarted();
    const status = await h.service.getStatus("claude-code");
    expect(status).toMatchObject({ runtime: "unverified", connection: "connected" });
    expect(status.capabilities.chat).toBe(false);
    expect(h.commands()).toEqual(["auth"]);

    const session = await h.service.openTextSession(SELECTION);
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.commands()).not.toContain("prompt");
    expect(await collect(session.streamTurn("hello"))).toContainEqual({ type: "text_delta", text: "hello" });
    expect(h.commands().at(-1)).toBe("prompt");
    expect(h.announced).toEqual(["claude-code"]);
    expect((await h.service.getStatus("claude-code")).capabilities.chat).toBe(true);
  });

  it("shares one proof between turns that start together, and a status read beside them does not revoke it", async () => {
    const h = await restarted();
    const [first, , second] = await Promise.all([
      h.service.openTextSession(SELECTION), h.service.getStatus("claude-code"), h.service.openTextSession(SELECTION),
    ]);
    expect(h.verify).toHaveBeenCalledTimes(1);
    for (const session of [first, second]) {
      expect(await collect(session.streamTurn("hello"))).toContainEqual({ type: "text_delta", text: "hello" });
    }
  });

  it("refuses the turn when the proof fails, sends nothing, and tries again only on the next turn", async () => {
    const h = await restarted();
    h.verify.mockRejectedValueOnce(new subscriptionClient.ClaudeCodeSubscriptionError("claude-code-runtime-unauthenticated"));
    await expect(h.service.openTextSession(SELECTION)).rejects.toMatchObject({ code: "subscription-runtime-unauthenticated" });
    expect((await h.service.getStatus("claude-code")).capabilities.chat).toBe(false);
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.announced).toEqual([]);
    expect(h.commands()).not.toContain("prompt");
    await h.service.openTextSession(SELECTION);
    expect(h.verify).toHaveBeenCalledTimes(2);
  });

  it("refuses the turn when the account signs out before the proof reads it", async () => {
    let reads = 0;
    const h = await restarted(() => ++reads === 1 ? auth : { loggedIn: false });
    await expect(h.service.openTextSession(SELECTION)).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.announced).toEqual(["claude-code"]);
    expect(h.commands()).not.toContain("prompt");
  });

  // Runs `interrupt` after the client finished its proof and before the service records it.
  function interruptFinishedProof(h: Awaited<ReturnType<typeof restarted>>, interrupt: () => Promise<void>): void {
    const prove = subscriptionClient.ClaudeCodeSubscriptionClient.prototype.verify;
    h.verify.mockImplementationOnce(async function (this: ClaudeCodeSubscriptionClient) {
      const proven = await prove.call(this);
      expect(proven).toMatchObject({ runtime: "ready", connection: "connected" });
      await interrupt();
      return proven;
    });
  }

  it("records no proof and refuses the turn when a sign-out lands before the finished proof is recorded", async () => {
    let signedIn = true;
    const h = await restarted(() => signedIn ? auth : { loggedIn: false });
    const verified = vi.spyOn(h.service, "verify");
    interruptFinishedProof(h, async () => { await h.service.logout("claude-code"); signedIn = false; });
    await expect(h.service.openTextSession(SELECTION)).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    // The status the turn announces and acts on; the later refusal of the unproven executable would hide a wrong one.
    expect(await verified.mock.results[0]?.value).toMatchObject({ connection: "signed-out", capabilities: { chat: false } });
    expect((await h.service.getStatus("claude-code", { allowCached: true })).capabilities.chat).toBe(false);
    expect(h.commands()).not.toContain("prompt");
  });

  it("checks an executable that changes before the finished proof is recorded, and sends the message", async () => {
    const h = await restarted();
    interruptFinishedProof(h, async () => {
      writeCli(h.executable, "#!/bin/sh\n# replaced\n");
      expect(await h.service.getStatus("claude-code")).toMatchObject({ runtime: "ready", connection: "connected" });
    });
    const session = await h.service.openTextSession(SELECTION);
    expect(await collect(session.streamTurn("hello"))).toContainEqual({ type: "text_delta", text: "hello" });
    expect(h.probes).toHaveLength(4);
  });

  it("does not attempt a proof for a signed-out account", async () => {
    const h = await restarted(() => ({ loggedIn: false }));
    await expect(h.service.openTextSession(SELECTION)).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.commands()).toEqual(["auth"]);
  });
});

describe("installed CLI check", () => {
  const SELECTION = { kind: "subscription", provider: "claude-code" } as const;

  const fixtureTimestamp = new Date(1_700_000_000_000);

  // The real admission of an installed native file; only the publisher verifier and the CLI processes are simulated.
  async function installed(linked?: "folder" | "file") {
    const authenticate = vi.spyOn(authenticity, "authenticateClaudeCodeExecutable").mockResolvedValue();
    const directories = await paths();
    normalizeFixtureAncestorPermissions(directories.runtimeHome);
    const name = process.platform === "win32" ? "claude.exe" : "claude";
    // Every version has the same size and a whole-second time, so a test changes exactly the value it names.
    const install = (version: string) => {
      const path = writeNativeExecutable(join(directories.runtimeHome, "installed", version, name));
      utimesSync(path, fixtureTimestamp, fixtureTimestamp);
      return path;
    };
    const file = install("1");
    const byFolder = linked === "folder";
    const link = join(directories.runtimeHome, byFolder ? "current" : name);
    const point = (target: string) => { symlinkSync(byFolder ? dirname(target) : target, link, byFolder ? "junction" : "file"); };
    const unlink = () => (byFolder && process.platform === "win32" ? rmdirSync : unlinkSync)(link);
    if (linked) point(file);
    const executable = !linked ? file : byFolder ? join(link, name) : link;
    const h = spawnHarness((child, args) => {
      if (args[0] === "auth") child.send(auth);
      else { child.send(init()); child.send(result()); }
      child.close();
    }, {});
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...directories, spawn: h.spawn, env: {}, candidates: () => [executable] });
    const service = await SubscriptionRuntimeService.create(async () => undefined, {
      namespace: {
        dir: directories.runtimeHome,
        async childDir(name) { const path = join(directories.runtimeHome, name); mkdirSync(path, { recursive: true }); return path; },
        async readJson(_name, fallback) { return fallback; }, async writeJson() {},
        createFile: refuseNamespaceFileCreation,
      },
      claimRuntimeDirectories: async () => undefined,
      claudeCodeClient: client,
      codexClient: { stop: vi.fn() } as unknown as CodexAppServerClient,
      acpRegistry: { stopAll: vi.fn() } as unknown as AcpSubscriptionRuntimeRegistry,
      createClaudeCodeConversationRuntime: (options) => new ClaudeCodeConversationRuntime({ ...options, spawn: h.spawn }),
    });
    owners.push(service);
    const round = async (continuation = false) => {
      const session = await service.openTextSession(SELECTION, continuation ? { continuation } : {});
      const events = await collect(session.streamTurn("hello"));
      await session.stop();
      return events;
    };
    const commands = () => h.calls.map(({ args }) => args[0] === "auth" ? args[1] : "prompt");
    return { ...directories, ...h, executable, file, install, point, unlink, authenticate, client, service, round, commands };
  }

  const answered = expect.arrayContaining([{ type: "text_delta", text: "hello" }]);
  const change = {
    size: (path: string) => {
      const { atime, mtime, mtimeMs } = statSync(path);
      writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from([1])]));
      utimesSync(path, atime, mtime);
      expect(statSync(path).mtimeMs).toBe(mtimeMs);
    },
    time: (path: string) => { const { atime, mtimeMs } = statSync(path); utimesSync(path, atime, new Date(mtimeMs + 5_000)); },
  };

  it("checks an unchanged file once and starts it from where it is installed", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    for (let message = 0; message < 3; message += 1) expect(await h.round()).toEqual(answered);
    expect(h.authenticate).toHaveBeenCalledTimes(1);
    expect(h.probes).toEqual([["--bare", "--version"], ["auth", "--help"]]);
    expect(new Set(h.spawn.mock.calls.map(([command]) => command))).toEqual(new Set([realpathSync(h.executable)]));
  });

  it("shares one check between reads that start together", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await Promise.all([h.client.getStatus(), h.client.getStatus(), h.client.getStatus()]);
    expect(h.authenticate).toHaveBeenCalledTimes(1);
    expect(h.probes).toHaveLength(2);
  });

  it.each(["size", "time"] as const)("checks a file with a new %s once more and sends the message", NATIVE_PROBE_HEAVY_TEST, async (value) => {
    const h = await installed();
    await h.round();
    change[value](h.executable);
    for (let message = 0; message < 2; message += 1) expect(await h.round()).toEqual(answered);
    expect(h.authenticate).toHaveBeenCalledTimes(2);
    expect(h.probes).toHaveLength(4);
  });

  async function followsLink(linked: "folder" | "file"): Promise<void> {
    const h = await installed(linked);
    await h.round();
    // Same size and time as the first version: only the real path tells them apart.
    const next = h.install("2");
    expect(statSync(next)).toMatchObject({ size: statSync(h.file).size, mtimeMs: statSync(h.file).mtimeMs });
    h.unlink();
    h.point(next);
    expect(await h.round()).toEqual(answered);
    change.size(next);
    expect(await h.round()).toEqual(answered);
    expect(h.authenticate.mock.calls.map(([path]) => path)).toEqual([h.file, next, next].map((path) => realpathSync(path)));
    expect(h.spawn.mock.calls.at(-1)?.[0]).toBe(realpathSync(next));
  }

  it("follows a folder link to a new version, and checks the file behind it again when it changes in place", NATIVE_PROBE_HEAVY_TEST,
    () => followsLink("folder"));

  it.runIf(canCreateSymlinks())("follows a file link to a new version, and checks the linked file again when it changes in place", NATIVE_PROBE_HEAVY_TEST,
    () => followsLink("file"));

  it("checks a file replaced between two rounds of one message and goes on", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await h.round();
    change.size(h.executable);
    expect(await h.round(true)).toEqual(answered);
    expect(h.authenticate).toHaveBeenCalledTimes(2);
  });

  it("refuses a changed file whose signature is not valid, before it runs, and asks again on the next message", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await h.round();
    change.size(h.executable);
    h.authenticate.mockRejectedValueOnce(new authenticity.ClaudeCodeAuthenticityError());
    const before = h.spawn.mock.calls.length;
    await expect(h.round()).rejects.toMatchObject({ code: "subscription-runtime-unauthenticated" });
    expect(h.spawn).toHaveBeenCalledTimes(before);
    expect(await h.round()).toEqual(answered);
    expect(h.authenticate).toHaveBeenCalledTimes(3);
  });

  it("checks a file that changes during its check once more, without running the first one", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    h.authenticate.mockImplementationOnce(async () => { change.size(h.executable); });
    expect(await h.client.getStatus()).toMatchObject({ connection: "connected", version: "2.1.311" });
    expect(h.authenticate).toHaveBeenCalledTimes(2);
    expect(h.probes).toHaveLength(2);
  });

  it("checks a file that changes during its command probes once more before a start gets its path", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await h.round();
    change.time(h.executable);
    const answers = h.spawn.getMockImplementation() ?? expect.fail("No CLI answers");
    h.spawn.mockImplementationOnce(answers).mockImplementationOnce((...call) => { change.size(h.executable); return answers(...call); });
    expect(await h.client.verifiedRuntime()).toBe(realpathSync(h.executable));
    expect(h.authenticate).toHaveBeenCalledTimes(3);
    expect(h.probes).toHaveLength(6);
  });

  it("removes a copy that an earlier version left once the installed file passed its check", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    const left = join(h.runtimeHome, `executable-${"a".repeat(64)}`);
    writeNativeExecutable(join(left, process.platform === "win32" ? "runtime.exe" : "runtime"));
    h.authenticate.mockRejectedValueOnce(new authenticity.ClaudeCodeAuthenticityError());
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unauthenticated" });
    expect(existsSync(left)).toBe(true);
    await h.client.getStatus();
    expect(existsSync(left)).toBe(false);
  });

  it("refuses a file that keeps changing during its checks", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    h.authenticate.mockImplementation(async () => { change.size(h.executable); });
    await expect(h.client.getStatus()).rejects.toMatchObject({ code: "claude-code-runtime-unverified" });
    expect(h.authenticate).toHaveBeenCalledTimes(2);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("reads the sign-in once per message, not again for its further rounds", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await h.round();
    h.calls.length = 0;
    await h.round(); await h.round(true);
    expect(h.commands()).toEqual(["status", "prompt", "prompt"]);
    await h.round();
    expect(h.commands()).toEqual(["status", "prompt", "prompt", "status", "prompt"]);
  });

  it("does not continue a message after a sign-out", NATIVE_PROBE_HEAVY_TEST, async () => {
    const h = await installed();
    await h.round();
    const answers = h.spawn.getMockImplementation() ?? expect.fail("No CLI answers");
    await h.service.logout("claude-code");
    h.calls.length = 0;
    h.spawn.mockImplementation((command, args, options) => {
      if (args[1] !== "status") return answers(command, args, options);
      const child = new FakeChild(); children.push(child); h.calls.push({ child, args, options });
      setImmediate(() => { child.send({ loggedIn: false }); child.close(1); });
      return child as unknown as ChildProcess;
    });
    await expect(h.round(true)).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    expect(h.commands()).toEqual(["status"]);
  });
});
