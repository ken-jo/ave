import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { createMxcExtensionRequest, createMxcHolderRequest, createMxcNativeProcess, MXC_FIXTURE_IMAGE_CHAIN } from "../../__tests__/support/mxc-supervisor.js";
import { describe, expect, it, vi } from "vitest";
import { MxcNativeProcess, SEATBELT_CLEANUP_WARNINGS } from "../mxc-native-process.js";
import { MxcCapabilityUnavailableError, MxcNativeCallStackError, MxcProcessCleanupError, MxcProcessContractError, MxcSupervisorLostError } from "../mxc-extension-errors.js";
import { mxcModuleDiagnostics, encodeMxcFrame, MxcFrameDecoder, MXC_FRAME_MAX_BYTES, MXC_START_EVIDENCE_FIELDS, MXC_STREAM_CHUNK_BYTES, type MxcStreamFrame } from "../mxc-extension-protocol.js";
import PINS from "../mxc-launcher-pins.json" with { type: "json" };
import { assertMxcShellCallStack, MXC_SHELL_ASYNC_STACK_BYTES } from "../mxc-shell-supervisor-bootstrap.js";

const GENERATION = "a".repeat(64);
const KEY = Buffer.alloc(32, 1);
const encode = (frame: MxcStreamFrame) => encodeMxcFrame(frame, KEY, "supervisor");
function supervisorPacket(text: string): Buffer {
  const body = Buffer.from(text);
  const mac = createHmac("sha256", KEY).update("supervisor").update(body).digest();
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length + mac.length);
  return Buffer.concat([header, body, mac]);
}
// What a ready frame must carry beside its diagnostics: the request it started and contract fields 1-5.
const STARTED = { requestDigest: "c".repeat(64), startEvidence: { installedPayloadVerified: true, baseContainerReady: true,
  exactRequestAccepted: true, uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true } };

describe("native shell supervisor protocol", () => {
  const header = { version: 1, generation: GENERATION, sequence: 0 } as const;
  const requestPath = resolve("request.json");
  const cwdIdentity = { realpath: resolve("."), dev: "16777229", ino: "18446744073709551615" };
  const shellStart = { ...header, type: "shell-start", requestPath, requestSha256: "c".repeat(64), cwdIdentity } as const;

  it("authenticates the staged start and native child receipts", () => {
    const shellReady = { ...header, type: "shell-ready", id: 42 } as const;
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "host");
    expect([...decoder.read(encodeMxcFrame(shellStart, KEY, "host"))]).toEqual([shellStart]);
    const receipt = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
    expect([...receipt.read(encode(shellReady))]).toEqual([shellReady]);
    expect(() => encode({ ...shellStart, requestSha256: "invalid" })).toThrow(MxcProcessContractError);
    expect(() => encode({ ...shellStart, requestPath: "relative.json" })).toThrow(MxcProcessContractError);
    expect(() => encode({ ...shellReady, id: 0 })).toThrow(MxcProcessContractError);
    const verified = { ...header, type: "shell-cwd-verified" } as const;
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(verified))]).toEqual([verified]);
    const obsolete = { ...verified, id: 42 };
    expect(() => encode(obsolete)).toThrow(MxcProcessContractError);
  });

  it("refuses a staged start without a complete, absolute cwd identity", () => {
    const { cwdIdentity: _omitted, ...withoutIdentity } = shellStart;
    for (const frame of [
      withoutIdentity,
      { ...shellStart, cwdIdentity: { ...cwdIdentity, realpath: "relative" } },
      { ...shellStart, cwdIdentity: { ...cwdIdentity, dev: "-1" } },
      { ...shellStart, cwdIdentity: { ...cwdIdentity, ino: "01" } },
      { ...shellStart, cwdIdentity: { ...cwdIdentity, extra: "x" } },
      { ...shellStart, cwdIdentity: { realpath: cwdIdentity.realpath, dev: cwdIdentity.dev } },
    ]) expect(() => encodeMxcFrame(frame as never, KEY, "host")).toThrow(MxcProcessContractError);
  });

  it("retains the SDK refusal code in the terminal frame", () => {
    const refusal = { ...header, type: "error", code: "start-refused", sdkCode: "malformed_request", message: "Start refused" } as const;
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
    expect([...decoder.read(encode(refusal))]).toEqual([refusal]);
  });

  it("matches every post-run cleanup warning in the pinned native library", () => {
    const library = readFileSync(join("node_modules", PINS.package, PINS.targets["darwin-arm64"].library.member));
    // A reworded pin fails here instead of reporting an unconfirmed cleanup as a clean exit.
    for (const warning of SEATBELT_CLEANUP_WARNINGS) expect(library.includes(warning), warning).toBe(true);
  });

  it("refuses a supervisor whose SDK koffi instance keeps a different asynchronous call stack", () => {
    expect(MXC_SHELL_ASYNC_STACK_BYTES).toBe(8 * 1024 * 1024);
    const koffi = (size: number) => ({ config: () => ({ async_stack_size: size }) }) as unknown as Parameters<typeof assertMxcShellCallStack>[0];
    expect(() => assertMxcShellCallStack(koffi(MXC_SHELL_ASYNC_STACK_BYTES), MXC_SHELL_ASYNC_STACK_BYTES)).not.toThrow();
    // koffi's own default, which overruns while libsandbox compiles a carved profile before exec.
    const unconfigured = () => assertMxcShellCallStack(koffi(128 * 1024), MXC_SHELL_ASYNC_STACK_BYTES);
    expect(unconfigured).toThrow(MxcNativeCallStackError);
    expect(unconfigured).toThrow(MxcCapabilityUnavailableError);
  });
});

describe("owned native process state machine", () => {
  it("takes every stream before wait and disposes once after terminal drain", async () => {
    const fixture = createMxcNativeProcess();
    const process = new MxcNativeProcess(fixture.native);
    expect(fixture.accesses).toEqual(["stdin", "stdout", "stderr", "wait"]);
    expect(process.id).toBe(42);
    const stop = process.dispose();
    expect(process.dispose()).toBe(stop);
    await stop;
    expect(process.state).toBe("terminated");
    expect(fixture.native.kill).toHaveBeenCalledOnce();
    expect(fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it.each([3, Infinity])("asks the pinned SDK at once whether the process ended, leaving one timer (ends at check %s)", async (endsAt) => {
    const { MxcProcess } = await import(pathToFileURL(resolve("node_modules/@microsoft/mxc-sdk/dist/v1/container-process.js")).href);
    const timers = new Set<object>();
    const scheduler = { now: () => 0, cancel: (timer: object) => timers.delete(timer),
      schedule: () => { const timer = {}; timers.add(timer); return timer; } };
    let checks = 0;
    const driver = {
      id: 42, standardInput: new PassThrough(), standardOutput: new PassThrough(), standardError: new PassThrough(),
      warnings: () => [], outputMetadata: () => undefined, free() {},
      poll: () => ({ running: ++checks < endsAt }), wait: () => ({ exitCode: 0, timedOut: false }),
    };
    const process = new MxcNativeProcess(new MxcProcess(driver, undefined, scheduler));
    expect(timers.size).toBe(1);
    await process.checkExitNow();
    expect(checks).toBe(endsAt === 3 ? 3 : 7);
    expect(timers.size).toBe(endsAt === 3 ? 0 : 1);
    expect(process.state).toBe(endsAt === 3 ? "terminated" : "running");
  });

  it("drains unread output on stop", async () => {
    const fixture = createMxcNativeProcess();
    const process = new MxcNativeProcess(fixture.native);
    fixture.stdout.write(Buffer.alloc(128 * 1024));
    fixture.stderr.write(Buffer.alloc(128 * 1024));
    await process.dispose();
    expect(fixture.stdout.readableEnded).toBe(true);
    expect(fixture.stderr.readableEnded).toBe(true);
  });

  it("does not report death after wait rejection", async () => {
    const fixture = createMxcNativeProcess();
    const process = new MxcNativeProcess(fixture.native);
    fixture.reject(new Error("native ownership lost"));
    await expect(process.completion).rejects.toBeInstanceOf(MxcSupervisorLostError);
    await expect(process.dispose()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    expect(process.state).toBe("cleanup-failed");
    expect(fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it("surfaces synchronous disposal failure after a settled exit", async () => {
    const fixture = createMxcNativeProcess();
    fixture.native.dispose.mockImplementation(() => { throw new Error("free failed"); });
    const process = new MxcNativeProcess(fixture.native);
    await expect(process.dispose()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    expect(process.state).toBe("cleanup-failed");
  });

  it("bounds cleanup without treating disposal as death", async () => {
    vi.useFakeTimers();
    try {
      const fixture = createMxcNativeProcess();
      fixture.native.kill.mockImplementation(() => {});
      const process = new MxcNativeProcess(fixture.native);
      const outcome = process.dispose().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await outcome).toBeInstanceOf(MxcProcessCleanupError);
      expect(process.state).toBe("cleanup-failed");
      expect(fixture.native.dispose).toHaveBeenCalledOnce();
      fixture.reject(new Error("disposed"));
    } finally { vi.useRealTimers(); }
  });

  it("retains cleanup failure after a late native completion", async () => {
    vi.useFakeTimers();
    try {
      const fixture = createMxcNativeProcess();
      fixture.native.kill.mockImplementation(() => {});
      const process = new MxcNativeProcess(fixture.native);
      const outcome = process.dispose().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await outcome).toBeInstanceOf(MxcProcessCleanupError);
      fixture.resolve({ exitCode: 0, timedOut: false });
      await process.completion;
      expect(process.state).toBe("cleanup-failed");
      fixture.stdout.end(); fixture.stderr.end();
    } finally { vi.useRealTimers(); }
  });

  it("cleans up when initial wait throws synchronously", () => {
    const fixture = createMxcNativeProcess();
    fixture.native.wait.mockImplementation(() => { throw new Error("wait failed"); });
    expect(() => new MxcNativeProcess(fixture.native)).toThrow(MxcProcessContractError);
    expect(fixture.native.kill).toHaveBeenCalledOnce();
    expect(fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it("preserves a malformed completion as a contract failure", async () => {
    const fixture = createMxcNativeProcess();
    const process = new MxcNativeProcess(fixture.native);
    fixture.resolve({ exitCode: NaN, timedOut: false });
    await expect(process.completion).rejects.toBeInstanceOf(MxcProcessContractError);
    await expect(process.dispose()).rejects.toBeInstanceOf(MxcProcessCleanupError);
  });

  it("refuses missing native endpoints", () => {
    const fixture = createMxcNativeProcess();
    expect(() => new MxcNativeProcess({ ...fixture.native, standardError: null })).toThrow(MxcProcessContractError);
    expect(fixture.native.kill).toHaveBeenCalledOnce();
    expect(fixture.native.dispose).toHaveBeenCalledOnce();
  });
});

describe("bounded supervisor frames", () => {
  it("accepts a PATH program image only when it is the wrapped image in a read-only folder", () => {
    const image = "C:\\tools\\nodejs\\node.exe";
    const folder = "C:\\tools\\nodejs";
    const requestFor = (command: string, readonly: string[], readwrite: string[] = []) => {
      const base = createMxcHolderRequest(command);
      return { ...base, filesystem: { ...base.filesystem, readonlyPaths: [...base.filesystem?.readonlyPaths ?? [], ...readonly],
        readwritePaths: [...base.filesystem?.readwritePaths ?? [], ...readwrite] } };
    };
    const encode = (request: ReturnType<typeof requestFor>, pin: object, protocol: "windows-extension" | undefined = "windows-extension") =>
      encodeMxcFrame({ version: 1, generation: GENERATION, sequence: 0, type: "start", request, ...pin } as MxcStreamFrame, KEY, "host", protocol);
    const granted = requestFor(image, [folder]);
    expect(encode(granted, { pathRuntimeImage: image })).toBeInstanceOf(Buffer);
    const bun = `${folder}\\bun.exe`;
    const root = `D:\\ave\\runtime\\local-generations\\${"a".repeat(64)}\\package`;
    const component = { ...requestFor(bun, [folder, root, `${root}\\index.js`]),
      containment: { type: "processcontainer" as const, config: { filesystem: { enumeratePaths: [root] } } } };
    expect(encode(component, { pathRuntimeImage: bun })).toBeInstanceOf(Buffer);
    expect(() => encode(component, {})).toThrow();
    expect(() => encode({ ...component, containment: { type: "processcontainer",
      config: { filesystem: { enumeratePaths: [folder] } } } }, { pathRuntimeImage: bun })).toThrow();
    for (const [request, pin] of [
      [granted, { pathRuntimeImage: "C:\\tools\\other\\node.exe" }],
      [requestFor(image, []), { pathRuntimeImage: image }],
      [requestFor(image, ["C:\\tools"]), { pathRuntimeImage: image }],
      [requestFor(image, [folder], ["C:\\tools\\nodejs\\lib"]), { pathRuntimeImage: image }],
      [requestFor(image, [folder], ["C:\\tools"]), { pathRuntimeImage: image }],
      [requestFor("C:\\tools\\nodejs\\python.exe", [folder]), { pathRuntimeImage: "C:\\tools\\nodejs\\python.exe" }],
      [granted, { pathRuntimeImage: image, managedPythonImage: image, managedPythonImageSha256: "a".repeat(64) }],
      [{ ...granted, command: granted.command.replace(" --mxc-holder ", " --mxc-mcp-holder ") }, { pathRuntimeImage: image }],
    ] as const) expect(() => encode(request, pin)).toThrow(MxcProcessContractError);
    expect(() => encodeMxcFrame({ version: 1, generation: GENERATION, sequence: 0, type: "start", request: granted, pathRuntimeImage: image } as MxcStreamFrame,
      KEY, "host")).toThrow(MxcProcessContractError);
  });

  it("authenticates the managed image and digest only for the exact inner holder token", () => {
    const image = "C:\\Ave Runtime\\python\\cpython-3.12.16-windows-x86_64-none\\python.exe";
    const request = createMxcHolderRequest(image, ["-I", "-S", "-B"]);
    const start = { version: 1, generation: GENERATION, sequence: 0, type: "start", request } as const;
    const frame = { ...start, managedPythonImage: image, managedPythonImageSha256: "a".repeat(64) };
    const encodeStart = (value: MxcStreamFrame) => encodeMxcFrame(value, KEY, "host", "windows-extension");
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "host", "windows-extension");
    expect([...decoder.read(encodeStart(frame))]).toEqual([frame]);
    expect(() => encodeStart({ ...frame, managedPythonImage: image.toLowerCase() })).toThrow(MxcProcessContractError);
    expect(() => encodeStart({ ...start, managedPythonImage: image })).toThrow(MxcProcessContractError);
    expect(() => encodeStart({ ...start, managedPythonImageSha256: frame.managedPythonImageSha256 })).toThrow(MxcProcessContractError);
    expect(() => encodeStart({ ...frame, managedPythonImageSha256: "bad" })).toThrow(MxcProcessContractError);
    expect(() => encodeStart({ ...frame, request: createMxcExtensionRequest() })).toThrow(MxcProcessContractError);
    expect(() => encodeMxcFrame(frame, KEY, "host")).toThrow(MxcProcessContractError);
  });

  it.each(["integrity", "capability-unavailable", "contract", "supervisor-lost", "cleanup-unverified"] as const)("round trips the typed failure code %s", (code) => {
    const frame: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "error", code, message: "Rejected" };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(frame))]).toEqual([frame]);
  });

  const refusal = { version: 1, generation: GENERATION, sequence: 0, type: "error", code: "bootstrap-refused", message: "Rejected" } as const;
  describe.each(["shell", "windows-extension"] as const)("%s error codes", (protocol) => {
    it.each([
      { name: "a bootstrap refusal array", code: [refusal.code] },
      { name: "a contract code array", code: ["contract"] },
      { name: "an object", code: {} },
      { name: "a number", code: 5 },
      { name: "a boolean", code: true },
      { name: "null", code: null },
      { name: "a missing code", code: undefined },
    ])("rejects $name on encode and decode", ({ code }) => {
      const frame = { ...refusal, code };
      const decode = new MxcFrameDecoder(GENERATION, KEY, "supervisor", protocol);
      expect.soft(() => encodeMxcFrame(frame as MxcStreamFrame, KEY, "supervisor", protocol)).toThrow(MxcProcessContractError);
      expect(() => [...decode.read(supervisorPacket(JSON.stringify(frame)))]).toThrow(MxcProcessContractError);
    });
  });

  it("accepts a bootstrap refusal with a numeric status only on the Windows extension protocol", () => {
    const frame = { ...refusal, win32Status: 5 };
    const packet = encodeMxcFrame(frame, KEY, "supervisor", "windows-extension");
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension").read(packet)]).toEqual([frame]);
    expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "supervisor", "shell").read(packet)]).toThrow(MxcProcessContractError);
    expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension")
      .read(supervisorPacket(JSON.stringify(refusal)))]).toThrow(MxcProcessContractError);
    expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension")
      .read(supervisorPacket(JSON.stringify({ ...refusal, win32Status: "5" })))]).toThrow(MxcProcessContractError);
  });

  it.each(["creating", "spawning", "spawn-authorized"] as const)("authenticates the native creation receipt %s", (type) => {
    const frame: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(frame))]).toEqual([frame]);
  });

  it("requires native identities in a Windows extension creation receipt", () => {
    const base = { version: 1, generation: GENERATION, sequence: 0, type: "creating" } as const;
    const frame = { ...base, imageChain: MXC_FIXTURE_IMAGE_CHAIN };
    const encodeExtension = (value: MxcStreamFrame) => encodeMxcFrame(value, KEY, "supervisor", "windows-extension");
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension");
    expect([...decoder.read(encodeExtension(frame))]).toEqual([frame]);
    expect(() => encodeExtension(base)).toThrow(MxcProcessContractError);
    expect(() => encodeExtension({ ...base, imageChain: [frame.imageChain[0], { ...frame.imageChain[1], identity: "bad" }] }))
      .toThrow(MxcProcessContractError);
  });

  it("authenticates the retained process handle and its acknowledgement", () => {
    const created: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "native-created", id: 42, processHandle: "123456" };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(created))]).toEqual([created]);
    const observed: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "native-observed", id: 42 };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "host").read(encodeMxcFrame(observed, KEY, "host"))]).toEqual([observed]);
  });

  it.each(["0", "-1", "01", "18446744073709551615", "18446744073709551616"])("rejects invalid retained process handle %s", (processHandle) => {
    expect(() => encode({ version: 1, generation: GENERATION, sequence: 0, type: "native-created", id: 42, processHandle })).toThrow(MxcProcessContractError);
  });

  it.each([0, -1, 0x100000000, 1.5])("rejects invalid process receipt PID %s", (id) => {
    for (const type of ["native-created", "native-observed"] as const) {
      expect(() => encode({ version: 1, generation: GENERATION, sequence: 0, type, id, ...(type === "native-created" ? { processHandle: "123" } : {}) } as MxcStreamFrame)).toThrow(MxcProcessContractError);
    }
  });

  it.each([false, true])("authenticates the pending-spawn cancellation observation %s", (spawnPendingAtCancellation) => {
    const frame: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "stopped", spawnPendingAtCancellation };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(frame))]).toEqual([frame]);
  });

  it.each(["0", "-1", "01", "18446744073709551616", "not-a-handle"])("rejects the invalid liveness handle diagnostic %s", (ownerHandle) => {
    expect(() => encode({ version: 1, generation: GENERATION, sequence: 0, type: "ready", id: 42, nodeVersion: "24.22.1", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle, ...STARTED })).toThrow(MxcProcessContractError);
  });

  it("round trips the maximum unsigned native liveness handle diagnostic", () => {
    const frame: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "ready", id: 42, nodeVersion: "24.22.1", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "18446744073709551615", ...STARTED };
    expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(frame))]).toEqual([frame]);
  });

  describe("ready frame start evidence (contract fields 1-5)", () => {
    const ready = { version: 1, generation: GENERATION, sequence: 0, type: "ready", id: 42, nodeVersion: "24.22.1",
      nativeModules: [] as string[], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "5" } as const;
    const refused = (frame: object) => expect(() => encode(frame as MxcStreamFrame)).toThrow(MxcProcessContractError);

    it("carries the started request and all five fields explicitly, true or false", () => {
      const observed = { ...ready, ...STARTED, startEvidence: { ...STARTED.startEvidence, ancestorQueriesSupported: false } };
      expect([...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(encode(observed))]).toEqual([observed]);
    });

    it("refuses a ready frame with no start evidence or no request digest", () => {
      refused(ready);
      refused({ ...ready, requestDigest: STARTED.requestDigest });
      refused({ ...ready, startEvidence: STARTED.startEvidence });
      refused({ ...ready, ...STARTED, requestDigest: "not-a-digest" });
    });

    it.each(MXC_START_EVIDENCE_FIELDS)("refuses a ready frame whose %s is absent or not a boolean", (field) => {
      const absent: Record<string, unknown> = { ...STARTED.startEvidence };
      delete absent[field];
      refused({ ...ready, ...STARTED, startEvidence: absent });
      refused({ ...ready, ...STARTED, startEvidence: { ...STARTED.startEvidence, [field]: "true" } });
    });

    // Field 6 is MCP-only and field 7 is teardown evidence: a start that claims either is refused, as is any 8-13 claim.
    it.each(["standardStreamsRoundTrip", "cleanTermination", "noWorkerPort"])("refuses a ready frame that claims %s", (field) => {
      refused({ ...ready, ...STARTED, startEvidence: { ...STARTED.startEvidence, [field]: true } });
    });
  });

  it("round trips binary chunks across arbitrary boundaries", () => {
    const data = Buffer.from([0, 255, 10, 13, 128]);
    const frame = { version: 1 as const, generation: GENERATION, sequence: 0, type: "stdout" as const, data: data.toString("base64") };
    const bytes = encode(frame);
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
    const received = [...bytes].flatMap((byte) => [...decoder.read(Buffer.from([byte]))]);
    expect(received).toEqual([frame]);
    decoder.end();
  });

  it("handles coalesced frames and rejects replay or another generation", () => {
    const frame = { version: 1 as const, generation: GENERATION, sequence: 0, type: "stop" as const };
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
    expect([...decoder.read(Buffer.concat([encode(frame), encode({ ...frame, sequence: 1 })]))]).toHaveLength(2);
    expect(() => [...decoder.read(encode(frame))]).toThrow(MxcProcessContractError);
    expect(() => [...new MxcFrameDecoder("b".repeat(64), KEY, "supervisor").read(encode(frame))]).toThrow(MxcProcessContractError);
  });

  it("refuses excessive lengths before allocating a body", () => {
    for (const length of [0, MXC_FRAME_MAX_BYTES + 1, 0xffffffff]) {
      const header = Buffer.alloc(4); header.writeUInt32BE(length);
      const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
      expect(() => [...decoder.read(header)]).toThrow(MxcProcessContractError);
      expect(() => [...decoder.read(Buffer.alloc(1))]).toThrow(MxcProcessContractError);
    }
    expect(() => encode({ version: 1, generation: GENERATION, sequence: 0, type: "stdin", data: Buffer.alloc(MXC_STREAM_CHUNK_BYTES + 1).toString("base64") })).toThrow(MxcProcessContractError);
  });

  it("refuses malformed JSON, unknown fields, invalid base64 and truncated EOF", () => {
    const bodies = ["{", JSON.stringify({ version: 1, generation: GENERATION, sequence: 0, type: "stop", extra: true }), JSON.stringify({ version: 1, generation: GENERATION, sequence: 0, type: "stdin", data: "??" })];
    for (const text of bodies) {
      expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(supervisorPacket(text))]).toThrow(MxcProcessContractError);
    }
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor");
    expect([...decoder.read(Buffer.from([0]))]).toEqual([]);
    expect(() => decoder.end()).toThrow(MxcProcessContractError);
  });
});

describe("supervisor frame authentication", () => {
  it("rejects forged keys, direction reflection and modified payloads", () => {
    const frame = { version: 1 as const, generation: GENERATION, sequence: 0, type: "stop" as const };
    const packet = encode(frame);
    expect(() => [...new MxcFrameDecoder(GENERATION, Buffer.alloc(32, 2), "supervisor").read(packet)]).toThrow(/authentication/);
    expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "host").read(packet)]).toThrow(/authentication/);
    const changed = Buffer.from(packet); changed[8] ^= 1;
    expect(() => [...new MxcFrameDecoder(GENERATION, KEY, "supervisor").read(changed)]).toThrow(/authentication/);
  });
});


describe("bounded native dependency diagnostics", () => {
  it("reports truncation without rejecting a large audited module snapshot", () => {
    const modules = Array.from({ length: 2000 }, (_, index) => "C:\\Windows\\System32\\dependency" + index + ".dll");
    modules.push("C:\\installed\\mxc_ffi.dll");
    const diagnostics = mxcModuleDiagnostics(modules);
    expect(diagnostics.nativeModuleCount).toBe(2001);
    expect(diagnostics.nativeModulesTruncated).toBe(true);
    expect(diagnostics.nativeModules).toContain(modules.at(-1));
    const frame: MxcStreamFrame = { version: 1, generation: GENERATION, sequence: 0, type: "ready", id: 42,
      nodeVersion: "24.22.1", ownerHandle: "5", ...STARTED, ...diagnostics };
    expect(() => encode(frame)).not.toThrow();
    expect(() => encode({ ...frame, nativeModulesTruncated: false })).toThrow(MxcProcessContractError);
    expect(() => encode({ ...frame, nativeModuleCount: 0 })).toThrow(MxcProcessContractError);
  });

  it("bounds encoded bytes as well as module count and preserves small snapshots", () => {
    expect(mxcModuleDiagnostics(["small.dll"])).toEqual({ nativeModules: ["small.dll"], nativeModuleCount: 1, nativeModulesTruncated: false });
    const diagnostics = mxcModuleDiagnostics(Array(300).fill("x".repeat(32768)));
    expect(diagnostics).toEqual({ nativeModules: [], nativeModuleCount: 300, nativeModulesTruncated: true });
  });
});
