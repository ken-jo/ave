import { findMachineInstallRoot } from "./mxc-install-acl.js";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { resolve, win32 as winPath } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Ffi from "koffi";
import type * as Sdk from "@microsoft/mxc-sdk/v1";
import { MxcIntegrityError, verifyMxcSdk, verifyMxcSupervisorRuntime } from "../../scripts/lib/mxc-sdk-integrity.mjs";
import PINS from "./mxc-launcher-pins.json" with { type: "json" };
import { MxcCapabilityUnavailableError, MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import type { WindowsDirectoryHandleSource } from "../shared/windows-path-facts.js";
import { assertMxcSupervisorRuntimeSupported } from "./mxc-supervisor-transport.js";
import type { MxcApprovedReadHandleSource } from "./mxc-start-authorization.js";
import type { MxcApprovedReadHold } from "./mxc-supervisor-approved-child.js";
import { adoptMxcSupervisorDirectoryHold } from "./mxc-supervisor-cwd-hold.js";
import { createMxcImageDaclReader } from "./mxc-supervisor-image-dacl.js";
import type { MxcSealedDependencyPin } from "./mxc-extension-protocol.js";
import { holdMxcSealedDependencyImage, holdMxcSupervisorImage, mxcBootDrive, mxcRuntimeWriters, type MxcHeldSupervisorImage } from "./mxc-supervisor-image-hold.js";

declare const __AVE_MXC_DEV_HOLDER__: boolean;

export interface MxcSupervisorRuntime {
  readonly ownerHandle: string;
  readonly sdk: Pick<typeof Sdk, "spawn" | "probe">;
  holdExecutable(command: string, managedPythonImage?: string, managedPythonImageSha256?: string, dependency?: MxcSealedDependencyPin): MxcHeldSupervisorImage;
  pinProcess(id: number): { value: string; close(): void };
  holdDirectory?(source: WindowsDirectoryHandleSource): () => void;
  prepareApprovedReadDirectoryHold?(): Promise<(source: MxcApprovedReadHandleSource) => MxcApprovedReadHold>;
  isLifetimeJobDrained?(): boolean;
  auditModules(): string[];
}

interface BootstrapDependencies {
  verify: typeof verifyMxcSdk;
  verifyRuntime(): string[];
  loadAddon(file: string): typeof Ffi;
  importSdk(file: string): Promise<Pick<typeof Sdk, "spawn" | "probe">>;
  resolvePath(file: string): string;
}

function createLifetimeJob(ffi: typeof Ffi, kernel: Ffi.LibraryHandle): () => boolean {
  const BasicLimits = ffi.struct({
    perProcessUserTimeLimit: "int64_t", perJobUserTimeLimit: "int64_t", limitFlags: "uint32_t",
    minimumWorkingSetSize: "size_t", maximumWorkingSetSize: "size_t", activeProcessLimit: "uint32_t",
    affinity: "uintptr_t", priorityClass: "uint32_t", schedulingClass: "uint32_t",
  });
  const IoCounters = ffi.struct({ readOperationCount: "uint64_t", writeOperationCount: "uint64_t", otherOperationCount: "uint64_t",
    readTransferCount: "uint64_t", writeTransferCount: "uint64_t", otherTransferCount: "uint64_t" });
  const ExtendedLimits = ffi.struct({ basicLimitInformation: BasicLimits, ioInfo: IoCounters,
    processMemoryLimit: "size_t", jobMemoryLimit: "size_t", peakProcessMemoryUsed: "size_t", peakJobMemoryUsed: "size_t" });
  const limits = Buffer.alloc(ffi.sizeof(ExtendedLimits));
  const basic = { perProcessUserTimeLimit: 0, perJobUserTimeLimit: 0, limitFlags: 0x2000,
    minimumWorkingSetSize: 0, maximumWorkingSetSize: 0, activeProcessLimit: 0, affinity: 0, priorityClass: 0, schedulingClass: 0 };
  ffi.encode(limits, ExtendedLimits, { basicLimitInformation: basic,
    ioInfo: { readOperationCount: 0, writeOperationCount: 0, otherOperationCount: 0, readTransferCount: 0, writeTransferCount: 0, otherTransferCount: 0 },
    processMemoryLimit: 0, jobMemoryLimit: 0, peakProcessMemoryUsed: 0, peakJobMemoryUsed: 0 });
  const job = kernel.func("void * __stdcall CreateJobObjectW(void *, str16)")(null, null);
  const current = kernel.func("void * __stdcall GetCurrentProcess(void)")();
  const close = kernel.func("bool __stdcall CloseHandle(void *)");
  if (!job) throw new MxcCapabilityUnavailableError("Cannot create supervisor lifetime job");
  if (!kernel.func("bool __stdcall SetInformationJobObject(void *, int, const void *, uint32_t)")(job, 9, limits, limits.length)
    || !kernel.func("bool __stdcall SetHandleInformation(void *, uint32_t, uint32_t)")(job, 1, 0)
    || !kernel.func("bool __stdcall AssignProcessToJobObject(void *, void *)")(job, current)) {
    close(job);
    throw new MxcCapabilityUnavailableError("Cannot bind supervisor lifetime job");
  }
  // No breakaway flags, no inherited job handle. The kernel closes this retained
  // handle on process death, including native faults, killing the entire job.
  // Closing it explicitly would also kill this supervisor before its final receipt.
  const query = kernel.func("bool __stdcall QueryInformationJobObject(void *, int, void *, uint32_t, void *)");
  return () => {
    const accounting = Buffer.alloc(48);
    // JobObjectBasicAccountingInformation: ActiveProcesses includes this supervisor.
    return query(job, 1, accounting, accounting.length, null) && accounting.readUInt32LE(40) === 1;
  };
}

async function bootstrap(nodeModules: string, arch: string, environment: NodeJS.ProcessEnv, deps: BootstrapDependencies): Promise<MxcSupervisorRuntime> {
  // This must finish before even the trusted native addon is required.
  const installed = deps.verify(nodeModules, arch, PINS, environment, true);
  const runtimeModules = deps.verifyRuntime();
  const ffi = deps.loadAddon(installed.addonPath);
  const kernel = ffi.load("kernel32.dll");
  if (!kernel.func("bool __stdcall SetDefaultDllDirectories(uint32_t)")(0x800 | 0x400)) {
    throw new MxcCapabilityUnavailableError("Cannot restrict supervisor DLL search");
  }
  const addDirectory = kernel.func("void * __stdcall AddDllDirectory(str16)");
  for (const directory of installed.nativeDirectories) {
    if (!addDirectory(directory)) throw new MxcCapabilityUnavailableError("Cannot register verified native directory");
  }
  const getStandard = kernel.func("void * __stdcall GetStdHandle(int32_t)");
  const protectHandle = kernel.func("bool __stdcall SetHandleInformation(void *, uint32_t, uint32_t)");
  for (const descriptor of [-10, -11, -12]) {
    const handle = getStandard(descriptor);
    if (!handle || !protectHandle(handle, 1, 0)) throw new MxcCapabilityUnavailableError("Cannot protect supervisor control handles");
  }
  // Resolve fd 3 through the already running runtime's descriptor table, not
  // another CRT's table. Looking up this export loads no additional library.
  let ownerHandle: string;
  try {
    const handle = ffi.load(null).func("uintptr_t uv_get_osfhandle(int)")(3);
    const value = BigInt(handle);
    if (value === 0n || value === 0xffffffffffffffffn || !protectHandle(handle, 1, 0)) {
      throw new MxcCapabilityUnavailableError("Cannot protect supervisor owner handle");
    }
    ownerHandle = value.toString();
  } catch (error) {
    throw new MxcCapabilityUnavailableError("Cannot protect supervisor owner handle", { cause: error });
  }
  const current = kernel.func("void * __stdcall GetCurrentProcess(void)")();
  const systemDirectory = Buffer.alloc(32768 * 2);
  const systemLength = kernel.func("uint32_t __stdcall GetSystemDirectoryW(void *, uint32_t)")(systemDirectory, 32768);
  if (!systemLength || systemLength >= 32768) throw new MxcCapabilityUnavailableError("Cannot resolve native system directory");
  const key = (file: string): string => {
    try {
      return winPath.normalize(deps.resolvePath(file).replace(/^\\\\\?\\/, "")).toLowerCase();
    } catch (error) {
      throw new MxcIntegrityError("Cannot canonicalize supervisor native module", { cause: error });
    }
  };
  const system = key(systemDirectory.toString("utf16le", 0, systemLength * 2));
  const pinned = new Set([installed.addonPath, ...Object.keys(PINS.sdk.architectures[arch as "x64" | "arm64"])
    .filter((file) => file.endsWith(".dll")).map((file) => winPath.join(nodeModules, ...file.split("/")))].map(key));
  const enumerate = kernel.func("bool __stdcall K32EnumProcessModules(void *, void *, uint32_t, _Out_ uint32_t *)");
  const moduleName = kernel.func("uint32_t __stdcall GetModuleFileNameW(uintptr_t, void *, uint32_t)");
  const modules = (): string[] => {
    const handles = Buffer.alloc(2048 * 8), needed = [0];
    if (!enumerate(current, handles, handles.length, needed) || needed[0] > handles.length || needed[0] % 8) {
      throw new MxcCapabilityUnavailableError("Cannot enumerate supervisor modules");
    }
    const result: string[] = [];
    for (let offset = 0; offset < needed[0]; offset += 8) {
      const name = Buffer.alloc(32768 * 2);
      const length = moduleName(handles.readBigUInt64LE(offset), name, 32768);
      if (!length || length >= 32768) throw new MxcCapabilityUnavailableError("Cannot identify supervisor module");
      result.push(name.toString("utf16le", 0, length * 2));
    }
    return result;
  };
  const admittedRuntime = new Set(runtimeModules.map(key));
  // The bootstrap imports only the already-loaded system loader libraries. A
  // same-name addon/DLL anywhere else is refused, including before SDK import.
  const assertModules = (): string[] => {
    const loaded = modules();
    for (const file of loaded) {
      const normalized = key(file), name = winPath.basename(normalized);
      const selected = name === "koffi.node" || name === "mxc_ffi.dll" || name === "wslcsdk.dll";
      const systemRelative = winPath.relative(system, normalized);
      const systemModule = !winPath.isAbsolute(systemRelative) && systemRelative !== ".." && !systemRelative.startsWith("..\\");
      if ((selected && !pinned.has(normalized))
        || (!systemModule && !pinned.has(normalized) && !admittedRuntime.has(normalized))) {
        throw new MxcIntegrityError(`Unexpected supervisor native module: ${file}`);
      }
    }
    return loaded.map((file) => deps.resolvePath(file));
  };
  assertModules();
  const isLifetimeJobDrained = createLifetimeJob(ffi, kernel);
  const advapi = ffi.load(winPath.join(system, "advapi32.dll"));
  const readImageDacl = createMxcImageDaclReader(ffi, kernel, advapi);
  // A development build's supervisor holds only its staged copy; a release build has no such route.
  const devStagedImage = typeof __AVE_MXC_DEV_HOLDER__ !== "undefined" && __AVE_MXC_DEV_HOLDER__
    ? (await import("./mxc-dev-staged-image.js")).createMxcDevStagedImageHold(ffi, kernel, advapi, readImageDacl, resolve(nodeModules, "..", ".."), arch)
    : undefined;
  const sdk = await deps.importSdk(winPath.join(installed.sdkRoot, "dist", "v1", "index.js"));
  assertModules();
  return { sdk, ownerHandle, auditModules: assertModules, isLifetimeJobDrained,
    holdExecutable: (command, managedPythonImage, managedPythonImageSha256, dependency) => {
      if (devStagedImage && managedPythonImage === undefined && dependency === undefined) return devStagedImage(command);
      const installRoot = devStagedImage ? winPath.dirname(process.execPath) : findMachineInstallRoot(ffi, process.execPath, system);
      if (installRoot === undefined) throw new MxcImagePathUnverifiedError();
      const bootDrive = mxcBootDrive(kernel);
      if (dependency !== undefined) {
        if (managedPythonImage !== undefined) throw new MxcImagePathUnverifiedError();
        return holdMxcSealedDependencyImage(kernel, command, installRoot, readImageDacl, bootDrive,
          { ...dependency, trustedWriters: mxcRuntimeWriters(ffi, kernel, advapi) });
      }
      return holdMxcSupervisorImage(kernel, command, installRoot, readImageDacl, bootDrive, managedPythonImage, managedPythonImageSha256);
    },
    holdDirectory: source => adoptMxcSupervisorDirectoryHold(kernel, source),
    async prepareApprovedReadDirectoryHold() {
      const { adoptMxcApprovedReadHold, holdMxcApprovedReadChild } = await import("./mxc-supervisor-approved-child.js");
      return source => adoptMxcApprovedReadHold(kernel, source, leaf => holdMxcApprovedReadChild(ffi, kernel, leaf));
    },
    pinProcess(id) {
      if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffffffff) throw new MxcCapabilityUnavailableError("Native container PID is unavailable");
      // Retain only query/synchronize rights; observing termination must not
      // retain a lifetime job or grant another process mutation authority.
      const handle = kernel.func("void * __stdcall OpenProcess(uint32_t, bool, uint32_t)")(0x101000, false, id);
      if (!handle) throw new MxcCapabilityUnavailableError("Cannot retain native container process");
      const close = kernel.func("bool __stdcall CloseHandle(void *)");
      try {
        if (!protectHandle(handle, 1, 0)) throw new MxcCapabilityUnavailableError("Cannot protect native container process handle");
        const value = typeof handle === "bigint" || typeof handle === "number" ? BigInt(handle) : BigInt(ffi.address(handle));
        if (value <= 0n || value >= 0xffffffffffffffffn) throw new MxcCapabilityUnavailableError("Invalid native container process handle");
        return { value: value.toString(), close: () => { close(handle); } };
      } catch (error) { close(handle); throw error; }
    },
  };
}

export async function bootstrapMxcSupervisor(nodeModules: string): Promise<MxcSupervisorRuntime> {
  assertMxcSupervisorRuntimeSupported();
  const require = createRequire(import.meta.url);
  return bootstrap(nodeModules, process.arch, process.env, {
    verify: verifyMxcSdk, verifyRuntime: () => verifyMxcSupervisorRuntime(process.execPath, resolve(nodeModules, "..", ".."), process.arch), loadAddon: (file) => require(file) as typeof Ffi,
    importSdk: (file) => import(pathToFileURL(file).href) as Promise<typeof Sdk>, resolvePath: realpathSync,
  });
}

export const _bootstrapMxcSupervisorForTest = bootstrap;
