import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdMxcApprovedReadChild } from "../mxc-supervisor-approved-child.js";
import { adoptMxcApprovedReadHold, type MxcApprovedReadHold } from "../mxc-supervisor-cwd-hold.js";
import { windowsDirectoryReadBootIdentifier } from "../windows-directory-read-supervisor.js";
import { holdPluginDirectoryReadRoot } from "../windows-plugin-directory-read-hold.js";

describe.runIf(process.platform === "win32")("approved read directory holds on NTFS", () => {
  let root: string;
  let leaf: string;
  let adopt: () => MxcApprovedReadHold;
  let deleteFile: (path: string) => number;
  let removeDirectory: (path: string) => number;
  let lastError: () => number;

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
    adopt = () => {
      const host = holdPluginDirectoryReadRoot(leaf);
      try {
        return adoptMxcApprovedReadHold(kernel, host.source, handle => holdMxcApprovedReadChild(ffi, kernel, handle));
      } finally {
        host.release();
      }
    };
  });

  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it.each(["empty", "junction-only"] as const)("refuses a %s leaf and releases its handles", scenario => {
    if (scenario === "junction-only") {
      const target = join(root, "target");
      mkdirSync(target);
      symlinkSync(target, join(leaf, "link"), "junction");
    }
    expect(adopt).toThrow("plugin-read-root-empty");
    if (scenario === "junction-only") expect(removeDirectory(join(leaf, "link"))).toBe(1);
    expect(removeDirectory(leaf)).toBe(1);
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
