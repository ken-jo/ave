import { testSurface } from "../../__tests__/support/approval-surface.js";
import "../../__tests__/support/trusted-powershell.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { BashAstValidator } from "../../main/bash-ast-validator.js";
import { runWithToolExecutionCwd } from "../../tools/execution-context.js";
import { ToolExecutor } from "../../tools/executor.js";
import { ApplyPatchTool, MoveFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { PowerShellTool } from "../../tools/shell-tools.js";
import { ApprovalGate } from "../approval-gate.js";
import { PermissionManager } from "../permission-manager.js";
import { VerdictCache } from "../reviewer/verdict-cache.js";
import { inspectShellPermissionPaths } from "../rules/literal-shell-inspection.js";
import { inspectPowerShellPermissionPaths } from "../rules/powershell-exfiltration.js";
import * as sandboxCapability from "../sandbox-capability.js";
import { judgeTouches } from "../touches.js";
import { __resetSessionStoreForTest, setApprovalConversationRootResolver } from "../user-approval-store.js";

// Before the card, Windows parses the command in a container; these rows need no syntax tree.
vi.mock("../../tools/shell-tools.js", async (original) => ({ ...(await original<object>()), parsePowerShellAstBeforeCard: async () => undefined }));
withSourceHostResources();

let root: string;
let project: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-move-protected-")));
  project = join(root, "project");
  for (const file of ["a.txt", ".env", "config/.env", "config/a.txt", "plain/a.txt", ".git/HEAD", "box/a.txt", "server.pem"]) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), "old\n");
  }
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, join(root, "home"));
  vi.stubEnv("AVE_HOME", join(root, "state"));
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); setApprovalConversationRootResolver(undefined as never); __resetSessionStoreForTest();
  sandboxCapability.__resetActiveSandboxCapabilityForTest(); sandboxCapability.__resetSandboxRequestedAtBootForTest();
  await cleanupTmpDir(root);
});

const patch = (from: string, to: string) => `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-old\n+new\n*** End Patch`;

describe("moving a protected file asks like copying it", () => {
  const readsSecret = (dialect: string, command: string) => judgeTouches(
    (dialect === "bash" ? inspectShellPermissionPaths(command, project) : inspectPowerShellPermissionPaths(command, project)).paths, { escapeReason: "outside" }).readsSecret;

  it.each([
    ["bash", "mv .env a.md"], ["bash", "mv -f .env a.md"], ["bash", "mv .env out"], ["bash", "rm -r box; mv .env box"],
    ["bash", "mv .env a.md --suf=.env.x"], ["bash", "mv .env a.md -S .env.x"], ["bash", "mv .env a.md -v"], ["bash", "mv --unknown .env.x .env .env.local"], ["bash", "mv --exchange a.txt .env"],
    ["bash", "mv -- .env -a.md"], ["bash", "cp .env a.md -v"], ["bash", "cp .env a.md --suf=.env.x"],
    ["bash", "mv -b a.txt server.pem"], ["bash", "mv --backup=numbered a.txt server.pem"], ["bash", "mv -b -S .example a.txt .env"], ["bash", "mv -S .example a.txt .env"],
    ["bash", "ln -fb a.txt server.pem"], ["bash", "cp -b a.txt server.pem"], ["bash", "cp --back --suf=.example a.txt .env"], ["bash", "mv -b .env a.md"],
    ["bash", "cp -b server.pem box"], ["bash", "mv -b -t box server.pem"], ["bash", "SIMPLE_BACKUP_SUFFIX=.example mv -b a.txt .env.local"], ["bash", "mv -b a.txt .env"],
    ["bash", "mv -T .env box"], ["bash", "ln -sfn .env box"],
    // `-S` takes a suffix on Linux and nothing on macOS.
    ["bash", "cp -S .env b.md"], ["bash", "cp -pS .env b.md"], ["bash", "cp -S .env a.txt box"], ["bash", "cp -S .example a.txt .env"],
    ["bash", "cp -- .env b.md"], ["bash", "install -S .env b.md"], ["bash", "install -pS .env b.md"], ["bash", "install -m 600 -S .env b.md"],
    ["bash", "ln .env a.md"], ["bash", "ln -s .env a.md"], ["bash", "ln .env"], ["bash", "mv .env .env.example"],
    ["powershell", "Move-Item .env a.md"], ["powershell", "Move-Item -Path .env -Destination a.md"], ["powershell", "Move-Item -Destination a.md .env"],
    ["powershell", "Move-Item -LiteralPath .env,a.txt -Destination out"], ["powershell", "Move-Item .env out/"], ["powershell", "Remove-Item -Recurse box; Move-Item .env box"], ["powershell", "Rename-Item .env a.md"], ["powershell", "Move-Item -Weird a.txt .env a.md"], ["powershell", "Move-Item -Weird a.txt b.txt .env"],
    ["powershell", "New-Item -ItemType HardLink -Path a.md -Target .env"], ["powershell", "New-Item -ItemType SymbolicLink -Path a.md -Value .env"],
  ])("%s: %s asks", (dialect, command) => { expect(readsSecret(dialect, command)).toBe(true); });

  it.each([
    ["bash", "mv a.txt a.md"], ["bash", "ln a.txt a.md"], ["bash", "mv config cfg2"], ["bash", "mv -f a.txt .env"], ["bash", "mv a.txt .env -v"],
    ["bash", "mv .env .env.local"], ["bash", "ln -s .env .env.local"], ["bash", "rm .env"],
    ["bash", "mv .env .env.local -fv"], ["bash", "mv --suf .bak .env .env.local"], ["bash", "mv -- .env .env.local"], ["bash", "mv --target=out a.txt .env"], ["bash", "mv -vtout .env"],
    ["bash", "cp a.txt .env -v"], ["bash", "cp -b a.txt .env.local"], ["bash", "mv -b -S .old a.txt .env"], ["bash", "ln -fb a.txt .env.local"], ["bash", "mv -b a.txt a.md"],
    ["bash", "mv --backup=none a.txt server.pem"], ["bash", "mv a.txt server.pem"], ["bash", "cp -b a.txt box"], ["bash", "mv -b .env .env.local"],
    ["bash", "cp a.txt a.md --suf=.env.x"],
    ["bash", "cp -S .old a.txt b.md"], ["bash", "cp -bS .old a.txt .env"], ["bash", "cp -S.env a.txt b.md"],
    ["bash", "cp -S ~ a.txt b.md"], ["bash", 'cp -bS "$EXT" a.txt b.md'], ["bash", "cp a.txt b.md -- -S .env"], ["bash", "install -S .old a.txt b.md"],
    ["bash", "mv .env box"], ["bash", "mv .env box/"], ["bash", "mv .env new/"], ["bash", "mv a.txt .env out"], ["bash", "mv -t out .env"], ["bash", "ln .env box"],
    ["powershell", "Move-Item .env box"], ["powershell", "Move-Item -LiteralPath a.txt,.env -Destination box"],
    ["powershell", "Move-Item a.txt a.md"], ["powershell", "Move-Item config cfg2"], ["powershell", "Move-Item a.txt .env"],
    ["powershell", "Move-Item .env .env.local"], ["powershell", "Rename-Item -Path .env -NewName .env.local"],
    ["powershell", "New-Item -ItemType HardLink -Path .env.local -Target .env"], ["powershell", "New-Item -ItemType File -Path a.md -Value .env"],
  ])("%s: %s does not ask for it", (dialect, command) => { expect(readsSecret(dialect, command)).toBe(false); });
});

describe("the word behind `-S` of cp and install is judged only as a secret file", () => {
  const read = (command: string) => {
    const { paths, ...rest } = inspectShellPermissionPaths(command, project);
    return { rest, judged: judgeTouches(paths, { escapeReason: "outside" }), written: paths.filter((path) => path.effect === "write").map((path) => path.lexical) };
  };

  it.each(["cp a.txt .mcp.json -S .old", "cp a.txt .mcp.json -bS .old", "cp -S .old a.txt .mcp.json", "cp -S a.txt .mcp.json", "install -S a.txt .mcp.json"])("%s keeps the protected file as its target", (command) => {
    const { judged, written } = read(command);
    expect(judged.floor).toMatchObject({ code: "protected-path" });
    expect(written.map((path) => normalize(path))).toEqual([join(project, ".mcp.json")]);
  });

  it.each([['cp -bS "$EXT" a.txt b.md', "cp -b a.txt b.md"], ["cp -S ~ a.txt b.md", "cp a.txt b.md"], ["cp -S .old a.txt b.md", "cp a.txt b.md"]])(
    "%s is judged like %s", (command, plain) => {
      expect(read(command)).toEqual(read(plain));
    });
});

type Mode = "strict" | "auto" | "allow";

async function decide(tool: "powershell" | "move_file" | "apply_patch", input: Record<string, unknown>, mode: Mode, headless: boolean) {
  __resetSessionStoreForTest();
  const sessionId = randomUUID();
  setApprovalConversationRootResolver((id) => id);
  const manager = new PermissionManager(join(root, `permissions-${sessionId}.json`));
  manager.setMode(mode);
  const classify = vi.fn(async () => ({ level: "high" as const, reason: "stub reviewer" }));
  const cache = new VerdictCache(join(root, `cache-${sessionId}.jsonl`));
  setReviewerForTest(manager, { classifier: { classify }, cache, recentlyDenied: makeRecentlyDeniedStore(join(root, `denied-${sessionId}.jsonl`)) } as never);
  sandboxCapability.setShellSandboxRequestedAtBoot(true);
  sandboxCapability.setActiveSandboxCapability(mxcShellCapability());
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => buildIssuedHostShellExecutionPlan(
    { platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
  let ran = false;
  const registry = new ToolRegistry();
  for (const Tool of [PowerShellTool, MoveFileTool, ApplyPatchTool]) {
    vi.spyOn(Tool.prototype, "execute").mockImplementation(async () => { ran = true; return { output: "ready", isError: false }; });
    registry.register(new Tool());
  }
  const cards: string[] = [];
  const window = { isDestroyed: () => false, send: (channel: string, request: { id: string; nonce: string; hmac: string; reasonCode: string }) => {
    if (channel !== "ave:approval:request") return;
    cards.push(request.reasonCode);
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac }, testSurface(window as never));
  } };
  const gate: ApprovalGate = new ApprovalGate(testSurface(window as never));
  const executor = new ToolExecutor(registry, undefined, manager, new BashAstValidator({ mode: "deny" }), gate, undefined);
  await runWithToolExecutionCwd(project, () => executor.executeAll([{ id: randomUUID(), name: tool, input }], { sessionId,
    permissionContext: { trustOrigin: "llm-tool-arg", ...(headless ? { headless: true } : {}) } } as never));
  await cache.flush();
  return `${ran ? "runs" : cards[0] ?? "refused"}${classify.mock.calls.length > 0 ? ", reviewed" : ""}`;
}

async function cells(tool: Parameters<typeof decide>[0], input: Record<string, unknown>) {
  const found: Record<string, string> = {};
  for (const mode of ["strict", "auto", "allow"] as const) for (const headless of [false, true]) found[`${mode}${headless ? " alone" : ""}`] = await decide(tool, input, mode, headless);
  return found;
}

describe("in each mode, with a person and alone", () => {
  const asRead = { strict: "secret-read", "strict alone": "refused", auto: "reviewer-human-required, reviewed", "auto alone": "refused", allow: "runs", "allow alone": "refused" };

  it.each([
    ["move_file", { sourcePath: ".env", destinationPath: "a.md" }],
    ["apply_patch", { patch: patch(".env", "a.md") }],
  ] as const)("%s: a protected file", async (tool, input) => { expect(await cells(tool, input)).toEqual(asRead); });

  it.each([
    ["move_file", { sourcePath: "a.txt", destinationPath: "a.md" }], ["move_file", { sourcePath: ".env", destinationPath: ".env.local" }],
    ["apply_patch", { patch: patch("a.txt", "a.md") }], ["apply_patch", { patch: patch(".env", ".env.local") }],
  ] as const)("%s: an ordinary file, or a new name that is protected too, stays a write: %j", async (tool, input) => {
    expect(await cells(tool, input)).toMatchObject({ strict: "file-write", allow: "runs" });
  });

  describe.runIf(process.platform === "win32")("PowerShell", () => {
    it.each(["Move-Item .env a.md", "Rename-Item .env a.md", "New-Item -ItemType HardLink -Path a.md -Target .env"])("%s", async (command) => {
      expect(await cells("powershell", { command })).toEqual(asRead);
    });

    it.each(["Move-Item a.txt a.md", "Move-Item config cfg2", "Move-Item plain cfg2", "Move-Item .env .env.local", "Move-Item .env box"])("%s stays as it was", async (command) => {
      expect(await cells("powershell", { command })).toMatchObject({ strict: "runs", auto: "runs", allow: "runs" });
    });
  });
});
