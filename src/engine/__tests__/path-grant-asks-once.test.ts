import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import * as allowedDirectories from "../../permissions/allowed-directories.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { AuditWriter } from "../../tools/pipeline/audit-writer.js";
import * as pathExtraction from "../../tools/pipeline/path-extraction.js";
import { ToolRegistry } from "../../tools/registry.js";
import { findShellPathPolicyViolation } from "../../tools/shell-path-policy.js";
import { inspectShellPermissionPaths } from "../../permissions/rules/literal-shell-inspection.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import type { ToolExecutionContext } from "../../tools/types.js";
import { ConversationLoop } from "../conversation-loop.js";
import * as powerShellExecutable from "../../shared/powershell-executable.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import type { StreamEvent } from "../llm/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "./support/conversation-loop-fixtures.js";

vi.mock("../../tools/pipeline/path-extraction.js", async (original) => {
  const module = await original<typeof pathExtraction>();
  return { ...module, shellPathPolicyViolation: vi.fn(module.shellPathPolicyViolation) };
});

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

vi.mock("../../permissions/allowed-directories.js", async (original) => {
  const module = await original<typeof allowedDirectories>();
  return { ...module, buildAllowedScope: vi.fn(module.buildAllowedScope), buildRuntimeAllowedDirectories: vi.fn(module.buildRuntimeAllowedDirectories) };
});

// PowerShell asks for folders before it runs only where its startup is pinned.
vi.mock("../../shared/powershell-startup-policy.js", async (original) => ({
  ...await original<typeof import("../../shared/powershell-startup-policy.js")>(), isPowerShellStartupPinned: () => true,
}));

/** More than any case here needs. A call that is still asking then would never stop. */
const ENDLESS = 70;

describe("a path that one shell call was granted", () => {
  let root: string, project: string;
  let grants: { mock: { calls: [{ directory: string; grantLifetime?: string }][] } };
  let stop = () => {};
  const stopEndless = (count: number) => { if (count > ENDLESS) stop(); };
  const cards = answeringRequestAndWait<{ id: string; toolName: string }>(() => {
    stopEndless(cards.mock.calls.length);
    return { choice: "allow-once" as const };
  });
  const judge = vi.mocked(pathExtraction.shellPathPolicyViolation).getMockImplementation();
  const scope = vi.mocked(allowedDirectories.buildAllowedScope).getMockImplementation();
  const runtime = vi.mocked(allowedDirectories.buildRuntimeAllowedDirectories).getMockImplementation();
  beforeEach(async () => {
    if (scope) vi.mocked(allowedDirectories.buildAllowedScope).mockReset().mockImplementation(scope);
    if (runtime) vi.mocked(allowedDirectories.buildRuntimeAllowedDirectories).mockReset().mockImplementation(runtime);
    if (judge) vi.mocked(pathExtraction.shellPathPolicyViolation).mockReset().mockImplementation(judge);
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-path-grant-")));
    project = join(root, "project");
    await mkdir(join(project, ".vscode"), { recursive: true });
    await writeFile(join(project, "x.json"), "{}");
    // The real parser reads each PowerShell command here; a CI runner has no installation that passes the proof.
    if (process.platform === "win32") vi.spyOn(powerShellExecutable, "resolveTrustedPowerShellExecutable").mockReturnValue({
      executable: win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe"), kind: "windows-powershell",
    });
    vi.stubEnv("AVE_HOME", join(root, "state"));
    __resetSessionStoreForTest();
    cards.mockClear();
    const audit = AuditWriter.prototype.auditPermissionGrant;
    const spy = vi.spyOn(AuditWriter.prototype, "auditPermissionGrant");
    spy.mockImplementation(async function (this: AuditWriter, args) { stopEndless(spy.mock.calls.length); return audit.call(this, args); });
    grants = spy;
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await cleanupTmpDir(root); });

  async function run(tool: "bash" | "powershell", command: string, mode: "allow" | "strict", cwd?: string) {
    // An isolated PowerShell on Windows is judged by its own parser, so it runs here as a host shell.
    const plan = process.platform !== "win32" ? { platform: process.platform, requestedSandbox: false, activeCapability: {
          kind: "none" as const, confidence: "verified" as const, platform: process.platform, reason: "inactive",
          confines: { filesystem: false, process: false, network: false } } }
      : tool === "bash" ? { platform: "win32" as const, requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" as const }
        : { platform: "win32" as const, requestedSandbox: false, activeCapability: mxcShellCapability() };
    vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => buildIssuedHostShellExecutionPlan(plan));
    const ran: string[] = [];
    let context: ToolExecutionContext | undefined;
    const shell = tool === "bash" ? new BashTool() : new PowerShellTool();
    vi.spyOn(shell, "execute").mockImplementation(async (input, ctx) => { context = ctx; ran.push((input as { command: string }).command); return { output: "ok", isError: false }; });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(shell);
    const permissionManager = new PermissionManager(join(root, "permissions.json"));
    permissionManager.setMode(mode);
    const script: StreamEvent[][] = [
      [{ type: "tool_call", id: randomUUID(), name: tool, input: { command, ...(cwd === undefined ? {} : { cwd }) } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ];
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait: cards } as never,
    }));
    vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
    Object.assign(loop, { provider: new ScriptedTurnProvider(script) });
    stop = () => loop.abortCurrentTurn();
    const results: string[] = [];
    await withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () =>
      loop.runTurn("run it", { onToolEnd: (_name, result) => { results.push(result); } }, undefined, userKeyboardTurn()));
    return { ran, results: results.join("\n"), cards: cards.mock.calls.length, grants: grants.mock.calls.map(([grant]) => grant), context };
  }
  const outside = (path: string) => ({ kind: "sandbox-boundary" as const, reason: "Sandbox: cannot prove a local sandbox path", candidate: path, path: join(root, path) });

  it.each(["allow", "strict"] as const)("is not asked for again when the grant does not help (%s)", async (mode) => {
    vi.mocked(pathExtraction.shellPathPolicyViolation).mockImplementation(() => outside("elsewhere"));
    const { ran, results, cards, grants } = await run("bash", "tool ../elsewhere", mode);
    expect(ran).toEqual([]);
    expect(results).toContain("elsewhere");
    expect(results).toContain("already allowed for this command");
    expect(cards).toBeLessThanOrEqual(1);
    expect(grants.length).toBeLessThanOrEqual(1);
  });

  it("ends a call that names another path each time", async () => {
    // Every grant resolves all folders again; the count is what matters here.
    vi.mocked(allowedDirectories.buildAllowedScope).mockReturnValue({ directories: [] });
    vi.mocked(allowedDirectories.buildRuntimeAllowedDirectories).mockReturnValue([project]);
    let count = 0;
    vi.mocked(pathExtraction.shellPathPolicyViolation).mockImplementation(() => outside(`elsewhere-${count++}`));
    const { ran, results, grants } = await run("bash", "tool ../elsewhere", "allow");
    expect(ran).toEqual([]);
    expect(results).toContain("too many folders");
    expect(grants.length).toBeLessThan(ENDLESS);
  }, 120_000);

  const shells = process.platform === "win32" ? ["bash", "powershell"] as const : ["bash"] as const;
  const cases = (["allow", "strict"] as const).flatMap((mode) => shells.map((tool) => [mode, tool] as const));

  it.each(cases)("runs a command after the one grant it needs, and without a card in Allow or isolation (%s, %s)", async (mode, tool) => {
    const command = tool === "bash" ? "echo x > ../out.txt" : "Set-Content ../out.txt x";
    const { ran, cards, grants } = await run(tool, command, mode);
    expect(ran).toEqual([command]);
    // On Windows this bash command runs in isolation, which answers for what it writes.
    expect(cards).toBe(mode === "allow" || process.platform === "win32" && tool === "bash" ? 0 : 1);
    expect(grants.length).toBeLessThanOrEqual(1);
  });

  it.each(shells)("lets one Allow call name a filesystem root without granting the root (%s)", async (tool) => {
    const drive = parse(project).root.replaceAll("\\", "/");
    const command = `git -C ${drive} status`;
    const { ran, grants, context } = await run(tool, command, "allow");
    expect(ran).toEqual([command]);
    expect(grants).toEqual([]);
    expect(context?.extraAllowedDirectories.filter((folder) => parse(folder).root === folder)).toEqual([]);
    const decide = (text: string) => findShellPathPolicyViolation(text, project, project, context?.extraAllowedDirectories ?? [], false,
      { dialect: "bash", environment: {}, answeredRoots: context?.answeredRoots })?.kind;
    expect(decide(command)).toBeUndefined();
    expect(decide(`cp x.json ${drive}elsewhere`)).toBe("sandbox-boundary");
    expect(decide(`${command}; cp x.json ${join(root, "state", "config", "ave-secrets.json").replaceAll("\\", "/")}`)).toBe("sensitive-path");
  });

  it.each(shells)("refuses a write to a filesystem root (%s)", async (tool) => {
    const drive = parse(project).root.replaceAll("\\", "/");
    const { ran, grants, context } = await run(tool, `${tool === "bash" ? "cp" : "Copy-Item"} x.json ${drive}`, "allow");
    expect(ran).toEqual([]);
    expect(grants).toEqual([]);
    expect(context).toBeUndefined();
  });

  it.each([
    ["cp x.json /", true], ["mv sub /", true], ["chmod -R 700 /", true], ["cd / && touch .", true],
    ["git -C / status", false], ["cd / && ls", false], ["ls /", false], ["cp x.json /elsewhere/", false],
  ])("reads what a command does to a root from its paths: %s", (command, writes) => {
    // Read by the parser only; none of these is run.
    const drive = parse(project).root.replaceAll("\\", "/");
    const { paths } = inspectShellPermissionPaths(command.replace("/", drive), project);
    expect(allowedDirectories.writesFilesystemRoot(allowedDirectories.localFilesystemRootKey(drive) ?? "", paths)).toBe(writes);
  });

  it.each(cases)("judges the text of npx -c as the command it runs (%s, %s)", async (mode, tool) => {
    const drive = parse(project).root.replaceAll("\\", "/");
    await writeFile(join(project, ".env"), "");
    const outcome = async (command: string) => {
      cards.mockClear();
      const { ran, cards: asked } = await run(tool, command, mode);
      return { runs: ran.length, asked };
    };
    for (const command of ["npx -c 'npm test 2>&1'", "npx -c 'eslint src | head'", "npm exec -c 'eslint src | head'"]) expect((await outcome(command)).runs, command).toBe(1);
    for (const command of [`npx -c 'cp x.json ${drive} | cat'`, `npx --call='cp x.json ${drive} | cat'`]) expect((await outcome(command)).runs, command).toBe(0);
    expect(await outcome("npx -c 'cat .env'")).toEqual(await outcome("cat .env"));
    expect((await outcome(`npx --registry https://registry.npmjs.org -c 'cp x.json ${drive} | cat'`)).runs).toBe(0);
    if (process.platform !== "win32") return;
    // cmd runs the text here: its own verbs and its own `set` form count too.
    expect((await outcome("npx -c 'set NODE_ENV=test&& jest'")).runs).toBe(1);
    await mkdir(join(project, "packages", "app"), { recursive: true });
    if (tool === "bash") expect((await outcome("npx -c 'cd /d packages\\app && jest'")).runs).toBe(1);
    expect((await outcome(`npx -c 'cd /d ${drive.replace("/", "\\")} && copy sub\\x.json .'`)).runs).toBe(0);
    expect((await outcome(`npx -c 'copy x.json ${drive.replace("/", "\\")} | more'`)).runs).toBe(0);
    // A group and `call` hide nothing.
    for (const text of ["call jest", "(jest) 2>&1", ...(tool === "bash" ? ["(cd packages\\app && jest)"] : [])]) expect((await outcome(`npx -c '${text}'`)).runs, text).toBe(1);
    const back = drive.replace("/", "\\");
    for (const text of [`call copy x.json ${back}`, `(cd /d ${back} && copy sub\\x.json .)`]) expect((await outcome(`npx -c '${text}'`)).runs, text).toBe(0);
    if (tool === "powershell") expect((await outcome(`cmd /c 'call copy x.json ${back}'`)).runs).toBe(0);
  }, 120_000);

  it.each(cases)("judges a protected path beside a root as without the root (%s, %s)", async (mode, tool) => {
    const drive = parse(project).root.replaceAll("\\", "/");
    const secret = join(root, "state", "config", "ave-secrets.json").replaceAll("\\", "/");
    const write = tool === "bash" ? `cp x.json ${secret}` : `Copy-Item x.json ${secret}`;
    const alone = await run(tool, write, mode);
    const beside = await run(tool, `git -C ${drive} status; ${write}`, mode);
    expect(alone.ran).toEqual([]);
    expect(beside.ran).toEqual([]);
    expect(beside.grants).toEqual([]);
  });

  it.each(shells)("never records a root that is the working directory of a call (%s)", async (tool) => {
    const { ran, grants } = await run(tool, "git status", "allow", parse(project).root);
    expect(ran).toEqual([]);
    expect(grants).toEqual([]);
  });
});
