import { testSurface } from "../../__tests__/support/approval-surface.js";
import { execFileSync } from "node:child_process";
import { requestBoundShellCard } from "../../__tests__/support/host-shell-approval.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { ApprovalGate, type ApprovalRequest } from "../approval-gate.js";
import { saveApprovalCardRule } from "../approval-rule-save.js";
import { buildPermissionEvaluationContext } from "../evaluation-context.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { isPowerShellStartupPinned } from "../../shared/powershell-startup-policy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withCurrentShellRuleVersion } from "../../shared/shell-rule-version.js";
import { buildShellRuleApproval, shellRuleCoversCommand } from "../rules/shell-rule-approval.js";
import { PermissionManager } from "../permission-manager.js";
import { decidePermission } from "../decision-pipeline.js";
import { buildHostShellExecutionPlan as buildPlan, type HostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { buildIssuedHostShellExecutionPlan as buildHostShellExecutionPlan, reissueHostShellExecutionPlans } from "../../__tests__/support/issued-host-shell-plan.js";
import { __issueHostShellExecutionPlanForTest } from "../sandbox-capability.js";
import { inspectPowerShellCommand, inspectPowerShellPermissionPaths } from "../rules/powershell-exfiltration.js";
import { powerShellMxcCommandLine } from "../mxc-windows.js";

withSourceHostResources();

const CAPABILITY = { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture",
  confines: { filesystem: true, process: true, network: true } } as const;
const MXC_PLAN = buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true,
  shellSubstrate: "mxc", activeCapability: CAPABILITY });
const HOST_PLAN = buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, executionMode: "host", shellSubstrate: "mxc", activeCapability: CAPABILITY });
const WRITES = ["Set-Content -Path x.txt -Value y", "mkdir d", "New-Item -ItemType Directory -Path d"];
const originalPlatform = process.platform;
let root: string;
let project: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "powershell-mxc-startup-")));
  project = join(root, "project");
  mkdirSync(project);
  vi.stubEnv("AVE_HOME", join(project, "profile"));
});
afterEach(async () => { setProcessPlatform(originalPlatform); vi.unstubAllEnvs(); await cleanupTmpDir(root); });

/** A plan is good for the shell route it was issued for, which names the platform. */
function pinPlatform(platform: NodeJS.Platform): void {
  setProcessPlatform(platform);
  reissueHostShellExecutionPlans(MXC_PLAN, HOST_PLAN);
}

function check(command: string, plan?: HostShellExecutionPlan) {
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("strict");
  return manager.checkDetailed("powershell", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
    hostShellExecutionPlan: plan,
    shellExecution: { runsSandboxed: plan?.sandboxed ?? true, environmentSnapshot: {} },
  });
}

describe("confined native shell startup decisions", () => {
  // The classifier reads process.platform; pin it so every host tests the MXC route.
  beforeEach(() => pinPlatform("win32"));

  it("pins the container command argv before its encoded payload", () => {
    const command = "Set-Content -Path x.txt -Value '-NoProfile'";
    const line = powerShellMxcCommandLine("C:\\Windows", command, project);
    const argv = line.match(/^"([^"]+)" (.*)$/)!;
    expect(argv[1]).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    const args = argv[2]!.split(" ");
    expect(args.slice(0, -2)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned"]);
    expect(args.at(-2)).toBe("-EncodedCommand");
    expect(Buffer.from(args.at(-1)!, "base64").toString("utf16le").endsWith(`\n${command}`)).toBe(true);
  });

  it.each(WRITES)("auto-approves an in-project write on the pinned route: %s", command => {
    const result = check(command, MXC_PLAN);
    expect(result).toMatchObject({ decision: "allow", reasonCode: "sandboxed-shell" });
    expect(decidePermission(result.pipelineRequest!).outcome).toBe("sandbox-auto");
    expect(isPowerShellStartupPinned("win32", MXC_PLAN)).toBe(true);
    expect(inspectPowerShellCommand(command, project, undefined, MXC_PLAN).outcome).toBe("static-complete");
    expect(inspectPowerShellPermissionPaths(command, project).unproven).toBe(false);
    expect(result.pipelineRequest?.shell).toMatchObject({ sandboxed: true, unproven: false, destructive: false });
    expect(result.pipelineRequest?.floor).toBeUndefined();
  });

  it.each([
    ["host", buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, executionMode: "host", shellSubstrate: "mxc", activeCapability: CAPABILITY })],
    ["sandbox off", buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: false, shellSubstrate: "mxc", activeCapability: CAPABILITY })],
    ["partial sandbox", buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: { ...CAPABILITY, confines: { filesystem: false, process: false, network: true } } })],
    ["other substrate", buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, shellSubstrate: "os-sandbox", activeCapability: CAPABILITY })],
    ["unknown", undefined],
    ["unissued lookalike", { ...MXC_PLAN }],
  ] as const)("keeps writes unproven on the %s route", (_name, plan) => {
    if (plan !== undefined && _name !== "unissued lookalike") reissueHostShellExecutionPlans(plan);
    expect(isPowerShellStartupPinned("win32", plan)).toBe(false);
    for (const command of WRITES) {
      // A capability that does not contain shells takes the no-confinement ask instead of the ordinary one.
      expect(check(command, plan)).toMatchObject({ decision: "ask", reasonCode: _name === "partial sandbox" ? "sandbox-unavailable" : "shell-approval" });
      expect(inspectPowerShellCommand(command, project, undefined, plan).outcome).toBe("unproven");
    }
  });

  it.each(["Set-Content -Path ../outside.txt -Value y", "New-Item -ItemType Directory -Path ../outside", "Get-Content ../outside.txt"])(
    "gives a parent path the answer of the same place written in full: %s", command => {
      const answer = ({ decision, reasonCode, forceModal }: ReturnType<typeof check>) => ({ decision, reasonCode, forceModal });
      expect(answer(check(command, MXC_PLAN))).toEqual(answer(check(command.replace("..", root), MXC_PLAN)));
    });

  it.each([
    "Remove-Item -Recurse child",
    "Set-Content -Path x.txt -Value y; & $x", "& $x",
    "Set-Content -Path .git/config -Value y", "New-Item -ItemType SymbolicLink -Path d",
    "New-Item -ItemType Directory -Path .git/config",
    "New-Item -ItemType Directory -Path d -Name ../outside",
  ])("retains approval for external, destructive, opaque or protected actions: %s", command => {
    expect(check(command, MXC_PLAN).decision).toBe("ask");
  });

  // A backslash is a separator only on a real Windows host.
  it.runIf(process.platform === "win32")("gives a backslash parent path the answer of the same place written in full", () => {
    expect(check(String.raw`Set-Content -Path ..\outside.txt -Value y`, MXC_PLAN).decision).toBe(check(`Set-Content -Path ${join(root, "outside.txt")} -Value y`, MXC_PLAN).decision);
  });

  it("does not pin a plan issued for another shell route", () => {
    const stale = buildPlan({ platform: "win32", requestedSandbox: true, shellSubstrate: "mxc", activeCapability: CAPABILITY });
    __issueHostShellExecutionPlanForTest(stale, "another shell route");
    expect(isPowerShellStartupPinned("win32", stale)).toBe(false);
    expect(check(WRITES[0], stale)).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
  });

  it.each(["unissued route", "unapproved directory"] as const)("refuses a headless literal read with an %s", scenario => {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    const plan = scenario === "unissued route" ? { ...MXC_PLAN } : MXC_PLAN;
    expect(manager.checkDetailed("powershell", "builtin", "shell", null, {
      headless: true, nativeToolLaunch: true, invocationCwd: project,
      ruleSubject: { kind: "shell", dialect: "powershell", command: "Get-Location", cwd: project },
      approvedRoots: scenario === "unapproved directory" ? [] : [project],
      hostShellExecutionPlan: plan, shellExecution: { runsSandboxed: true },
    })).toMatchObject({ decision: "deny", reasonCode: "no-approver" });
  });

  it("retains approval for application control writes", () => {
    const target = join(project, "profile", "permissions.json").replaceAll("'", "''");
    const result = check(`Set-Content -Path '${target}' -Value y`, MXC_PLAN);
    expect(result.decision).toBe("ask");
    expect(result.pipelineRequest?.floor?.code).toBe("protected-path");
  });
});

const PROVIDER_TARGETS = [String.raw`HKCU:\Software\Foo`, String.raw`HKLM:\Software\Foo`,
  String.raw`Cert:\CurrentUser\My\fixture`, String.raw`WSMan:\localhost\Client`, String.raw`Registry::HKEY_CURRENT_USER\Software\Foo`,
  "Env:fixture", "Function:fixture", "Variable:fixture",
  String.raw`Microsoft.PowerShell.Core\Registry::HKEY_CURRENT_USER\Software\Foo`, String.raw`Microsoft.PowerShell.Security\Certificate::CurrentUser\My\ABC`,
  String.raw`Microsoft.PowerShell.Core\Variable::x`, String.raw`Microsoft.PowerShell.Core\Environment::GITHUB_TOKEN`];
describe("provider targets stay outside filesystem authority", () => {
  it.each(["win32", "darwin"] as const)("asks for provider writes on %s", platform => {
    pinPlatform(platform);
    for (const target of PROVIDER_TARGETS) for (const command of [
      `Remove-Item -Path ${target}`, `Move-Item ${target} ${target}Destination`,
      `New-Item -ItemType Directory -Path ${target}`, `Set-Content -Path ${target} -Value y`,
      `Set-ItemProperty -Path ${target} -Name fixture -Value y`, `Get-Content -Path ${target}`,
    ]) {
      const result = check(command, MXC_PLAN);
      // The isolation has an environment of its own, which a script file reads too.
      if (platform === "win32" && command === "Get-Content -Path Env:fixture") { expect(result.decision, command).toBe("allow"); continue; }
      expect(result, command).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
      expect(result.pipelineRequest?.floor, command).toBeUndefined();
      expect(decidePermission(result.pipelineRequest!).outcome, command).toBe("ask");
      expect(result.pipelineRequest?.shell?.unproven, command).toBe(true);
      expect(inspectPowerShellPermissionPaths(command, project).unproven, command).toBe(true);
    }
  });
});

describe("pinned reusable exact authority", () => {
  it("offers, validates and replays the full-text literal-evaluation rule only on the pinned route", () => {
    pinPlatform("win32");
    const command = "Invoke-Expression 'Get-Date'";
    const pattern = `PowerShell(${command})`;
    const card = buildShellRuleApproval("powershell", command, project, { allow: true, deny: true }, "fixture", undefined, MXC_PLAN);
    expect(card).toMatchObject({ exactRule: pattern, persistentAllowed: true, sessionAllowed: true });
    expect(shellRuleCoversCommand("powershell", pattern, "allow", command, project, undefined, MXC_PLAN)).toBe(true);
    const manager = new PermissionManager(join(root, "saved-permissions.json"));
    manager.setMode("strict");
    manager.setRules([withCurrentShellRuleVersion({ pattern, action: "allow" })]);
    const run = (plan?: HostShellExecutionPlan) => manager.checkDetailed("powershell", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
      hostShellExecutionPlan: plan, shellExecution: { runsSandboxed: true, environmentSnapshot: {} },
    });
    expect(run(MXC_PLAN)).toMatchObject({ decision: "allow", reasonCode: "rule-allow" });
    expect(run()).toMatchObject({ decision: "ask" });
    expect(buildShellRuleApproval("powershell", command, project, { allow: true, deny: true }).exactRule).toBeNull();
    manager.setRules([withCurrentShellRuleVersion({ pattern: "PowerShell(Invoke-Expression *)", action: "allow" })]);
    expect(run(MXC_PLAN).decision).toBe("ask");
  });

  it("names runtime evaluation when a native program has no argument grammar, on the pinned route", () => {
    pinPlatform("win32");
    expect(buildShellRuleApproval("powershell", "git log -3 --oneline", project, { allow: true, deny: true }, "fixture", undefined, MXC_PLAN))
      .toMatchObject({ exactRule: null, persistentAllowed: false, exactRuleUnavailable: "runtime-evaluation" });
    expect(buildShellRuleApproval("powershell", "Get-ChildItem -Path src", project, { allow: true, deny: true }, "fixture", undefined, MXC_PLAN))
      .toMatchObject({ exactRule: "PowerShell(Get-ChildItem -Path src)", persistentAllowed: true });
    // An unpinned startup proves no command, so its card keeps the general reason.
    expect(buildShellRuleApproval("powershell", "git log -3 --oneline", project, { allow: true, deny: true }, "fixture").exactRuleUnavailable).toBeUndefined();
  });
});

it("keeps the plan host-only through the card and saved-rule validation", async () => {
  pinPlatform("win32");
  const command = "Invoke-Expression 'Get-Date'";
  const wc = { isDestroyed: () => false, send: vi.fn<(channel: string, payload: unknown) => void>() };
  const gate = new ApprovalGate(testSurface(wc));
  const controller = new AbortController();
  const pending = requestBoundShellCard(gate, {
    id: "pinned-rule", category: "tool", toolName: "powershell", toolCategory: "shell", source: "builtin",
    args: { command }, reason: "Shell approval", createdAt: Date.now(), sessionId: "pinned-session",
    hostShellExecutionPlan: MXC_PLAN, abortSignal: controller.signal,
    evaluationContext: buildPermissionEvaluationContext({ policyMode: "default", headless: false,
      source: "builtin", category: "shell", trustOrigin: "llm-tool-arg", executionCwd: project,
      allowedDirectories: [project], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [] }),
  }, project);
  try {
    const sent = wc.send.mock.calls.find(call => call[0] === "ave:approval:request")?.[1] as ApprovalRequest;
    expect(sent.shellRule?.exactRule).toBe(`PowerShell(${command})`);
    expect(sent).not.toHaveProperty("hostShellExecutionPlan");
    const snapshot = gate.getRequestSnapshot("pinned-rule")!;
    expect(snapshot.hostShellExecutionPlan).toBe(MXC_PLAN);
    const manager = new PermissionManager(join(root, "card-permissions.json"));
    expect(await saveApprovalCardRule(snapshot, { action: "allow", scope: "session" }, {
      decision: "allow", scope: "session", displayedVerdictAtApproval: snapshot.verdictAtApproval,
    }, manager)).toMatchObject({ ok: true, pattern: `PowerShell(${command})` });
    expect(manager.checkDetailed("powershell", "builtin", "shell", null, {
      sessionId: "pinned-session", ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
      hostShellExecutionPlan: MXC_PLAN, shellExecution: { runsSandboxed: true },
    })).toMatchObject({ decision: "allow", reasonCode: "rule-allow" });
  } finally { controller.abort(); gate.disposeAll(); await pending; }
});

describe("in-project PowerShell pwd and echo (owner decision 2026-12-07)", () => {
  beforeEach(() => pinPlatform("win32"));

  function inProject(command: string, plan: HostShellExecutionPlan | undefined, cwd = project, extra: Record<string, unknown> = {}) {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    return manager.checkDetailed("powershell", "builtin", "shell", null, {
      sessionId: "in-project", approvedRoots: [project], ...extra,
      ruleSubject: { kind: "shell", dialect: "powershell", command, cwd },
      hostShellExecutionPlan: plan, shellExecution: { runsSandboxed: plan?.sandboxed ?? false, environmentSnapshot: {} },
    }).pipelineRequest?.inProjectReadOnly;
  }

  it.each(["pwd", "Get-Location", "PWD", "echo hello world", "Write-Output 'quoted text'", "write-output a.b C:/x"])("marks a literal form on a pinned startup: %s", command => {
    expect(inProject(command, MXC_PLAN)).toBe(true);
  });

  it.each(["pwd -LiteralPath x", "Get-Location -Stack", "echo $HOME", "echo $(whoami)", "echo hi > out.txt", "echo hi | Out-File x",
    "echo -NoEnumerate hi", "echo \"hi\"", "echo @args", "echo `whoami`", "echo a,b", "echo hi; whoami", "& echo hi", ". pwd",
    "Write-Host hi", "echo ‘hi’", "echo —x"])("asks for a lookalike: %s", command => {
    expect(inProject(command, MXC_PLAN)).toBeUndefined();
  });

  it("needs a pinned startup, the project root and an untainted turn", () => {
    expect(inProject("pwd", undefined)).toBeUndefined();
    expect(inProject("pwd", MXC_PLAN, root)).toBeUndefined();
    expect(inProject("pwd", MXC_PLAN, project, { trustOrigin: "agent-message" })).toBeUndefined();
  });
});

describe("repository creation on the contained route", () => {
  beforeEach(() => pinPlatform("win32"));
  // The destination resolves on the host path module, so the parent step is spelled with the host separator.
  const up = `..${sep}`;
  const cases = [
    ["git init", () => `Creates a git repository (.git) at ${project}`],
    ["git clone https://example.test/repository.git target", () => `Clones https://example.test/repository.git into ${join(project, "target")} (creates its .git)`],
    [`git clone https://example.test/repository.git ${up}outside`, () => `Clones https://example.test/repository.git into ${join(root, "outside")} (creates its .git)`],
  ] as const;

  function decide(command: string, plan: HostShellExecutionPlan, extra: Record<string, unknown> = {}) {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    return manager.checkDetailed("powershell", "builtin", "shell", null, {
      ...extra, ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
      hostShellExecutionPlan: plan, shellExecution: { runsSandboxed: plan.sandboxed, environmentSnapshot: {} },
    });
  }

  it.each(cases)("refuses %s before any card and points to the host request", command => {
    const result = decide(command, MXC_PLAN);
    expect(result).toMatchObject({ decision: "deny", reasonCode: "contained-host-required" });
    expect(result.reason).toContain('Resend with executionMode: "host"');
    expect(result.pipelineRequest && decidePermission(result.pipelineRequest).outcome).toBe("deny");
  });

  it.each(cases)("asks once on the host route for %s with a card naming the repository it creates", (command, reason) => {
    const result = decide(command, HOST_PLAN);
    expect(result).toMatchObject({ decision: "ask", reasonCode: "protected-path", reason: reason(), forceModal: true });
    expect(result.pipelineRequest?.floor).toEqual({ code: "protected-path", reason: reason() });
  });

  it.each(cases)("leaves a headless %s to the no-approver refusal on either route", command => {
    for (const plan of [MXC_PLAN, HOST_PLAN]) {
      expect(decide(command, plan, { headless: true })).toMatchObject({ decision: "deny", reasonCode: "no-approver" });
    }
  });

  it.runIf(process.platform === "win32")("denies a clone from a local fixture before any card or destination creation", () => {
    const source = join(root, "source");
    const dest = join(project, "copy");
    mkdirSync(source);
    execFileSync("git", ["init", "-q", "--template="], {
      cwd: source, stdio: "ignore", env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "fixture.gitconfig"),
      },
    });
    expect(existsSync(join(source, ".git"))).toBe(true);
    const command = `git clone '${source.replaceAll("'", "''")}' copy`;
    const result = decide(command, MXC_PLAN);
    expect(result).toMatchObject({ decision: "deny", reasonCode: "contained-host-required" });
    expect(result.pipelineRequest && decidePermission(result.pipelineRequest).outcome).toBe("deny");
    expect(existsSync(dest)).toBe(false);
  });

  const unresolvedOrNested = ["git init $d", "git -C $d init", "cmd /c git init", "powershell -Command 'git init'",
    "Invoke-Expression 'git init'", "bash -c 'git init'", "cmd /c 'git clone https://example.test/repository.git'"];

  it.each(unresolvedOrNested)("refuses %s before any card", command => {
    const result = decide(command, MXC_PLAN);
    expect(result).toMatchObject({ decision: "deny", reasonCode: "contained-host-required" });
    expect(result.pipelineRequest && decidePermission(result.pipelineRequest).outcome).toBe("deny");
  });

  it.each(unresolvedOrNested)("keeps one card on the host route for %s", command => {
    expect(decide(command, HOST_PLAN)).toMatchObject({ decision: "ask", forceModal: true });
  });

  it.each([
    [`git clone --orig o https://example.test/repository.git ${up}x`, "x"],
    [`git clone --dep 1 https://example.test/repository.git ${up}x`, "x"],
    [`git clone -nb main https://example.test/repository.git ${up}x`, "x"],
    [`git clone -nbmain https://example.test/repository.git ${up}x`, "x"],
    [`git clone --branch=main https://example.test/repository.git ${up}x`, "x"],
  ])("names the destination of %s after option prefixes and bundles", (command, name) => {
    const result = decide(command, HOST_PLAN);
    expect(result.reason).toBe(`Clones https://example.test/repository.git into ${join(root, name)} (creates its .git)`);
    expect(result.pipelineRequest?.paths?.map(path => path.lexical)).toContain(join(root, name, ".git"));
  });

  it("checks the control directory of git init --sep", () => {
    const result = decide(`git init --sep ${up}g sub`, HOST_PLAN);
    expect(result.reason).toBe(`Creates a git repository (.git) at ${join(project, "sub")}`);
    expect(result.pipelineRequest?.paths?.map(path => path.lexical)).toContain(join(root, "g", "hooks"));
  });

  it.each(["git clone --re x https://example.test/repository.git y", "git clone --zz https://example.test/repository.git x", "git clone -nZ https://example.test/repository.git x",
    "git init --s ..\\g sub"])("keeps the generic floor for an option it cannot resolve: %s", command => {
    expect(decide(command, HOST_PLAN)).toMatchObject({ decision: "ask", forceModal: true,
      reason: expect.stringMatching(/unresolved/u) });
  });

  it("keeps other contained git commands off the host requirement", () => {
    for (const command of ["git status", "git init --help", "git clone --help"]) {
      expect(decide(command, MXC_PLAN).reasonCode).not.toBe("contained-host-required");
    }
  });
});
