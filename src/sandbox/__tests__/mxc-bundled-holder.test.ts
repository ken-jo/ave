/** `spawnMxcBundledHolder`: how an MCP server or hook becomes its own extension holder (design row 5). Row 2's native entry
 * is mocked; these tests pin the layout this adapter hands it and the named refusals it raises before admission. */
import { win32 as winPath } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIMULATED_MXC_RUNTIME_ROOT, SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { escapeRegExp } from "../../shared/escape-reg-exp.js";
import { assertSandboxWindowsExtensionPlan } from "../../shared/sandbox-capability-info.js";

const STAGING_PATH_PREFIX = `${SYNTHETIC_MXC_STAGING_PARENT}\\`;
const STAGING_PARENT_PATTERN = escapeRegExp(SYNTHETIC_MXC_STAGING_PARENT);
const STAGING_ROOT_PATTERN = new RegExp(String.raw`^${STAGING_PARENT_PATTERN}\\[0-9a-f]{32}$`, "u");
const STAGING_TREE_PATTERN = new RegExp(String.raw`^${STAGING_PARENT_PATTERN}\\[0-9a-f]{32}`, "u");

const state = vi.hoisted(() => ({
  plan: undefined as unknown,
  live: [] as string[],
  workspaces: [] as string[],
  registered: [] as string[],
  spawn: vi.fn(),
  files: new Set<string>(),
  dirs: new Set<string>(),
  replacedDirs: new Set<string>(),
  links: new Map<string, string>(),
  /** A path whose object cannot be told. */
  unresolved: undefined as string | undefined,
  removed: [] as string[],
  readonly: new Set<string>(),
  ops: [] as string[],
  asked: [] as string[],
  stagingRefusal: undefined as Error | undefined,
  unlinkFail: new Set<string>(),
  contents: new Map<string, string>(),
  stagingParentRefusal: undefined as Error | undefined,
  /** The call to `mxcStagingParent`, counted from 1, at which the refusal starts. */
  stagingParentRefusalFrom: 1,
  stagingParentCalls: 0,
  statePaths: [] as string[],
  renameFail: new Map<string, string>(),
  probe: vi.fn(),
}));

// The in-memory drive has no directory identities: recording the issued HOME is observed, not performed.
vi.mock("../../permissions/sandbox-home-registry.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-home-registry.js")>(),
  recordIssuedContainerHome: vi.fn(), forgetIssuedContainerHome: vi.fn(),
}));
vi.mock("../../permissions/confined-child.js", () => ({
  spawnMxcConfinedChild: (spec: unknown) => state.spawn(spec),
  spawnConfinedChild: vi.fn(),
  liveMxcHolderWritableRoots: () => state.live,
  assertMxcDescendantOutsideParent: () => {},
}));
vi.mock("../../permissions/sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  getExtensionBackendPlan: () => state.plan,
}));
vi.mock("../../permissions/workspace-authorized-roots.js", () => ({
  listAuthorizedWorkspaceRoots: () => state.workspaces, registeredWorkspaceRoots: () => state.registered.map(path => ({ path })),
}));
vi.mock("../../permissions/admitted-obligation.js", async original => ({
  ...await original<typeof import("../../permissions/admitted-obligation.js")>(),
  admitWindowsLookupPaths: (paths: readonly string[]) => new Map(paths.flatMap(path => {
    if (path === state.unresolved) return [];
    const normalized = winPath.normalize(path);
    const fold = (value: string) => winPath.normalize(value).toLowerCase();
    const link = [...state.links].find(([key]) => fold(normalized) === fold(key) || fold(normalized).startsWith(`${fold(key)}\\`));
    const target = link ? link[1] + normalized.slice(link[0].length) : normalized;
    const kind = [...state.files].some(file => fold(file) === fold(target)) ? "file" :
      [...state.dirs].some(directory => fold(directory) === fold(target)) ? "dir" : "missing";
    return [[path, { target, kind }]];
  })),
}));
vi.mock("../../shared/ave-home.js", async (original) => ({
  ...await original<typeof import("../../shared/ave-home.js")>(),
  aveHome: () => "C:\\ave",
}));
// The shared staging-shape check runs for real; a test can make it refuse to prove the adapter defers to it.
vi.mock("../../permissions/mxc-filesystem-ownership.js", async (original) => {
  const actual = await original<typeof import("../../permissions/mxc-filesystem-ownership.js")>();
  return {
    ...actual,
    assertMxcHolderStaging: (input: Parameters<typeof actual.assertMxcHolderStaging>[0]) => {
      if (state.stagingRefusal) throw state.stagingRefusal;
      return actual.assertMxcHolderStaging(input);
    },
  };
});
// The staging parent start-up establishes under the runtime root, on the in-memory drive below.
vi.mock("../../permissions/mxc-runtime-root.js", async (original) => {
  const { SYNTHETIC_MXC_STAGING_PARENT } = await import("../../__tests__/support/mxc-staging-parent.js");
  return {
    ...await original<typeof import("../../permissions/mxc-runtime-root.js")>(),
    mxcConfinementStatePaths: () => state.statePaths,
    mxcStagingParentPath: () => SYNTHETIC_MXC_STAGING_PARENT,
    mxcStagingParent: () => {
      state.stagingParentCalls += 1;
      if (state.stagingParentRefusal !== undefined && state.stagingParentCalls >= state.stagingParentRefusalFrom) throw state.stagingParentRefusal;
      return SYNTHETIC_MXC_STAGING_PARENT;
    },
  };
});
vi.mock("../../permissions/windows-process-start-time.js", () => ({ readWindowsProcessRunStates: state.probe }));
// A small in-memory Windows drive for drive-letter paths; every other path reaches the real filesystem.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const fold = (path: string): string => winPath.normalize(path).toLowerCase();
  const isDrive = (path: unknown): path is string => typeof path === "string" && /^[a-z]:\\/iu.test(path);
  const has = (set: Set<string>, path: string): boolean => [...set].some((entry) => fold(entry) === fold(path));
  const linkOf = (path: string): string | undefined => [...state.links].find(([link]) => fold(link) === fold(path))?.[1];
  const enoent = (path: string): Error => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const exists = (path: string): boolean => has(state.files, path) || has(state.dirs, path) || linkOf(path) !== undefined;
  const canonical = (path: string): string => {
    for (const [link, target] of state.links) {
      const key = fold(path);
      if (key === fold(link) || key.startsWith(`${fold(link)}\\`)) return target + winPath.normalize(path).slice(link.length);
    }
    return winPath.normalize(path);
  };
  const realpath = (path: string): string => {
    if (!exists(canonical(path)) && !exists(path)) throw enoent(path);
    return canonical(path);
  };
  return {
    ...actual,
    existsSync: (path: unknown) => isDrive(path) ? exists(path) : actual.existsSync(path as string),
    statSync: ((path: unknown, options?: unknown) => {
      if (!isDrive(path)) return actual.statSync(path as string, options as never);
      state.asked.push(canonical(path));
      // Windows cannot follow an app execution alias.
      if (canonical(path).startsWith("P:\\Packages\\")) throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
      return { isFile: () => has(state.files, canonical(path)) };
    }) as typeof actual.statSync,
    readlinkSync: ((path: unknown, options?: unknown) => (isDrive(path) ? linkOf(path) : undefined)
      ?? actual.readlinkSync(path as string, options as never)) as typeof actual.readlinkSync,
    realpathSync: Object.assign((path: unknown) => isDrive(path) ? realpath(path) : actual.realpathSync(path as string), {
      native: (path: unknown) => isDrive(path) ? realpath(path) : actual.realpathSync.native(path as string),
    }),
    mkdirSync: ((path: unknown, options?: unknown) => {
      if (!isDrive(path)) return actual.mkdirSync(path as string, options as never);
      for (let dir = winPath.normalize(path); winPath.dirname(dir) !== dir; dir = winPath.dirname(dir)) state.dirs.add(dir);
      return undefined;
    }) as typeof actual.mkdirSync,
    lstatSync: ((path: unknown, options?: unknown) => {
      if (!isDrive(path)) return actual.lstatSync(path as string, options as never);
      if (linkOf(path) !== undefined) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      if (has(state.dirs, path)) return {
        isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false,
        dev: 1n, ino: state.replacedDirs.has(fold(path)) ? 2n : 1n,
      };
      if (has(state.files, path)) {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, nlink: 1, size: state.contents.get(fold(path))?.length ?? 0 };
      }
      if ((options as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined;
      throw enoent(path);
    }) as typeof actual.lstatSync,
    readdirSync: ((path: unknown, options?: unknown) => {
      if (!isDrive(path)) return actual.readdirSync(path as string, options as never);
      const all = [...state.dirs, ...state.files, ...state.links.keys()];
      return [...new Set(all.filter((entry) => fold(winPath.dirname(entry)) === fold(path) && fold(entry) !== fold(path))
        .map((entry) => winPath.basename(entry)))];
    }) as typeof actual.readdirSync,
    rmdirSync: ((path: unknown) => {
      if (!isDrive(path)) return actual.rmdirSync(path as string);
      state.removed.push(winPath.normalize(path));
      for (const dir of state.dirs) if (fold(dir) === fold(path)) state.dirs.delete(dir);
    }) as typeof actual.rmdirSync,
    renameSync: ((from: unknown, to: unknown) => {
      if (!isDrive(from) || !isDrive(to)) return actual.renameSync(from as string, to as string);
      if (!exists(from)) throw enoent(from);
      const refused = [...state.renameFail].find(([path]) => fold(path) === fold(from))?.[1];
      if (refused !== undefined) throw Object.assign(new Error(`${refused}: ${from}`), { code: refused });
      state.ops.push(`rename ${winPath.normalize(from)} -> ${winPath.normalize(to)}`);
      const moved = (path: string): string | undefined => fold(path) === fold(from) || fold(path).startsWith(`${fold(from)}\\`)
        ? winPath.normalize(to) + winPath.normalize(path).slice(winPath.normalize(from).length) : undefined;
      for (const set of [state.dirs, state.files, state.readonly]) {
        for (const entry of [...set]) { const next = moved(entry); if (next !== undefined) { set.delete(entry); set.add(next); } }
      }
      for (const [link, target] of [...state.links]) {
        const next = moved(link);
        if (next !== undefined) { state.links.delete(link); state.links.set(next, target); }
      }
    }) as typeof actual.renameSync,
    writeFileSync: ((path: unknown, data: unknown, options?: unknown) => {
      if (!isDrive(path)) return actual.writeFileSync(path as string, data as string, options as never);
      if ((options as { flag?: string } | undefined)?.flag === "wx" && exists(path)) throw Object.assign(new Error(`EEXIST: ${path}`), { code: "EEXIST" });
      state.files.add(winPath.normalize(path));
      state.contents.set(fold(path), String(data));
    }) as typeof actual.writeFileSync,
    readFileSync: ((path: unknown, options?: unknown) => (isDrive(path) ? state.contents.get(fold(path)) : undefined)
      ?? actual.readFileSync(path as string, options as never)) as typeof actual.readFileSync,
    chmodSync: ((path: unknown, mode: unknown) => {
      if (!isDrive(path)) return actual.chmodSync(path as string, mode as never);
      state.ops.push(`chmod ${winPath.normalize(path)}`);
      if (((mode as number) & 0o200) !== 0) for (const entry of state.readonly) if (fold(entry) === fold(path)) state.readonly.delete(entry);
    }) as typeof actual.chmodSync,
    unlinkSync: ((path: unknown) => {
      if (!isDrive(path)) return actual.unlinkSync(path as string);
      // Windows refuses to delete a file with the read-only attribute.
      if (has(state.readonly, path)) throw Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" });
      if (has(state.unlinkFail, path)) throw Object.assign(new Error(`EBUSY: ${path}`), { code: "EBUSY" });
      state.ops.push(`unlink ${winPath.normalize(path)}`);
      state.removed.push(winPath.normalize(path));
      for (const file of state.files) if (fold(file) === fold(path)) state.files.delete(file);
      for (const link of state.links.keys()) if (fold(link) === fold(path)) state.links.delete(link);
    }) as typeof actual.unlinkSync,
  };
});

// `renameDirectory` renames through node:fs/promises; drive-letter paths go to the in-memory drive above.
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const fake = await import("node:fs");
  return {
    ...actual,
    rename: async (from: string, to: string) => /^[a-z]:\\/iu.test(from) ? fake.renameSync(from, to) : actual.rename(from, to),
  };
});

const holderModule = await import("../wrap-bundled-command.js");
const { MxcRuntimeRootError } = await import("../../permissions/mxc-runtime-root.js");
const {
  isBashFormCommand,
  isMxcExtensionBackendSelected,
  MxcBashIncompatibleError,
  MxcExecutableNotAdmissibleError,
  MxcHolderEnvironmentRefusedError,
  MxcHolderWorkspaceBusyError,
  spawnMxcBundledHolder,
} = holderModule;
const { forgetIssuedContainerHome, recordIssuedContainerHome } = await import("../../permissions/sandbox-home-registry.js");
const { prepareMxcPluginChildLaunch } = await import("../../plugins/isolation/mxc-plugin-child-launch.js");
const { resolvePluginHostStorageDir } = await import("../../plugins/plugin-storage-layout.js");
const { planWindowsExtensionHolder } = await import("../../permissions/mxc-extension-readiness.js");
const { MxcProcessCleanupError, MxcProcessContractError, MxcProtectedNameLimitationError }
  = await import("../../permissions/mxc-extension-errors.js");
const { setProcessPlatform } = await import("../../__tests__/support/process-platform.js");
const { WorkerTransportUnsupportedError, MxcNativeEntryRequiredError, MxcExtensionReadinessRefusedError, MxcWritableDenyAncestorError } = await import("../../permissions/mxc-extension-errors.js");
const { PluginChildTerminationUnverifiedError } = await import("../../plugins/isolation/plugin-child-transport.js");
const { ConfinementStateWriteGrantError } = await import("../../permissions/confinement-state-paths.js");
const { getLocale, setLocale, t } = await import("../../i18n/runtime.js");

const { resolveContainedPathRuntime, resolveShellPathRuntimes } = await import("../contained-path-runtime.js");
const { initializeOsSandbox, resetOsSandbox } = await import("../../permissions/os-sandbox.js");
const { registerSavedWriteFolderSource } = await import("../../permissions/saved-write-folders.js");
const { setWindowsDriveTypeForTest } = await import("../../shared/windows-drive-type.js");

const READY = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
const UNAVAILABLE = planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "runtime-unavailable" } });
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const REAL_PLATFORM = process.platform;

type Spec = Record<string, unknown> & { allowRead: string[]; allowWrite: string[]; home: string; temp: string; cwd: string;
  filesystemOwnership: { readRoots: string[]; writeRoots: string[]; hostStorageRoots: string[] } };
const spawned = { process: { id: 7 }, confinement: "windows-mxc" as const, release: vi.fn(async () => undefined) };

function input(overrides: Partial<Parameters<typeof spawnMxcBundledHolder>[0]> = {}): Parameters<typeof spawnMxcBundledHolder>[0] {
  return {
    label: "mcp:fs",
    command: "node",
    args: ["C:\\ave\\plugins\\fs\\gen\\server.js"],
    baseEnv: { PATH: "C:\\Program Files\\nodejs", SystemRoot: "C:\\Windows" },
    holderEnv: { API_TOKEN: "t" },
    allowRead: ["C:\\ave\\plugins\\fs\\gen"],
    allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"],
    ownedReadRoots: ["C:\\ave\\plugins\\fs\\gen"],
    egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fs" },
    ...overrides,
  };
}

function lastSpec(): Spec {
  return state.spawn.mock.calls.at(-1)![0] as Spec;
}

beforeEach(() => {
  setProcessPlatform("win32");
  state.plan = READY;
  state.live = [];
  state.workspaces = ["D:\\work"];
  state.files = new Set([NODE, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\nodejs\\npx.cmd", "D:\\work\\tool.exe", "C:\\ave\\mcp\\fs\\sandbox\\tool.exe"]);
  // The drive roots exist, so write admission can resolve any missing path under them.
  state.dirs = new Set(["C:\\", "D:\\", "C:\\ave\\mcp\\fs\\sandbox", "C:\\ave\\plugins\\fs\\gen", "D:\\work"]);
  state.replacedDirs.clear();
  state.links = new Map();
  state.removed = [];
  state.readonly = new Set();
  state.ops = [];
  state.stagingRefusal = undefined;
  state.unlinkFail = new Set();
  state.contents = new Map();
  state.stagingParentRefusal = undefined;
  state.stagingParentRefusalFrom = 1;
  state.stagingParentCalls = 0;
  state.statePaths = [SIMULATED_MXC_RUNTIME_ROOT];
  state.renameFail = new Map();
  state.probe.mockReset();
  state.probe.mockResolvedValue(new Map());
  state.spawn.mockReset();
  state.spawn.mockResolvedValue(spawned);
  spawned.release.mockReset();
  spawned.release.mockResolvedValue(undefined);
});

afterEach(() => {
  setProcessPlatform(REAL_PLATFORM);
});

describe("container holder selection", () => {
  it("is selected only by a ready container plan where the holder route is on: Windows and macOS", () => {
    expect(isMxcExtensionBackendSelected()).toBe(true);
    state.plan = UNAVAILABLE;
    expect(isMxcExtensionBackendSelected()).toBe(false);
    state.plan = READY;
    setProcessPlatform("darwin");
    expect(isMxcExtensionBackendSelected()).toBe(true);
    setProcessPlatform("linux");
    expect(isMxcExtensionBackendSelected()).toBe(false);
  });

  it("does not select a container holder when the runtime is unavailable", () => {
    state.plan = UNAVAILABLE;
    expect(isMxcExtensionBackendSelected()).toBe(false);
  });

  it("refuses to run when the container backend is not selected", async () => {
    state.plan = UNAVAILABLE;
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcProcessContractError);
    expect(state.spawn).not.toHaveBeenCalled();
  });



  it("hands the native entry the selected request", async () => {
    await spawnMxcBundledHolder(input());
    expect(lastSpec()).not.toHaveProperty("probe");
  });
});

describe("bash-incompatible before admission", () => {
  it.each(["bash", "bash.exe", "sh", "C:\\Program Files\\Git\\bin\\bash.exe", "/usr/bin/sh",
    "C:\\Program Files\\Git\\git-bash.exe", "C:\\Program Files\\Git\\usr\\bin\\env.exe"])("refuses %s by name", async (command) => {
    const refusal = await spawnMxcBundledHolder(input({ command })).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MxcBashIncompatibleError);
    const plan = (refusal as InstanceType<typeof MxcBashIncompatibleError>).plan;
    assertSandboxWindowsExtensionPlan(plan);
    expect(plan).toMatchObject({ reason: "bash-incompatible", readiness: "unavailable", selectedBackend: "none" });
    expect((refusal as { code: string }).code).toBe("bash-incompatible");
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("refuses an MSYS flavor whatever its name, and leaves a non-bash program alone", () => {
    expect(isBashFormCommand("C:\\msys64\\usr\\bin\\zsh.exe", "msys")).toBe(true);
    // Git for Windows ships its MSYS runtime programs under `usr\bin`, and `git-bash.exe` is its bash launcher.
    expect(isBashFormCommand("C:\\Program Files\\Git\\usr\\bin\\env.exe")).toBe(true);
    expect(isBashFormCommand("C:\\Program Files\\Git\\git-bash.exe")).toBe(true);
    expect(isBashFormCommand("git-bash")).toBe(true);
    expect(isBashFormCommand("C:\\Program Files\\Git\\cmd\\git.exe")).toBe(false);
    expect(isBashFormCommand("C:\\usr\\binaries\\tool.exe")).toBe(false);
    expect(isBashFormCommand("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(false);
    expect(isBashFormCommand("C:\\tools\\bashful.exe")).toBe(false);
    expect(isBashFormCommand(NODE, "wsl")).toBe(false);
  });

  it("starts a PowerShell control", async () => {
    await spawnMxcBundledHolder(input({ command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" }));
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("executable rule", () => {
  withSourceHostResources();

  it("resolves a PATH program to its canonical .exe and reads only its directory", async () => {
    await spawnMxcBundledHolder(input());
    const spec = lastSpec();
    expect(spec.command).toBe(NODE);
    expect(spec.allowRead).toEqual(["C:\\ave\\plugins\\fs\\gen", "C:\\Program Files\\nodejs"]);
  });

  it("finds a Windows executable after a directory that supplies only a batch shim", async () => {
    state.dirs.add("C:\\Program Files\\scripts");
    state.files.add("C:\\Program Files\\scripts\\node.cmd");
    await spawnMxcBundledHolder(input({
      baseEnv: { PATH: "C:\\Program Files\\scripts;C:\\Program Files\\nodejs", SystemRoot: "C:\\Windows" },
    }));
    expect(lastSpec().command).toBe(NODE);
    expect(lastSpec().allowRead).not.toContain("C:\\Program Files\\scripts");
  });

  it.each([
    ["a relative path", ".\\tool.exe", /is a relative path/u],
    ["a script shim", "npx.cmd", /is not a Windows executable \(\.exe\)/u],
    ["a missing program", "absent", /was not found as a Windows executable/u],
    ["an executable in its own writable root", "C:\\ave\\mcp\\fs\\sandbox\\tool.exe", /a folder a contained process can write/u],
  ])("refuses %s with a named admission error", async (_case, command, detail) => {
    const previous = getLocale();
    setLocale("en");
    const refusal = await spawnMxcBundledHolder(input({ command })).catch((error: unknown) => error).finally(() => setLocale(previous));
    expect(refusal).toBeInstanceOf(MxcExecutableNotAdmissibleError);
    expect((refusal as { code: string }).code).toBe("executable-not-admissible");
    expect((refusal as Error).message).toMatch(detail);
    expect((refusal as Error).message.endsWith("(executable-not-admissible)")).toBe(true);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["en", /open project folder.*%APPDATA%\\npm/u],
    ["ko", /열린 프로젝트 폴더.*%APPDATA%\\npm/u],
  ] as const)("explains the Windows workspace executable refusal in %s", async (locale, detail) => {
    const previous = getLocale();
    try {
      setLocale(locale);
      const refusal = await spawnMxcBundledHolder(input({ command: "D:\\work\\tool.exe" })).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(MxcExecutableNotAdmissibleError);
      expect((refusal as { code: string }).code).toBe("executable-not-admissible");
      expect((refusal as Error).message).toMatch(detail);
      expect((refusal as Error).message.endsWith("(executable-not-admissible)")).toBe(true);
      expect(state.spawn).not.toHaveBeenCalled();
    } finally {
      setLocale(previous);
    }
  });

  it("refuses an executable inside a live holder's writable root", async () => {
    state.live = ["C:\\Program Files\\nodejs"];
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
  });

  it.each(["relative\\bin", "\\nodejs", "C:\\Program Files\\other\\..\\nodejs"])(
    "refuses the entire executable search when PATH starts with %s",
    async (entry) => {
      await expect(spawnMxcBundledHolder(input({
        baseEnv: { PATH: `${entry};C:\\Program Files\\nodejs`, SystemRoot: "C:\\Windows" },
      }))).rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
      expect(state.spawn).not.toHaveBeenCalled();
    },
  );

  it("refuses a workspace executable reached through a junction", async () => {
    state.links.set("C:\\linked", "D:\\work");
    await expect(spawnMxcBundledHolder(input({ command: "C:\\linked\\tool.exe" }))).rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
  });

  it("refuses an executable inside the caller-named workspace (a user hook's cwd)", async () => {
    state.workspaces = [];
    state.files.add("E:\\proj\\run.exe");
    await expect(spawnMxcBundledHolder(input({ command: "E:\\proj\\run.exe", workspaceRoots: ["E:\\proj"] })))
      .rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
  });
});

describe("node or bun from PATH for an approved local extension", () => {
  withSourceHostResources();
  const TOOLS = "E:\\tools\\nodejs";
  const IMAGE = `${TOOLS}\\node.exe`;
  const local = (overrides: Parameters<typeof input>[0] = {}) => input({ localPackage: true,
    allowProtectedNameLimitation: true, allowExternalImageLimitation: true,
    baseEnv: { PATH: TOOLS, SystemRoot: "C:\\Windows" }, ...overrides });
  const hook = { kind: "worker", role: "hook", pluginId: "sample" } as const;

  beforeEach(() => {
    vi.stubEnv("PATH", TOOLS);
    state.registered = [];
    state.dirs.add("E:\\").add(TOOLS);
    state.files.add(IMAGE);
    setWindowsDriveTypeForTest(() => 3);
    registerSavedWriteFolderSource(async () => []);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setWindowsDriveTypeForTest();
    registerSavedWriteFolderSource(async () => { throw new Error("No source"); });
  });

  // An attended start brings both admissions, a start outside a chat only the first, an unattended one neither.
  it.each([
    ["a server started outside a chat", { allowExternalImageLimitation: undefined }],
    ["an unattended hook", { egressOwner: hook, allowProtectedNameLimitation: undefined, allowExternalImageLimitation: undefined }],
    ["an unattended server", { allowProtectedNameLimitation: undefined, allowExternalImageLimitation: undefined }],
  ] as const)("contains %s with the program's folder read-only and no host route", async (_case, overrides) => {
    await spawnMxcBundledHolder(local(overrides));
    const spec = lastSpec();
    expect(spec).toMatchObject({ command: IMAGE, pathRuntime: { image: IMAGE, denyRead: [] } });
    expect(spec.allowRead).toEqual(["C:\\ave\\plugins\\fs\\gen", TOOLS]);
    expect(spec.allowWrite).not.toContain(TOOLS);
    expect(spec).not.toHaveProperty("allowProtectedNameLimitation");
    expect(spec).not.toHaveProperty("allowExternalImageLimitation");
  });

  it.each([["hook", { egressOwner: hook }], ["server", {}]] as const)(
    "keeps both admissions of an attended %s, so the earlier card rule decides", async (_case, overrides) => {
      await spawnMxcBundledHolder(local(overrides));
      expect(lastSpec()).toMatchObject({ command: IMAGE, pathRuntime: { image: IMAGE },
        allowProtectedNameLimitation: true, allowExternalImageLimitation: true });
    });

  it.each([["an empty", ""], ["a relative", "bin"], ["a parent", "E:\\tools\\other\\.."]])(
    "contains an attended start without the protected-name card when PATH has %s entry", async (_case, entry) => {
      const PATH = `${TOOLS};${entry}`;
      vi.stubEnv("PATH", PATH);
      await spawnMxcBundledHolder(local({ baseEnv: { PATH, SystemRoot: "C:\\Windows" } }));
      expect(lastSpec()).toMatchObject({ command: IMAGE, pathRuntime: { image: IMAGE } });
      expect(lastSpec()).not.toHaveProperty("allowProtectedNameLimitation");
    });

  it("follows a version junction, denies both npm configuration files and ignores the package's PATH", async () => {
    state.dirs.add("E:\\versions\\v22").add("E:\\package");
    state.links.set("E:\\current", "E:\\versions\\v22");
    for (const file of ["E:\\versions\\v22\\node.exe", "E:\\versions\\v22\\.npmrc", "E:\\versions\\v22\\etc\\npmrc",
      "E:\\current\\node.exe", "E:\\package\\node.exe"]) state.files.add(file);
    vi.stubEnv("PATH", "E:\\current");
    await spawnMxcBundledHolder(local({ baseEnv: { PATH: "E:\\package", SystemRoot: "C:\\Windows" } }));
    expect(lastSpec().pathRuntime).toEqual({ image: "E:\\versions\\v22\\node.exe",
      denyRead: ["E:\\versions\\v22\\.npmrc", "E:\\versions\\v22\\etc\\npmrc"] });
    expect(lastSpec().allowRead).toContain("E:\\versions\\v22");
  });

  it("contains bun", async () => {
    state.files.add(`${TOOLS}\\bun.exe`);
    const root = "C:\\ave\\plugins\\fs\\gen";
    const componentFiles = [`${root}\\server.js`];
    await spawnMxcBundledHolder(local({ command: "bun", componentFiles }));
    expect(lastSpec().bunComponent).toEqual({ root, files: componentFiles });
    expect(lastSpec().pathRuntime).toEqual({ image: `${TOOLS}\\bun.exe`, denyRead: [] });
  });

  it("passes a failed contained start on as it is", async () => {
    const failure = new Error("container start failed");
    state.spawn.mockRejectedValueOnce(failure);
    await expect(spawnMxcBundledHolder(local())).rejects.toBe(failure);
    expect(state.spawn).toHaveBeenCalledOnce();
  });

  it.each<[string, () => unknown]>([
    ["a package that is not local", () => ({ localPackage: undefined })],
    ["a server approved to run its own program", () => ({ ownerApprovedMcp: true })],
    ["another program", () => { state.files.add(`${TOOLS}\\python.exe`); return { command: "python" }; }],
    ["another spelling of the name", () => ({ command: "node.exe" })],
    ["an absolute path", () => ({ command: IMAGE })],
    ["a removable or network drive", () => { setWindowsDriveTypeForTest(root => root === "E:\\" ? 4 : 3); }],
    ["a link to a program with another name", () => { state.files.add("E:\\shims\\shim.exe"); state.links.set(IMAGE, "E:\\shims\\shim.exe"); }],
    ["a program at a drive root", () => { state.files.add("E:\\node.exe"); vi.stubEnv("PATH", "E:\\");
      return { baseEnv: { PATH: "E:\\", SystemRoot: "C:\\Windows" } }; }],
    ["a project that holds the folder", () => { state.registered = ["E:\\tools"]; }],
    ["an authorized folder inside it", () => { state.workspaces = [`${TOOLS}\\lib`]; }],
    ["a project reached through a link", () => { state.links.set("F:\\project", "E:\\tools"); state.registered = ["F:\\project"]; }],
    ["a folder saved for a server", () => { registerSavedWriteFolderSource(async () => ["E:\\tools"]); }],
    ["saved folders that cannot be read", () => { registerSavedWriteFolderSource(async () => { throw new Error("unreadable"); }); }],
    ["the user's application data folder", () => { vi.stubEnv("LOCALAPPDATA", TOOLS); }],
    ["a PATH link inside a project", () => { state.links.set("F:\\project\\bin", TOOLS); state.registered = ["F:\\project"];
      state.files.add("F:\\project\\bin\\node.exe"); vi.stubEnv("PATH", "F:\\project\\bin"); }],
  ])("leaves %s on its earlier route", async (_case, arrange) => {
    // A refusal that comes later, such as a program inside a project, is that earlier route too.
    await spawnMxcBundledHolder(local((arrange() ?? {}) as Parameters<typeof input>[0])).catch((error: unknown) => {
      expect(error).toBeInstanceOf(MxcExecutableNotAdmissibleError);
    });
    if (state.spawn.mock.calls.length > 0) expect(lastSpec()).not.toHaveProperty("pathRuntime");
  });

  it("leaves a program inside the start's own write root or the Ave home on its earlier route", async () => {
    for (const folder of ["C:\\ave\\bin", "C:\\ave\\mcp\\fs\\sandbox"]) {
      state.files.add(`${folder}\\node.exe`);
      vi.stubEnv("PATH", folder);
      expect(await resolveContainedPathRuntime("node", ["C:\\ave\\mcp\\fs\\sandbox"])).toBeUndefined();
    }
    vi.stubEnv("PATH", TOOLS);
    expect(await resolveContainedPathRuntime("node", [TOOLS])).toBeUndefined();
    expect(await resolveContainedPathRuntime("node", [])).toMatchObject({ image: IMAGE });
  });
});

describe("installed node, bun and python for the isolated shell", () => {
  withSourceHostResources();
  const NODE = "E:\\tools\\nodejs";
  const BUN = "E:\\tools\\.bun\\bin";
  const PYTHON = "E:\\tools\\Python314";
  const PROJECT = "F:\\project";
  const PROFILE = "C:\\Users\\me";
  const folders = async (roots: readonly string[] = [PROJECT]) => (await resolveShellPathRuntimes(roots)).folders;
  const opened = async (roots?: readonly string[]) => (await folders(roots)).map(({ folder }) => folder);

  beforeEach(() => {
    vi.stubEnv("PATH", [NODE, BUN, PYTHON].join(";"));
    vi.stubEnv("USERPROFILE", PROFILE);
    vi.stubEnv("HOME", PROFILE);
    state.registered = [];
    state.unresolved = undefined;
    state.asked = [];
    for (const dir of ["E:\\", "E:\\tools", NODE, `${NODE}\\node_modules\\npm`, "E:\\tools\\.bun", BUN, PYTHON, `${PYTHON}\\Lib`]) state.dirs.add(dir);
    for (const file of [`${NODE}\\node.exe`, `${BUN}\\bun.exe`, `${PYTHON}\\python.exe`]) state.files.add(file);
    setWindowsDriveTypeForTest(() => 3);
    registerSavedWriteFolderSource(async () => []);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    setWindowsDriveTypeForTest();
    registerSavedWriteFolderSource(async () => { throw new Error("No source"); });
    setProcessPlatform("darwin");
    await resetOsSandbox();
    setProcessPlatform("win32");
  });

  it("opens the three install folders and denies only settings files that exist", async () => {
    // A read deny for an absent file stops every container start (0x80070003).
    expect(await folders()).toEqual([NODE, BUN, PYTHON].map(folder => ({ folder, denyRead: [] })));
    const settings = [`${NODE}\\etc\\npmrc`, `${NODE}\\node_modules\\npm\\npmrc`, `${BUN}\\bunfig.toml`, `${PYTHON}\\pip.ini`];
    for (const file of settings) state.files.add(file);
    expect((await folders()).flatMap(({ denyRead }) => denyRead)).toEqual(settings);
  });

  it.each<[string, () => string]>([
    ["a folder that links to a network share", () => { state.links.set("E:\\nas", "\\\\nas\\tools"); return "E:\\nas"; }],
    ["a program that links to a network share", () => {
      state.dirs.add("E:\\shim");
      state.links.set("E:\\shim\\node.exe", "\\\\nas\\tools\\node.exe");
      return "E:\\shim";
    }],
    ["a network share", () => "\\\\nas\\tools"],
    ["a device path", () => "\\\\?\\E:\\tools\\nodejs"],
    ["a relative folder", () => "nodejs"],
    ["an absent folder", () => "E:\\gone"],
  ])("passes over %s on PATH", async (_case, arrange) => {
    vi.stubEnv("PATH", arrange());
    expect(await resolveShellPathRuntimes([PROJECT])).toEqual({ installed: [], folders: [] });
    // An offline share holds up the app for as long as Windows waits for it.
    expect(state.asked.filter(path => path.startsWith("\\\\"))).toEqual([]);
    vi.stubEnv("PATH", `${process.env.PATH};${NODE}`);
    expect(await opened()).toEqual([NODE]);
  });

  it("opens the folder a short PATH name stands for", async () => {
    state.links.set("E:\\TOOLS~1", "E:\\tools");
    vi.stubEnv("PATH", "E:\\TOOLS~1\\nodejs");
    expect(await opened()).toEqual([NODE]);
  });

  it("compares with every folder that can be resolved, not with a project on a drive that is gone", async () => {
    state.registered = ["Z:\\old"];
    state.unresolved = "Z:\\old";
    setWindowsDriveTypeForTest(root => root.startsWith("Z") ? 1 : 3);
    expect(await opened()).toEqual([NODE, BUN, PYTHON]);
    // On a drive that is there, a folder that cannot be resolved may be the program's own.
    setWindowsDriveTypeForTest(() => 3);
    expect(await opened()).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ["inside the project", () => ["E:\\tools"]],
    ["that holds the project", () => [`${NODE}\\work`]],
    ["a registered project can write", () => { state.registered = ["E:\\tools"]; }],
    ["saved as a write folder", () => { registerSavedWriteFolderSource(async () => ["E:\\tools"]); }],
    ["when the saved write folders cannot be read", () => { registerSavedWriteFolderSource(async () => { throw new Error("unreadable"); }); }],
    ["in the temp folder", () => { vi.stubEnv("LOCALAPPDATA", "E:\\local"); moveNode("E:\\local\\Temp\\nodejs"); }],
    ["in Downloads", () => { moveNode(`${PROFILE}\\Downloads\\nodejs`); }],
    ["that is the whole profile", () => { moveNode(PROFILE); }],
    ["at a drive root", () => { moveNode("E:\\"); }],
    ["on a removable or network drive", () => { setWindowsDriveTypeForTest(() => 4); }],
    ["in the Ave home", () => { moveNode("C:\\ave\\bin"); }],
    ["reached through a link in the project", () => {
      state.links.set(`${PROJECT}\\node`, NODE);
      vi.stubEnv("PATH", `${PROJECT}\\node`);
    }],
    ["that only holds a copy of the program", () => { state.dirs.delete(`${NODE}\\node_modules\\npm`); }],
    ["of a Conda base install", () => { state.dirs.add(`${NODE}\\conda-meta`); }],
    ["whose settings file is a link", () => { state.links.set(`${NODE}\\.npmrc`, "E:\\else\\npmrc"); state.files.add("E:\\else\\npmrc"); }],
  ])("does not open a node folder %s", async (_case, arrange) => {
    vi.stubEnv("PATH", NODE);
    expect(await opened()).toEqual([NODE]);
    expect(await opened((arrange() ?? undefined) as readonly string[] | undefined)).toEqual([]);
  });

  it("opens a bun folder that Bun or a package manager made for it, and no other", async () => {
    vi.stubEnv("BUN_INSTALL", "E:\\own");
    const own = ["E:\\own\\bin", "E:\\apps\\bun\\1.3.2", "E:\\apps\\bun-windows-x64", "E:\\npm\\node_modules\\bun\\bin"];
    for (const folder of [...own, "E:\\bin"]) {
      for (let dir = folder; winPath.dirname(dir) !== dir; dir = winPath.dirname(dir)) state.dirs.add(dir);
      state.files.add(`${folder}\\bun.exe`);
      vi.stubEnv("PATH", folder);
      expect(await opened(), folder).toEqual(own.includes(folder) ? [folder] : []);
    }
  });

  it("does not open a python without its own library, such as a virtual environment", async () => {
    state.dirs.delete(`${PYTHON}\\Lib`);
    expect(await opened()).toEqual([NODE, BUN]);
  });

  it.each<[string, { denyRead?: string[]; userDataDir?: string }, boolean]>([
    ["keeps the folder open around a denied path that exists", { denyRead: [`${NODE}\\private`] }, true],
    ["leaves the folder closed for a denied path that is absent", { denyRead: [`${NODE}\\absent`] }, false],
    ["leaves the folder closed for a denied settings file that is absent", { denyRead: [`${NODE}\\etc\\npmrc`] }, false],
    ["leaves the folder closed for a pattern anywhere", { denyRead: ["**/*.pem"] }, false],
    ["leaves the folder closed for a pattern inside it", { denyRead: ["E:\\tools\\**\\*.pem"] }, false],
    ["ignores a pattern elsewhere", { denyRead: ["F:\\other\\**\\*.pem"] }, true],
    ["leaves a folder closed that holds a protected file", { userDataDir: `${NODE}\\data` }, false],
    ["leaves the folder closed when it is denied itself", { denyRead: ["E:\\tools"] }, false],
  ])("%s", async (_case, settings, open) => {
    vi.stubEnv("PATH", NODE);
    state.dirs.add(`${NODE}\\private`);
    setProcessPlatform("darwin");
    await initializeOsSandbox(settings, async () => false);
    setProcessPlatform("win32");
    expect(await opened()).toEqual(open ? [NODE] : []);
  });

  function moveNode(folder: string): void {
    for (let dir = winPath.join(folder, "node_modules\\npm"); winPath.dirname(dir) !== dir; dir = winPath.dirname(dir)) state.dirs.add(dir);
    state.files.add(winPath.join(folder, "node.exe"));
    vi.stubEnv("PATH", folder);
  }
});

describe("workspace concurrency", () => {
  const userHook = (): Parameters<typeof spawnMxcBundledHolder>[0] => input({ label: "hook:user",
    command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", allowRead: [], allowWrite: ["D:\\work"],
    ownedReadRoots: [], cwd: "D:\\work", workspaceRoots: ["D:\\work"] });

  it("refuses a workspace writer while another live holder writes that workspace, without queueing it", async () => {
    state.live = ["d:\\work\\sub"];
    const refusal = await spawnMxcBundledHolder(userHook()).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MxcHolderWorkspaceBusyError);
    expect((refusal as { code: string }).code).toBe("holder-workspace-busy");
    // An ordinary overlap does not claim the profile / AVE_HOME case.
    expect((refusal as { stagingOverlap: boolean }).stagingOverlap).toBe(false);
    expect((refusal as Error).message).toBe(t("be_wrapBundledCommand.workspaceBusy", { code: "holder-workspace-busy" }));
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("names the staging overlap when the hook's workspace contains another holder's private folder", async () => {
    // A user hook rooted above the runtime root: its workspace write contains the staging parent, where a live MCP server keeps its staging.
    state.live = [winPath.join(SYNTHETIC_MXC_STAGING_PARENT, "0123456789abcdef0123456789abcdef")];
    const workspace = winPath.dirname(SIMULATED_MXC_RUNTIME_ROOT);
    const refusal = await spawnMxcBundledHolder(input({ label: "hook:user",
      command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", allowRead: [], allowWrite: [workspace],
      ownedReadRoots: [], cwd: workspace, workspaceRoots: [workspace] })).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MxcHolderWorkspaceBusyError);
    expect((refusal as { stagingOverlap: boolean }).stagingOverlap).toBe(true);
    expect((refusal as Error).message).toBe(t("be_wrapBundledCommand.workspaceBusyStaging", { code: "holder-workspace-busy" }));
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("starts the workspace writer when no live holder writes there", async () => {
    state.live = ["C:\\ave\\plugins\\other\\data"];
    await spawnMxcBundledHolder(userHook());
    expect(lastSpec().allowWrite[0]).toBe("D:\\work");
    expect(lastSpec().cwd).toBe("D:\\work");
  });

  it("leaves a non-workspace overlap to row 2's nesting check", async () => {
    state.live = ["C:\\ave\\mcp\\fs\\sandbox"];
    await spawnMxcBundledHolder(input());
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("the backend's own state", () => {
  const sibling = winPath.join(winPath.dirname(SIMULATED_MXC_RUNTIME_ROOT), "SomeTool");

  it.each([
    ["the state root", SIMULATED_MXC_RUNTIME_ROOT],
    ["a child of it", winPath.join(SIMULATED_MXC_RUNTIME_ROOT, "runs", "other")],
    ["an ancestor of it", winPath.dirname(winPath.dirname(SIMULATED_MXC_RUNTIME_ROOT))],
  ])("refuses a caller write grant on %s, before any staging", async (_name, path) => {
    const refusal = await spawnMxcBundledHolder(input({ allowWrite: [path] })).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "confinement-state-write-grant", path });
    expect((refusal as Error).message.endsWith("(confinement-state-write-grant)")).toBe(true);
    await expect(prepareMxcPluginChildLaunch({ pluginId: "fs", command: NODE, cwd: "C:\\ave\\plugins\\fs\\gen", pluginDataDir: path,
      baseEnv: { SYSTEMROOT: "C:\\Windows" }, envelope: { read: [], write: [path] } })).rejects.toMatchObject({ code: "confinement-state-write-grant" });
    expect(state.spawn).not.toHaveBeenCalled();
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  it.each([
    ["an alias of the state root", "C:\\alias", SIMULATED_MXC_RUNTIME_ROOT],
    ["a missing final component under an alias of the state root", "C:\\alias\\runs\\missing", SIMULATED_MXC_RUNTIME_ROOT],
    ["an alias of an ancestor of the state root", "C:\\alias", winPath.dirname(SIMULATED_MXC_RUNTIME_ROOT)],
  ])("refuses a caller write grant through %s, by the identity it resolves to", async (_name, path, target) => {
    state.links.set("C:\\alias", target);
    const refusal = await spawnMxcBundledHolder(input({ allowWrite: [path] })).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "confinement-state-write-grant", path, reason: "container-runtime" });
    await expect(prepareMxcPluginChildLaunch({ pluginId: "fs", command: NODE, cwd: "C:\\ave\\plugins\\fs\\gen", pluginDataDir: path,
      baseEnv: { SYSTEMROOT: "C:\\Windows" }, envelope: { read: [], write: [path] } })).rejects.toMatchObject({ code: "confinement-state-write-grant" });
    expect(state.spawn).not.toHaveBeenCalled();
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  it("refuses a caller write grant whose location cannot be resolved", async () => {
    const path = "E:\\nowhere\\data";
    await expect(spawnMxcBundledHolder(input({ allowWrite: [path] })))
      .rejects.toMatchObject({ code: "confinement-state-write-grant", path, reason: "grant-unresolved" });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("starts a holder writing an unrelated sibling, and still adds its own staging root inside the state root", async () => {
    await spawnMxcBundledHolder(input({ allowWrite: [sibling] }));
    expect(lastSpec().allowWrite[0]).toBe(sibling);
    expect(lastSpec().allowWrite[1]).toMatch(STAGING_ROOT_PATTERN);
  });
});

describe("environment before admission", () => {
  const stagingRoots = (): number => [...state.dirs].filter((dir) => STAGING_ROOT_PATTERN.test(dir)).length;

  it.each([
    [{ NODE_OPTIONS: "--require C:\\x\\loader.js" }, {}, "NODE_OPTIONS"],
    [{}, { NODE_PATH: "C:\\x\\modules" }, "NODE_PATH"],
    [{ ELECTRON_RUN_AS_NODE: "0" }, {}, "ELECTRON_RUN_AS_NODE"],
    [{ node_options: "--inspect=0.0.0.0:9229" }, { AVE_MXC_FFI: "C:\\x" }, "AVE_MXC_FFI, NODE_OPTIONS"],
  ])("refuses %o / %o by key name only, before staging or the native entry", async (baseEnv, holderEnv, keys) => {
    const before = stagingRoots();
    const refusal = await spawnMxcBundledHolder(input({ baseEnv: { ...input().baseEnv, ...baseEnv },
      holderEnv: { ...input().holderEnv, ...holderEnv } })).then(() => undefined, (error: unknown) => error as Error & { code?: string });
    if (refusal === undefined) throw new Error("the holder start was expected to be refused");
    expect(refusal).toBeInstanceOf(MxcHolderEnvironmentRefusedError);
    expect(refusal.code).toBe("holder-environment-refused");
    expect(refusal.message).toBe(t("be_wrapBundledCommand.environmentRefused", { keys, code: "holder-environment-refused" }));
    for (const value of [...Object.values(baseEnv), ...Object.values(holderEnv)]) expect(refusal.message).not.toContain(value);
    expect(state.spawn).not.toHaveBeenCalled();
    expect(stagingRoots()).toBe(before);
  });

  it("admits ELECTRON_RUN_AS_NODE=1, the value the bundled runtime needs", async () => {
    await spawnMxcBundledHolder(input({ holderEnv: { ELECTRON_RUN_AS_NODE: "1" } }));
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("parent binding", () => {
  it("hands row 2 the parent holder unchanged, and none when the holder has no parent", async () => {
    const parent = { confinement: "windows-mxc" } as NonNullable<Parameters<typeof spawnMxcBundledHolder>[0]["parent"]>;
    await spawnMxcBundledHolder(input({ parent }));
    expect(lastSpec().parent).toBe(parent);
    await spawnMxcBundledHolder(input());
    expect("parent" in lastSpec()).toBe(false);
  });
});

describe("holder layout", () => {
  it("gives the holder its own staging HOME/temp sibling and its own incarnation, passing host env through", async () => {
    await spawnMxcBundledHolder(input());
    const first = lastSpec();
    const match = new RegExp(String.raw`^${STAGING_PARENT_PATTERN}\\([0-9a-f]{32})\\home$`, "u").exec(first.home);
    expect(match).not.toBeNull();
    const root = winPath.join(SYNTHETIC_MXC_STAGING_PARENT, match![1]);
    expect(first.temp).toBe(`${root}\\temp`);
    expect(first.allowWrite).toEqual(["C:\\ave\\mcp\\fs\\sandbox", root]);
    expect(first.filesystemOwnership).toEqual({ readRoots: ["C:\\ave\\plugins\\fs\\gen"],
      writeRoots: ["C:\\ave\\mcp\\fs\\sandbox", root], hostStorageRoots: [] });
    expect(first.cwd).toBe(first.home);
    expect(first.holderEnv).toEqual({ API_TOKEN: "t" });
    expect(first.egressOwner).toEqual({ kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fs" });
    await spawnMxcBundledHolder(input());
    const second = lastSpec();
    expect(second.home).not.toBe(first.home);
    expect(second.holder).not.toBe(first.holder);
  });

  it("honors a configured cwd only inside the admitted roots and never adds it", async () => {
    await spawnMxcBundledHolder(input({ cwd: "C:\\ave\\plugins\\fs\\gen" }));
    expect(lastSpec().cwd).toBe("C:\\ave\\plugins\\fs\\gen");
    state.spawn.mockClear();
    const stagingRoots = (): number => [...state.dirs].filter((dir) => STAGING_ROOT_PATTERN.test(dir)).length;
    const before = stagingRoots();
    await expect(spawnMxcBundledHolder(input({ cwd: "D:\\elsewhere" }))).rejects.toBeInstanceOf(MxcProcessContractError);
    expect(state.spawn).not.toHaveBeenCalled();
    expect(stagingRoots()).toBe(before);
  });

  it("carries the host's floor pierces to the native entry, and none when the host names none", async () => {
    await spawnMxcBundledHolder(input({ allowRead: ["C:\\ave\\plugins\\fs\\gen", "D:\\shared\\catalog"], floorPierces: ["D:\\shared\\catalog"] }));
    expect(lastSpec().floorPierces).toEqual(["D:\\shared\\catalog"]);
    await spawnMxcBundledHolder(input());
    expect(lastSpec()).not.toHaveProperty("floorPierces");
  });
});

describe("teardown", () => {
  it("removes the staging tree after verified termination without following a planted link", async () => {
    const holder = await spawnMxcBundledHolder(input());
    const { home, temp } = lastSpec();
    // Its staging HOME is the one issued to it, until the tree goes.
    expect(recordIssuedContainerHome).toHaveBeenCalledWith(home, winPath.dirname(SYNTHETIC_MXC_STAGING_PARENT));
    state.links.set(`${temp}\\escape`, "D:\\work");
    await holder.release();
    await holder.release();
    expect(vi.mocked(forgetIssuedContainerHome).mock.calls.filter(([path]) => path === home)).toHaveLength(1);
    expect(spawned.release).toHaveBeenCalledTimes(1);
    // Removal runs on the retired sibling, so the link is unlinked under that name.
    expect(state.removed.some((path) => /\\[0-9a-f]{32}\.retired\\temp\\escape$/u.test(path))).toBe(true);
    expect(temp).toMatch(/\\temp$/u);
    expect(state.removed.some((path) => path.startsWith("D:\\work"))).toBe(false);
    expect(state.dirs.has("D:\\work")).toBe(true);
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  it("removes the AppContainer profile subtree MXC creates under HOME, unlinking any reparse point there unfollowed", async () => {
    const holder = await spawnMxcBundledHolder(input());
    const home = lastSpec().home;
    const moniker = `${home}\\Packages\\sandbox.{4F1C2A9E-0000-4000-8000-00000000AB12}`;
    for (const dir of [`${home}\\Packages`, moniker, `${moniker}\\AC`, `${moniker}\\AC\\Temp`]) state.dirs.add(dir);
    state.files.add(`${moniker}\\AC\\Temp\\scratch.txt`);
    state.readonly.add(`${moniker}\\AC\\Temp\\scratch.txt`);
    // Reparse points at two depths: one inside AC\Temp, one replacing a profile folder, both aimed outside staging.
    state.links.set(`${moniker}\\AC\\Temp\\escape`, "D:\\work");
    state.links.set(`${moniker}\\LocalState`, "D:\\work");
    await holder.release();
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
    expect([...state.files].some((file) => file.startsWith(STAGING_PATH_PREFIX))).toBe(false);
    expect([...state.links.keys()].some((link) => link.startsWith(STAGING_PATH_PREFIX))).toBe(false);
    expect(state.removed.some((path) => /\\[0-9a-f]{32}\.retired\\home\\Packages\\[^\\]+\\AC\\Temp\\escape$/u.test(path))).toBe(true);
    expect(state.removed.some((path) => /\\[0-9a-f]{32}\.retired\\home\\Packages\\[^\\]+\\LocalState$/u.test(path))).toBe(true);
    expect(state.removed.some((path) => path.startsWith("D:\\work"))).toBe(false);
    expect(state.files.has("D:\\work\\tool.exe")).toBe(true);
    expect(state.ops.some((op) => /^chmod .*(?:escape|LocalState)$/u.test(op))).toBe(false);
  });

  it("renames the tree to its retired sibling before deleting anything inside it", async () => {
    const holder = await spawnMxcBundledHolder(input());
    const root = winPath.dirname(lastSpec().home);
    state.files.add(`${root}\\temp\\scratch.txt`);
    await holder.release();
    const rename = state.ops.findIndex((op) => op.startsWith(`rename ${root} -> `));
    expect(rename).toBe(0);
    expect(state.ops[0]).toMatch(new RegExp(String.raw` -> ${STAGING_PARENT_PATTERN}\\[0-9a-f]{32}\.retired$`, "u"));
    expect(state.ops.slice(1).every((op) => !op.includes(root + "\\"))).toBe(true);
    expect(state.removed.some((path) => /[0-9a-f]{32}\.retired\\temp\\scratch\.txt$/u.test(path))).toBe(true);
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  it("clears a read-only attribute before unlinking, and never chmods a planted link", async () => {
    const holder = await spawnMxcBundledHolder(input());
    const temp = lastSpec().temp;
    state.files.add(`${temp}\\locked.txt`);
    state.readonly.add(`${temp}\\locked.txt`);
    state.links.set(`${temp}\\escape`, "D:\\work\\tool.exe");
    await holder.release();
    const chmod = state.ops.findIndex((op) => /^chmod .*\\locked\.txt$/u.test(op));
    const unlink = state.ops.findIndex((op) => /^unlink .*\\locked\.txt$/u.test(op));
    expect(chmod).toBeGreaterThan(-1);
    expect(unlink).toBeGreaterThan(chmod);
    expect(state.ops.some((op) => /^chmod .*\\escape$/u.test(op))).toBe(false);
    expect(state.files.has("D:\\work\\tool.exe")).toBe(true);
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  describe("leftovers under the shared staging parent", () => {
    const P = SYNTHETIC_MXC_STAGING_PARENT;
    const GONE_PID = 0x7fff_fff0;
    const id = (digit: string): string => digit.repeat(32);
    const owned = (digit: string, owner: unknown, suffix = ""): string => {
      const root = `${P}\\${id(digit)}`;
      state.dirs.add(`${root}${suffix}`);
      state.dirs.add(`${root}${suffix}\\temp`);
      if (owner !== undefined) {
        state.files.add(`${root}.owner`);
        state.contents.set(`${root}.owner`.toLowerCase(), typeof owner === "string" ? owner : JSON.stringify(owner));
      }
      return root;
    };
    const gone = { pid: GONE_PID, start: "1", instance: "feedfeedfeedfeed" };
    const running = { pid: process.ppid, start: null, instance: "feedfeedfeedfeed" };

    beforeEach(() => { state.dirs.add(P); });

    it("writes a holder's owner marker before its tree and removes it after the tree", async () => {
      const holder = await spawnMxcBundledHolder(input());
      const root = winPath.dirname(lastSpec().home);
      const owner = JSON.parse(state.contents.get(`${root}.owner`.toLowerCase()) ?? "null") as { pid: number; start: string | null; instance: string };
      expect(owner).toEqual({ pid: process.pid, start: null, instance: expect.stringMatching(/^[0-9a-f]{16}$/u) });
      await holder.release();
      expect(state.files.has(`${root}.owner`)).toBe(false);
      // The marker is the last thing removed.
      expect(state.removed.at(-1)).toBe(`${root}.owner`);
    });

    it("removes the trees of processes that are gone, without following a link", async () => {
      const crashed = owned("a", gone);
      state.files.add(`${crashed}\\temp\\locked.txt`);
      state.readonly.add(`${crashed}\\temp\\locked.txt`);
      state.links.set(`${crashed}\\temp\\escape`, "D:\\work");
      const interrupted = owned("b", gone, ".retired");
      await spawnMxcBundledHolder(input());
      expect(state.spawn).toHaveBeenCalledTimes(1);
      for (const root of [crashed, interrupted]) {
        expect([...state.dirs].some((dir) => dir.startsWith(root))).toBe(false);
        expect(state.files.has(`${root}.owner`)).toBe(false);
      }
      // The crashed tree is retired before anything inside it is deleted, and the link is unlinked itself.
      expect(state.ops).toContain(`rename ${crashed} -> ${crashed}.retired`);
      expect(state.removed).toContain(`${crashed}.retired\\temp\\escape`);
      expect(state.removed.some((path) => path.startsWith("D:\\work"))).toBe(false);
      expect(state.files.has("D:\\work\\tool.exe")).toBe(true);
    });

    it("keeps every tree it cannot prove abandoned", async () => {
      const otherInstance = owned("a", running);
      const otherCopy = owned("b", { pid: process.pid, start: null, instance: "another-copy" });
      const unmarked = owned("c", undefined);
      const unreadable = owned("d", "not json");
      const wrongShape = owned("e", { pid: "1", start: "1", instance: "x" });
      const held = owned("f", gone);
      state.live = [`${held}\\temp`];
      // A marker beside a link is not a staging tree: the link and its target stay.
      state.links.set(`${P}\\${id("9")}`, "D:\\work");
      state.files.add(`${P}\\${id("9")}.owner`);
      state.contents.set(`${P}\\${id("9")}.owner`.toLowerCase(), JSON.stringify(gone));
      // Names that are not a run id are never read as one.
      state.dirs.add(`${P}\\supervisor-state`);
      state.files.add(`${P}\\supervisor-state.owner`);
      await spawnMxcBundledHolder(input());
      expect(state.spawn).toHaveBeenCalledTimes(1);
      for (const root of [otherInstance, otherCopy, unmarked, unreadable, wrongShape, held]) expect(state.dirs.has(root), root).toBe(true);
      expect(state.links.has(`${P}\\${id("9")}`)).toBe(true);
      expect(state.dirs.has(`${P}\\supervisor-state`)).toBe(true);
      expect(state.removed).toEqual([]);
      // Owners without a recorded creation time are not asked about.
      expect(state.probe).not.toHaveBeenCalled();
    });

    it("removes a running pid's tree only once its creation time is no longer the recorded one", async () => {
      const reused = owned("a", { pid: process.ppid, start: "111", instance: "feedfeedfeedfeed" });
      const same = owned("b", { pid: process.ppid, start: "222", instance: "feedfeedfeedfeed" });
      const answer = { resolve: (_states: Map<number, unknown>): void => {} };
      state.probe.mockReturnValue(new Promise((resolve) => { answer.resolve = resolve; }));
      await spawnMxcBundledHolder(input());
      expect(state.probe).toHaveBeenCalledTimes(1);
      expect(state.probe).toHaveBeenCalledWith([process.ppid]);
      expect(state.dirs.has(reused)).toBe(true);
      // The answer names one creation time for the pid: the tree recorded with another is abandoned, the other is not.
      answer.resolve(new Map([[process.ppid, { running: true, startTime: "222" }]]));
      await vi.waitFor(() => expect(state.dirs.has(reused)).toBe(false));
      expect(state.files.has(`${reused}.owner`)).toBe(false);
      expect(state.dirs.has(same)).toBe(true);
      // The parent's other instances are asked about once per process.
      await spawnMxcBundledHolder(input());
      expect(state.probe).toHaveBeenCalledTimes(1);
    });

    it.each(["EPERM", "EBUSY"])("keeps a leftover whole when its rename fails with %s, and removes it on a later start", async (code) => {
      // A process that outlived its owner still uses the tree.
      const held = owned("a", gone);
      state.dirs.add(`${held}\\home`);
      state.files.add(`${held}\\home\\state.db`);
      state.links.set(`${held}\\temp\\escape`, "D:\\work");
      state.renameFail.set(held, code);
      await spawnMxcBundledHolder(input());
      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(state.removed).toEqual([]);
      expect(state.ops.some((op) => op.includes(held))).toBe(false);
      for (const dir of [held, `${held}\\home`, `${held}\\temp`]) expect(state.dirs.has(dir), dir).toBe(true);
      expect(state.files.has(`${held}\\home\\state.db`)).toBe(true);
      expect(state.files.has(`${held}.owner`)).toBe(true);
      state.renameFail.clear();
      await spawnMxcBundledHolder(input());
      expect([...state.dirs].some((dir) => dir.startsWith(held))).toBe(false);
      expect(state.files.has(`${held}.owner`)).toBe(false);
      expect(state.ops).toContain(`rename ${held} -> ${held}.retired`);
    });

    it("only warns when a leftover cannot be removed, and still starts the holder", async () => {
      const busy = owned("a", gone);
      state.files.add(`${busy}\\temp\\held.dll`);
      state.unlinkFail.add(`${busy}.retired\\temp\\held.dll`);
      await spawnMxcBundledHolder(input());
      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(state.files.has(`${busy}.retired\\temp\\held.dll`)).toBe(true);
      // The marker stays with what is left, so a later sweep can still prove whose it is.
      expect(state.files.has(`${busy}.owner`)).toBe(true);
    });
  });

  it("forms staging through the shared staging-shape check, before creating a holder directory", async () => {
    state.stagingRefusal = new MxcProcessContractError("shape refused");
    await expect(spawnMxcBundledHolder(input())).rejects.toThrow("shape refused");
    expect(state.spawn).not.toHaveBeenCalled();
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
  });

  it("starts nothing when the runtime root refuses the staging parent", async () => {
    state.stagingParentRefusal = new MxcRuntimeRootError("Container runtime root was not established when the sandbox started");
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcRuntimeRootError);
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.dirs.has(SYNTHETIC_MXC_STAGING_PARENT)).toBe(false);
    expect([...state.dirs].some((dir) => dir.startsWith(STAGING_PATH_PREFIX))).toBe(false);
    expect([...state.files].some((file) => file.startsWith(STAGING_PATH_PREFIX))).toBe(false);
  });

  it("creates no holder directory when the runtime root refuses right before the tree is created", async () => {
    state.stagingParentRefusal = new MxcRuntimeRootError("Container runtime root is no longer reached as it was when the sandbox started");
    state.stagingParentRefusalFrom = 2;
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcRuntimeRootError);
    expect(state.stagingParentCalls).toBe(2);
    expect(state.spawn).not.toHaveBeenCalled();
    expect([...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir))).toBe(false);
    expect([...state.files].some((file) => file.startsWith(STAGING_PATH_PREFIX))).toBe(false);
  });

  it("starts no holder in a tree created while the runtime root's path changed, and removes nothing through that path", async () => {
    state.stagingParentRefusal = new MxcRuntimeRootError("Container runtime root is no longer reached as it was when the sandbox started");
    state.stagingParentRefusalFrom = 3;
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcRuntimeRootError);
    expect(state.stagingParentCalls).toBe(3);
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.removed).toEqual([]);
    // The marker stays beside the tree, so a later sweep can prove whose it is.
    const ownerMarker = new RegExp(String.raw`^${STAGING_PARENT_PATTERN}\\[0-9a-f]{32}\.owner$`, "u");
    expect([...state.files].filter((file) => ownerMarker.test(file))).toHaveLength(1);
  });

  it("stays quarantined with its staging tree when termination is unverified, and retries cleanup", async () => {
    const holder = await spawnMxcBundledHolder(input());
    const home = lastSpec().home;
    spawned.release.mockRejectedValueOnce(new MxcProcessCleanupError("death unverified"));
    await expect(holder.release()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    expect(holder.quarantined).toBe(true);
    expect(state.dirs.has(home)).toBe(true);
    await holder.release();
    expect(spawned.release).toHaveBeenCalledTimes(2);
    expect(holder.quarantined).toBe(true);
  });

  it("keeps staging after an unverified startup cleanup and removes it after any other startup failure", async () => {
    state.spawn.mockRejectedValueOnce(new MxcProcessCleanupError("startup cleanup unverified"));
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcProcessCleanupError);
    const kept = (state.spawn.mock.calls[0]![0] as Spec).home;
    expect(state.dirs.has(kept)).toBe(true);
    state.spawn.mockRejectedValueOnce(new MxcProcessContractError("refused"));
    await expect(spawnMxcBundledHolder(input())).rejects.toBeInstanceOf(MxcProcessContractError);
    const removed = (state.spawn.mock.calls[1]![0] as Spec).home;
    expect(state.dirs.has(removed)).toBe(false);
  });

  it("retires failed worker staging on verified parent release across re-enables", async () => {
    const { registerMxcHolderLifetime, registerMxcPluginChildHolder } = await import("../../permissions/mxc-holder-lifetime.js");
    const { spawnWorker, WorkerAlreadyRunningError } = await import("../../permissions/worker-spawn.js");
    const request = { pluginId: "worker-staging", workerId: "indexer", command: NODE, control: "output-only-v1" } as const;
    const registerParent = () => {
      const parent = { confinement: "windows-mxc" } as NonNullable<Parameters<typeof spawnMxcBundledHolder>[0]["parent"]>;
      return registerMxcPluginChildHolder(request.pluginId, parent, () => true);
    };
    let withdrawParent = registerParent();
    try {
      for (let cycle = 0; cycle < 2; cycle += 1) {
        const cleanupError = new MxcProcessCleanupError("Startup cleanup is unverified");
        const children: ReturnType<typeof registerMxcHolderLifetime>[] = [];
        const parent = registerMxcHolderLifetime("plugin", async retry => {
          await Promise.all(children.map(child => retry ? child.retryRelease() : child.release()));
        });
        state.spawn.mockImplementationOnce(async spec => {
          const child = registerMxcHolderLifetime("starting worker", async retry => {
            if (!retry) throw cleanupError;
            await spec.releaseStaging?.();
          });
          children.push(child);
          spec.onLifetimeRegistered(child.released);
          await child.release();
        });
        await expect(spawnWorker(request)).rejects.toBe(cleanupError);
        await expect(parent.release()).rejects.toBe(cleanupError);
        const { home, temp } = lastSpec();
        const marker = `${winPath.dirname(home)}.owner`;
        expect(state.dirs.has(home)).toBe(true);
        expect(state.dirs.has(temp)).toBe(true);
        expect(state.files.has(marker)).toBe(true);

        withdrawParent();
        withdrawParent = registerParent();
        await expect(spawnWorker(request)).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
        await parent.retryRelease();
        expect(state.dirs.has(home)).toBe(false);
        expect(state.dirs.has(temp)).toBe(false);
        expect(state.files.has(marker)).toBe(false);
        expect([...state.dirs].filter(dir => STAGING_TREE_PATTERN.test(dir))).toEqual([]);
        expect([...state.files].filter(file => file.startsWith(STAGING_PATH_PREFIX))).toEqual([]);
      }
      const refusal = new MxcProcessContractError("Replacement reached native start");
      state.spawn.mockRejectedValueOnce(refusal);
      await expect(spawnWorker(request)).rejects.toBe(refusal);
    } finally {
      withdrawParent();
    }
  });

  it("removes preflight staging before returning a typed limitation", async () => {
    const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError("D:\\work\\.ave\\commands", "D:\\work"), []);
    state.spawn.mockRejectedValueOnce(limitation);
    await expect(spawnMxcBundledHolder(input({ allowProtectedNameLimitation: true }))).rejects.toBe(limitation);
    expect(state.dirs.has(lastSpec().home)).toBe(false);
  });
});

describe("container refusal copy (row 6 disclosure)", () => {
  const plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "bash-incompatible" } });
  const refusals = (): readonly (Error & { code: string })[] => [
    new holderModule.MxcExecutableNotAdmissibleError("detail"),
    new holderModule.MxcHolderWorkspaceBusyError(),
    new holderModule.MxcHolderWorkspaceBusyError(true),
    new holderModule.MxcBashIncompatibleError(plan),
    new holderModule.MxcHolderEnvironmentRefusedError(["NODE_OPTIONS"]),
    new holderModule.MxcHolderQuarantinedError("mcp:fs"),
    new WorkerTransportUnsupportedError(),
    new MxcNativeEntryRequiredError(),
    new PluginChildTerminationUnverifiedError("demo", {}),
    new MxcExtensionReadinessRefusedError(),
    new ConfinementStateWriteGrantError("C:\\state", "container-runtime"),
    new ConfinementStateWriteGrantError(undefined),
    new ConfinementStateWriteGrantError("C:\\elsewhere", "grant-unresolved"),
    new MxcWritableDenyAncestorError("D:\\work\\.agents", "D:\\work"),
  ];

  it.each(["en", "ko"] as const)("localizes every refusal from a real %s key and keeps its stable code", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const codes = refusals().map((error) => {
        // A missing key would render the raw key; a missing placeholder would render the braces.
        expect(error.message).not.toMatch(/be_[A-Za-z]+\.|\{[A-Za-z]+\}/u);
        expect(error.message.endsWith(`(${error.code})`)).toBe(true);
        return error.code;
      });
      expect(codes).toEqual(["executable-not-admissible", "holder-workspace-busy", "holder-workspace-busy", "bash-incompatible", "holder-environment-refused",
        "holder-quarantined", "worker-transport-unsupported", "native-entry-required", "plugin-child-termination-unverified",
        "extension-readiness-refused", "confinement-state-write-grant", "confinement-state-write-grant",
        "confinement-state-write-grant", "writable-deny-ancestor"]);
    } finally {
      setLocale(previous);
    }
  });

  it.each(["en", "ko"] as const)("names the writable-deny-ancestor rule, the denied path and its grant in %s, bounded so a 500-byte cut keeps the code", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const short = new MxcWritableDenyAncestorError("D:\\work\\.agents", "D:\\work");
      expect(short).toMatchObject({ denied: "D:\\work\\.agents", grant: "D:\\work" });
      expect(short.message).toBe(t("be_mxcExtensionErrors.writableDenyAncestor", { denied: "D:\\work\\.agents", grant: "D:\\work", code: "writable-deny-ancestor" }));
      expect(short.message).toContain("D:\\work\\.agents");
      expect(short.message).toMatch(/D:\\work[^\\]/u);
      const grant = `D:\\${"한".repeat(200)}`;
      const long = new MxcWritableDenyAncestorError(`${grant}\\${"d".repeat(400)}\\.agents`, grant);
      expect(long.message.endsWith("(writable-deny-ancestor)")).toBe(true);
      expect(long.message.includes(".agents")).toBe(true);
      expect(Buffer.byteLength(long.message)).toBeLessThanOrEqual(500);
      expect(long.message).not.toMatch(/S-1-|\{[A-Za-z]+\}/u);
    } finally {
      setLocale(previous);
    }
  });

  it.each(["en", "ko"] as const)("resolves the hook and lifecycle quarantine refusals from real %s keys", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      for (const [key, vars] of [
        ["be_scriptHookRunner.containedSettleDeadline", { ms: 10, code: "hook-settle-deadline" }],
        ["be_scriptHookRunner.containedTerminationUnverified", { detail: "x", code: "hook-termination-unverified" }],
        ["be_runtimeIndex.lifecycleQuarantined", { pluginId: "demo", reason: "x", code: "plugin-lifecycle-quarantined" }],
      ] as const) {
        const text = t(key, vars);
        expect(text).not.toContain(key);
        expect(text).not.toMatch(/\{[a-zA-Z]+\}/u);
        expect(text.endsWith(`(${vars.code})`)).toBe(true);
      }
    } finally {
      setLocale(previous);
    }
  });
});

describe("plugin child start resources", () => {
  const GEN = "C:\\ave\\plugins\\fs\\gen";
  const DATA = "C:\\ave\\mcp\\fs\\sandbox";
  const intent = (overrides: Partial<Parameters<typeof prepareMxcPluginChildLaunch>[0]> = {}): Parameters<typeof prepareMxcPluginChildLaunch>[0] =>
    ({ pluginId: "fs", command: NODE, cwd: GEN, pluginDataDir: DATA, baseEnv: { SYSTEMROOT: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1" }, envelope: { read: [GEN, DATA], write: [DATA] }, ...overrides });
  const stagingExists = (): boolean => [...state.dirs].some((dir) => STAGING_TREE_PATTERN.test(dir));

  it("lays out a fresh staging HOME/temp and the captured ownership, and spawns nothing", async () => {
    const launch = await prepareMxcPluginChildLaunch(intent());
    const staging = winPath.dirname(launch.home);
    expect(staging).toMatch(STAGING_ROOT_PATTERN);
    expect(launch.temp).toBe(winPath.join(staging, "temp"));
    expect(state.dirs.has(launch.home) && state.dirs.has(launch.temp)).toBe(true);
    expect(launch.filesystemOwnership).toEqual({ readRoots: [GEN], writeRoots: [DATA, staging], hostStorageRoots: [resolvePluginHostStorageDir(DATA)] });
    expect(launch).not.toHaveProperty("probe");
    expect(launch.signal.aborted).toBe(false);
    expect(state.spawn).not.toHaveBeenCalled();
    const second = await prepareMxcPluginChildLaunch(intent());
    expect(winPath.dirname(second.home)).not.toBe(staging);
    await launch.release();
    expect(state.dirs.has(launch.home) || state.dirs.has(staging)).toBe(false);
    expect(state.dirs.has(second.home)).toBe(true);
  });

  it("refuses when the container backend is not selected, and revokes a prepared launch once it is withdrawn", async () => {
    const launch = await prepareMxcPluginChildLaunch(intent());
    expect(() => launch.assertCurrent()).not.toThrow();
    state.plan = UNAVAILABLE;
    expect(() => launch.assertCurrent()).toThrow(MxcProcessContractError);
    await expect(prepareMxcPluginChildLaunch(intent())).rejects.toBeInstanceOf(MxcProcessContractError);
  });

  it("refuses an executable inside its write roots or a live workspace writer, before any staging exists", async () => {
    await expect(prepareMxcPluginChildLaunch(intent({ command: "C:\\ave\\mcp\\fs\\sandbox\\tool.exe" })))
      .rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
    state.live = ["D:\\work\\out"];
    await expect(prepareMxcPluginChildLaunch(intent({ envelope: { read: [GEN, "D:\\work"], write: ["D:\\work"] } })))
      .rejects.toBeInstanceOf(MxcHolderWorkspaceBusyError);
    expect(stagingExists()).toBe(false);
  });

  it("refuses a loader or SDK override in the child's environment by name, before any staging exists", async () => {
    for (const baseEnv of [{ NODE_OPTIONS: "--require x" }, { ELECTRON_RUN_AS_NODE: "0" }]) {
      await expect(prepareMxcPluginChildLaunch(intent({ baseEnv }))).rejects.toBeInstanceOf(MxcHolderEnvironmentRefusedError);
    }
    expect(stagingExists()).toBe(false);
  });
});

// Last in the file: it loads the modules a second time.
it("finds python behind the Windows app alias, which is no install", async () => {
  // The alias folder is taken when the module loads.
  vi.stubEnv("LOCALAPPDATA", "E:\\local");
  const alias = "E:\\local\\Microsoft\\WindowsApps";
  for (const dir of ["E:\\", "E:\\local", "E:\\local\\Microsoft", alias, "E:\\Python314", "P:\\", "P:\\Packages"]) state.dirs.add(dir);
  state.links.set(`${alias}\\python.exe`, "P:\\Packages\\python.exe");
  for (const file of ["P:\\Packages\\python.exe", "E:\\Python314\\python.exe"]) state.files.add(file);
  vi.resetModules();
  const drives = await import("../../shared/windows-drive-type.js");
  const { findHostProgram } = await import("../../shared/host-program-path.js");
  const fresh = await import("../contained-path-runtime.js");
  drives.setWindowsDriveTypeForTest(() => 3);
  try {
    expect(findHostProgram("python", { PATH: alias }, "win32")).toBe(`${alias}\\python.exe`);
    vi.stubEnv("PATH", `${alias};E:\\Python314`);
    expect((await fresh.resolveShellPathRuntimes([])).installed).toEqual([{ name: "python", image: "E:\\Python314\\python.exe" }]);
    vi.stubEnv("PATH", alias);
    expect(await fresh.resolveShellPathRuntimes([])).toEqual({ installed: [], folders: [] });
  } finally {
    drives.setWindowsDriveTypeForTest();
    vi.unstubAllEnvs();
  }
});
