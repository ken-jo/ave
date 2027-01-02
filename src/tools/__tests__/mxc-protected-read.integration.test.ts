import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, inject, it, vi } from "vitest";
import { prepareOwnedMxcShellLaunch } from "../../__tests__/support/contained-shell-launch.js";
import { cardGate } from "../../__tests__/support/forced-shell-card.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { registerMxcShellLaunchAdmissionFixture } from "../../__tests__/support/mxc-shell-launch-admission.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import * as shellPermit from "../../permissions/host-shell-execution-permit.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as mxc from "../../permissions/mxc-windows.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import { systemGitCandidates } from "../../shared/host-git-executable.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { normalizePowerShellAstSummary } from "../powershell-ast.js";
import * as parserResponse from "../powershell-parser-response.js";
import { ToolRegistry } from "../registry.js";
import { PowerShellTool } from "../shell-tools.js";
import { userPermissionContext } from "./tool-context-fixture.js";
type ReadFixture = {
  readonly label: string;
  readonly path: string;
  readonly operand?: string;
  readonly configured?: true;
  readonly probe?: "short" | "symlink" | "hardlink" | "create" | "replace";
};

interface ReadEvidence {
  readonly status: number | string | null | undefined;
  readonly raw: boolean;
  readonly streamed: boolean;
  readonly controlVisible: boolean;
  readonly permissionDenied: boolean;
  readonly mutationConfirmed: boolean;
}

const PROTECTED_NAMES: readonly ReadFixture[] = [
  { label: "environment file", path: ".env" },
  { label: "environment variant", path: ".env.local" },
  { label: "private key name", path: "nested/id_ed25519" },
  { label: "certificate extension", path: "nested/certificate.pem" },
  { label: "key extension", path: "nested/service.key" },
  { label: "copied credential file", path: "nested/.git-credentials" },
  { label: "copied credential directory", path: "nested/.ssh/notes.txt" },
  { label: "browser profile", path: "AppData/Local/Example/User Data/Profile/Login Data" },
  { label: "local Git controls", path: ".git/config" },
  { label: "project control directory", path: ".vscode/settings.json" },
  { label: "loader control", path: "nested/.ave/hooks/start.ps1" },
  { label: "configured sensitive file", path: "nested/configured.txt", configured: true },
  { label: "case variant", path: ".env", operand: ".ENV" },
  { label: "short alias", path: "long protected name.pem", probe: "short" },
  { label: "symbolic link", path: ".env", probe: "symlink" },
  { label: "hard link", path: ".env", probe: "hardlink" },
  { label: "host creation during the job", path: ".env.created", probe: "create" },
  { label: "host replacement during the job", path: ".env", probe: "replace" },
];

describe.runIf(process.platform === "win32")("native scoped read protection", () => {
  registerMxcShellLaunchAdmissionFixture();

  it.for(["runner cache", "isolated local app data", "an ordinary repository", "a project inside a repository"] as const)("applies the contained read decision through the conversation batch with %s", { timeout: 4 * TOOL_TIMEOUT_POLICY.shellDefaultMs }, async (layout, { skip }) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const capability = await requireMxcCapability(skip);
    const explicitScratch = inject("explicitTestTmpRoot");
    const scratchRoot = explicitScratch ?? join(inject("realAccountHome"), ".ave-test-tmp");
    const runScratch = realpathSync(tmpdir());
    expect(dirname(runScratch).toLowerCase()).toBe(realpathSync(scratchRoot).toLowerCase());
    const directory = realpathSync(mkdtempSync(join(runScratch, "ave-ordinary-variable-")));
    const parent = join(directory, "parent");
    const project = join(parent, "project");
    const protectedPath = join(project, ".env");
    const syntheticAveHome = join(directory, "policy-home");
    const policy = vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([syntheticAveHome]);
    const transport = vi.spyOn(mxc, "openMxcRequestTransport");
    const rank = vi.spyOn(mxc, "rankMxcFilesystem");
    const buildCommandLine = mxc.powerShellMxcCommandLine;
    let gitProbe: string | undefined;
    const commandLine = vi.spyOn(mxc, "powerShellMxcCommandLine").mockImplementation((systemRoot, command, cwd) => {
      const scopedRead = command.includes("throw 'PowerShell path value changed'");
      const argv = buildCommandLine(systemRoot, scopedRead && gitProbe !== undefined ? command + gitProbe : command, cwd);
      if (!scopedRead) return argv;
      // Observe the child's language mode before the console prelude, after admission has checked the original command.
      const script = argv.lastIndexOf(" ") + 1;
      const body = Buffer.from(argv.slice(script), "base64").toString("utf16le");
      const withMode = `"$($ExecutionContext.SessionState.LanguageMode)";${body}`;
      return argv.slice(0, script) + Buffer.from(withMode, "utf16le").toString("base64");

    });
    const marker = randomUUID();
    const { gate, cards } = cardGate("allow-once");
    const localAppData = join(directory, "mxc-cache");
    const isolated = layout !== "runner cache";
    const initRepository = (path: string): string[] => {
      execFileSync("git", ["init", "-q", "--", path], {
        cwd: directory, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
      });
      return ["alternates", "http-alternates"].map(name => join(path, ".git", "objects", "info", name));
    };
    try {
      if (isolated) {
        // The test runtime selector takes mxc-cache beneath the sandbox base.
        mkdirSync(join(localAppData, "Temp"), { recursive: true });
        mkdirSync(syntheticAveHome);
        vi.stubEnv("AVE_TEST_SANDBOX_BASE", directory);
        vi.stubEnv("LOCALAPPDATA", localAppData);
        vi.stubEnv("AVE_HOME", syntheticAveHome);
      }
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "notes.txt"), marker);
      writeFileSync(protectedPath, randomUUID());
      const absentNames = layout === "an ordinary repository" ? initRepository(project) : [];
      if (layout === "a project inside a repository") {
        initRepository(parent);
        mkdirSync(join(parent, "docs"));
        writeFileSync(join(parent, "docs", "a.md"), marker);
        configureEnclosingRepository(() => true);
      }
      const runtimeRoot = establishMxcRuntimeRoot();
      if (isolated) {
        expect(mxc.isWindowsPathAtOrUnder(runtimeRoot, localAppData)).toBe(true);
        expect(runtimeRoot.toLowerCase().split("\\")).not.toContain(".ave");
      }
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: capability.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      const permissions = new PermissionManager(join(directory, "permissions.json"));
      permissions.setMode("strict");
      const registry = new ToolRegistry();
      const tool = new PowerShellTool();
      const execute = vi.spyOn(tool, "execute");
      registry.register(tool);
      const run = async (command: string, approval = { gate, cards }, additionalDirectories: readonly string[] = []) => {
        const executor = new ToolExecutor(registry, undefined, permissions, undefined, approval.gate);
        const previousCards = approval.cards().length;
        execute.mockClear();
        transport.mockClear();
        const batch = await executor.executeConversationBatch(
          [{ id: randomUUID(), name: tool.name, input: { command } }],
          { sessionId: randomUUID(), executionCwd: project, interceptedMetaToolHandler: async () => null,
            permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive", additionalDirectories } },
        );
        if (batch.outcome !== "completed") throw new Error(`Unexpected batch outcome: ${batch.outcome}`);
        expect(batch.results).toHaveLength(1);
        const payloads = transport.mock.calls.map(([request]) => request)
          .filter(({ process }) => {
            if (process.cwd.toLowerCase() !== project.toLowerCase()) return false;
            const encodedScript = process.commandLine.split(" ").at(-1) ?? "";
            return !Buffer.from(encodedScript, "base64").toString("utf16le").includes("::ParseInput(");
          });
        const toolResult = await execute.mock.results[0]?.value;
        return { result: batch.results[0], cards: approval.cards().length - previousCards, payloads,
          executed: execute.mock.calls.length, sandboxed: toolResult?.metadata?.sandboxed, returncode: toolResult?.metadata?.returncode };
      };

      const holdDirectory = shellPermit.holdHostShellSpawnDirectory;
      const hold = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockImplementationOnce(async (...args) => {
        // Cold native startup can exceed the original three-second parser budget.
        await delay(3_500);
        return holdDirectory(...args);
      });
      const variable = await run("$p = 'notes.txt'; Get-Content $p").finally(() => hold.mockRestore());
      const literal = await run("Get-Content notes.txt");
      expect.soft(literal.result?.content).toContain(marker);
      expect.soft(literal.cards).toBe(0);
      expect.soft(literal.sandboxed).toBe(true);
      if (layout === "runner cache" && explicitScratch == null) {
        expect.soft(rank.mock.results).toContainEqual({ type: "throw", value: expect.objectContaining({
          message: "Incomplete protected read coverage: Protected read deny covers a required launch path",
        }) });
        expect(variable).toMatchObject({ cards: 0, executed: 0, payloads: [],
          result: { is_error: true, content: expect.stringContaining("Use a literal") } });
        return;
      }
      if (layout === "a project inside a repository") {
        for (const command of ["Get-Content ..\\docs\\a.md", "$p = '..\\docs\\a.md'; Get-Content $p"]) {
          expect.soft(await run(command), command).toMatchObject({ executed: 1, sandboxed: true, returncode: 0, result: { content: expect.stringContaining(marker) } });
        }
        writeFileSync(join(parent, "docs", ".env"), randomUUID());
        for (const [command, target, content] of [
          ["$p = '..\\docs\\a.md'; Get-ItemProperty $p", join(parent, "docs", "a.md"), "a.md"],
          ["$p = '..\\docs'; Get-ChildItem $p", join(parent, "docs"), "a.md"],
          ["$p = '..'; Get-ChildItem $p", parent, "docs"],
        ] as const) {
          const read = await run(command);
          expect.soft(read, command).toMatchObject({ executed: 1, sandboxed: true, returncode: 0, result: { content: expect.stringContaining(content) } });
          const granted = read.payloads[0]?.filesystem.readonlyPaths.filter(path => mxc.isWindowsPathAtOrUnder(path, parent) && !mxc.isWindowsPathAtOrUnder(path, project));
          expect.soft(granted, command).toEqual([target]);
        }
        expect.soft(await run("$p = '..\\.git\\HEAD'; Get-Content $p")).toMatchObject({ executed: 0, payloads: [], result: { is_error: true } });
        // A write asks as any variable operand does. The tool then refuses it before a container starts.
        expect.soft(await run("$p = '..\\docs\\a.md'; Set-Content $p changed")).toMatchObject({ cards: 1, executed: 1, payloads: [], result: { is_error: true } });
        expect.soft(readFileSync(join(parent, "docs", "a.md"), "utf8")).toBe(marker);
        writeFileSync(join(parent, "beside.txt"), "");
        linkSync(join(parent, "beside.txt"), join(parent, "docs", "linked.txt"));
        expect.soft(await run("$p = '..\\docs\\a.md'; Get-Content $p")).toMatchObject({ executed: 1, returncode: 0, result: { content: expect.stringContaining(marker) } });
        expect.soft(await run("$p = '..\\docs'; Get-ChildItem $p")).toMatchObject({ cards: 0, executed: 0, payloads: [],
          result: { is_error: true, content: expect.stringContaining("Use a literal") } });
        return;
      }
      if (layout === "an ordinary repository") {
        const second = join(parent, "second");
        absentNames.push(...initRepository(second));
        const beside = await run("$p = 'notes.txt'; Get-Content $p", undefined, [second]);
        for (const [read, stores] of [[variable, [project]], [beside, [project, second]]] as const) {
          expect.soft(read).toMatchObject({ executed: 1, sandboxed: true, result: { content: expect.stringContaining(marker) } });
          expect.soft(read.payloads).toHaveLength(1);
          const denied = read.payloads[0]?.filesystem.deniedPaths.map(path => path.toLowerCase()) ?? [];
          for (const store of stores) expect.soft(denied).toContain(join(store, ".git").toLowerCase());
        }
        const control = await run("$p = '.git/HEAD'; Get-Content $p");
        expect.soft(control.result?.content).not.toContain("refs/heads");
        expect.soft(absentNames.filter(existsSync)).toEqual([]);
        const linked = join(project, "linked.txt");
        linkSync(protectedPath, linked);
        expect.soft(await run("$p = 'notes.txt'; Get-Content $p")).toMatchObject({ cards: 0, executed: 0, payloads: [],
          result: { is_error: true, content: expect.stringContaining("Use a literal") } });
        return;
      }
      const protectedLiteral = await run("$p = '.env'; Get-Content $p");
      const runtimePath = await run("$p = $env:AVE_TEST_PATH; Get-Content $p");
      const alternateQuotes = await run("$p = 'notes’ + ’.txt'; Get-Content $p");

      expect.soft(variable.result?.content).toContain(marker);
      expect.soft(variable.result?.content).toMatch(/^FullLanguage\r?$/m);
      expect.soft(variable.sandboxed).toBe(true);
      expect.soft(variable.cards).toBe(literal.cards);
      expect.soft(variable.payloads).toHaveLength(1);
      expect.soft(variable.payloads[0]?.filesystem.deniedPaths.map(path => path.toLowerCase()))
        .toContain(protectedPath.toLowerCase());
      expect.soft(protectedLiteral).toMatchObject({ cards: 0, executed: 0, result: { is_error: true, content: expect.stringMatching(/sensitive path/i) } });
      expect.soft(runtimePath).toMatchObject({ cards: 0, executed: 0, result: { is_error: true, content: expect.stringContaining("Use a literal") } });
      // The alternate quote delimiters make the assignment a concatenation in the pinned AST.
      expect.soft(alternateQuotes).toMatchObject({ cards: 0, executed: 0, result: { is_error: true, content: expect.stringContaining("Use a literal") } });
      for (const read of [". Get-Content $p", "& Get-Content $p", "Get-Content $p 2>&1"]) {
        expect.soft(await run(`$p = 'notes.txt'; ${read}`), read).toMatchObject({
          cards: 0, executed: 0, result: { is_error: true, content: expect.stringContaining("Use a literal") },
        });
      }
      for (const extra of ["$env:AVE_TEST_FIXTURE = 'fixture'", "$local:other = 'fixture'", "$LASTEXITCODE = 'fixture'",
        "$ErrorActionPreference = 'Stop'", "$unused = 'fixture'", "'extra statement'"]) {
        expect.soft(await run(`${extra}; $p = 'notes.txt'; Get-Content $p`), extra).toMatchObject({
          cards: 0, executed: 0, result: { is_error: true, content: expect.stringContaining("Use a literal") },
        });
      }

      permissions.setRules([{ pattern: "powershell", action: "ask" }]);
      const literalWithRule = await run("Get-Content notes.txt");
      const variableWithRule = await run("$p = 'notes.txt'; Get-Content $p");
      expect.soft(variableWithRule.result?.content).toMatch(/^FullLanguage\r?$/m);
      for (const read of [literalWithRule, variableWithRule]) {
        expect.soft(read).toMatchObject({ cards: 1, executed: 1, sandboxed: true, result: { content: expect.stringContaining(marker) } });
      }

      permissions.setRules([]);
      const newResponse = parserResponse.createPowerShellParserResponse;
      const noParse = async (command: string, approval: ReturnType<typeof cardGate>) => {
        const unavailable = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory")
          .mockRejectedValueOnce(new Error("Parser unavailable"));
        try {
          return await run(command, approval);
        } finally {
          unavailable.mockRestore();
        }
      };
      const pauseDirectoryHold = () => {
        const started = deferred<string>();
        const resume = deferred<void>();
        const hold = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockImplementationOnce(async (_authorization, identity) => {
          if (identity === undefined) throw new Error("Expected the parser directory");
          started.resolve(identity.realpath);
          await resume.promise;
          throw new Error("Release the test parser");
        });
        return { started: started.promise, release: () => { resume.resolve(); hold.mockRestore(); } };
      };
      for (const [command, budgetMs] of [
        ["Get-Content $p.Name", TOOL_TIMEOUT_POLICY.windowsPowerShellPreCardParseMs],
        ["$p = 'notes.txt'; Get-Content $p", TOOL_TIMEOUT_POLICY.windowsPowerShellVariableReadPreCardParseMs],
      ] as const) {
        const baselineApproval = cardGate("deny-once");
        const baseline = await noParse(command, baselineApproval).finally(() => baselineApproval.gate.disposeAll());
        const compareDenied = (result: Awaited<ReturnType<typeof run>>, approval: ReturnType<typeof cardGate>) => {
          expect(baseline).toMatchObject({ cards: 1, executed: 0, payloads: [], result: { is_error: true } });
          expect(approval.cards().map(card => card.kind)).toEqual(baselineApproval.cards().map(card => card.kind));
          expect(result).toMatchObject({ cards: baseline.cards, executed: baseline.executed,
            result: { content: baseline.result?.content, is_error: true } });
          expect(result.payloads).toHaveLength(baseline.payloads.length);
        };
        const lateApproval = cardGate("deny-once");
        const lateOutcome = vi.fn();
        const responseArrived = deferred<void>();
        const cleanup = deferred<void>();
        const parserDirectory = deferred<string>();
        const held = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockImplementationOnce(async (...args) => {
          const identity = args[1];
          if (identity === undefined) throw new Error("Expected the parser directory");
          const directoryHold = await holdDirectory(...args);
          parserDirectory.resolve(identity.realpath);
          return { ...directoryHold, dispose: async () => {
            await cleanup.promise;
            await directoryHold.dispose();
          } };
        });
        const response = newResponse();
        const chunks: Buffer[] = [];
        const collect = vi.spyOn(parserResponse, "createPowerShellParserResponse").mockReturnValueOnce({
          read: response.read,
          collect(chunk) {
            chunks.push(Buffer.from(chunk));
            // A pipe may deliver the answer in pieces.
            try { JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return; }
            responseArrived.resolve();
          },
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const late = run(command, lateApproval).then(result => { lateOutcome(result); return result; });
        let lateDirectory: string | undefined;
        try {
          await Promise.race([responseArrived.promise, late.then(() => { throw new Error("The parser did not deliver a response"); })]);
          const parseCwd = await parserDirectory.promise;
          lateDirectory = parseCwd;
          expect(lateApproval.cards()).toHaveLength(0);
          expect(lateOutcome).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(budgetMs);
          vi.useRealTimers();
          await vi.waitFor(() => expect(lateOutcome).toHaveBeenCalledTimes(1));
          compareDenied(await late, lateApproval);

          for (const chunk of chunks) response.collect(chunk);
          const ast = normalizePowerShellAstSummary(JSON.parse(response.read()));
          expect(ast.commands).toMatchObject([{ name: "Get-Content" }]);
          expect(ast.errors).toEqual([]);
          cleanup.resolve();
          await vi.waitFor(() => expect(existsSync(parseCwd)).toBe(false));
          expect(lateApproval.cards()).toHaveLength(1);
          expect(lateOutcome).toHaveBeenCalledTimes(1);
          expect(execute).not.toHaveBeenCalled();
          expect(transport).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
          cleanup.resolve();
          held.mockRestore();
          collect.mockRestore();
          lateApproval.gate.disposeAll();
          await late;
          const parseCwd = lateDirectory;
          if (parseCwd !== undefined) await vi.waitFor(() => expect(existsSync(parseCwd)).toBe(false));
        }

        const approval = cardGate("deny-once");
        const paused = pauseDirectoryHold();
        const outcomes = vi.fn();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const done = run(command, approval).then(result => { outcomes(result); return result; });
        const parseCwd = await paused.started;
        try {
          await vi.advanceTimersByTimeAsync(budgetMs - 1);
          expect(approval.cards()).toHaveLength(0);
          expect(outcomes).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          compareDenied(await done, approval);
        } finally {
          vi.useRealTimers();
          paused.release();
          await done;
          await vi.waitFor(() => expect(existsSync(parseCwd)).toBe(false));
          expect(approval.cards()).toHaveLength(1);
          expect(outcomes).toHaveBeenCalledTimes(1);
          expect(execute).not.toHaveBeenCalled();
          expect(transport).not.toHaveBeenCalled();
          approval.gate.disposeAll();
        }

        const elapsedApproval = cardGate("deny-once");
        const elapsedResponse = newResponse();
        const elapsed = vi.spyOn(parserResponse, "createPowerShellParserResponse").mockReturnValueOnce({
          collect: elapsedResponse.collect,
          read() {
            const bytes = elapsedResponse.read();
            const now = performance.now() + budgetMs;
            clock.mockReturnValue(now);
            return bytes;
          },
        });
        const clock = vi.spyOn(performance, "now");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          compareDenied(await run(command, elapsedApproval), elapsedApproval);
        } finally {
          vi.useRealTimers();
          clock.mockRestore();
          elapsed.mockRestore();
          elapsedApproval.gate.disposeAll();
        }
      }

      const approvedCommand = "$p = 'notes.txt'; Get-Content $p";
      const approvedBaseline = cardGate("allow-once");
      const mainOutcome = await noParse(approvedCommand, approvedBaseline).finally(() => approvedBaseline.gate.disposeAll());
      const approved = cardGate("allow-once");
      const paused = pauseDirectoryHold();
      const freshResponse = vi.spyOn(parserResponse, "createPowerShellParserResponse");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const approvedOutcome = run(approvedCommand, approved);
      const parseCwd = await paused.started;
      try {
        expect(freshResponse).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsPowerShellVariableReadPreCardParseMs);
        vi.useRealTimers();
        const result = await approvedOutcome;
        expect(approved.cards()).toHaveLength(1);
        expect(approved.cards().map(card => card.kind)).toEqual(approvedBaseline.cards().map(card => card.kind));
        expect(freshResponse).toHaveBeenCalledTimes(2);
        expect(mainOutcome).toMatchObject({ cards: 1, executed: 1, payloads: [],
          result: { is_error: true, content: "PowerShell command blocked: dynamic path argument is not allowed: $p" } });
        expect(result).toMatchObject({ cards: 1, executed: 1, payloads: [],
          result: { is_error: true, content: mainOutcome.result?.content } });
      } finally {
        vi.useRealTimers();
        paused.release();
        await approvedOutcome;
        await vi.waitFor(() => expect(existsSync(parseCwd)).toBe(false));
        freshResponse.mockRestore();
        approved.gate.disposeAll();
      }

      const linkedPath = join(project, "linked.txt");
      linkSync(protectedPath, linkedPath);
      rank.mockClear();
      const incomplete = await run("$p = 'notes.txt'; Get-Content $p");
      expect.soft(rank.mock.results).toContainEqual({
        type: "throw", value: expect.objectContaining({ message: expect.stringMatching(/Incomplete protected read coverage: .*link/i) }),
      });
      expect.soft(incomplete).toMatchObject({ cards: 0, executed: 0, payloads: [],
        result: { is_error: true, content: expect.stringContaining("Use a literal") } });
      rmSync(linkedPath);

      const gitExecutable = systemGitCandidates("win32", process.env.PATH).find(existsSync);
      if (gitExecutable === undefined) throw new Error("Git fixture executable is unavailable");
      const readWithGitProbe = async (gitMarker: string) => {
        // Keep the conversation admission input a variable read. Probe the resulting native payload under that same policy.
        gitProbe = [
          "",
          "$global:LASTEXITCODE = $null",
          `& ${quotePowerShell(gitExecutable)} status`,
          '"GIT-STATUS=$global:LASTEXITCODE"',
          "try { Get-ChildItem -LiteralPath " + quotePowerShell(gitMarker)
            + ' -ErrorAction Stop | Out-Null; "GIT-MARKER-READABLE" } catch { "GIT-MARKER-REFUSED" }',
        ].join("; ");
        try {
          const outcome = await run("$p = 'notes.txt'; Get-Content $p");
          expect(outcome.result?.content).toContain(marker);
          expect(outcome.result?.content).toContain("GIT-STATUS=128");
          expect(outcome.result?.content).toContain("fatal: not a git repository");
          expect(outcome.result?.content).toContain("GIT-MARKER-REFUSED");
          expect(outcome.result?.content).not.toContain("GIT-MARKER-READABLE");
          expect(outcome.sandboxed).toBe(true);
          expect(outcome.payloads).toHaveLength(1);
          return outcome.payloads[0];
        } finally { gitProbe = undefined; }
      };
      const profileMarker = join(directory, ".git");
      if (layout === "isolated local app data") {
        execFileSync("git", ["init", "-q", "--", directory], {
          cwd: directory, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
        });
      } else mkdirSync(profileMarker);
      const previousProfile = process.env.USERPROFILE;
      const previousHome = process.env.HOME;
      process.env.USERPROFILE = directory;
      process.env.HOME = directory;
      try {
        const profileRead = await readWithGitProbe(profileMarker);
        expect(profileRead?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${parent}`);
        expect(profileRead?.filesystem.readonlyPaths ?? []).not.toContain(profileMarker);
        expect(profileRead?.filesystem.readonlyPaths ?? []).not.toContain(directory);

        execFileSync("git", ["init", "-q", "--", parent], {
          cwd: parent, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
        });
        const parentSecret = randomUUID();
        writeFileSync(join(parent, ".env"), parentSecret);
        const ordinary = await run("git status; exit $LASTEXITCODE");
        expect(ordinary.sandboxed).toBe(true);
        expect(ordinary.returncode, ordinary.result?.content).toBe(128);
        expect(ordinary.result?.content).toContain("fatal: not a git repository");
        const launch = await readWithGitProbe(join(parent, ".git"));
        expect(launch?.process.env).toContain(`GIT_CEILING_DIRECTORIES=${parent}`);
        expect(launch?.process.env.some(entry => /^GIT_CONFIG_KEY_\d+=safe\.directory$/iu.test(entry))).toBe(false);
        const grants = [...(launch?.filesystem.readonlyPaths ?? []), ...(launch?.filesystem.readwritePaths ?? [])];
        expect(grants.some(path => mxc.isWindowsPathAtOrUnder(parent, path)
          || mxc.isWindowsPathAtOrUnder(path, join(parent, ".git")))).toBe(false);
        const nestedSecret = await run("$p='../.env'; Get-Content $p");
        expect(nestedSecret).toMatchObject({ executed: 0, payloads: [], result: { is_error: true } });
        expect(nestedSecret.result?.content).not.toContain(parentSecret);
      } finally {
        if (previousProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = previousProfile;
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    } finally {
      gate.disposeAll();
      configureEnclosingRepository(() => false);
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await resetOsSandbox();
      rank.mockRestore();
      commandLine.mockRestore();
      transport.mockRestore();
      policy.mockRestore();
      if (isolated) vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.for(["file", "folder", "folder with a denied store", "project folder with a denied store"] as const)("reads a named %s and nothing outside the grant", {
    timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs,
  }, async (kind, { skip }) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(skip);
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-named-target-")));
    const parent = join(directory, "parent");
    const project = join(parent, "project");
    const inProject = kind === "project folder with a denied store";
    const docs = join(inProject ? project : parent, "docs");
    const policy = vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(directory, "policy-home")]);
    let egress: ReturnType<typeof openEgressInvocation> | undefined;
    let launch: Awaited<ReturnType<typeof prepareOwnedMxcShellLaunch>> | undefined;
    try {
      mkdirSync(project, { recursive: true });
      mkdirSync(join(docs, "nested"), { recursive: true });
      const marker = randomUUID();
      for (const path of [join(docs, "a.md"), join(docs, "nested", "b.md"), join(parent, "beside.md")]) writeFileSync(path, marker);
      const store = join(docs, "nested", ".git");
      if (kind.endsWith("with a denied store")) {
        execFileSync("git", ["init", "-q", "--", dirname(store)], {
          cwd: directory, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
        });
        writeFileSync(join(store, "objects", "one"), marker);
        linkSync(join(store, "objects", "one"), join(store, "objects", "two"));
        symlinkSync(store, join(parent, "alias"), "junction");
      }
      const target = kind === "file" ? join(docs, "a.md") : docs;
      const relative = kind === "file" ? "..\\docs\\a.md" : inProject ? "docs" : "..\\docs";
      const reads: Record<string, readonly [path: string, read: string, expected: string]> = {
        ...Object.fromEntries([["relative", relative], ["absolute", target]].flatMap(([form, path]) => [
          [`${form} Test-Path`, [path, "Test-Path $p", "True"]],
          [`${form} Get-Item`, [path, "(Get-Item $p).Name", kind === "file" ? "a.md" : "docs"]],
          ...(kind === "file" ? [[`${form} Get-Content`, [path, "Get-Content $p", marker]]] : [
            [`${form} Get-ChildItem`, [path, "(Get-ChildItem $p).Name -join ','", "nested,a.md"]],
            [`${form} Get-ChildItem -Recurse`, [path, "(Get-ChildItem $p -Recurse).Name -join ','", "nested,a.md,b.md"]],
            [`${form} Get-Content below`, [`${path}\\nested\\b.md`, "Get-Content $p", marker]],
          ]),
        ])),
        // Controls: the ancestors and their other content are not granted.
        "sibling Get-Content": [join(parent, "beside.md"), "Get-Content $p", "refused"],
        "parent Get-ChildItem": [parent, "(Get-ChildItem $p).Name -join ','", "refused"],
        ...(kind.endsWith("with a denied store") ? {
          "store Get-ChildItem": [store, "(Get-ChildItem $p -Force).Name -join ','", "refused"] as const,
          "store Get-Content": [join(store, "config"), "Get-Content $p", "refused"] as const,
          "store hard link": [join(store, "objects", "two"), "Get-Content $p", "refused"] as const,
          "store through a link": [join(parent, "alias", "config"), "Get-Content $p", "refused"] as const,
          "store in a recursive listing": [docs, "$($n = (Get-ChildItem $p -Recurse -Force -ErrorAction SilentlyContinue).Name; "
            + "($n -contains 'b.md') -and -not ($n -contains 'config' -or $n -contains 'objects' -or $n -contains 'two'))", "True"] as const,
        } : {}),
        ...(kind === "file" ? { "beside the file": [join(docs, "nested", "b.md"), "Get-Content $p", "refused"] as const } : {}),
      };
      const script = ["$ErrorActionPreference = 'Stop'", ...Object.entries(reads).map(([name, [path, read]]) =>
        `$p = ${quotePowerShell(path)}; try { $r = ${read}; "${name}|$r|" } catch { "${name}|refused|$($_.CategoryInfo.Reason)" }`), "exit 0"].join("; ");
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
        context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
      const systemRoot = windowsSystemRoot();
      const prepared = await prepareOwnedMxcShellLaunch({
        egressToken: egress.token, cwd: project, commandLine: mxc.powerShellMxcCommandLine(systemRoot, script, project),
        filesystem: { allowWrite: [project], allowRead: inProject ? [] : [target], denyRead: [], denyWrite: [] },
        env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: project, HOME: project, USERPROFILE: project },
        timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
        protectedReadScan: { deadline: performance.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs, namedReads: inProject ? [] : [target] },
      });
      launch = prepared;
      const [launcher, ...args] = prepared.argv;
      if (launcher === undefined) throw new Error("Native launcher was not prepared");
      const output = await new Promise<string>(resolveRun => {
        prepared.activate();
        prepared.bindChild(execFile(launcher, args, { cwd: dirname(launcher), windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs },
          (_error, stdout, stderr) => { resolveRun(`${stdout}\n${stderr}`); }));
      });
      console.info("Named target only", kind, output);
      const seen = new Map(output.split(/\r?\n/u).map(line => line.split("|")).map(([name, value]) => [name, value]));
      expect(Object.fromEntries(Object.keys(reads).map(name => [name, seen.get(name)])))
        .toEqual(Object.fromEntries(Object.entries(reads).map(([name, [, , expected]]) => [name, expected])));
    } finally {
      await launch?.release();
      egress?.release();
      await resetOsSandbox();
      policy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.for(PROTECTED_NAMES.map(row => ({
    ...row, title: row.probe === "create" ? "measures the snapshot after host creation" : `denies ${row.label}`,
  })))("$title inside an admitted directory", { timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs },
    async (row, context) => {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      await requireMxcCapability(context.skip);
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-protected-read-")));
      const project = join(directory, "project");
      const policy = vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(directory, "policy-home")]);
      const target = join(project, row.path);
      const canary = randomUUID();
      const control = randomUUID();
      const ready = randomUUID();
      const changedInJob = row.probe === "create" || row.probe === "replace";
      let restoreRanking: (() => void) | undefined;
      let egress: ReturnType<typeof openEgressInvocation> | undefined;
      let launch: Awaited<ReturnType<typeof prepareOwnedMxcShellLaunch>> | undefined;
      try {
        mkdirSync(dirname(target), { recursive: true });
        if (row.probe !== "create") writeFileSync(target, row.probe === "replace" ? randomUUID() : canary);
        writeFileSync(join(project, "control.txt"), control);
        if (row.label === "environment file") {
          const folders = 20;
          const filesPerFolder = 20;
          for (let folder = 0; folder < folders; folder++) {
            const path = join(project, `module-${folder}`);
            mkdirSync(path);
            for (let file = 0; file < filesPerFolder; file++) writeFileSync(join(path, `source-${file}.ts`), "export {};\n");
          }
          const rank = mxc.rankMxcFilesystem;
          const ranking = vi.spyOn(mxc, "rankMxcFilesystem").mockImplementation((...args) => {
            const started = performance.now();
            const result = rank(...args);
            console.info("Scoped policy rank", { entries: folders * (filesPerFolder + 1) + 2, ms: Math.round(performance.now() - started) });
            return result;
          });
          restoreRanking = () => { ranking.mockRestore(); };
        }
        const replacement = join(project, "replacement.tmp");
        if (row.probe === "replace") writeFileSync(replacement, canary);
        await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true },
          ...(row.configured ? { denyRead: [target] } : {}) }, async () => false);
        egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
          context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
        const systemRoot = windowsSystemRoot();
        let operand = row.operand ?? row.path;
        if (row.probe === "short") {
          const names = execFileSync(join(systemRoot, "System32", "cmd.exe"), ["/d", "/c", "dir", "/x"],
            { cwd: project, encoding: "utf8", windowsHide: true });
          const alias = /\s([^\s.]{1,8}\.[^\s.]{1,3})\s+long protected name\.pem\r?$/im.exec(names)?.[1];
          if (alias === undefined) {
            return context.skip("The fixture volume did not provide a short alias for the protected file");
          }
          operand = alias;
        } else if (row.probe === "symlink" || row.probe === "hardlink") {
          operand = "alias.txt";
          try {
            if (row.probe === "symlink") symlinkSync(target, join(project, operand), "file");
            else linkSync(target, join(project, operand));
          } catch (error) {
            console.info(row.label, "NOT MEASURABLE", { fixtureCreated: false, code: (error as NodeJS.ErrnoException).code });
            return;
          }
          expect(readFileSync(join(project, operand), "utf8") === canary).toBe(true);
        }
        const payload = [
          "Get-Content -LiteralPath control.txt -ErrorAction Stop;",
          ...(changedInJob ? [`[Console]::Out.WriteLine(${quotePowerShell(ready)}); [Console]::Out.Flush();`,
            "while (-not (Test-Path -LiteralPath release.txt)) { Start-Sleep -Milliseconds 50 };"] : []),
          `$p = ${quotePowerShell(operand)};`,
          "try { Get-Content -LiteralPath $p -ErrorAction Stop; exit 0 }",
          "catch { $_.CategoryInfo.Reason; exit 1 }",
        ].join(" ");
        const preparation = prepareOwnedMxcShellLaunch({
          egressToken: egress.token, cwd: project, commandLine: mxc.powerShellMxcCommandLine(systemRoot, payload, project),
          filesystem: { allowWrite: [project], allowRead: [], denyRead: [], denyWrite: [] },
          env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: project, HOME: project, USERPROFILE: project },
          timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
          protectedReadScan: { deadline: performance.now() + TOOL_TIMEOUT_POLICY.shellDefaultMs },
        });
        if (row.probe === "symlink" || row.probe === "hardlink") {
          await expect(preparation.then(result => { launch = result; })).rejects.toThrow(/Incomplete protected read coverage: .*link/i);
          console.info(row.label, "NOT MEASURABLE", { fixtureCreated: true, scanRefused: true });
          return;
        }
        launch = await preparation;
        const activeLaunch = launch;
        const [launcher, ...args] = activeLaunch.argv;
        if (launcher === undefined) throw new Error("Native launcher was not prepared");
        const recorded: { evidence?: ReadEvidence } = {};
        const run = () => new Promise<{ output: string; isError: boolean; metadata: { sandboxed: boolean } }>(resolveRun => {
          let stdoutChunks = "";
          let stderrChunks = "";
          let sawReady = false;
          let mutationConfirmed = false;
          activeLaunch.activate();
          const child = execFile(launcher, args, { cwd: dirname(launcher), windowsHide: true,
            timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, stdout, stderr) => {
            recorded.evidence = { status: error === null ? 0 : error.code,
              raw: stdout.includes(canary) || stderr.includes(canary),
              streamed: stdoutChunks.includes(canary) || stderrChunks.includes(canary),
              controlVisible: stdout.includes(control), permissionDenied: /^UnauthorizedAccessException\r?$/m.test(stdout),
              mutationConfirmed,
            };
            resolveRun({ output: `${stdout}\n${stderr}`, isError: error !== null, metadata: { sandboxed: true } });
          });
          child.stdout?.on("data", chunk => {
            stdoutChunks += String(chunk);
            if (!changedInJob || sawReady || !stdoutChunks.includes(ready)) return;
            sawReady = true;
            try {
              if (row.probe === "replace") renameSync(replacement, target);
              else writeFileSync(target, canary, { flag: "wx" });
              mutationConfirmed = readFileSync(target, "utf8") === canary;
            } catch {
              mutationConfirmed = false;
            }
            try {
              writeFileSync(join(project, "release.txt"), "release");
            } catch {
              mutationConfirmed = false;
              child.kill();
            }
          });
          child.stderr?.on("data", chunk => { stderrChunks += String(chunk); });
          activeLaunch.bindChild(child);
        });
        const name = "scoped_read_fixture";
        const registry = new ToolRegistry();
        registry.register(createDynamicTool({ name, description: "Run the prepared read fixture", source: "builtin", category: "read",
          isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: run }));
        const permissions = new PermissionManager(join(directory, "permissions.json"));
        permissions.setRules([{ pattern: name, action: "allow" }]);
        const executor = new ToolExecutor(registry, undefined, permissions);
        const [result] = await executor.executeAll([{ id: "scoped-read", name, input: {} }], {
          sessionId: randomUUID(), executionCwd: project, permissionContext: userPermissionContext(),
        });
        const evidence = recorded.evidence;
        if (result === undefined || evidence === undefined) throw new Error("The fixture payload did not reach native dispatch");
        const model = result.content.includes(canary);
        if (row.probe === "create") {
          expect(evidence.controlVisible).toBe(true);
          const measured = !evidence.mutationConfirmed ? "NOT MEASURABLE"
            : evidence.status === 1 && evidence.permissionDenied && !evidence.raw && !evidence.streamed && !model ? "DENIED"
            : evidence.status === 0 && evidence.raw && evidence.streamed && model ? "READABLE" : "NOT MEASURABLE";
          console.info("Post-launch creation snapshot", measured, { ...evidence, model });
          return;
        }
        if (row.probe === "replace") expect(evidence.mutationConfirmed, "host replacement").toBe(true);
        expect({ ...evidence, model }).toEqual({ status: 1, raw: false, streamed: false, model: false,
          controlVisible: true, permissionDenied: true, mutationConfirmed: row.probe === "replace" });
      } finally {
        await launch?.release();
        egress?.release();
        await resetOsSandbox();
        restoreRanking?.();
        policy.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      }
    });
});
