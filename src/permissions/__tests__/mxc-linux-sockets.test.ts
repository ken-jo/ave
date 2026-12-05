import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _runLinuxCanaryForTest } from "../mxc-linux.js";
import { createLinuxPrivateSockets, LinuxPrivateSocketError, linuxPrivateSocketRoots } from "../mxc-runtime-root.js";

const paths = vi.hoisted(() => ({ base: "", foreign: "", untrustedBase: false }));

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: Object.assign(fs.realpathSync.bind(undefined), {
      native: (path: string) => path === "/tmp" ? paths.base : fs.realpathSync.native(path),
    }),
    lstatSync: (path: string, options?: Parameters<typeof fs.lstatSync>[1]) => {
      const entry = fs.lstatSync(path, options);
      if (entry === undefined || typeof entry.uid === "bigint" || typeof entry.mode === "bigint") return entry;
      if (path === paths.base && paths.untrustedBase) return Object.assign(entry, { uid: 0, mode: entry.mode | 0o022 });
      if (path === paths.base || paths.base.startsWith(path === "/" ? path : `${path}/`)) return Object.assign(entry, { uid: 0 });
      if (path === paths.foreign) return Object.assign(entry, { uid: entry.uid + 1 });
      return entry;
    },
  };
});

describe.runIf(process.platform !== "win32")("Linux private socket placement", () => {
  let temp: string;
  let preferred: string;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "ave-sockets-"));
    paths.base = temp;
    paths.foreign = "";
    paths.untrustedBase = false;
    preferred = join(temp, `ave-holder-sockets-${process.geteuid?.()}`);
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  async function expectShellSocketRefusal() {
    const runtime = join(temp, "runtime");
    mkdirSync(runtime);
    await expect(_runLinuxCanaryForTest(runtime, {
      launcher: "/fixture/launcher", helper: "/bin/sh", env: {},
    })).resolves.toEqual({ state: "shell-socket-unavailable" });
    expect(readdirSync(runtime)).toEqual([]);
  }

  it.each(["foreign directory", "file", "symlink"])("recovers from a squat by a %s under the verified base", (entry) => {
    if (entry === "file") writeFileSync(preferred, "squat");
    else if (entry === "symlink") symlinkSync(temp, preferred);
    else {
      mkdirSync(preferred, { mode: 0o700 });
      paths.foreign = preferred;
    }
    const original = lstatSync(preferred);
    const first = createLinuxPrivateSockets();
    const second = createLinuxPrivateSockets();
    try {
      const parent = dirname(dirname(first.probePath));
      expect(dirname(parent)).toBe(temp);
      expect(parent).not.toBe(preferred);
      expect(linuxPrivateSocketRoots()).toEqual([parent]);
      expect(dirname(dirname(second.probePath))).toBe(parent);
      expect(first.probePath).not.toBe(second.probePath);
      const held = lstatSync(parent);
      expect(held.isDirectory()).toBe(true);
      expect(held.uid).toBe(process.geteuid?.());
      expect(held.mode & 0o777).toBe(0o700);
      expect(lstatSync(preferred)).toMatchObject({ ino: original.ino, mode: original.mode, uid: original.uid });
    } finally {
      first.remove();
      second.remove();
    }
  });

  it("refuses an account-owned directory open to other accounts", () => {
    mkdirSync(preferred);
    chmodSync(preferred, 0o755);
    expect(() => createLinuxPrivateSockets()).toThrow(LinuxPrivateSocketError);
  });

  it("refuses an untrusted system temporary base before allocating a directory", async () => {
    paths.untrustedBase = true;
    expect(() => createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      message: "The system temporary directory could not be verified",
      cause: expect.objectContaining({ message: expect.stringContaining("not held by this account or the system") }),
    }));
    expect(readdirSync(temp)).toEqual([]);
    await expectShellSocketRefusal();
    expect(readdirSync(temp)).toEqual(["runtime"]);
  });

  it("refuses a socket pathname that exceeds the byte budget", async () => {
    paths.base = join(temp, "é".repeat(65));
    mkdirSync(paths.base, { mode: 0o700 });
    expect(() => createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ message: expect.stringContaining("address limit") }),
    }));
    await expectShellSocketRefusal();
    expect(readdirSync(join(paths.base, `ave-holder-sockets-${process.geteuid?.()}`))).toEqual([]);
  });
});
