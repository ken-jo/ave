import { testSurface } from "../../__tests__/support/approval-surface.js";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setEnvironmentData } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { captureFixtureAncestorStats, FIXTURE_ANCESTOR_STATS_KEY } from "../../__tests__/support/fixture-ancestor-stat-snapshot.js";
import { partialWindowsSandbox } from "../../__tests__/support/host-shell-sandbox-fixtures.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, windowsSubstrateFor } from "../../boot/steps/windows-sandbox-plan.js";
import { permissionLogDigestId } from "../../lib/permission-log.js";
import { __resetShellResolverCache, getCachedBashInterpreter, prepareWindowsBashAtBoot } from "../../lib/shell-resolver.js";
import { configureHostResources } from "../../main/host-resources.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { makePlatformBridgeAuthority } from "../../permissions/__tests__/test-helpers.js";
import * as shellPermit from "../../permissions/host-shell-execution-permit.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { bindStageWorkspace, unbindStageWorkspace } from "../../permissions/stage-workspace-binding.js";
import { disposeGitRepositoryInspectionWorker, lastGitRepositoryInspectionRefusal } from "../../permissions/rules/git-repository-inspection-client.js";
import {
  disposeWindowsInstallationProofs,
  lastWindowsInstallationProofRefusal,
  windowsInstallationProofState,
} from "../../permissions/rules/windows-installation-proof-client.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  __resetWindowsSandboxSubstrateForTest,
  setWindowsSandboxSubstrate,
} from "../../permissions/sandbox-capability.js";
import { buildMainBoundaryBundle, childBundleDir } from "../../plugins/isolation/__tests__/child-entry-bundle.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { WINDOWS_VERIFIED_BASH_INSTALLATIONS, WINDOWS_VERIFIED_GIT_INSTALLATIONS } from "../../shared/host-git-executable.js";
import { setWindowsDriveTypeForTest } from "../../shared/windows-drive-type.js";
import { readWindowsDacls } from "../../shared/windows-path-facts.js";
import { runRootOf } from "../../work-board/workflow/workspace-layout.js";
import { ToolExecutor, type ToolPermissionContext } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { BashTool, PowerShellTool } from "../shell-tools.js";
import { userPermissionContext } from "./tool-context-fixture.js";

const paths = vi.hoisted(() => ({ mainDir: "" }));
vi.mock("../../main/main-paths.js", async (original) => ({
  ...await original<typeof import("../../main/main-paths.js")>(),
  get mainDir() { return paths.mainDir; },
}));

const git = WINDOWS_VERIFIED_GIT_INSTALLATIONS.find(({ executable }) => existsSync(executable));
const bash = WINDOWS_VERIFIED_BASH_INSTALLATIONS.find(({ executable }) => existsSync(executable));
const SESSION_ID = "verified-git-composition";

it.runIf(process.platform === "win32" && git !== undefined && bash !== undefined)(
  "asks cold, then executes verified Git reads from a lowercase-drive project after both proofs settle",
  { timeout: 600_000 },
  async ({ skip }) => {
    if (!git || !bash) throw new Error("Missing installed images");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "windows-verified-git-")));
    mkdirSync(childBundleDir(""), { recursive: true });
    const workerDir = mkdtempSync(childBundleDir("verified-git-composition-"));
    try {
      setEnvironmentData(FIXTURE_ANCESTOR_STATS_KEY, captureFixtureAncestorStats(root, lstatSync));
      await buildMainBoundaryBundle({
        entryPoints: {
          "windows-installation-proof-worker": "src/permissions/rules/windows-installation-proof-worker-main.ts",
          "git-repository-inspection-worker": "src/permissions/rules/git-repository-inspection-worker-main.ts",
          "git-inspection-fixture-worker": "src/__tests__/support/git-inspection-fixture-worker.ts",
        },
        outdir: workerDir,
        splitting: true,
      });
      writeFileSync(join(workerDir, "windows-installation-proof-worker.js"), 'import "./windows-installation-proof-worker.mjs";\n');
      writeFileSync(join(workerDir, "git-repository-inspection-worker.js"), 'import "./git-inspection-fixture-worker.mjs";\n');
      paths.mainDir = workerDir;
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      await prepareWindowsBashAtBoot();
      expect(getCachedBashInterpreter()?.windowsFlavor, "boot selected Git Bash").toBe("msys");
      partialWindowsSandbox();
      setWindowsSandboxSubstrate(windowsSubstrateFor({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: null }, "proxy-only"), mxcShellCapability());
      const home = join(root, "alice");
      const aveHome = join(home, ".ave");
      mkdirSync(aveHome, { recursive: true });
      vi.stubEnv("AVE_HOME", aveHome);
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: aveHome, sid: "S-1-5-21-1" });
      const project = join(root, "project");
      const stage = join(runRootOf(aveHome, project.toLowerCase(), 1, SESSION_ID), "stage");
      const approvedProject = project.replace(/^[A-Z](?=:)/u, letter => letter.toLowerCase());
      mkdirSync(project);
      const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
      const fixtureGit = (...args: string[]) => {
        const result = spawnSync(git.executable, args, {
          cwd: project, encoding: "utf8",
          env: { ...gitEnvironment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: home },
        });
        expect(result.status, result.stderr || result.error?.message).toBe(0);
        return result.stdout;
      };
      fixtureGit("init", "-q", "-b", "main", "--template=");
      for (const content of ["first", "second"]) {
        writeFileSync(join(project, "a.txt"), `${content}\n`);
        fixtureGit("add", "a.txt");
        fixtureGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", content);
      }
      const index = readFileSync(join(project, ".git", "index"));
      const head = fixtureGit("rev-parse", "HEAD");
      const firstCommit = fixtureGit("rev-parse", "HEAD~1").trim();
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      registry.register(new PowerShellTool());
      const manager = new PermissionManager(join(root, "permissions.json"));
      const check = vi.spyOn(manager, "checkDetailed");
      const cards: ApprovalRequest[] = [];
      const webContents = {
        isDestroyed: () => false,
        send: (channel: string, request: ApprovalRequest) => {
          if (channel !== "ave:approval:request") return;
          cards.push(request);
          gate.resolveFromDesktopRenderer(request.id, {
            requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac,
          }, testSurface(webContents));
        },
      };
      const gate = new ApprovalGate(testSurface(webContents));
      const permissionLog = collectPermissionEvents();
      try {
        const executor = new ToolExecutor(registry, undefined, manager, undefined, gate);
        let nextId = 0;
        const run = async (command: string, options: { name?: "bash" | "powershell"; cwd?: string; workspace?: string; context?: Partial<ToolPermissionContext> } = {}) => {
          const { name = "bash", cwd, workspace = approvedProject, context } = options;
          const [result] = await executor.executeAll([{ id: `git-read-${++nextId}`, name,
            input: { command, ...(cwd === undefined ? {} : { cwd }) } }], {
            sessionId: SESSION_ID, executionCwd: workspace,
            permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", additionalDirectories: [approvedProject, workspace], ...context }),
          });
          return result;
        };
        const cold = await run("git status");
        expect(cold?.is_error, String(cold?.content)).toBe(true);
        expect(cards, String(cold?.content)).toHaveLength(1);
        expect(check.mock.results.some(({ value }) => value?.decision === "ask" && value.reasonCode === "sandbox-unavailable")).toBe(true);
        // The installation proof forbids an elevated caller even when the installation has a trusted owner.
        const elevated = readWindowsDacls([git.executable])[0]?.elevated;
        expect(elevated, "installation proof requires evidence of the native helper's token elevation").toBeTypeOf("boolean");
        const expectedState = elevated ? "refused" : "ready";
        const expectedVerdict = elevated ? { phase: "failure", reasonCode: "installation-refused" } : { phase: "settle" };
        const deadline = Date.now() + 310_000;
        for (const [image, label] of [[git, "Git"], [bash, "Bash"]] as const) {
          let state = windowsInstallationProofState(image);
          while (state?.state === "pending" && Date.now() < deadline) {
            await delay(250);
            state = windowsInstallationProofState(image);
          }
          const candidateId = permissionLogDigestId(JSON.stringify([image.executable, image.roots]));
          const walks = permissionLog.events.filter(event => event.event === "windows_installation_proof");
          const starts = walks.filter(event => event.phase === "start" && event.candidateId === candidateId && event.validationOf === undefined);
          const verdict = walks.find(event => event.phase !== "start" && event.proofRequestId === starts[0]?.proofRequestId);
          const detail = `${label} proof; verdict: ${verdict?.reasonCode ?? verdict?.phase ?? "none"}; transport: ${lastWindowsInstallationProofRefusal() ?? "none"}; elevated: ${elevated}`;
          expect(state?.state, detail).toBe(expectedState);
          expect(starts, detail).toHaveLength(1);
          expect(verdict, detail).toMatchObject(expectedVerdict);
        }
        if (!elevated) {
          for (const [command, output] of [
            ["git status", "On branch main"], ["git log -n 3", "first"],
            ["git show --no-patch HEAD", "second"], [`git diff --name-status ${firstCommit} HEAD`, "M\ta.txt"],
            ["git show HEAD~1", "+first"], ["git diff --stat HEAD~1 HEAD", "1 file changed"],
          ] as const) {
            check.mockClear();
            const result = await run(command);
            expect(check.mock.results.map(({ value }) => [value?.decision, value?.reasonCode]), `${command}: ${String(result?.content)}`)
              .toContainEqual(["allow", "verified-host-read"]);
            expect(result?.is_error, `${command}: ${String(result?.content)}`).toBeUndefined();
            expect(result?.content, command).toContain(output);
          }
          expect(permissionLog.events.filter(event => event.event === "permission_decision" && event.decision === "allow"))
            .toEqual(Array.from({ length: 6 }, () => expect.objectContaining({ sandboxRoute: "host", reasonCode: "verified-host-read" })));

          const linked = join(root, "linked");
          const moved = join(root, "moved-checkout");
          fixtureGit("worktree", "add", "-qb", "linked-branch", linked, "HEAD");
          const assertVerifiedReads = async (branch: string, cwd?: string) => {
            for (const [command, output] of [
              ["git status", `On branch ${branch}`], ["git log -n 3", "first"],
              ["git show --no-patch HEAD", "second"], [`git diff --name-status ${firstCommit} HEAD`, "M\ta.txt"],
            ] as const) {
              check.mockClear();
              const result = await run(command, { cwd, workspace: cwd });
              const proof = `repo=${lastGitRepositoryInspectionRefusal() ?? "ok"} install=${lastWindowsInstallationProofRefusal() ?? "ok"}`;
              expect(check.mock.results.map(({ value }) => [value?.decision, value?.reasonCode]), `${branch} ${command} (${proof}): ${String(result?.content)}`)
                .toContainEqual(["allow", "verified-host-read"]);
              expect(result?.is_error, `${command}: ${String(result?.content)}`).toBeUndefined();
              expect(result?.content, command).toContain(output);
            }
          };
          renameSync(linked, moved);
          await assertVerifiedReads("main");
          renameSync(moved, linked);
          const sibling = join(root, "sibling");
          fixtureGit("worktree", "add", "--quiet", "--detach", sibling, "HEAD");
          renameSync(sibling, moved);
          await assertVerifiedReads("linked-branch", linked);
          renameSync(moved, sibling);
          fixtureGit("worktree", "remove", sibling);
          fixtureGit("worktree", "remove", linked);
          await assertVerifiedReads("main");
          mkdirSync(join(stage, ".."), { recursive: true });
          fixtureGit("worktree", "add", "-qb", "stage-branch", stage, "HEAD");
          bindStageWorkspace(SESSION_ID, stage);
          await assertVerifiedReads("stage-branch", stage);
          expect(permissionLog.events.filter(event => event.event === "permission_decision" && event.decision === "allow"))
            .toEqual(Array.from({ length: 22 }, () => expect.objectContaining({ sandboxRoute: "host", reasonCode: "verified-host-read" })));

          // Both directories are individually approved. Drive the real permit validator and
          // guarded child release, with an ordinary config change after the route has been allowed.
          fixtureGit("worktree", "add", "--quiet", "--detach", linked, "HEAD");
          const config = join(project, ".git", "config");
          const original = readFileSync(config);
          const dispatch = shellPermit.withHostShellExecutionHandoff;
          const repositoryHandoff = vi.fn();
          const validateRepository = vi.fn();
          let changeBeforeValidation = false;
          const handoff = vi.spyOn(shellPermit, "withHostShellExecutionHandoff").mockImplementation(async (authorization, launch, prepare, validateInputs) => {
            if (!validateInputs) return dispatch(authorization, launch, prepare);
            return dispatch(authorization, hold => {
              repositoryHandoff();
              return launch(hold);
            }, prepare, async () => {
              if (changeBeforeValidation) writeFileSync(config, Buffer.concat([original, Buffer.from("\n[branch \"handoff-fixture\"]\n")]));
              const current = await validateInputs();
              validateRepository(current);
              return current;
            });
          });
          try {
            const launch = () => run("git log -n 3", { cwd: linked, workspace: linked });
            const accepted = await launch();
            expect(accepted?.content).toContain("second");
            expect(validateRepository).toHaveBeenCalledExactlyOnceWith(true);
            expect(repositoryHandoff).toHaveBeenCalledTimes(1);
            validateRepository.mockClear();
            repositoryHandoff.mockClear();
            check.mockClear();
            changeBeforeValidation = true;
            const refused = await launch();
            expect(check.mock.results.map(({ value }) => [value?.decision, value?.reasonCode])).toContainEqual(["allow", "verified-host-read"]);
            expect(validateRepository).toHaveBeenCalledExactlyOnceWith(false);
            expect(repositoryHandoff).not.toHaveBeenCalled();
            expect(refused?.is_error).toBe(true);
            expect(refused?.content).toContain("repository metadata changed");
          } finally {
            handoff.mockRestore();
            writeFileSync(config, original);
            fixtureGit("worktree", "remove", linked);
          }
        }
        expect(cards).toHaveLength(1);
        expect(readFileSync(join(project, ".git", "index"))).toEqual(index);
        expect(fixtureGit("rev-parse", "HEAD")).toBe(head);

        const keepsCard = async (command: string, options?: Parameters<typeof run>[1]) => {
          const previousCards = cards.length;
          const result = await run(command, options);
          expect(result?.is_error, command).toBe(true);
          expect(cards, `${command}: ${String(result?.content)}`).toHaveLength(previousCards + 1);
        };
        for (const command of ["git log -3", "git diff", "git diff --cached", "git diff --stat HEAD~1", "git show"]) await keepsCard(command);
        if (!elevated) {
          const stageOptions = { cwd: stage, workspace: stage };
          const dispatchStageRead = shellPermit.withHostShellExecutionHandoff;
          const stageVerifiedLaunch = vi.fn();
          const observeStageLaunch = vi.spyOn(shellPermit, "withHostShellExecutionHandoff").mockImplementation(async (authorization, launch, prepare, validateInputs) =>
            dispatchStageRead(authorization, hold => {
              if (validateInputs) stageVerifiedLaunch();
              return launch(hold);
            }, prepare, validateInputs));
          try {
            const previousCards = cards.length;
            const comparison = await run("git diff --name-status HEAD~1 HEAD", stageOptions);
            expect(comparison?.content).toContain("M\ta.txt");
            expect(cards).toHaveLength(previousCards);
            expect(stageVerifiedLaunch).toHaveBeenCalledTimes(1);

            for (const command of ["git diff --name-status --stat HEAD~1..HEAD", "git diff --name-status HEAD~1...HEAD --numstat"]) {
              const cardCount = cards.length;
              stageVerifiedLaunch.mockClear();
              await run(command, stageOptions);
              expect.soft(cards, command).toHaveLength(cardCount + 1);
              expect.soft(stageVerifiedLaunch, command).not.toHaveBeenCalled();
            }
          } finally {
            observeStageLaunch.mockRestore();
          }

          const container = join(aveHome, "worktrees", "container");
          const outsideStageNamespace = join(aveHome, "other-project");
          fixtureGit("worktree", "add", "--quiet", "--detach", container, "HEAD");
          fixtureGit("worktree", "add", "--quiet", "--detach", outsideStageNamespace, "HEAD");
          await keepsCard("git status", { workspace: container });
          await keepsCard("git status", { workspace: join(aveHome, "worktrees") });
          await keepsCard("git status", { workspace: outsideStageNamespace });
          await keepsCard("git log", { workspace: stage });
          await keepsCard("pwd", { workspace: stage });
          unbindStageWorkspace(SESSION_ID);
          await keepsCard("git status", { workspace: stage });
        }
        await keepsCard("git status", { name: "powershell" });
        await keepsCard("git status", { context: { trustOrigin: "agent-message" } });
        const previousCards = cards.length;
        check.mockClear();
        const remote = await run("git status", { context: {
          approvalSurface: "unavailable",
          remoteControllerAuthority: bindRemoteControllerToSession(makePlatformBridgeAuthority(), SESSION_ID),
        } });
        expect(remote?.is_error).toBe(true);
        expect(check.mock.results.map(({ value }) => [value?.decision, value?.reasonCode]))
          .toContainEqual(["deny", "no-approver"]);
        expect((await run("git status", { context: { headless: true } }))?.is_error).toBe(true);
        expect(cards).toHaveLength(previousCards);
        const otherCwd = join(project, "other");
        mkdirSync(otherCwd);
        await keepsCard("git status", { cwd: otherCwd });
        setWindowsDriveTypeForTest(() => 4);
        try {
          await keepsCard("git status");
        } finally {
          setWindowsDriveTypeForTest();
        }
        disposeWindowsInstallationProofs();
        await keepsCard("git status");
        if (elevated) skip("installation-refused: the native helper confirmed an elevated Windows token for both installation proofs");
      } finally {
        permissionLog.restore();
        gate.disposeAll();
      }
    } finally {
      unbindStageWorkspace(SESSION_ID);
      setEnvironmentData(FIXTURE_ANCESTOR_STATS_KEY, undefined);
      vi.unstubAllEnvs();
      disposeWindowsInstallationProofs();
      disposeGitRepositoryInspectionWorker();
      __resetShellResolverCache();
      _resetAveHomePrivacyForTest();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(root);
      await cleanupTmpDir(workerDir);
    }
  },
);
