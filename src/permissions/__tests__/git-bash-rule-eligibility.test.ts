import { testSurface } from "../../__tests__/support/approval-surface.js";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestBoundShellCard } from "../../__tests__/support/host-shell-approval.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ApprovalGate, type ApprovalRequest } from "../approval-gate.js";
import { buildPermissionEvaluationContext } from "../evaluation-context.js";
import { buildHostShellExecutionPermitBinding } from "../host-shell-execution-permit.js";
import { isGitBashBuiltinCommand, resolveGitBashExecutable } from "../rules/git-bash-executable.js";

withSourceHostResources();

// The Windows Git Bash host card (owner G1): exact and token-prefix project rules for a command Ave can prove, bound to its executable's NTFS identity.
const GIT_BASH_PLAN = buildIssuedHostShellExecutionPlan({
  platform: "win32", requestedSandbox: true, shellSubstrate: "mxc", homePrivacyVerified: true,
  activeCapability: { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture", confines: { filesystem: true, process: true, network: true } },
  bashInterpreter: { cmd: "C:/Shell/bin/bash.exe", shellArgs: (script) => ["-c", script], windowsFlavor: "msys" },
});

let root: string;
let project: string;
let bin: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "git-bash-rule-")));
  project = join(root, "project");
  bin = join(root, "bin");
  mkdirSync(project);
  mkdirSync(bin);
  for (const program of ["sort.exe", "git.exe"]) writeFileSync(join(bin, program), "fixture");
  vi.stubEnv("AVE_HOME", join(root, "profile"));
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

async function gitBashCard(command: string, environment: Record<string, string>) {
  const id = `git-bash-${command.replace(/\W+/g, "-")}`;
  const send = vi.fn<(channel: string, payload: unknown) => void>();
  const contents = { isDestroyed: () => false, send };
  const gate = new ApprovalGate(testSurface(contents));
  const binding = buildHostShellExecutionPermitBinding({
    plan: GIT_BASH_PLAN, toolName: "bash", toolUseId: id, rawInput: { command }, executionCwd: project, extraAllowedDirectories: [],
  });
  const controller = new AbortController();
  const pending = requestBoundShellCard(gate, {
    id, category: "tool", kind: "tool", toolName: "bash", toolCategory: "shell", source: "builtin",
    args: { command }, reason: "Shell approval", createdAt: Date.now(), sessionId: "git-bash-session",
    allowedChoices: ["allow-once", "deny-once"], forceExplicit: true, hostShellExecutionPermitBinding: binding,
    gitBashRuleEnvironment: environment, abortSignal: controller.signal,
    evaluationContext: buildPermissionEvaluationContext({ policyMode: "default", headless: false,
      source: "builtin", category: "shell", trustOrigin: "llm-tool-arg", executionCwd: project,
      allowedDirectories: [project], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [] }),
  }, project);
  try {
    expect(gate.hasConversationInputHold(testSurface(contents), sessionId => sessionId === "git-bash-session")).toBe(true);
    return (send.mock.calls.find(call => call[0] === "ave:approval:request")?.[1] as ApprovalRequest | undefined)?.shellRule;
  } finally { controller.abort(); gate.disposeAll(); await pending.catch(() => undefined); }
}

describe.skipIf(process.platform !== "win32")("Git Bash host rule eligibility on NTFS", () => {
  it("offers exact and prefix saves for a proven command whose executable identity is verified", async () => {
    expect(resolveGitBashExecutable({ command: "sort -r", cwd: project, projectRoot: project, environment: { PATH: bin }, allowedDirectories: [project] })?.executable)
      .toMatchObject({ identity: expect.stringMatching(/^file:\d+:\d+$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await gitBashCard("sort -r", { PATH: bin })).toMatchObject({
      exactRule: "GitBash(sort -r)", gitBashPrefixRule: "GitBashPrefix(sort -r)", persistentAllowed: true,
    });
  });

  it("names the missing static proof, not the executable identity, when git has no rule", async () => {
    // git.exe on the same NTFS fixture passes the identity proof; Ave has no argument grammar for git, so the command itself is unproven.
    expect(resolveGitBashExecutable({ command: "git log -3", cwd: project, projectRoot: project, environment: { PATH: bin }, allowedDirectories: [project] }))
      .toBeDefined();
    expect(await gitBashCard("git log -3", { PATH: bin })).toMatchObject({
      exactRule: null, gitBashPrefixRule: null, persistentAllowed: false, exactRuleUnavailable: "runtime-evaluation",
    });
  });

  it("names the executable identity when a proven command's program cannot be verified", async () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    expect(await gitBashCard("sort -r", { PATH: empty })).toMatchObject({
      exactRule: null, gitBashPrefixRule: null, persistentAllowed: false, exactRuleUnavailable: "executable-unverified",
    });
  });

  it.for(["exec sort -r", "command sort -r", "builtin echo x", "eval sort", "source ./run.sh", ". ./run.sh",
    "jobs -x sort -r", "mapfile -C ./cb.sh -c 1 lines", "readarray -C ./cb.sh -c 1 lines", "compgen -C ./gen.sh x",
    "complete -C ./gen.sh git", "bind -x '\"\\C-t\": ./run.sh'"])(
    "does not call %s a builtin that starts no program, while pwd and echo are", async (command) => {
      expect(isGitBashBuiltinCommand(command)).toBe(false);
      expect(resolveGitBashExecutable({ command, cwd: project, projectRoot: project, environment: { PATH: bin }, allowedDirectories: [project] })).toBeUndefined();
      expect((await gitBashCard(command, { PATH: bin }))?.exactRuleUnavailable).not.toBe("shell-builtin");
      expect(isGitBashBuiltinCommand("pwd") && isGitBashBuiltinCommand("echo x")).toBe(true);
    });

  it("names the shell builtin, not the executable identity, for a command that starts no program", async () => {
    expect(await gitBashCard("pwd", { PATH: bin })).toMatchObject({
      exactRule: null, gitBashPrefixRule: null, persistentAllowed: false, exactRuleUnavailable: "shell-builtin",
    });
  });
});
