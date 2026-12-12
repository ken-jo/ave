import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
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
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as mxc from "../../permissions/mxc-windows.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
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

  it("applies the contained read decision through the conversation batch", { timeout: 4 * TOOL_TIMEOUT_POLICY.shellDefaultMs }, async ({ skip }) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const capability = await requireMxcCapability(skip);
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-ordinary-variable-")));
    const project = join(directory, "project");
    const protectedPath = join(project, ".env");
    const policy = vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(directory, "policy-home")]);
    const transport = vi.spyOn(mxc, "openMxcRequestTransport");
    const rank = vi.spyOn(mxc, "rankMxcFilesystem");
    const marker = randomUUID();
    const { gate, cards } = cardGate("allow-once");
    try {
      mkdirSync(project);
      writeFileSync(join(project, "notes.txt"), marker);
      writeFileSync(protectedPath, randomUUID());
      establishMxcRuntimeRoot();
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
      const run = async (command: string, approval = { gate, cards }) => {
        const executor = new ToolExecutor(registry, undefined, permissions, undefined, approval.gate);
        const previousCards = approval.cards().length;
        execute.mockClear();
        transport.mockClear();
        const batch = await executor.executeConversationBatch(
          [{ id: randomUUID(), name: tool.name, input: { command } }],
          { sessionId: randomUUID(), executionCwd: project, interceptedMetaToolHandler: async () => null,
            permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive" } },
        );
        if (batch.outcome !== "completed") throw new Error(`Unexpected batch outcome: ${batch.outcome}`);
        const payloads = transport.mock.calls.map(([request]) => request)
          .filter(request => request.process.cwd.toLowerCase() === project.toLowerCase());
        return { result: batch.results[0], cards: approval.cards().length - previousCards, payloads,
          executed: execute.mock.calls.length, sandboxed: (await execute.mock.results[0]?.value)?.metadata?.sandboxed };
      };

      const holdDirectory = shellPermit.holdHostShellSpawnDirectory;
      const hold = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockImplementationOnce(async (...args) => {
        // Cold native startup can exceed the original three-second parser budget.
        await delay(3_500);
        return holdDirectory(...args);
      });
      const variable = await run("$p = 'notes.txt'; Get-Content $p").finally(() => hold.mockRestore());
      const literal = await run("Get-Content notes.txt");
      const protectedLiteral = await run("$p = '.env'; Get-Content $p");
      const runtimePath = await run("$p = $env:AVE_TEST_PATH; Get-Content $p");
      const alternateQuotes = await run("$p = 'notes’ + ’.txt'; Get-Content $p");

      expect.soft(literal.result?.content).toContain(marker);
      expect.soft(literal.cards).toBe(0);
      expect.soft(literal.sandboxed).toBe(true);
      expect.soft(variable.result?.content).toContain(marker);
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
      for (const read of [literalWithRule, variableWithRule]) {
        expect.soft(read).toMatchObject({ cards: 1, executed: 1, sandboxed: true, result: { content: expect.stringContaining(marker) } });
      }

      permissions.setRules([]);
      for (const [command, budgetMs] of [
        ["Get-Content $p", 3_000],
        ["$p = 'notes.txt'; Get-Content $p", 15_000],
      ] as const) {
        const approval = cardGate("deny-once");
        const parserStarted = deferred<string>();
        const releaseParser = deferred<void>();
        const hung = vi.spyOn(shellPermit, "holdHostShellSpawnDirectory").mockImplementationOnce(async (_authorization, identity) => {
          if (identity === undefined) throw new Error("Expected the parser directory");
          parserStarted.resolve(identity.realpath);
          await releaseParser.promise;
          throw new Error("Release the test parser");
        });
        const outcomes = vi.fn();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const done = run(command, approval).then(outcomes);
        const parseCwd = await parserStarted.promise;
        try {
          await vi.advanceTimersByTimeAsync(budgetMs - 1);
          expect(approval.cards()).toHaveLength(0);
          expect(outcomes).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await done;
          expect(outcomes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            cards: 1, executed: 0, result: expect.objectContaining({ is_error: true }),
          }));
          await vi.advanceTimersByTimeAsync(30_000);
          expect(approval.cards()).toHaveLength(1);
          expect(outcomes).toHaveBeenCalledTimes(1);
          expect(execute).not.toHaveBeenCalled();
          expect(transport).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
          releaseParser.resolve();
          await done;
          await vi.waitFor(() => expect(existsSync(parseCwd)).toBe(false));
          hung.mockRestore();
          approval.gate.disposeAll();
        }
      }

      linkSync(protectedPath, join(project, "linked.txt"));
      rank.mockClear();
      const incomplete = await run("$p = 'notes.txt'; Get-Content $p");
      expect.soft(rank.mock.results).toContainEqual({
        type: "throw", value: expect.objectContaining({ message: expect.stringMatching(/Incomplete protected read coverage: .*link/i) }),
      });
      expect.soft(incomplete).toMatchObject({ cards: 0, executed: 0, payloads: [],
        result: { is_error: true, content: expect.stringContaining("Use a literal") } });
    } finally {
      gate.disposeAll();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await resetOsSandbox();
      rank.mockRestore();
      transport.mockRestore();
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
