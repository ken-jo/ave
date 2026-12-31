import {
  chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync,
  renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { stagePosixText } from "../posix-staged-write.js";

// Observe real permissions at the instant group or other access could first be enabled.
const { beforeMode } = vi.hoisted(() => ({ beforeMode: vi.fn<(fd: number) => void>() }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fchmodSync: (fd: number, mode: number) => {
    beforeMode(fd);
    fs.fchmodSync(fd, mode);
  } };
});

const requireNative = createRequire(import.meta.url);
let root: string;
let target: string;
let temp: string;

async function replace() {
  return stagePosixText(target, temp, "new", () => {}, async (staged, verify) => {
    verify();
    renameSync(temp, target);
    return staged;
  });
}

describe.skipIf(process.platform === "win32")("atomic text file replacement", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-staged-text-"));
    target = join(root, "note");
    temp = join(root, "staged");
    writeFileSync(target, "old");
  });
  afterEach(async () => { beforeMode.mockReset(); await cleanupTmpDir(root); });

  it.each([0o400, 0o600, 0o640, 0o751, 0o7755])("retains ordinary permissions and ownership for mode %i", async mode => {
    chmodSync(target, mode);
    const previous = statSync(target, { bigint: true });
    const staged = await replace();
    const actual = statSync(target, { bigint: true });
    expect(actual.ino).toBe(staged.ino);
    expect(actual.ino).not.toBe(previous.ino);
    expect(actual.mode & 0o7777n).toBe(previous.mode & 0o777n);
    expect(actual.uid).toBe(previous.uid);
    expect(actual.gid).toBe(previous.gid);
    expect(readFileSync(target, "utf8")).toBe("new");
  });

  it("rechecks a queued write before touching any path", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const first = stagePosixText(target, temp, "first", () => {}, async (_staged, verify) => {
      started.resolve();
      await release.promise;
      verify();
      renameSync(temp, target);
    });
    await started.promise;
    let revoked = false;
    const second = stagePosixText(target, temp, "forbidden", () => {
      if (revoked) {
        expect(existsSync(temp)).toBe(false);
        throw new Error("revoked");
      }
    }, async () => { throw new Error("unexpected commit"); });
    revoked = true;
    release.resolve();
    await first;
    await expect(second).rejects.toThrow("revoked");
    expect(readFileSync(target, "utf8")).toBe("first");
  });

  it.each([2, 3, 4, 5, 6, 7])("rechecks authority at effect boundary %i", async boundary => {
    let checks = 0;
    await expect(stagePosixText(target, temp, "forbidden", () => {
      if (++checks !== boundary) return;
      if (boundary === 2) expect(existsSync(temp)).toBe(false);
      if (boundary === 3 || boundary === 4) expect(statSync(temp).size).toBe(0);
      throw new Error("revoked");
    }, async (_staged, verify) => {
      verify();
      verify();
    })).rejects.toThrow("revoked");
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  it("keeps staging private until all bytes have been written and rejects a same-size substitution", async () => {
    chmodSync(target, 0o666);
    let substituted = false;
    await expect(stagePosixText(target, temp, "new", () => {
      if (!existsSync(temp)) return;
      const info = statSync(temp);
      expect(info.mode & 0o077).toBe(0);
      if (info.size === 3) {
        writeFileSync(temp, "bad");
        substituted = true;
      }
    }, async () => { throw new Error("unexpected commit"); })).rejects.toThrow("Target identity changed");
    expect(substituted).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  it.runIf(process.platform === "darwin")("refuses inherited access before writing any text", async () => {
    const ffi = requireNative("koffi") as typeof import("koffi");
    const lib = ffi.load(null);
    const fromText = lib.func("void *acl_from_text(const char *)");
    const setAcl = lib.func("int acl_set_fd_np(int, void *, int)");
    const free = lib.func("int acl_free(void *)");
    let attached = false;
    await expect(stagePosixText(target, temp, "new", () => {
      if (!existsSync(temp) || attached) return;
      expect(statSync(temp).size).toBe(0);
      const fd = openSync(temp, constants.O_RDWR);
      try {
        const acl = fromText("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:everyone:12:allow:read\n");
        expect(acl).not.toBeNull();
        try { expect(setAcl(fd, acl, 0x100)).toBe(0); } finally { free(acl); }
        attached = true;
      } finally { closeSync(fd); }
    }, async () => { throw new Error("unexpected commit"); })).rejects.toThrow("inherited access");
    expect(attached).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  it("refuses a linked source and leaves its referent intact", async () => {
    const link = join(root, "link");
    symlinkSync(target, link);
    await expect(stagePosixText(link, temp, "unwanted", () => {}, async () => {})).rejects.toThrow(/identity changed/);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  it.each(["target", "mode", "staging", "error"])("rechecks on every attempt and cleans only the writer after %s changes", async change => {
    await expect(stagePosixText(target, temp, "new", () => {}, async (_staged, verify) => {
      verify();
      if (change === "error") throw new Error("rename failed");
      if (change === "mode") chmodSync(target, 0o400);
      else {
        const entry = change === "target" ? target : temp;
        unlinkSync(entry);
        writeFileSync(entry, "someone else");
      }
      verify();
    })).rejects.toThrow(change === "error" ? "rename failed" : "Target identity changed");
    expect(readFileSync(target, "utf8")).toBe(change === "target" ? "someone else" : "old");
    if (change === "staging") expect(readFileSync(temp, "utf8")).toBe("someone else");
    else expect(existsSync(temp)).toBe(false);
  });

  it("rejects a new extended attribute on the writer before commit", async () => {
    const ffi = requireNative("koffi") as typeof import("koffi");
    const mac = process.platform === "darwin";
    const set = ffi.load(null).func(mac
      ? "int fsetxattr(int, const char *, const void *, size_t, uint32_t, int)"
      : "int fsetxattr(int, const char *, const void *, size_t, int)");
    let staged = false;
    await expect(stagePosixText(target, temp, "new", () => {
      if (!existsSync(temp)) return;
      if (!staged) { staged = true; return; }
      const fd = openSync(temp, constants.O_RDWR);
      try {
        expect(set(fd, "user.ave-unexpected", Buffer.from("x"), 1, ...(mac ? [0, 0] : [0]))).toBe(0);
      } finally { closeSync(fd); }
    }, async () => { throw new Error("unexpected commit"); })).rejects.toThrow("Unexpected file metadata.");
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  it.runIf(process.platform === "darwin")("keeps explicit access rules and binary extended attributes", async () => {
    const ffi = requireNative("koffi") as typeof import("koffi");
    const lib = ffi.load(null);
    const set = lib.func("int fsetxattr(int, const char *, const void *, size_t, uint32_t, int)");
    const get = lib.func("intptr_t fgetxattr(int, const char *, void *, size_t, uint32_t, int)");
    const fromText = lib.func("void *acl_from_text(const char *)");
    const setAcl = lib.func("int acl_set_fd_np(int, void *, int)");
    const getAcl = lib.func("void *acl_get_fd_np(int, int)");
    const free = lib.func("int acl_free(void *)");
    const value = Buffer.from([0, 255, 4, 0]);
    const name = "com.ave.staged-test";
    const fd = openSync(target, constants.O_RDWR);
    try {
      expect(set(fd, name, value, value.length, 0, 0)).toBe(0);
      const acl = fromText("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:everyone:12:deny:execute\n");
      expect(acl).not.toBeNull();
      try { expect(setAcl(fd, acl, 0x100)).toBe(0); } finally { free(acl); }
    } finally { closeSync(fd); }
    beforeMode.mockImplementationOnce(staged => {
      const present = getAcl(staged, 0x100);
      expect(present).not.toBeNull();
      free(present);
    });
    await replace();
    expect(beforeMode).toHaveBeenCalledOnce();
    const current = openSync(target, constants.O_RDONLY);
    try {
      const bytes = Buffer.alloc(value.length);
      expect(get(current, name, bytes, bytes.length, 0, 0)).toBe(bytes.length);
      expect(bytes).toEqual(value);
      const acl = getAcl(current, 0x100);
      expect(acl).not.toBeNull();
      free(acl);
    } finally { closeSync(current); }
  });

  it.runIf(process.platform === "linux")("keeps user attributes and the file access mask", async () => {
    const ffi = requireNative("koffi") as typeof import("koffi");
    const lib = ffi.load(null);
    const set = lib.func("int fsetxattr(int, const char *, const void *, size_t, int)");
    const get = lib.func("intptr_t fgetxattr(int, const char *, void *, size_t)");
    const attributes = new Map([
      ["user.ave-test", Buffer.from([0, 255, 4, 0])],
      // POSIX ACL version 2. Owner rw, a named user r, group none, mask r, other none.
      ["system.posix_acl_access", Buffer.from("0200000001000600ffffffff02000400feff000004000000ffffffff10000400ffffffff20000000ffffffff", "hex")],
    ]);
    const fd = openSync(target, constants.O_RDWR);
    try {
      for (const [name, value] of attributes) expect(set(fd, name, value, value.length, 0)).toBe(0);
    } finally { closeSync(fd); }
    beforeMode.mockImplementationOnce(staged => {
      const acl = "system.posix_acl_access";
      const bytes = Buffer.alloc(128);
      const size = get(staged, acl, bytes, bytes.length);
      expect(bytes.subarray(0, size)).toEqual(attributes.get(acl));
    });
    await replace();
    expect(beforeMode).toHaveBeenCalledOnce();
    const current = openSync(target, constants.O_RDONLY);
    try {
      for (const [name, value] of attributes) {
        const bytes = Buffer.alloc(value.length);
        expect(get(current, name, bytes, bytes.length)).toBe(bytes.length);
        expect(bytes).toEqual(value);
      }
    } finally { closeSync(current); }
  });
});
