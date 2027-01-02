vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));

import { foldersAbove } from "../closed-file-folders.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as filesystem from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, parse, resolve, sep } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBirthTimeProbe } from "../../lib/file-identity.js";
import { assertSandboxWritePolicySize, buildMandatorySandboxWritePolicy, buildSeatbeltSandboxWritePolicy, compactSandboxWriteDenies, findNonRepositoryWriteRoots, isGrantPathWithin, isSandboxGitMetadataEntry, closedGitContainerRows } from "../sandbox-write-policy.js";
import { buildSeatbeltShellRequest } from "../mxc-macos.js";
import { posixPolicyLookups, rankPosixContainerRows } from "../mxc-posix.js";
import { rankMxcRowsBySpelling } from "../mxc-windows.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow } from "../policy-model.js";
import { composeSeatbeltHolderLaunch } from "../seatbelt-holder-launch.js";
import { getLocale, setLocale, t } from "../../i18n/index.js";
import { PROTECTED_ROOT_ENTRIES } from "../sensitive-paths.js";
import { buildSandboxConfig, getDefaultSensitiveWriteDenyPaths } from "../os-sandbox.js";
import { permissionSettingsPath } from "../permission-settings-store.js";
import { egressGrantFilePath } from "../egress-grants.js";
import { userApprovalFilePath } from "../user-approval-store.js";
import { permissionsFilePath } from "../permissions-store.js";
import { getAdminPolicyPath, userPolicyPath } from "../policy-store.js";
import { projectRulesDirectory } from "../rules/project-rule-files.js";
import type { FilesystemPathEntry } from "../sandbox-config-types.js";
import { secretsFilePath, settingsFilePath } from "../../data/settings-file-path.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...(await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(actual), opendirSync: vi.fn(actual.opendirSync), readSync: vi.fn(actual.readSync) };
});

function withPlatform<T>(platform: "darwin" | "linux" | "win32", action: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const restore = () => { Object.defineProperty(process, "platform", descriptor); };
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  let result: T;
  try {
    result = action();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

// Compare accepted drive separators without changing names, entry kinds or directory hints.
function nativeDenyRows(entries: readonly FilesystemPathEntry[] | undefined): FilesystemPathEntry[] | undefined {
  return entries?.map(entry => {
    const path = typeof entry === "string" ? entry : entry.path;
    const native = /^[A-Za-z]:[\\/]/u.test(path) ? path.replaceAll("/", "\\") : path;
    return typeof entry === "string" ? native : { ...entry, path: native };
  });
}

function expectLiteralDenyCovers(entries: readonly FilesystemPathEntry[] | undefined, path: string): void {
  const drive = /^[A-Za-z]:[\\/]/u.test(path);
  const native = drive ? path.replaceAll("/", "\\") : path;
  const target = process.platform === "win32" ? native.toLowerCase() : native;
  expect(nativeDenyRows(entries)?.some(entry => {
    if (typeof entry === "string" && /[*?\[\]]/.test(entry)) return false;
    const value = typeof entry === "string" ? entry : entry.path;
    const base = process.platform === "win32" ? value.toLowerCase() : value;
    return target === base || target.startsWith(base + (drive ? "\\" : sep));
  }), path).toBe(true);
}

async function reportMissingChildrenUnder(file: string): Promise<void> {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.spyOn(filesystem, "lstatSync").mockImplementation(((path, options) => {
    if (String(path).startsWith(file + sep) && typeof options === "object" && options?.throwIfNoEntry === false) return undefined;
    return actual.lstatSync(path, options);
  }) as typeof filesystem.lstatSync);
}

/** Whether the profile refuses to create, remove or rename `path`, by a filter of its own or one it shares with its neighbours. */
function heldInPlace(profile: string, path: string): boolean {
  return profile.split("\n").filter(line => line.startsWith("(deny file-write-unlink file-write-create ")).some(line =>
    line.includes(`(literal "${path}")`) || [...line.matchAll(/\(regex #"([^"]*)"\)/gu)].some(([, regex]) => new RegExp(regex as string, "u").test(path)));
}

describe("mandatory sandbox control-file writes", () => {
  let root: string;
  beforeEach(async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(filesystem.opendirSync).mockImplementation(actual.opendirSync);
    vi.mocked(filesystem.readSync).mockImplementation(actual.readSync);
    root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-write-policy-")));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("AVE_HOME", join(root, "ave"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.runIf(process.platform === "win32")("pins the user configuration once for the mandatory write floor", () => {
    const configuration = join(root, "ave", "config");
    const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths");
    const { denyWrite } = buildMandatorySandboxWritePolicy([root]);
    expectLiteralDenyCovers(denyWrite, join(root, "ave", "settings.json"));
    expectLiteralDenyCovers(denyWrite, join(root, "ave", "policy.json"));
    expect(pin.mock.calls.filter(([paths]) => paths.includes(configuration))).toHaveLength(1);
  });

  it("projects the mandatory macOS floor as literal names and recursive patterns", async () => {
    const project = join(root, "project");
    mkdirSync(project);
    const policy = await withPlatform("darwin", () => buildSeatbeltSandboxWritePolicy([project]));
    const names = policy.literalRows.map(row => row.path);
    for (const entry of [".vscode", ".idea", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".config/git",
      ".bashrc", ".zshrc", ".zprofile", ".profile", ".envrc", ".gitconfig", ".npmrc", ".mcp.json",
      ".agents", ".ave/commands", ".ave/hooks"]) {
      expect(names).toContain(join(project, entry).replaceAll(sep, "/"));
    }
    expect(names).not.toContain(join(project, ".claude").replaceAll(sep, "/"));
    expect(policy.patternRows).toEqual(expect.arrayContaining([
      { path: "/**/.[gG][iI][tT]/[hH][oO][oO][kK][sS]", access: "ro", reason: "protected-name", literal: false },
    ]));
    expect(policy.literalRows.every(row => row.literal)).toBe(true);
    expect(policy.patternRows.every(row => !row.literal)).toBe(true);
  });

  it.runIf(process.platform === "darwin")("holds the protected routing name and its separate physical target", async () => {
    const project = join(root, "project");
    const storage = join(project, "storage");
    const target = join(storage, "config");
    const entry = join(project, ".envrc");
    const ordinary = join(project, "ordinary");
    mkdirSync(storage, { recursive: true });
    writeFileSync(target, "original");
    symlinkSync(target, entry);
    const mandatory = await buildSeatbeltSandboxWritePolicy([project]);
    expect(mandatory.routingPins).toContain(entry);
    expect(mandatory.literalRows.some(row => row.path === target)).toBe(true);
    const model = buildPolicyModel({ floors: [...mandatory.literalRows, ...mandatory.patternRows],
      userGrants: [], extensionManifests: [],
      launchGrants: mandatory.allowWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true)),
    });
    const { request } = buildSeatbeltShellRequest({ cwd: project, commandLine: "true", model,
      timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000", env: {}, routingPins: mandatory.routingPins,
      lookups: posixPolicyLookups(root, true),
    });
    const profile = request.seatbelt.profileOverride;
    expect(heldInPlace(profile, entry)).toBe(true);
    expect(profile).toContain(`(subpath "${target}")`);
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const probe = [
        'echo works > "$1" || exit 11',
        'if /bin/mv "$2" "$2-moved"; then exit 12; fi',
        'if /bin/rm "$2"; then exit 13; fi',
        'if (echo changed > "$3"); then exit 14; fi',
      ].join("\n");
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", probe,
        "probe", ordinary, entry, target], { encoding: "utf8", timeout: 15_000 });
      expect(native.status, native.stderr).toBe(0);
      expect(readFileSync(ordinary, "utf8")).toBe("works\n");
      expect(realpathSync(entry)).toBe(target);
      expect(readFileSync(target, "utf8")).toBe("original");
    }
  });

  it.runIf(process.platform === "darwin").each(["shell", "holder"] as const)(
    "holds every intermediate routing link in the %s profile",
    async (surface) => {
      const project = join(root, "project");
      const storage = join(project, "storage");
      const directory = join(project, "physical", "subdir");
      const target = join(directory, "config");
      const entry = join(project, ".envrc");
      const bridge = join(storage, "bridge");
      const nestedLink = join(storage, "nested");
      const ordinary = join(storage, "ordinary");
      mkdirSync(storage, { recursive: true });
      mkdirSync(directory, { recursive: true });
      writeFileSync(target, "original");
      symlinkSync("storage/bridge/config", entry);
      symlinkSync(nestedLink, bridge);
      symlinkSync("../physical/subdir", nestedLink);

      const mandatory = await buildSeatbeltSandboxWritePolicy([project]);
      const floors = [...mandatory.literalRows, ...mandatory.patternRows];
      const lookups = posixPolicyLookups(root, true);
      const model = buildPolicyModel({ floors, userGrants: [], extensionManifests: [],
        launchGrants: mandatory.allowWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true)),
      });
      const profile = surface === "shell" ? buildSeatbeltShellRequest({
        cwd: project, commandLine: "true", model, timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000",
        env: {}, routingPins: mandatory.routingPins, lookups,
      }).request.seatbelt.profileOverride : composeSeatbeltHolderLaunch({
        command: "/bin/true", args: [], cwd: project, env: {}, readRoots: [], writeRoots: [project], network: "offline",
        labels: { holder: "dev.ave.holder.itest.btest.h1", boot: "dev.ave.holder.itest.btest.all", instance: "dev.ave.holder.itest.any" },
      }, { fileDenies: { rules: [], own: [], locked: foldersAbove([], []) }, floors, lookups, allowWrite: mandatory.allowWrite, routingPins: mandatory.routingPins }).profile;
      for (const link of [bridge, nestedLink, entry]) {
        expect(mandatory.routingPins).toContain(link);
        expect(heldInPlace(profile, link)).toBe(true);
      }
      expect(profile).toContain(`(subpath "${target}")`);

      if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
        const probe = [
          'echo works > "$1" || exit 11',
          '/bin/ln -shf "$1" "$1.link" && /bin/ln -shf "$1" "$1.link" || exit 15',
          'for link in "$2" "$3"; do',
          '  if /bin/mv "$link" "$link-moved"; then exit 12; fi',
          '  if /bin/rm "$link"; then exit 13; fi',
          '  if /bin/ln -shf "$1" "$link"; then exit 14; fi',
          'done',
        ].join("\n");
        const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", probe,
          "probe", ordinary, bridge, nestedLink], { encoding: "utf8", timeout: 15_000, cwd: project });
        expect(native.status, native.stderr).toBe(0);
        expect(readFileSync(ordinary, "utf8")).toBe("works\n");
        expect(realpathSync(entry)).toBe(target);
        expect(readFileSync(target, "utf8")).toBe("original");
      }
    },
  );

  const loaderEntries = [".bash_profile", ".githooks", ".pre-commit-config.yaml", "lefthook.yml", ".idea/workspace.xml", ".envrc", ".mise.toml", "mise.toml", ".tool-versions", ".npmrc", ".yarnrc.yml", "bunfig.toml", ".husky"];

  it.each(["win32", "linux"] as const)("keeps explicit descendant write denies for %s enforcement", platform => {
    const parent = join(root, "protected");
    const child = join(parent, "nested", "control");
    mkdirSync(join(parent, "nested"), { recursive: true });
    const entries = [parent, { path: child, literal: true as const }];
    expect(withPlatform(platform, () => compactSandboxWriteDenies(entries))).toEqual(entries);
    expect(withPlatform("darwin", () => compactSandboxWriteDenies(entries))).toEqual([sep === "\\" ? parent.replaceAll("\\", "/") : parent]);
  });

  it("emits equivalent drive literals once while retaining explicit child denies and directory intent", () => {
    const entries: FilesystemPathEntry[] = ["D:\\MiXeD\\private\\",
      "D:/MiXeD/private/", String.raw`D:\MiXeD\private\allowed\control`,
      String.raw`D:\MiXeD\café`, String.raw`D:\MiXeD\café`];
    expect(withPlatform("win32", () => compactSandboxWriteDenies(entries))).toEqual([
      "D:\\MiXeD\\private\\", String.raw`D:\MiXeD\private\allowed\control`, String.raw`D:\MiXeD\café`, String.raw`D:\MiXeD\café`,
    ]);
  });

  it("preserves pattern readings and opaque namespaces beside marked drive literals", () => {
    const pattern = String.raw`D:\MiXeD\[key]\control`;
    const forwardSlashes = pattern.replaceAll("\\", "/");
    const literal = Object.freeze({ path: forwardSlashes, literal: true as const });
    const extended = String.raw`\\?\D:\MiXeD\control`;
    const network = String.raw`\\server\share\control`;
    const entries = withPlatform("win32", () => compactSandboxWriteDenies([
      pattern, literal, extended, network, "D:relative", String.raw`D:\file:stream`,
    ]));
    expect(entries).toEqual([pattern, { path: pattern, literal: true }, extended, network, "D:relative", String.raw`D:\file:stream`]);
    expect(Object.isFrozen(entries[1])).toBe(true);
    expect(literal.path).toBe(forwardSlashes);
  });

  it.each([".idea"].flatMap(entry => [false, true].map(reportsMissingChild => ({ entry, reportsMissingChild }))))
  ("retains $entry protection after a regular placeholder with native missing-child reporting=$reportsMissingChild", async ({ entry, reportsMissingChild }) => {
    const project = join(root, "project");
    mkdirSync(project);
    const initial = withPlatform("linux", () => buildMandatorySandboxWritePolicy([project]));
    const placeholder = join(project, entry);
    writeFileSync(placeholder, "");
    if (reportsMissingChild) await reportMissingChildrenUnder(placeholder);
    withPlatform("linux", () => {
      const child = join(placeholder, "workspace.xml");
      const repeated = buildMandatorySandboxWritePolicy([project], undefined, [child]);
      expect(repeated.allowWrite).toEqual(initial.allowWrite);
      expect(nativeDenyRows(repeated.denyWrite)).toContain(placeholder);
      expect(nativeDenyRows(repeated.denyWrite)).toEqual(nativeDenyRows(initial.denyWrite));
      expectLiteralDenyCovers(repeated.denyWrite, child);
    });
  });

  it.each([".idea"])("pins a linked regular %s ancestor before omitting impossible children", entry => {
    const project = join(root, "project");
    const work = join(project, "work");
    const target = join(root, "external-placeholder");
    mkdirSync(work, { recursive: true });
    writeFileSync(target, "protected fixture");
    const link = join(project, entry);
    symlinkSync(target, link, "file");
    const policy = withPlatform("linux", () => buildMandatorySandboxWritePolicy([project, work]));
    expect(policy.allowWrite).toEqual([work]);
    // The notice names the link, so the user can replace it and get the write root back.
    expect(policy.narrowedWriteRoots).toEqual([{ root: project, reason: "routing-link", link }]);
    expect(nativeDenyRows(policy.denyWrite)).toEqual(expect.arrayContaining([link, target]));
  });

  it.each(["linux", "win32"] as const)("holds a link among the submodule and worktree stores without reading behind it on %s", platform => {
    const project = join(root, "project");
    const marker = join(project, ".git");
    const store = join(marker, "modules", "real");
    const target = join(root, "target");
    for (const link of [
      join(marker, "worktrees"), join(marker, "modules"), join(marker, "worktrees", "w"), join(marker, "modules", "sub"),
      join(marker, "modules", "group", "sub"), join(store, "worktrees"), join(store, "modules"), join(store, "worktrees", "w"),
    ]) for (const populated of [false, true]) {
      mkdirSync(target);
      if (populated) for (const name of ["ave.id", "HEAD"]) writeFileSync(join(target, name), "");
      mkdirSync(dirname(link), { recursive: true });
      if (link.startsWith(`${store}${sep}`)) writeFileSync(join(store, "HEAD"), "ref: refs/heads/main\n");
      symlinkSync(target, link, "junction");
      const policy = withPlatform(platform, () => buildMandatorySandboxWritePolicy([project]));
      // Linux cannot hold a link in place, so the root is withheld. Windows denies writes to the link and its target.
      if (platform === "linux") expect(policy.narrowedWriteRoots, link).toEqual([{ root: project, reason: "routing-link", link }]);
      else expect(nativeDenyRows(policy.denyWrite), link).toEqual(expect.arrayContaining([link, target]));
      unlinkSync(link);
      for (const path of [project, target]) rmSync(path, { recursive: true });
    }
  });

  it.each([false, true])("refuses an unprotected regular ancestor when native missing-child reporting is %s", async reportsMissingChild => {
    const project = join(root, "project");
    mkdirSync(project);
    const blocker = join(project, ".config");
    writeFileSync(blocker, "not protected as a whole project directory");
    if (reportsMissingChild) await reportMissingChildrenUnder(blocker);
    expect(() => withPlatform("linux", () => buildMandatorySandboxWritePolicy([project])))
      .toThrow(/ENOTDIR/);
  });

  it.each(["darwin", "linux", "win32"] as const)("retains an inherited regular configuration directory deny on %s", async platform => {
    const project = join(root, "project");
    const configDirectory = join(root, ".config", "git");
    mkdirSync(project);
    mkdirSync(dirname(configDirectory));
    writeFileSync(configDirectory, "protected placeholder");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    vi.stubEnv("XDG_CONFIG_HOME", join(root, ".config"));
    for (const reportsMissingChild of [false, true]) {
      if (reportsMissingChild) await reportMissingChildrenUnder(configDirectory);
      const policy = withPlatform(platform, () => buildMandatorySandboxWritePolicy([project]));
      expect(policy.allowWrite).toEqual([project]);
      expectLiteralDenyCovers(policy.denyWrite, configDirectory);
      expectLiteralDenyCovers(policy.denyWrite, join(configDirectory, "config"));
      expect(filesystem.readFileSync(configDirectory, "utf8")).toBe("protected placeholder");
    }
  });

  it("fails closed when an inherited configuration directory cannot be inspected", async () => {
    const project = join(root, "project");
    const configDirectory = join(root, ".config", "git");
    mkdirSync(project);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    vi.stubEnv("XDG_CONFIG_HOME", join(root, ".config"));
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.spyOn(filesystem, "lstatSync").mockImplementation(((path, options) => {
      if (String(path) === configDirectory) throw Object.assign(new Error("Configuration inspection denied"), { code: "EACCES" });
      return actual.lstatSync(path, options);
    }) as typeof filesystem.lstatSync);
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow("Configuration inspection denied");
  });

  it.each(["darwin", "linux", "win32"] as const)("omits only impossible inherited probes below an ordinary regular ancestor on %s", platform => {
    const project = join(root, "project");
    const blocker = join(root, ".config");
    mkdirSync(project);
    writeFileSync(blocker, "ordinary file");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    vi.stubEnv("XDG_CONFIG_HOME", blocker);
    const policy = withPlatform(platform, () => buildMandatorySandboxWritePolicy([project]));
    expect(policy.allowWrite).toEqual([project]);
    expect(nativeDenyRows(policy.denyWrite)).not.toContain(blocker);
    expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(blocker, "git", "config"));
    expectLiteralDenyCovers(policy.denyWrite, join(project, ".config", "git"));
    expect(filesystem.readFileSync(blocker, "utf8")).toBe("ordinary file");
  });

  it("emits no drive-relative system Git file on Windows and keeps an explicit one", () => {
    const project = join(root, "project");
    mkdirSync(project);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
    vi.stubEnv("GIT_CONFIG_SYSTEM", undefined);
    const systemRows = (entries: readonly FilesystemPathEntry[]) => entries
      .map(entry => typeof entry === "string" ? entry : entry.path).filter(path => /[\\/]etc[\\/]gitconfig$/u.test(path));
    expect(systemRows(withPlatform("win32", () => buildMandatorySandboxWritePolicy([project])).denyWrite)).toEqual([]);
    expect(systemRows(withPlatform("linux", () => buildMandatorySandboxWritePolicy([project])).denyWrite)).toContain("/etc/gitconfig");
    const explicit = join(root, "machine", "etc", "gitconfig");
    vi.stubEnv("GIT_CONFIG_SYSTEM", explicit);
    expect(systemRows(withPlatform("win32", () => buildMandatorySandboxWritePolicy([project])).denyWrite)).toContain(explicit);
  });

  it.each(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const)("refuses an obstructed explicit %s target in a writable project", variable => {
    const project = join(root, "project");
    const blocker = join(project, "ordinary-blocker");
    mkdirSync(project);
    writeFileSync(blocker, "replaceable file");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
    vi.stubEnv(variable, join(blocker, "config"));
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow(/ENOTDIR/);
    expect(filesystem.readFileSync(blocker, "utf8")).toBe("replaceable file");
  });

  it("refuses an optional inherited probe when its unprotected blocker is writable", () => {
    const project = join(root, "project");
    const home = join(project, "home");
    const blocker = join(home, ".config");
    mkdirSync(home, { recursive: true });
    writeFileSync(blocker, "replaceable file");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    vi.stubEnv("XDG_CONFIG_HOME", blocker);
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow(/ENOTDIR/);
    expect(filesystem.readFileSync(blocker, "utf8")).toBe("replaceable file");
  });

  it("retains literal control denies for an absent grant root", () => {
    const missing = join(root, "absent", "project");
    const policy = withPlatform("darwin", () => buildMandatorySandboxWritePolicy([missing]));
    expect(policy.allowWrite).toEqual([missing]);
    expect(policy.narrowedWriteRoots).toEqual([]);
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(missing, ".bash_profile"));
    expectLiteralDenyCovers(policy.denyWrite, join(missing, ".idea", "workspace.xml"));
    expect(filesystem.existsSync(missing)).toBe(false);
  });

  it("does not treat a denied ancestor inspection as an absent path", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.spyOn(filesystem, "lstatSync").mockImplementation(((path, options) => {
      if (String(path) === root && typeof options === "object" && options?.throwIfNoEntry === false) {
        throw Object.assign(new Error("Access denied"), { code: "EACCES" });
      }
      return actual.lstatSync(path, options);
    }) as typeof filesystem.lstatSync);
    expect(() => withPlatform("darwin", () => buildMandatorySandboxWritePolicy([join(root, "missing")]))).toThrow("Access denied");
  });

  it.each(["darwin", "linux", "win32"] as const)("protects the complete application configuration directory on %s", platform => {
    const project = join(root, "project");
    const configuration = join(root, "ave", "config");
    mkdirSync(project);
    withPlatform(platform, () => {
      const policy = buildMandatorySandboxWritePolicy([root, project]);
      expectLiteralDenyCovers(policy.denyWrite, configuration);
      expectLiteralDenyCovers(policy.denyWrite, join(configuration, "future-control", "policy.json"));
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(root, "ave"));
    });
  });

  it.each(["darwin", "linux", "win32"] as const)("protects existing and absent loader paths in the shared policy on %s", platform => {
    withPlatform(platform, () => {
      for (const existing of [false, true]) {
        const project = join(root, existing ? "existing" : "absent");
        mkdirSync(project);
        if (existing) for (const entry of loaderEntries) {
          if ([".husky", ".githooks"].includes(entry)) mkdirSync(join(project, entry), { recursive: true });
          else {
            mkdirSync(dirname(join(project, entry)), { recursive: true });
            writeFileSync(join(project, entry), "loader fixture");
          }
        }
        const policy = buildMandatorySandboxWritePolicy([project]);
        for (const entry of loaderEntries) expectLiteralDenyCovers(policy.denyWrite, join(project, entry));
      }
    });
  });

  it.each(["darwin", "linux", "win32"] as const)("protects existing and absent configured hook targets on %s", platform => {
    withPlatform(platform, () => {
      for (const existing of [false, true]) {
        const project = join(root, existing ? "existing" : "absent");
        const marker = join(project, ".git");
        const hooks = join(project, "custom-hooks");
        mkdirSync(marker, { recursive: true });
        writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(marker, "config"), '[core]\n hooksPath = "custom-hooks"\n');
        if (existing) { mkdirSync(hooks); writeFileSync(join(hooks, "pre-commit"), "hook fixture"); }
        const policy = buildMandatorySandboxWritePolicy([project]);
        expect(nativeDenyRows(policy.denyWrite)).toContain(hooks);
        expect(nativeDenyRows(policy.denyWrite)).toContain(join(marker, "custom-hooks"));
      }
    });
  });

  it.each(["darwin", "linux"] as const)("protects physical loader and configured-hook targets on %s", platform => {
    withPlatform(platform, () => {
      const project = join(root, "project");
      const marker = join(project, ".git");
      const target = join(root, "physical-hook-target");
      mkdirSync(marker, { recursive: true });
      mkdirSync(target);
      writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(marker, "config"), '[core]\n hooksPath = "linked-hooks"\n');
      symlinkSync(target, join(project, "linked-hooks"), "dir");
      const loader = join(root, "physical-loader");
      writeFileSync(loader, "loader fixture");
      symlinkSync(loader, join(project, "mise.toml"));
      const policy = buildMandatorySandboxWritePolicy([project]);
      expect(nativeDenyRows(policy.denyWrite)).toContain(target);
      expect(nativeDenyRows(policy.denyWrite)).toContain(loader);
      if (platform === "linux") expect(policy.allowWrite).not.toContain(project);
    });
  });

  it.each(["darwin", "linux"] as const)("pins linked child loaders inside separately writable targets on %s", platform => {
    withPlatform(platform, () => {
      const project = join(root, "project");
      const storage = join(root, "storage");
      const work = join(project, "work");
      for (const directory of [join(project, ".config"), join(project, ".idea"), work, storage]) {
        mkdirSync(directory, { recursive: true });
      }
      const hooks = join(storage, "hooks");
      const workspace = join(storage, "workspace.xml");
      mkdirSync(hooks);
      writeFileSync(workspace, "workspace fixture");
      const hookLink = join(project, ".config", "git");
      const workspaceLink = join(project, ".idea", "workspace.xml");
      symlinkSync(hooks, hookLink, "dir");
      symlinkSync(workspace, workspaceLink, "file");
      const policy = buildMandatorySandboxWritePolicy([project, storage, work]);
      expectLiteralDenyCovers(policy.denyWrite, hookLink);
      expectLiteralDenyCovers(policy.denyWrite, workspaceLink);
      expect(nativeDenyRows(policy.denyWrite)).toEqual(expect.arrayContaining([hooks, workspace]));
      if (platform === "linux") expect(policy.allowWrite).toEqual([storage, work]);
      else expect(policy.allowWrite).toEqual([project, storage, work]);
    });
  });

  it.each(["darwin", "linux", "win32"] as const)("preserves the final deny union while compacting inherited literal denies on %s", platform => {
    const project = join(root, "covered", "work");
    const inherited = join(root, "covered");
    const external = join(root, "external-loader");
    mkdirSync(project, { recursive: true });
    writeFileSync(external, "loader fixture");
    symlinkSync(external, join(project, ".bash_profile"), "file");
    withPlatform(platform, () => {
      const original = buildMandatorySandboxWritePolicy([project]);
      const compact = buildMandatorySandboxWritePolicy([project], undefined, [], [inherited]);
      expect(compact.allowWrite).toEqual(original.allowWrite);
      expect(compact.narrowedWriteRoots).toEqual(original.narrowedWriteRoots);
      const final = [inherited, ...(compact.denyWrite ?? [])];
      for (const entry of original.denyWrite ?? []) {
        if (typeof entry === "string" && /[*?\[\]]/.test(entry)) expect(final).toContain(entry);
        else expectLiteralDenyCovers(final, typeof entry === "string" ? entry : entry.path);
      }
      expect(nativeDenyRows(compact.denyWrite)).toContain(external);
      if (platform === "win32") expect(nativeDenyRows(compact.denyWrite)).toEqual(nativeDenyRows(original.denyWrite));
      else expect(Buffer.byteLength(JSON.stringify(compact.denyWrite))).toBeLessThan(Buffer.byteLength(JSON.stringify(original.denyWrite)));
      expect(Buffer.byteLength(JSON.stringify(compact.denyWrite))).toBeLessThan(32_768);
    });
  });

  it.each(["relative/path", join(tmpdir(), "pattern-*")])("refuses nonliteral inherited deny authority: %s", path => {
    expect(() => buildMandatorySandboxWritePolicy([root], undefined, [], [path]))
      .toThrow("Invalid inherited sandbox write deny");
  });

  it("rejects bracket patterns as inherited Linux write denies", () => {
    withPlatform("linux", () => {
      expect(() => buildMandatorySandboxWritePolicy([root], undefined, [], [join(root, "Work [Archive]")]))
        .toThrow("Invalid inherited sandbox write deny");
    });
  });

  it("includes inherited, conditional, common and worktree hook targets without executing configuration", () => {
    const project = join(root, "project");
    const marker = join(project, ".git");
    const metadata = join(root, "metadata");
    const common = join(root, "common");
    mkdirSync(project); mkdirSync(metadata); mkdirSync(common);
    writeFileSync(marker, "gitdir: " + metadata + "\n");
    writeFileSync(join(metadata, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(metadata, "commondir"), common + "\n");
    writeFileSync(join(metadata, "config.worktree"), '[core]\n hooksPath = "worktree-hooks"\n');
    writeFileSync(join(common, "config"), '[core]\n hooksPath = "common-hooks"\n');
    const included = join(root, "included-config");
    writeFileSync(join(root, ".gitconfig"), '[core]\n hooksPath = "global-hooks"\n[includeIf "gitdir:never-matches"]\n path = "included-config"\n');
    writeFileSync(included, '[core]\n hooksPath = "~/included-hooks"\n');
    const policy = buildMandatorySandboxWritePolicy([project]);
    for (const name of ["global-hooks", "worktree-hooks", "common-hooks"]) expect(nativeDenyRows(policy.denyWrite)).toContain(join(project, name));
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(root, "included-hooks"));
    expect(nativeDenyRows(policy.denyWrite)).toContain(included);
  });

  it("decodes quoted hook paths and preserves pattern characters as literal targets", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "config"), '[CORE] hooksPath = "hooks [local] \\"quoted\\"" # trailing comment\n');
    const target = join(project, 'hooks [local] "quoted"');
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([project]).denyWrite)).toContainEqual({ path: target, literal: true });
  });

  it("does not write-deny the POSIX null device used to disable hooks", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "config"), '[core]\n hooksPath = /dev/null\n');
    expect(nativeDenyRows(withPlatform("linux", () => buildMandatorySandboxWritePolicy([project])).denyWrite)).not.toContain("/dev/null");
  });

  it.each(["darwin", "linux", "win32"] as const)("applies inherited relative hooks to a write root's repository on %s", platform => {
    withPlatform(platform, () => {
      const workspace = join(root, "workspace");
      const marker = join(workspace, ".git");
      mkdirSync(marker, { recursive: true });
      writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, ".gitconfig"), '[core]\n hooksPath = "custom-hooks"\n');
      const policy = buildMandatorySandboxWritePolicy([workspace]);
      expect(nativeDenyRows(policy.denyWrite)).toContain(join(workspace, "custom-hooks"));
      expect(nativeDenyRows(policy.denyWrite)).toContain(join(marker, "custom-hooks"));
    });
  });

  it("protects configured hooks when the write grant starts below the repository root", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, "child"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(project, ".git", "config"), '[core]\n hooksPath = "child/hooks"\n');
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([join(project, "child")]).denyWrite)).toContain(join(project, "child", "hooks"));
  });

  it("refuses ambiguous hook path interpolation instead of leaving its target writable", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "config"), '[core]\n hooksPath = "%(prefix)/hooks"\n');
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow("Unsupported sandbox Git configuration path");
  });

  it.each([
    ["an unknown escape", 'hooksPath = "a\\q"\n', "Invalid sandbox Git configuration path escape"],
    ["another account's home", "hooksPath = ~other/hooks\n", "Named-home"],
    ["a line that continues past the end of the file", "hooksPath = hooks\\", "Invalid sandbox Git configuration continuation"],
  ])("refuses a hook path with %s instead of leaving its target writable", (_label, setting, message) => {
    mkdirSync(join(root, "project", ".git"), { recursive: true });
    writeFileSync(join(root, "project", ".git", "config"), `[core]\n ${setting}`);
    expect(() => buildMandatorySandboxWritePolicy([join(root, "project")])).toThrow(message);
  });

  it("joins a hook path continued on the next line", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "config"), '[core]\n hooksPath = "custom-\\\nhooks"\n');
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([project]).denyWrite)).toContain(join(project, "custom-hooks"));
  });

  it("follows included files that name each other once, and refuses a chain that goes too deep", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    const include = (from: string, to: string) => writeFileSync(join(project, ".git", from), `[include]\n path = ${to}\n[core]\n hooksPath = ${from}-hooks\n`);
    include("config", "second");
    include("second", "config");
    const denies = nativeDenyRows(buildMandatorySandboxWritePolicy([project]).denyWrite);
    for (const name of ["config-hooks", "second-hooks"]) expect(denies).toContain(join(project, name));
    for (let index = 0; index < 12; index += 1) include(index === 0 ? "config" : `level-${index}`, `level-${index + 1}`);
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow("include depth exceeded");
  });

  it("refuses an empty common directory, and denies a .git file that points nowhere", () => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "commondir"), "\n");
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow("Invalid sandbox Git common directory");
    rmSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git"), "plain text");
    const policy = buildMandatorySandboxWritePolicy([project]);
    expect(policy.allowWrite).toEqual([project]);
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(project, ".git"));
  });

  it.each([[".git"], [".git", "HEAD"]])("does not take an unreadable %s %s for a folder without a repository", async (...names) => {
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    const unreadable = join(project, ...names);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.spyOn(filesystem, "lstatSync").mockImplementation(((path, options) => {
      if (String(path) === unreadable) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
      return actual.lstatSync(path, options);
    }) as typeof filesystem.lstatSync);
    expect(() => findNonRepositoryWriteRoots([project])).toThrow("Access denied");
    expect(() => buildMandatorySandboxWritePolicy([project])).toThrow("Access denied");
  });

  it("does not classify a folder whose .git is a link", () => {
    mkdirSync(join(root, "target"));
    mkdirSync(join(root, "project"));
    symlinkSync(join(root, "target"), join(root, "project", ".git"), "junction");
    expect(() => findNonRepositoryWriteRoots([join(root, "project")])).toThrow("markers are unsupported");
  });

  it("gives a write grant on one file no rows for names below it", () => {
    const file = join(root, "notes.txt");
    writeFileSync(file, "text");
    const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy([file]));
    expect(policy.allowWrite).toEqual([file]);
    expect(policy.windowsRequiredWriteDenies).toEqual([]);
  });

  describe("a missing .git on Windows", () => {
    const folder = (...parts: string[]): string => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path; };
    const repository = (...parts: string[]): string => { const path = folder(...parts); spawnSync("git", ["init", "-q", path]); return path; };
    const policyOf = (project: string | undefined, ...writeRoots: string[]) => {
      const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy(writeRoots, undefined, [], [], undefined, project));
      const denied = policy.denyWrite.map(entry => typeof entry === "string" ? entry : entry.path);
      // The two lists name the same missing markers.
      for (const marker of policy.windowsVacantGitMarkers) expect(denied).toContain(marker);
      return { policy, denied, vacant: [...policy.windowsVacantGitMarkers].sort() };
    };
    const git = (path: string): string => join(path, ".git");

    it.for([["sub"], ["sub", "deeper"]])("is not denied in a folder of the project's repository (%s)", (below) => {
      const project = repository("project"), sub = folder("project", ...below);
      for (const order of [[sub, project], [project, sub]]) {
        const { policy, denied, vacant } = policyOf(project, ...order);
        expect(vacant).toEqual([]);
        expect(denied).not.toContain(git(sub));
        expect(denied).toEqual(expect.arrayContaining([join(git(project), "config"), join(git(project), "hooks")]));
        expect(policy.allowWrite).toEqual(order);
      }
    });

    it("is not denied below a nested repository of the project", () => {
      const project = folder("project"), sub = folder("project", "nested", "sub");
      repository("project", "nested");
      expect(policyOf(project, sub, project).vacant).toEqual([git(project)]);
    });

    it("stays denied in every folder of a project without a repository", () => {
      const project = folder("project"), sub = folder("project", "sub"), deeper = folder("project", "sub", "deeper");
      expect(policyOf(project, deeper, sub, project).vacant).toEqual([git(project), git(sub), git(deeper)].sort());
    });

    it("stays denied at the project when a saved writable folder encloses it", () => {
      const outside = folder("outside"), project = folder("outside", "project"), other = folder("outside", "other");
      expect(policyOf(project, other, project, outside).vacant).toEqual([git(outside), git(project), git(other)].sort());
      repository("outside");
      expect(policyOf(project, other, project, outside).vacant).toEqual([git(project)]);
      expect(policyOf(project.toUpperCase(), other, project, outside).vacant).toEqual([git(project)]);
    });

    it("stays denied when the repository above is outside every writable root", () => {
      const parent = repository("parent"), sub = folder("parent", "project", "sub"), project = join(parent, "project");
      expect(policyOf(project, sub, project).vacant).toEqual([git(project), git(sub)].sort());
      expect(policyOf(project, sub).vacant).toEqual([git(sub)]);
    });

    it("refuses the launch when a folder on the way up cannot be read", async () => {
      const project = repository("project"), sub = folder("project", "between", "sub");
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.spyOn(filesystem, "lstatSync").mockImplementation(((path, options) => {
        if (String(path) === git(join(project, "between"))) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
        return actual.lstatSync(path, options);
      }) as typeof filesystem.lstatSync);
      expect(() => policyOf(project, sub, project)).toThrow("Access denied");
    });

    it("stays denied without a known project", () => {
      const project = repository("project"), sub = folder("project", "sub");
      expect(policyOf(undefined, sub, project).vacant).toEqual([git(sub)]);
    });

    it("keeps every other deny of the folder", () => {
      const project = repository("project"), sub = folder("project", "sub");
      const alone = policyOf(project, sub).denied.filter(path => path.startsWith(sub) && path !== git(sub));
      expect(alone.length).toBeGreaterThan(0);
      expect(policyOf(project, sub, project).denied).toEqual(expect.arrayContaining(alone));
    });

    it("keeps the deny of an existing .git in the folder", () => {
      const project = repository("project"), sub = repository("project", "sub");
      expect(policyOf(project, sub, project).denied).toEqual(expect.arrayContaining([join(git(sub), "config"), join(git(sub), "hooks")]));
    });

    it("stays denied in a sibling folder and in one reached through a link in the project", () => {
      const project = repository("project"), sibling = folder("project-two"), link = join(project, "link");
      symlinkSync(sibling, link, "junction");
      expect(policyOf(project, project, sibling).vacant).toEqual([git(sibling)]);
      expect(policyOf(project, link, project).vacant).toEqual([git(sibling)]);
    });
  });

  it("keeps a repeated deny once on macOS", () => {
    const parent = join(root, "protected");
    mkdirSync(parent);
    expect(withPlatform("darwin", () => compactSandboxWriteDenies([parent, { path: parent, literal: true }]))).toHaveLength(1);
  });

  it("holds a POSIX grant to its own folder tree", () => {
    const within = (path: string) => withPlatform("linux", () => isGrantPathWithin(join(root, "Work"), path));
    expect([join(root, "Work"), join(root, "Work", "a"), join(root, "Work", "..a"), join(root, "Work-2"), root].map(within))
      .toEqual([true, true, true, false, false]);
  });

  // Node's own path comparison ignores letter case on Windows.
  it.runIf(process.platform !== "win32")("tells POSIX grants apart by letter case", () => {
    expect(isGrantPathWithin(join(root, "Work"), join(root, "work"))).toBe(false);
  });

  // The shared floor's own list, so a new entry cannot fall off the sandbox floor unnoticed; `.git/*` controls are covered by the Git tests below.
  // The named-entry cases below cover the platform-specific `.agents` row.
  it.each([".git", ...PROTECTED_ROOT_ENTRIES.filter(entry => !isSandboxGitMetadataEntry(entry) && entry !== ".agents")])("protects missing %s in every writable root", (entry) => {
    const roots = [join(root, "project"), join(root, "temp")];
    const denies = buildMandatorySandboxWritePolicy(roots).denyWrite;
    for (const base of roots) {
      if (entry === ".git" && process.platform === "linux") expect(nativeDenyRows(denies)).not.toContain(join(base, entry));
      else expect(nativeDenyRows(denies)).toContain(join(base, entry));
    }
  });

  // `.agents`, and the commands and hooks Ave loads from the project. Linux carries a row per root.
  // macOS carries none: a row per root does not fit its policy budget, so its wrap denies the names in the profile
  // (macos-sandbox-wrap.ts).
  it("denies .agents and the project command and hook names in write roots on Linux, and leaves the macOS policy without rows for them", () => {
    const roots = [join(root, "project"), join(root, "temp")];
    const names = [".agents", ".ave/commands", ".ave/hooks"];
    const rowsNaming = (denies: ReturnType<typeof nativeDenyRows>, name: string) => (denies ?? [])
      .map(entry => typeof entry === "string" ? entry : entry.path).filter(path => path.endsWith(join(sep, name)));
    const holding = (denies: ReturnType<typeof nativeDenyRows>, text: string) => (denies ?? [])
      .map(entry => typeof entry === "string" ? entry : entry.path).filter(path => path.includes(text));
    withPlatform("darwin", () => {
      const denies = nativeDenyRows(buildMandatorySandboxWritePolicy(roots).denyWrite);
      for (const name of names) expect(rowsNaming(denies, name)).toEqual([]);
      for (const text of ["srt-sock", ".agents", ".aws", ".ave/"]) expect(holding(denies, text)).toEqual([]);
    });
    withPlatform("linux", () => {
      const denies = nativeDenyRows(buildMandatorySandboxWritePolicy(roots).denyWrite);
      for (const name of names) expect(rowsNaming(denies, name)).toEqual(roots.map(base => join(base, name)));
      // The `.ave` directory is not a row itself, and `.codex` and a project `.aws` are not named.
      for (const base of roots) for (const unnamed of [".ave", ".codex", ".aws"]) expect(holding(denies, join(base, unnamed)).filter(path => !path.includes(join(sep, ".ave", sep)))).toEqual([]);
    });
  });

  describe("Windows protected write-root names", () => {
    const names = [".agents", ".ave/commands", ".ave/hooks"];

    it.each(["present", "absent"] as const)("projects whole-entry rows for %s names at each write root", state => {
      const roots = [join(root, "project"), join(root, "temp")];
      for (const base of roots) mkdirSync(base);
      const targets = roots.flatMap(base => names.map(name => join(base, name)));
      if (state === "present") for (const target of targets) mkdirSync(target, { recursive: true });

      const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy(roots));
      expect(policy.allowWrite).toEqual(roots);
      expect(nativeDenyRows(policy.denyWrite)).toEqual(expect.arrayContaining(targets));
    });

    it("keeps the junction spellings and their physical targets", () => {
      const project = join(root, "project");
      mkdirSync(join(project, ".ave"), { recursive: true });
      const targets = names.flatMap((name, index) => {
        const link = join(project, name);
        const target = join(root, "target", String(index));
        mkdirSync(target, { recursive: true });
        symlinkSync(target, link, "junction");
        return [link, target];
      });

      const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy([project]));
      expect(nativeDenyRows(policy.denyWrite)).toEqual(expect.arrayContaining(targets));
    });

    it.each(["carrier", "own root", "other root", "root ancestor"] as const)("refuses a protected junction to the %s before building denies", destination => {
      const project = join(root, "project");
      const carrier = join(project, ".ave");
      const other = join(root, "other");
      mkdirSync(carrier, { recursive: true });
      mkdirSync(other);
      const targets = { carrier, "own root": project, "other root": other, "root ancestor": root };
      const link = join(carrier, "commands");
      symlinkSync(targets[destination], link, "junction");
      try {
        expect(() => withPlatform("win32", () => buildMandatorySandboxWritePolicy([project, other])))
          .toThrow(".ave/commands");
      } finally { unlinkSync(link); }
    });

    it("limits the named rows to admitted roots and leaves neighbouring names writable", () => {
      const project = join(root, "project");
      const nested = join(project, "nested");
      const unprotectedDirectories = [
        ...names.map(name => join(nested, name)),
        ...[".codex", ".claude", ".aws", ".ave/unrelated"].map(name => join(project, name)),
      ];
      for (const directory of unprotectedDirectories) mkdirSync(directory, { recursive: true });
      const claudeConfig = join(project, ".claude.json");
      writeFileSync(claudeConfig, "{}");

      const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy([project]));
      const paths = nativeDenyRows(policy.denyWrite)?.map(entry => typeof entry === "string" ? entry : entry.path) ?? [];
      expect(paths).not.toContain(join(project, ".ave"));
      expect(paths).not.toContain(claudeConfig);
      for (const directory of unprotectedDirectories) {
        expect(paths.filter(path => path === directory || path.startsWith(directory + sep))).toEqual([]);
      }
    });
  });

  it.each(["darwin", "linux"] as const)("expands home grants before deriving controls on %s", (platform) => {
    withPlatform(platform, () => {
      const project = join(root, "project");
      const policy = buildSandboxConfig({ allowWrite: ["~/project"] }).filesystem;
      expect(policy.allowWrite).toEqual([project]);
      expect(nativeDenyRows(policy.denyWrite)).toContain(join(project, ".bashrc"));
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(join("~", "project", ".bashrc"));
    });
  });

  it("hands only the .git marker and its children to the Git control policy", () => {
    expect(PROTECTED_ROOT_ENTRIES.filter(isSandboxGitMetadataEntry))
      .toEqual([".git"]);
    for (const entry of [".git", ".git/hooks", ".git/config", ".git/modules"]) {
      expect(isSandboxGitMetadataEntry(entry)).toBe(true);
    }
    for (const entry of [".gitconfig", ".githooks", ".github", ".gitignore"]) {
      expect(isSandboxGitMetadataEntry(entry)).toBe(false);
    }
    const project = join(root, "project");
    const marker = join(project, ".git");
    mkdirSync(join(marker, "modules", "inner", "hooks"), { recursive: true });
    mkdirSync(join(marker, "hooks"));
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(marker, "config"), "existing control");
    writeFileSync(join(marker, "modules", "inner", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(marker, "modules", "inner", "config"), "existing control");
    const denies = buildMandatorySandboxWritePolicy([project]).denyWrite;
    for (const entry of [".gitconfig", ".githooks", ".husky", ".idea", ".idea/workspace.xml"]) expectLiteralDenyCovers(denies, join(project, entry));
    for (const path of [marker, join(marker, "modules"), join(marker, "modules", "inner")]) expect(nativeDenyRows(denies)).not.toContain(path);
    for (const path of [join(marker, "hooks"), join(marker, "config")]) expect(nativeDenyRows(denies)).toContain(path);
    // The macOS patterns cover submodule stores.
    if (process.platform !== "darwin") for (const entry of ["hooks", "config"]) expect(nativeDenyRows(denies)).toContain(join(marker, "modules", "inner", entry));
  });

  it.each([".bashrc", ".zshrc", ".profile", ".bash_profile", ".zprofile"])("keeps the host-home %s in the existing sensitive floor only", (entry) => {
    expect(getDefaultSensitiveWriteDenyPaths()).toContain(join(root, entry));
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([join(root, "project")]).denyWrite)).not.toContain(join(root, entry));
  });

  it("takes settings, rules, approvals and policy locations from their stores", () => {
    const userData = join(root, "desktop-data");
    const denies = buildMandatorySandboxWritePolicy([root], userData).denyWrite;
    for (const path of [
      settingsFilePath(), secretsFilePath(userData), permissionSettingsPath(), permissionsFilePath(),
      userPolicyPath(), getAdminPolicyPath(), egressGrantFilePath(), userApprovalFilePath(), dirname(projectRulesDirectory(join(root, "ave"))),
    ]) expectLiteralDenyCovers(denies, path);
  });

  it("keeps the entry and canonical target of a linked project", () => {
    const target = join(root, "target");
    mkdirSync(target);
    const link = join(root, "linked");
    symlinkSync(target, link, "dir");
    const denies = buildMandatorySandboxWritePolicy([link]).denyWrite;
    if (process.platform === "linux") expect(nativeDenyRows(denies)).not.toContain(join(target, ".git"));
    else expect(nativeDenyRows(denies)).toContain(join(target, ".git"));
    expect(new Set(denies).size).toBe(denies.length);
  });

  it("allows ordinary metadata writes while denying execution and routing controls", () => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    for (const entry of ["hooks", "config", "config.worktree", "commondir", "gitdir", "objects/info/alternates", "objects/info/http-alternates", "branches", "remotes"]) {
      mkdirSync(dirname(join(marker, entry)), { recursive: true });
      if (["hooks", "branches", "remotes"].includes(entry)) mkdirSync(join(marker, entry));
      else writeFileSync(join(marker, entry), entry === "commondir" ? ".\n" : "existing control");
    }
    const policy = buildMandatorySandboxWritePolicy([root]);
    expect(policy.allowWrite).toEqual([root]);
    for (const entry of ["", "objects", "refs", "index", "HEAD", "logs", "COMMIT_EDITMSG", "info/attributes", "info/grafts"]) {
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(marker, entry));
    }
    for (const entry of ["hooks", "config", "config.worktree", "commondir", "gitdir", "objects/info/alternates", "objects/info/http-alternates", "branches", "remotes"]) {
      expect(nativeDenyRows(policy.denyWrite)).toContain(join(marker, entry));
    }
    expect(nativeDenyRows(policy.denyWrite)).not.toContain("/**/.[gG][iI][tT]");
  });

  it.each(["linux", "win32"] as const)("protects the controls of submodules and of linked worktrees on %s", platform => {
    const marker = join(root, ".git");
    const module = join(marker, "modules", "group", "inner");
    const worktree = join(marker, "worktrees", "linked");
    for (const directory of [marker, module, worktree]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "HEAD"), "ref: refs/heads/main\n");
      for (const entry of ["hooks", "config", "config.worktree", "commondir", "gitdir"]) {
        if (entry === "hooks") mkdirSync(join(directory, entry));
        else writeFileSync(join(directory, entry), entry === "commondir" ? ".\n" : "existing control");
      }
    }
    const policy = withPlatform(platform, () => buildMandatorySandboxWritePolicy([root]));
    for (const directory of [marker, module]) {
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(directory);
      for (const entry of ["hooks", "config", "config.worktree", "commondir", "gitdir"]) {
        expect(nativeDenyRows(policy.denyWrite)).toContain(join(directory, entry));
      }
    }
    expect(nativeDenyRows(policy.denyWrite)).not.toContain(worktree);
    for (const entry of ["config.worktree", "commondir", "gitdir"]) expect(nativeDenyRows(policy.denyWrite)).toContain(join(worktree, entry));
  });

  it.each(["linux", "win32"] as const)("keeps a run's workspace anchor and the pins of a repository off a stage that can write the repository on %s", platform => {
    const marker = join(root, ".git");
    const worktree = join(marker, "worktrees", "linked");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(join(marker, "ave-pins"));
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(worktree, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(worktree, "commondir"), "../..\n");
    writeFileSync(join(worktree, "ave.id"), "");
    const policy = withPlatform(platform, () => buildMandatorySandboxWritePolicy([root]));
    expect(nativeDenyRows(policy.denyWrite)).toEqual(expect.arrayContaining([join(marker, "ave-pins"), join(worktree, "ave.id")]));
    expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(marker, "ave.id"));
    expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(worktree, "ave-pins"));
    const darwin = (withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite ?? []).map(entry => typeof entry === "string" ? entry : entry.path);
    expect(darwin).toEqual(expect.arrayContaining([
      "/**/.[gG][iI][tT]/[aA][vV][eE]-[pP][iI][nN][sS]",
      "/**/.[gG][iI][tT]/[mM][oO][dD][uU][lL][eE][sS]/**/[aA][vV][eE]-[pP][iI][nN][sS]",
      "/**/.[gG][iI][tT]/[wW][oO][rR][kK][tT][rR][eE][eE][sS]/*/[aA][vV][eE].[iI][dD]",
    ]));
    expect(darwin.filter(row => row.endsWith("[aA][vV][eE]-[pP][iI][nN][sS]") || row.endsWith("[aA][vV][eE].[iI][dD]")).filter(row => row.startsWith("/**/"))).toHaveLength(6);
  });

  it.each(["darwin", "linux", "win32"] as const)("keeps the anchor of a submodule's worktree off a stage that can write the repository on %s", platform => {
    const marker = join(root, ".git");
    const stores = [join(marker, "modules", "sub"), join(marker, "worktrees", "linked", "modules", "sub")];
    for (const directory of [marker, join(marker, "worktrees", "linked"), ...stores, ...stores.map(store => join(store, "worktrees", "w"))]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "HEAD"), "ref: refs/heads/main\n");
      if (stores.includes(directory)) writeFileSync(join(directory, "config"), "");
    }
    const anchors = stores.map(store => join(store, "worktrees", "w", "ave.id"));
    for (const anchor of anchors) {
      writeFileSync(join(anchor, "..", "commondir"), "../..\n");
      writeFileSync(anchor, "");
    }
    const rows = nativeDenyRows(withPlatform(platform, () => buildMandatorySandboxWritePolicy([root])).denyWrite) ?? [];
    // The macOS patterns start at "/", so a Windows host running the darwin case matches without its drive.
    const covered = (path: string) => rows.some(row => typeof row === "string" && (path === row || path.startsWith(`${row}/`) || matchesGlob(path.slice(parse(path).root.length - 1), row)));
    expect(anchors.filter(anchor => !covered(anchor))).toEqual([]);
  });

  it.each(["win32", "linux"] as const)("keeps the pins of stores under a folder named worktrees and the anchor of a stage's own admin folder on %s", platform => {
    const head = (directory: string) => { mkdirSync(directory, { recursive: true }); for (const [name, text] of [["HEAD", "ref: refs/heads/main\n"], ["config", ""]] as const) writeFileSync(join(directory, name), text); };
    const marker = join(root, ".git");
    const moduleStore = join(marker, "modules", "worktrees", "foo");
    const nestedModuleStore = join(marker, "modules", "group", "worktrees", "bar");
    const separate = join(root, "worktrees", "proj.git");
    const separateAdmin = join(separate, "worktrees", "w1");
    const stageAdmin = join(marker, "worktrees", "stage");
    // Linux denies only existing controls, so both names exist everywhere.
    for (const directory of [marker, moduleStore, nestedModuleStore, separate, separateAdmin, stageAdmin]) {
      head(directory);
      mkdirSync(join(directory, "ave-pins"));
      writeFileSync(join(directory, "ave.id"), "");
    }
    writeFileSync(join(separateAdmin, "commondir"), "../..\n");
    writeFileSync(join(stageAdmin, "commondir"), "../..\n");
    const app = join(root, "app");
    mkdirSync(app);
    writeFileSync(join(app, ".git"), `gitdir: ${separate}\n`);
    const stage = join(root, "stage");
    mkdirSync(stage);
    writeFileSync(join(stage, ".git"), `gitdir: ${stageAdmin}\n`);
    for (const roots of [[stage], [root, app]]) {
      const rows = nativeDenyRows(withPlatform(platform, () => buildMandatorySandboxWritePolicy(roots)).denyWrite);
      if (roots[0] === stage) {
        expect(rows).toContain(join(stageAdmin, "ave.id"));
        expect(rows).not.toContain(join(stageAdmin, "ave-pins"));
        expect(rows).toContain(join(marker, "ave-pins"));
        continue;
      }
      for (const store of [marker, moduleStore, nestedModuleStore, separate]) {
        expect(rows).toContain(join(store, "ave-pins"));
        expect(rows).not.toContain(join(store, "ave.id"));
      }
      for (const admin of [separateAdmin, stageAdmin]) {
        expect(rows).toContain(join(admin, "ave.id"));
        expect(rows).not.toContain(join(admin, "ave-pins"));
      }
    }
  });

  it("keeps missing Linux Git controls absent while retaining application and startup denies", () => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(marker, "config"), "existing control");
    const policy = withPlatform("linux", () => buildMandatorySandboxWritePolicy([root]));
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(marker, "config"));
    for (const entry of ["commondir", "gitdir", "hooks", "config.worktree", "info/attributes", "modules", "worktrees"]) {
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(join(marker, entry));
      expect(filesystem.existsSync(join(marker, entry))).toBe(false);
    }
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(root, ".bashrc"));
    expect(nativeDenyRows(policy.denyWrite)).toContain(permissionSettingsPath());
  });

  it("protects existing controls in Linux partial markers while preserving macOS attributes policy", () => {
    const marker = join(root, ".git");
    mkdirSync(join(marker, "hooks"), { recursive: true });
    mkdirSync(join(marker, "info"));
    writeFileSync(join(marker, "info", "attributes"), "existing attributes");
    const linux = withPlatform("linux", () => buildMandatorySandboxWritePolicy([root]));
    expect(nativeDenyRows(linux.denyWrite)).toContain(join(marker, "hooks"));
    expect(nativeDenyRows(linux.denyWrite)).toContain(join(marker, "info", "attributes"));
    const mac = withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root]));
    expect(nativeDenyRows(mac.denyWrite)).not.toContain(join(marker, "info", "attributes"));
  });

  it("revokes Linux grants that could replace a nested repository control link", () => {
    const project = join(root, "project");
    const child = join(project, "work");
    const sibling = join(root, "sibling");
    const marker = join(project, ".git");
    const target = join(root, "control-target");
    for (const directory of [marker, child, sibling]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(target, "[core]\n");
    symlinkSync(target, join(marker, "config"));
    const policy = withPlatform("linux", () => buildMandatorySandboxWritePolicy([root, project, child, sibling]));
    expect(policy.allowWrite).toEqual([child, sibling]);
  });

  it("classifies worktree descendants separately from bare and non-repository roots", () => {
    const project = join(root, "project");
    const child = join(project, "src", "nested");
    const bare = join(root, "bare");
    const linked = join(root, "linked");
    const invalid = join(root, "invalid");
    for (const directory of [join(project, ".git"), child, bare, linked, invalid]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(linked, ".git"), `gitdir: ${join(project, ".git")}\n`);
    writeFileSync(join(invalid, ".git"), "not a repository pointer\n");
    expect(findNonRepositoryWriteRoots([root, project, child, bare, linked, invalid])).toEqual([root, bare, invalid]);
  });

  it("denies absent bare-layout entries on macOS without creating Linux mount targets", () => {
    const mac = withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root]));
    const linux = withPlatform("linux", () => buildMandatorySandboxWritePolicy([root]));
    for (const entry of ["HEAD", "objects", "refs", "config"]) {
      expect(nativeDenyRows(mac.denyWrite)).toContain(join(root, entry));
      expect(nativeDenyRows(linux.denyWrite)).not.toContain(join(root, entry));
    }
    writeFileSync(join(root, "HEAD"), "ref: refs/heads/main\n");
    expect(nativeDenyRows(withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).toContain(join(root, "hooks"));
    expect(nativeDenyRows(withPlatform("linux", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).not.toContain(join(root, "hooks"));
  });

  it.runIf(process.platform !== "win32")(
    "revokes only Linux grants that can replace linked startup entries",
    () => {
      const ancestor = join(root, "grants");
      const protectedRoot = join(ancestor, "project");
      const child = join(protectedRoot, "work");
      const sibling = join(ancestor, "sibling");
      const targets = join(root, "targets");
      for (const directory of [child, sibling, targets]) mkdirSync(directory, { recursive: true });
      const controls = [".bashrc", ".bash_profile", ".gitconfig"].map((entry) => {
        const link = join(protectedRoot, entry);
        const target = join(targets, entry.slice(1));
        writeFileSync(target, "protected");
        symlinkSync(target, link);
        return { link, target };
      });
      const writeRoots = [ancestor, protectedRoot, child, sibling];

      expect(withPlatform("darwin", () => buildMandatorySandboxWritePolicy(writeRoots).allowWrite))
        .toEqual(writeRoots);
      const linux = withPlatform("linux", () => buildMandatorySandboxWritePolicy(writeRoots));
      expect(linux.allowWrite).toEqual([child, sibling]);
      for (const { link, target } of controls) {
        expect(nativeDenyRows(linux.denyWrite)).toEqual(expect.arrayContaining([link, target]));
        expect(nativeDenyRows(linux.denyWrite)).not.toContainEqual({ path: link, literal: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "uses a supplied floor routing link only to revoke covering Linux grants",
    () => {
      const ancestor = join(root, "floor-grants");
      const grant = join(ancestor, "project");
      const child = join(grant, "work");
      const sibling = join(ancestor, "sibling");
      const target = join(root, "synthetic-floor-target");
      const floor = join(grant, "synthetic-floor");
      for (const directory of [child, sibling]) mkdirSync(directory, { recursive: true });
      writeFileSync(target, "protected");
      symlinkSync(target, floor);

      const policy = withPlatform("linux", () =>
        buildMandatorySandboxWritePolicy([ancestor, grant, child, sibling], undefined, [floor]));
      expect(policy.allowWrite).toEqual([child, sibling]);
      expect(nativeDenyRows(policy.denyWrite)).not.toContainEqual({ path: floor, literal: true });
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(floor);
      expect(nativeDenyRows(policy.denyWrite)).not.toContain(target);
    },
  );

  it.runIf(process.platform === "linux")("keeps distinct NFC and NFD grant spellings as distinct directories", () => {
    const nfc = join(root, "caf\u00e9");
    const nfd = join(root, "cafe\u0301");
    mkdirSync(nfc);
    mkdirSync(nfd);
    const nfdPolicy = buildMandatorySandboxWritePolicy([nfd]);
    expect(nfdPolicy.allowWrite).toEqual([nfd]);
    expect(nativeDenyRows(nfdPolicy.denyWrite)).not.toContain(join(nfc, ".git"));
    expect(buildMandatorySandboxWritePolicy([nfd, nfc]).allowWrite).toEqual([nfd, nfc]);
  });

  it.runIf(process.platform !== "win32")("keeps a POSIX backslash as a filename character in a grant", () => {
    const backslash = join(root, "project\\literal");
    const slash = join(root, "project", "literal");
    mkdirSync(backslash);
    mkdirSync(slash, { recursive: true });
    const backslashPolicy = buildMandatorySandboxWritePolicy([backslash]);
    expect(backslashPolicy.allowWrite).toEqual([backslash]);
    if (process.platform === "linux") expect(nativeDenyRows(backslashPolicy.denyWrite)).not.toContain(join(backslash, ".git"));
    else expect(nativeDenyRows(backslashPolicy.denyWrite)).toContain(join(backslash, ".git"));
    expect(nativeDenyRows(backslashPolicy.denyWrite)).not.toContain(join(slash, ".git"));
    expect(buildMandatorySandboxWritePolicy([backslash, slash]).allowWrite).toEqual([backslash, slash]);
  });

  it("bounds missing ancestry and Linux routing components independently", () => {
    // The deepest protected root entry (`.idea/workspace.xml`) adds two components.
    const withinMissingLimit = join(root, ...Array.from({ length: 62 }, (_, index) => `missing-${index}`));
    const beyondMissingLimit = join(withinMissingLimit, "missing-62");
    const buildWithoutLinuxRouting = (path: string) => process.platform === "win32"
      ? buildMandatorySandboxWritePolicy([path])
      : withPlatform("darwin", () => buildMandatorySandboxWritePolicy([path]));
    expect(buildWithoutLinuxRouting(withinMissingLimit).allowWrite).toEqual([withinMissingLimit]);
    expect(() => buildWithoutLinuxRouting(beyondMissingLimit)).toThrow("missing ancestor limit");

    if (process.platform === "win32") return;
    const existingComponents = root.split(sep).filter(Boolean).length;
    const linuxMissingLimit = 64 - existingComponents - 2;
    const withinRoutingLimit = join(root, ...Array.from(
      { length: linuxMissingLimit },
      (_, index) => `routing-${index}`,
    ));
    const beyondRoutingLimit = join(withinRoutingLimit, "routing-overflow");
    expect(withPlatform("linux", () => buildMandatorySandboxWritePolicy([withinRoutingLimit]).allowWrite))
      .toEqual([withinRoutingLimit]);
    expect(() => withPlatform("linux", () => buildMandatorySandboxWritePolicy([beyondRoutingLimit])))
      .toThrow("component limit");
  });

  it.runIf(process.platform === "darwin")("admits a workspace with 66 existing directory components", async () => {
    const project = join(root, ...Array<string>(66).fill("d"));
    mkdirSync(project, { recursive: true });
    expect(buildSeatbeltSandboxWritePolicy([project]).allowWrite).toEqual([project]);
    const missing = join(project, ...Array<string>(65).fill("d"));
    expect(() => buildSeatbeltSandboxWritePolicy([missing])).toThrow("missing ancestor limit");
  });

  it("denies linked gitdir, common metadata and their pointer files beyond the admitted root", () => {
    const checkout = join(root, "checkout");
    const gitDir = join(root, "metadata", "worktree");
    const common = join(root, "common");
    mkdirSync(checkout);
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(common);
    writeFileSync(join(gitDir, "config"), "existing control");
    writeFileSync(join(common, "config"), "existing control");
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, "commondir"), "../../common\n");
    const denies = buildMandatorySandboxWritePolicy([checkout]).denyWrite;
    for (const directory of [gitDir, common]) {
      expect(nativeDenyRows(denies)).not.toContain(directory);
      expect(nativeDenyRows(denies)).toContain(join(directory, "config"));
    }
  });

  it.runIf(process.platform !== "win32")("resolves link and parent operands before git metadata targets", () => {
    const checkout = join(root, "checkout");
    const external = join(root, "external");
    const gitDir = join(external, "metadata");
    const commonRoot = join(root, "shared");
    const commonDir = join(commonRoot, "common");
    const independent = join(external, "independent");
    mkdirSync(checkout);
    mkdirSync(join(external, "nested"), { recursive: true });
    mkdirSync(gitDir);
    mkdirSync(join(commonRoot, "nested"), { recursive: true });
    mkdirSync(commonDir);
    mkdirSync(independent);
    const metadataLink = join(external, "metadata-link");
    symlinkSync(join(external, "nested"), metadataLink, "dir");
    symlinkSync(join(commonRoot, "nested"), join(gitDir, "common-link"), "dir");
    writeFileSync(join(checkout, ".git"), `gitdir: ${metadataLink}/../metadata\n`);
    writeFileSync(join(gitDir, "commondir"), "common-link/../common\n");
    const policy = buildMandatorySandboxWritePolicy([root, checkout, external, independent]);
    const denies = policy.denyWrite;
    expect(nativeDenyRows(denies)).not.toContain(gitDir);
    expect(nativeDenyRows(denies)).not.toContain(commonDir);
    if (process.platform !== "linux") {
      expect(nativeDenyRows(denies)).toContain(join(gitDir, "config"));
      expect(nativeDenyRows(denies)).toContain(join(commonDir, "config"));
    }
    const routingPins = [metadataLink, join(gitDir, "common-link")]
      .map(path => ({ path, literal: true } as const));
    for (const routingPin of routingPins) {
      if (process.platform === "linux") expect(nativeDenyRows(denies)).not.toContainEqual(routingPin);
      else expect(nativeDenyRows(denies)).toContainEqual(routingPin);
    }
    expect(nativeDenyRows(denies)).not.toContain(join(checkout, "metadata"));
    const linuxGrants = [checkout, independent];
    expect(policy.allowWrite).toEqual(process.platform === "linux"
      ? linuxGrants
      : [root, checkout, external, independent]);
    const linuxPolicy = withPlatform("linux", () =>
      buildMandatorySandboxWritePolicy([root, checkout, external, independent]));
    expect(linuxPolicy.allowWrite).toEqual(linuxGrants);
    // These targets are outside every retained writable grant, so the default read-only filesystem protects them without a deny mount.
    for (const directory of [gitDir, commonDir]) {
      expect(linuxGrants.some(grant => isGrantPathWithin(grant, directory))).toBe(false);
      expect(nativeDenyRows(linuxPolicy.denyWrite)).not.toContain(join(directory, "config"));
    }
    for (const routingPin of routingPins) expect(nativeDenyRows(linuxPolicy.denyWrite)).not.toContainEqual(routingPin);
  });

  it.each(["gitdir", "commondir"])("rejects non-roundtrippable UTF-8 in %s metadata", (kind) => {
    const marker = join(root, ".git");
    const invalid = Buffer.from([0x66, 0x6f, 0x80, 0x6f, 0x0a]);
    if (kind === "gitdir") {
      writeFileSync(marker, Buffer.concat([Buffer.from("gitdir: "), invalid]));
    } else {
      mkdirSync(marker);
      writeFileSync(join(marker, "commondir"), invalid);
    }
    expect(() => buildMandatorySandboxWritePolicy([root])).toThrow("valid UTF-8");
  });

  it("rejects oversized or linked common-directory metadata instead of omitting its target", () => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "commondir"), "x".repeat(65_537));
    expect(() => buildMandatorySandboxWritePolicy([root]).denyWrite).toThrow("metadata");
    rmSync(join(marker, "commondir"));
    writeFileSync(join(root, "pointer"), "common");
    symlinkSync(join(root, "pointer"), join(marker, "commondir"));
    expect(() => buildMandatorySandboxWritePolicy([root]).denyWrite).toThrow();
  });

  // Exercises the identity check on hosts without O_NOFOLLOW.
  it.skipIf(filesystem.constants.O_NOFOLLOW !== undefined)("rejects common-directory metadata replaced between inspection and open", () => {
    const marker = join(root, ".git");
    const pointer = join(marker, "commondir");
    const replacement = join(root, "replacement");
    mkdirSync(marker);
    writeFileSync(pointer, "common");
    writeFileSync(replacement, "common");
    const open = filesystem.openSync;
    vi.spyOn(filesystem, "openSync").mockImplementation((...args) => {
      if (args[0] === pointer) filesystem.renameSync(replacement, pointer);
      return open(...args);
    });
    expect(() => buildMandatorySandboxWritePolicy([root])).toThrow("metadata changed during discovery");
  });

  // 2^53 and 2^53 + 1 are equal as Numbers, so only a bigint comparison sees the swap.
  it.skipIf(filesystem.constants.O_NOFOLLOW !== undefined)("rejects common-directory metadata whose file ID differs only beyond Number precision", () => {
    const marker = join(root, ".git");
    const pointer = join(marker, "commondir");
    mkdirSync(marker);
    writeFileSync(pointer, "common");
    const withIno = <T extends object>(stats: T, ino: number | bigint): T => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino });
    const lstat = filesystem.lstatSync;
    const open = filesystem.openSync;
    const fstat = filesystem.fstatSync;
    let pointerFd: number | undefined;
    vi.spyOn(filesystem, "lstatSync").mockImplementation(((path: string, options?: { bigint?: boolean }) => {
      const stats = lstat(path, options);
      if (path !== pointer || stats === undefined) return stats;
      return withIno(stats, options?.bigint ? 2n ** 53n : 2 ** 53);
    }) as typeof filesystem.lstatSync);
    vi.spyOn(filesystem, "openSync").mockImplementation((...args) => {
      const fd = open(...args);
      if (args[0] === pointer) pointerFd = fd;
      return fd;
    });
    vi.spyOn(filesystem, "fstatSync").mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
      const stats = fstat(fd, options);
      if (fd !== pointerFd) return stats;
      return withIno(stats, options?.bigint ? 2n ** 53n + 1n : 2 ** 53);
    }) as typeof filesystem.fstatSync);
    expect(() => buildMandatorySandboxWritePolicy([root])).toThrow("metadata changed during discovery");
  });

  it("retains leading space in a valid common-directory name and rejects ambiguous pointers", () => {
    const gitDir = join(root, ".git");
    mkdirSync(gitDir);
    const common = join(gitDir, " common");
    mkdirSync(common);
    writeFileSync(join(common, "config"), "existing control");
    writeFileSync(join(gitDir, "commondir"), " common\n");
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([root]).denyWrite)).toContain(join(common, "config"));
    rmSync(gitDir, { recursive: true });
    writeFileSync(gitDir, "gitdir: planted\nother\n");
    expect(() => buildMandatorySandboxWritePolicy([root]).denyWrite).toThrow("directory pointer");
  });

  it.each(
    (["gitdir", "commondir"] as const).flatMap(kind => [
      { kind, label: "ASCII space", suffix: " " },
      { kind, label: "tab", suffix: "\t" },
      { kind, label: "NBSP", suffix: "\u00a0" },
    ]),
  )("preserves a trailing $label in a macOS $kind target", ({ kind, label, suffix }) => {
    const marker = join(root, ".git");
    const target = join(root, `${kind}-${label}${suffix}`);
    if (kind === "gitdir") {
      writeFileSync(marker, `gitdir: ${target}\r\n`);
    } else {
      mkdirSync(marker);
      writeFileSync(join(marker, "commondir"), `${target}\r\n`);
    }
    expect(nativeDenyRows(withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).toContain(target);
  });

  it("treats absent gitdir and common targets with pattern characters as literal entries", () => {
    const marker = join(root, ".git");
    const target = join(root, "metadata-[*?]-absent");
    writeFileSync(marker, `gitdir: ${target}\n`);
    expect(nativeDenyRows(withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).toContainEqual({ path: target, literal: true });
    rmSync(marker);
    mkdirSync(marker);
    writeFileSync(join(marker, "commondir"), `${target}\n`);
    expect(nativeDenyRows(withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).toContainEqual({ path: target, literal: true });
  });

  it.each(["gitdir", "commondir"] as const)("denies the first missing component of an absent %s target", (kind) => {
    const marker = join(root, ".git");
    const storage = join(root, `${kind}-storage`);
    const firstMissing = join(storage, "missing");
    const target = join(firstMissing, "metadata");
    mkdirSync(storage);
    if (kind === "gitdir") {
      writeFileSync(marker, `gitdir: ${target}\n`);
    } else {
      mkdirSync(marker);
      writeFileSync(join(marker, "commondir"), `${target}\n`);
    }
    const denies = withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite;
    expect(nativeDenyRows(denies)).toContain(firstMissing);
    expectLiteralDenyCovers(denies, target);
    expect(nativeDenyRows(denies)).not.toContain(storage);
    const snapshot = withPlatform("linux", () => buildMandatorySandboxWritePolicy([root])).gitControlSnapshot;
    expect(snapshot?.absent).toContain(firstMissing);
  });

  // Win32 and Git for Windows resolve ".." lexically, so a missing component cannot later redirect it; the ambiguity is POSIX-only.
  it.skipIf(process.platform === "win32")("rejects unresolved parent traversal in a missing gitdir target", () => {
    const marker = join(root, ".git");
    const storage = join(root, "gitdir-storage");
    mkdirSync(storage);
    const target = `${storage}${sep}missing${sep}..${sep}metadata`;
    writeFileSync(marker, `gitdir: ${target}\n`);
    expect(() => buildMandatorySandboxWritePolicy([root])).toThrow("unresolved parent traversal");
  });

  // Win32 and Git for Windows resolve ".." lexically, so a missing component cannot later redirect it; the ambiguity is POSIX-only.
  it.skipIf(process.platform === "win32")("rejects unresolved parent traversal in a missing commondir target", () => {
    const marker = join(root, ".git");
    const storage = join(root, "commondir-storage");
    mkdirSync(storage);
    const target = `${storage}${sep}missing${sep}..${sep}metadata`;
    mkdirSync(marker);
    writeFileSync(join(marker, "commondir"), `${target}\n`);
    expect(() => buildMandatorySandboxWritePolicy([root])).toThrow("unresolved parent traversal");
  });

  it("ignores repositories behind directory links and refuses a linked marker file", () => {
    const project = join(root, "project");
    const external = join(root, "external");
    mkdirSync(project);
    mkdirSync(join(external, ".git"), { recursive: true });
    symlinkSync(external, join(project, "outside"), "dir");
    expect(nativeDenyRows(buildMandatorySandboxWritePolicy([project]).denyWrite)).not.toContain(join(external, ".git", "config"));
    writeFileSync(join(external, "pointer"), "gitdir: metadata\n");
    symlinkSync(join(external, "pointer"), join(project, ".git"));
    expect(() => buildMandatorySandboxWritePolicy([project]).denyWrite).toThrow("markers are unsupported");
  });

  it("shares metadata byte limits across all admitted roots", () => {
    const roots = Array.from({ length: 17 }, (_, index) => join(root, `project-${index}`));
    const pointer = "gitdir: metadata".padEnd(65_536, "\n");
    for (const project of roots) {
      mkdirSync(project);
      writeFileSync(join(project, ".git"), pointer);
    }
    expect(() => buildMandatorySandboxWritePolicy(roots).denyWrite).toThrow("metadata budget exhausted");
  });

  it("finishes short metadata reads and refuses an early EOF instead of accepting a truncated pointer", async () => {
    const target = join(root, "actual-metadata");
    writeFileSync(join(root, ".git"), `gitdir: ${target}\n`);
    const { readSync: read } = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(filesystem.readSync).mockImplementation(((fd, buffer, offset, length, position) =>
      read(fd, buffer, offset, Math.min(length, 3), position)) as typeof filesystem.readSync);
    expect(nativeDenyRows(withPlatform("darwin", () => buildMandatorySandboxWritePolicy([root])).denyWrite)).toContain(target);
    expect(vi.mocked(filesystem.readSync).mock.calls.length).toBeGreaterThan(2);
    let calls = 0;
    vi.mocked(filesystem.readSync).mockImplementation(((fd, buffer, offset, length, position) =>
      calls++ === 0 ? read(fd, buffer, offset, Math.min(length, 10), position) : 0) as typeof filesystem.readSync);
    expect(() => buildMandatorySandboxWritePolicy([root]).denyWrite).toThrow("metadata changed during discovery");
  });

  it("refuses aggregate metadata growth with actionable folder guidance", () => {
    const grants = Array.from({ length: 48 }, (_, index) => join(root, `project-${index}-${"x".repeat(100)}`));
    for (const grant of grants) {
      mkdirSync(join(grant, ".git"), { recursive: true });
      writeFileSync(join(grant, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    expect(() => withPlatform("darwin", () => buildMandatorySandboxWritePolicy(grants)))
      .toThrow(t("sandboxPolicy.tooLarge"));
  });

  it.each([65_536, 65_537])("bounds the POSIX serialized policy at %i bytes independently of discovery", bytes => {
    const target = `/p/${"x".repeat(bytes - 7)}`;
    expect(Buffer.byteLength(JSON.stringify([target]))).toBe(bytes);
    const check = () => withPlatform("darwin", () => assertSandboxWritePolicySize([target], new Set([target])));
    if (bytes === 65_536) expect(check).not.toThrow();
    else expect(check).toThrow(t("sandboxPolicy.tooLarge"));
  });

  it("bounds Windows discovery independently of the ACL policy size", () => {
    const mandatory = Array.from({ length: 160 }, (_, index) => `D:/fixed/${index}-`.padEnd(253, "x"));
    const discovered = Array.from({ length: 128 }, (_, index) => `D:/discovered/${index}-`.padEnd(253, "x"));
    const atLimit = discovered.map((path, index) => index === 0 ? path.slice(0, -1) : path);
    const floor = new Set(mandatory);
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(32_768);
    expect(Buffer.byteLength(JSON.stringify(discovered))).toBe(32_769);
    expect(Buffer.byteLength(JSON.stringify([...mandatory, ...atLimit]))).toBeGreaterThan(65_536);
    const check = (entries: string[]) => withPlatform("win32", () => assertSandboxWritePolicySize([...mandatory, ...entries], floor));
    expect(() => check(atLimit)).not.toThrow();
    expect(() => check(discovered)).toThrow(t("sandboxPolicy.tooLarge"));
  });

  it("overflows discovery even with a two-character simulated temp root", () => {
    const simulatedTemp = "/p";
    const entries = Array.from({ length: 48 }, (_, index) =>
      ["config", "config.worktree", "hooks", "commondir", "gitdir", "remotes", "branches"].map(name =>
        `${simulatedTemp}/project-${index}-${"x".repeat(100)}/.git/${name}`)).flat();
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeGreaterThan(32_768);
    expect(() => assertSandboxWritePolicySize(entries, new Set())).toThrow(t("sandboxPolicy.tooLarge"));
  });

  it.each(["en", "ko"] as const)("localizes policy overflow guidance in %s", locale => {
    const previous = getLocale();
    try {
      setLocale(locale);
      expect(() => assertSandboxWritePolicySize(["x".repeat(65_536)], new Set()))
        .toThrow(locale === "en" ? "grant fewer or narrower write folders" : "쓰기 허용 폴더 수를 줄이거나");
    } finally { setLocale(previous); }
  });

  it.each(["en", "ko"] as const)("points at configured denies when they dominate overflow in %s", locale => {
    const previous = getLocale();
    try {
      setLocale(locale);
      const entries = Array.from({ length: 800 }, (_, index) => `/p/${index}-${"x".repeat(100)}`);
      expect(() => withPlatform("darwin", () => buildSandboxConfig({ denyWrite: entries })))
        .toThrow(t("sandboxPolicy.configuredDeniesTooLarge"));
      expect(() => withPlatform("darwin", () => assertSandboxWritePolicySize(entries, undefined, entries.slice(0, 1))))
        .toThrow(t("sandboxPolicy.tooLarge"));
    } finally { setLocale(previous); }
  });

  it.each(["gitdir", "commondir"])("keeps a linked %s deny beside a write grant that holds the metadata", (kind) => {
    const broad = join(root, "broad");
    const checkout = join(root, "workspace", "checkout");
    const metadata = join(broad, "metadata");
    const gitDir = kind === "gitdir" ? metadata : join(metadata, "worktree");
    mkdirSync(join(metadata, "hooks"), { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitDir}\n`);
    if (kind === "commondir") writeFileSync(join(gitDir, "commondir"), "..\n");
    const policy = buildMandatorySandboxWritePolicy([broad, checkout]);
    expect(policy.allowWrite).toEqual([broad, checkout]);
    expect(nativeDenyRows(policy.denyWrite)).toContain(join(metadata, "hooks"));
  });

  describe("the project's own repository only", () => {
    const platforms = ["darwin", "linux", "win32"] as const;
    const head = (directory: string) => {
      mkdirSync(join(directory, "hooks"), { recursive: true });
      writeFileSync(join(directory, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(directory, "config"), "");
      return directory;
    };
    const build = (platform: typeof platforms[number], roots: string[]) => withPlatform(platform, () => {
      const policy = buildMandatorySandboxWritePolicy(roots);
      const containers = policy.closedGitContainers.map(({ path }) => path);
      const openStores = policy.closedGitContainers.flatMap(container => container.openStores);
      const rows = nativeDenyRows(policy.denyWrite) ?? [];
      // Refused to a command: a denied name, or a place in a closed container and in none of its open stores. macOS has patterns too.
      const refused = (path: string): boolean => {
        const covers = (parent: string) => path === parent || path.startsWith(parent + sep);
        const nearest = [...containers, ...openStores].filter(covers).toSorted((left, right) => right.length - left.length)[0];
        return rows.some(row => typeof row === "string" && covers(row)) || nearest !== undefined && containers.includes(nearest)
          || platform === "darwin" && policy.denyWrite.some(row => typeof row === "string" && row.startsWith("/**/") && matchesGlob(path.slice(parse(path).root.length - 1), row));
      };
      return { ...policy, rows, containers, openStores, refused };
    });

    it.each(platforms)("never lists the project's folders on %s", platform => {
      const project = join(root, "project");
      const nested = head(join(project, "packages", "inner", ".git"));
      head(join(project, ".git"));
      mkdirSync(join(project, "node_modules", "package"), { recursive: true });
      const list = vi.spyOn(filesystem, "readdirSync");
      vi.mocked(filesystem.opendirSync).mockClear();
      const policy = build(platform, [project]);
      expect([...list.mock.calls, ...vi.mocked(filesystem.opendirSync).mock.calls].map(([path]) => String(path))).toEqual([]);
      expect(policy.allowWrite).toEqual([project]);
      expect(policy.rows).toContain(join(project, ".git", "hooks"));
      expect(policy.rows.filter(row => typeof row === "string" && row.startsWith(nested))).toEqual([]);
      if (platform === "darwin") expect(policy.rows).toContain("/**/.[gG][iI][tT]/[hH][oO][oO][kK][sS]");
    });

    it.each(platforms)("keeps a repository with 40 linked worktrees writable, from any checkout, on %s", platform => {
      const project = join(root, "project");
      const common = head(join(project, ".git"));
      const checkouts = Array.from({ length: 40 }, (_, index) => {
        const name = `feature-${index}-${"x".repeat(40)}`;
        const admin = head(join(common, "worktrees", name));
        writeFileSync(join(admin, "commondir"), "../..\n");
        writeFileSync(join(admin, "gitdir"), join(root, name, ".git"));
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, ".git"), `gitdir: ${admin}\n`);
        return { checkout: join(root, name), admin };
      });
      const [own, ...siblings] = checkouts;
      for (const checkout of [project, own!.checkout]) {
        const policy = build(platform, [checkout]);
        expect(policy.allowWrite).toEqual([checkout]);
        expect(policy.rows).toEqual(expect.arrayContaining([join(common, "hooks"), join(common, "config")]));
        if (checkout === project) for (const { admin } of siblings) for (const entry of ["gitdir", "commondir"]) expect(policy.refused(join(admin, entry)), entry).toBe(true);
        else {
          expect(policy.rows).toContain(join(checkout, ".git"));
          for (const entry of ["gitdir", "commondir"]) expect(policy.refused(join(own!.admin, entry)), entry).toBe(true);
        }
      }
    });

    it.each(platforms)("leaves the stores closed that do not fit, and the project writable, on %s", platform => {
      const common = head(join(root, ".git"));
      for (const [container, count] of [["worktrees", 200], ["modules", 200]] as const) {
        for (let index = 0; index < count; index++) head(join(common, container, `${index}-${"x".repeat(180)}`));
        // Read again for every store: all of them would spend the metadata budget and refuse every command.
        writeFileSync(join(root, ".gitconfig"), `[user]\n name = x\n${"# comment\n".repeat(600)}`);
        const policy = build(platform, [root]);
        expect(policy.allowWrite).toEqual([root]);
        expect(policy.containers).toEqual([join(common, container)]);
        expect(policy.openStores.length).toBeGreaterThan(0);
        expect(policy.openStores.length).toBeLessThan(count);
        for (let index = 0; index < count; index++) {
          const store = join(common, container, `${index}-${"x".repeat(180)}`);
          expect(policy.refused(join(store, "commondir")) || policy.gitControlSnapshot?.absent.has(join(store, "commondir")), store).toBe(true);
          expect(policy.refused(join(store, "index")), store).toBe(!policy.openStores.includes(store));
        }
        rmSync(join(common, container), { recursive: true });
      }
    });

    it.each(platforms)("keeps unrecognised Git folders read-only and known stores writable on %s", platform => {
      const common = head(join(root, ".git"));
      const store = head(join(common, "modules", "sub"));
      const grouped = head(join(common, "modules", "vendor", "lib"));
      const admin = head(join(common, "worktrees", "linked"));
      writeFileSync(join(store, "config"), `[core]\n hooksPath = ${JSON.stringify(join(root, "hooks"))}\n`);
      // Linux leaves an absent name to the check after the command.
      for (const place of [store, grouped, admin]) for (const name of ["config.worktree", "commondir"]) writeFileSync(join(place, name), "");
      const expected = build(platform, [root]);
      expect(expected.openStores.toSorted()).toEqual([store, grouped, admin].toSorted());
      for (const path of [join(store, "index"), join(grouped, "HEAD"), join(admin, "HEAD"), join(common, "index")]) expect(expected.refused(path), path).toBe(false);
      for (const path of [store, grouped, admin].flatMap(place => [join(place, "config.worktree"), join(place, "commondir")])
        .concat(join(root, "hooks"), join(common, "modules", "vendor", "HEAD"), join(common, "modules", "new"), join(common, "worktrees", "new"))) expect(expected.refused(path), path).toBe(true);
    });

    it.each(platforms)("protects the .git file and hook folder of submodule and worktree checkouts on %s", platform => {
      const common = head(join(root, ".git"));
      const store = head(join(common, "modules", "sub"));
      const admin = head(join(common, "worktrees", "linked"));
      writeFileSync(join(store, "config"), "[alias]\n worktree = !unrelated\n[core]\n worktree = ../../../packages/sub\n hooksPath = .husky\n");
      writeFileSync(join(admin, "gitdir"), `${join(root, "linked", ".git")}\n`);
      writeFileSync(join(admin, "config.worktree"), "[core]\n hooksPath = tools/hooks\n");
      const checkouts = [join(root, "packages", "sub"), join(root, "linked")] as const;
      for (const checkout of checkouts) {
        mkdirSync(checkout, { recursive: true });
        writeFileSync(join(checkout, ".git"), "gitdir: elsewhere\n");
      }
      expect(build(platform, [root]).rows).toEqual(expect.arrayContaining([
        ...checkouts.map(checkout => join(checkout, ".git")), join(checkouts[0], ".husky"), join(checkouts[1], "tools", "hooks"),
      ]));
      // Settings per worktree move the place of the checkout to the other file.
      writeFileSync(join(store, "config"), "[extensions]\n worktreeConfig = true\n");
      writeFileSync(join(store, "config.worktree"), "[core]\n worktree = ../../../packages/sub\n");
      expect(build(platform, [root]).rows).toContain(join(checkouts[0], ".git"));
      rmSync(join(store, "config.worktree"));
      // Outside the write roots nothing is looked up.
      writeFileSync(join(store, "config"), "[core]\n worktree = ../../../../outside\n hooksPath = .husky\n");
      const outside = resolve(root, "..", "outside");
      const lookup = vi.spyOn(filesystem, "lstatSync");
      expect(build(platform, [root]).rows.filter(row => typeof row === "string" && row.startsWith(outside))).toEqual([]);
      expect(lookup.mock.calls.filter(([path]) => String(path).startsWith(outside))).toEqual([]);
    });

    it("keeps a closed container read-only on Windows and its open stores writable, except their controls", () => {
      const common = "C:\\project\\.git";
      const store = `${common}\\modules\\vendor\\lib`;
      const ranked = rankMxcRowsBySpelling(buildPolicyModel({
        floors: [policyFloorRow(`${store}\\config`, "ro", "protected-name", true)], userGrants: [], extensionManifests: [],
        launchGrants: [policyGrantRow("C:\\project", "rw", "launch-grant", true), ...closedGitContainerRows([{ path: `${common}\\modules`, openStores: [store] }])],
      }), () => true);
      expect(ranked.readwrite.toSorted()).toEqual(["C:\\project", store]);
      expect(ranked.readonly.toSorted()).toEqual([`${common}\\modules`, `${store}\\config`]);
    });

    it.runIf(process.platform !== "win32")("mounts a closed container read-only on Linux, its open stores writable and their controls read-only", async () => {
      await prepareBirthTimeProbe();
      const common = head(join(root, ".git"));
      const store = head(join(common, "modules", "vendor", "lib"));
      const policy = build("linux", [root]);
      const model = buildPolicyModel({
        floors: policy.rows.map(row => policyFloorRow(typeof row === "string" ? row : row.path, "ro", "protected-name", true)), userGrants: [], extensionManifests: [],
        launchGrants: [policyGrantRow(root, "rw", "launch-grant", true), ...closedGitContainerRows(policy.closedGitContainers)],
      });
      const grants = rankPosixContainerRows(model, "bubblewrap", posixPolicyLookups(root, false));
      expect(grants.readwrite).toEqual(expect.arrayContaining([root, store]));
      expect(grants.readonly).toEqual(expect.arrayContaining([join(common, "modules"), join(store, "config"), join(store, "hooks")]));
      expect(grants.readwrite).not.toContain(join(common, "modules", "vendor"));
    });

    it.each(platforms)("applies shared hook settings to linked checkouts on %s", platform => {
      const common = head(join(root, ".git"));
      const store = head(join(common, "modules", "sub"));
      const expected: string[] = [];
      for (const [directory, name] of [[common, "linked"], [store, "sub-linked"]] as const) {
        writeFileSync(join(directory, "config"), "[core]\n hooksPath = tools/hooks\n");
        const admin = join(directory, "worktrees", name);
        mkdirSync(admin, { recursive: true });
        writeFileSync(join(admin, "commondir"), "../..\n");
        writeFileSync(join(admin, "gitdir"), `${join(root, name, ".git")}\n`);
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, ".git"), `gitdir: ${admin}\n`);
        expected.push(join(root, name, "tools", "hooks"));
      }
      expect(build(platform, [root]).rows).toEqual(expect.arrayContaining(expected));
    });

    it.each(platforms)("holds what the configuration of a submodule or linked worktree points to on %s", platform => {
      const common = head(join(root, ".git"));
      const admin = head(join(common, "worktrees", "linked"));
      writeFileSync(join(admin, "commondir"), "../..\n");
      const places = [
        [head(join(common, "modules", "sub")), "config"], [head(join(common, "modules", "group", "sub")), "config.worktree"],
        [head(join(common, "modules", "sub", "modules", "deep")), "config"],
        [head(join(admin, "modules", "sub")), "config"], [admin, "config.worktree"],
      ] as const;
      const target = (kind: string, index: number) => join(root, `${kind}-${index}`);
      for (const [index, [directory, file]] of places.entries()) {
        writeFileSync(target("included", index), `[core]\n hooksPath = ${JSON.stringify(target("inner", index))}\n`);
        writeFileSync(join(directory, file), `[core]\n hooksPath = ${JSON.stringify(target("hooks", index))}\n[include]\n path = ${JSON.stringify(target("included", index))}\n`);
      }
      const targets = places.flatMap((_, index) => ["hooks", "included", "inner"].map(kind => target(kind, index)));
      const policy = build(platform, [root]);
      expect(policy.allowWrite).toEqual([root]);
      expect(policy.rows).toEqual(expect.arrayContaining(targets));
      // Also for stores that stay closed because they no longer fit.
      for (let index = 0; index < 120; index++) head(join(common, "modules", `${index}-${"x".repeat(200)}`));
      const large = build(platform, [root]);
      expect(large.allowWrite).toEqual([root]);
      expect(large.openStores.length).toBeLessThan(120);
      expect(large.rows).toEqual(expect.arrayContaining(targets));
    });

    // 40 worktrees with 30 submodules, 1,500 submodules, and many folders beside one submodule.
    const large = (common: string): Record<string, () => void> => ({
      worktrees: () => {
        for (let index = 0; index < 40; index++) for (let inner = 0; inner < 30; inner++) head(join(common, "worktrees", `w${index}`, "modules", `library-${inner}`));
      },
      submodules: () => { for (let index = 0; index < 1_500; index++) head(join(common, "modules", `library-${index}`)); },
      folders: () => {
        head(join(common, "modules", "vendor", "lib"));
        for (let index = 0; index < 3_000; index++) mkdirSync(join(common, "modules", "vendor", `folder-${index}`));
      },
    });
    it.each(platforms.flatMap(platform => ["worktrees", "submodules", "folders"].map(kind => [platform, kind] as const)))(
      "withholds the project after a bounded read when it cannot read every store on %s (%s)", (platform, kind) => {
        const project = join(root, "project");
        const temporary = join(root, "temporary");
        mkdirSync(temporary);
        large(head(join(project, ".git")))[kind]?.();
        writeFileSync(join(root, ".gitconfig"), `[user]\n name = x\n${"# comment\n".repeat(600)}`);
        vi.mocked(filesystem.readSync).mockClear();
        const policy = build(platform, [project, temporary]);
        expect(vi.mocked(filesystem.readSync).mock.calls.length).toBeLessThan(2_000);
        expect(policy.allowWrite).toEqual([temporary]);
        expect(policy.narrowedWriteRoots).toEqual([{ root: project, reason: "git-stores" }]);
      });

    it("keeps the deny of a missing .git in a folder of a withheld project on Windows", () => {
      const project = join(root, "project"), sub = join(project, "sub");
      const { folders } = large(head(join(project, ".git")));
      folders?.();
      mkdirSync(sub);
      const policy = withPlatform("win32", () => buildMandatorySandboxWritePolicy([sub, project], undefined, [], [], undefined, project));
      expect(policy.allowWrite).toEqual([sub]);
      expect(policy.windowsVacantGitMarkers).toEqual([join(sub, ".git")]);
      expect(policy.denyWrite).toContain(join(sub, ".git"));
    });

    it.each(platforms)("keeps 5 linked worktrees with 10 submodules each writable on %s", platform => {
      const common = head(join(root, ".git"));
      const admins = Array.from({ length: 5 }, (_, index) => join(common, "worktrees", `w${index}`));
      for (const admin of admins) for (let inner = 0; inner < 10; inner++) head(join(admin, "modules", `library-${inner}`));
      const policy = build(platform, [root]);
      expect(policy.allowWrite).toEqual([root]);
      // The worktrees themselves stay usable.
      expect(policy.openStores).toEqual(expect.arrayContaining(admins));
      for (const admin of admins) expect(policy.refused(join(admin, "modules", "library-0", "config"))).toBe(true);
    });
  });
});
