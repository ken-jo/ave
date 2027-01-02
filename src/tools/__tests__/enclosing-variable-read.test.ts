import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardGate } from "../../__tests__/support/forced-shell-card.js";
import { registerMxcShellLaunchAdmissionFixture } from "../../__tests__/support/mxc-shell-launch-admission.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as discovery from "../../permissions/enclosing-repository-discovery.js";
import * as hostListener from "../../permissions/egress-host-listener.js";
import * as invocationProxy from "../../permissions/egress-invocation-listener.js";
import * as shellPermit from "../../permissions/host-shell-execution-permit.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as gitDiscovery from "../../permissions/mxc-git-discovery.js";
import * as mxc from "../../permissions/mxc-windows.js";
import { holdJobShellToFolder } from "../../permissions/own-computer-job-shell.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as directoryIdentity from "../../permissions/shell-working-directory-identity.js";
import { endUnattendedStage, registerUnattendedStage } from "../../permissions/unattended-lane-registry.js";
import { prepareVerifiedWorkspaceGitProbe } from "../../shared/host-git-executable.js";
import * as policyHome from "../../shared/policy-home.js";
import { resolveTrustedPowerShellExecutable } from "../../shared/powershell-executable.js";
import { ToolExecutor } from "../executor.js";
import type { PowerShellAstSummary } from "../powershell-ast.js";
import { ToolRegistry } from "../registry.js";
import * as shellLaunch from "../mxc-shell-launch.js";
import { PowerShellTool } from "../shell-tools.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

const LAUNCHER = "fixture-wxc-exec.exe";
const SESSION = "enclosing-variable-read";
// An elevated runner owns its files as an administrator, and no installation is trusted there. The cases are about an
// ordinary user's run, so the native facts are reported as in one; the checks that read them stay real.
const ordinary = vi.hoisted(() => ({ base: null as string | null }));
vi.mock("../../shared/windows-path-facts.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../shared/windows-path-facts.js")>();
  const own = (path: string | null | undefined) => ordinary.base !== null && !!path && path.toLowerCase().includes(ordinary.base.toLowerCase());
  const owned = (row: import("../../shared/windows-path-facts.js").WindowsDaclFacts) =>
    ({ ...row, elevated: false, dacl: row.dacl && row.dacl.owner === "S-1-5-32-544" && own(row.canonical) ? { ...row.dacl, owner: row.currentUserSid } : row.dacl });
  return {
    ...actual,
    readWindowsDacls: (...args: Parameters<typeof actual.readWindowsDacls>) => actual.readWindowsDacls(...args).map(owned),
    readWindowsBootDacls: async (...args: Parameters<typeof actual.readWindowsBootDacls>) => (await actual.readWindowsBootDacls(...args)).map(owned),
  };
});
const child = vi.hoisted(() => ({ outputs: [] as string[] }));
// The launcher child is replaced; every other process, including the path helper and Git, stays real.
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: ((...args: Parameters<typeof actual.spawn>) => {
    if (!String(args[0]).endsWith(LAUNCHER)) return Reflect.apply(actual.spawn, actual, args);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const started = Object.assign(new EventEmitter(), { stdout, stderr, stdin: new PassThrough(), pid: MADE_UP_PID, killed: false,
      exitCode: null as number | null, signalCode: null, kill: () => true });
    queueMicrotask(() => {
      stdout.end(child.outputs.shift() ?? "");
      stderr.end();
      started.exitCode = 0;
      started.emit("exit", 0, null);
      started.emit("close", 0, null);
    });
    return started;
  }) as unknown as typeof actual.spawn };
});

function parsed(command: string): PowerShellAstSummary {
  const literalAssignments = [...command.matchAll(/\$(\w+)='([^']*)'/gu)].map(match => ({
    start: match.index, end: match.index + match[0].length, name: match[1] ?? "", value: match[2] ?? "",
  }));
  const [name = "", operand = "", ...rest] = command.split("; ").at(-1)?.split(" ") ?? [];
  const literal = (text: string) => ({ kind: "literal" as const, text, value: text.replaceAll("'", "") });
  const argument = (text: string) => text.startsWith("$") ? { kind: "dynamic" as const, text }
    : text.startsWith("-") ? { kind: "parameter" as const, text, name: text.slice(1) } : literal(text);
  return { errors: [], unsupported: [], members: [], redirections: [], literalAssignments, commands: [{ name, text: [name, operand, ...rest].join(" "),
    arguments: [literal(name), ...[operand, ...rest].map(argument)] }] };
}

describe.runIf(process.platform === "win32")("variable reads in the enclosing repository", () => {
  registerMxcShellLaunchAdmissionFixture();
  let base: string;
  let root: string;
  let project: string;
  let approval: ReturnType<typeof cardGate>;
  let enabled: boolean;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: base, stdio: "ignore", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" } });

  // Each installation is proved once per process and that takes long, so no case pays for it.
  beforeAll(async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    expect(await prepareVerifiedWorkspaceGitProbe(tmpdir())).toBeDefined();
  });
  beforeAll(() => { expect(resolveTrustedPowerShellExecutable()).not.toBeNull(); });

  beforeEach(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "enclosing-variable-")));
    ordinary.base = base;
    root = join(base, "repo");
    project = join(root, "app");
    const home = join(base, "home");
    const localAppData = join(base, "mxc-cache");
    for (const directory of [home, join(localAppData, "Temp"), project, join(root, "docs"), join(base, "beside")]) mkdirSync(directory, { recursive: true });
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", base);
    vi.stubEnv("LOCALAPPDATA", localAppData);
    vi.stubEnv("AVE_HOME", home);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
    git("init", "-q", "--", root);
    for (const path of [join(root, "docs", "a.md"), join(root, ".env"), join(root, "id_ed25519"), join(project, "notes.txt"), join(base, "beside", "b.md")]) {
      writeFileSync(path, "fixture");
    }
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: "10.0.26300.9711" });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    vi.spyOn(mxc, "getHostWxcExecIdentity").mockReturnValue("fixture-launcher");
    // The launcher is replaced, so the runner's own Windows update level says nothing about these reads.
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockResolvedValue({ assertHeld: () => {},
      command: (executable, args) => ({ executable, args: [...args] }), launcherArgs: ["--hold"], stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], bind: () => undefined, dispose: () => {} });
    vi.spyOn(hostListener, "openHostEgressListener").mockImplementation(async (_token, admission) => {
      const close = async () => {};
      admission?.adopt(close);
      return { port: 9, proxyAuthorization: "Basic eA==", registerPort: () => {}, recordRefusal: () => {}, close } as never;
    });
    vi.spyOn(invocationProxy, "openInvocationProxyListener").mockImplementation(async ({ admission }) => {
      const close = async () => {};
      admission?.adopt(close);
      return { port: 12001, url: "http://127.0.0.1:12001", close };
    });
    writeFileSync(join(base, LAUNCHER), "");
    vi.spyOn(mxc, "resolveHostWxcExecPath").mockResolvedValue(join(base, LAUNCHER));
    enabled = true;
    discovery.configureEnclosingRepository(() => enabled);
    approval = cardGate("allow-once");
  });

  afterEach(async () => {
    approval.gate.disposeAll();
    discovery.configureEnclosingRepository(() => false);
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    child.outputs.length = 0;
    ordinary.base = null;
    await cleanupTmpDir(base);
  });

  async function run(command: string, additionalDirectories: string[] = [], start: "asked" | "allowed" = "asked") {
    const cards = approval.cards().length;
    const requests: Parameters<typeof mxc.openMxcRequestTransport>[0][] = [];
    const parsers: typeof requests = [];
    const transport = vi.spyOn(mxc, "openMxcRequestTransport").mockImplementation(async (request) => {
      const script = Buffer.from(request.process.commandLine.split(" ").at(-1) ?? "", "base64").toString("utf16le");
      const parser = script.includes("::ParseInput(");
      child.outputs.push(parser ? JSON.stringify(parsed(command)) : "payload output");
      (parser ? parsers : requests).push(request);
      return { args: ["--config-base64", ""], bindChild: () => {}, release: async () => {} } as never;
    });
    const permissions = new PermissionManager(join(base, "permissions.json"));
    permissions.setMode("strict");
    const registry = new ToolRegistry();
    registry.register(new PowerShellTool());
    try {
      if (start === "allowed") {
        const result = await new PowerShellTool().execute({ command }, { cwd: project, extraAllowedDirectories: [], metadata: { sessionId: SESSION },
          blockReadsOutsideWorkingDirectories: false, hostShellExecutionPlan: getHostShellExecutionPlan() });
        return { content: result.output, isError: result.isError === true, filesystem: requests.at(-1)?.filesystem, launches: requests.length, parsers, cards: 0 };
      }
      const [result] = await new ToolExecutor(registry, undefined, permissions, undefined, approval.gate).executeAll(
        [{ id: "read", name: "powershell", input: { command } }],
        { sessionId: SESSION, executionCwd: project,
          permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive", additionalDirectories } } as never);
      return { content: String(result?.content), isError: result?.is_error === true, filesystem: requests.at(-1)?.filesystem, launches: requests.length, parsers,
        cards: approval.cards().length - cards };
    } finally { transport.mockRestore(); }
  }
  const refused = { isError: true, launches: 0 };
  const incomplete = { ...refused, cards: 0, content: expect.stringContaining("Use a literal") };
  const granted = ({ filesystem }: Awaited<ReturnType<typeof run>>) =>
    [...filesystem?.readwritePaths ?? [], ...filesystem?.readonlyPaths ?? []].filter(path => mxc.isWindowsPathAtOrUnder(path, dirname(root))
      && ![join(base, "mxc-cache"), join(project, ".git")].some(other => mxc.isWindowsPathAtOrUnder(path, other)));

  it("answers a literal and a variable read alike and grants only the named file", async () => {
    const literal = await run("Get-Content ..\\docs\\a.md");
    const variable = await run("$p='..\\docs\\a.md'; Get-Content $p");
    for (const read of [literal, variable]) {
      expect(read).toMatchObject({ isError: false, launches: 1, cards: literal.cards, content: expect.stringContaining("payload output") });
    }
    expect(literal.filesystem?.readonlyPaths).toContain(root);
    expect(granted(variable)).toEqual([project, join(root, "docs", "a.md")]);
  });

  describe.each([
    ["a job from another computer", () => holdJobShellToFolder(SESSION, project)],
    ["a stage of scheduled work", () => {
      registerUnattendedStage(SESSION, {
        runKey: "run", stageId: "stage", workspaceRoot: project,
        envelope: {
          tools: ["powershell"], readRoots: [], writePaths: [], commands: [], network: [], mcpReadOnlyTools: [],
          mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
        },
        isolation: { proven: true, profile: { readRoots: [project], writeRoots: [project], readDenyRoots: [join(base, "home")] } },
      });
      return () => endUnattendedStage(SESSION);
    }],
  ] as const)("in %s", (_kind, hold) => {
    it("grants the folder and nothing of the repository around it", async () => {
      expect(granted(await run("Get-Content notes.txt", [], "allowed"))).toEqual(expect.arrayContaining([root, join(root, ".git")]));
      const release = hold();
      try {
        const own = await run("Get-Content notes.txt", [], "allowed");
        expect(own).toMatchObject({ isError: false, launches: 1, content: expect.stringContaining("payload output") });
        expect(granted(own)).toEqual([project]);
        for (const path of ["..\\docs\\a.md", "..\\.git\\config"]) {
          const beside = await run(`Get-Content ${path}`, [], "allowed");
          expect(granted(beside).filter(open => open !== project), path).toEqual([]);
        }
      } finally { release(); }
    });
  });

  it("reads a variable path in the folder of a job, with a parser that opens only its own HOME", async () => {
    const release = holdJobShellToFolder(SESSION, project);
    try {
      const own = await run("$p='notes.txt'; Get-Content $p");
      expect(own).toMatchObject({ isError: false, launches: 1, content: expect.stringContaining("payload output") });
      expect(granted(own)).toEqual([project]);
      expect(own.parsers).toHaveLength(1);
      const [parser] = own.parsers;
      const issued = parser?.process.cwd ?? "";
      expect(basename(issued)).toMatch(/^ave-sandbox-home-/u);
      const opened = [...parser?.filesystem?.readwritePaths ?? [], ...parser?.filesystem?.readonlyPaths ?? []];
      expect(opened).toContain(issued);
      expect(opened.filter(path => mxc.isWindowsPathAtOrUnder(path, base) && !mxc.isWindowsPathAtOrUnder(path, issued))).toEqual([]);
      expect(existsSync(issued)).toBe(false);
    } finally { release(); }
  });

  it("removes the HOME of a job's parser that ends before its launch takes it", async () => {
    const capture = directoryIdentity.captureShellWorkingDirectoryIdentity;
    const issued: string[] = [];
    vi.spyOn(directoryIdentity, "captureShellWorkingDirectoryIdentity").mockImplementation((path, ...rest) => {
      if (issued.length > 0 || !basename(path).startsWith("ave-sandbox-home-")) return capture(path, ...rest);
      expect(existsSync(path)).toBe(true);
      issued.push(path);
      return undefined;
    });
    const release = holdJobShellToFolder(SESSION, project);
    try {
      const read = await run("$p='notes.txt'; Get-Content $p");
      expect(read).toMatchObject(refused);
      expect(issued).toHaveLength(1);
      // The parse before the card is given up after this one try. The only parser belongs to the tool.
      expect(read.parsers).toHaveLength(1);
      expect(read.parsers.filter(parser => parser.process.cwd === issued[0])).toEqual([]);
      expect(issued.filter(path => existsSync(path))).toEqual([]);
    } finally { release(); }
  });

  it.each([
    ["beside the folder", () => join(root, "docs")],
    ["above the folder", () => root],
    ["in the home folder", () => join(base, "person", "Documents")],
    ["in the temporary folder", () => join(base, "temp")],
  ])("refuses a job a variable path outside its folder, also when it was given that place: %s", async (_label, at) => {
    for (const name of ["TEMP", "TMP"]) vi.stubEnv(name, join(base, "temp"));
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "person")]);
    const folder = project;
    const place = at();
    const file = join(place, "note.md");
    for (const directory of [place, join(base, "temp")]) mkdirSync(directory, { recursive: true });
    writeFileSync(file, "fixture");
    const command = `$p='${file}'; Get-Content $p`;
    // The same line opens the file for a conversation that works in that place.
    project = place;
    expect(await run(command)).toMatchObject({ isError: false, launches: 1 });
    project = folder;
    const release = holdJobShellToFolder(SESSION, folder);
    try {
      for (const given of [[], [place]]) expect(await run(command, given)).toMatchObject(incomplete);
    } finally { release(); }
  });

  it.each([
    ["a literal read in the folder", "Get-Content notes.txt"],
    ["a variable read beside it", "$p='..\\docs\\a.md'; Get-Content $p"],
  ])("does not start a shell that is held to its folder after the repository was found for it: %s", async (_label, command) => {
    let release: (() => void) | undefined;
    const discover = discovery.discoverEnclosingRepository;
    vi.spyOn(discovery, "discoverEnclosingRepository").mockImplementation(async (...args) => {
      const repository = await discover(...args);
      release ??= holdJobShellToFolder(SESSION, project);
      return repository;
    });
    try {
      expect(await run(command)).toMatchObject({ ...refused, content: expect.stringContaining("A shell held to its folder cannot take the repository around it") });
    } finally { release?.(); }
    expect(release).toBeDefined();
  });

  it.each([
    ["the repository", false, () => root],
    ["a folder above it", false, () => dirname(root)],
    ["a folder of it beside the project", false, () => join(root, "docs")],
    ["a linked worktree", true, () => root],
  ])("starts with an added folder that overlaps the surrounding repository, and opens what that folder opens alone: %s", async (_label, linked, added) => {
    root = join(base, "work", "repo");
    mkdirSync(root, { recursive: true });
    git("init", "-q", "--", root);
    if (linked) {
      git("-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
        "commit", "-q", "--allow-empty", "-m", "seed");
      const worktree = join(base, "work", "linked");
      git("-C", root, "worktree", "add", "-q", "-b", "linked", worktree);
      root = worktree;
    }
    project = join(root, "app");
    for (const directory of [project, join(root, "docs")]) mkdirSync(directory);
    writeFileSync(join(project, "notes.txt"), "fixture");
    enabled = false;
    const alone = await run("Get-Content notes.txt", [added()]);
    enabled = true;
    const both = await run("Get-Content notes.txt", [added()]);
    for (const result of [alone, both]) expect(result).toMatchObject({ isError: false, launches: 1, content: "payload output" });
    // Each command gets a fresh HOME of its own, whose name differs.
    const opened = ({ filesystem }: typeof both) => JSON.parse(JSON.stringify(filesystem).replace(/ave-sandbox-home-[0-9a-f]+/gu, "ave-sandbox-home"));
    expect(opened(both)).toEqual(opened(alone));
    const { readwritePaths = [], readonlyPaths = [], deniedPaths = [] } = both.filesystem ?? {};
    const metadata = join(root, ".git");
    if ([...readwritePaths, ...readonlyPaths].some(path => metadata.startsWith(`${path}\\`))) expect(deniedPaths).toContain(metadata);
  });

  it("reads a linked worktree without its store", async () => {
    git("-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-q", "--allow-empty", "-m", "seed");
    const worktree = join(base, "linked");
    git("-C", root, "worktree", "add", "-q", "-b", "linked", worktree);
    project = join(worktree, "app");
    mkdirSync(project);
    writeFileSync(join(worktree, "a.md"), "fixture");
    const read = await run("$p='..\\a.md'; Get-Content $p");
    expect(read).toMatchObject({ isError: false, launches: 1 });
    expect(granted(read)).toEqual([project, join(worktree, "a.md")]);
    const whole = await run("$p='..'; Get-ChildItem $p");
    expect(granted(whole)).toEqual([project, worktree]);
    expect(whole.filesystem?.deniedPaths).toContain(join(worktree, ".git"));
  });

  it("keeps a project read to the project", async () => {
    const discover = vi.spyOn(discovery, "discoverEnclosingRepository");
    const read = await run("$p='notes.txt'; Get-Content $p");
    expect(read).toMatchObject({ isError: false, launches: 1 });
    expect(granted(read)).toEqual([project]);
    expect(discover).not.toHaveBeenCalled();
  });

  it("refuses a write before a container starts, also after its card is allowed", async () => {
    expect(await run("$p='..\\docs\\a.md'; Set-Content $p x")).toMatchObject({ ...refused, cards: 1,
      content: expect.stringContaining("is outside the sandbox boundary") });
  });

  // This route takes a few read cmdlets with one path and no option. Options that write, run a program or read a list of files never reach it.
  it.each([
    "sed -n p $p", "sed -i s/a/b/ $p", "sed -n -f $p notes.txt", "sort $p", "sort -o $p notes.txt", "sort --files0-from $p",
    "file -f $p", "file -C -m $p", "wc --files0-from $p", "tree -o $p", "tree --fromfile $p",
  ])("gives another program its card and no grant: %s", async command => {
    const observe = vi.spyOn(shellLaunch, "observeMxcShellFilesystem");
    expect(await run(`$p='..\\docs\\a.md'; ${command}`)).toMatchObject({ ...refused, cards: 1,
      content: expect.stringContaining("is outside the sandbox boundary") });
    expect(observe).not.toHaveBeenCalled();
  });

  it.each(["cat $p", "Get-Content $p -Wait", "Get-Content -Path $p -Stream x"])("does not admit an alias or an option: %s", async command => {
    expect(await run(`$p='..\\docs\\a.md'; ${command}`)).toMatchObject(incomplete);
  });

  it("refuses a folder beside the repository", async () => {
    expect(await run("$p='..\\..\\beside\\b.md'; Get-Content $p")).toMatchObject(refused);
  });

  it.each(["setting off", "foreign metadata"] as const)("refuses an enclosing folder that is not a verified repository: %s", async (reason) => {
    if (reason === "setting off") enabled = false;
    else writeFileSync(join(root, ".git", "objects", "info", "alternates"), `${join(base, "beside")}\n`);
    expect(await run("$p='..\\docs\\a.md'; Get-Content $p")).toMatchObject(refused);
  });

  it("refuses protected names in the enclosing repository", async () => {
    for (const name of [".env", "id_ed25519", ".git\\HEAD"]) {
      expect(await run(`$p='..\\${name}'; Get-Content $p`), name).toMatchObject({ ...refused, cards: 0, content: expect.stringMatching(/sensitive path/iu) });
    }
  });

  it("grants a named folder and denies the protected names below it", async () => {
    git("init", "-q", "--", join(root, "docs", "nested"));
    writeFileSync(join(root, "docs", ".env"), "fixture");
    const read = await run("$p='..\\docs'; Get-ChildItem $p");
    expect(read).toMatchObject({ isError: false, launches: 1 });
    expect(granted(read)).toEqual([project, join(root, "docs")]);
    expect(read.filesystem?.deniedPaths).toEqual(expect.arrayContaining([join(root, "docs", ".env"), join(root, "docs", "nested", ".git")]));
    const whole = await run("$p='..'; Get-ChildItem $p");
    expect(granted(whole)).toEqual([project, root]);
    expect(whole.filesystem?.deniedPaths).toEqual(expect.arrayContaining([".git", ".env", "id_ed25519"].map(name => join(root, name))));
  });

  it.each([
    ["many loose objects", (store: string) => { for (let index = 0; index < 1_100; index++) writeFileSync(join(store, "objects", `${index}`), ""); }],
    ["a hard-linked object", (store: string) => {
      writeFileSync(join(store, "objects", "one"), "");
      linkSync(join(store, "objects", "one"), join(store, "objects", "two"));
    }],
  ] as const)("does not walk a denied store with %s", async (_kind, fill) => {
    git("init", "-q", "--", join(root, "docs", "nested"));
    fill(join(root, "docs", "nested", ".git"));
    expect(await run("$p='..\\docs'; Get-ChildItem $p")).toMatchObject({ isError: false, launches: 1 });
  });

  describe.each([
    ["the project", "sub", () => join(project, "sub")],
    ["the enclosing repository", "..\\docs", () => join(root, "docs")],
  ] as const)("beside a denied store in %s", (_route, spelled, folder) => {
    const store = () => join(folder(), "nested", ".git");
    beforeEach(() => {
      mkdirSync(join(folder(), "nested"), { recursive: true });
      writeFileSync(join(folder(), "a.md"), "");
      git("init", "-q", "--", join(folder(), "nested"));
      writeFileSync(join(store(), "objects", "one"), "");
      linkSync(join(store(), "objects", "one"), join(store(), "objects", "two"));
    });

    it("reads a file", async () => {
      const read = await run(`$p='${spelled}\\a.md'; Get-Content $p`);
      expect(read).toMatchObject({ isError: false, launches: 1 });
      expect(granted(read).filter(path => mxc.isWindowsPathAtOrUnder(path, store()))).toEqual([]);
    });

    it("lists the folder and denies the store", async () => {
      const read = await run(`$p='${spelled}'; Get-ChildItem $p`);
      expect(read).toMatchObject({ isError: false, launches: 1 });
      expect(read.filesystem?.deniedPaths).toContain(store());
      expect(granted(read).filter(path => mxc.isWindowsPathAtOrUnder(path, store()))).toEqual([]);
      expect(await run(`$p='${spelled}'; Get-ChildItem $p -Recurse`)).toMatchObject(refused);
    });

    it("refuses the store by name and through a link", async () => {
      symlinkSync(store(), join(folder(), "alias"), "junction");
      for (const path of ["nested\\.git", "nested\\.git\\config", "nested\\.git\\objects\\two", "alias", "alias\\config"]) {
        expect(await run(`$p='${spelled}\\${path}'; Get-Item $p`), path).toMatchObject({ ...refused, cards: 0, content: expect.stringMatching(/sensitive path/iu) });
      }
    });

    it.each(["\\linked.md", ""])("refuses a readable hard link into the store: target%s", async target => {
      linkSync(join(store(), "config"), join(folder(), "linked.md"));
      expect(await run(`$p='${spelled}${target}'; Get-Item $p`)).toMatchObject(incomplete);
    });
  });

  it("refuses a target inside a bare store", async () => {
    git("init", "-q", "--bare", "--", join(root, "docs", "store"));
    for (const name of ["config", "hooks", "HEAD"]) {
      expect(await run(`$p='..\\docs\\store\\${name}'; Get-Item $p`), name).toMatchObject(incomplete);
    }
  });

  it("refuses a planted Git file, a missing target and a pattern", async () => {
    mkdirSync(join(root, "docs", "planted"));
    writeFileSync(join(root, "docs", "planted", ".git"), `gitdir: ${join(base, "beside")}\n`);
    for (const path of ["..\\docs", "..\\docs\\absent.md", "..\\docs\\*.md"]) {
      expect(await run(`$p='${path}'; Get-ChildItem $p`), path).toMatchObject(refused);
    }
  });

  it.each([
    ["junction", "docs", () => symlinkSync(join(base, "beside"), join(root, "docs", "linked"), "junction")],
    ["path through a junction", "alias\\a.md", () => symlinkSync(join(root, "docs"), join(root, "alias"), "junction")],
    ["hard link", "docs\\linked.md", () => linkSync(join(base, "beside", "b.md"), join(root, "docs", "linked.md"))],
    ["hard link below", "docs", () => linkSync(join(base, "beside", "b.md"), join(root, "docs", "linked.md"))],
  ] as const)("refuses a link at or below the target: %s", async (_kind, path, link) => {
    link();
    expect(await run(`$p='..\\${path}'; Get-Item $p`)).toMatchObject(incomplete);
    expect(await run("$p='..\\docs\\a.md'; Get-Content $p")).toMatchObject({ isError: false, launches: 1 });
  });

  it("refuses an alias before any scan, but not another letter case", async () => {
    symlinkSync(join(root, "docs"), join(root, "alias"), "junction");
    const observe = vi.spyOn(shellLaunch, "observeMxcShellFilesystem");
    expect(await run("$p='..\\alias'; Get-ChildItem $p")).toMatchObject(incomplete);
    expect(observe).not.toHaveBeenCalled();
    const read = await run("$p='..\\DOCS\\A.md'; Get-Content $p");
    expect(read).toMatchObject({ isError: false, launches: 1 });
    expect(granted(read)).toEqual([project, join(root, "docs", "a.md")]);
  });

  it("limits a named folder, not the repository around a named file", async () => {
    for (let index = 0; index < 1_001; index++) writeFileSync(join(root, "docs", `${index}.md`), "");
    expect(await run("$p='..\\docs'; Get-ChildItem $p")).toMatchObject(incomplete);
    expect(await run("$p='..\\docs\\a.md'; Get-Content $p")).toMatchObject({ isError: false, launches: 1 });
  });

  it.each([
    ["a protected name", () => writeFileSync(join(root, "docs", ".env"), "fixture")],
    ["a link", () => linkSync(join(base, "beside", "b.md"), join(root, "docs", "linked.md"))],
  ] as const)("does not start when %s appears after the check", async (_kind, change) => {
    const observe = shellLaunch.observeMxcShellFilesystem;
    vi.spyOn(shellLaunch, "observeMxcShellFilesystem").mockImplementationOnce((...args) => {
      const policy = observe(...args);
      change();
      return policy;
    });
    expect(await run("$p='..\\docs'; Get-ChildItem $p")).toMatchObject(refused);
  });
});
