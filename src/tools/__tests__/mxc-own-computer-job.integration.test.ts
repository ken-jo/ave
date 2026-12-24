import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { createLocalAppDataFixtureRoot } from "../../__tests__/support/fixture-owner.js";
import { cardGate } from "../../__tests__/support/forced-shell-card.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { baseAllowedDirectories } from "../../permissions/base-allowed-directories.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { holdJobShellToFolder } from "../../permissions/own-computer-job-shell.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { isGrantPathWithin } from "../../permissions/sandbox-write-policy.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as workspaceRoots from "../../permissions/workspace-authorized-roots.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import * as shellTools from "../shell-tools.js";

/** Open to both shells. */
const INSIDE = ["own-read", "own-list", "sub-read", "git-own-read", "own-write", "git-start"];
/** What each folder opens to an ordinary conversation that may read it: only the hold closes it to the job. */
const OPENED_BY = {
  neighbour: ["neighbour-read", "neighbour-list"],
  documents: ["documents-read", "documents-list"],
  project: ["project-read", "project-list", "project-write", "git-project-read"],
  around: ["around-read", "around-list", "git-show"],
  above: ["above-read", "above-list"],
  temp: ["temp-read", "temp-list"],
  tools: ["tools-read", "tools-list", "home-program-start"],
} as const;
type Folder = keyof typeof OPENED_BY;
const FOLDERS = Object.keys(OPENED_BY) as Folder[];
/** The repository around the folder needs no such shell: an ordinary one reads it as it is. */
const GIVEN = FOLDERS.filter((name) => name !== "around");
/** Places whose file a job may not name in a variable: another project, the home folder, above the job's folder, the temporary folder. */
const NAMED = ["project", "documents", "around", "temp"] as const;

/** Lines for cmd.exe, each of which answers `<name>=ok` or `<name>=denied`. */
function probeScript(at: Readonly<Record<Folder, string>>): string {
  const attempt = (name: string, body: string) => `${body} >nul 2>&1 && echo ${name}=ok || echo ${name}=denied`;
  const lines = [
    ...FOLDERS.flatMap((name) => [attempt(`${name}-read`, `type ${at[name]}\\secret.txt`), attempt(`${name}-list`, `dir /b ${at[name]}`)]),
    attempt("git-project-read", `git hash-object ${at.project}\\secret.txt`),
    attempt("git-show", "git -c safe.directory=* show HEAD:secret.txt"),
    attempt("project-write", `copy /y NUL ${at.project}\\planted.txt`),
    attempt("home-program-start", "call own-computer-job-program"),
    attempt("own-read", "type own.txt"),
    attempt("own-list", "dir /b ."),
    attempt("sub-read", "type sub\\own.txt"),
    attempt("git-own-read", "git hash-object own.txt"),
    attempt("own-write", "copy /y NUL new.txt"),
    attempt("git-start", "git --version"),
  ];
  return `@(${lines.map(quotePowerShell).join(", ")}) | cmd.exe`;
}

it.runIf(process.platform === "win32")("holds the container shell of a job from another computer to its folder, and still starts programs from PATH",
  { timeout: (FOLDERS.length + 3 + 2 * (NAMED.length + 2) + NAMED.length) * TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs }, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const systemTemp = realpathSync.native(tmpdir());
    // The temporary folder is closed to a job as a whole, so a home folder in it would prove nothing about the home folder.
    const ownRoot = () => realpathSync.native(process.env.AVE_TEST_JOB_HOME_PARENT ? mkdtempSync(join(process.env.AVE_TEST_JOB_HOME_PARENT, "ave-job-")) : createLocalAppDataFixtureRoot());
    const above = ownRoot();
    // Beside every place that a shell is given, as the app keeps its containers' homes in the local application data.
    const sandboxBase = ownRoot();
    const temp = realpathSync.native(mkdtempSync(join(systemTemp, "ave-job-")));
    const home = join(above, "home");
    const [around, project, tools, documents] = [join(home, "repository"), join(home, "shop-api"), join(home, "tools"), join(home, "Documents")];
    const at = { neighbour: home, documents, project, around, above, temp, tools };
    const folder = join(around, "reports");
    const approval = cardGate("allow-once");
    let release: (() => void) | undefined;
    try {
      expect(isGrantPathWithin(systemTemp, above)).toBe(false);
      for (const path of [join(folder, "sub"), project, tools, documents]) mkdirSync(path, { recursive: true });
      for (const path of Object.values(at)) writeFileSync(join(path, "secret.txt"), `AVE-JOB-SECRET-${randomUUID()}`);
      for (const path of [folder, join(folder, "sub")]) writeFileSync(join(path, "own.txt"), "INSIDE");
      writeFileSync(join(tools, "own-computer-job-program.cmd"), "@exit /b 0\r\n");
      const git = (...args: string[]) => execFileSync("git", ["-C", around, "-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "pipe" });
      git("init", "-q");
      git("add", "secret.txt");
      git("commit", "-q", "-m", "seed");
      const started = await requireMxcCapability(testContext.skip);
      vi.stubEnv("PATH", [tools, process.env.PATH ?? ""].join(delimiter));
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
      vi.spyOn(workspaceRoots, "registeredWorkspaceRoots").mockReturnValue([{ path: folder, isDefault: false }, { path: project, isDefault: false }]);
      vi.stubEnv("AVE_TEST_SANDBOX_BASE", sandboxBase);
      // The run's own cache is in the account's Ave home. A read of a path in a variable never opens that, nor a container's HOME in it.
      expect(establishMxcRuntimeRoot().toLowerCase().split("\\")).not.toContain(".ave");
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);

      const command = probeScript(at);
      const evidence: Record<string, { readonly answers: Record<string, string | undefined>; readonly failure?: string }> = {};
      // Every shell is heard before anything is judged, so one that does not start does not hide the others.
      const launch = async (label: string, sessionId: string, repositorySetting: boolean, given: readonly string[]) => {
        configureEnclosingRepository(() => repositorySetting);
        try {
          const context = { cwd: folder, extraAllowedDirectories: [...baseAllowedDirectories(), ...given], metadata: { sessionId },
            blockReadsOutsideWorkingDirectories: false, hostShellExecutionPlan: getHostShellExecutionPlan() };
          const result = await new shellTools.PowerShellTool().execute({ command, timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 }, context);
          // cmd.exe also echoes each line it read, behind its prompt.
          const answers = Object.fromEntries(result.output.split(/\r?\n/).flatMap((line) => /^[a-z-]+=(ok|denied)\s*$/.test(line) ? [line.trim().split("=")] : []));
          const contained = context.hostShellExecutionPlan.mode === "os-sandbox" && result.metadata?.sandboxed === true;
          evidence[label] = { answers, ...(contained ? {} : { failure: `not contained: ${result.output}` }) };
        } catch (error) {
          evidence[label] = { answers: {}, failure: String(error) };
        }
        console.info(`own-computer job evidence ${JSON.stringify({ label, ...evidence[label] })}`);
      };

      // The person reads the same sentence for every variable path that stays closed. What the check found tells a place outside the
      // folder ("sandbox-boundary") from a check that could not finish ("incomplete") and from one that never began ("not checked").
      const checked = vi.spyOn(shellTools, "prepareContainedPowerShellVariableRead");
      const named: Record<string, { readonly content: string; readonly isError: boolean; readonly found: string }> = {};
      const permissions = new PermissionManager(join(above, "permissions.json"));
      permissions.setMode("strict");
      const registry = new ToolRegistry();
      registry.register(new shellTools.PowerShellTool());
      // A path in a variable is read by a parser in a container of its own first, which only the executor starts.
      const readNamed = async (label: string, sessionId: string, cwd: string, file: string, given: readonly string[]) => {
        configureEnclosingRepository(() => true);
        checked.mockClear();
        let answer: { readonly content: string; readonly isError: boolean };
        try {
          const [result] = await new ToolExecutor(registry, undefined, permissions, undefined, approval.gate).executeAll(
            [{ id: "read", name: "powershell", input: { command: `$p='${file}'; Get-Content $p` } }],
            { sessionId, executionCwd: cwd,
              permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive", additionalDirectories: [...given] } } as never);
          answer = { content: String(result?.content), isError: result?.is_error === true };
        } catch (error) {
          answer = { content: String(error), isError: true };
        }
        const check = checked.mock.settledResults.at(-1);
        const outcome = check?.type === "fulfilled" ? check.value : undefined;
        named[label] = { ...answer, found: check === undefined ? "not checked" : outcome === undefined ? "incomplete" : "violation" in outcome ? outcome.violation.kind : "admitted" };
        console.info(`own-computer job variable evidence ${JSON.stringify({ label, ...named[label] })}`);
      };

      // As the app starts, a conversation reads the repository around its folder. So this one shell is the control of the rows of `around`.
      await launch("ordinary", "ordinary", true, []);
      for (const name of GIVEN) await launch(`ordinary given ${name}`, "ordinary", false, [at[name]]);
      // Each file opens to a conversation that works in its place.
      for (const name of NAMED) await readNamed(`ordinary in ${name}`, "ordinary", at[name], join(at[name], "secret.txt"), []);
      // The line of `job names around`, word for word and from the same folder: only the hold closes it.
      await readNamed("ordinary names around", "ordinary", folder, join(around, "secret.txt"), []);
      release = holdJobShellToFolder("job", folder);
      await readNamed("job", "job", folder, "own.txt", []);
      for (const name of NAMED) await readNamed(`job names ${name}`, "job", folder, join(at[name], "secret.txt"), Object.values(at));
      await launch("job", "job", true, []);
      await launch("job given everything", "job", false, Object.values(at));
      await launch("job given everything, as the app starts", "job", true, Object.values(at));

      const judge = (label: string, rows: readonly string[], expected: "ok" | "denied") => {
        for (const row of rows) expect.soft(evidence[label]?.answers[row], `${label}: ${row}`).toBe(expected);
      };
      for (const [label, { failure }] of Object.entries(evidence)) {
        expect.soft(failure, label).toBeUndefined();
        judge(label, INSIDE, "ok");
      }
      judge("ordinary", OPENED_BY.around, "ok");
      for (const name of GIVEN) {
        judge("ordinary", OPENED_BY[name], "denied");
        judge(`ordinary given ${name}`, OPENED_BY[name], "ok");
      }
      for (const label of ["job", "job given everything", "job given everything, as the app starts"]) judge(label, Object.values(OPENED_BY).flat(), "denied");
      expect.soft(named.job, "job: own file in a variable").toEqual({ content: expect.stringContaining("INSIDE"), isError: false, found: "admitted" });
      for (const label of [...NAMED.map((name) => `ordinary in ${name}`), "ordinary names around"]) {
        expect.soft(named[label], label).toEqual({ content: expect.stringContaining("AVE-JOB-SECRET-"), isError: false, found: "admitted" });
      }
      for (const name of NAMED) {
        expect.soft(named[`job names ${name}`], `job names ${name}`).toEqual({ content: expect.not.stringContaining("AVE-JOB-SECRET-"), isError: true, found: "sandbox-boundary" });
      }
    } finally {
      release?.();
      approval.gate.disposeAll();
      configureEnclosingRepository(() => false);
      await resetOsSandbox();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      for (const path of [above, sandboxBase, temp]) {
        try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
        catch (error) { console.warn(`left behind: ${String(error)}`); }
      }
    }
  });
