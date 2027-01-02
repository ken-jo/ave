// Host guards and sandbox floors project one sensitive-path table; no secret may be readable through either. Saved history deliberately permits builtin reads only. Put the test target inside allowed scope so directory policy cannot hide a missing hard deny.
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";

import { configureHostResources } from "../../main/host-resources.js";
import { assertReadableFilePath } from "../../tools/file-read-core.js";
import { aveHomeReadBoundaryCovering, getDefaultSensitiveReadDenyPaths, getProtectedReadDenyFloor, holderReadBoundaries } from "../os-sandbox.js";
import { rankPosixContainerRows } from "../mxc-posix.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow } from "../policy-model.js";
import {
  SENSITIVE_PATH_ENTRIES,
  canonicalizePathForMatch,
  caseFoldForMatch,
  createPermissionPathEvidence,
  createSensitivePathMatcher,
  isSensitiveContent,
  isSensitivePath,
  sensitiveEntryOnSandboxFloor,
  type SensitiveEntry,
} from "../sensitive-paths.js";

// The Windows read boundary pins the Ave home entries through the native helper.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

const FAKE_AVE_HOME = join(tmpdir(), "ave-projection-test-home", ".ave");
const HOME = withTemporaryPolicyHome();
const CWD = join(tmpdir(), "ave-projection-test-cwd");

function anchorRoot(anchor: SensitiveEntry["anchor"]): string {
  switch (anchor) {
    case "ave-home":
      return FAKE_AVE_HOME;
    case "home":
      return HOME;
    case "root":
      return "/";
  }
}

function entryPath(entry: SensitiveEntry): string {
  if (entry.anchor === "root") return "/" + entry.segments.join("/");
  return join(anchorRoot(entry.anchor), ...entry.segments);
}

// The REAL host-tool read guard. `allowedRoot` is granted at Layer 1 so a `sensitive-path` verdict can only come from Layer 0 — otherwise a missing blocklist row would hide behind a generic `path-not-allowed`.
function hostDeniesAsSensitive(absPath: string, allowedRoot: string): boolean {
  const result = assertReadableFilePath(absPath, CWD, [allowedRoot]);
  return result.ok === false && result.error === "sensitive-path";
}

// Building the floor does real filesystem work, so a loop builds it once instead of once per row.
function sandboxFloor(): (absPath: string) => boolean {
  const foldedDenies = getDefaultSensitiveReadDenyPaths().map((denied) =>
    caseFoldForMatch(denied).replace(/\\/g, "/").replace(/\/$/, ""),
  );
  return (absPath) => {
    const folded = caseFoldForMatch(absPath).replace(/\\/g, "/");
    return foldedDenies.some((foldedDeny) => folded === foldedDeny || folded.startsWith(foldedDeny + "/"));
  };
}

function sandboxDenies(absPath: string): boolean {
  return sandboxFloor()(absPath);
}

describe("sensitive paths — one table, two projections", () => {
  let prevAveHome: string | undefined;

  beforeEach(() => {
    prevAveHome = process.env.AVE_HOME;
    process.env.AVE_HOME = FAKE_AVE_HOME;
  });
  afterEach(() => {
    if (prevAveHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = prevAveHome;
  });

  it("projects each table row's read policy to both surfaces", () => {
    const floorDenies = sandboxFloor();
    for (const entry of SENSITIVE_PATH_ENTRIES) {
      const base = entryPath(entry);
      const target = entry.kind === "dir" ? base + "/probe-child" : base;
      const allowedRoot =
        entry.anchor === "root" ? "/" + entry.segments[0] : anchorRoot(entry.anchor);
      expect(
        hostDeniesAsSensitive(target, allowedRoot),
        `host guard must hard-block ${target}`,
      ).toBe(entry.access !== "read-only");
      // The macOS floor leaves out rows only another OS creates; every other floor protects every row.
      expect(floorDenies(target), `shared sandbox floor must protect ${target}`).toBe(sensitiveEntryOnSandboxFloor(entry));
    }
  });

  it("rejects an empty-segment row, which would project to `**/` and bare $HOME", () => {
    for (const entry of SENSITIVE_PATH_ENTRIES) {
      expect(entry.segments.length, `${entry.anchor}: ${entry.why}`).toBeGreaterThan(0);
    }
  });

  it.each([
    ["path", (path: string) => isSensitivePath(path, "read") !== null],
    ["buffer", (path: string) => isSensitiveContent(path, Buffer.from("saved-history-fixture")) !== null],
    ["compiled", (path: string) => createSensitivePathMatcher("read")(path) !== null],
    ["evidence", (path: string) => createPermissionPathEvidence(CWD)({ lexical: path, canonical: caseFoldForMatch(canonicalizePathForMatch(path)), effect: "read" }).secret !== null],
    ["host", (path: string, home: string) => hostDeniesAsSensitive(path, home)],
  ] as const)("keeps mixed-case configured session reads scoped in the %s projection", (_name, denies) => {
    const home = join(tmpdir(), "MixedCase-Profile", ".ave");
    process.env.AVE_HOME = home;
    const sessions = join(home, "sessions");
    expect(denies(join(sessions, "conversation.jsonl"), home)).toBe(false);
    expect(denies(join(sessions, "copy", ".ave", "sessions", "conversation.jsonl"), home)).toBe(true);
    expect(denies(join(sessions, ".env"), home)).toBe(true);
    expect(isSensitivePath(join(sessions, "conversation.jsonl"), "write")).not.toBeNull();
  });

  it.skipIf(process.platform === "win32").each(["seatbelt", "bubblewrap"] as const)("opens the folder of the person's hooks for reading only to a start that pierces it, under %s", (backend) => {
    const home = canonicalizePathForMatch(FAKE_AVE_HOME), hooks = join(home, "hooks"), certs = join(home, "certs");
    process.env.AVE_HOME = home;
    const grantsFor = (pierces: readonly string[]) => rankPosixContainerRows(buildPolicyModel({
      floors: [...holderReadBoundaries(pierces).map((path) => policyFloorRow(path, "denied", "read-boundary", false)),
        ...getProtectedReadDenyFloor().map((path) => policyFloorRow(path, "denied", "secrets", false)),
        policyFloorRow(hooks, "ro", "protected-name", false)],
      launchGrants: [policyGrantRow("/project", "rw", "launch-grant", true), policyGrantRow(hooks, "ro", "launch-grant", true),
        ...pierces.map((path) => policyGrantRow(path, "ro", "floor-pierce", true))],
      userGrants: [], extensionManifests: [],
    }), backend, { home: HOME, foldsCase: false, children: () => [], exists: () => true, readable: () => true, canonical: (path) => path,
      directoryIdentity: () => ({ device: 1n, inode: 2n }) });
    const opened = grantsFor([hooks]);
    expect(opened.readonly).toContain(hooks);
    expect(opened.readwrite).toEqual(["/project"]);
    expect([home, join(home, "secrets"), certs].filter((path) => opened.readonly.includes(path))).toEqual([]);
    expect(grantsFor([]).readonly).not.toContain(hooks);
    // Another pierce opens no boundary row, as before.
    expect(holderReadBoundaries([certs])).toEqual(holderReadBoundaries([]));
  });

  // Content pins, independent of the table The loop above stays green when a row is DELETED (both projections shrink together). These name the path, so a deletion reds a specific case.

  it.each([
    ["routine", join(FAKE_AVE_HOME, "routine", "session-1.jsonl")],
    ["auth partitions", join(FAKE_AVE_HOME, "plugins", "auth-partitions.json")],
    ["secrets", join(FAKE_AVE_HOME, "secrets", "k.key")],
    ["audit", join(FAKE_AVE_HOME, "audit", "today.jsonl")],
    ["audit log", join(FAKE_AVE_HOME, "audit.log")],
    ["settings", join(FAKE_AVE_HOME, "settings.json")],
    ["permissions", join(FAKE_AVE_HOME, "permissions", "cache.json")],
    ["permissions file", join(FAKE_AVE_HOME, "permissions.json")],
    ["policy", join(FAKE_AVE_HOME, "policy.json")],
    ["certs", join(FAKE_AVE_HOME, "certs", "ca.pem")],
    ["keys", join(FAKE_AVE_HOME, "keys", "sign.key")],
    ["the person's hooks", join(FAKE_AVE_HOME, "hooks", "pre-tool.sh")],
    ["legacy secrets file", join(FAKE_AVE_HOME, "ave-secrets.json")],
    ["MCP servers", join(FAKE_AVE_HOME, "mcp", "servers.json")],
    ["MCP governance", join(FAKE_AVE_HOME, "governance", "mcp-policy.json")],
    ["marketplace state", join(FAKE_AVE_HOME, "marketplaces", "src", "state.json")],
    ["extension registry", join(FAKE_AVE_HOME, "plugins", "registry.json")],
    ["user skill", join(FAKE_AVE_HOME, "skills", "probe", "SKILL.md")],
    ["user agent", join(FAKE_AVE_HOME, "agents", "probe.md")],
    ["user command", join(FAKE_AVE_HOME, "commands", "probe.md")],
    ["global instructions", join(FAKE_AVE_HOME, "AGENTS.md")],
    ["custom instructions", join(FAKE_AVE_HOME, "agents.custom.md")],
    ["user preferences", join(FAKE_AVE_HOME, "user-preferences.md")],
    ["memory index", join(FAKE_AVE_HOME, "memories", "MEMORY.md")],
    ["trust manifest", join(FAKE_AVE_HOME, "config", ".ave-trust-manifest.json")],
  ])("%s is secret to the host guard and to the sandbox floor", (_label, target) => {
    expect(hostDeniesAsSensitive(target, FAKE_AVE_HOME)).toBe(true);
    expect(sandboxDenies(target)).toBe(true);
  });

  // The disagreement set, pinned independently of the table Deleting the corresponding row must red these even if the loop above is still self-consistent.

  describe("paths the OS sandbox denied but the host guard let through", () => {
    it.each([
      ["git credential store", join(HOME, ".git-credentials")],
      ["git global config", join(HOME, ".gitconfig")],
      ["GitHub CLI token", join(HOME, ".config", "gh", "hosts.yml")],
      ["git credential config", join(HOME, ".config", "git", "credentials")],
      ["AWS SSO token cache", join(HOME, ".aws", "sso", "cache", "abc.json")],
    ])("%s is now secret to the host guard too", (_label, target) => {
      expect(hostDeniesAsSensitive(target, HOME)).toBe(true);
      expect(sandboxDenies(target)).toBe(true);
    });

    it("denies the default Electron userData dir on both surfaces", () => {
      // Not a table row (the exact dir is runtime-only), so this pins the two hand-written projections against each other on the default layout. Win32 directory rows carry a trailing separator.
      const target = getDefaultSensitiveReadDenyPaths().map((p) => p.replace(/[\\/]$/, "")).find((p) =>
        p.endsWith("Ave"),
      );
      expect(target, "sandbox floor must carry an Electron userData dir").toBeTruthy();
      expect(
        hostDeniesAsSensitive(join(target as string, "Partitions", "p", "Cookies"), HOME),
      ).toBe(true);
    });
  });

  describe("paths the host guard denied but the OS sandbox let through", () => {
    it.each([
      ["shadow", "/etc/shadow"],
      ["sudoers", "/etc/sudoers"],
      ["passwd backup", "/etc/passwd-"],
    ])("%s is now denied on the sandbox floor too", (_label, target) => {
      expect(hostDeniesAsSensitive(target, "/etc")).toBe(true);
      expect(sandboxDenies(target)).toBe(true);
    });

    it.each([
      ["python history", join(HOME, ".python_history")],
      ["psql history", join(HOME, ".psql_history")],
      ["viminfo", join(HOME, ".viminfo")],
    ])("%s is now denied on the sandbox floor too", (_label, target) => {
      expect(hostDeniesAsSensitive(target, HOME)).toBe(true);
      expect(sandboxDenies(target)).toBe(true);
    });
  });

  // Documented one-sided entries stay one-sided, on purpose

  it("keeps glob-only patterns host-guard-only (bwrap/seatbelt cannot glob)", () => {
    const globOnly = [
      join(CWD, ".env"),
      join(CWD, ".env.production"),
      join(CWD, "id_rsa"),
    ];
    for (const target of globOnly) {
      expect(
        isSensitivePath(caseFoldForMatch(canonicalizePathForMatch(target))),
        `host guard must deny ${target}`,
      ).not.toBeNull();
      expect(sandboxDenies(target), `sandbox floor deliberately skips ${target}`).toBe(
        false,
      );
    }
  });

  // Parity with main: main's builtin shell denies the whole real HOME, which kept these unreadable; without it each store is a floor row on both surfaces.
  it.each([
    ["Library", "Keychains", "login.keychain-db"],
    ["Library", "Cookies", "Cookies.binarycookies"],
    ["Library", "Application Support", "Google", "Chrome", "Default", "Cookies"],
    ["Library", "Application Support", "Firefox", "Profiles", "abc.default", "key4.db"],
    [".mozilla", "firefox", "abc.default-release", "logins.json"],
    [".config", "google-chrome", "Default", "Login Data"],
    [".local", "share", "keyrings", "login.keyring"],
    [".password-store", "email.gpg"],
    [".config", "op", "config"],
    ["AppData", "Local", "Google", "Chrome", "User Data", "Default", "Network", "Cookies"],
    ["AppData", "Roaming", "Mozilla", "Firefox", "Profiles", "abc.default", "logins.json"],
  ])("denies the credential store ~/%s/... on both surfaces", (...segments) => {
    const target = join(HOME, ...segments);
    expect(hostDeniesAsSensitive(target, HOME)).toBe(true);
    // A Windows profile location is off the macOS floor only; the host guard above still denies it there.
    expect(sandboxDenies(target)).toBe(!(process.platform === "darwin" && segments[0] === "AppData"));
  });

  it("keeps ordinary home files readable on both surfaces", () => {
    for (const benign of [
      join(HOME, "projects", "x", "README.md"),
      join(HOME, ".config", "nvim", "init.lua"),
      join(HOME, ".local", "share", "fonts", "a.ttf"),
      join(HOME, "Library", "Application Support", "Code", "User", "settings.json"),
    ]) {
      expect(hostDeniesAsSensitive(benign, HOME)).toBe(false);
      expect(sandboxDenies(benign)).toBe(false);
    }
  });

  it("still allows a non-secret path on the host, and lets a sandbox wrap re-open it", () => {
    const benign = join(FAKE_AVE_HOME, "plugins", "hello-world", "README.md");
    expect(hostDeniesAsSensitive(benign, FAKE_AVE_HOME)).toBe(false);
    // The sandbox denies the Ave home as one directory; a plugin's own directory is a re-allowed child.
    expect(sandboxDenies(benign)).toBe(true);
    expect(aveHomeReadBoundaryCovering(benign)).toBeUndefined();
  });
});
