import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";
import { prepareBirthTimeProbe } from "../../lib/file-identity.js";

const floors = vi.hoisted(() => ({ root: "", home: "" }));
vi.mock("../os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../os-sandbox.js")>(),
  getDefaultSensitiveReadDenyPaths: () => [join(floors.home, ".ssh")],
  holderReadBoundaries: () => [join(floors.home, ".ssh"), join(floors.home, ".ave")],
  aveHomeReadBoundaryRoots: () => [join(floors.home, ".ave")],
  appOwnedSandboxPrivateRoots: () => [],
  getProtectedReadDenyFloor: () => [join(floors.home, ".aws")],
  getDefaultSensitiveWriteDenyEntries: () => [join(floors.home, "work", ".vscode")],
  getUserReadDenies: () => [],
  getUserWriteDenies: () => [],
  runWithSandboxWritePreflight: async (_signal: AbortSignal, run: () => unknown) => run(),
}));

const { buildBubblewrapHolderRequest, linuxContainerPolicyModel, linuxHolderPolicyModel, LINUX_HOLDER_BRIDGE_PORT } = await import("../mxc-linux.js");
const { createLinuxPrivateSockets } = await import("../mxc-runtime-root.js");
const { posixPolicyLookups, rankPosixContainerRows } = await import("../mxc-posix.js");

// POSIX only: a Linux holder request is built over this host's real folders (canonical POSIX paths, owner and mode
// checks), so a Windows host has no paths it could describe; Windows holders build their own request.
describe.runIf(process.platform !== "win32")("Linux holder request", () => {
  let home: string;
  let work: string;
  let programs: { launcher: string; helper: string };
  // The production shape: one process's root under the shared parent, which is the floor every launch denies.
  let runtimeParent: string;
  let runtimeRoot: string;
  beforeEach(async () => {
    await prepareBirthTimeProbe();
    floors.root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-holder-request-")));
    home = join(floors.root, "home");
    floors.home = home;
    work = join(home, "work");
    runtimeParent = join(floors.root, "mxc-runtime");
    runtimeRoot = join(runtimeParent, "0123abcd");
    for (const path of [work, join(home, ".ssh"), join(home, ".ave"), join(home, ".aws"), runtimeRoot, join(floors.root, "app", "filter")]) {
      mkdirSync(path, { recursive: true });
    }
    programs = { launcher: join(floors.root, "app", "mxc", "lxc-exec"), helper: join(floors.root, "app", "filter", "apply-seccomp") };
  });
  afterEach(() => { rmSync(floors.root, { recursive: true, force: true }); });

  async function grantsFor(input: { allowRead?: string[]; allowWrite?: string[] } = {}) {
    const lookups = posixPolicyLookups(home, false);
    const { model } = await linuxHolderPolicyModel({ fileDenies: { rules: [], own: [] }, allowRead: input.allowRead ?? [], allowWrite: input.allowWrite ?? [], floorPierces: [], lookups, programs, runtimeRoot });
    return { lookups, grants: rankPosixContainerRows(model, "bubblewrap", lookups) };
  }

  function build(grants: Awaited<ReturnType<typeof grantsFor>>, proxySocket: ReturnType<typeof createLinuxPrivateSockets> | "offline", env: Record<string, string> = {}) {
    return buildBubblewrapHolderRequest({ ...grants, argv: ["/usr/bin/node", "server.js"], cwd: work, env, proxySocket, helper: programs.helper });
  }

  it("has no proxy URL and no timeout, and exactly one proxy socket row, none offline", async () => {
    const grants = await grantsFor({ allowWrite: [work] });
    // The holder's own allocation, in the account's socket directory under the system temporary directory.
    const sockets = createLinuxPrivateSockets();
    const socket = sockets.proxyPath;
    let request: ReturnType<typeof build>;
    try { request = build(grants, sockets); } finally { sockets.remove(); }
    expect(request).not.toHaveProperty("runtimeConfig");
    expect(request.process).not.toHaveProperty("timeout");
    expect(request.filesystem.readonlyPaths.filter(path => path === socket)).toHaveLength(1);
    expect(request.process.commandLine).toContain(`'--proxy-bridge' '${LINUX_HOLDER_BRIDGE_PORT}' '${socket}'`);
    expect(request.process.commandLine).toContain(`'--env' 'HTTPS_PROXY=http://127.0.0.1:${LINUX_HOLDER_BRIDGE_PORT}'`);
    const offline = build(grants, "offline");
    expect(offline.filesystem.readonlyPaths).not.toContain(socket);
    expect(offline.process.commandLine).not.toContain("--proxy-bridge");
    expect(offline.process.commandLine).not.toContain("--env");
    expect(offline.process.commandLine).toMatch(/^'.*apply-seccomp' '--ready-fd' '4' '--close-other-fds' '--' '\/usr\/bin\/node' 'server.js'$/u);
  });

  it("opens a package's data folder for writing under the denied Ave home, not its neighbour or their parent", async () => {
    const parent = join(home, ".ave", "mcp-data");
    const own = join(parent, "own");
    const neighbour = join(parent, "neighbour");
    for (const path of [own, neighbour]) mkdirSync(path, { recursive: true });
    // Its link into the neighbour's folder opens nothing.
    symlinkSync(neighbour, join(own, "link"));
    const { grants } = await grantsFor({ allowWrite: [own] });
    expect(grants.readwrite.filter(path => path !== own && !path.startsWith(`${own}/.`))).toEqual([]);
    expect(grants.readwrite).toContain(own);
    expect(grants.denied).toContain(join(home, ".ave"));
    for (const path of [parent, neighbour]) expect(grants.readonly).not.toContain(path);
  });

  it("opens a package's program folder for reading only, apart from the sandbox folder in it, and no neighbour's", async () => {
    const programs = join(home, ".ave", "mcp");
    const own = join(programs, "own");
    const sandbox = join(own, "sandbox");
    const neighbour = join(programs, "neighbour");
    for (const path of [join(own, "server"), sandbox, neighbour]) mkdirSync(path, { recursive: true });
    const { grants } = await grantsFor({ allowRead: [own], allowWrite: [sandbox] });
    expect(grants.readonly).toContain(own);
    expect(grants.readwrite).toContain(sandbox);
    expect(grants.readwrite.filter(path => path !== sandbox && !path.startsWith(`${sandbox}/.`))).toEqual([]);
    for (const path of [programs, neighbour]) expect(grants.readonly).not.toContain(path);
  });

  it("still denies a sensitive read, a protected-name write and the Ave home when the caller passes no rows", async () => {
    const { grants } = await grantsFor({ allowWrite: [work] });
    expect(grants.denied).toEqual(expect.arrayContaining([join(home, ".ssh"), join(home, ".ave"), join(home, ".aws"), runtimeParent]));
    expect(grants.readwrite).toContain(work);
    // The protected name under the write root is not writable: a read-only or denied row, never under readwrite alone.
    const vscode = join(work, ".vscode");
    expect([...grants.readonly, ...grants.denied, ...(grants.placeholders ?? []).map(row => row.path)]).toContain(vscode);
  });

  it.each([["/"], ["//"], ["/."], ["/usr/.."]])("refuses a caller that passes the read base %s", async (base) => {
    expect(() => linuxContainerPolicyModel({ allowRead: [base], allowWrite: [], denyRead: [], userDenyRead: [], floorPierces: [], derivedRows: [], programs, runtimeRoot }))
      .toThrow("read base");
    await expect(grantsFor({ allowRead: [base] })).rejects.toThrow("read base");
  });

  it("opens the helper alone where a rule closes a folder above it or a file beside it", () => {
    const lookups = posixPolicyLookups(home, false), { helper } = programs, folder = join(helper, ".."), beside = join(folder, "beside");
    const ask = (denied: string[], readonly: string[]) => build({ lookups, grants: { readwrite: [work], readonly, denied, chainFolders: [], ungrantedDenies: [] } }, "offline").filesystem.readonlyPaths;
    expect(ask([], [])).toContain(folder);
    for (const closed of [join(folder, ".."), folder]) {
      const open = ask([closed], [helper]);
      expect(open).toContain(helper);
      expect(open).not.toContain(folder);
      expect(() => ask([closed], [])).toThrow("filter helper is covered");
    }
    expect(ask([beside], [])).toContain(helper);
    expect(ask([beside], [])).not.toContain(folder);
  });

  it("starts with its helper under a saved rule that closes the folder of the app", async () => {
    mkdirSync(join(programs.helper, ".."), { recursive: true });
    writeFileSync(programs.helper, "");
    const lookups = posixPolicyLookups(home, false), app = realpathSync(join(programs.helper, "../.."));
    for (const path of [`${app}/**`, `${app}/*`]) {
      const rules = isolatedFileDenies(savedFileDenies(work, [{ pattern: `Read(${path})`, action: "deny" }]));
      const { model } = await linuxHolderPolicyModel({ fileDenies: { rules, own: [] }, allowRead: [], allowWrite: [work], floorPierces: [], lookups, programs, runtimeRoot });
      const { filesystem } = build({ lookups, grants: rankPosixContainerRows(model, "bubblewrap", lookups) }, "offline");
      expect(filesystem.readonlyPaths, path).toContain(realpathSync(programs.helper));
      expect(filesystem.readonlyPaths, path).not.toContain(realpathSync(join(programs.helper, "..")));
      expect(filesystem.deniedPaths, path).toContain(path.endsWith("**") ? app : realpathSync(join(programs.helper, "..")));
    }
  });

  it("takes as many rows as the saved rules were granted, and no more", () => {
    const lookups = posixPolicyLookups(home, false);
    const denied = Array.from({ length: 600 }, (_, index) => join(work, `${index}.key`));
    const ask = (more: { savedRuleMounts?: number } = {}) => build({ lookups: { ...lookups, ...more }, grants: { readwrite: [work], readonly: [], denied, chainFolders: [], ungrantedDenies: [] } }, "offline");
    expect(() => ask()).toThrow("grant limit");
    expect(ask({ savedRuleMounts: 600 }).filesystem.deniedPaths).toHaveLength(600);
  });

  it.each(["[id]", "{a,b}", "what?", "all*"])("takes a folder that is really named %s by its name", async name => {
    const folder = join(work, "app", name), beside = join(work, "app", "i"), closed = join(folder, "closed"), read = join(home, "other", name);
    for (const path of [beside, closed, read]) mkdirSync(path, { recursive: true });
    const lookups = posixPolicyLookups(home, false);
    const grants = rankPosixContainerRows(linuxContainerPolicyModel({
      allowRead: [read], allowWrite: [folder], denyRead: [closed], userDenyRead: [], floorPierces: [], derivedRows: [], programs, runtimeRoot,
    }), "bubblewrap", lookups);
    const { filesystem } = build({ lookups, grants }, "offline");
    expect(filesystem.readwritePaths).toContain(folder);
    expect(filesystem.readonlyPaths).toContain(read);
    expect(filesystem.deniedPaths).toContain(closed);
    expect(JSON.stringify(filesystem)).not.toContain(JSON.stringify(beside));
    // The same words in a person's rule close what they match, so they are never taken for this one folder.
    expect(() => rankPosixContainerRows(linuxContainerPolicyModel({
      allowRead: [], allowWrite: [work], denyRead: [], userDenyRead: [folder], floorPierces: [], derivedRows: [], programs, runtimeRoot,
    }), "bubblewrap", lookups)).toThrow(expect.objectContaining({ code: "pattern-row" }));
  });

  // The holder twin of confined-plugin-child's wrap-only BASH_ENV and LD_PRELOAD cases (review #764 P3-5): bwrap is
  // spawned with an empty environment, and the request refuses by name any variable that selects startup files,
  // imports functions or steers the loader, before anything is staged or started.
  it.each([["BASH_FUNC_x%%"], ["BASH_ENV"], ["ENV"], ["LD_PRELOAD"], ["LD_LIBRARY_PATH"], ["LD_AUDIT"]])("refuses an environment with %s", async (name) => {
    const grants = await grantsFor({ allowWrite: [work] });
    expect(() => build(grants, "offline", { [name]: "x" })).toThrow(JSON.stringify(name));
  });

  it("puts the environment in the request, without proxy variables, never on the command line", async () => {
    const grants = await grantsFor({ allowWrite: [work] });
    const request = build(grants, "offline", { TOKEN: "secret", HTTPS_PROXY: "http://elsewhere" });
    expect(request.process.env).toEqual(["TOKEN=secret"]);
    expect(request.process.commandLine).not.toContain("secret");
  });

  it("keeps a nested working directory writable when the same launch reads it", async () => {
    const checkout = join(work, "checkout");
    mkdirSync(checkout);
    mkdirSync(join(work, ".vscode"));
    const { grants } = await grantsFor({ allowWrite: [work], allowRead: [checkout] });
    expect(grants.readwrite).toContain(work);
    expect(grants.readonly).not.toContain(checkout);
    expect(grants.readonly).toContain(join(work, ".vscode"));
  });

  it("never carries an absent deny under a read-only grant", async () => {
    const readOnly = join(home, "docs");
    mkdirSync(readOnly);
    const absent = join(readOnly, ".ssh-absent");
    // Control: the same absent deny under a write root is carried.
    const absentInWork = join(work, ".ssh-absent");
    const lookups = posixPolicyLookups(home, false);
    const model = linuxContainerPolicyModel({
      allowRead: [readOnly], allowWrite: [work], denyRead: [absent, absentInWork], userDenyRead: [], floorPierces: [], derivedRows: [], programs, runtimeRoot,
    });
    const request = build({ lookups, grants: rankPosixContainerRows(model, "bubblewrap", lookups) }, "offline");
    expect(request.filesystem.deniedPaths).not.toContain(absent);
    expect(request.filesystem.deniedPaths).toContain(absentInWork);
  });
});
