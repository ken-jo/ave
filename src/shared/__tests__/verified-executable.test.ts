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
  filesystem.entries.mockImplementation((path: string) => [...entries.keys()].filter(child => child.startsWith(`${path}\\`) && !child.slice(path.length + 1).includes("\\")).map(child => child.slice(path.length + 1)));
  nativeFacts.read.mockImplementation((paths: readonly string[]) => paths.map(path => ({
    exists: true, canonical: path, directory: entries.get(path)!.directory, ancestors: [], reparseTag: 0, attributes: 0,
    volumeSerial: "system-volume", fileId: path,
    elevated: false, currentUserSid: USER,
    dacl: { owner: SYSTEM, nullDacl: false, aces: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: SYSTEM }, { type: 0, flags: 0, mask: 0x1200a9, sid: USER }] },
  })));
}

describe("verified native installations", () => {
  it("proves every root with bounded native batches and caches its descriptor", async () => {
    windowsFixture();
    const candidates = [{ executable: WINDOWS_EXECUTABLE, installationRoots: [WINDOWS_ROOT, WINDOWS_DEPENDENCIES] }];
    const { resolveVerifiedExecutable } = await import("../verified-executable.js");
    const verified = resolveVerifiedExecutable(candidates, "win32");
    expect(verified).toEqual({ executable: WINDOWS_EXECUTABLE, assertStillValid: expect.any(Function) });
    expect(nativeFacts.read.mock.calls.flatMap(([paths]) => paths)).toContain(`${WINDOWS_DEPENDENCIES}\\startup.dll`);
    expect(nativeFacts.read.mock.calls.every(([paths]) => paths.length <= 16)).toBe(true);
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
});

// Main's request deadline: each 16-path request, with its own spawn, must finish within one request timeout.
const REQUEST_MS = 15_000;

function windowsChildren(path: string): string[] {
  return [...entries.keys()].filter(child => child.startsWith(`${path}\\`) && !child.slice(path.length + 1).includes("\\"));
}

/** Each request takes its own spawn plus every path's work and is refused at the request timeout. It advances `clock`. */
function timedWindowsHelper(spawnMs: (request: number) => number, workMs: (path: string) => number, clock = { now: 1_000 }) {
  const read = nativeFacts.read.getMockImplementation();
  if (read === undefined) throw new Error("Expected a path facts fixture");
  const requests: { paths: readonly string[]; options: unknown }[] = [];
  nativeFacts.read.mockImplementation((paths: readonly string[], options?: unknown) => {
    const tookMs = spawnMs(requests.length) + paths.reduce((sum, path) => sum + workMs(path), 0);
    requests.push({ paths, options });
    if (tookMs >= REQUEST_MS) {
      clock.now += REQUEST_MS;
      throw Object.assign(new Error("CLI timeout"), { code: "ETIMEDOUT" });
    }
    clock.now += tookMs;
    return read(paths);
  });
  return requests;
}

/** A model of main's walk: ancestors, then entries in 16-path groups taken from the end, each its own request. */
function mainProves(spawnMs: (request: number) => number, workMs: (path: string) => number): boolean {
  let request = 0;
  const within = (paths: readonly string[]) => spawnMs(request++) + paths.reduce((sum, path) => sum + workMs(path), 0) < REQUEST_MS;
  if (!within(["C:\\Tools", "C:\\"])) return false;
  const pending = [WINDOWS_ROOT];
  while (pending.length > 0) {
    const batch = pending.splice(Math.max(0, pending.length - 16), 16);
    if (!within(batch)) return false;
    for (const path of batch) if (entries.get(path)?.directory) pending.push(...windowsChildren(path));
  }
  return true;
}

describe("Windows installation request deadline", () => {
  it("sends one request per 16-path group, and refuses a hung third group 15 s after its request started", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 70 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const root = windowsChildren(WINDOWS_ROOT);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    const requests = timedWindowsHelper(() => 100, () => 0);
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBe(`system-volume:${WINDOWS_EXECUTABLE}`);
    expect(requests.map(({ paths, options }) => [paths.length, options])).toEqual([
      [2, undefined], [1, undefined], [16, undefined], [16, undefined], [16, undefined], [16, undefined], [7, undefined],
    ]);

    // Parents, the root and two groups take 100 ms each; the third group hangs and is refused at its own timeout.
    const clock = { now: 1_000 };
    const hung = timedWindowsHelper(() => 100, path => (path === root[30] ? Infinity : 0), clock);
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
    expect(hung).toHaveLength(5);
    expect(clock.now).toBe(1_000 + 4 * 100 + REQUEST_MS);
  });

  it("proves a tree whose every request takes about 11 s, though the whole walk takes far longer than one timeout", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 30 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    declareEntries({ directories: [`${WINDOWS_ROOT}\\lib`], files: [`${WINDOWS_ROOT}\\lib\\a.dll`] });
    const workMs = () => 650;
    expect(mainProves(() => 600, workMs)).toBe(true);
    const clock = { now: 0 };
    const requests = timedWindowsHelper(() => 600, workMs, clock);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).not.toBeNull();
    expect(requests.map(({ paths }) => paths.length)).toEqual([2, 1, 16, 16, 1]);
    // Each 16-path request takes 600 + 16 x 650 = 11,000 ms; the walk takes 26,400 ms in all.
    expect(clock.now).toBe(5 * 600 + 36 * 650);
  });

  it("refuses a tree with one 16 s request at that request's timeout and reads nothing after it", async () => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 31 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const root = windowsChildren(WINDOWS_ROOT);
    const workMs = (path: string) => (path === root.at(-1) ? 16_000 : 0);
    expect(mainProves(() => 100, workMs)).toBe(false);
    const clock = { now: 0 };
    const requests = timedWindowsHelper(() => 100, workMs, clock);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT])).toBeNull();
    expect(requests.map(({ paths }) => paths.length)).toEqual([2, 1, 16]);
    expect(clock.now).toBe(2 * 100 + REQUEST_MS);
  });

  it.each([
    { spawnMs: 400, proven: true },
    { spawnMs: 1_000, proven: false },
  ])("counts each request's own spawn against its deadline: 14.5 s of work, $spawnMs ms spawn", async ({ spawnMs, proven }) => {
    windowsFixture();
    declareEntries({ files: Array.from({ length: 31 }, (_, index) => `${WINDOWS_ROOT}\\f${index}.dll`) });
    const root = windowsChildren(WINDOWS_ROOT);
    const workMs = (path: string) => (path === root[0] ? 14_500 : 0);
    expect(mainProves(() => spawnMs, workMs)).toBe(proven);
    timedWindowsHelper(() => spawnMs, workMs);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    expect(proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT]) !== null).toBe(proven);
  });

  it("reaches the outcome of main's per-request model on random trees, path costs and per-request spawn costs", async () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
    const integer = (limit: number) => Math.floor(random() * limit);
    const { proveWindowsInstallationIdentity } = await import("../verified-executable.js");
    const outcomes = { proven: 0, refused: 0 };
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
      const spawns = Array.from({ length: 64 }, () => (random() < 0.1 ? 2_000 + integer(8_000) : 50 + integer(1_500)));
      const spawnMs = (request: number) => spawns[request % spawns.length] ?? 0;
      const work = new Map([...entries.keys()].map(path => [path, random() < 0.04 ? 2_000 + integer(10_000) : integer(400)]));
      const workMs = (path: string) => work.get(path) ?? 0;
      timedWindowsHelper(spawnMs, workMs);
      const proven = proveWindowsInstallationIdentity(WINDOWS_EXECUTABLE, [WINDOWS_ROOT]) !== null;
      expect(proven, `tree ${tree}`).toBe(mainProves(spawnMs, workMs));
      outcomes[proven ? "proven" : "refused"] += 1;
    }
    expect(outcomes.proven).toBeGreaterThan(30);
    expect(outcomes.refused).toBeGreaterThan(30);
  });
});
