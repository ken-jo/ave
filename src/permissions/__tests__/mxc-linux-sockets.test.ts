import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startForeignSocketHolder } from "../../__tests__/support/foreign-socket-holder.js";

const paths = vi.hoisted(() => ({
  base: "", foreign: "", untrustedBase: false, runtime: "", home: "",
  /** How many times creating `vanishing` reports an entry that is gone again when inspected. */
  vanishing: "", vanishes: 0,
}));

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: Object.assign(fs.realpathSync.bind(undefined), {
      native: (path: string) => path === "/tmp" ? paths.base : fs.realpathSync.native(path),
    }),
    mkdirSync: (path: string, options?: Parameters<typeof fs.mkdirSync>[1]) => {
      if (path === paths.vanishing && paths.vanishes > 0) {
        paths.vanishes -= 1;
        throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
      }
      return fs.mkdirSync(path, options);
    },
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
vi.mock("../os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../os-sandbox.js")>(),
  getDefaultSensitiveReadDenyPaths: () => [join(paths.home, ".ssh")],
  aveHomeReadBoundaryRoots: () => [join(paths.home, ".ave")],
  appOwnedSandboxPrivateRoots: () => [],
  getProtectedReadDenyFloor: () => [join(paths.home, ".aws")],
  getDefaultSensitiveWriteDenyEntries: () => [join(paths.home, "work", ".vscode")],
  getUserReadDenies: () => [],
  getUserWriteDenies: () => [],
  runWithSandboxWritePreflight: async (_signal: AbortSignal, run: () => unknown) => run(),
}));

/** One Ave process: its own copy of every module, so its own socket-namespace state. The runtime root module is not
 * mocked: a mocked module outlives the registry reset, and its state with it. */
async function aveProcess() {
  vi.resetModules();
  await (await import("../../lib/file-identity.js")).prepareBirthTimeProbe();
  const runtimeRoot = await import("../mxc-runtime-root.js");
  runtimeRoot.establishMxcRuntimeRoot();
  paths.runtime = runtimeRoot.requireMxcContainerStartRoot();
  const linux = await import("../mxc-linux.js");
  const posix = await import("../mxc-posix.js");
  const admission = await import("../holder-admission-linux.js");
  return { ...runtimeRoot, ...linux, ...posix, ...admission };
}
type AveProcess = Awaited<ReturnType<typeof aveProcess>>;

// The acceptance matrix of the socket-namespace redesign (SN rows). One fixed per-account directory under the verified
// system temporary directory holds every Unix socket; every Linux container masks it by name.
describe.runIf(process.platform !== "win32")("Linux socket namespace", () => {
  let temp: string;
  let namespace: string;
  let work: string;
  let programs: { launcher: string; helper: string };

  beforeEach(() => {
    temp = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-sockets-")));
    Object.assign(paths, { base: temp, foreign: "", untrustedBase: false, vanishing: "", vanishes: 0 });
    namespace = join(temp, `ave-holder-sockets-${process.geteuid?.()}`);
    paths.home = join(temp, "home");
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", join(temp, "cache"));
    work = join(paths.home, "work");
    for (const path of [work, join(paths.home, ".ssh"), join(paths.home, ".ave"), join(paths.home, ".aws"), join(temp, "app", "filter")]) {
      mkdirSync(path, { recursive: true });
    }
    programs = { launcher: join(temp, "app", "mxc", "lxc-exec"), helper: join(temp, "app", "filter", "apply-seccomp") };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  });

  const captureModel = (ave: AveProcess) => ave.linuxContainerPolicyModel({
    allowRead: [], allowWrite: [work], denyRead: [], userDenyRead: [], floorPierces: [], derivedRows: [], programs, runtimeRoot: paths.runtime,
  });
  function requests(ave: AveProcess, model: ReturnType<typeof captureModel>, proxySocket: ReturnType<AveProcess["createLinuxPrivateSockets"]> | "offline" = "offline") {
    const lookups = ave.posixPolicyLookups(paths.home, false);
    const grants = ave.rankPosixContainerRows(model, "bubblewrap", lookups);
    return {
      grants,
      shell: () => ave.buildBubblewrapShellRequest({
        grants, lookups, cwd: work, commandLine: "true", timeoutMs: 3000, env: {}, proxyUrl: "http://127.0.0.1:12345", helper: programs.helper,
      }).request.filesystem,
      holder: () => ave.buildBubblewrapHolderRequest({
        grants, lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket, helper: programs.helper,
      }).filesystem,
    };
  }
  const covers = (rows: readonly string[], path: string): boolean => rows.some(row => path === row || path.startsWith(`${row}/`));

  async function expectShellSocketRefusal(ave: AveProcess) {
    const scratch = join(temp, "canary-runtime");
    mkdirSync(scratch);
    await expect(ave._runLinuxCanaryForTest(scratch, { launcher: "/fixture/launcher", helper: "/bin/sh", env: {}, validate: () => {} }))
      .resolves.toEqual({ state: "shell-socket-unavailable" });
    expect(readdirSync(scratch)).toEqual([]);
    rmdirSync(scratch);
  }

  it("SN-01 places a live holder's socket within the address budget under a runtime root beyond it", async () => {
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", join(temp, "é".repeat(65)));
    const ave = await aveProcess();
    expect(Buffer.byteLength(paths.runtime)).toBeGreaterThan(107);
    const staging = await ave.createLinuxHolderStaging();
    expect(staging.folder.startsWith(`${paths.runtime}/holder-`)).toBe(true);
    expect(dirname(dirname(staging.socketPath))).toBe(namespace);
    expect(Buffer.byteLength(staging.socketPath)).toBeLessThanOrEqual(107);
    expect(lstatSync(dirname(staging.socketPath)).mode & 0o777).toBe(0o700);
    await staging.remove();
  });

  it.each(["foreign directory", "file", "symlink"])("SN-03 refuses a %s holding the namespace name, with no second name", async (entry) => {
    if (entry === "file") writeFileSync(namespace, "squat");
    else if (entry === "symlink") symlinkSync(paths.home, namespace);
    else {
      mkdirSync(namespace, { mode: 0o700 });
      paths.foreign = namespace;
    }
    const original = lstatSync(namespace);
    const ave = await aveProcess();
    const before = readdirSync(temp).sort();
    expect(() => ave.createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      message: "The account's socket directory name is held by an entry that is not this account's private directory",
    }));
    expect(() => ave.createLinuxPrivateSockets()).toThrow(ave.LinuxPrivateSocketError);
    // A container start is refused too: a mask on another account's entry would not hold once that entry goes.
    expect(() => captureModel(ave)).toThrow(ave.LinuxPrivateSocketError);
    await expectShellSocketRefusal(ave);
    // Nothing else was created under the base, the squat is untouched, and the floor names the same path.
    expect(readdirSync(temp).sort()).toEqual(before);
    expect(lstatSync(namespace)).toMatchObject({ ino: original.ino, mode: original.mode });
    expect(ave.linuxPrivateSocketRoots()).toEqual([namespace]);
  });

  it("SN-04 claims the name again when a squat disappears between creation and inspection", async () => {
    Object.assign(paths, { vanishing: namespace, vanishes: 1 });
    const ave = await aveProcess();
    const sockets = ave.createLinuxPrivateSockets();
    expect(paths.vanishes).toBe(0);
    expect(dirname(dirname(sockets.proxyPath))).toBe(namespace);
    expect(lstatSync(namespace).mode & 0o777).toBe(0o700);
    sockets.remove();
  });

  it("SN-05 refuses by name when the name keeps disappearing", async () => {
    Object.assign(paths, { vanishing: namespace, vanishes: 1000 });
    const ave = await aveProcess();
    expect(() => ave.createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ message: expect.stringContaining("kept disappearing") }),
    }));
    expect(paths.vanishes).toBe(997);
    expect(() => captureModel(ave)).toThrow(ave.LinuxPrivateSocketError);
  });

  it("SN-06 refuses an untrusted system temporary base before creating anything", async () => {
    const ave = await aveProcess();
    paths.untrustedBase = true;
    const before = readdirSync(temp).sort();
    expect(() => ave.createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      message: "The system temporary directory could not be verified",
      cause: expect.objectContaining({ message: expect.stringContaining("not held by this account or the system") }),
    }));
    expect(() => captureModel(ave)).toThrow("The system temporary directory could not be verified");
    await expectShellSocketRefusal(ave);
    expect(readdirSync(temp).sort()).toEqual(before);
  });

  it("SN-07 refuses the account's own directory when it is open to other accounts", async () => {
    mkdirSync(namespace);
    chmodSync(namespace, 0o755);
    const ave = await aveProcess();
    expect(() => ave.createLinuxPrivateSockets()).toThrow(ave.LinuxPrivateSocketError);
    expect(() => captureModel(ave)).toThrow(ave.LinuxPrivateSocketError);
  });

  it("SN-08 refuses a socket pathname that exceeds the byte budget and leaves the namespace empty", async () => {
    paths.base = join(temp, "é".repeat(65));
    mkdirSync(paths.base, { mode: 0o700 });
    const ave = await aveProcess();
    expect(() => ave.createLinuxPrivateSockets()).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ message: expect.stringContaining("address limit") }),
    }));
    await expectShellSocketRefusal(ave);
    expect(readdirSync(join(paths.base, `ave-holder-sockets-${process.geteuid?.()}`))).toEqual([]);
  });

  it("SN-09 names one floor path in every Ave process, and each masks a socket a separate process placed", async () => {
    const first = await aveProcess();
    const second = await aveProcess();
    // No process has established or allocated anything: the name is a function of the base and the account alone.
    expect(existsSync(namespace)).toBe(false);
    expect(first.linuxPrivateSocketRoots()).toEqual([namespace]);
    expect(second.linuxPrivateSocketRoots()).toEqual([namespace]);
    const actual = await vi.importActual<typeof import("../os-sandbox.js")>("../os-sandbox.js");
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(actual.appOwnedSandboxPrivateRoots()).toContain(namespace);
    vi.restoreAllMocks();

    // A separate process creates the directory and holds a listening socket in it. Neither Ave process placed a
    // socket, established the directory or was told of it.
    const foreign = await startForeignSocketHolder(namespace);
    try {
      expect(lstatSync(foreign.socketPath).isSocket()).toBe(true);
      expect(dirname(dirname(foreign.socketPath))).toBe(namespace);
      const held = lstatSync(namespace).ino;
      for (const ave of [first, second]) {
        const rendered = requests(ave, captureModel(ave));
        for (const filesystem of [rendered.shell(), rendered.holder()]) {
          expect(filesystem.deniedPaths).toContain(namespace);
          expect(covers([...filesystem.readwritePaths, ...filesystem.readonlyPaths], dirname(namespace))).toBe(true);
          expect([...filesystem.readwritePaths, ...filesystem.readonlyPaths].filter(row => row.startsWith(`${namespace}/`))).toEqual([]);
          expect(covers(filesystem.deniedPaths, foreign.socketPath)).toBe(true);
          expect(covers(filesystem.deniedPaths, foreign.siblingPath)).toBe(true);
        }
      }
      // Both adopt that directory: a socket either places afterwards sits beside the foreign one, under the one name.
      const a = first.createLinuxPrivateSockets();
      const b = second.createLinuxPrivateSockets();
      expect(lstatSync(namespace).ino).toBe(held);
      expect([dirname(dirname(a.proxyPath)), dirname(dirname(b.proxyPath))]).toEqual([namespace, namespace]);
      expect(new Set([dirname(a.proxyPath), dirname(b.proxyPath), dirname(foreign.socketPath)]).size).toBe(3);
      a.remove();
      b.remove();
    } finally { await foreign.stop(); }
  });

  it("SN-10 masks the namespace in a shell and a holder request of a process that never placed a socket", async () => {
    const starter = await aveProcess();
    expect(existsSync(namespace)).toBe(false);
    requests(starter, captureModel(starter));
    // The container start established the directory, so the mask is rendered, not dropped as an absent deny.
    expect(existsSync(namespace)).toBe(true);
    expect(lstatSync(namespace).mode & 0o777).toBe(0o700);

    // Another holder's socket and a file beside it, placed by a separate process, measure visibility.
    const foreign = await startForeignSocketHolder(namespace);
    try {
      const ave = await aveProcess();
      const rendered = requests(ave, captureModel(ave));
      for (const filesystem of [rendered.shell(), rendered.holder()]) {
        expect(covers([...filesystem.readwritePaths, ...filesystem.readonlyPaths], foreign.socketPath)).toBe(true);
        expect(covers(filesystem.deniedPaths, foreign.socketPath)).toBe(true);
        expect(covers(filesystem.deniedPaths, foreign.siblingPath)).toBe(true);
      }
      // An online holder is given its own socket file and nothing else inside the namespace.
      const own = ave.createLinuxPrivateSockets();
      const online = requests(ave, captureModel(ave), own).holder();
      expect(online.deniedPaths).toContain(namespace);
      expect(online.readonlyPaths.filter(row => row.startsWith(`${namespace}/`))).toEqual([own.proxyPath]);
      own.remove();
    } finally { await foreign.stop(); }
  });

  it("SN-11 refuses a holder whose captured rows meet a namespace removed before its launch", async () => {
    const ave = await aveProcess();
    // Prerequisite, stated: this process holds a socket allocation at the capture, so the capture carries the mask
    // under every design, the one that named a directory only while the process had placed a socket there included.
    const placed = ave.createLinuxPrivateSockets();
    const model = captureModel(ave);
    const captured = requests(ave, model);
    expect(captured.grants.denied).toContain(namespace);
    expect(captured.holder().deniedPaths).toContain(namespace);
    placed.remove();
    rmdirSync(namespace);
    // Prerequisite of the guard: ranked again, the deny of the now absent path is dropped while the rows still reach it.
    const later = requests(ave, model);
    expect(later.grants.denied).not.toContain(namespace);
    expect(covers([...later.grants.readwrite, ...later.grants.readonly], namespace)).toBe(true);
    // What the row asserts: the rendered request is refused for it, by name.
    expect(() => later.holder()).toThrow(expect.objectContaining({
      message: "A container that can see the account's socket directory does not mask it",
    }));
    expect(() => later.shell()).toThrow(expect.objectContaining({
      message: "A container that can see the account's socket directory does not mask it",
    }));
  });

  it("SN-12 places no socket in a namespace replaced after this process first used it, and masks the replacement", async () => {
    const ave = await aveProcess();
    const model = captureModel(ave);
    const first = ave.createLinuxPrivateSockets();
    first.remove();
    // Replaced on the host: removed, then created again by a separate process that holds a socket in it.
    rmdirSync(namespace);
    const foreign = await startForeignSocketHolder(namespace);
    try {
      expect(dirname(dirname(foreign.socketPath))).toBe(namespace);
      // Containers this process started earlier mask the original, so it places nothing in the replacement, for good.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(() => ave.createLinuxPrivateSockets()).toThrow(expect.objectContaining({
          message: "The account's socket directory was replaced after this process first used it",
        }));
      }
      await expect(ave.createLinuxHolderStaging()).rejects.toBeInstanceOf(ave.LinuxPrivateSocketError);
      expect(readdirSync(paths.runtime).filter(name => name.startsWith("holder-"))).toEqual([]);
      expect(readdirSync(namespace)).toEqual([dirname(foreign.socketPath).slice(namespace.length + 1)]);
      // A container it starts now masks the directory that holds the other process's socket.
      for (const rendered of [requests(ave, model), requests(ave, captureModel(ave))]) {
        expect(covers(rendered.holder().deniedPaths, foreign.socketPath)).toBe(true);
        expect(covers(rendered.shell().deniedPaths, foreign.socketPath)).toBe(true);
      }
    } finally { await foreign.stop(); }
  });

  it("SN-13 never places a socket outside the one floor path, whatever happened to the name", async () => {
    const outcomes: string[] = [];
    const steps: (() => void)[] = [
      () => {},
      () => { rmdirSync(namespace); },
      () => { rmdirSync(namespace); writeFileSync(namespace, "squat"); },
      () => { rmSync(namespace); },
    ];
    for (const fresh of [false, true]) {
      let ave = await aveProcess();
      for (const step of steps) {
        if (fresh) ave = await aveProcess();
        step();
        try {
          const sockets = ave.createLinuxPrivateSockets();
          outcomes.push(dirname(dirname(sockets.proxyPath)));
          expect(ave.linuxPrivateSocketRoots()).toEqual([dirname(dirname(sockets.proxyPath))]);
          sockets.remove();
        } catch (error) {
          expect(error).toBeInstanceOf(ave.LinuxPrivateSocketError);
          outcomes.push("refused");
        }
      }
      rmSync(namespace, { recursive: true, force: true });
    }
    // One process: placed, then refused for good once the name changed under it. Fresh processes: placed whenever the
    // name is free or theirs, refused under a squat. No outcome names another directory.
    expect(outcomes).toEqual([namespace, "refused", "refused", "refused", namespace, namespace, "refused", namespace]);
    expect(readdirSync(temp).filter(name => name.startsWith("ave-holder-sockets-"))).toEqual([]);
  });

  it("SN-14 refuses a request whose rows open anything inside the namespace", async () => {
    const ave = await aveProcess();
    // Prerequisite, stated: this process holds a socket allocation, so the directory exists and the ranked rows mask
    // it under every design; another holder's folder sits beside it before anything is rendered.
    const placed = ave.createLinuxPrivateSockets();
    const inside = join(namespace, "h-other");
    mkdirSync(inside, { mode: 0o700 });
    const { grants } = requests(ave, captureModel(ave));
    expect(grants.denied).toContain(namespace);
    const lookups = ave.posixPolicyLookups(paths.home, false);
    for (const opened of [{ ...grants, readonly: [...grants.readonly, inside] }, { ...grants, readwrite: [...grants.readwrite, inside] }]) {
      expect(() => ave.buildBubblewrapHolderRequest({
        grants: opened, lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket: "offline", helper: programs.helper,
      })).toThrow(`A container row opens the account's socket directory: ${inside}`);
      expect(() => ave.buildBubblewrapShellRequest({
        grants: opened, lookups, cwd: work, commandLine: "true", timeoutMs: 3000, env: {}, proxyUrl: "http://127.0.0.1:12345", helper: programs.helper,
      })).toThrow(`A container row opens the account's socket directory: ${inside}`);
    }
    // Control: rows that do not reach the temporary directory need no mask.
    expect(() => ave.buildBubblewrapHolderRequest({
      grants: { readwrite: [work], readonly: [], denied: [], chainFolders: [], ungrantedDenies: [] },
      lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket: "offline", helper: programs.helper,
    })).not.toThrow();
    placed.remove();
  });

  it("R-01 checks the rows a request adds after ranking: the filter helper's folder cannot sit inside the namespace", async () => {
    const ave = await aveProcess();
    const lookups = ave.posixPolicyLookups(paths.home, false);
    const folder = join(namespace, "h-other");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const helper = join(folder, "apply-seccomp");
    writeFileSync(helper, "");
    // Rows that neither reach the directory nor deny it: no ranked row opens it, and no deny covers the helper. The
    // helper's folder is a row only the final list holds.
    const grants = { readwrite: [work], readonly: [], denied: [], chainFolders: [], ungrantedDenies: [] };
    expect(() => ave.buildBubblewrapHolderRequest({
      grants, lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket: "offline", helper,
    })).toThrow(`A container row opens the account's socket directory: ${folder}`);
    expect(() => ave.buildBubblewrapShellRequest({
      grants, lookups, cwd: work, commandLine: "true", timeoutMs: 3000, env: {}, proxyUrl: "http://127.0.0.1:12345", helper,
    })).toThrow(`A container row opens the account's socket directory: ${folder}`);
    // Control: the same rows with the helper where it belongs are a request.
    expect(() => ave.buildBubblewrapHolderRequest({
      grants, lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket: "offline", helper: programs.helper,
    })).not.toThrow();
  });

  it("R-02 opens inside the namespace only an endpoint of the allocation the launch holds", async () => {
    const ave = await aveProcess();
    const own = ave.createLinuxPrivateSockets();
    const { grants } = requests(ave, captureModel(ave));
    const lookups = ave.posixPolicyLookups(paths.home, false);
    const inside = (rows: readonly string[]) => rows.filter(row => row.startsWith(`${namespace}/`));
    const holder = (input: Partial<Parameters<AveProcess["buildBubblewrapHolderRequest"]>[0]>) => ave.buildBubblewrapHolderRequest({
      grants, lookups, argv: ["/usr/bin/true"], cwd: work, env: {}, proxySocket: "offline", helper: programs.helper, ...input,
    });
    const shell = (input: Partial<Parameters<AveProcess["buildBubblewrapShellRequest"]>[0]>) => ave.buildBubblewrapShellRequest({
      grants, lookups, cwd: work, commandLine: "true", timeoutMs: 3000, env: {}, proxyUrl: "http://127.0.0.1:12345", helper: programs.helper, ...input,
    });
    // The launch's own endpoints, and the mask that every other entry of the directory stays behind.
    const online = holder({ proxySocket: own, probe: own });
    expect(inside(online.filesystem.readonlyPaths)).toEqual([own.proxyPath, own.probePath]);
    expect(inside(online.filesystem.readwritePaths)).toEqual([]);
    expect(online.filesystem.deniedPaths).toContain(namespace);
    expect(online.process.commandLine).toContain(`'--proxy-bridge' '${ave.LINUX_HOLDER_BRIDGE_PORT}' '${own.proxyPath}'`);
    expect(inside(shell({ probe: own }).request.filesystem.readonlyPaths)).toEqual([own.probePath]);

    const refusal = "A container request names a socket endpoint its launch does not hold";
    // An object spelled like the allocation is not the allocation.
    expect(() => holder({ proxySocket: { ...own } })).toThrow(refusal);
    expect(() => holder({ probe: { ...own } })).toThrow(refusal);
    expect(() => shell({ probe: { ...own } })).toThrow(refusal);
    // Another Ave process's allocation: a real endpoint in the same directory, and not this launch's.
    const other = await aveProcess();
    const theirs = other.createLinuxPrivateSockets();
    expect(dirname(dirname(theirs.proxyPath))).toBe(namespace);
    expect(() => holder({ proxySocket: theirs })).toThrow(refusal);
    // The same path as a ranked row, read-only or writable, is another holder's endpoint opened by the rows.
    expect(() => holder({ grants: { ...grants, readonly: [...grants.readonly, theirs.proxyPath] } }))
      .toThrow(`A container row opens the account's socket directory: ${theirs.proxyPath}`);
    expect(() => holder({ proxySocket: own, grants: { ...grants, readwrite: [...grants.readwrite, own.proxyPath] } }))
      .toThrow(`A container row opens the account's socket directory: ${own.proxyPath}`);
    theirs.remove();
    // Removed, the allocation is no longer held.
    own.remove();
    expect(() => holder({ proxySocket: own })).toThrow(refusal);
  });

  it("SN-15 removes a run's socket directory and its staging after a verified stop, and keeps the namespace", async () => {
    const ave = await aveProcess();
    const staging = await ave.createLinuxHolderStaging();
    const held = lstatSync(namespace);
    expect(staging.socketPath).toBe(staging.sockets.proxyPath);
    expect(ave.ownLinuxSocketEndpoint(staging.sockets, "proxy")).toBe(staging.socketPath);
    writeFileSync(join(staging.folder, "request.json"), "{}");
    await staging.remove();
    expect(existsSync(staging.folder)).toBe(false);
    expect(readdirSync(namespace)).toEqual([]);
    expect(lstatSync(namespace).ino).toBe(held.ino);
    // The removed staging's endpoint can no longer be named by a request.
    expect(() => ave.ownLinuxSocketEndpoint(staging.sockets, "proxy")).toThrow("A container request names a socket endpoint its launch does not hold");
    // The next run of the same process reuses it.
    const next = ave.createLinuxPrivateSockets();
    expect(lstatSync(namespace).ino).toBe(held.ino);
    next.remove();
  });

  it("SN-17 registers nothing to run at exit and leaves the namespace for the next process", async () => {
    const ave = await aveProcess();
    const listeners = process.listeners("exit").length;
    const sockets = ave.createLinuxPrivateSockets();
    const held = lstatSync(namespace);
    sockets.remove();
    expect(process.listeners("exit")).toHaveLength(listeners);
    // The process ends here. Its successor finds the same empty directory and uses it.
    const successor = await aveProcess();
    expect(readdirSync(namespace)).toEqual([]);
    const again = successor.createLinuxPrivateSockets();
    expect(lstatSync(namespace).ino).toBe(held.ino);
    again.remove();
  });

  it("SN-18 keeps the namespace's times current at each container start", async () => {
    const ave = await aveProcess();
    // Prerequisite, stated: the directory exists, this account's and private, and has not been touched for a month.
    mkdirSync(namespace, { mode: 0o700 });
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(namespace, old, old);
    expect(Date.now() - lstatSync(namespace).mtimeMs).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    captureModel(ave);
    expect(Date.now() - lstatSync(namespace).mtimeMs).toBeLessThan(60_000);
    // And again at a later start of the same process, which already holds the directory.
    utimesSync(namespace, old, old);
    captureModel(ave);
    expect(Date.now() - lstatSync(namespace).mtimeMs).toBeLessThan(60_000);
  });
});
