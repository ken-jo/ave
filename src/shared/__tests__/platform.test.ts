// Platform facts match the inline expressions and owners they replace, for every OS on every host.
import { afterEach, describe, expect, it } from "vitest";
import { posix, win32 } from "node:path";
import { foldPath } from "../windows-path-containment.js";
import { hostPlatform, platformFor } from "../platform.js";

const OSES = ["win32", "darwin", "linux"] as const;
const PATHS = ["C:\\Users\\Alice\\", "c:/users/alice/./x", "C:", "\\\\?\\C:\\Work", "relative\\Dir", "/home/alice/Proj", ""];
const MODES = [0o100755, 0o100700, 0o100600, 0o100644, 0o040500, 0o040777, 0o104700, 0];
const PROC_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

afterEach(() => {
  Object.defineProperty(process, "platform", PROC_PLATFORM);
});

describe.each(OSES)("platformFor(%s)", (os) => {
  const facts = platformFor(os);
  const isWin = os === "win32";

  it("matches the replaced ternaries", () => {
    expect(facts.os).toBe(os);
    expect(facts.paths).toBe(isWin ? win32 : posix);
    expect(facts.nullDevice).toBe(isWin ? "NUL" : "/dev/null");
    expect(facts.searchPathSeparator).toBe(isWin ? ";" : ":");
    expect(facts.executableName("codex")).toBe(isWin ? "codex.exe" : "codex");
    expect(facts.spawn).toEqual({ detached: !isWin, killGroup: !isWin });
    for (const name of ["Path", "PATH", "comspec", "Mixed_Key"]) expect(facts.envKey(name)).toBe(isWin ? name.toUpperCase() : name);
    for (const flags of [0, 0o400000, 0o4000 | 0o400000]) expect(facts.posixOpenFlags(flags)).toBe(isWin ? 0 : flags);
    expect(facts.posixOpenFlags(Number(undefined) | 0)).toBe(0);
  });

  it("delegates path keys to windows-path-containment on win32 only", () => {
    for (const path of PATHS) expect(facts.pathKey(path)).toBe(isWin ? foldPath(path) : path);
  });

  it("evaluates mode predicates exactly like the inline checks, for number and bigint", () => {
    for (const raw of MODES) {
      for (const mode of [raw, BigInt(raw)] as const) {
        const n = Number(mode);
        expect(facts.mode.lacks(mode, 0o077)).toBe(isWin || (n & 0o077) === 0);
        expect(facts.mode.is(mode, 0o777, 0o700)).toBe(isWin || (n & 0o777) === 0o700);
        expect(facts.mode.is(mode, 0o777, 0o600n)).toBe(isWin || (n & 0o777) === 0o600);
        expect(facts.mode.is(mode, 0o777, 0o500)).toBe(isWin || (n & 0o777) === 0o500);
        expect(facts.mode.is(mode, 0o7777, 0o700)).toBe(isWin || (n & 0o7777) === 0o700);
        expect(facts.mode.executable(mode)).toBe(!isWin && (n & 0o111) !== 0);
      }
    }
  });

  it("is cached per OS", () => {
    expect(platformFor(os)).toBe(facts);
  });
});

describe("hostPlatform", () => {
  it("follows process.platform on every access", () => {
    for (const os of OSES) {
      Object.defineProperty(process, "platform", { configurable: true, value: os });
      expect(hostPlatform.os).toBe(os);
      expect(hostPlatform.nullDevice).toBe(platformFor(os).nullDevice);
      expect(hostPlatform.envKey("Path")).toBe(platformFor(os).envKey("Path"));
    }
  });

  it("treats any non-win32 platform as POSIX", () => {
    expect(platformFor("freebsd").spawn).toEqual({ detached: true, killGroup: true });
    expect(platformFor("freebsd").paths).toBe(posix);
  });
});
