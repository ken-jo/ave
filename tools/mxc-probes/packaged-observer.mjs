import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { handleSnapshot, inspectOwnerHandleCandidates, PackagedImageQueryError } from "./packaged-protocol.mjs";
import { verifyMxcSdk, verifyMxcSupervisorRuntime } from "../../scripts/lib/mxc-sdk-integrity.mjs";

const PROCESS_DUP_HANDLE = 0x0040;
const PROCESS_QUERY_INFORMATION = 0x0400;

export function imagePathChain(image) {
  image = path.win32.normalize(image);
  const root = path.win32.parse(image).root;
  const chain = [];
  for (let entry = image; entry !== root; entry = path.win32.dirname(entry)) {
    if (path.win32.dirname(entry) === entry) throw new Error("Image path has no volume root");
    chain.unshift(entry);
  }
  return chain;
}

export const IMAGE_MUTATION_RIGHTS = Object.freeze({
  delete: 0x10000, writeDac: 0x40000, writeOwner: 0x80000, writeExtendedAttributes: 0x10, writeAttributes: 0x100,
});
export const DIRECTORY_MUTATION_RIGHTS = Object.freeze({ addFile: 0x2, addDirectory: 0x4, deleteChild: 0x40 });
export const FILE_MUTATION_RIGHTS = Object.freeze({ writeData: 0x2, appendData: 0x4 });

export function queryProcessImageMapping(query, processHandle, leafHandle) {
  // ProcessImageFileMapping takes a pointer to the supplied file handle.
  const input = Buffer.alloc(8);
  input.writeBigUInt64LE(BigInt(leafHandle));
  return query(processHandle, 44, input, input.length, null);
}

// A reopened PID must identify the retained object and fall inside this launch's
// creation window. Creator provenance requires a separately sourced handle.
export function observeMappedImage(native, leaf, pin, pid, createdNotBefore, creatorHandle) {
  const handle = native.openImageProcess(pid);
  if (!handle) throw new Error("Cannot open process for mapped-image query");
  try {
    const createdAt = native.creationTime(handle);
    if (native.pid(handle) !== pid || native.pid(pin) !== pid || !native.sameProcess(handle, pin)
      || native.creationTime(pin) !== createdAt || createdAt < createdNotBefore || createdAt > native.now()
      || native.wait(handle, 0) !== 258) throw new Error("Cannot bind mapped-image query to a live process");
    const creatorBound = creatorHandle !== undefined && native.sameProcess(handle, creatorHandle);
    const status = native.compareImageMapping(handle, leaf.handle);
    if (native.wait(handle, 0) !== 258) throw new Error("Process exited during mapped-image query");
    return { pid, createdAt: createdAt.toString(), status, creatorBound, ...(status === 0 ? { identity: leaf.identity } : {}) };
  } finally { native.close(handle); }
}

export function lifetimeFixtureTargets(native, records, challengedHandles, heldRoles) {
  return heldRoles.map((role) => {
    const pin = records.find((record) => record.role === role);
    const handle = challengedHandles.get(role);
    if (!pin || handle === undefined) throw new Error(`Missing challenged lifetime ${role} handle`);
    if (handle !== pin.handle && (!native.sameProcess(handle, pin.handle)
      || native.pid(handle) !== pin.pid || native.creationTime(handle).toString() !== pin.createdAt)) {
      throw new Error(`Challenged lifetime ${role} handle does not match its retained pin`);
    }
    return { pin, handle };
  });
}

export async function armLifetimeHold(hold, targets, writeHold, readParked) {
  // Park the grandchild first, while the parent can still report an early exit.
  for (const { pin, handle } of [...targets].reverse()) {
    const nonce = randomUUID();
    await writeHold(pin.pid, nonce, hold.duplicateInto(handle));
    const parked = await readParked(pin.pid);
    if (parked.pid !== pin.pid || parked.nonce !== nonce) throw new Error("Mismatched lifetime hold acknowledgement");
    hold.armed.add(pin.handle);
  }
}

// This observer has no lifetime job: otherwise killing the measured main could
// be masked by an outer job rather than exercising the supervisor's EOF path.
export function openPackagedObserver(executable, suppliedPins) {
  const resources = path.join(path.dirname(executable), "resources");
  const pins = suppliedPins ?? JSON.parse(readFileSync(new URL("../../src/permissions/mxc-launcher-pins.json", import.meta.url), "utf8"));
  const installed = verifyMxcSdk(path.join(resources, "app.asar.unpacked/node_modules"), process.arch, pins, process.env, true);
  verifyMxcSupervisorRuntime(executable, resources, process.arch);
  const ffi = createRequire(import.meta.url)(installed.addonPath);
  const kernel = ffi.load("kernel32.dll");
  if (!kernel.func("bool __stdcall SetDefaultDllDirectories(uint32_t)")(0xc00)) throw new Error("Observer DLL restriction failed");
  for (const directory of installed.nativeDirectories) {
    if (!kernel.func("void * __stdcall AddDllDirectory(str16)")(directory)) throw new Error("Observer verified directory registration failed");
  }
  const getTimes = kernel.func("bool __stdcall GetProcessTimes(void *, _Out_ uint64_t *, _Out_ uint64_t *, _Out_ uint64_t *, _Out_ uint64_t *)");
  const lastError = kernel.func("uint32_t __stdcall GetLastError(void)");
  const getExitCode = kernel.func("bool __stdcall GetExitCodeProcess(void *, _Out_ uint32_t *)");
  const getImage = kernel.func("bool __stdcall QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)");
  const now = kernel.func("void __stdcall GetSystemTimePreciseAsFileTime(_Out_ uint64_t *)");
  const current = kernel.func("void * __stdcall GetCurrentProcess(void)")();
  const duplicate = kernel.func("bool __stdcall DuplicateHandle(void *, uintptr_t, void *, _Out_ uintptr_t *, uint32_t, bool, uint32_t)");
  const nt = ffi.load("ntdll.dll");
  const query = nt.func("uint32_t __stdcall NtQueryInformationProcess(void *, uint32_t, void *, uint32_t, _Out_ uint32_t *)");
  const compare = nt.func("uint32_t __stdcall NtCompareObjects(uintptr_t, uintptr_t)");
  const close = kernel.func("bool __stdcall CloseHandle(void *)");
  const open = kernel.func("void * __stdcall OpenProcess(uint32_t, bool, uint32_t)");
  const createEvent = kernel.func("void * __stdcall CreateEventW(void *, bool, bool, str16)");
  const getPid = kernel.func("uint32_t __stdcall GetProcessId(void *)");
  const openImage = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const fileInfo = kernel.func("bool __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const invalid = handle => !handle || handle === -1 || handle === -1n;
  const ordinaryIdentity = (handle, directory) => {
    const attributes = Buffer.alloc(8), identity = Buffer.alloc(24);
    if (!fileInfo(handle, 9, attributes, attributes.length) || (attributes.readUInt32LE() & 0x400)
      || Boolean(attributes.readUInt32LE() & 0x10) !== directory || !fileInfo(handle, 18, identity, identity.length)) {
      throw new Error("Cannot identify ordinary image path entry");
    }
    return identity.toString("hex");
  };
  const checkImageAccess = (entry, rights) => {
    // Ask for access to the existing object and immediately close any successful handle.
    const handle = openImage(entry, rights, 7, null, 3, 0x02200000, null);
    if (invalid(handle)) return lastError();
    if (!close(handle)) throw new Error("Cannot close image access-check handle");
    return 0;
  };
  const measure = (entry, directory) => {
    const handle = openImage(entry, 0x80, 7, null, 3, 0x02200000, null);
    if (invalid(handle)) throw new Error("Cannot read image path identity");
    try { return { path: entry, identity: ordinaryIdentity(handle, directory) }; }
    finally { if (!close(handle)) throw new Error("Cannot close image identity handle"); }
  };
  const api = {
    addonPath: installed.addonPath,
    observeMappedImage(leaf, pin, pid, createdNotBefore, creatorHandle) {
      return observeMappedImage(api, leaf, pin, pid, createdNotBefore, creatorHandle);
    },
    retainImageLeaf(entry, expectedIdentity) {
      // FILE_EXECUTE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, without write or delete sharing.
      const handle = openImage(entry, 0x1000a0, 1, null, 3, 0x02200000, null);
      if (invalid(handle)) throw new Error("Cannot retain image leaf for mapped-image query");
      try {
        const identity = ordinaryIdentity(handle, false);
        if (identity !== expectedIdentity) throw new Error("Retained image leaf identity mismatch");
        return { handle, identity, close() { if (!close(handle)) throw new Error("Cannot close retained image leaf"); } };
      } catch (error) { close(handle); throw error; }
    },
    openImageProcess: (pid) => open(0x00100400, false, pid),
    compareImageMapping: (processHandle, leafHandle) => queryProcessImageMapping(query, processHandle, leafHandle),
    measureImageChain(image) {
      const chain = imagePathChain(image);
      return chain.map((entry, index) => measure(entry, index < chain.length - 1));
    },
    assertProtectedInstallEntry(entry, directory) {
      const before = measure(entry, directory);
      const rights = directory ? { ...IMAGE_MUTATION_RIGHTS, ...DIRECTORY_MUTATION_RIGHTS }
        : { ...IMAGE_MUTATION_RIGHTS, ...FILE_MUTATION_RIGHTS };
      if (Object.values(rights).some((mask) => checkImageAccess(entry, mask) !== 5) || before.identity !== measure(entry, directory).identity) {
        throw new Error("Install tree write protection could not be established");
      }
    },
    probeImageReplacementAccess(image) {
      const chain = imagePathChain(image);
      return chain.map((entry, index) => {
        const directory = index < chain.length - 1;
        const before = measure(entry, directory);
        const rights = directory ? { ...IMAGE_MUTATION_RIGHTS, ...DIRECTORY_MUTATION_RIGHTS }
          : { ...IMAGE_MUTATION_RIGHTS, ...FILE_MUTATION_RIGHTS };
        const statuses = Object.fromEntries(Object.entries(rights).map(([name, mask]) => [name, checkImageAccess(entry, mask)]));
        const after = measure(entry, directory);
        if (before.identity !== after.identity) throw new Error("Image path entry changed during access checks");
        return { ...before, statuses };
      });
    },
    handleValue(handle) {
      const value = typeof handle === "bigint" || typeof handle === "number" ? BigInt(handle) : BigInt(ffi.address(handle));
      if (value <= 0n || value >= 0xffffffffffffffffn) throw new Error("Invalid measured process handle");
      return value.toString();
    },
    duplicateProcessHandle(sourceProcess, handleValue) {
      if (!/^[1-9][0-9]{0,19}$/.test(handleValue) || BigInt(handleValue) >= 0xffffffffffffffffn) throw new Error("Invalid transferred process handle");
      const copied = [0n];
      if (!duplicate(sourceProcess, BigInt(handleValue), current, copied, 0, false, 2)) throw new Error("Cannot duplicate measured process handle");
      return copied[0];
    },
    now() { const value = [0n]; now(value); return BigInt(value[0]); },
    creationTime(handle) {
      const created = [0n], exit = [0n], kernelTime = [0n], userTime = [0n];
      if (!getTimes(handle, created, exit, kernelTime, userTime)) throw new Error(`Cannot query measured process identity: GetProcessTimes failed (${lastError()})`);
      return BigInt(created[0]);
    },
    exitCode(handle) {
      if (api.wait(handle, 0) !== 0) throw new Error("Measured process has not exited");
      const code = [0];
      if (!getExitCode(handle, code)) throw new Error(`Cannot query measured process exit status: GetExitCodeProcess failed (${lastError()})`);
      return code[0];
    },
    createLifetimeHold() {
      // Unnamed, initially unsignaled, and owned by the controller retaining
      // the process pins. Targets receive only SYNCHRONIZE on this object.
      const handle = createEvent(null, true, false, null);
      if (!handle) throw new Error("Cannot create lifetime hold");
      return {
        handle, armed: new Set(),
        duplicateInto(processHandle) {
          const copied = [0n];
          if (!duplicate(current, BigInt(api.handleValue(handle)), processHandle, copied, 0x00100000, false, 0)) {
            throw new Error("Cannot duplicate lifetime hold into pinned process");
          }
          return copied[0].toString();
        },
        close() { if (!close(handle)) throw new Error("Cannot close lifetime hold"); },
      };
    },
    identity(handle) {
      const createdAt = api.creationTime(handle);
      const image = Buffer.alloc(65536), length = [32768];
      if (!getImage(handle, 0, image, length)) throw new PackagedImageQueryError(createdAt, lastError());
      return { createdAt, imagePath: realpathSync(image.toString("utf16le", 0, length[0] * 2)) };
    },
    open,
    openForTransfer: (rights, inherit, pid) => open(rights | PROCESS_DUP_HANDLE, inherit, pid),
    openForHandleInspection: (rights, inherit, pid) => open(rights | PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, inherit, pid),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(void *, uint32_t)"),
    pid(handle) {
      const value = getPid(handle);
      if (value === 0) throw new Error(`Cannot query measured process PID: GetProcessId failed (${lastError()}); possible handle-lifetime race`);
      return value;
    },
    sameProcess(first, second) { return compare(BigInt(api.handleValue(first)), BigInt(api.handleValue(second))) === 0; },
    terminate: kernel.func("bool __stdcall TerminateProcess(void *, uint32_t)"),
    close,
    elevated() {
      const security = ffi.load("advapi32.dll"), token = [null];
      if (!security.func("bool __stdcall OpenProcessToken(void *, uint32_t, _Out_ void **)")(current, 8, token)) throw new Error("Cannot query observer token");
      try {
        const value = Buffer.alloc(4), needed = [0];
        if (!security.func("bool __stdcall GetTokenInformation(void *, uint32_t, void *, uint32_t, _Out_ uint32_t *)")(token[0], 20, value, value.length, needed)) throw new Error("Cannot query observer elevation");
        return value.readUInt32LE(0) !== 0;
      } finally { close(token[0]); }
    },
    interactiveDesktop() {
      const user = ffi.load("user32.dll");
      const desktop = user.func("void * __stdcall OpenInputDesktop(uint32_t, bool, uint32_t)")(0, false, 1);
      return Boolean(desktop) && user.func("bool __stdcall CloseDesktop(void *)")(desktop);
    },
    session() {
      const value = [0];
      if (!kernel.func("bool __stdcall ProcessIdToSessionId(uint32_t, _Out_ uint32_t *)")(process.pid, value)) throw new Error("Cannot query interactive session");
      return value[0];
    },
    modules(processHandle) {
      const handles = Buffer.alloc(2048 * 8), needed = [0];
      if (!kernel.func("bool __stdcall K32EnumProcessModules(void *, void *, uint32_t, _Out_ uint32_t *)")(processHandle, handles, handles.length, needed)
        || needed[0] > handles.length || needed[0] % 8) throw new Error("Cannot enumerate measured supervisor modules");
      const result = [];
      for (let offset = 0; offset < needed[0]; offset += 8) {
        const name = Buffer.alloc(65536);
        const length = kernel.func("uint32_t __stdcall K32GetModuleFileNameExW(void *, uintptr_t, void *, uint32_t)")(processHandle, handles.readBigUInt64LE(offset), name, 32768);
        if (!length || length >= 32768) throw new Error("Cannot identify measured supervisor module");
        result.push(realpathSync(name.toString("utf16le", 0, length * 2)));
      }
      return result;
    },
    // Snapshot class 51 uses pointer-sized headers followed by 40-byte entries
    // on the two supported 64-bit architectures. Any incomplete query or stale
    // handle makes the observation inconclusive, never a non-inheritance pass.
    handles(processHandle) {
      for (let size = 65536; size <= 4 * 1024 * 1024; size *= 2) {
        const bytes = Buffer.alloc(size), needed = [0];
        const status = query(processHandle, 51, bytes, size, needed);
        if (status === 0xc0000004 || status === 0xc0000023) continue;
        if (status !== 0) throw new Error(`Process handle query failed: 0x${status.toString(16)}`);
        return handleSnapshot(bytes);
      }
      throw new Error("Process handle snapshot exceeds bound");
    },
    observeOwnerHandle(supervisor, descendants, ownerHandle) {
      const expected = BigInt(ownerHandle);
      const entry = api.handles(supervisor).find((entry) => entry.value === expected);
      if (!entry) throw new Error("Supervisor owner handle absent from snapshot");
      const copied = [0n];
      if (!duplicate(supervisor, expected, current, copied, 0, false, 2)) throw new Error("Cannot pin supervisor owner pipe object");
      try {
        const observations = descendants.map((processHandle) => inspectOwnerHandleCandidates(entry, api.handles(processHandle), {
          duplicate(value) {
            const candidate = [0n];
            return duplicate(processHandle, value, current, candidate, 0, false, 2) ? candidate[0] : null;
          },
          compare: (candidate) => compare(copied[0], candidate),
          close,
        }));
        return { supervisorInheritable: (entry.attributes & 2) !== 0, descendants: observations };
      } finally { close(copied[0]); }
    },
  };
  return api;
}
