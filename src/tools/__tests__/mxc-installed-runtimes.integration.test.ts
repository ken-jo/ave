import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import { registerSavedWriteFolderSource } from "../../permissions/saved-write-folders.js";
import { resolveShellPathRuntimes, type ShellPathRuntimes } from "../../sandbox/contained-path-runtime.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { PowerShellTool } from "../shell-tools.js";

type Contained = {
  readonly project: string;
  readonly runtimes: ShellPathRuntimes;
  /** Hosts the container asked for; every answer is no. */
  readonly asked: string[];
  readonly run: (command: string) => ReturnType<PowerShellTool["execute"]>;
};

async function inContainer(skip: TestContext["skip"], body: (contained: Contained) => Promise<void>, denyRead: readonly string[] = []): Promise<void> {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-runtimes-")));
  const project = join(base, "project");
  const asked: string[] = [];
  mkdirSync(project);
  try {
    const started = await requireMxcCapability(skip);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    registerSavedWriteFolderSource(async () => []);
    await initializeOsSandbox({ allowedDomains: [], denyRead: [...denyRead], windows: { externalConfinement: true } }, async ({ host }) => {
      asked.push(host);
      return false;
    });
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
      mxc: { state: "available" }, windowsBuild: started.windowsBuild });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    const context = { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
    expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
    const runtimes = await resolveShellPathRuntimes([project]);
    await body({ project, runtimes, asked,
      run: (command) => new PowerShellTool().execute({ command, timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 }, context) });
  } finally {
    vi.restoreAllMocks();
    await resetOsSandbox();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    await cleanupTmpDir(base);
  }
}

/** A made-up package with a test, a build and a local program, so nothing has to be downloaded. */
function fill(project: string): void {
  const put = (name: string, text: string): void => writeFileSync(join(project, name), text);
  mkdirSync(join(project, "node_modules", "hello"), { recursive: true });
  mkdirSync(join(project, "node_modules", ".bin"));
  put("package.json", JSON.stringify({ name: "made-up", version: "1.0.0", scripts: { build: "node build.js", test: "node --test a.test.js" } }));
  put("build.js", "require('fs').writeFileSync('built.txt', 'ok')");
  put("a.test.js", "require('node:test')('one', () => require('fs').writeFileSync('tested.txt', 'ok'))");
  put("node_modules/hello/package.json", JSON.stringify({ name: "hello", version: "1.0.0", bin: { hello: "cli.js" } }));
  put("node_modules/hello/cli.js", "require('fs').writeFileSync('greeted.txt', 'ok')");
  put("node_modules/.bin/hello.cmd", "@node \"%~dp0\\..\\hello\\cli.js\" %*\r\n");
}

/** A folder where per-user installs go. No program in a temp folder counts as installed, and config/vitest.globalSetup.ts points
 * LOCALAPPDATA into one, so the account's own profile is asked instead. */
function installBase(): string {
  const base = realpathSync.native(mkdtempSync(join(userInfo().homedir, "AppData", "Local", "ave-mxc-node-")));
  const temp = realpathSync.native(tmpdir());
  if (!relative(temp, base).startsWith("..") && !isAbsolute(relative(temp, base))) {
    rmdirSync(base);
    throw new Error(`the made-up install lies in the temp folder ${temp}, where no program counts as installed`);
  }
  return base;
}

/** An install of this account's own, so that the write is refused by the container and by nothing else. */
function madeUpNode(base: string): { folder: string; program: string; closed: string[] } {
  const folder = join(base, "nodejs");
  const put = (name: string): string => {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "made up");
    return path;
  };
  const program = put("node_modules\\npm\\package.json");
  const closed = [".npmrc", "etc\\npmrc", "node_modules\\npm\\npmrc", "certs\\key.pem"].map(put);
  // Vitest runs under Electron, a window program that PowerShell starts without waiting or reporting: copy the installed Node.
  const installed = (process.env.PATH ?? "").split(";").map((dir) => join(dir, "node.exe")).find((path) => existsSync(path));
  if (installed === undefined) throw new Error("this test needs an installed Node");
  copyFileSync(installed, join(folder, "node.exe"));
  return { folder, program, closed };
}

const TIMEOUT = { timeout: 5 * TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };

describe.runIf(process.platform === "win32")("installed node, bun and python in the MXC PowerShell", () => {
  it("runs npm test, npm run build and a local npx without a network question; npm install still asks", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, async ({ project, runtimes, asked, run }) => {
      expect(runtimes.installed.map(({ name }) => name), "this test needs an installed Node").toContain("node");
      fill(project);
      for (const [command, made] of [["npm test", "tested.txt"], ["npm run build", "built.txt"], ["npx --no-install hello", "greeted.txt"]] as const) {
        const result = await run(command);
        expect(result.metadata?.sandboxed, result.output).toBe(true);
        expect(result.isError, result.output).toBe(false);
        expect(readFileSync(join(project, made), "utf8"), command).toBe("ok");
        expect(asked, command).toEqual([]);
      }
      const install = await run("npm install is-odd --fetch-retries=0 --no-audit --no-fund");
      expect(install.isError, install.output).toBe(true);
      expect(asked).toContain("registry.npmjs.org");
    });
  });

  it.for(["node", "bun", "python"] as const)("starts %s by the name a person types", TIMEOUT, async (name, testContext) => {
    await inContainer(testContext.skip, async ({ runtimes, run }) => {
      if (!runtimes.installed.some((installed) => installed.name === name)) testContext.skip(`${name} is not installed here`);
      const result = await run(`${name} --version`);
      expect(result.metadata?.sandboxed, result.output).toBe(true);
      expect(result.isError, result.output).toBe(false);
      expect(result.output).toMatch(/\d+\.\d+\.\d+/u);
    });
  });

  it("reads an install folder but for its settings and the files a read rule names, and writes nothing into it", TIMEOUT, async (testContext) => {
    const base = installBase();
    try {
      const node = madeUpNode(base);
      vi.stubEnv("PATH", `${node.folder};${process.env.PATH ?? ""}`);
      await inContainer(testContext.skip, async ({ project, runtimes, run }) => {
        // Closed, the folder would answer every question below in the same way.
        expect(runtimes.folders.map(({ folder }) => folder)).toContain(node.folder);
        const own = join(project, "own.txt");
        const write = join(node.folder, "written.txt");
        // A program in the container tries, so the answer is the container's and not the tool's own path check.
        writeFileSync(join(project, "targets.json"), JSON.stringify({ write: [own, write], read: [node.program, ...node.closed] }));
        writeFileSync(join(project, "probe.js"), `const fs = require("fs"), targets = require("./targets.json");
const works = (act) => { try { act(); return true; } catch { return false; } };
fs.writeFileSync("answers.json", JSON.stringify({
  image: process.execPath,
  write: targets.write.filter((path) => works(() => fs.writeFileSync(path, "container"))),
  read: targets.read.filter((path) => works(() => fs.readFileSync(path))),
}));`);
        const result = await run("node probe.js");
        expect(result.metadata?.sandboxed, result.output).toBe(true);
        expect(result.isError, result.output).toBe(false);
        expect(existsSync(write), "found on the host's disk").toBe(false);
        expect(JSON.parse(readFileSync(join(project, "answers.json"), "utf8")))
          .toEqual({ image: join(node.folder, "node.exe"), write: [own], read: [node.program] });
      }, ["**/*.pem"]);
    } finally {
      vi.unstubAllEnvs();
      await cleanupTmpDir(base);
    }
  });
});

it.runIf(process.platform === "win32" && process.arch === "x64")("says that a commit, a submodule call and a local fetch need sh, and that a saved sign-in is out of reach", { timeout: 300_000 }, async ({ skip }) => {
  await inContainer(skip, async ({ project, run }) => {
    const git = (...args: string[]): void => {
      const { status, stderr } = spawnSync("git", args, { cwd: project, encoding: "utf8", windowsHide: true });
      if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
    };
    git("init", "-q");
    git("config", "user.name", "Alice Example");
    git("config", "user.email", "alice@example.invalid");
    writeFileSync(join(project, "a.txt"), "a");
    git("add", "a.txt");
    git("remote", "add", "origin", project.replaceAll("\\", "/"));
    expect((await run("git commit -m first")).output).not.toContain(t("sandboxPolicy.gitShNobodyThere")); // This call has no approval surface.
    writeFileSync(join(project, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
    for (const [command, cause] of [["git commit --allow-empty -m second", "sandboxPolicy.gitProbablyNeedsSh"],
      ["git submodule status", "sandboxPolicy.gitNeedsSh"], ["git fetch", "sandboxPolicy.gitNeedsSh"]] as const) {
      const result = await run(command);
      expect(result, command).toMatchObject({ isError: true });
      expect(result.output, command).toContain(`${t(cause)} ${t("sandboxPolicy.gitShNobodyThere")}`);
    }
    // The empty name drops the helpers of this computer, so only the made-up one is asked.
    git("config", "--add", "credential.helper", "");
    git("config", "--add", "credential.helper", "madeup");
    const fill = await run('"protocol=https`nhost=example.test`n" | git credential fill');
    expect(fill.output).toContain(`${t("sandboxPolicy.gitNeedsSavedSignIn")} ${t("sandboxPolicy.gitSignInUnavailable")}`);
  });
});
