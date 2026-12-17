import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adoptMxcApprovedReadHold, holdMxcApprovedReadChild, type MxcApprovedReadHold } from "../mxc-supervisor-approved-child.js";
import { windowsDirectoryReadBootIdentifier } from "../windows-directory-read-supervisor.js";
import { holdPluginDirectoryReadRoot } from "../windows-plugin-directory-read-hold.js";

describe.runIf(process.platform === "win32")("approved read directory holds on NTFS", () => {
  let root: string;
  let leaf: string;
  let adopt: (observeLeaf?: (handle: bigint) => void) => MxcApprovedReadHold;
  let deleteFile: (path: string) => number;
  let removeDirectory: (path: string) => number;
  let lastError: () => number;
  let openFile: (path: string, access: number, share: number, security: null, disposition: number, flags: number, template: null) => number | bigint;
  let closeFile: (handle: number | bigint) => number;
  let fileInfo: (handle: number | bigint, kind: number, info: Buffer, length: number) => number;
  let renameFile: (handle: number | bigint, kind: number, info: Buffer, length: number) => number;
  let pointerSize: number;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-approved-read-hold-")));
    leaf = join(root, "approved");
    mkdirSync(leaf);
    const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const volume = kernel.func("int __stdcall GetVolumeInformationW(str16, void *, uint32_t, void *, void *, void *, void *, uint32_t)");
    const filesystem = Buffer.alloc(64);
    expect(volume(parse(root).root, null, 0, null, null, null, filesystem, filesystem.length / 2)).toBe(1);
    expect(filesystem.toString("utf16le").split("\0")[0]).toBe("NTFS");
    deleteFile = kernel.func("int __stdcall DeleteFileW(str16)");
    removeDirectory = kernel.func("int __stdcall RemoveDirectoryW(str16)");
    lastError = kernel.func("uint32_t __stdcall GetLastError()");
    openFile = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
    closeFile = kernel.func("int __stdcall CloseHandle(intptr_t)");
    fileInfo = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
    renameFile = kernel.func("int __stdcall SetFileInformationByHandle(intptr_t, int, void *, uint32_t)");
    pointerSize = ffi.sizeof("intptr_t");
    adopt = observeLeaf => {
      const host = holdPluginDirectoryReadRoot(leaf);
      try {
        return adoptMxcApprovedReadHold(kernel, { ...host.source, canonicalPath: host.directory.canonicalPath }, handle => {
          observeLeaf?.(handle);
          return holdMxcApprovedReadChild(ffi, kernel, handle);
        });
      } finally {
        host.release();
      }
    };
  });

  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("admits an empty folder and keeps its leaf held until release", async () => {
    const approval = holdPluginDirectoryReadRoot(leaf);
    try {
      await approval.holdEligibleChild();
      approval.assertCurrent();
    } finally {
      approval.release();
    }
    const held = adopt();
    try {
      held.assertCurrent();
      const removed = removeDirectory(leaf);
      expect(removed ? 0 : lastError()).toBe(32); // ERROR_SHARING_VIOLATION
    } finally {
      held.release();
    }
    expect(removeDirectory(leaf)).toBe(1);
  });

  it("refuses a junction-only leaf and releases its handles", async () => {
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, join(leaf, "link"), "junction");
    expect(adopt).toThrow("plugin-read-root-unverified");
    const host = holdPluginDirectoryReadRoot(leaf);
    try {
      await expect(host.holdEligibleChild()).rejects.toThrow("plugin-read-root-unverified");
    } finally {
      host.release();
    }
    expect(removeDirectory(join(leaf, "link"))).toBe(1);
    expect(removeDirectory(leaf)).toBe(1);
  });

  it("matches the adopted leaf's NTFS volume serial and file ID to a fresh pathname open", () => {
    writeFileSync(join(leaf, "child"), "fixture");
    const observeLeaf = vi.fn<(handle: bigint) => void>();
    const held = adopt(observeLeaf);
    try {
      expect(observeLeaf).toHaveBeenCalledOnce();
      const [[adoptedLeaf]] = observeLeaf.mock.calls;
      const reopened = openFile(leaf, 0x80, 7, null, 3, 0x02200000, null);
      expect(reopened).toBeGreaterThan(0);
      try {
        const adoptedIdentity = Buffer.alloc(24);
        const reopenedIdentity = Buffer.alloc(24);
        expect(fileInfo(adoptedLeaf, 18, adoptedIdentity, adoptedIdentity.length)).toBe(1);
        expect(fileInfo(reopened, 18, reopenedIdentity, reopenedIdentity.length)).toBe(1);
        expect(reopenedIdentity).toEqual(adoptedIdentity);
        held.assertCurrent();
      } finally {
        closeFile(reopened);
      }
    } finally {
      held.release();
    }
  });

  it("reports an existing child that cannot be opened as unverified", () => {
    const child = join(leaf, "child");
    writeFileSync(child, "fixture");
    const exclusive = openFile(child, 0x80000000, 0, null, 3, 0, null); // GENERIC_READ, no sharing
    expect(exclusive).toBeGreaterThan(0);
    try {
      expect(adopt).toThrow("plugin-read-root-unverified");
    } finally {
      closeFile(exclusive);
    }
    const held = adopt();
    held.release();
  });

  it("retains the eligible child through approval until release", async () => {
    const child = join(leaf, "child");
    writeFileSync(child, "fixture");
    const approval = holdPluginDirectoryReadRoot(leaf);
    try {
      await approval.holdEligibleChild();
      const deleted = deleteFile(child);
      expect(deleted ? 0 : lastError()).toBe(32); // ERROR_SHARING_VIOLATION
    } finally {
      approval.release();
    }
    expect(deleteFile(child)).toBe(1);
  });

  it.each([
    { mode: "FileRenameInfo", kind: 3, flags: 1, error: 5 },
    { mode: "FileRenameInfoEx", kind: 22, flags: 1, error: 5 },
    { mode: "FileRenameInfoEx with POSIX semantics", kind: 22, flags: 3, error: 32 },
  ])("blocks replacement of a held child with $mode until release", ({ kind, flags, error }) => {
    const child = join(leaf, "child");
    const replacement = join(root, "replacement");
    writeFileSync(child, "held entry");
    writeFileSync(replacement, "replacement entry");
    const source = openFile(replacement, 0x10000, 7, null, 3, 0, null); // DELETE, all sharing
    expect(source).toBeGreaterThan(0);
    try {
      const name = Buffer.from(child, "utf16le");
      const lengthOffset = 2 * pointerSize;
      const nameOffset = lengthOffset + 4;
      const info = Buffer.alloc(nameOffset + name.length + 2);
      // FILE_RENAME_INFO with a null RootDirectory and an absolute destination name.
      info.writeUInt32LE(flags, 0); // REPLACE_IF_EXISTS, optionally POSIX_SEMANTICS
      info.writeUInt32LE(name.length, lengthOffset);
      name.copy(info, nameOffset);
      const held = adopt();
      try {
        const renamed = renameFile(source, kind, info, info.length);
        const refusal = renamed ? 0 : lastError();
        expect(renamed).toBe(0);
        expect(refusal).toBe(error);
        expect(existsSync(replacement)).toBe(true);
        expect(readFileSync(child, "utf8")).toBe("held entry");
      } finally {
        held.release();
      }
      expect(renameFile(source, kind, info, info.length)).toBe(1);
      expect(existsSync(replacement)).toBe(false);
      expect(readFileSync(child, "utf8")).toBe("replacement entry");
    } finally {
      closeFile(source);
    }
  });

  it.each(["file", "directory"] as const)("blocks deleting the held %s until release", kind => {
    const child = join(leaf, "child");
    if (kind === "file") writeFileSync(child, "fixture");
    else mkdirSync(child);
    const remove = kind === "file" ? deleteFile : removeDirectory;
    const held = adopt();
    try {
      const removed = remove(child);
      const error = removed ? 0 : lastError();
      expect(error).toBe(32); // ERROR_SHARING_VIOLATION
    } finally {
      held.release();
    }
    expect(remove(child)).toBe(1);
  });
});

it.runIf(process.platform === "win32")("reads the native boot identifier independently of the wall clock", () => {
  const identifier = windowsDirectoryReadBootIdentifier();
  expect(identifier).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
  try {
    expect(windowsDirectoryReadBootIdentifier()).toBe(identifier);
  } finally {
    clock.mockRestore();
  }
});
