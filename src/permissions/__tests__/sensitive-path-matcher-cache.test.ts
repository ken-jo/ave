import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import {
  canonicalizePathForMatch,
  createAdmissionDeniedPathMatcher,
  createSensitivePathMatcher,
  isAdmissionDeniedPath,
  isSensitivePath,
} from "../sensitive-paths.js";
import { localFs, withLocalityDecision, withSharedLookups } from "../../shared/local-path-io.js";

withSourceHostResources();

let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-sensitive-cache-")));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, body = "x"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

const linkFolder = (target: string, at: string): void => { symlinkSync(target, at, "junction"); };

// A relocated Ave home has no literal `.ave` segment, so only the resolved application rows protect it.
function relocatedHome(): string {
  const home = join(root, "profile");
  mkdirSync(home, { recursive: true });
  vi.stubEnv("AVE_HOME", home);
  return home;
}

// The uncached reference: a caller-supplied canonicalizer never shares the Ave home index.
const fresh = (path: string): string => canonicalizePathForMatch(path);
const reference = {
  sensitive: (path: string, effect: "read" | "write") => createSensitivePathMatcher(effect, undefined, fresh)(path),
  admission: (path: string, effect: "read" | "write") => createAdmissionDeniedPathMatcher(effect, undefined, fresh)(path),
};

function expectSameVerdicts(paths: readonly string[]): void {
  for (const effect of ["read", "write"] as const) {
    for (const path of paths) {
      expect({ path, effect, verdict: isSensitivePath(path, effect) }).toEqual({ path, effect, verdict: reference.sensitive(path, effect) });
      expect({ path, effect, verdict: isAdmissionDeniedPath(path, effect) }).toEqual({ path, effect, verdict: reference.admission(path, effect) });
    }
  }
}

describe("shared Ave home index for sensitive checks", () => {
  it("resolves the protected Ave home rows once, not on every check", () => {
    const home = relocatedHome();
    const file = put(join(root, "project", "src", "index.ts"));
    mkdirSync(join(home, "secrets"), { recursive: true });
    expect(isSensitivePath(file, "read")).toBeNull();
    const realpaths = vi.spyOn(localFs, "realpathNative");
    for (let check = 0; check < 5; check++) {
      expect(isSensitivePath(file, "read")).toBeNull();
      expect(isAdmissionDeniedPath(file, "read")).toBeNull();
    }
    // The live roots (session read root, runtime floor) are still resolved on each check; the Ave home's rows, one realpath
    // walk each (over a hundred calls for this pair of checks before), are not.
    expect(realpaths.mock.calls.length / 5).toBeLessThan(20);
  });

  it("gives the same verdicts as an uncached matcher across the sensitive-path cases", () => {
    const home = relocatedHome();
    vi.stubEnv("HOME", join(root, "user"));
    const user = join(root, "user");
    mkdirSync(join(home, "secrets"), { recursive: true });
    mkdirSync(join(home, "skills", "tool"), { recursive: true });
    mkdirSync(join(home, "mcp"), { recursive: true });
    put(join(home, "mcp", "servers.json"));
    put(join(home, "sessions", "one", "turns.jsonl"));
    put(join(user, ".ssh", "id_ed25519"));
    put(join(root, "project", ".env"));
    put(join(root, "project", "src", "a.ts"));
    const cases = [
      join(home, "secrets", "provider.json"),
      join(home, "secrets"),
      join(home, "skills", "tool", "SKILL.md"),
      join(home, "mcp", "servers.json"),
      join(home, "mcp", "servers.json.bak"),
      join(home, "mcp", "servers.json.tmp-1"),
      join(home, "keys", "not-yet-created.pem"),
      join(home, "terminal-state", "tab.json"),
      join(home, "sessions", "one", "turns.jsonl"),
      join(home, "permissions.json"),
      join(home, "AGENTS.md"),
      join(home, "notes.txt"),
      join(user, ".ssh", "id_ed25519"),
      join(user, ".aws", "credentials"),
      join(user, "Library", "Application Support", "Vendor", "Login Data"),
      join(root, "project", ".env"),
      join(root, "project", ".env.example"),
      join(root, "project", "src", "a.ts"),
      join(root, "elsewhere", ".ave", "secrets", "copy.json"),
    ];
    expectSameVerdicts(cases);
    // Repeat once the shared index is in place.
    expectSameVerdicts(cases);
  });

  it.skipIf(process.platform === "win32")("does not carry rows folded for one platform into a check under another", () => {
    const home = join(root, "Profile");
    mkdirSync(join(home, "Secrets"), { recursive: true });
    vi.stubEnv("AVE_HOME", home);
    const cases = [join(home, "secrets", "k"), join(home, "Secrets", "k"), join(home, "mcp", "Servers.json")];
    expectSameVerdicts(cases);
    const realPlatform = process.platform;
    const other: NodeJS.Platform = realPlatform === "darwin" ? "linux" : "darwin";
    Object.defineProperty(process, "platform", { value: other, configurable: true });
    try {
      expectSameVerdicts(cases);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
    expectSameVerdicts(cases);
  });

  it.each([
    ["a non-ASCII home", (base: string) => { const home = join(base, "프로필"); mkdirSync(home, { recursive: true }); return home; }],
    ["a row linked through a non-ASCII target", (base: string) => {
      const home = join(base, "profile");
      mkdirSync(join(base, "금고"), { recursive: true });
      mkdirSync(home, { recursive: true });
      linkFolder(join(base, "금고"), join(home, "secrets"));
      return home;
    }],
  ])("costs no more than an unshared check for %s", (_label, makeHome) => {
    const home = makeHome(root);
    vi.stubEnv("AVE_HOME", home);
    const file = put(join(root, "project", "a.ts"));
    const lookups = [vi.spyOn(localFs, "realpathNative"), vi.spyOn(localFs, "lstat"), vi.spyOn(localFs, "lstatBigint")];
    const count = (check: () => unknown): number => {
      check();
      for (const spy of lookups) spy.mockClear();
      check();
      return lookups.reduce((total, spy) => total + spy.mock.calls.length, 0);
    };
    const shared = count(() => expect(isSensitivePath(file, "read")).toBeNull());
    const unshared = count(() => expect(withLocalityDecision(() => reference.sensitive(file, "read"))).toBeNull());
    expect(shared).toBeLessThanOrEqual(unshared);
  });

  it("follows a protected row's link when it is retargeted", () => {
    const home = relocatedHome();
    const vaultA = join(root, "vault-a");
    const vaultB = join(root, "vault-b");
    put(join(vaultA, "token"));
    put(join(vaultB, "token"));
    linkFolder(vaultA, join(home, "secrets"));
    expect(isSensitivePath(join(vaultA, "token"), "read")).toBe("ave-home:secrets");
    expect(isSensitivePath(join(vaultB, "token"), "read")).toBeNull();

    unlinkSync(join(home, "secrets"));
    linkFolder(vaultB, join(home, "secrets"));
    expect(isSensitivePath(join(vaultB, "token"), "read")).toBe("ave-home:secrets");
    expect(isAdmissionDeniedPath(join(vaultB, "token"), "read")).toBe("ave-home:secrets");
    expect(isSensitivePath(join(vaultA, "token"), "read")).toBeNull();
    expectSameVerdicts([join(vaultA, "token"), join(vaultB, "token")]);
  });

  it("follows a link swapped in by rename over the protected row", () => {
    const home = relocatedHome();
    const vaultA = join(root, "vault-a");
    const vaultB = join(root, "vault-b");
    put(join(vaultA, "token"));
    put(join(vaultB, "token"));
    linkFolder(vaultA, join(home, "keys"));
    expect(isSensitivePath(join(vaultA, "token"), "read")).toBe("ave-home:keys");
    linkFolder(vaultB, join(home, "keys.next"));
    // Windows renames no folder link over another.
    if (process.platform === "win32") unlinkSync(join(home, "keys"));
    renameSync(join(home, "keys.next"), join(home, "keys"));
    expect(isSensitivePath(join(vaultB, "token"), "read")).toBe("ave-home:keys");
    expect(isSensitivePath(join(vaultA, "token"), "read")).toBeNull();
  });

  it("keeps no row that the decision had looked up before the row was swapped for a link", () => {
    const home = relocatedHome();
    const vault = join(root, "vault");
    put(join(vault, "token"));
    mkdirSync(join(home, "secrets"));
    withSharedLookups(() => {
      canonicalizePathForMatch(join(canonicalizePathForMatch(home), "secrets"));
      renameSync(join(home, "secrets"), join(root, "away"));
      linkFolder(vault, join(home, "secrets"));
      isSensitivePath(join(vault, "token"), "read");
    });
    expect(isSensitivePath(join(vault, "token"), "read")).toBe("ave-home:secrets");
  });

  it.runIf(process.platform === "win32")("follows a row's link by 8.3 name when the folder's long name changes", ({ skip }) => {
    const home = relocatedHome();
    const before = join(root, "vault folder one");
    const after = join(root, "vault folder two");
    put(join(before, "token"));
    const alias = join(root, "VAULTF~1");
    skip(!existsSync(alias), "This volume gives no 8.3 names");
    linkFolder(alias, join(home, "secrets"));
    expect(isSensitivePath(join(before, "token"), "read")).toBe("ave-home:secrets");
    renameSync(before, after);
    expect(existsSync(alias)).toBe(true);
    expect(isSensitivePath(join(after, "token"), "read")).toBe("ave-home:secrets");
  });

  it("picks up a protected row created after the index was built", () => {
    const home = relocatedHome();
    const outside = join(root, "outside");
    put(join(outside, "token"));
    expect(isSensitivePath(join(outside, "token"), "read")).toBeNull();
    linkFolder(outside, join(home, "secrets"));
    expect(isSensitivePath(join(outside, "token"), "read")).toBe("ave-home:secrets");
  });

  it("follows the Ave home itself when its link is retargeted", () => {
    const homeA = join(root, "home-a");
    const homeB = join(root, "home-b");
    mkdirSync(join(homeA, "secrets"), { recursive: true });
    mkdirSync(join(homeB, "secrets"), { recursive: true });
    const link = join(root, "home-link");
    linkFolder(homeA, link);
    vi.stubEnv("AVE_HOME", link);
    expect(isSensitivePath(join(homeA, "secrets", "k"), "read")).toBe("ave-home:secrets");
    expect(isSensitivePath(join(homeB, "secrets", "k"), "read")).toBeNull();
    unlinkSync(link);
    linkFolder(homeB, link);
    expect(isSensitivePath(join(homeB, "secrets", "k"), "read")).toBe("ave-home:secrets");
    expect(isSensitivePath(join(homeA, "secrets", "k"), "read")).toBeNull();
  });

  it("rebuilds when the configured Ave home changes", () => {
    const homeA = join(root, "home-a");
    const homeB = join(root, "home-b");
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    vi.stubEnv("AVE_HOME", homeA);
    expect(isSensitivePath(join(homeA, "secrets", "k"), "read")).toBe("ave-home:secrets");
    vi.stubEnv("AVE_HOME", homeB);
    expect(isSensitivePath(join(homeB, "secrets", "k"), "read")).toBe("ave-home:secrets");
    expect(isSensitivePath(join(homeA, "secrets", "k"), "read")).toBeNull();
  });

  it("keeps the shared rows across writes beside them, and resolves them again for a non-ASCII home", () => {
    const home = relocatedHome();
    const file = put(join(root, "project", "a.ts"));
    mkdirSync(join(home, "plugins"), { recursive: true });
    expect(isSensitivePath(file, "read")).toBeNull();
    put(join(home, "notes.txt"));
    put(join(home, "plugins", "unrelated.json"));
    const realpaths = vi.spyOn(localFs, "realpathNative");
    expect(isSensitivePath(file, "read")).toBeNull();
    expect(realpaths.mock.calls.length).toBeLessThan(10);

    const unicode = join(root, "프로필");
    mkdirSync(unicode, { recursive: true });
    vi.stubEnv("AVE_HOME", unicode);
    expect(isSensitivePath(join(unicode, "secrets", "k"), "read")).toBe("ave-home:secrets");
    realpaths.mockClear();
    expect(isSensitivePath(file, "read")).toBeNull();
    expect(realpaths.mock.calls.length).toBeGreaterThan(20);
  });
});
