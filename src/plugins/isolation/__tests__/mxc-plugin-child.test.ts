import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as winPath } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { createMxcHolderRequest } from "../../../__tests__/support/mxc-supervisor.js";
import type { MxcConfinedChildSpawn, MxcConfinedChildSpec } from "../../../permissions/confined-child.js";
import type { OwnedMxcExtensionProcess } from "../../../permissions/mxc-extension-process.js";
import { MxcProcessCleanupError, MxcProcessContractError } from "../../../permissions/mxc-extension-errors.js";
import { liveMxcPluginChildHolder, registerMxcHolderLifetime } from "../../../permissions/mxc-holder-lifetime.js";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../../__tests__/support/mxc-staging-parent.js";
import { bootWindowsHomeDriftFixture } from "../../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { PluginChildTerminationUnverifiedError } from "../plugin-child-transport.js";
import { attachMxcPluginChild, spawnMxcPluginChild } from "../mxc-plugin-child.js";
import { PluginChildInputWriteDecoder, pluginChildInputCredit } from "../plugin-child-credit.js";

const terminationDebug = vi.hoisted(() => vi.fn());
const terminationInfo = vi.hoisted(() => vi.fn());
const terminationWarn = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../lib/logger.js")>();
  return { ...original, createLogger: (name: string) => ({ ...original.createLogger(name), debug: terminationDebug,
    ...(name === "mxc-plugin-child" ? { info: terminationInfo, warn: terminationWarn } : {}) }) };
});

const spawn = vi.hoisted(() => vi.fn());
// The staging parent start-up establishes under the runtime root, as a synthetic path.
vi.mock("../../../permissions/mxc-runtime-root.js", async (importOriginal) => {
  const { SYNTHETIC_MXC_STAGING_PARENT } = await import("../../../__tests__/support/mxc-staging-parent.js");
  return {
    ...await importOriginal<typeof import("../../../permissions/mxc-runtime-root.js")>(),
    mxcStagingParent: (platform: NodeJS.Platform) => platform === "darwin" ? "/ave-runtime/staging" : SYNTHETIC_MXC_STAGING_PARENT,
  };
});
vi.mock("../../../permissions/confined-child.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/confined-child.js")>(),
  spawnMxcConfinedChild: spawn,
  // The admitted holders here are fakes; row 2 liveness is pinned with a real parent in worker-spawn-native-parent.test.ts.
  isMxcConfinedChildLive: () => true,
}));

const STAGING_ID = "0123456789abcdef0123456789abcdef";

function admittedRequest(spec: Pick<MxcConfinedChildSpec, "command" | "args" | "cwd">): ContainerRequest {
  return createMxcHolderRequest(spec.command, spec.args, spec.cwd);
}

function fixture() {
  let resolve!: (result: { exitCode: number; timedOut: boolean }) => void;
  let reject!: (error: Error) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((yes, no) => { resolve = yes; reject = no; });
  const owned: OwnedMxcExtensionProcess = {
    workerStatus: { state: "unknown" },
    id: 42, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), completion,
    diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
    startEvidence: undefined,
    fenceInput: () => {},
    dispose: vi.fn(async () => { resolve({ exitCode: 0, timedOut: false }); }),
    retryDisposal: async () => owned.dispose(),
  };
  const controller = new AbortController();
  const staging = winPath.join(SYNTHETIC_MXC_STAGING_PARENT, STAGING_ID);
  const launch = {
    home: winPath.join(staging, "home"), temp: winPath.join(staging, "temp"),
    filesystemOwnership: { readRoots: [], writeRoots: [staging], hostStorageRoots: [] },
    signal: controller.signal, assertCurrent: vi.fn(), release: vi.fn(),
  };
  const intent = {
    pluginId: "native-probe", command: "C:\\Ave\\runtime.exe", args: ["C:\\Ave\\app\\entry.js"], cwd: "C:\\Ave\\plugins\\Kit",
    envelope: { read: ["C:\\Ave\\plugins\\Kit"], write: ["C:\\Ave\\plugins\\Kit\\data"] },
    floorPierces: [], baseEnv: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const holderRelease = vi.fn(async () => {});
  // Row 2 stand-in: run the adapter's check on the measured request, then hand back the owned process.
  spawn.mockReset().mockImplementation(async (spec: MxcConfinedChildSpec) => {
    spec.assertRequest?.(admittedRequest(spec), spec.cwd);
    return { process: owned, confinement: "windows-mxc", release: holderRelease };
  });
  return { owned, launch, intent, controller, resolve, reject, holderRelease, staging };
}

describe("native plugin stream ownership", () => {
  registerConfigurationOwner();
  // Windows-shaped launches: the adapter branches on the platform it runs on.
  const hostPlatform = process.platform;
  beforeEach(() => { setProcessPlatform("win32"); });
  afterEach(() => { setProcessPlatform(hostPlatform); });
  it.runIf(hostPlatform === "win32")("refuses a native plugin start after transport preparation restamps home", async () => {
    const parent = mkdtempSync(join(tmpdir(), "native-plugin-home-"));
    const boundary = bootWindowsHomeDriftFixture(parent);
    const { launch, intent } = fixture();
    const didSpawn = vi.fn();
    spawn.mockImplementationOnce(async (spec: MxcConfinedChildSpec) => {
      boundary.restamp();
      spec.assertStillValid?.();
      didSpawn();
      throw new Error("Unexpected native spawn");
    });
    try {
      await expect(spawnMxcPluginChild(launch, intent)).rejects.toMatchObject({ reason: "permissions" });
      expect(didSpawn).not.toHaveBeenCalled();
      expect(launch.release).toHaveBeenCalledOnce();
    } finally {
      boundary.close();
      rmSync(parent, { recursive: true, force: true });
    }
  });
  it("uses native streams and the container identity without a relay or process facade", async () => {
    const { owned, launch, resolve } = fixture();
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    const request = Buffer.from("request\n");
    const response = Buffer.from("response\n");
    const sent = new Promise<Buffer>((done) => owned.stdin.once("data", done));
    const received = new Promise<Buffer>((done) => child.link.input.once("data", done));
    const written = new Promise<void>((done, reject) => child.link.output.write(request, (error) => {
      if (error) reject(error);
      else done();
    }));
    const payloads: Buffer[] = [];
    const decoder = new PluginChildInputWriteDecoder();
    decoder.push(await sent, (payload, id, consumed) => {
      payloads.push(payload);
      owned.stdout.write(Buffer.concat([pluginChildInputCredit(id, consumed), response]));
    });
    expect(payloads).toEqual([request]);
    await expect(received).resolves.toEqual(response);
    await written;
    expect(child.pid).toBe(42);
    resolve({ exitCode: 7, timedOut: false });
    await child.waitForExit();
    const gone = vi.fn(); child.link.onGone(gone);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledWith("Plugin child exited code=7 timedOut=false"));
    expect(terminationInfo).toHaveBeenCalledWith({ pluginId: "native-probe", code: 7, elapsedMs: expect.any(Number) }, expect.any(String));
    expect(launch.release).toHaveBeenCalledOnce();
  });

  it("revokes the channel before disposal and releases only after confirmed death", async () => {
    const { owned, launch, controller, resolve } = fixture();
    let settleDisposal!: () => void;
    vi.mocked(owned.dispose).mockImplementation(() => new Promise<void>((yes) => { settleDisposal = yes; }));
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    const fault = vi.fn(); const gone = vi.fn();
    child.link.onFault(fault); child.link.onGone(gone);
    controller.abort();
    expect(fault).toHaveBeenCalledWith("Plugin child admission was revoked");
    await Promise.resolve();
    expect(owned.dispose).toHaveBeenCalledOnce();
    expect(launch.release).not.toHaveBeenCalled(); expect(gone).not.toHaveBeenCalled();
    child.link.terminate("again");
    expect(owned.dispose).toHaveBeenCalledOnce();
    resolve({ exitCode: 1, timedOut: false }); settleDisposal();
    await child.waitForExit();
    expect(launch.release).toHaveBeenCalledOnce();
  });

  it("retains the lease and rejects replacement when cleanup is unverified", async () => {
    const { owned, launch, reject } = fixture();
    const error = new MxcProcessCleanupError("Termination unverified");
    vi.mocked(owned.dispose).mockRejectedValue(error);
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    const gone = vi.fn(); child.link.onGone(gone);
    reject(error);
    await expect(child.waitForExit()).rejects.toBe(error);
    expect(launch.release).not.toHaveBeenCalled(); expect(gone).not.toHaveBeenCalled();
  });

  it("surfaces failed teardown without waiting for a missing completion receipt", async () => {
    const { owned, launch } = fixture();
    const error = new MxcProcessCleanupError("No terminal receipt");
    vi.mocked(owned.dispose).mockRejectedValue(error);
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    const gone = vi.fn(); child.link.onGone(gone);
    child.link.terminate("revoke");
    await expect(child.waitForExit()).rejects.toBe(error);
    expect(launch.release).not.toHaveBeenCalled(); expect(gone).not.toHaveBeenCalled();
    expect(terminationWarn).toHaveBeenCalledWith(
      { pluginId: "native-probe", code: null, elapsedMs: expect.any(Number), error: "No terminal receipt" }, expect.any(String));
  });

  it("reports the start of termination once, synchronously, and replays it to late listeners", async () => {
    const { owned, launch } = fixture();
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    const early = vi.fn();
    child.onTerminating(early);
    child.link.terminate("first"); child.link.terminate("second");
    expect(early).toHaveBeenCalledOnce();
    const late = vi.fn(); child.onTerminating(late);
    expect(late).toHaveBeenCalledOnce();
    await child.waitForExit();
  });

  it("remembers faults for listeners attached after process failure", async () => {
    const { owned, launch, reject } = fixture();
    const child = attachMxcPluginChild(owned, launch, "native-probe", "windows-mxc");
    reject(new Error("Supervisor lost"));
    await child.waitForExit();
    const fault = vi.fn(); child.link.onFault(fault);
    expect(fault).toHaveBeenCalledWith("Supervisor lost");
  });

  it("spawns through row-2 admission with the host's command, grants, staging and a fresh holder", async () => {
    const { launch, intent, staging, owned } = fixture();
    const child = await spawnMxcPluginChild(launch, intent);
    expect(child.pid).toBe(owned.id);
    expect(spawn).toHaveBeenCalledOnce();
    const spec = spawn.mock.calls[0]![0] as MxcConfinedChildSpec;
    expect(spec).toMatchObject({
      command: intent.command, args: intent.args, cwd: intent.cwd, home: launch.home, temp: launch.temp,
      filesystemOwnership: launch.filesystemOwnership, label: "plugin-child:native-probe",
      egressOwner: { kind: "worker", role: "plugin-child", pluginId: "native-probe" },
      // The entry's directory is under the runtime's, so it adds no grant of its own.
      allowRead: ["C:\\Ave\\plugins\\Kit", "C:\\Ave"],
      allowWrite: ["C:\\Ave\\plugins\\Kit\\data", staging],
      baseEnv: intent.baseEnv, signal: launch.signal,
    });
    expect(spec.holder).toEqual({});
    // No per-start probe: the spec carries only the adapter's own request check.
    expect(spec).not.toHaveProperty("probe");
    expect(spec.assertRequest).toBeTypeOf("function");
    // The registration recheck runs inside row 2 (and so in its beforeSpawn), and so does revocation.
    launch.assertCurrent.mockClear();
    spec.assertStillValid!();
    expect(launch.assertCurrent).toHaveBeenCalledOnce();
    await spawnMxcPluginChild(launch, intent);
    expect((spawn.mock.calls[1]![0] as MxcConfinedChildSpec).holder).not.toBe(spec.holder);
    child.link.terminate("done");
    await child.waitForExit();
  });

  it.each([
    ["inside a packaged archive", "C:\\Runtime\\ave.exe", "C:\\Program Files\\Ave\\resources\\app.asar\\dist\\plugin-child-main.js",
      ["C:\\Ave\\plugins\\Kit", "C:\\Runtime"]],
    ["inside an upper-case archive name", "C:\\Runtime\\ave.exe", "C:\\Ave\\resources\\APP.ASAR\\plugin-child-main.js",
      ["C:\\Ave\\plugins\\Kit", "C:\\Runtime"]],
    ["covered by an envelope read", "C:\\Runtime\\ave.exe", "C:\\Ave\\plugins\\Kit\\child\\entry.js",
      ["C:\\Ave\\plugins\\Kit", "C:\\Runtime"]],
    ["outside every other read root (granted)", "C:\\Runtime\\ave.exe", "D:\\checkout\\dist\\plugin-child-main.js",
      ["C:\\Ave\\plugins\\Kit", "C:\\Runtime", "D:\\checkout\\dist"]],
  ])("grants the entry's directory only when needed: %s", async (_label, command, entry, expected) => {
    const { launch, intent } = fixture();
    await spawnMxcPluginChild(launch, { ...intent, command, args: [entry] });
    expect((spawn.mock.calls[0]![0] as MxcConfinedChildSpec).allowRead).toEqual(expected);
  });

  it("publishes its holder as the plugin's worker parent until its termination begins, and never withdraws a later one", async () => {
    const { launch, intent } = fixture();
    const first = await spawnMxcPluginChild(launch, intent);
    const firstHolder = await (spawn.mock.results[0] as { value: Promise<MxcConfinedChildSpawn> }).value;
    expect(liveMxcPluginChildHolder(intent.pluginId)).toBe(firstHolder);
    expect(liveMxcPluginChildHolder("another-plugin")).toBeUndefined();
    first.link.terminate("stop");
    // Withdrawn synchronously, before disposal settles.
    expect(liveMxcPluginChildHolder(intent.pluginId)).toBeUndefined();
    await first.waitForExit();

    const old = fixture();
    const ended = await spawnMxcPluginChild(old.launch, old.intent);
    const next = fixture();
    const replacement = await spawnMxcPluginChild(next.launch, next.intent);
    const replacementHolder = await (spawn.mock.results[0] as { value: Promise<MxcConfinedChildSpawn> }).value;
    ended.link.terminate("replaced");
    expect(liveMxcPluginChildHolder(intent.pluginId)).toBe(replacementHolder);
    replacement.link.terminate("stop");
    expect(liveMxcPluginChildHolder(intent.pluginId)).toBeUndefined();
    await Promise.all([ended.waitForExit(), replacement.waitForExit()]);
  });

  it("revocation fails row 2's validity check", async () => {
    const { launch, intent, controller } = fixture();
    await spawnMxcPluginChild(launch, intent);
    const spec = spawn.mock.calls[0]![0] as MxcConfinedChildSpec;
    controller.abort();
    expect(() => spec.assertStillValid!()).toThrow("revoked");
  });

  it("releases row 2's holder before the planner's state, only after verified death", async () => {
    const { launch, intent, holderRelease, owned } = fixture();
    const order: string[] = [];
    holderRelease.mockImplementation(async () => { order.push("holder"); });
    launch.release.mockImplementation(() => { order.push("planner"); });
    const child = await spawnMxcPluginChild(launch, intent);
    child.link.terminate("stop");
    await child.waitForExit();
    expect(owned.dispose).toHaveBeenCalledOnce();
    expect(order).toEqual(["holder", "planner"]);
  });

  it("treats row 2's completion-driven release and its own as one release on a normal exit", async () => {
    const { launch, intent, owned } = fixture();
    const cleanup = vi.fn(async () => {});
    const lifetime = registerMxcHolderLifetime("plugin-child:native-probe", cleanup);
    // As row 2 does: release on completion, registered before the adapter attaches.
    spawn.mockImplementation(async () => {
      void owned.completion.then(() => lifetime.release(), () => lifetime.release());
      return { process: owned, confinement: "windows-mxc", release: lifetime.release };
    });
    const child = await spawnMxcPluginChild(launch, intent);
    child.link.terminate("stop");
    await expect(child.waitForExit()).resolves.toBeUndefined();
    expect(cleanup).toHaveBeenCalledOnce(); expect(launch.release).toHaveBeenCalledOnce();
  });

  it("keeps the planner's state and rejects exit when row 2's release is unverified", async () => {
    const { launch, intent, holderRelease } = fixture();
    const cleanup = new MxcProcessCleanupError("Extension tree cleanup is unverified");
    holderRelease.mockRejectedValue(cleanup);
    const child = await spawnMxcPluginChild(launch, intent);
    child.link.terminate("stop");
    await expect(child.waitForExit()).rejects.toBe(cleanup);
    expect(launch.release).not.toHaveBeenCalled();
  });

  it.each([
    ["outside the runtime root", (l: { home: string; temp: string }) => { l.home = "C:\\Other\\staging\\0123456789abcdef0123456789abcdef\\home"; }],
    ["named after the plugin", (l: { home: string; temp: string }) => {
      l.home = winPath.join(SYNTHETIC_MXC_STAGING_PARENT, "native-probe", "home"); l.temp = winPath.join(SYNTHETIC_MXC_STAGING_PARENT, "native-probe", "temp");
    }],
    ["shared between HOME and temp", (l: { home: string; temp: string }) => { l.temp = l.home; }],
    ["in different staging directories", (l: { home: string; temp: string }) => {
      l.temp = winPath.join(SYNTHETIC_MXC_STAGING_PARENT, "fedcba9876543210fedcba9876543210", "temp");
    }],
    ["nested below the staging directory", (l: { home: string; temp: string }) => { l.home = winPath.join(l.home, "deeper"); }],
  ])("refuses HOME/temp %s before admission", async (_label, mutate) => {
    const { launch, intent } = fixture();
    mutate(launch);
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toThrow("runtime-root");
    expect(spawn).not.toHaveBeenCalled(); expect(launch.release).toHaveBeenCalledOnce();
  });

  it("rechecks admission after spawn and never retries a revoked holder", async () => {
    const { owned, launch, intent } = fixture();
    launch.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Grant changed"); });
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toThrow("Grant changed");
    expect(spawn).toHaveBeenCalledOnce(); expect(owned.dispose).toHaveBeenCalledOnce();
    expect(launch.release).toHaveBeenCalledOnce();
  });

  it("names the deadline error in the native post-spawn refusal reason", async () => {
    const { owned, launch, intent } = fixture();
    const deadline = new Error("plugin-factory-deadline-passed");
    launch.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw deadline; });
    terminationDebug.mockClear();
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toBe(deadline);
    expect(terminationDebug).toHaveBeenCalledWith(
      "terminating native child %s: %s", intent.pluginId,
      "refused after spawn: plugin-factory-deadline-passed",
    );
    expect(owned.dispose).toHaveBeenCalledOnce();
    expect(launch.release).toHaveBeenCalledOnce();
  });

  it("refuses revoked admission before spawn", async () => {
    const { launch, intent, controller } = fixture();
    controller.abort();
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toThrow("revoked");
    expect(spawn).not.toHaveBeenCalled(); expect(launch.release).toHaveBeenCalledOnce();
  });

  it("keeps startup cleanup failures quarantined without a fallback start", async () => {
    const { launch, intent } = fixture();
    const cleanup = new MxcProcessCleanupError("Cleanup unverified");
    spawn.mockReset().mockRejectedValue(cleanup);
    const failure = await spawnMxcPluginChild(launch, intent).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
    expect((failure as Error).cause).toBe(cleanup);
    expect(spawn).toHaveBeenCalledOnce(); expect(launch.release).not.toHaveBeenCalled();
  });

  it("keeps both the recheck failure and the cleanup failure when the post-spawn teardown is unverified", async () => {
    const { owned, launch, intent } = fixture();
    const cleanup = new MxcProcessCleanupError("Termination unverified");
    vi.mocked(owned.dispose).mockRejectedValue(cleanup);
    const changed = new Error("Grant changed");
    launch.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw changed; });
    const failure = await spawnMxcPluginChild(launch, intent).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
    expect(((failure as Error).cause as AggregateError).errors).toEqual([changed, cleanup]);
    expect(launch.release).not.toHaveBeenCalled();
  });

  it.each([
    ["command", (request: ContainerRequest) => { request.command = "C:\\Other\\runtime.exe C:\\Ave\\app\\entry.js"; }],
    ["working directory", (request: ContainerRequest) => { request.workingDirectory = "C:\\Ave"; }],
    // Exact, not case-folded: a JavaScript fold disagrees with the NTFS upcase table (U+212A KELVIN SIGN).
    ["case-folded working directory", (request: ContainerRequest) => { request.workingDirectory = "c:\\ave\\plugins\\kit"; }],
    ["Kelvin-sign working directory", (request: ContainerRequest) => { request.workingDirectory = "C:\\Ave\\plugins\\Kit".replace("K", "\u212A"); }],
  ])("refuses a measured request whose %s differs from the derived intent, with the contract error", async (_label, mutate) => {
    const { launch, intent } = fixture();
    const base = spawn.getMockImplementation()!;
    spawn.mockImplementation(async (spec: MxcConfinedChildSpec) => base({ ...spec, assertRequest: (request: ContainerRequest, cwd: string) => {
      mutate(request);
      spec.assertRequest?.(request, cwd);
    } }));
    const failure = await spawnMxcPluginChild(launch, intent).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MxcProcessContractError);
    expect((failure as Error).message).toMatch(/^Admitted plugin request does not/u);
    expect(launch.release).toHaveBeenCalledOnce();
  });
});

describe("plugin stderr diagnostics", () => {
  async function capture(run: (stream: OwnedMxcExtensionProcess["stderr"], records: unknown[][]) => void | Promise<void>) {
    const { owned, launch, resolve } = fixture();
    const records: unknown[][] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => { records.push(args); });
    const warn = vi.spyOn(console, "warn").mockImplementation((...args) => { records.push(args); });
    const error = vi.spyOn(console, "error").mockImplementation((...args) => { records.push(args); });
    const child = attachMxcPluginChild(owned, launch, "diagnostic-probe", "windows-mxc");
    try {
      await run(owned.stderr, records);
    } finally {
      await new Promise<void>((done) => { owned.stderr.once("close", done); owned.stderr.destroy(); });
      resolve({ exitCode: 0, timedOut: false });
      await child.waitForExit();
      log.mockRestore(); warn.mockRestore(); error.mockRestore();
      vi.useRealTimers();
    }
  }

  it("attributes native diagnostics with a structured plugin id", async () => {
    await capture((stream, records) => {
      stream.emit("data", Buffer.from("native diagnostic\n"));
      expect(records).toEqual([[expect.stringContaining("native diagnostic"), { pluginId: "diagnostic-probe" }]]);
    });
  });

  it("buffers lines and split multibyte characters across chunks", async () => {
    await capture((stream, records) => {
      const bytes = Buffer.from("ready 한글\nnext\r\n");
      stream.emit("data", bytes.subarray(0, 7));
      expect(records).toHaveLength(0);
      stream.emit("data", bytes.subarray(7));
      expect(records).toEqual([
        [expect.stringContaining("ready 한글"), { pluginId: "diagnostic-probe" }],
        [expect.stringMatching(/next$/u), { pluginId: "diagnostic-probe" }],
      ]);
    });
  });

  it("caps each line in bytes and marks truncation without consuming the next line", async () => {
    await capture((stream, records) => {
      stream.emit("data", Buffer.from("x".repeat(16_384)));
      stream.emit("data", Buffer.from("z".repeat(20_000) + "\nnext\n"));
      expect(records).toHaveLength(2);
      expect(String(records[0]![0])).toMatch(/x+ \[truncated\]$/u);
      expect(Buffer.byteLength(String(records[0]![0]))).toBeLessThan(16_450);
      expect(String(records[0]![0])).not.toContain("z");
      expect(records[1]).toEqual([expect.stringMatching(/next$/u), { pluginId: "diagnostic-probe" }]);
    });
  });

  it("drops rate excess with one summary and keeps the child alive", async () => {
    vi.useFakeTimers();
    // The plugin budget persists across earlier children; elapsed time replenishes it.
    vi.advanceTimersByTime(5_000);
    await capture((stream, records) => {
      stream.emit("data", Buffer.from("line\n".repeat(600)));
      expect(records).toHaveLength(500);
      vi.advanceTimersByTime(1_000);
      expect(records).toHaveLength(501);
      expect(records[500]).toEqual([expect.stringContaining("rate limit"), { pluginId: "diagnostic-probe", droppedLines: 100 }]);
      stream.emit("data", Buffer.from("resumed\n"));
      expect(records).toHaveLength(502);
      expect(stream.destroyed).toBe(false);
    });
  });

  it("redacts free-text credentials before logging", async () => {
    await capture((stream, records) => {
      stream.emit("data", Buffer.from("authorization: Bearer private-token-123\n"));
      expect(JSON.stringify(records)).not.toContain("private-token-123");
      expect(JSON.stringify(records)).toContain("REDACTED");
    });
  });
});

describe("macOS plugin child admission", () => {
  const hostPlatform = process.platform;
  beforeEach(() => { setProcessPlatform("darwin"); });
  afterEach(() => { setProcessPlatform(hostPlatform); });

  it("stages under the macOS parent, ranks POSIX read roots, sends no Windows request check and reports macos-seatbelt", async () => {
    const { owned } = fixture();
    const staging = "/ave-runtime/staging/0123456789abcdef0123456789abcdef";
    const launch = {
      home: `${staging}/home`, temp: `${staging}/temp`,
      filesystemOwnership: { readRoots: [], writeRoots: [staging], hostStorageRoots: [] },
      signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn(),
    };
    const intent = {
      pluginId: "mac-probe", command: "/Applications/Ave.app/Contents/MacOS/Ave",
      args: ["/Applications/Ave.app/Contents/Resources/app.asar/dist/plugin-child-main.js"], cwd: "/Users/u/.ave/plugins/Kit",
      envelope: { read: ["/Users/u/.ave/plugins/Kit"], write: ["/Users/u/.ave/plugins/Kit/data"] }, floorPierces: [], baseEnv: { ELECTRON_RUN_AS_NODE: "1" },
    };
    spawn.mockReset().mockImplementation(async () => ({ process: owned, confinement: "macos-seatbelt", release: vi.fn(async () => {}) }));
    const child = await spawnMxcPluginChild(launch, intent);
    const spec = spawn.mock.calls[0]?.[0] as MxcConfinedChildSpec;
    expect(spec).toMatchObject({ stagingRoot: staging, allowWrite: ["/Users/u/.ave/plugins/Kit/data", staging],
      // The runtime reads its bundle's Contents (Frameworks, and the entry's packaged archive in Resources) as a grant.
      allowRead: ["/Users/u/.ave/plugins/Kit", "/Applications/Ave.app/Contents"] });
    expect(spec).not.toHaveProperty("assertRequest");
    expect(child.containerConfinement).toBe("macos-seatbelt");
    child.link.terminate("done");
    await child.waitForExit();
  });

  it.runIf(process.platform === "darwin")("grants an unpacked entry's nearest node_modules and its package.json, and no more of the checkout", async () => {
    const { owned } = fixture();
    const staging = "/ave-runtime/staging/0123456789abcdef0123456789abcdef";
    const checkout = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-dev-checkout-")));
    try {
      mkdirSync(join(checkout, "node_modules"));
      writeFileSync(join(checkout, "package.json"), "{}");
      mkdirSync(join(checkout, ".cache", "child"), { recursive: true });
      spawn.mockReset().mockImplementation(async () => ({ process: owned, confinement: "macos-seatbelt", release: vi.fn(async () => {}) }));
      const child = await spawnMxcPluginChild({ home: `${staging}/home`, temp: `${staging}/temp`,
        filesystemOwnership: { readRoots: [], writeRoots: [staging], hostStorageRoots: [] },
        signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn() }, {
        pluginId: "mac-probe", command: `${checkout}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`,
        args: [join(checkout, ".cache", "child", "plugin-child-main.mjs")], cwd: "/srv/kit",
        envelope: { read: ["/srv/kit"], write: [] }, floorPierces: [], baseEnv: {},
      });
      // The runtime's bundle Contents, the entry's folder, the node_modules its external packages load from, and the
      // package.json Node reads for its scope; the checkout itself stays ungranted.
      expect((spawn.mock.calls[0]?.[0] as MxcConfinedChildSpec | undefined)?.allowRead).toEqual(["/srv/kit",
        `${checkout}/node_modules/electron/dist/Electron.app/Contents`, join(checkout, ".cache", "child"), join(checkout, "node_modules"), join(checkout, "package.json")]);
      child.link.terminate("done");
      await child.waitForExit();
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "darwin")("grants no node_modules outside the checkout that holds the runtime", async () => {
    const { owned } = fixture();
    const staging = "/ave-runtime/staging/0123456789abcdef0123456789abcdef";
    const checkout = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-dev-checkout-")));
    const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-elsewhere-")));
    try {
      mkdirSync(join(checkout, "node_modules"));
      // A folder beside the checkout with its own packages: a walk from an entry there must not reach them.
      mkdirSync(join(elsewhere, "node_modules"));
      writeFileSync(join(elsewhere, "package.json"), "{}");
      mkdirSync(join(elsewhere, "child"));
      for (const command of [`${checkout}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`,
        "/Applications/Ave.app/Contents/MacOS/Ave"]) {
        spawn.mockReset().mockImplementation(async () => ({ process: owned, confinement: "macos-seatbelt", release: vi.fn(async () => {}) }));
        const child = await spawnMxcPluginChild({ home: `${staging}/home`, temp: `${staging}/temp`,
          filesystemOwnership: { readRoots: [], writeRoots: [staging], hostStorageRoots: [] },
          signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn() }, {
          pluginId: "mac-probe", command, args: [join(elsewhere, "child", "plugin-child-main.mjs")], cwd: "/srv/kit",
          envelope: { read: ["/srv/kit"], write: [] }, floorPierces: [], baseEnv: {},
        });
        const reads = (spawn.mock.calls[0]?.[0] as MxcConfinedChildSpec | undefined)?.allowRead ?? [];
        expect(reads).toContain(join(elsewhere, "child"));
        expect(reads.filter((path) => path.startsWith(elsewhere) && path !== join(elsewhere, "child"))).toEqual([]);
        child.link.terminate("done");
        await child.waitForExit();
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("grants an entry directory outside every read root once, with POSIX containment", async () => {
    const { owned } = fixture();
    const staging = "/ave-runtime/staging/0123456789abcdef0123456789abcdef";
    spawn.mockReset().mockImplementation(async () => ({ process: owned, confinement: "macos-seatbelt", release: vi.fn(async () => {}) }));
    const child = await spawnMxcPluginChild({ home: `${staging}/home`, temp: `${staging}/temp`,
      filesystemOwnership: { readRoots: [], writeRoots: [staging], hostStorageRoots: [] },
      signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn() }, {
      pluginId: "mac-probe", command: "/opt/ave/runtime", args: ["/srv/ave-dev/dist/plugin-child-main.js"], cwd: "/srv/kit",
      envelope: { read: ["/srv/kit"], write: [] }, floorPierces: [], baseEnv: {},
    });
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({ allowRead: ["/srv/kit", "/opt/ave", "/srv/ave-dev/dist"] });
    child.link.terminate("done");
    await child.waitForExit();
  });
});
