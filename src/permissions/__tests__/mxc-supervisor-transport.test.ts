import { createWindowsPinScope } from "../../shared/windows-boot-path-facts.js";
import { drainMxcHolderLifetimes, registerMxcHolderLifetime } from "../mxc-holder-lifetime.js";
import { ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { ContainerRequest, MxcProcess, ProbeOutput } from "@microsoft/mxc-sdk/v1";
import type * as Ffi from "koffi";
import { describe, expect, it, vi } from "vitest";
import { createPackage } from "@electron/asar";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import * as backendEvidence from "../windows-confinement-evidence.js";
import { createMxcExtensionRequest, createMxcHolderRequest, createMxcNativeProcess, MXC_FIXTURE_IMAGE_CHAIN as IMAGE_CHAIN } from "../../__tests__/support/mxc-supervisor.js";
import { _spawnMxcExtensionProcessForTest, assertMxcExtensionSupervisorArtifacts, assertMxcExtensionSupervisorPreflight, spawnMxcExtensionProcess, spawnMxcExtensionProcessForDiagnostics, type OwnedMxcExtensionProcess, type MxcProcessLifecycleEvent } from "../mxc-extension-process.js";
import { MxcExtensionChannel } from "../mxc-extension-channel.js";
import { encodeMxcFrame, MXC_FRAME_MAX_BYTES, MXC_STREAM_CHUNK_BYTES, mxcRequestDigest } from "../mxc-extension-protocol.js";
import { serveMxcSupervisor } from "../mxc-supervisor-service.js";
import { assertMxcSdkInventory, MxcIntegrityError } from "../../../scripts/lib/mxc-sdk-integrity.mjs";
import PINS from "../mxc-launcher-pins.json" with { type: "json" };
import { DependencySealMismatchError, MxcCapabilityUnavailableError, MxcImagePathUnverifiedError, MxcInstallAclWeakError, MxcLaunchRejectedError, MxcProcessCleanupError, MxcProcessContractError, MxcSupervisorLostError, mxcLaunchRejection } from "../mxc-extension-errors.js";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { substitutionOutcome } from "../../../tools/mxc-probes/packaged-holder-boundary.mjs";
import type { MxcSupervisorRuntime } from "../mxc-supervisor-bootstrap.js";
import { createMxcImageDaclReader } from "../mxc-supervisor-image-dacl.js";
import { holdMxcSupervisorImage } from "../mxc-supervisor-image-hold.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { createMxcStartAuthorization } from "../mxc-start-authorization.js";
import { holdWindowsDirectory, type HeldWindowsDirectory } from "../../shared/windows-path-facts.js";
import { adoptMxcApprovedReadHold } from "../mxc-supervisor-approved-child.js";
import { adoptMxcSupervisorDirectoryHold } from "../mxc-supervisor-cwd-hold.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { getHostResources } from "../../main/host-resources.js";
import { spawnManaged } from "../../main/managed-child-processes.js";
import * as obligations from "../admitted-obligation.js";
import * as runtimeRoot from "../mxc-runtime-root.js";
import * as releaseGate from "../mxc-start-authorization.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

vi.mock("../../main/host-resources.js", () => {
  const getHostResources = vi.fn(() => ({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
  return { getHostResources, getConfiguredHostResources: getHostResources, hostExecutable: () => process.execPath };
});
vi.mock("../../main/managed-child-processes.js", () => ({ spawnManaged: vi.fn() }));


function passingPayloadVerifiers() {
  return {
    verifyMxcSdk: vi.fn(() => ({ sdkRoot: "", nativeDirectories: [], addonPath: "" })),
    verifyMxcSupervisorRuntime: vi.fn(() => [process.execPath]),
  };
}

function withPackagedSupervisor(run: (parent: string, nodeModules: string) => void): void {
  const parent = mkdtempSync(join(tmpdir(), "mxc-supervisor-preflight-"));
  const entry = join(parent, "app.asar", "dist", "src", "main");
  const staging = vi.spyOn(runtimeRoot, "mxcStagingParent").mockReturnValue(parent);
  vi.mocked(getHostResources).mockReturnValue({ resourcePath: parent, isPackaged: true });
  const previousNoAsar = process.noAsar;
  // The fixture uses an unpacked directory at the packaged supervisor path.
  process.noAsar = true;
  try {
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "mxc-extension-supervisor.js"), "");
    const nodeModules = join(parent, "app.asar.unpacked", "node_modules");
    const architecture = process.arch as keyof typeof PINS.sdk.architectures;
    for (const relative of Object.keys({ ...PINS.sdk.files, ...PINS.sdk.architectures[architecture] })) {
      const file = join(nodeModules, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    const runtimePins = join(parent, "mxc", process.arch, "supervisor-runtime-pins.json");
    mkdirSync(dirname(runtimePins), { recursive: true });
    writeFileSync(runtimePins, "");
    run(parent, nodeModules);
  } finally {
    vi.mocked(getHostResources).mockReturnValue({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    staging.mockRestore();
    try {
      rmSync(parent, { recursive: true, force: true });
    } finally {
      process.noAsar = previousNoAsar;
    }
  }
}

function transportFixture(request = createMxcExtensionRequest(), holdStartWrite?: (complete: () => void) => void) {
  const fixture = createMxcNativeProcess();
  const probe = vi.fn(() => ({ tier: "base-container", needsDaclAugmentation: false, probes: { baseContainerSupportsEnumeratePaths: true } } as ProbeOutput));
  const spawn = vi.fn(async () => fixture.native as unknown as MxcProcess);
  const runtime: MxcSupervisorRuntime = { ownerHandle: "271828",
    inspectDependency: () => { throw new Error("Unexpected dependency"); },
    holdExecutable: vi.fn(command => ({ command, chain: IMAGE_CHAIN, release: vi.fn() })), pinProcess: vi.fn(() => ({ value: "161803", close: vi.fn() })), sdk: { probe, spawn }, auditModules: vi.fn(() => ["verified-unit-path"]) };
  const bootstrap = vi.fn(async () => runtime);
  let child!: ChildProcess;
  let liveness!: PassThrough;
  let events!: PassThrough;
  let service!: Promise<void>;
  const fatal = vi.fn();
  const spawnSupervisor = vi.fn((_entry: string, _modules: string, generation: string) => {
    const controls = new PassThrough(); events = new PassThrough(); liveness = new PassThrough();
    if (holdStartWrite) {
      vi.spyOn(controls, "_write").mockImplementationOnce((chunk, _encoding, callback) => {
        controls.push(chunk);
        holdStartWrite(() => callback());
      });
    }
    const diagnostics = new PassThrough();
    child = Object.assign(new EventEmitter(), {
      pid: MADE_UP_PID, stdin: controls, stdout: events, stderr: diagnostics, stdio: [controls, events, diagnostics, liveness],
      kill: vi.fn(() => { liveness.end(); events.destroy(); child.emit("close", 1, null); return true; }),
    }) as unknown as ChildProcess;
    service = new Promise<Buffer>((resolve) => liveness.once("data", resolve))
      .then((key) => serveMxcSupervisor(new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension"), liveness, bootstrap, fatal));
    void service.then(() => child.emit("close", 0, null), () => child.emit("close", 1, null));
    return child;
  });
  const launch = (signal?: AbortSignal, onLifecycle?: (event: MxcProcessLifecycleEvent) => void, beforeSpawn?: () => void, onOwned?: (owned: OwnedMxcExtensionProcess) => void,
    preparation?: Parameters<typeof _spawnMxcExtensionProcessForTest>[8]) => _spawnMxcExtensionProcessForTest(request, "unit-modules", "unit-entry", spawnSupervisor, signal, onLifecycle, beforeSpawn, onOwned, preparation);
  return { fixture, probe, spawn, bootstrap, runtime, launch, spawnSupervisor, fatal, get child() { return child; }, get liveness() { return liveness; }, get service() { return service; } };
}

async function collect(stream: PassThrough): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("supervisor transport and lifecycle with an injected SDK (unit only)", () => {
  it("hands a timed-out holder to the Quit drain without waiting for a retirement retry", async () => {
    const f = transportFixture();
    const process = await f.launch();
    const close = deferred<unknown[]>();
    const emit = f.child.emit.bind(f.child);
    vi.spyOn(f.child, "emit").mockImplementation((event, ...args) => {
      if (event !== "close") return emit(event, ...args);
      close.resolve(args);
      return true;
    });
    vi.mocked(f.child.kill).mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = process.dispose().catch((error: unknown) => error);
      const receipt = await close.promise;
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
      expect(await first).toBeInstanceOf(MxcSupervisorLostError);
      const holder = registerMxcHolderLifetime("timed-out extension", retry => retry ? process.retryDisposal() : process.dispose());
      const drain = async () => {
        const rejected = vi.fn();
        void drainMxcHolderLifetimes().catch(rejected);
        await vi.advanceTimersByTimeAsync(0);
        expect(rejected).toHaveBeenCalledWith(expect.objectContaining({
          errors: [expect.objectContaining({ cause: await first })],
        }));
      };
      await drain();
      const retry = holder.retryRelease();
      await drain();
      emit("close", ...receipt);
      await expect(retry).resolves.toBeUndefined();
      await expect(drainMxcHolderLifetimes()).resolves.toBeUndefined();
      expect(f.child.kill).toHaveBeenCalledOnce();
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.runIf(process.platform === "win32").each([
    "protected spelling", "remapped drive", "substituted directory", "different install identity", "unverified drive", "off boot drive",
    "missing native name", "different native volume", "different native suffix", "different native image identity",
  ])(
    "binds SDK creation to the native image path (%s)", async (scenario) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-volume-binding-")));
      const image = join(root, "image.exe");
      const request = { ...createMxcExtensionRequest(), command: `"${image}" --fixture "with spaces"` };
      const f = transportFixture(request);
      const owned = deferred<void>();
      try {
        writeFileSync(image, "image fixture");
        const { default: native } = await import("koffi");
        const kernel = native.load("kernel32.dll");
        let verifiedRoot: number | bigint | undefined;
        let sdkImage: number | bigint | undefined;
        const binding = { func(signature: string) {
          const call = kernel.func(signature);
          if (signature.includes("CreateFileW")) return (...args: unknown[]) => {
            const handle = call(...args);
            if (typeof args[0] === "string") {
              if (args[0].includes("GLOBAL??")) verifiedRoot = handle;
              if (args[0].endsWith("image.exe") && args[0].startsWith(String.raw`\\.\GLOBALROOT\Device`)) sdkImage = handle;
            }
            return handle;
          };
          if (signature.includes("GetFinalPathNameByHandleW")) {
            return (handle: number | bigint, bytes: Buffer, size: number, flags: number) => {
              const length = call(handle, bytes, size, flags);
              if (!length) return length;
              const original = bytes.toString("utf16le", 0, length * 2);
              if (flags === 1 && handle !== verifiedRoot && scenario === "substituted directory") {
                return bytes.write(original.replace(/(Volume\{[^}]+\}\\)/u, "$1substituted\\"), 0, "utf16le") / 2;
              }
              if (flags === 2 && original.endsWith("\\image.exe")) {
                if (scenario === "missing native name") return 0;
                if (scenario === "different native volume") return bytes.write(original.replace(/HarddiskVolume\d+/iu, "HarddiskVolume9999"), 0, "utf16le") / 2;
                if (scenario === "different native suffix") return bytes.write(original.replace(/image\.exe$/iu, "other.exe"), 0, "utf16le") / 2;
              }
              return length;
            };
          }
          if (signature.includes("GetFileInformationByHandleEx")) {
            return (handle: number | bigint, kind: number, bytes: Buffer, size: number) => {
              const ok = call(handle, kind, bytes, size);
              if (ok && kind === 18 && handle === verifiedRoot) {
                if (scenario === "remapped drive") bytes[0] ^= 1;
                if (scenario === "different install identity") bytes[8] ^= 1;
              }
              if (ok && kind === 18 && handle === sdkImage && scenario === "different native image identity") bytes[8] ^= 1;
              return ok;
            };
          }
          return call;
        } } as unknown as Ffi.LibraryHandle;
        const imageDrive = win32.parse(root).root;
        let bootDrive = imageDrive;
        if (scenario === "unverified drive") bootDrive = "";
        if (scenario === "off boot drive") bootDrive = imageDrive.toLowerCase() === "c:\\" ? "D:\\" : "C:\\";
        f.runtime.holdExecutable = command => holdMxcSupervisorImage(binding, command, root,
          () => ({ owner: "S-1-5-18", nullDacl: false, aces: [] }), bootDrive);
        if (scenario !== "protected spelling") {
          await expect(f.launch()).rejects.toMatchObject({ code: "image-path-unverified" });
          await expect(f.service).rejects.toMatchObject({ code: "image-path-unverified" });
          expect(f.probe).not.toHaveBeenCalled();
          expect(f.spawn).not.toHaveBeenCalled();
        } else {
          const child = await f.launch(undefined, event => { if (event.type === "native-created") owned.resolve(); });
          try {
            await owned.promise;
            expect(f.probe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
              command: expect.stringMatching(/^"\\\\\.\\GLOBALROOT\\Device\\HarddiskVolume\d+\\.*\\image\.exe" --fixture "with spaces"$/u),
            }));
            expect(f.spawn.mock.calls).toEqual(f.probe.mock.calls);
          } finally { await child.dispose(); }
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    },
  );
  it.each([
    ["verifies the matching managed Python digest through the held image handle", "fixed drive"],
    ["refuses a managed Python byte swap after host verification before SDK spawn", "swapped bytes"],
    ...["non-fixed drive", "different native volume", "substituted GUID path", "different volume serial"]
      .map(scenario => [`binds the managed Python image to its own fixed volume (${scenario})`, scenario]),
  ])(
    "%s", async (_name, scenario) => {
      const root = "D:\\";
      const paths = [`${root}runtime`, `${root}runtime\\python.exe`];
      const identities = [Buffer.alloc(24), Buffer.alloc(24), Buffer.alloc(24)];
      for (const [index, identity] of identities.entries()) {
        identity.writeUInt32LE(17, 0);
        identity.writeUInt32LE(index + 1, 8);
      }
      const image = paths[1];
      let pathBytes = Buffer.from("verified interpreter");
      const digest = createHash("sha256").update(pathBytes).digest("hex");
      if (scenario === "swapped bytes") pathBytes = Buffer.from("replaced interpreter");
      let imageBytes = Buffer.alloc(0);
      let offset = 0;
      const open = vi.fn((path: string) => {
        if (path === image) {
          imageBytes = pathBytes;
          offset = 0;
        }
        return [`\\\\?\\GLOBALROOT\\GLOBAL??\\${root}`, ...paths].indexOf(path) + 1;
      });
      const read = vi.fn((handle: number, buffer: Buffer, _size: number, count: Buffer, _overlapped: null) => {
        if (handle !== 3) return 0;
        const copied = imageBytes.copy(buffer, 0, offset, offset + 8);
        offset += copied;
        count.writeUInt32LE(copied);
        return 1;
      });
      const driveType = vi.fn(() => scenario === "non-fixed drive" ? 2 : 3);
      const guid = "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\";
      const bindings: Record<string, (...args: never[]) => unknown> = {
        CreateFileW: open,
        ReadFile: read,
        GetDriveTypeW: driveType,
        CloseHandle: vi.fn(() => 1),
        GetFileInformationByHandleEx(handle: number, kind: number, bytes: Buffer) {
          if (kind === 9) bytes.writeUInt32LE(handle === 3 ? 0x80 : 0x10);
          else if (kind === 18) {
            identities[handle - 1].copy(bytes);
            if (handle === 3 && scenario === "different volume serial") bytes[0] ^= 1;
          } else return 0;
          return 1;
        },
        GetFinalPathNameByHandleW(handle: number, bytes: Buffer, _size: number, flags: number) {
          const suffix = handle === 1 ? "" : paths[handle - 2].slice(root.length);
          let path = flags === 1 ? guid + suffix : `\\Device\\HarddiskVolume17\\${suffix}`;
          if (handle === 3 && flags === 2 && scenario === "different native volume") path = path.replace("HarddiskVolume17", "HarddiskVolume18");
          if (handle === 3 && flags === 1 && scenario === "substituted GUID path") path = path.replace("01234567", "11234567");
          return bytes.write(path, 0, "utf16le") / 2;
        },
      };
      const binding = { func: (signature: string) => {
        const name = /__stdcall (\w+)/u.exec(signature)?.[1];
        if (!name || !Object.hasOwn(bindings, name)) throw new Error("Missing image test binding");
        return bindings[name];
      } } as unknown as Ffi.LibraryHandle;
      const readDacl = vi.fn(() => undefined);
      const hold = () => holdMxcSupervisorImage(binding, `"${image}" -I`, "C:\\Ave", readDacl, "C:\\", image, digest);
      if (scenario === "fixed drive") {
        const held = hold();
        expect(held.chain).toEqual(paths.map((path, index) => ({ path, identity: identities[index + 1].toString("hex") })));
        expect(open).toHaveBeenNthCalledWith(1, `\\\\?\\GLOBALROOT\\GLOBAL??\\${root}`, 0x20001, 1, null, 3, 0x02200000, null);
        expect(readDacl).not.toHaveBeenCalled();
        expect(open.mock.calls.filter(([path]) => path === image)).toHaveLength(1);
        expect(open).toHaveBeenNthCalledWith(3, image, 0x80000000, 1, null, 3, 0x02200000, null);
        expect(read.mock.calls.map(([handle]) => handle)).toEqual([3, 3, 3, 3]);
        held.release();
      } else {
        expect(hold).toThrow(MxcImagePathUnverifiedError);
      }
      expect(driveType).toHaveBeenCalledExactlyOnceWith(root);
      if (scenario === "swapped bytes") {
        const request = createMxcHolderRequest(image, ["-I"]);
        const fixture = transportFixture({ ...request, filesystem: { ...request.filesystem,
          readonlyPaths: [...request.filesystem?.readonlyPaths ?? [], image] } });
        const holdExecutable = fixture.runtime.holdExecutable;
        fixture.runtime.holdExecutable = (command, managedImage, sha256) => managedImage === undefined
          ? holdExecutable(command)
          : holdMxcSupervisorImage(binding, command, "C:\\Ave", readDacl, "C:\\", managedImage, sha256);
        await expect(fixture.launch(undefined, undefined, undefined, undefined, {
          managedPythonImage: image, managedPythonImageSha256: digest,
        })).rejects.toMatchObject({ code: "managed-python-unverified" });
        expect(fixture.probe).not.toHaveBeenCalled();
        expect(fixture.spawn).not.toHaveBeenCalled();
      }
    },
  );
  it.runIf(process.platform === "win32").each(["inconsistent ACE size", "truncated SID", "decoder failure"])(
    "refuses %s before any SDK request", async (scenario) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-invalid-acl-")));
      const image = join(root, "image.exe");
      const f = transportFixture({ ...createMxcExtensionRequest(), command: `"${image}"` });
      try {
        writeFileSync(image, "image fixture");
        const { default: native } = await import("koffi");
        const kernel = native.load("kernel32.dll");
        const ace = Buffer.alloc(24);
        ace.writeUInt16LE(scenario === "inconsistent ACE size" ? 24 : 16, 2);
        ace.writeUInt32LE(0x2, 4);
        ace[8] = 1;
        ace[9] = scenario === "truncated SID" ? 1 : 0;
        const addresses = { descriptor: 100n, owner: 108n, dacl: 128n, ace: 136n };
        const acl = Buffer.alloc(8);
        acl.writeUInt16LE(24, 2);
        acl.writeUInt16LE(1, 4);
        const decode = vi.fn((pointer: unknown, _type: string, size: number) => {
          if (scenario === "decoder failure") throw new Error("Unreadable bytes");
          return (pointer === addresses.dacl ? acl : ace).subarray(0, size);
        });
        const bindings: Record<string, (...args: never[]) => unknown> = {
          GetSecurityInfo(_handle, _kind, _info, owner: unknown[], _group, dacl: unknown[], _sacl, descriptor: unknown[]) {
            [owner[0], dacl[0], descriptor[0]] = [addresses.owner, addresses.dacl, addresses.descriptor];
            return 0;
          },
          IsValidAcl() { return true; },
          GetSecurityDescriptorLength() { return 52; },
          GetAclInformation(_acl, info: Buffer) {
            info.writeUInt32LE(1, 0);
            info.writeUInt32LE(24, 4);
            return true;
          },
          GetAce(_acl, _index, output: unknown[]) { output[0] = addresses.ace; return true; },
          ConvertSidToStringSidW(_sid, output: unknown[]) { output[0] = 1n; return true; },
          LocalFree() { return null; },
        };
        const library = { func: (signature: string) => {
          const name = /__stdcall (\w+)/u.exec(signature)?.[1];
          if (!name || !Object.hasOwn(bindings, name)) throw new Error("Missing ACL test binding");
          return bindings[name];
        } } as unknown as Ffi.LibraryHandle;
        const ffi = { address: (pointer: bigint) => pointer, decode: Object.assign(decode, { string16: () => "S-1-5-18" }) };
        const readDacl = createMxcImageDaclReader(ffi as unknown as typeof Ffi, library, library);
        f.runtime.holdExecutable = command => holdMxcSupervisorImage(kernel, command, root, readDacl, win32.parse(root).root);
        const events: string[] = [];
        await expect(f.launch(undefined, event => events.push(event.type))).rejects.toMatchObject({ code: "install-acl-weak" });
        await expect(f.service).rejects.toBeInstanceOf(MxcInstallAclWeakError);
        expect(events).toEqual(["supervisor-started"]);
        expect(f.probe).not.toHaveBeenCalled();
        expect(f.spawn).not.toHaveBeenCalled();
        if (scenario === "inconsistent ACE size") {
          expect(decode.mock.calls.filter(([pointer]) => pointer === addresses.ace).map(([, , size]) => size)).toEqual([4]);
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    },
  );
  it.runIf(process.platform === "win32")("holds an ordinary image and its ancestors against replacement", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-supervisor-image-")));
    const image = join(root, "image.exe");
    const renamed = join(root, "renamed.exe");
    const retired = `${root}-retired`;
    try {
      writeFileSync(image, "image fixture");
      const { default: ffi } = await import("koffi");
      const close = holdMxcSupervisorImage(ffi.load("kernel32.dll"), `"${image}" --fixture`, root,
        () => ({ owner: "S-1-5-18", nullDacl: false, aces: [] }), win32.parse(root).root);
      try {
        expect(readFileSync(image, "utf8")).toBe("image fixture");
        expect(() => renameSync(image, renamed)).toThrow();
        expect(() => renameSync(root, retired)).toThrow();
      } finally { close.release(); }
      renameSync(image, renamed);
      renameSync(root, retired);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(retired, { recursive: true, force: true });
    }
  });
  it.runIf(process.platform === "win32").each([
    ["writable image", "install-acl-weak"],
    ["writable ancestor", "install-acl-weak"],
    ["junctioned install root", "image-path-unverified"],
    ["reparse ancestor", "image-path-unverified"],
    ["outside install root", "image-path-unverified"],
  ])("refuses a %s before native image lookup", async (scenario, code) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-image-install-")));
    try {
      const install = join(root, "install");
      const ordinary = join(install, "ordinary");
      mkdirSync(ordinary, { recursive: true });
      writeFileSync(join(ordinary, "image.exe"), "image fixture");
      const link = join(install, "junction");
      if (scenario === "reparse ancestor") symlinkSync(ordinary, link, "junction");
      if (scenario === "junctioned install root") symlinkSync(install, join(root, "junction-root"), "junction");
      const image = scenario === "junctioned install root" ? join(join(root, "junction-root"), "ordinary", "image.exe")
        : join(scenario === "reparse ancestor" ? link : ordinary, "image.exe");
      const { default: ffi } = await import("koffi");
      const kernel = ffi.load("kernel32.dll");
      const installRoot = scenario === "outside install root" ? join(root, "other") : scenario === "junctioned install root" ? join(root, "junction-root") : install;
      const readNative = createMxcImageDaclReader(ffi, kernel, ffi.load("advapi32.dll"));
      const sid = "S-1-5-32-545";
      const ancestorCase = scenario === "writable ancestor";
      if (ancestorCase) {
        const grant = spawnSync(join(process.env.SystemRoot ?? "", "System32", "icacls.exe"),
          [ordinary, "/grant", `*${sid}:(WA,WD)`], { encoding: "utf8", windowsHide: true });
        expect(grant.status, grant.stderr).toBe(0);
      }
      // Standard users cannot assign the trusted owner. Exercise the real ACE independently of that owner's refusal.
      const readDacl = vi.fn((handle: number | bigint) => {
        const dacl = readNative(handle);
        if (!ancestorCase || dacl === undefined) return dacl;
        return { ...dacl, owner: "S-1-5-18", aces: dacl.aces.filter(ace => ace.sid === sid && (ace.mask & 0x102) === 0x102) };
      });
      const request = { ...createMxcExtensionRequest(), command: `"${image}" --fixture` };
      const f = transportFixture(request);
      f.runtime.holdExecutable = command => holdMxcSupervisorImage(kernel, command, installRoot, readDacl, win32.parse(root).root);
      const lifecycle: string[] = [];
      await expect(f.launch(undefined, event => lifecycle.push(event.type))).rejects.toMatchObject({ code });
      await expect(f.service).rejects.toMatchObject({ code });
      expect(lifecycle).toEqual(["supervisor-started"]);
      expect(f.probe).not.toHaveBeenCalled();
      expect(f.spawn).not.toHaveBeenCalled();
      if (scenario === "writable image" || ancestorCase) {
        expect(readDacl.mock.results.every(result => result.value !== undefined)).toBe(true);
        expect(readDacl).toHaveBeenCalledTimes(ancestorCase ? 2 : 1);
      } else expect(readDacl).not.toHaveBeenCalled();
    } finally {
      if (scenario === "reparse ancestor") rmdirSync(join(root, "install", "junction"));
      if (scenario === "junctioned install root") rmdirSync(join(root, "junction-root"));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32").each(["stable", "cancel", "pre-start loss", "before-ready loss"] as const)(
    "owns real directory handles across the SDK creation boundary (%s)",
    async (scenario) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-supervisor-cwd-")));
      const cwd = join(root, "cwd");
      const marker = join(cwd, "marker");
      mkdirSync(cwd);
      writeFileSync(marker, "admitted");
      const hold = await holdWindowsDirectory(cwd, true);
      const entered = deferred<void>();
      const pending = deferred<MxcProcess>();
      const controller = new AbortController();
      const request = createMxcExtensionRequest();
      request.workingDirectory = cwd;
      request.environment = { ...request.environment, PWD: cwd };
      request.filesystem = { ...request.filesystem, readonlyPaths: [...(request.filesystem?.readonlyPaths ?? []), root] };
      const f = transportFixture(request);
      const { default: ffi } = await import("koffi");
      const kernel = ffi.load("kernel32.dll");
      f.runtime.holdDirectory = (source) => adoptMxcSupervisorDirectoryHold(kernel, source);
      if (scenario !== "pre-start loss") f.spawn.mockImplementation(() => { entered.resolve(); return pending.promise; });
      let launch: Promise<OwnedMxcExtensionProcess | undefined> | undefined;
      let adopted: OwnedMxcExtensionProcess | undefined;
      try {
        if (hold?.source === undefined) throw new Error("Fixture cwd hold is unavailable");
        const release = createMxcStartAuthorization(root, [cwd], hold.source);
        if (scenario === "pre-start loss") await hold.release();
        launch = f.launch(controller.signal, undefined, undefined, (owned) => { adopted = owned; }, {
          release,
          beforeReady: () => {
            if (scenario === "before-ready loss" && !hold.isHeld()) throw new MxcProcessContractError("Working directory hold lost");
          },
        });
        void launch.catch(() => {});
        if (scenario === "pre-start loss") {
          await expect(launch).rejects.toThrow(/hold could not be adopted/u);
          expect(f.spawn).not.toHaveBeenCalled();
          return;
        }
        await Promise.race([entered.promise, launch]);
        if (scenario === "cancel") controller.abort();
        await hold.release();
        expect(() => renameSync(cwd, join(root, "replacement"))).toThrow();
        expect(readFileSync(marker, "utf8")).toBe("admitted");
        pending.resolve(f.fixture.native as unknown as MxcProcess);
        if (scenario === "cancel") await expect(launch).rejects.toThrow(/cancelled/u);
        else if (scenario === "before-ready loss") {
          await expect(launch).rejects.toThrow("Working directory hold lost");
          expect(adopted?.startEvidence).toBeUndefined();
        } else {
          const owned = await launch;
          expect(owned?.startEvidence?.requestDigest).toBe(mxcRequestDigest(request));
          await owned?.dispose();
        }
        expect(f.fixture.native.kill).toHaveBeenCalledOnce();
        expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
        renameSync(cwd, join(root, "retired"));
      } finally {
        controller.abort();
        pending.resolve(f.fixture.native as unknown as MxcProcess);
        await launch?.catch(() => {});
        await hold?.release();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("refuses an expired preparation before starting a supervisor", async () => {
    const f = transportFixture();
    const child = await f.launch(undefined, undefined, undefined, undefined, {
      beforeSupervisor: () => { throw new MxcProcessContractError("Holder withdrew admission"); },
    }).catch(() => undefined);
    await child?.dispose();
    expect(f.spawnSupervisor).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("Image path is unverified"), "image-path-unverified"],
    [new MxcInstallAclWeakError(), "install-acl-weak"],
  ])("reports a typed image refusal before calling the SDK (%s)", async (error, code) => {
    const f = transportFixture();
    const holdExecutable = vi.fn(() => { throw error; });
    f.runtime.holdExecutable = holdExecutable;
    const lifecycle: MxcProcessLifecycleEvent[] = [];
    await expect(f.launch(undefined, event => lifecycle.push(event))).rejects.toMatchObject({ code });
    await expect(f.service).rejects.toMatchObject({ code });
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(lifecycle).toEqual([{ type: "supervisor-started", pid: MADE_UP_PID }]);
    expect(holdExecutable).toHaveBeenCalledOnce();
  });

  it("holds the executable from owner revalidation until native creation settles", async () => {
    const f = transportFixture();
    const entered = deferred<void>();
    const pending = deferred<MxcProcess>();
    const close = vi.fn();
    f.runtime.holdExecutable = vi.fn(command => ({ command, chain: IMAGE_CHAIN, release: close }));
    f.spawn.mockImplementation(() => { entered.resolve(); return pending.promise; });
    const ownerCheck = vi.fn(() => {
      expect(f.runtime.holdExecutable).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
    });
    const starting = f.launch(undefined, undefined, ownerCheck);
    try {
      await Promise.race([entered.promise, starting]);
      expect(ownerCheck).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
    } finally {
      pending.resolve(f.fixture.native as unknown as MxcProcess);
      await (await starting).dispose();
    }
    expect(close).toHaveBeenCalledOnce();
    expect(f.runtime.holdExecutable).toHaveBeenCalledWith(createMxcExtensionRequest().command);
  });

  it.each([
    ["bootstrap image", "image-path-unverified"],
    ["managed image", "managed-python-unverified"],
  ])("refuses a holder token that differs from the held %s before SDK probe or spawn", async (kind, code) => {
    const image = kind === "managed image" ? "C:\\Ave\\python.exe" : "C:\\Ave\\runtime.exe";
    const preparation = kind === "managed image"
      ? { managedPythonImage: image, managedPythonImageSha256: "a".repeat(64) }
      : undefined;
    const f = transportFixture(createMxcHolderRequest(image));
    const release = vi.fn();
    const heldIdentity = "b".repeat(48);
    f.runtime.holdExecutable = vi.fn(command => ({
      command, chain: [{ path: image, identity: heldIdentity }], release,
    }));

    f.fixture.stderr.end(Buffer.concat([Buffer.from("AVEMXC01"), Buffer.alloc(4)]));
    f.fixture.stdout.end();
    f.fixture.resolve({ exitCode: 0, timedOut: false });
    await expect(f.launch(undefined, undefined, undefined, undefined, preparation)).rejects.toMatchObject({ code });
    await expect(f.service).rejects.toMatchObject({ code });
    expect(f.runtime.holdExecutable).toHaveBeenCalledTimes(2);
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("holds both images until a split bootstrap record and preserves the following binary stderr", async () => {
    const request = createMxcHolderRequest();
    const f = transportFixture(request);
    const observed = deferred<void>();
    const release = vi.fn();
    f.runtime.holdExecutable = vi.fn(command => ({ command, chain: IMAGE_CHAIN, release }));
    const starting = f.launch(undefined, event => {
      if (event.type === "creating") expect(event.originalImageChain).toEqual(IMAGE_CHAIN);
      if (event.type === "native-created") observed.resolve();
    });
    await observed.promise;
    expect(f.runtime.holdExecutable).toHaveBeenNthCalledWith(1, request.command);
    expect(f.runtime.holdExecutable).toHaveBeenNthCalledWith(2, "C:\\Ave\\runtime.exe");
    expect(f.spawn).toHaveBeenCalledExactlyOnceWith(request);
    const record = Buffer.alloc(12);
    record.write("AVEMXC01");
    const payload = Buffer.from([0, 255, 65, 10]);
    f.fixture.stderr.write(record.subarray(0, 5));
    f.fixture.resolve({ exitCode: 23, timedOut: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(release).not.toHaveBeenCalled();
    f.fixture.stderr.end(Buffer.concat([record.subarray(5), payload]));
    const child = await starting;
    expect(release).toHaveBeenCalledTimes(2);
    f.fixture.stdout.end();
    expect(await collect(child.stderr)).toEqual(payload);
    await expect(child.completion).resolves.toEqual({ exitCode: 23, timedOut: false });
  });

  it.each(["mcp", "profile"] as const)("applies the image hold selected by the %s bootstrap mode", async mode => {
    const request = createMxcHolderRequest();
    request.command = request.command.replace(" --mxc-holder ", ` --mxc-${mode}-holder `);
    const f = transportFixture(request);
    const release = vi.fn();
    f.runtime.holdExecutable = vi.fn(command => ({ command, chain: IMAGE_CHAIN, release }));
    const starting = f.launch(undefined, event => {
      if (event.type === "creating") expect(event.originalImageChain).toEqual(mode === "mcp" ? undefined : IMAGE_CHAIN);
    });
    const receipt = Buffer.alloc(12);
    receipt.write("AVEMXC01");
    f.fixture.stderr.end(receipt);
    f.fixture.stdout.end();
    const child = await starting;
    expect(f.runtime.holdExecutable).toHaveBeenCalledTimes(mode === "mcp" ? 1 : 2);
    f.fixture.resolve({ exitCode: 0, timedOut: false });
    await expect(child.completion).resolves.toEqual({ exitCode: 0, timedOut: false });
  });

  it("leaves the image of a PATH program to the identity check inside the container", async () => {
    const image = "C:\\tools\\nodejs\\node.exe";
    const base = createMxcHolderRequest(image);
    const f = transportFixture({ ...base, filesystem: { ...base.filesystem,
      readonlyPaths: [...base.filesystem?.readonlyPaths ?? [], win32.dirname(image)] } });
    f.runtime.holdExecutable = vi.fn(command => {
      if (command.includes("ave-job.exe")) return { command, chain: IMAGE_CHAIN, release: vi.fn() };
      throw new MxcImagePathUnverifiedError();
    });
    const receipt = Buffer.alloc(12);
    receipt.write("AVEMXC01");
    f.fixture.stderr.end(receipt);
    f.fixture.stdout.end();
    const child = await f.launch(undefined, undefined, undefined, undefined, { pathRuntimeImage: image });
    expect(f.runtime.holdExecutable).toHaveBeenCalledOnce();
    f.fixture.resolve({ exitCode: 0, timedOut: false });
    await expect(child.completion).resolves.toEqual({ exitCode: 0, timedOut: false });
  });

  it.each(["valid", "mismatch", "unreadable", "wrong identity", "weak initial ACL", "weak final ACL"])("checks dependency launch with %s evidence", async scenario => {
    const root = `C:\\home\\runtime\\plugin-deps\\sample\\tool\\${"a".repeat(64)}`;
    const image = win32.join(root, "tool.exe");
    const sealedDependency = { root, image, treeDigest: "b".repeat(64), executables: ["tool.exe"] };
    const base = createMxcHolderRequest(image);
    const request = { ...base, filesystem: { ...base.filesystem, readonlyPaths: [...base.filesystem?.readonlyPaths ?? [], root] } };
    const f = transportFixture(request);
    const authorize = vi.fn(() => {});
    const verifyBeforeLaunch = vi.fn(() => {
      if (scenario === "mismatch") throw new DependencySealMismatchError();
      if (scenario === "weak final ACL") throw new MxcInstallAclWeakError();
      if (scenario === "unreadable") throw new Error("Cannot enumerate dependency");
    });
    const chain = [{ ...IMAGE_CHAIN[0], path: root }, { ...IMAGE_CHAIN[1], path: image }];
    if (scenario === "wrong identity") chain[1].identity = "f".repeat(48);
    f.runtime.inspectDependency = vi.fn(() => {
      if (scenario === "weak initial ACL") throw new MxcInstallAclWeakError();
      return { chain, verifyBeforeLaunch };
    });
    const starting = f.launch(undefined, event => {
      if (event.type === "creating") expect(event.originalImageChain).toEqual(chain);
    }, authorize, undefined, { sealedDependency });
    if (scenario !== "valid") {
      const refusal = scenario === "mismatch" ? DependencySealMismatchError
        : scenario === "weak initial ACL" || scenario === "weak final ACL" ? MxcInstallAclWeakError : MxcImagePathUnverifiedError;
      await expect(starting).rejects.toBeInstanceOf(refusal);
      await expect(f.service).rejects.toBeInstanceOf(refusal);
      expect(f.spawn).not.toHaveBeenCalled();
      if (scenario === "wrong identity" || scenario === "weak initial ACL") {
        expect(authorize).not.toHaveBeenCalled();
        expect(verifyBeforeLaunch).not.toHaveBeenCalled();
        return;
      }
    } else {
      f.fixture.stderr.end(Buffer.concat([Buffer.from("AVEMXC01"), Buffer.alloc(4)]));
      f.fixture.stdout.end();
      f.fixture.resolve({ exitCode: 0, timedOut: false });
      const child = await starting;
      await child.completion;
      await f.service;
      expect(f.spawn).toHaveBeenCalledExactlyOnceWith(request);
      expect(verifyBeforeLaunch).toHaveBeenCalledBefore(f.spawn);
    }
    expect(f.runtime.inspectDependency).toHaveBeenCalledExactlyOnceWith(sealedDependency);
    expect(verifyBeforeLaunch).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledBefore(verifyBeforeLaunch);
  });

  it("forwards interactive input and output while the bootstrap stderr pipe stays open", async () => {
    const f = transportFixture(createMxcHolderRequest());
    const observed = deferred<void>();
    const starting = f.launch(undefined, event => {
      if (event.type === "native-created") observed.resolve();
    });
    await observed.promise;
    f.fixture.stdout.write("first");
    f.fixture.stderr.write(Buffer.concat([Buffer.from("AVEMXC01"), Buffer.alloc(4)]));
    const child = await starting;
    const output = child.stdout[Symbol.asyncIterator]();
    const errors = collect(child.stderr);
    try {
      expect((await output.next()).value).toEqual(Buffer.from("first"));
      f.fixture.stdin.on("data", (bytes: Buffer) => f.fixture.stdout.write(bytes));
      f.fixture.stdin.once("finish", () => {
        f.fixture.stdout.end();
        f.fixture.stderr.end(Buffer.from([0, 255]));
        f.fixture.resolve({ exitCode: 23, timedOut: false });
      });
      child.stdin.write("initialize");
      expect((await output.next()).value).toEqual(Buffer.from("initialize"));
      child.stdin.write("tools/call");
      expect((await output.next()).value).toEqual(Buffer.from("tools/call"));
      child.stdin.end();
      expect((await output.next()).done).toBe(true);
      expect(await errors).toEqual(Buffer.from([0, 255]));
      await expect(child.completion).resolves.toEqual({ exitCode: 23, timedOut: false });
    } finally {
      await child.dispose();
    }
  });

  it("starts teardown when native wait fails while the bootstrap record is pending", async () => {
    const f = transportFixture(createMxcHolderRequest());
    const reading = deferred<void>();
    f.fixture.stderr.on("newListener", name => {
      if (name === "readable") reading.resolve();
    });
    const starting = f.launch();
    void starting.catch(() => {});
    await reading.promise;
    f.fixture.reject(new Error("Native wait failed"));
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      await expect(starting).rejects.toBeInstanceOf(MxcProcessCleanupError);
    } finally {
      f.fixture.stderr.end();
      await starting.catch(() => {});
    }
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(f.fatal).not.toHaveBeenCalled();
  });

  it("observes native creation and disposes when the bootstrap refuses startup", async () => {
    const f = transportFixture(createMxcHolderRequest());
    const record = Buffer.alloc(12);
    record.write("AVEMXC01");
    record.writeUInt32LE(5, 8);
    const events: string[] = [];
    const start = f.launch(undefined, event => {
      events.push(event.type);
      if (event.type === "native-created") f.fixture.stderr.write(record);
    });
    await expect(start).rejects.toMatchObject({
      code: "bootstrap-refused",
      win32Status: 5,
      message: "Extension bootstrap refused startup (Win32 5)",
    });
    expect(events).toContain("native-created");
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it.each(["revoked authorization", "replaced filesystem identity", "current authorization"])("checks %s at the SDK call after authenticated delivery", async (change) => {
    const root = mkdtempSync(join(tmpdir(), "mxc-release-"));
    try {
      const granted = join(root, "grant");
      writeFileSync(granted, "granted");
      const release = createMxcStartAuthorization(root, [granted]);
      const f = transportFixture();
      const child = await f.launch(undefined, event => {
        if (event.type !== "creating") return;
        const controls = f.child.stdin as PassThrough;
        vi.spyOn(controls, "_write").mockImplementationOnce((bytes, _encoding, callback) => {
          controls.push(bytes);
          if (change === "revoked authorization") release.revoke();
          if (change === "replaced filesystem identity") {
            renameSync(granted, join(root, "retired-grant"));
            writeFileSync(granted, "granted");
          }
          callback();
        });
      }, undefined, undefined, { release }).catch(() => undefined);
      await child?.dispose();
      expect(f.spawn).toHaveBeenCalledTimes(change === "current authorization" ? 1 : 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("authorizes a browser holder with a physical archive in its read grants", async () => {
    const physicalFs = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "mxc-archive-release-"));
    try {
      const source = join(root, "source");
      mkdirSync(source);
      writeFileSync(join(source, "worker.js"), "");
      const pendingArchive = join(root, "archive.tmp");
      const archive = join(root, "app.asar");
      await createPackage(source, pendingArchive);
      physicalFs.renameSync(pendingArchive, archive);

      // Hosted tests use the policy's Windows spelling and a backing file on the runner's filesystem.
      const readRoot = process.platform === "win32" ? archive : win32.join("C:\\Ave\\resources", "app.asar");
      const entry = win32.join(readRoot, "worker.js");
      const home = "C:\\Ave\\staging\\home";
      const request = createMxcHolderRequest(undefined, ["--permission", `--allow-fs-read=${readRoot}`, entry], home);
      request.environment = { ...request.environment, ELECTRON_RUN_AS_NODE: "1" };
      request.filesystem?.readonlyPaths?.push(readRoot);
      const release = createMxcStartAuthorization(root, [archive]);
      try {
        const f = transportFixture(request);
        const owned = await f.launch(undefined, event => {
          if (event.type === "native-created") {
            f.fixture.stderr.write(Buffer.concat([Buffer.from("AVEMXC01"), Buffer.alloc(4)]));
          }
        }, undefined, undefined, { release });
        await owned.dispose();
        expect(f.spawn).toHaveBeenCalledOnce();
      } finally { release.revoke(); }
    } finally { physicalFs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each([false, true])("requires the data handle source before native policy application (available: %s)", async (available) => {
    const root = mkdtempSync(join(tmpdir(), "mxc-release-"));
    const source = { pid: 52, creationTime: "53", handles: ["54"] };
    const close = vi.fn();
    const release = createMxcStartAuthorization(root, [root], undefined, source);
    const f = transportFixture();
    f.runtime.holdDirectory = vi.fn(() => {
      if (!available) throw new MxcProcessContractError("Data hold was lost");
      return close;
    });
    try {
      const start = f.launch(undefined, undefined, undefined, undefined, { release });
      if (available) {
        const child = await start;
        expect(f.spawn).toHaveBeenCalledOnce();
        expect(close).not.toHaveBeenCalled();
        await child.dispose();
        expect(close).toHaveBeenCalledOnce();
      } else {
        await expect(start).rejects.toThrow("Data hold was lost");
        expect(f.spawn).not.toHaveBeenCalled();
      }
      expect(f.runtime.holdDirectory).toHaveBeenCalledExactlyOnceWith(source);
    } finally {
      release.revoke();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["empty", undefined],
    ["reparse", "plugin-read-root-reparse"],
    ["query failed", "plugin-read-root-unverified"],
    ["job still active", "cleanup-unverified"],
    ["volume mismatch", "plugin-read-root-changed"],
    ["file ID mismatch", "plugin-read-root-changed"],
    ["identity unavailable", undefined],
    ["identity query failed", "plugin-read-root-unverified"],
    ["identity unavailable with reparse", "plugin-read-root-reparse"],
  ] as const)(
    "checks approved-read admission and handle release (%s)", async (scenario, refusal) => {
      const root = mkdtempSync(join(tmpdir(), "mxc-approved-read-"));
      const source = { pid: 52, creationTime: "53", handles: ["54"], canonicalPath: root };
      const release = createMxcStartAuthorization(root, [root], undefined, undefined, [source]);
      const f = transportFixture();
      let nativeCreated = false;
      const close = vi.fn(() => 1);
      const releaseChild = vi.fn();
      const open = vi.fn(() => {
        expect(nativeCreated).toBe(true);
        return 56n;
      });
      const attributes = vi.fn((handle: bigint, infoClass: number, out: Buffer) => {
        expect([55n, 56n]).toContain(handle);
        if (infoClass === 18) {
          expect(nativeCreated).toBe(true);
          if (scenario === "identity unavailable" || scenario === "identity query failed" || scenario === "identity unavailable with reparse") return 0;
          out.writeBigUInt64LE(handle === 56n && scenario === "volume mismatch" ? 2n : 1n);
          out.writeBigUInt64LE(handle === 56n && scenario === "file ID mismatch" ? 4n : 3n, 16);
          return 1;
        }
        expect(infoClass).toBe(9);
        if (nativeCreated && scenario === "query failed") return 0;
        const reparsed = (nativeCreated && (scenario === "reparse" || scenario === "job still active"))
          || (handle === 56n && scenario === "identity unavailable with reparse");
        out.writeUInt32LE(reparsed ? 0x410 : 0x10);
        return 1;
      });
      const ffi = {
        func(signature: string) {
          if (signature.includes("OpenProcess")) return () => 52n;
          if (signature.includes("GetProcessTimes")) return (_: bigint, out: Buffer) => { out.writeBigUInt64LE(53n); return 1; };
          if (signature.includes("WaitForSingleObject")) return () => 258;
          if (signature.includes("GetCurrentProcess")) return () => -1n;
          if (signature.includes("DuplicateHandle")) return (_: bigint, __: bigint, ___: bigint, out: Buffer) => {
            out.writeBigInt64LE(55n);
            return 1;
          };
          if (signature.includes("CreateFileW")) return open;
          if (signature.includes("GetLastError")) return () => scenario === "identity query failed" ? 5 : 50;
          if (signature.includes("CloseHandle")) return close;
          if (signature.includes("GetFileInformationByHandleEx")) return attributes;
          throw new Error(`Unexpected native call: ${signature}`);
        },
      } as unknown as Ffi.LibraryHandle;
      f.runtime.prepareApprovedReadDirectoryHold = async () => input =>
        adoptMxcApprovedReadHold(ffi, input, () => scenario === "empty" ? undefined : releaseChild);
      f.runtime.isLifetimeJobDrained = () => scenario !== "job still active";
      f.spawn.mockImplementation(async () => {
        nativeCreated = true;
        return f.fixture.native as unknown as MxcProcess;
      });
      const events: string[] = [];
      let accepted: OwnedMxcExtensionProcess | undefined;
      try {
        const launch = f.launch(undefined, event => { events.push(event.type); }, undefined, undefined, { release })
          .then(child => { accepted = child; return child; });
        if (refusal === undefined) {
          const child = await launch;
          expect(events).toContain("native-created");
          expect(close).not.toHaveBeenCalledWith(55n);
          await child.dispose();
          accepted = undefined;
        } else {
          if (refusal === "cleanup-unverified") await expect(launch).rejects.toBeInstanceOf(MxcProcessCleanupError);
          else await expect(launch).rejects.toMatchObject({ code: refusal });
          expect(events).not.toContain("native-created");
        }
        await f.service.catch(() => {});
        if (scenario === "reparse" || scenario === "query failed" || scenario === "job still active") {
          expect(open).not.toHaveBeenCalled();
        } else {
          expect(open).toHaveBeenCalledExactlyOnceWith(root, 0x80, 7, null, 3, 0x02200000, null);
          expect(close).toHaveBeenCalledWith(56n);
        }
        expect(f.fixture.native.kill).toHaveBeenCalledOnce();
        expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledWith(55n);
        expect(releaseChild).toHaveBeenCalledTimes(scenario === "empty" ? 0 : 1);
      } finally {
        try {
          await accepted?.dispose();
        } finally {
          release.revoke();
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it("requires Windows on the supervised process entries", async () => {
    const platform = process.platform;
    setProcessPlatform("linux");
    try {
      await expect(spawnMxcExtensionProcess(createMxcHolderRequest(), {
        beforeSpawn: () => {}, beforeSupervisor: () => {}, paths: [], watchRelease: () => () => {},
        cwdHold: {} as Parameters<typeof spawnMxcExtensionProcess>[1]["cwdHold"],
      })).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
      await expect(spawnMxcExtensionProcessForDiagnostics(createMxcExtensionRequest())).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
    } finally {
      setProcessPlatform(platform);
    }
  });

  it("refuses a production native spawn that carries no row-2 admission at the spawn boundary", async () => {
    const unadmitted = { signal: new AbortController().signal } as unknown as Parameters<typeof spawnMxcExtensionProcess>[1];
    await expect(spawnMxcExtensionProcess(createMxcExtensionRequest(), unadmitted)).rejects.toThrow(/requires row-2 admission/);
  });

  it.runIf(process.platform === "win32").each([false, true])(
    "checks the real start frame at the 64 KiB boundary (oversized: %s)", oversized => {
      withPackagedSupervisor(parent => {
        const request = createMxcExtensionRequest();
        const network = request.network?.runtimeConfig;
        const environment = request.environment;
        if (!network || !environment) throw new Error("Expected a network and environment fixture");
        network.networkProxy = "http://127.0.0.1:65535";
        environment.FRAME_PADDING = "";
        const frame = encodeMxcFrame({ version: 1, generation: "0".repeat(64), sequence: 0, type: "start", request },
          Buffer.alloc(32), "host", "windows-extension");
        environment.FRAME_PADDING = "x".repeat(MXC_FRAME_MAX_BYTES - frame.readUInt32BE(0) + Number(oversized));
        const preflight = () => assertMxcExtensionSupervisorPreflight(request, parent, [], passingPayloadVerifiers());
        if (oversized) expect(preflight).toThrow(new MxcProcessContractError("Supervisor frame exceeds limit"));
        else expect(preflight).not.toThrow();
      });
    },
  );

  it.runIf(process.platform === "win32")("preserves an SDK integrity refusal from supervisor preflight", () => {
    withPackagedSupervisor(parent => {
      const deps = passingPayloadVerifiers();
      const error = new MxcIntegrityError("Native payload hash mismatch");
      deps.verifyMxcSdk.mockImplementation(() => { throw error; });
      expect(() => assertMxcExtensionSupervisorPreflight(createMxcExtensionRequest(), parent, [], deps)).toThrow(error);
      expect(deps.verifyMxcSupervisorRuntime).not.toHaveBeenCalled();
    });
  });

  it.runIf(process.platform === "win32")("refuses an obstructed supervisor-state path without allocating it in preflight", () => {
    withPackagedSupervisor(parent => {
      const state = join(parent, "supervisor-state");
      const preflight = () => assertMxcExtensionSupervisorPreflight(createMxcExtensionRequest(), parent, [], passingPayloadVerifiers());
      preflight();
      expect(existsSync(state)).toBe(false);
      writeFileSync(state, "file occupying the supervisor-state directory");
      expect(preflight).toThrow(expect.objectContaining({ constructor: Error, code: "EEXIST" }));
      expect(readFileSync(state, "utf8")).toBe("file occupying the supervisor-state directory");
    });
  });

  it.runIf(process.platform === "win32")("rejects an unsupported supervisor architecture in preflight", () => {
    withPackagedSupervisor(parent => {
      const arch = Object.getOwnPropertyDescriptor(process, "arch");
      if (!arch) throw new Error("Expected the process architecture descriptor");
      Object.defineProperty(process, "arch", { ...arch, value: "ia32" });
      try {
        expect(() => assertMxcExtensionSupervisorPreflight(createMxcExtensionRequest(), parent, [], passingPayloadVerifiers()))
          .toThrow(new MxcCapabilityUnavailableError("Native extension supervisor requires a supported Windows architecture"));
      } finally {
        Object.defineProperty(process, "arch", arch);
      }
    });
  });

  it.runIf(process.platform === "win32")("refuses a new SDK dist entry on the next protected-name preflight", () => {
    withPackagedSupervisor((parent, nodeModules) => {
      const deps = passingPayloadVerifiers();
      const arch = process.arch as keyof typeof PINS.sdk.architectures;
      const sdkRoot = join(nodeModules, PINS.sdk.packages["@microsoft/mxc-sdk"]);
      deps.verifyMxcSdk.mockImplementation(() => {
        assertMxcSdkInventory(nodeModules, PINS, arch);
        return { sdkRoot, nativeDirectories: [], addonPath: "" };
      });
      const preflight = () => assertMxcExtensionSupervisorPreflight(createMxcExtensionRequest(), parent, [], deps);
      preflight();
      writeFileSync(join(sdkRoot, "dist", "unexpected.js"), "");
      expect(preflight).toThrow("Unexpected packaged SDK file: @microsoft/mxc-sdk/dist/unexpected.js");
      expect(deps.verifyMxcSupervisorRuntime).toHaveBeenCalledOnce();
    });
  });

  it.runIf(process.platform === "win32")("checks artifacts only in trusted-host classification and keeps ordinary supervisor launch ordering", async () => {
    const request = createMxcHolderRequest();
    const { workingDirectory: grant, filesystem } = request;
    ok(grant && filesystem);
    const directDeny = win32.join(grant, "private");
    const deny = win32.join(grant, "nested", "private");
    filesystem.deniedPaths = [deny];
    const parent = mkdtempSync(join(tmpdir(), "mxc-ranked-admission-"));
    const root = vi.spyOn(runtimeRoot, "requireMxcContainerStartRoot").mockReturnValue(parent);
    const staging = vi.spyOn(runtimeRoot, "mxcStagingParent").mockReturnValue(parent);
    const lookup = vi.spyOn(obligations, "admitWindowsLookupPaths").mockImplementation((paths) =>
      new Map(paths.map(path => [path, { kind: "dir", target: path } as obligations.AdmittedObligation])));
    const proof = vi.spyOn(releaseGate, "createMxcStartAuthorization").mockReturnValue({
      path: join(parent, "release.json"),
      digest: "0".repeat(64),
      revoke: vi.fn(),
    });
    const cwdHold: HeldWindowsDirectory = {
      source: { pid: 1, creationTime: "1", handles: ["1"] },
      facts: {
        canonical: grant, exists: true, directory: true, attributes: 16, reparseTag: 0, reparseTarget: null,
        volumeSerial: "1", fileId: "1", volumeSerialNumber: "1", fileIndex: "1", changeTime: "1", ancestors: [],
      },
      launcherArgs: [],
      stdio: [],
      command: () => { throw new Error("Unexpected held launcher command"); },
      bind: () => { throw new Error("Unexpected held launcher bind"); },
      isHeld: () => true,
      onLoss: () => () => {},
      release: async () => {},
    };
    let scopeActive = false;
    const scopedCheck = vi.fn();
    const newSupervisorPins = () => {
      const pins = createWindowsPinScope();
      const run = pins.run.bind(pins);
      vi.spyOn(pins, "run").mockImplementation(<T>(check: () => T): T => {
        expect(scopeActive).toBe(false);
        scopeActive = true;
        scopedCheck();
        try { return run(check); } finally { scopeActive = false; }
      });
      return pins;
    };
    const beforeSupervisor = vi.fn(() => scopeActive);
    const supervisor = vi.mocked(spawnManaged);
    const stoppedAtSpawn = new Error("Reached the mocked supervisor start");
    supervisor.mockImplementation(() => {
      expect(scopeActive).toBe(false);
      throw stoppedAtSpawn;
    });
    vi.mocked(getHostResources).mockReturnValue({ resourcePath: parent, isPackaged: true });
    const onLifecycle = vi.fn();
    const launch = [
      () => spawnMxcExtensionProcess(request, {
        onLifecycle, beforeSpawn: () => {}, beforeSupervisor, supervisorPins: newSupervisorPins(), paths: [], watchRelease: () => () => {},
        cwdHold,
      }),
      () => spawnMxcExtensionProcessForDiagnostics(request, { onLifecycle }),
    ];
    try {
      expect(() => assertMxcExtensionSupervisorArtifacts()).toThrow("Native extension supervisor is unavailable");
      for (const start of launch) {
        await expect(start()).rejects.toMatchObject({ code: "writable-deny-ancestor", denied: deny, grant });
      }
      expect(supervisor).not.toHaveBeenCalled();
      expect(scopedCheck).not.toHaveBeenCalled();
      expect(onLifecycle).not.toHaveBeenCalled();
      for (const admittedDeny of [directDeny, "C:\\Ave\\private"]) {
        filesystem.deniedPaths = [admittedDeny];
        for (const start of launch) await expect(start()).rejects.toBe(stoppedAtSpawn);
      }
      expect(supervisor).toHaveBeenCalledTimes(4);
      expect(scopedCheck).toHaveBeenCalledTimes(6);
      expect(beforeSupervisor.mock.results.map(result => result.value)).toEqual([true, true, true, false, true, true, true, false]);

      const transport = transportFixture(request);
      supervisor.mockImplementation((file, [entry, modules, generation]) =>
        transport.spawnSupervisor(entry ?? file, modules ?? "", generation ?? ""));
      const asyncAdmission = spawnMxcExtensionProcess(request, {
        beforeSpawn: async () => {},
        beforeSupervisor, supervisorPins: newSupervisorPins(), paths: [], watchRelease: () => () => {},
        cwdHold,
      }).then(async child => {
        await child.dispose();
      });
      await expect(asyncAdmission).rejects.toMatchObject({
        message: "Extension admission revalidation failed",
        cause: { message: "Extension admission check must be synchronous" },
      });
      expect(transport.spawn).not.toHaveBeenCalled();
      await transport.service;

      supervisor.mockClear();
      const create = vi.fn();
      const refused = new Error("Windows path facts helper session was refused");
      const failedPins = createWindowsPinScope();
      vi.spyOn(failedPins, "close").mockRejectedValueOnce(refused);
      await expect(spawnMxcExtensionProcess(request, {
        beforeSpawn: create, beforeSupervisor: () => {}, supervisorPins: failedPins, paths: [],
        watchRelease: () => () => {}, cwdHold,
      })).rejects.toBe(refused);
      expect(supervisor).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      supervisor.mockReset();
      vi.mocked(getHostResources).mockReturnValue({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      root.mockRestore(); staging.mockRestore(); lookup.mockRestore(); proof.mockRestore();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.each([
    ["request refusal", "none", true, true, true],
    ["denied base containment fallback", "base-container", true, true, true],
    ["extension-only path queries", "base-container", false, false, true],
    ["a missing common backend", "none", false, true, false],
  ] as const)("reports shared backend loss for %s only on measured platform absence", async (_name, tier, enumerate, needsDaclAugmentation, baseContainerApiPresent) => {
    const reportLoss = vi.spyOn(backendEvidence, "reportWindowsBackendLoss");
    try {
      const f = transportFixture();
      f.probe.mockReturnValue({ tier, needsDaclAugmentation, probes: { baseContainerSupportsEnumeratePaths: enumerate, baseContainerApiPresent } } as ProbeOutput);
      await expect(f.launch()).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
      expect(f.spawn).not.toHaveBeenCalled();
      expect(reportLoss).toHaveBeenCalledTimes(baseContainerApiPresent ? 0 : 1);
    } finally { reportLoss.mockRestore(); }
  });

  it("does not revoke receipts when native creation fails with an ambiguous backend error", async () => {
    const reportLoss = vi.spyOn(backendEvidence, "reportWindowsBackendLoss");
    try {
      const f = transportFixture();
      f.spawn.mockRejectedValue(Object.assign(new Error("Base containment was withdrawn"), { code: "backend_unavailable" }));
      await expect(f.launch()).rejects.toBeInstanceOf(MxcProcessCleanupError);
      expect(reportLoss).not.toHaveBeenCalled();
    } finally { reportLoss.mockRestore(); }
  });

  it.each([
    ["shell", true, false], ["extension", false, true], ["common", true, true],
  ] as const)("revokes only the evidence measured by a %s loss", async (scope, shellLost, extensionLost) => {
    const shell = backendEvidence.WINDOWS_BACKEND_EVIDENCE.container;
    const shellObservation = shell.observe();
    const loss = backendEvidence.observeWindowsBackend("container", scope);
    const lossEpoch = backendEvidence.getWindowsContainerBackendLossEpoch();
    expect(backendEvidence.reportWindowsBackendLoss(loss)).toBe(true);
    expect(shell.isObserved(shellObservation)).toBe(!shellLost);
    expect(backendEvidence.getWindowsContainerBackendLossEpoch()).toBe(lossEpoch + Number(extensionLost));
  });

  it("checks the input fence at every frame and still stops after a refusal", async () => {
    const f = transportFixture();
    let received = 0;
    f.fixture.stdin.on("data", (bytes: Buffer) => { received += bytes.length; });
    const owned = await f.launch();
    let checks = 0;
    owned.fenceInput(() => { if (++checks > 2) throw new Error("superseded"); });
    const refused = new Promise<Error | null | undefined>((resolve) => owned.stdin.write(Buffer.alloc(4 * MXC_STREAM_CHUNK_BYTES, 7), resolve));
    expect((await refused)?.message).toBe("superseded");
    await owned.dispose();
    expect(checks).toBe(3);
    expect(received).toBe(2 * MXC_STREAM_CHUNK_BYTES);
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
  });

  it("kills and drains the native process even with a throwing clock collector on the runtime", async () => {
    const f = transportFixture();
    const processClock = vi.fn(() => { throw new Error("Diagnostic collector failed"); });
    Object.assign(f.runtime, { processClock });
    f.fixture.native.kill.mockImplementation(() => {
      f.fixture.resolve({ exitCode: 1, timedOut: false });
      f.fixture.stdout.end();
    });
    const owned = await f.launch();
    const disposed = owned.dispose();
    void disposed.catch(() => {});
    await vi.waitFor(() => expect(f.fixture.native.kill).toHaveBeenCalledOnce());
    expect(f.fixture.native.dispose).not.toHaveBeenCalled();
    f.fixture.stderr.end();
    await disposed;
    await expect(owned.completion).resolves.toEqual({ exitCode: 1, timedOut: false });
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(processClock).not.toHaveBeenCalled();
  });

  it("forwards binary stdin, stdout, stderr and terminal status, omitting telemetry", async () => {
    const f = transportFixture();
    f.fixture.stdin.on("data", (bytes: Buffer) => f.fixture.stdout.write(bytes));
    f.fixture.stdin.once("finish", () => {
      f.fixture.stdout.end(); f.fixture.stderr.end(Buffer.from([0, 255, 128]));
      f.fixture.resolve({ exitCode: 17, timedOut: false });
    });
    const ownedAtStart: OwnedMxcExtensionProcess["workerStatus"][] = [];
    const owned = await f.launch(undefined, undefined, undefined, process => { ownedAtStart.push(process.workerStatus); });
    expect(ownedAtStart).toEqual([{ state: "not-created" }]);
    expect(owned.workerStatus).toEqual({ state: "unknown" });
    const output = collect(owned.stdout), errors = collect(owned.stderr);
    const bytes = Buffer.alloc(512 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    owned.stdin.end(bytes);
    expect(await owned.completion).toEqual({ exitCode: 17, timedOut: false });
    expect(owned.workerStatus).toEqual({ state: "exited", exitCode: 17 });
    expect(await output).toEqual(bytes);
    expect(await errors).toEqual(Buffer.from([0, 255, 128]));
    expect(owned.id).toBe(42);
    expect(owned.diagnostics.ownerHandle).toBe("271828");
    expect(f.spawn.mock.calls[0]).toHaveLength(1);
    expect(f.fixture.accesses).toEqual(["stdin", "stdout", "stderr", "wait"]);
    await owned.dispose();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(f.fatal).not.toHaveBeenCalled();
  });

  it("checks fenced application EOF independently of teardown", async () => {
    const f = transportFixture();
    const owned = await f.launch();
    const ended = vi.fn();
    f.fixture.stdin.once("finish", ended);
    let live = true;
    owned.fenceInput(() => { if (!live) throw new Error("admission expired"); });
    try {
      const eof = new Promise<Error | null | undefined>(resolve => owned.stdin.end(resolve));
      live = false;
      expect((await eof)?.message).toBe("admission expired");
      expect(ended).not.toHaveBeenCalled();
    } finally { await owned.dispose(); }
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
  });

  it("revalidates admission after bootstrap and native probing before authorizing spawn", async () => {
    const f = transportFixture();
    const beforeSpawn = vi.fn(() => {
      expect(f.bootstrap).toHaveBeenCalledOnce();
      expect(f.probe).toHaveBeenCalledOnce();
      expect(f.runtime.auditModules).toHaveBeenCalledOnce();
      expect(f.spawn).not.toHaveBeenCalled();
    });
    const owned = await f.launch(undefined, undefined, beforeSpawn);
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(f.spawn).toHaveBeenCalledOnce();
    await owned.dispose();
  });

  it("refuses roots changed during native bootstrap without creating a container", async () => {
    const f = transportFixture();
    let valid = true;
    f.bootstrap.mockImplementation(async () => { valid = false; return f.runtime; });
    const beforeSpawn = vi.fn(() => { if (!valid) throw new Error("Admitted root identity changed"); });
    await expect(f.launch(undefined, undefined, beforeSpawn)).rejects.toMatchObject({
      name: "MxcProcessContractError", message: "Extension admission revalidation failed",
    });
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service;
    expect(f.fatal).not.toHaveBeenCalled();
  });

  it("refuses superseded admission while authorization waits for the start write", async () => {
    let completeStart!: () => void;
    let current = true;
    const f = transportFixture(createMxcExtensionRequest(), (complete) => { completeStart = complete; });
    const beforeSpawn = vi.fn(() => { if (!current) throw new Error("Admission superseded"); });
    const outcome = f.launch(undefined, (event) => {
      if (event.type === "creating") queueMicrotask(() => {
        current = false;
        completeStart();
      });
    }, beforeSpawn).then(async (owned) => { await owned.dispose(); return undefined; }, (error: unknown) => error);
    expect(await outcome).toMatchObject({ message: "Extension admission revalidation failed" });
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service;
    expect(f.child.kill).not.toHaveBeenCalled();
    expect(f.fatal).not.toHaveBeenCalled();
  });
  it("refuses asynchronous admission checks without creating a container", async () => {
    const f = transportFixture();
    await expect(f.launch(undefined, undefined, async () => {})).rejects.toBeInstanceOf(MxcProcessContractError);
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service;
  });

  it("hands ownership to the caller before bootstrap or startup cleanup can fail", async () => {
    const f = transportFixture();
    const onOwned = vi.fn((owned: OwnedMxcExtensionProcess) => {
      expect(owned.dispose).toBeTypeOf("function");
      expect(f.bootstrap).not.toHaveBeenCalled();
    });
    f.bootstrap.mockRejectedValue(new MxcIntegrityError("Rejected runtime"));
    await expect(f.launch(undefined, undefined, undefined, onOwned)).rejects.toBeInstanceOf(MxcIntegrityError);
    expect(onOwned).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service.catch(() => {});
  });

  it("stops idempotently and drains output even when the caller stopped reading", async () => {
    const f = transportFixture();
    const owned = await f.launch();
    f.fixture.stdout.write(Buffer.alloc(256 * 1024));
    f.fixture.stderr.write(Buffer.alloc(256 * 1024));
    const stopped = owned.dispose(); expect(owned.dispose()).toBe(stopped);
    await stopped;
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it("tears down on the independent owner-liveness EOF", async () => {
    const f = transportFixture();
    const owned = await f.launch();
    owned.stdout.resume(); owned.stderr.resume();
    f.liveness.end();
    await owned.completion;
    await f.service;
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
  });

  it.each(["owner-eof", "channel-eof", "stop-then-channel-eof", "channel-eof-before-native", "owner-eof-before-native"] as const)("releases an unacknowledged native process on %s without the watchdog", async (action) => {
    const f = transportFixture();
    const controls = new PassThrough(), events = new PassThrough(), liveness = new PassThrough();
    const key = Buffer.alloc(32, 7), generation = "a".repeat(64);
    const host = new MxcExtensionChannel(events, controls, generation, key, "host", "windows-extension");
    const closePin = vi.fn();
    f.runtime.pinProcess = vi.fn(() => ({ value: "161803", close: closePin }));
    let arrive!: (native: MxcProcess) => void;
    const delayed = action === "channel-eof-before-native" || action === "owner-eof-before-native";
    if (delayed) f.spawn.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    const service = serveMxcSupervisor(new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension"), liveness, f.bootstrap, f.fatal);
    void service.catch(() => {});
    const frames = host.frames();
    try {
      await host.send({ type: "start", request: createMxcExtensionRequest() });
      expect((await frames.next()).value?.type).toBe("creating");
      expect(f.spawn).not.toHaveBeenCalled();
      await host.send({ type: "spawn-authorized" });
      expect((await frames.next()).value?.type).toBe("spawning");
      if (delayed) {
        if (action === "channel-eof-before-native") await host.end();
        else liveness.end();
        await new Promise<void>((resolve) => setImmediate(resolve));
        arrive(f.fixture.native as unknown as MxcProcess);
      }
      expect((await frames.next()).value?.type).toBe("native-created");
      if (!delayed) expect(closePin).not.toHaveBeenCalled();
      // Deliberately never send native-observed: loss of the host must settle
      // the native owner, rather than waiting for the process-exit watchdog.
      if (action === "owner-eof") liveness.end();
      else if (!delayed) {
        if (action === "stop-then-channel-eof") await host.send({ type: "stop" });
        await host.end();
      }
      expect((await frames.next()).value).toMatchObject({ type: "stopped", spawnPendingAtCancellation: delayed });
      await expect(service).resolves.toBeUndefined();
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
      expect(closePin).toHaveBeenCalledOnce();
      expect(f.fatal).not.toHaveBeenCalled();
    } finally {
      controls.destroy(); events.destroy(); liveness.destroy();
      await frames.return(undefined);
    }
  }, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs / 2);

  it("cancels while awaiting final admission authorization without native creation", async () => {
    const f = transportFixture();
    const controls = new PassThrough(), events = new PassThrough(), liveness = new PassThrough();
    const key = Buffer.alloc(32, 7), generation = "a".repeat(64);
    const host = new MxcExtensionChannel(events, controls, generation, key, "host", "windows-extension");
    const service = serveMxcSupervisor(new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension"), liveness, f.bootstrap, f.fatal);
    const frames = host.frames();
    try {
      await host.send({ type: "start", request: createMxcExtensionRequest() });
      expect((await frames.next()).value?.type).toBe("creating");
      await host.send({ type: "stop" });
      expect((await frames.next()).value).toMatchObject({ type: "stopped", spawnPendingAtCancellation: false });
      await expect(service).resolves.toBeUndefined();
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.fatal).not.toHaveBeenCalled();
    } finally {
      controls.destroy(); events.destroy(); liveness.destroy();
      await frames.return(undefined);
    }
  });

  it("retains the pin when connected cancellation arrives between creation and observation", async () => {

    const f = transportFixture();
    const controls = new PassThrough(), events = new PassThrough(), liveness = new PassThrough();
    const key = Buffer.alloc(32, 7), generation = "a".repeat(64);
    const host = new MxcExtensionChannel(events, controls, generation, key, "host", "windows-extension");
    const closePin = vi.fn();
    f.runtime.pinProcess = vi.fn(() => ({ value: "161803", close: closePin }));
    const service = serveMxcSupervisor(new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension"), liveness, f.bootstrap, f.fatal);
    void service.catch(() => {});
    const frames = host.frames();
    try {
      await host.send({ type: "start", request: createMxcExtensionRequest() });
      expect((await frames.next()).value?.type).toBe("creating");
      await host.send({ type: "spawn-authorized" });
      for (const type of ["spawning", "native-created"]) expect((await frames.next()).value?.type).toBe(type);
      await host.send({ type: "stop" });
      await vi.waitFor(() => expect(f.fixture.native.dispose).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closePin).not.toHaveBeenCalled();
      expect(controls.destroyed).toBe(false);
      expect(liveness.destroyed).toBe(false);
      await host.send({ type: "native-observed", id: 42 });
      expect((await frames.next()).value).toMatchObject({ type: "stopped" });
      await expect(service).resolves.toBeUndefined();
      expect(closePin).toHaveBeenCalledOnce();
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      expect(f.fatal).not.toHaveBeenCalled();
    } finally {
      controls.destroy(); events.destroy(); liveness.destroy();
      await frames.return(undefined);
    }
  }, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs / 2);

  it("fails the handle on supervisor death without claiming native cleanup proof", async () => {
    const f = transportFixture();
    const owned = await f.launch();
    f.child.kill();
    await expect(owned.completion).rejects.toBeInstanceOf(MxcSupervisorLostError);
    await expect(owned.dispose()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await f.service.catch(() => {});
  });

  it("cancels during bootstrap without creating a container", async () => {
    const f = transportFixture();
    let resolve!: (runtime: MxcSupervisorRuntime) => void;
    f.bootstrap.mockImplementation(() => new Promise((yes) => { resolve = yes; }));
    const controller = new AbortController();
    const events: MxcProcessLifecycleEvent[] = [];
    const launched = f.launch(controller.signal, (event) => events.push(event)).catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.bootstrap).toHaveBeenCalledOnce());
    controller.abort();
    await new Promise<void>((yes) => setImmediate(yes));
    resolve(f.runtime);
    expect(await launched).toBeInstanceOf(MxcProcessContractError);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: "supervisor-started", pid: MADE_UP_PID }, { type: "stopped", spawnPendingAtCancellation: false }]);
    await f.service;
  });

  it("disposes promptly while native stdin is backpressured", async () => {
    const f = transportFixture();
    let blocked!: (error?: Error | null) => void;
    const input = new Writable({ write(_chunk, _encoding, callback) { blocked = callback; } });
    Object.defineProperty(f.fixture.native, "standardInput", { get: () => input });
    const kill = f.fixture.native.kill.getMockImplementation();
    if (!kill) throw new Error("Expected the native kill fixture");
    f.fixture.native.kill.mockImplementation(() => { blocked?.(Object.assign(new Error("closed"), { code: "EPIPE" })); kill(); });
    const owned = await f.launch();
    owned.stdin.write(Buffer.alloc(32768));
    await vi.waitFor(() => expect(blocked).toBeTypeOf("function"));
    await owned.dispose();
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fatal).not.toHaveBeenCalled();
  });

  it("disposes a native handle that arrives after cancellation during spawn", async () => {
    const f = transportFixture();
    let arrive!: (native: MxcProcess) => void;
    f.spawn.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    const controller = new AbortController();
    const events: MxcProcessLifecycleEvent[] = [];
    const launched = f.launch(controller.signal, (event) => events.push(event)).catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce());
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    arrive(f.fixture.native as unknown as MxcProcess);
    expect(await launched).toBeInstanceOf(MxcProcessContractError);
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(events).toEqual([{ type: "supervisor-started", pid: MADE_UP_PID }, { type: "creating", imageChain: IMAGE_CHAIN }, { type: "spawning" }, { type: "native-created", id: 42, processHandle: "161803", supervisorPid: MADE_UP_PID }, { type: "stopped", spawnPendingAtCancellation: true }]);
    await f.service;
  });

  it("reports this start's own evidence on the ready frame: the request it started and fields 1-5", async () => {
    const request = createMxcExtensionRequest();
    const f = transportFixture(request);
    const owned = await f.launch();
    expect(owned.startEvidence).toEqual({ requestDigest: mxcRequestDigest(request), evidence: {
      installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
      uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true } });
    expect(Object.isFrozen(owned.startEvidence)).toBe(true);
    await owned.dispose();
    await f.service;
  });

  it("refuses a request without ancestor queries before native creation when the probe lacks them", async () => {
    const request: ContainerRequest = { ...createMxcExtensionRequest(),
      containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } } };
    const f = transportFixture(request);
    f.probe.mockReturnValue({ tier: "base-container", needsDaclAugmentation: false, probes: { baseContainerSupportsEnumeratePaths: false } } as ProbeOutput);
    await expect(f.launch()).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service.catch(() => {});
  });

  it("refuses unsupported enumeration without SDK spawn or fallback", async () => {
    const f = transportFixture();
    f.probe.mockReturnValue({ tier: "base-container", needsDaclAugmentation: false, probes: { baseContainerSupportsEnumeratePaths: false } } as ProbeOutput);
    await expect(f.launch()).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
    expect(f.spawn).not.toHaveBeenCalled();
    await f.service.catch(() => {});
  });

  it.each([
    new MxcIntegrityError("Native payload hash mismatch"),
    new MxcCapabilityUnavailableError("Native job containment is unavailable"),
    new MxcSupervisorLostError("Native bootstrap disconnected"),
    new MxcProcessContractError("Invalid supervisor bootstrap request"),
  ])("preserves a typed startup rejection without inventing native cleanup failure: %s", async (failure) => {
    const f = transportFixture();
    f.bootstrap.mockRejectedValue(failure);
    const error: unknown = await f.launch().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(failure.constructor);
    expect((error as Error).message).toBe(failure.message);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.child.kill).not.toHaveBeenCalled();
    await expect(f.service).rejects.toBe(failure);
  });

  it("reports supervisor loss before native creation without teardown pending", async () => {
    const f = transportFixture();
    let resolve!: (runtime: MxcSupervisorRuntime) => void;
    f.bootstrap.mockImplementation(() => new Promise((yes) => { resolve = yes; }));
    const launched = f.launch().catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.bootstrap).toHaveBeenCalledOnce());
    f.child.kill();
    expect(await launched).toBeInstanceOf(MxcSupervisorLostError);
    expect(f.spawn).not.toHaveBeenCalled();
    resolve(f.runtime);
    await f.service.catch(() => {});
  });

  it("preserves a post-spawn integrity rejection after confirmed native teardown", async () => {
    const f = transportFixture();
    vi.mocked(f.runtime.auditModules).mockImplementationOnce(() => ["verified-unit-path"])
      .mockImplementationOnce(() => { throw new MxcIntegrityError("Unexpected native module"); });
    await expect(f.launch()).rejects.toBeInstanceOf(MxcIntegrityError);
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(f.child.kill).not.toHaveBeenCalled();
    await expect(f.service).rejects.toBeInstanceOf(MxcIntegrityError);
  });

  describe("SDK launch rejection before any native process", () => {
    const LAUNCH = { code: "backend_error", operation: "Container.CreateProcess", nativeCode: "0x80070005", ffiStatus: 12 };
    // The pinned SDK's native-status rejection shape: an `MxcError` carrying the native call's own error detail.
    const sdkRejection = (fields: Record<string, unknown> = {}) => {
      const { ffiStatus, ...rest } = { ...LAUNCH, ...fields };
      return Object.assign(new Error("Native creation refused"), { name: "MxcError", ...rest, details: ffiStatus === undefined ? {} : { ffiStatus } });
    };
    const swapped = { ok: true, atBoundary: true };
    const nonces = { original: "o", canary: "c" };
    const IMAGE = "C:\\copy\\Ave.exe";
    // What the release-gate main reports for a refused creation, judged by the row's own logic.
    const attempt = async (f: ReturnType<typeof transportFixture>) => {
      const events: MxcProcessLifecycleEvent[] = [];
      const error = await f.launch(undefined, (event) => events.push(event)).then(() => undefined, (failure: unknown) => failure);
      const receipt = { created: false, errorName: error instanceof Error ? error.name : "Error", launch: mxcLaunchRejection(error), lifecycle: events.map((event) => event.type),
        supervisorDied: true, containerDied: false, unverified: [] };
      return { error, receipt };
    };

    it("certifies a native-status rejection with no process through the supervisor and client", async () => {
      const f = transportFixture();
      f.spawn.mockRejectedValue(sdkRejection());
      const { error, receipt } = await attempt(f);
      expect(error).toBeInstanceOf(MxcLaunchRejectedError);
      expect(error).toBeInstanceOf(MxcProcessCleanupError);
      expect(receipt.launch).toEqual(LAUNCH);
      expect(receipt.lifecycle).toEqual(["supervisor-started", "creating", "spawning"]);
      await expect(f.service).rejects.toBeInstanceOf(MxcLaunchRejectedError);
      expect(substitutionOutcome("executable", swapped, receipt, nonces, IMAGE)).toBe("ambiguous");
    });

    it.each([
      ["an unstructured rejection", () => new Error("Native spawn lost its handle")],
      ["a native status without the native call's detail", () => sdkRejection({ operation: undefined, nativeCode: undefined })],
      ["a native code without the native call's operation", () => sdkRejection({ operation: undefined })],
      ["a rejection without a native status", () => sdkRejection({ ffiStatus: undefined })],
      ["a lost base containment", () => sdkRejection({ code: "backend_unavailable" })],
      ["a malformed native code", () => sdkRejection({ nativeCode: "access denied" })],
    ])("keeps cleanup unverified for %s", async (_name, rejection) => {
      const f = transportFixture();
      f.spawn.mockRejectedValue(rejection());
      const { error, receipt } = await attempt(f);
      expect(error).toBeInstanceOf(MxcProcessCleanupError);
      expect(error).not.toBeInstanceOf(MxcLaunchRejectedError);
      expect(receipt.launch).toBeUndefined();
      expect(substitutionOutcome("executable", swapped, receipt, nonces, IMAGE)).toBe("ambiguous");
      await f.service.catch(() => {});
    });

    it("does not certify a rejection when a lifecycle observer failed", async () => {
      const f = transportFixture();
      f.spawn.mockRejectedValue(sdkRejection());
      const error = await f.launch(undefined, (event) => { if (event.type === "spawning") throw new Error("Observer failed"); }).then(() => undefined, (failure: unknown) => failure);
      expect(mxcLaunchRejection(error)).toBeUndefined();
      await f.service.catch(() => {});
    });

    it("does not certify a rejection when the control channel failed first", async () => {
      const f = transportFixture();
      let rejectSpawn!: (error: unknown) => void;
      f.spawn.mockImplementation(() => new Promise<MxcProcess>((_resolve, reject) => { rejectSpawn = reject; }));
      const send = MxcExtensionChannel.prototype.send;
      const sending = vi.spyOn(MxcExtensionChannel.prototype, "send").mockImplementation(function (this: MxcExtensionChannel, frame, admit) {
        if (frame.type === "spawning") { queueMicrotask(() => rejectSpawn(sdkRejection())); return Promise.reject(new Error("Event pipe closed")); }
        return send.call(this, frame, admit);
      });
      try {
        const error = await f.launch().then(() => undefined, (failure: unknown) => failure);
        expect(mxcLaunchRejection(error)).toBeUndefined();
        await expect(f.service).rejects.toBeInstanceOf(MxcProcessCleanupError);
        await expect(f.service).rejects.not.toBeInstanceOf(MxcLaunchRejectedError);
      } finally { sending.mockRestore(); }
    });

    it("does not certify a rejection after a native process was created", async () => {
      const f = transportFixture();
      vi.mocked(f.runtime.auditModules).mockImplementationOnce(() => ["verified-unit-path"]).mockImplementationOnce(() => { throw sdkRejection(); });
      const error = await f.launch().then(() => undefined, (failure: unknown) => failure);
      expect(mxcLaunchRejection(error)).toBeUndefined();
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      await f.service.catch(() => {});
    });
  });

  it("keeps native teardown pending when spawn fails without returning an owned handle", async () => {
    const f = transportFixture();
    f.spawn.mockRejectedValue(new Error("Native spawn lost its handle"));
    await expect(f.launch()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(f.service).rejects.toBeInstanceOf(MxcProcessCleanupError);
  });

  it("reports cleanup failure when native wait cannot confirm termination", async () => {
    const f = transportFixture();
    const owned = await f.launch();
    f.fixture.reject(new Error("Native wait failed"));
    await expect(owned.completion).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(owned.dispose()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(f.service).rejects.toBeInstanceOf(MxcProcessCleanupError);
  });

  it("lets liveness EOF finish teardown when the stop frame cannot be sent", async () => {
    const f = transportFixture();
    f.fixture.native.kill.mockImplementation(() => {});
    const owned = await f.launch();
    const send = MxcExtensionChannel.prototype.send;
    const sending = vi.spyOn(MxcExtensionChannel.prototype, "send").mockImplementation(function (this: MxcExtensionChannel, frame, admit) {
      if (frame.type === "stop") return Promise.reject(new Error("Control pipe closed"));
      return send.call(this, frame, admit);
    });
    try {
      const disposed = owned.dispose();
      await vi.waitFor(() => expect(f.fixture.native.kill).toHaveBeenCalledOnce());
      expect(f.liveness.writableEnded).toBe(true);
      expect(f.child.kill).not.toHaveBeenCalled();
      f.fixture.stdout.end(); f.fixture.stderr.end();
      f.fixture.resolve({ exitCode: 1, timedOut: false });
      await disposed;
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    } finally { sending.mockRestore(); }
  });

  it("observes the authenticated creation boundary without changing native admission", async () => {
    const f = transportFixture();
    const events: MxcProcessLifecycleEvent[] = [];
    const owned = await f.launch(undefined, (event) => events.push(event));
    expect(events).toEqual([{ type: "supervisor-started", pid: MADE_UP_PID }, { type: "creating", imageChain: IMAGE_CHAIN }, { type: "spawning" }, { type: "native-created", id: 42, processHandle: "161803", supervisorPid: MADE_UP_PID }]);
    expect(f.probe).toHaveBeenCalledOnce();
    expect(f.spawn.mock.calls[0]).toHaveLength(1);
    await owned.dispose();
  });

  it.each(["supervisor-started", "creating", "spawning", "native-created", "stopped"] as const)("cleans up when the %s lifecycle observer throws", async (type) => {
    const f = transportFixture();
    const controller = new AbortController();
    const cause = new Error("Observer refused event");
    let observed = false;
    const failure: unknown = await f.launch(controller.signal, (event) => {
      if (event.type === type) { observed = true; throw cause; }
      if (type === "stopped" && event.type === "supervisor-started") controller.abort();
    }).catch((error: unknown) => error);
    expect(observed).toBe(true);
    expect(failure).toBeInstanceOf(MxcProcessContractError);
    expect((failure as Error).message).toBe("Extension lifecycle observer failed");
    expect((failure as Error).cause).toBe(cause);
    await f.service;
    expect(f.child.kill).not.toHaveBeenCalled();
    if (f.spawn.mock.calls.length) {
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    }
  });

  it("cancels from the authenticated spawning event while native creation remains pending", async () => {
    const f = transportFixture();
    let arrive!: (native: MxcProcess) => void;
    f.spawn.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    const controller = new AbortController();
    const events: MxcProcessLifecycleEvent[] = [];
    const close = vi.fn();
    f.runtime.pinProcess = vi.fn(() => ({ value: "161803", close }));
    let duplicated = false;
    const launched = f.launch(controller.signal, (event) => {
      events.push(event);
      if (event.type === "spawning") controller.abort();
      if (event.type === "native-created") {
        expect(f.runtime.pinProcess).toHaveBeenCalledWith(42);
        expect(close).not.toHaveBeenCalled();
        expect(f.fixture.native.kill).not.toHaveBeenCalled();
        // Unit model of the synchronous observer duplication. No Windows
        // process-object or kernel death observation is claimed by this test.
        duplicated = true;
      }
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
    expect(f.spawn).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => setImmediate(resolve));
    arrive(f.fixture.native as unknown as MxcProcess);
    expect(await launched).toBeInstanceOf(MxcProcessContractError);
    expect(events).toEqual([{ type: "supervisor-started", pid: MADE_UP_PID }, { type: "creating", imageChain: IMAGE_CHAIN }, { type: "spawning" }, { type: "native-created", id: 42, processHandle: "161803", supervisorPid: MADE_UP_PID }, { type: "stopped", spawnPendingAtCancellation: true }]);
    expect(f.fixture.native.kill).toHaveBeenCalledOnce();
    expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
    expect(duplicated).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    await f.service;
  });

  it.each(["native-created", "native-observed"] as const)("retains container identity across cancellation while %s delivery is held", async (heldType) => {
    const f = transportFixture();
    let arrive!: (native: MxcProcess) => void;
    f.spawn.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    const controller = new AbortController();
    const order: string[] = [];
    let pinClosed = false, nativeTerminated = false;
    let pinnedIdentity: { id: number; processHandle: string } | undefined;
    const close = vi.fn(() => { pinClosed = true; });
    f.runtime.pinProcess = vi.fn(() => ({ value: "161803", close }));
    const wait = f.fixture.native.wait.getMockImplementation();
    if (!wait) throw new Error("Expected the native wait fixture");
    f.fixture.native.wait.mockImplementation(() => wait().then((result) => { nativeTerminated = true; return result; }));
    let release: (() => Promise<void>) | undefined;
    const send = MxcExtensionChannel.prototype.send;
    const sending = vi.spyOn(MxcExtensionChannel.prototype, "send").mockImplementation(function (this: MxcExtensionChannel, frame, admit) {
      if (frame.type === heldType) {
        release = () => { order.push(`${heldType}-delivered`); return send.call(this, frame, admit); };
        // Model a pipe write completing before the peer reads its bytes.
        return Promise.resolve();
      }
      return send.call(this, frame, admit);
    });
    const launched = f.launch(controller.signal, (event) => {
      order.push(event.type);
      if ((heldType === "native-created" && event.type === "spawning")
        || (heldType === "native-observed" && event.type === "native-created")) {
        order.push("cancel-requested"); controller.abort();
      }
      if (event.type === "native-created") {
        // Unit model of DuplicateHandle: the supervisor must still retain the
        // source object. Native object identity/death needs the Windows peer.
        if (pinClosed) throw new Error("Cannot duplicate measured process handle");
        pinnedIdentity = { id: event.id, processHandle: event.processHandle };
      }
    }).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce());
      arrive(f.fixture.native as unknown as MxcProcess);
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(controller.signal.aborted).toBe(true);
      expect(f.liveness.writableEnded).toBe(false);
      expect(close).not.toHaveBeenCalled();
      if (heldType === "native-observed") {
        expect(pinnedIdentity).toEqual({ id: 42, processHandle: "161803" });
        expect(order.indexOf("native-created")).toBeLessThan(order.indexOf("cancel-requested"));
      }
      await release!(); release = undefined;
      const failure = await launched;
      expect(failure).toBeInstanceOf(MxcProcessContractError);
      expect((failure as Error).message).toBe("Extension start was cancelled");
      await expect(f.service).resolves.toBeUndefined();
      expect(pinnedIdentity).toEqual({ id: 42, processHandle: "161803" });
      expect(nativeTerminated).toBe(true);
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(f.fatal).not.toHaveBeenCalled();
      expect(order.at(-1)).toBe("stopped");
    } finally {
      await release?.().catch(() => {});
      await launched; await f.service.catch(() => {});
      sending.mockRestore();
    }
  });

  it("adopts and disposes a late native handle when the spawning notification fails", async () => {
    const f = transportFixture();
    let arrive!: (native: MxcProcess) => void;
    f.spawn.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    const send = MxcExtensionChannel.prototype.send;
    const sending = vi.spyOn(MxcExtensionChannel.prototype, "send").mockImplementation(function (this: MxcExtensionChannel, frame, admit) {
      if (frame.type === "spawning") return Promise.reject(new Error("Spawning notification failed"));
      return send.call(this, frame, admit);
    });
    try {
      const launched = f.launch().catch((error: unknown) => error);
      await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      arrive(f.fixture.native as unknown as MxcProcess);
      expect(await launched).toBeInstanceOf(MxcProcessContractError);
      expect(f.fixture.native.kill).toHaveBeenCalledOnce();
      expect(f.fixture.native.dispose).toHaveBeenCalledOnce();
      await expect(f.service).rejects.toThrow("Spawning notification failed");
    } finally { sending.mockRestore(); }
  });

  it.each([
    { types: ["spawning"], message: "Unexpected supervisor spawning receipt" },
    { types: ["creating", "spawning", "spawning"], message: "Unexpected supervisor spawning receipt" },
    { types: ["creating", "ready"], message: "Supervisor readiness preceded native invocation" },
    { types: ["creating", "spawning", "ready"], message: "Supervisor readiness lacks its native process receipt" },
    { types: ["native-created"], message: "Unexpected native process receipt" },
  ])("rejects an invalid authenticated creation sequence: $types", async ({ types, message }) => {
    const launch = (_entry: string, _modules: string, generation: string): ChildProcess => {
      const controls = new PassThrough(), events = new PassThrough(), diagnostics = new PassThrough(), liveness = new PassThrough();
      const child = Object.assign(new EventEmitter(), { pid: MADE_UP_PID, stdin: controls, stdout: events, stderr: diagnostics,
        stdio: [controls, events, diagnostics, liveness], kill: vi.fn(() => true) }) as unknown as ChildProcess;
      liveness.once("data", (key: Buffer) => {
        const channel = new MxcExtensionChannel(controls, events, generation, key, "supervisor", "windows-extension");
        controls.once("data", () => {
          void (async () => {
            for (const type of types) {
              if (type === "ready") await channel.send({ type, id: 42, nodeVersion: process.versions.node, nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "271828",
                requestDigest: mxcRequestDigest(createMxcExtensionRequest()), startEvidence: { installedPayloadVerified: true, baseContainerReady: true,
                  exactRequestAccepted: true, uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true } });
              else if (type === "native-created") await channel.send({ type, id: 42, processHandle: "161803" });
              else if (type === "creating") await channel.send({ type, imageChain: IMAGE_CHAIN });
              else await channel.send({ type: "spawning" });
            }
            await channel.end();
          })().catch(() => {}).finally(() => { events.destroy(); child.emit("close", 1, null); });
        });
      });
      return child;
    };
    const error: unknown = await _spawnMxcExtensionProcessForTest(createMxcExtensionRequest(), "unit-modules", "unit-entry", launch).catch((error: unknown) => error);
    const causes = error instanceof MxcProcessCleanupError && error.cause instanceof AggregateError ? error.cause.errors : [error];
    expect(causes).toContainEqual(expect.objectContaining({ name: "MxcProcessContractError", message }));
  });

});
