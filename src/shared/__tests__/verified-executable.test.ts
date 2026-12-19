import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const filesystem = vi.hoisted(() => ({ stat: vi.fn(), entries: vi.fn(), realpath: vi.fn(), access: vi.fn() }));
const nativeFacts = vi.hoisted(() => ({ read: vi.fn(), pin: vi.fn() }));
const systemHelper = vi.hoisted(() => ({ exec: vi.fn() }));
// The non-blocking driver observes the same fixture through its own entry points,
// so a test can prove which driver performed each check.
const asynchronous = vi.hoisted(() => {
  const settle = <T>(read: () => T): Promise<T> => new Promise((resolve, reject) => setImmediate(() => {
    try { resolve(read()); } catch (error) { reject(error); }
  }));
  return {
    stat: vi.fn((path: string) => settle(() => filesystem.stat(path))),
    entries: vi.fn((path: string) => settle(() => filesystem.entries(path))),
    realpath: vi.fn((path: string) => settle(() => filesystem.realpath(path))),
    access: vi.fn((path: string, mode: number) => settle(() => filesystem.access(path, mode))),
    exec: vi.fn((file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout?: string) => void) => {
      setImmediate(() => {
        let stdout: string;
        try { stdout = systemHelper.exec(file, args, options); } catch (error) { callback(error as Error); return; }
        callback(null, stdout);
      });
    }),
  };
});
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFileSync: systemHelper.exec, execFile: asynchronous.exec,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  lstatSync: filesystem.stat, readdirSync: filesystem.entries, realpathSync: filesystem.realpath, accessSync: filesystem.access,
  // The asynchronous driver uses the callback form, which shares realpathSync's resolution.
  realpath: (path: string, callback: (error: Error | null, resolved?: string) => void) => {
    asynchronous.realpath(path).then((resolved) => callback(null, resolved), (error: Error) => callback(error));
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  lstat: asynchronous.stat, readdir: asynchronous.entries, access: asynchronous.access,
}));
vi.mock("../windows-path-facts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../windows-path-facts.js")>(), readWindowsDacls: nativeFacts.read, pinWindowsPaths: nativeFacts.pin,
}));

interface Entry {
  directory: boolean;
  uid: number;
  mode: number;
  link?: boolean;
}
const entries = new Map<string, Entry>();
const INSTALLATION = "/opt/tools/reader";
const EXECUTABLE = `${INSTALLATION}/reader`;
const DEPENDENCIES = "/usr/lib/reader-support";
const ORIGINAL_UID = Object.getOwnPropertyDescriptor(process, "getuid");
const ORIGINAL_EUID = Object.getOwnPropertyDescriptor(process, "geteuid");

function declareEntries({ directories = [], files = [] }: {
  readonly directories?: readonly string[];
  readonly files?: readonly string[];
}): void {
  for (const [directory, paths] of [[true, directories], [false, files]] as const) {
    for (const path of paths) {
      if (entries.has(path)) throw new Error("Duplicate fixture path");
      entries.set(path, { directory, uid: 0, mode: directory ? 0o40755 : 0o100755 });
    }
  }
}

beforeEach(() => {
  vi.resetModules();
  Object.defineProperty(process, "getuid", { configurable: true, value: () => 1001 });
  Object.defineProperty(process, "geteuid", { configurable: true, value: () => 1001 });
  entries.clear();
  for (const mock of [...Object.values(filesystem), nativeFacts.read, systemHelper.exec]) mock.mockReset();
  for (const mock of Object.values(asynchronous)) mock.mockClear();
  declareEntries({
    directories: ["/", "/opt", "/opt/tools", INSTALLATION, `${INSTALLATION}/lib`, "/usr", "/usr/lib", DEPENDENCIES],
    files: [EXECUTABLE, `${INSTALLATION}/lib/startup`, `${DEPENDENCIES}/startup`],
  });
  filesystem.stat.mockImplementation((path: string) => {
    const entry = entries.get(path);
    if (!entry) throw Object.assign(new Error("Missing fixture entry"), { code: "ENOENT" });
    return { ...entry, isDirectory: () => entry.directory, isFile: () => !entry.directory && !entry.link, isSymbolicLink: () => entry.link === true };
  });
  filesystem.entries.mockImplementation((path: string) => [...entries.keys()].filter(child => child.startsWith(`${path}/`) && !child.slice(path.length + 1).includes("/")).map(child => child.slice(path.length + 1)));
  filesystem.realpath.mockImplementation((path: string) => path);
  filesystem.access.mockImplementation((_path: string, mode: number) => {
    if (mode === 2) throw Object.assign(new Error("Protected fixture entry"), { code: "EACCES" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (ORIGINAL_UID) Object.defineProperty(process, "getuid", ORIGINAL_UID);
  else Reflect.deleteProperty(process, "getuid");
  if (ORIGINAL_EUID) Object.defineProperty(process, "geteuid", ORIGINAL_EUID);
  else Reflect.deleteProperty(process, "geteuid");
  vi.unstubAllEnvs();
  vi.doUnmock("node:path");
});

describe("verified executable installations", () => {
  it("uses the executable directory by default and returns an immutable descriptor", async () => {
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    const verified = resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux");
    expect(verified).toEqual({ executable: EXECUTABLE });
    expect(Object.isFrozen(verified)).toBe(true);
    expect(filesystem.stat.mock.calls.map(([path]) => path)).toContain(`${INSTALLATION}/lib/startup`);
    expect(filesystem.stat.mock.calls.map(([path]) => path)).not.toContain(DEPENDENCIES);
  });

  it.each(["linux", "darwin"] as const)("uses selected platform paths with native host defaults: %s", async platform => {
    vi.doMock("node:path", async importOriginal => {
      const original = await importOriginal<typeof import("node:path")>();
      return { ...original, ...original.win32, default: original.win32, posix: original.posix, win32: original.win32 };
    });
    declareEntries({ directories: ["/bin"], files: ["/bin/ls"] });
    systemHelper.exec.mockImplementation((_image: string, args: readonly string[]) => args.slice(1).map(path =>
      `${entries.get(path)?.directory ? "d" : "-"}rwxr-xr-x 1 root wheel ${path}\n`).join(""));
    const hostPaths = await import("node:path");
    expect(hostPaths.normalize(EXECUTABLE)).toBe(String.raw`\opt\tools\reader\reader`);
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], platform)).toEqual({ executable: EXECUTABLE });
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], platform)).toEqual({ executable: EXECUTABLE });
    expect(filesystem.stat.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining(["/", "/opt", "/opt/tools", `${INSTALLATION}/lib/startup`, `${DEPENDENCIES}/startup`]));
  });

  it("tries fixed candidates in order and caches both unsuccessful and successful evidence", async () => {
    const candidates = [{ executable: "/opt/missing/reader" }, { executable: EXECUTABLE }];
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    const verified = resolveVerifiedExecutable(candidates, "linux");
    expect(verified).toEqual({ executable: EXECUTABLE });
    const inspections = filesystem.stat.mock.calls.length;
    expect(resolveVerifiedExecutable(candidates, "linux")).toBe(verified);
    expect(filesystem.stat.mock.calls).toHaveLength(inspections);
    expect(filesystem.realpath.mock.calls.map(([path]) => path)).toEqual(["/opt/missing/reader", EXECUTABLE]);
  });

  it("proves an explicit image file and its ancestors without enumerating siblings", async () => {
    entries.get(`${INSTALLATION}/lib/startup`)!.uid = 1001;
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    const verified = resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [EXECUTABLE] }], "linux");
    expect(verified).toEqual({ executable: EXECUTABLE });
    expect(filesystem.stat.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining([EXECUTABLE, INSTALLATION, "/opt/tools", "/opt", "/"]));
    expect(filesystem.entries).not.toHaveBeenCalled();
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux")).toBeNull();
  });

  it.each([
    ["image owner", EXECUTABLE, { uid: 1001 }],
    ["image write", EXECUTABLE, { mode: 0o100775 }],
    ["image link", EXECUTABLE, { link: true }],
    ["ancestor owner", "/opt/tools", { uid: 1001 }],
    ["dependency write", `${DEPENDENCIES}/startup`, { mode: 0o100775 }],
  ] as const)("refuses unsafe explicit file-root evidence: %s", async (_label, path, change) => {
    Object.assign(entries.get(path)!, change);
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [EXECUTABLE, `${DEPENDENCIES}/startup`] }], "linux")).toBeNull();
  });

  it("proves mixed file and directory roots", async () => {
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [EXECUTABLE, DEPENDENCIES] }], "linux")).toEqual({ executable: EXECUTABLE });
    expect(filesystem.entries.mock.calls.map(([path]) => path)).toEqual([DEPENDENCIES]);
  });

  it("requires positive plain access records for explicit image files", async () => {
    declareEntries({ directories: ["/bin"], files: ["/bin/ls"] });
    systemHelper.exec.mockImplementation((_image: string, args: readonly string[]) => args.slice(1).map(path =>
      `${entries.get(path)?.directory ? "d" : "-"}rwxr-xr-x 1 root wheel ${path}\n`).join(""));
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [EXECUTABLE] }], "darwin")).toEqual({ executable: EXECUTABLE });
    expect(systemHelper.exec).toHaveBeenCalledWith("/bin/ls", ["-lde", EXECUTABLE], expect.anything());
    expect(filesystem.entries).not.toHaveBeenCalled();
  });

  it("proves every explicit dependency tree and its ancestors", async () => {
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toEqual({ executable: EXECUTABLE });
    expect(filesystem.stat.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining(["/usr", "/usr/lib", DEPENDENCIES, `${DEPENDENCIES}/startup`]));
  });

  it.each([
    ["dependency owner", `${DEPENDENCIES}/startup`, { uid: 1001 }],
    ["dependency mode", `${DEPENDENCIES}/startup`, { mode: 0o100775 }],
    ["dependency link", `${DEPENDENCIES}/startup`, { link: true }],
    ["dependency parent", "/usr/lib", { mode: 0o40777 }],
  ] as const)("refuses an unprotected %s", async (_label, path, change) => {
    Object.assign(entries.get(path)!, change);
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toBeNull();
  });

  it("does not reuse a positive proof when a candidate adds an unprotected root", async () => {
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux")).not.toBeNull();
    Object.assign(entries.get(`${DEPENDENCIES}/startup`)!, { uid: 1001 });
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toBeNull();
  });

  it("keeps a refusal scoped to its exact installation roots", async () => {
    Object.assign(entries.get(`${DEPENDENCIES}/startup`)!, { uid: 1001 });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toBeNull();
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux")).toEqual({ executable: EXECUTABLE });
  });

  it("caches a repaired dependency refusal until module restart", async () => {
    const candidates = [{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }];
    const dependency = entries.get(`${DEPENDENCIES}/startup`)!;
    dependency.uid = 1001;
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable(candidates, "linux")).toBeNull();
    const inspections = filesystem.stat.mock.calls.length;
    dependency.uid = 0;
    expect(resolveVerifiedExecutable(candidates, "linux")).toBeNull();
    expect(filesystem.stat.mock.calls).toHaveLength(inspections);
    vi.resetModules();
    const restarted = await import("../verified-executable.js");
    expect(restarted.resolveVerifiedExecutable(candidates, "linux")).toEqual({ executable: EXECUTABLE });
  });

  it("never transfers a platform proof to another platform", async () => {
    declareEntries({ directories: ["/bin"], files: ["/bin/ls"] });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux")).not.toBeNull();
    systemHelper.exec.mockReturnValue("");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "darwin")).toBeNull();
    expect(systemHelper.exec).toHaveBeenCalled();
  });

  it.each([
    { executable: EXECUTABLE, installationRoots: [] },
    { executable: EXECUTABLE, installationRoots: [DEPENDENCIES] },
    { executable: EXECUTABLE, installationRoots: ["/opt/tools/read"] },
    { executable: EXECUTABLE, installationRoots: [INSTALLATION, "relative"] },
    { executable: "reader" },
    { executable: `${INSTALLATION}/lib/../reader` },
  ])("refuses missing executable coverage or ambiguous paths: %j", async candidate => {
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([candidate], "linux")).toBeNull();
    expect(filesystem.stat).not.toHaveBeenCalled();
  });

  it("does not enumerate an additional writable installation root", async () => {
    entries.get(DEPENDENCIES)!.uid = 1001;
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toBeNull();
    expect(filesystem.entries.mock.calls.map(([path]) => path)).not.toContain(DEPENDENCIES);
  });

  it.each([64, 65])("keeps the installation depth boundary at %i", async depth => {
    declareEntries({ directories: Array.from({ length: depth }, (_, index) => INSTALLATION + "/nested".repeat(index + 1)) });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux") !== null).toBe(depth === 64);
  });

  it("shares the entry-count ceiling across all installation roots", async () => {
    const normalStat = filesystem.stat.getMockImplementation()!;
    const normalEntries = filesystem.entries.getMockImplementation()!;
    filesystem.stat.mockImplementation((path: string) => /\/entry[0-9]+$/.test(path)
      ? { uid: 0, mode: 0o100755, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }
      : normalStat(path));
    filesystem.entries.mockImplementation((path: string) => path === INSTALLATION || path === DEPENDENCIES
      ? [...normalEntries(path), ...Array.from({ length: 32_768 }, (_, index) => `entry${index}`)]
      : normalEntries(path));
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }], "linux")).toBeNull();
  });

  it("refuses effective administrative identity", async () => {
    Object.defineProperty(process, "geteuid", { configurable: true, value: () => 0 });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: EXECUTABLE }], "linux")).toBeNull();
  });
});

function fixtureEntry(path: string): Entry {
  const entry = entries.get(path);
  if (entry === undefined) throw new Error(`Missing fixture entry ${path}`);
  return entry;
}

type Resolver = typeof import("../verified-executable.js");
type Driver = "sync" | "async";

function resolveWith(module: Resolver, driver: Driver, candidates: Parameters<Resolver["resolveVerifiedExecutable"]>[0], platform: NodeJS.Platform) {
  return driver === "sync" ? Promise.resolve(module.resolveVerifiedExecutable(candidates, platform))
    : module.resolveVerifiedExecutableAsync(candidates, platform);
}

function declareDarwinHelper(output?: (path: string) => string | undefined): void {
  declareEntries({ directories: ["/bin"], files: ["/bin/ls"] });
  systemHelper.exec.mockImplementation((_image: string, args: readonly string[]) => args.slice(1).map(path =>
    output?.(path) ?? `${entries.get(path)?.directory ? "d" : "-"}rwxr-xr-x 1 root wheel ${path}\n`).join(""));
}

const PARITY_CASES: readonly {
  readonly name: string;
  readonly platform: "linux" | "darwin";
  readonly candidates: Parameters<Resolver["resolveVerifiedExecutable"]>[0];
  readonly arrange?: () => void;
}[] = [
  { name: "default directory root", platform: "linux", candidates: [{ executable: EXECUTABLE }] },
  { name: "missing first candidate", platform: "linux", candidates: [{ executable: "/opt/missing/reader" }, { executable: EXECUTABLE }] },
  { name: "mixed roots", platform: "linux", candidates: [{ executable: EXECUTABLE, installationRoots: [EXECUTABLE, DEPENDENCIES] }] },
  { name: "unprotected dependency", platform: "linux", candidates: [{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }],
    arrange: () => { fixtureEntry(`${DEPENDENCIES}/startup`).uid = 1001; } },
  { name: "writable ancestor", platform: "linux", candidates: [{ executable: EXECUTABLE }], arrange: () => { fixtureEntry("/opt/tools").mode = 0o40777; } },
  { name: "image link", platform: "linux", candidates: [{ executable: EXECUTABLE }], arrange: () => { fixtureEntry(EXECUTABLE).link = true; } },
  { name: "realpath mismatch", platform: "linux", candidates: [{ executable: EXECUTABLE }], arrange: () => { filesystem.realpath.mockImplementation(() => "/elsewhere"); } },
  { name: "writable image probe", platform: "linux", candidates: [{ executable: EXECUTABLE }], arrange: () => { filesystem.access.mockImplementation(() => undefined); } },
  { name: "unexpected access failure", platform: "linux", candidates: [{ executable: EXECUTABLE }],
    arrange: () => { filesystem.access.mockImplementation(() => { throw Object.assign(new Error("I/O"), { code: "EIO" }); }); } },
  { name: "depth boundary", platform: "linux", candidates: [{ executable: EXECUTABLE }],
    arrange: () => declareEntries({ directories: Array.from({ length: 65 }, (_, index) => INSTALLATION + "/nested".repeat(index + 1)) }) },
  { name: "ambiguous path", platform: "linux", candidates: [{ executable: `${INSTALLATION}/lib/../reader` }] },
  { name: "darwin plain access", platform: "darwin", candidates: [{ executable: EXECUTABLE, installationRoots: [EXECUTABLE] }], arrange: () => declareDarwinHelper() },
  { name: "darwin extended access", platform: "darwin", candidates: [{ executable: EXECUTABLE }],
    arrange: () => declareDarwinHelper((path) => path === `${INSTALLATION}/lib` ? `drwxr-xr-x+ 1 root wheel ${path}\n` : undefined) },
  { name: "darwin helper failure", platform: "darwin", candidates: [{ executable: EXECUTABLE }],
    arrange: () => { declareDarwinHelper(); systemHelper.exec.mockImplementation(() => { throw new Error("helper timed out"); }); } },
];

describe("asynchronous verified executable driver", () => {
  function snapshot(): Record<string, unknown[][]> {
    return {
      stat: [...filesystem.stat.mock.calls], entries: [...filesystem.entries.mock.calls],
      realpath: [...filesystem.realpath.mock.calls], access: [...filesystem.access.mock.calls], helper: [...systemHelper.exec.mock.calls],
    };
  }

  it.each(PARITY_CASES)("returns the synchronous proof and performs the same checks: $name", async ({ platform, candidates, arrange }) => {
    arrange?.();
    const outcomes: Record<Driver, { result: unknown; checks: Record<string, unknown[][]> }> = {} as never;
    for (const driver of ["sync", "async"] as const) {
      for (const mock of [...Object.values(filesystem), systemHelper.exec, ...Object.values(asynchronous)]) mock.mockClear();
      vi.resetModules();
      const module = await import("../verified-executable.js");
      const result = await resolveWith(module, driver, candidates, platform);
      outcomes[driver] = { result, checks: snapshot() };
      if (driver === "async") {
        // Every fixture observation came through a non-blocking entry point.
        expect(asynchronous.stat.mock.calls).toEqual(filesystem.stat.mock.calls);
        expect(asynchronous.entries.mock.calls).toEqual(filesystem.entries.mock.calls);
        expect(asynchronous.realpath.mock.calls).toEqual(filesystem.realpath.mock.calls);
        expect(asynchronous.access.mock.calls).toEqual(filesystem.access.mock.calls);
        expect(asynchronous.exec.mock.calls.map(([file, args]) => [file, args])).toEqual(systemHelper.exec.mock.calls.map(([file, args]) => [file, args]));
      } else {
        for (const mock of Object.values(asynchronous)) expect(mock).not.toHaveBeenCalled();
      }
    }
    expect(outcomes.async.result).toEqual(outcomes.sync.result);
    expect(outcomes.async.checks).toEqual(outcomes.sync.checks);
  });

  it("passes the helper the synchronous options", async () => {
    declareDarwinHelper();
    const { resolveVerifiedExecutableAsync } = await import("../verified-executable.js");
    await expect(resolveVerifiedExecutableAsync([{ executable: EXECUTABLE, installationRoots: [EXECUTABLE] }], "darwin")).resolves.toEqual({ executable: EXECUTABLE });
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    expect(asynchronous.exec).toHaveBeenCalledWith("/bin/ls", ["-lde", EXECUTABLE], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs, maxBuffer: 1024 * 1024,
    }, expect.any(Function));
  });

  it("shares one in-flight proof and one cache with the synchronous driver", async () => {
    const candidates = [{ executable: EXECUTABLE }];
    const { resolveVerifiedExecutable, resolveVerifiedExecutableAsync } = await import("../verified-executable.js");
    const [first, second] = await Promise.all([resolveVerifiedExecutableAsync(candidates, "linux"), resolveVerifiedExecutableAsync(candidates, "linux")]);
    expect(first).toEqual({ executable: EXECUTABLE });
    expect(second).toBe(first);
    expect(filesystem.realpath).toHaveBeenCalledTimes(1);
    const inspections = filesystem.stat.mock.calls.length;
    expect(resolveVerifiedExecutable(candidates, "linux")).toBe(first);
    await expect(resolveVerifiedExecutableAsync(candidates, "linux")).resolves.toBe(first);
    expect(filesystem.stat.mock.calls).toHaveLength(inspections);
  });

  it("shares cached refusals with the synchronous driver", async () => {
    const candidates = [{ executable: EXECUTABLE, installationRoots: [INSTALLATION, DEPENDENCIES] }];
    fixtureEntry(`${DEPENDENCIES}/startup`).uid = 1001;
    const { resolveVerifiedExecutable, resolveVerifiedExecutableAsync } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable(candidates, "linux")).toBeNull();
    const inspections = filesystem.stat.mock.calls.length;
    fixtureEntry(`${DEPENDENCIES}/startup`).uid = 0;
    await expect(resolveVerifiedExecutableAsync(candidates, "linux")).resolves.toBeNull();
    expect(filesystem.stat.mock.calls).toHaveLength(inspections);
  });

  it("refuses Windows proof as an unverified executable without caching a result", async () => {
    nativeFacts.read.mockReturnValue([]);
    const { resolveVerifiedExecutable, resolveVerifiedExecutableAsync } = await import("../verified-executable.js");
    await expect(resolveVerifiedExecutableAsync([{ executable: String.raw`C:\Tools\Reader\reader.exe` }], "win32")).resolves.toBeNull();
    expect(nativeFacts.read).not.toHaveBeenCalled();
    resolveVerifiedExecutable([{ executable: String.raw`C:\Tools\Reader\reader.exe` }], "win32");
    expect(nativeFacts.read).toHaveBeenCalled();
  });
});

const WINDOWS_ROOT = String.raw`C:\Tools\Reader`;
const WINDOWS_EXECUTABLE = `${WINDOWS_ROOT}\\reader.exe`;
const WINDOWS_DEPENDENCIES = String.raw`C:\Libraries\Reader`;
const SYSTEM = "S-1-5-18";
const USER = "S-1-5-21-100-200-300-1001";

function windowsFixture(): void {
  entries.clear();
  declareEntries({
    directories: ["C:\\", "C:\\Tools", WINDOWS_ROOT, "C:\\Libraries", WINDOWS_DEPENDENCIES],
    files: [WINDOWS_EXECUTABLE, `${WINDOWS_DEPENDENCIES}\\startup.dll`],
  });
  listedAsFiles.clear();
  filesystem.entries.mockImplementation((path: string, options?: { withFileTypes?: boolean }) => {
    const names = windowsChildren(path).map(child => child.slice(path.length + 1));
    return options?.withFileTypes
      ? names.map(name => ({ name, isFile: () => listedAsFiles.has(`${path}\\${name}`) || entries.get(`${path}\\${name}`)?.directory !== true }))
      : names;
  });
  nativeFacts.read.mockImplementation((paths: readonly string[], options?: WindowsDaclRequest) => {
    options?.framed?.groupTimes?.(Array.from({ length: Math.ceil(paths.length / 16) }, () => 0));
    return windowsRows(paths);
  });
}

function windowsChildren(path: string): string[] {
  return [...entries.keys()].filter(child => child.startsWith(`${path}\\`) && !child.slice(path.length + 1).includes("\\"));
}

interface WindowsDaclRequest {
  readonly framed?: { readonly timeoutMs: number; readonly groupTimes?: (groupMs: readonly number[]) => void };
}

// Entries whose parent's listing calls them plain files although they are not.
const listedAsFiles = new Set<string>();
const REQUEST_MS = 15_000;

function windowsRows(paths: readonly string[]) {
  return paths.map(path => ({
    exists: true, canonical: path, directory: entries.get(path)!.directory, ancestors: [], reparseTag: 0, attributes: 0,
    volumeSerial: "system-volume", fileId: path,
    elevated: false, currentUserSid: USER,
    dacl: { owner: SYSTEM, nullDacl: false, aces: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: SYSTEM }, { type: 0, flags: 0, mask: 0x1200a9, sid: USER }] },
  }));
}

function chunks<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / 16) }, (_, index) => items.slice(index * 16, index * 16 + 16));
}

/**
 * A helper whose request takes the spawn plus every path's work. A request past its timeout fails as main's did; a
 * framed one with group times reports each 16-path group's work.
 */
function timedWindowsHelper(spawnMs: number, workMs: (path: string) => number) {
  const requests: { paths: readonly string[]; framed: boolean; timeoutMs: number }[] = [];
  let now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  nativeFacts.read.mockImplementation((paths: readonly string[], options?: WindowsDaclRequest) => {
    const timeoutMs = options?.framed?.timeoutMs ?? REQUEST_MS;
    const groupMs = chunks(paths).map(group => group.reduce((sum, path) => sum + workMs(path), 0));
    const tookMs = spawnMs + groupMs.reduce((sum, ms) => sum + ms, 0);
    requests.push({ paths, framed: options?.framed !== undefined, timeoutMs });
    if (tookMs >= timeoutMs) {
      now += timeoutMs;
      throw Object.assign(new Error("CLI timeout"), { code: "ETIMEDOUT" });
    }
    now += tookMs;
    options?.framed?.groupTimes?.(groupMs);
    return windowsRows(paths);
  });
  return requests;
}

/** Main's walk under the same helper: ancestors in order, then 16 entries per request from the end of the queue. */
function mainProves(spawnMs: number, workMs: (path: string) => number): boolean {
  const within = (paths: readonly string[]) => spawnMs + paths.reduce((sum, path) => sum + workMs(path), 0) < REQUEST_MS;
  if (!within(["C:\\Tools", "C:\\"])) return false;
  const pending = [WINDOWS_ROOT];
  while (pending.length > 0) {
    const batch = pending.splice(Math.max(0, pending.length - 16), 16);
    if (!within(batch)) return false;
    for (const path of batch) if (entries.get(path)?.directory) pending.push(...windowsChildren(path));
  }
  return true;
}

describe("verified native installations", () => {
  it("proves every root with bounded native batches and caches its descriptor", async () => {
    windowsFixture();
    const candidates = [{ executable: WINDOWS_EXECUTABLE, installationRoots: [WINDOWS_ROOT, WINDOWS_DEPENDENCIES] }];
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    const verified = resolveVerifiedExecutable(candidates, "win32");
    expect(verified).toEqual({ executable: WINDOWS_EXECUTABLE, assertStillValid: expect.any(Function) });
    expect(nativeFacts.read.mock.calls.flatMap(([paths]) => paths)).toContain(`${WINDOWS_DEPENDENCIES}\\startup.dll`);
    expect(nativeFacts.read.mock.calls.every(([paths, options]) => (paths.length <= 16 && options === undefined)
      || (paths.length <= 64 && options?.framed?.groupTimes !== undefined))).toBe(true);
    const inspections = nativeFacts.read.mock.calls.length;
    expect(resolveVerifiedExecutable(candidates, "win32")).toBe(verified);
    expect(nativeFacts.read.mock.calls).toHaveLength(inspections);
    const read = nativeFacts.read.getMockImplementation();
    if (read === undefined) throw new Error("Expected a path facts fixture");
    const image = read([WINDOWS_EXECUTABLE])[0];
    nativeFacts.pin.mockReset().mockReturnValueOnce([image]).mockReturnValueOnce([{ ...image, fileId: "replacement" }]);
    expect(() => verified?.assertStillValid?.()).not.toThrow();
    expect(nativeFacts.pin).toHaveBeenCalledExactlyOnceWith([WINDOWS_EXECUTABLE]);
    expect(() => verified?.assertStillValid?.()).toThrow("Verified executable changed before spawn");
  });

  it("adopts a worker verdict into an empty entry without a walk and never replaces a settled one", async () => {
    windowsFixture();
    const candidates = [{ executable: WINDOWS_EXECUTABLE }];
    const { adoptWindowsInstallationProof, resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(adoptWindowsInstallationProof(WINDOWS_EXECUTABLE, [WINDOWS_ROOT], `system-volume:${WINDOWS_EXECUTABLE}`)).toBe(true);
    expect(adoptWindowsInstallationProof(WINDOWS_EXECUTABLE, [WINDOWS_ROOT], "system-volume:replacement")).toBe(false);
    const verified = resolveVerifiedExecutable(candidates, "win32");
    expect(nativeFacts.read).not.toHaveBeenCalled();
    const image = nativeFacts.read.getMockImplementation()?.([WINDOWS_EXECUTABLE])[0];
    nativeFacts.pin.mockReset().mockReturnValue([image]);
    expect(() => verified?.assertStillValid?.()).not.toThrow();
    expect(adoptWindowsInstallationProof("reader.exe", ["Tools"], "system-volume:reader.exe")).toBe(false);
  });

  it("keeps a synchronous refusal over a later worker verdict", async () => {
    windowsFixture();
    const normal = nativeFacts.read.getMockImplementation();
    if (normal === undefined) throw new Error("windowsFixture installs the native facts");
    nativeFacts.read.mockImplementation((paths: readonly string[]) => normal(paths).map((row: { canonical: string; dacl: { aces: unknown[] } }) =>
      row.canonical === "C:\\Tools" ? { ...row, dacl: { ...row.dacl, aces: [...row.dacl.aces, { type: 0, flags: 0, mask: 0x40, sid: USER }] } } : row));
    const { adoptWindowsInstallationProof, resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE }], "win32")).toBeNull();
    expect(nativeFacts.read).toHaveBeenCalled();
    expect(adoptWindowsInstallationProof(WINDOWS_EXECUTABLE, [WINDOWS_ROOT], `system-volume:${WINDOWS_EXECUTABLE}`)).toBe(false);
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE }], "win32")).toBeNull();
  });

  it("is adopted only by the PowerShell parser warm-up", async () => {
    const { readdirSync, readFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
      .map(path => path.replaceAll("\\", "/"))
      .filter(path => path.endsWith(".ts") && !path.includes("__tests__/") && readFileSync(`src/${path}`, "utf8").includes("adoptWindowsInstallationProof"));
    expect(sources.sort()).toEqual(["boot/steps/sandbox-init.ts", "shared/verified-executable.ts"]);
  });

  it("returns the uncached walk's image key, and none under an ancestor others can rewrite", async () => {
    windowsFixture();
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
    const inspections = nativeFacts.read.mock.calls.length;
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).not.toBeNull();
    expect(nativeFacts.read.mock.calls.length).toBeGreaterThan(inspections);
    const normal = nativeFacts.read.getMockImplementation();
    if (normal === undefined) throw new Error("windowsFixture installs the native facts");
    nativeFacts.read.mockImplementation((paths: readonly string[]) => normal(paths).map((row: { canonical: string; dacl: { aces: unknown[] } }) =>
      row.canonical === "C:\\Tools" ? { ...row, dacl: { ...row.dacl, aces: [...row.dacl.aces, { type: 0, flags: 0, mask: 0x40, sid: USER }] } } : row));
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
    expect(proveWindowsInstallationIdentity("relative.exe", [WINDOWS_ROOT])).toBeNull();
  });

  it.each(["write", "reparse", "owner"])("refuses unsafe additional native root evidence: %s", async failure => {
    windowsFixture();
    const normal = nativeFacts.read.getMockImplementation()!;
    nativeFacts.read.mockImplementation((paths: readonly string[]) => {
      const rows = normal(paths);
      paths.forEach((path, index) => {
        if (path !== WINDOWS_DEPENDENCIES) return;
        if (failure === "write") rows[index].dacl.aces.push({ type: 0, flags: 0, mask: 2, sid: USER });
        if (failure === "reparse") rows[index].reparseTag = 0xa000000c;
        if (failure === "owner") rows[index].dacl.owner = USER;
      });
      return rows;
    });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE, installationRoots: [WINDOWS_ROOT, WINDOWS_DEPENDENCIES] }], "win32")).toBeNull();
    expect(filesystem.entries.mock.calls.map(([path]) => path)).not.toContain(WINDOWS_DEPENDENCIES);
  });

  it.each([1024, 1025])("keeps the native entry-path boundary at %i characters", async length => {
    windowsFixture();
    const entry = `${WINDOWS_ROOT}\\${"x".repeat(length - WINDOWS_ROOT.length - 1)}`;
    declareEntries({ files: [entry] });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE }], "win32") !== null).toBe(length === 1024);
  });

  it("proves explicit native image and dependency file roots without enumerating siblings", async () => {
    windowsFixture();
    const dependency = `${WINDOWS_DEPENDENCIES}\\startup.dll`;
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE, installationRoots: [WINDOWS_EXECUTABLE, dependency] }], "win32"))
      .toEqual({ executable: WINDOWS_EXECUTABLE, assertStillValid: expect.any(Function) });
    expect(nativeFacts.read.mock.calls.flatMap(([paths]) => paths)).toEqual(expect.arrayContaining([WINDOWS_EXECUTABLE, WINDOWS_ROOT, dependency, WINDOWS_DEPENDENCIES]));
    expect(filesystem.entries).not.toHaveBeenCalled();
  });

  it.each(["write", "owner", "reparse"])("refuses unsafe explicit native image evidence: %s", async failure => {
    windowsFixture();
    const normal = nativeFacts.read.getMockImplementation()!;
    nativeFacts.read.mockImplementation((paths: readonly string[]) => {
      const rows = normal(paths);
      paths.forEach((path, index) => {
        if (path !== WINDOWS_EXECUTABLE) return;
        if (failure === "write") rows[index].dacl.aces.push({ type: 0, flags: 0, mask: 2, sid: USER });
        if (failure === "owner") rows[index].dacl.owner = USER;
        if (failure === "reparse") rows[index].reparseTag = 0xa000000c;
      });
      return rows;
    });
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    expect(resolveVerifiedExecutable([{ executable: WINDOWS_EXECUTABLE, installationRoots: [WINDOWS_EXECUTABLE] }], "win32")).toBeNull();
    expect(filesystem.entries).not.toHaveBeenCalled();
  });

  it("splits a frame only between groups, only on the helper's reply-overflow exit", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 63 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    const requests: { paths: number; framed: boolean }[] = [];
    const failFrames = (failure: { status: number } | { code: string }, over = 16) => nativeFacts.read.mockImplementation(
      (paths: readonly string[], options?: WindowsDaclRequest) => {
        requests.push({ paths: paths.length, framed: options?.framed !== undefined });
        if (paths.length > over) throw Object.assign(new Error("Windows path facts helper failed"), failure);
        options?.framed?.groupTimes?.(chunks(paths).map(() => 0));
        return windowsRows(paths);
      });

    failFrames({ status: 6 });
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
    // Four groups, then halves of two, then each group as main requested it.
    expect(requests.map(({ paths }) => paths)).toEqual([2, 1, 64, 32, 16, 16, 32, 16, 16]);
    expect(requests.filter(({ paths }) => paths <= 16).every(({ framed }) => !framed)).toBe(true);

    // Exit 4 (a pin or descriptor failure) and a reply past the transport buffer (ENOBUFS) refuse without reading again.
    for (const failure of [{ status: 4 }, { code: "ENOBUFS" }]) {
      requests.length = 0;
      failFrames(failure);
      expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
      expect(requests.map(({ paths }) => paths)).toEqual([2, 1, 64]);
    }

    // A group main requested alone is never split.
    requests.length = 0;
    failFrames({ status: 6 }, 1);
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
    expect(requests.map(({ paths }) => paths)).toEqual([2]);
  });

  it("joins main's next groups while each group taken listed only files, up to four, with a timeout per group", async () => {
    const files = Array.from({ length: 70 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`);
    windowsFixture();
    declareEntries({ files });
    declareEntries({ directories: [`${WINDOWS_ROOT}\\lib`], files: [`${WINDOWS_ROOT}\\lib\\a.dll`] });
    const requests: { paths: readonly string[]; timeoutMs: number | undefined }[] = [];
    nativeFacts.read.mockImplementation((paths: readonly string[], options?: WindowsDaclRequest) => {
      requests.push({ paths, timeoutMs: options?.framed?.timeoutMs });
      options?.framed?.groupTimes?.(chunks(paths).map(() => 0));
      return windowsRows(paths);
    });
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
    // Parents, the root, then its 72 entries: the last 16 hold lib, so they go alone, as main sent them. lib's child and
    // the next 15 list only files, so the remaining three groups (the last of 9) join them.
    expect(requests.map(({ paths, timeoutMs }) => [paths.length, timeoutMs])).toEqual([
      [2, undefined], [1, undefined], [16, undefined], [57, 4 * REQUEST_MS],
    ]);
    expect(requests[3]?.paths[15]).toBe(`${WINDOWS_ROOT}\\lib\\a.dll`);
  });

  it("reads the groups after a listed file that is a directory again, under its children, as main did", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 30 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    declareEntries({ directories: [`${WINDOWS_ROOT}\\odd`], files: [`${WINDOWS_ROOT}\\odd\\x.dll`] });
    listedAsFiles.add(`${WINDOWS_ROOT}\\odd`);
    const requests = timedWindowsHelper(0, () => 0);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
    const root = windowsChildren(WINDOWS_ROOT);
    expect(requests.map(({ paths }) => paths)).toEqual([
      ["C:\\Tools", "C:\\"], [WINDOWS_ROOT], [...root.slice(16), ...root.slice(0, 16)],
      [...root.slice(1, 16), `${WINDOWS_ROOT}\\odd\\x.dll`, root[0]],
    ]);
  });

  it("proves what main proved when each main request took about 11 s, though one held a directory", async () => {
    windowsFixture();
    const files = Array.from({ length: 30 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`);
    declareEntries({ files });
    declareEntries({ directories: [`${WINDOWS_ROOT}\\lib`], files: [`${WINDOWS_ROOT}\\lib\\a.dll`] });
    // 32 root entries. Main read the last 16 (lib among them), then lib's child with 15 earlier entries, then the first
    // entry alone: about 11 s each, with the work on the entries a 32-path frame would have read together.
    const root = windowsChildren(WINDOWS_ROOT);
    const work = new Map<string | undefined, number>([[root.at(-1), 10_000], [root[0], 10_000], [root[1], 10_000]]);
    const workMs = (path: string) => work.get(path) ?? 0;
    expect(mainProves(1_000, workMs)).toBe(true);
    timedWindowsHelper(1_000, workMs);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
  });

  it("refuses what main refused when one group took 16 s, though a joined frame would finish within two timeouts", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 31 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const root = windowsChildren(WINDOWS_ROOT);
    const workMs = (path: string) => (path === root.at(-1) ? 16_000 : path === root[0] ? 5_000 : 0);
    expect(mainProves(100, workMs)).toBe(false);
    timedWindowsHelper(100, workMs);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
  });

  it.each([
    { spawnMs: 400, proven: true },
    { spawnMs: 1_000, proven: false },
  ])("counts the frame's spawn against each group as main counted its own: 14.5 s of work, $spawnMs ms spawn", async ({ spawnMs, proven }) => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 31 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const root = windowsChildren(WINDOWS_ROOT);
    // The first 16 entries are main's second request; its work sits just under one timeout.
    const workMs = (path: string) => (path === root[0] ? 14_500 : path === root.at(-1) ? 1_000 : 0);
    expect(mainProves(spawnMs, workMs)).toBe(proven);
    const requests = timedWindowsHelper(spawnMs, workMs);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT]) !== null).toBe(proven);
    expect(requests.at(-1)?.paths).toHaveLength(32);
  });

  it("reaches main's proof or refusal on random trees and helper timings", async () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
    const integer = (limit: number) => Math.floor(random() * limit);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    const outcomes = { proven: 0, refused: 0, joined: 0 };
    for (let tree = 0; tree < 300; tree += 1) {
      windowsFixture();
      const directories = [WINDOWS_ROOT];
      for (let index = 0; index < integer(5); index += 1) {
        const parent = directories[integer(directories.length)] ?? WINDOWS_ROOT;
        const directory = `${parent}\\d${index}`;
        declareEntries({ directories: [directory] });
        directories.push(directory);
      }
      for (const directory of directories) {
        declareEntries({ files: Array.from({ length: integer(directory === WINDOWS_ROOT ? 70 : 40) }, (_, index) => `${directory}\\f${index}.dll`) });
      }
      for (const directory of directories.slice(1)) if (random() < 0.2) listedAsFiles.add(directory);
      const spawnMs = 50 + integer(1_500);
      const work = new Map([...entries.keys()].map(path => [path, random() < 0.04 ? 2_000 + integer(10_000) : integer(400)]));
      const workMs = (path: string) => work.get(path) ?? 0;
      const requests = timedWindowsHelper(spawnMs, workMs);
      const proven = proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT]) !== null;
      expect(proven, `tree ${tree}`).toBe(mainProves(spawnMs, workMs));
      outcomes[proven ? "proven" : "refused"] += 1;
      if (requests.some(({ paths }) => paths.length > 16)) outcomes.joined += 1;
    }
    expect(outcomes.proven).toBeGreaterThan(30);
    expect(outcomes.refused).toBeGreaterThan(30);
    expect(outcomes.joined).toBeGreaterThan(100);
  });

  it("asks main's 16-path requests alone while a helper session would carry them", async () => {
    vi.doMock("../windows-boot-path-facts.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../windows-boot-path-facts.js")>(), windowsPathFactsSessionCarriesDacl: () => true,
    }));
    try {
      windowsFixture();
      declareEntries({ files: Array.from({ length: 40 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
      const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
      expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
      expect(nativeFacts.read.mock.calls.map(([paths, options]) => [paths.length, options])).toEqual([
        [2, undefined], [1, undefined], [16, undefined], [16, undefined], [9, undefined],
      ]);
    } finally {
      vi.doUnmock("../windows-boot-path-facts.js");
    }
  });

  it("refuses a 64-path frame that hangs, at its 60 s timeout, and reads nothing after it", async () => {
    entries.clear();
    windowsFixture();
    declareEntries({ files: Array.from({ length: 70 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const requests: { paths: number; timeoutMs: number | undefined }[] = [];
    nativeFacts.read.mockImplementation((paths: readonly string[], options?: WindowsDaclRequest) => {
      requests.push({ paths: paths.length, timeoutMs: options?.framed?.timeoutMs });
      if (paths.length === 64) throw Object.assign(new Error("CLI timeout"), { code: "ETIMEDOUT" });
      return windowsRows(paths);
    });
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
    expect(requests).toEqual([{ paths: 2, timeoutMs: undefined }, { paths: 1, timeoutMs: undefined }, { paths: 64, timeoutMs: 60_000 }]);
  });

});
