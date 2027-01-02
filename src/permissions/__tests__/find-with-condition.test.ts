import { testSurface } from "../../__tests__/support/approval-surface.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { BashAstValidator } from "../../main/bash-ast-validator.js";
import { runWithToolExecutionCwd } from "../../tools/execution-context.js";
import { ToolExecutor } from "../../tools/executor.js";
import { ToolRegistry } from "../../tools/registry.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ApprovalGate } from "../approval-gate.js";
import { PermissionManager } from "../permission-manager.js";
import { VerdictCache } from "../reviewer/verdict-cache.js";
import { inspectShellPermissionPaths } from "../rules/literal-shell-inspection.js";
import * as sandboxCapability from "../sandbox-capability.js";
import { judgeTouches } from "../touches.js";
import { __resetSessionStoreForTest, setApprovalConversationRootResolver } from "../user-approval-store.js";

withSourceHostResources();

let root: string;
let project: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-find-condition-")));
  project = join(root, "project");
  for (const file of ["a.pyc", "src/b.pyc", ".git/HEAD", ".git/config", ".vscode/keys.cfg", ".mcp.json"]) {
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

type Mode = "strict" | "auto" | "allow";

/** What the real executor does with the command: it runs, is refused, or shows a card with this reason. The program itself is made up. */
async function decide(command: string, mode: Mode, headless: boolean) {
  const sessionId = randomUUID();
  setApprovalConversationRootResolver((value: string) => value);
  const manager = new PermissionManager(join(root, `permissions-${sessionId}.json`));
  manager.setMode(mode);
  const cache = new VerdictCache(join(root, `cache-${sessionId}.jsonl`));
  setReviewerForTest(manager, { classifier: { classify: async () => ({ level: "high" as const, reason: "stub reviewer" }) }, cache, recentlyDenied: makeRecentlyDeniedStore(join(root, `denied-${sessionId}.jsonl`)) } as never);
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => buildIssuedHostShellExecutionPlan(
    { platform: "darwin", requestedSandbox: false, activeCapability: null, shellSubstrate: "host" } as never));
  let ran = false;
  const registry = new ToolRegistry();
  vi.spyOn(BashTool.prototype, "execute").mockImplementation(async () => { ran = true; return { output: "ready", isError: false }; });
  registry.register(new BashTool());
  const cards: string[] = [];
  const window = { isDestroyed: () => false, send: (channel: string, request: { id: string; nonce: string; hmac: string; reasonCode: string }) => {
    if (channel !== "ave:approval:request") return;
    cards.push(request.reasonCode);
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac }, testSurface(window as never));
  } };
  const gate: ApprovalGate = new ApprovalGate(testSurface(window as never));
  const executor = new ToolExecutor(registry, undefined, manager, new BashAstValidator({ mode: "deny" }), gate, undefined);
  await runWithToolExecutionCwd(project, () => executor.executeAll([{ id: randomUUID(), name: "bash", input: { command } }], { sessionId,
    permissionContext: { trustOrigin: "llm-tool-arg", ...(headless ? { headless: true } : {}) } } as never));
  await cache.flush();
  return ran ? "runs" : cards[0] ?? "refused";
}

async function cells(command: string) {
  const found: string[] = [];
  for (const mode of ["strict", "auto", "allow"] as const) for (const headless of [false, true]) found.push(await decide(command, mode, headless));
  return found;
}

describe.skipIf(process.platform === "win32")("through the executor, in each mode, with a person and alone", () => {
  it.each(["find . -name '*.pyc' -delete", "find . -name '*.pyc' -exec rm {} +"])("%s is answered like the same deletion below the project folder", async (command) => {
    const answers = await cells(command);
    expect(answers).toEqual(await cells("find src -name '*.pyc' -delete"));
    expect(answers[4]).toBe("runs");
    expect(answers[1]).toBe("refused");
  });

  it.each([
    ["find . -delete", "critical-delete"], ["find . -name '*' -delete", "critical-delete"], ["find . -mtime +7 -delete", "critical-delete"],
    ["find . -name .mcp.json -exec rm {} +", "protected-path"], ["find . -name '*' -exec rm {} +", "critical-delete"],
  ])("%s asks in every mode and is refused alone", async (command, reason) => {
    expect(await cells(command)).toEqual([reason, "refused", reason, "refused", reason, "refused"]);
  });

  it("answers what ssh runs on the other computer by the connection", async () => {
    expect(await cells("ssh h 'rm -rf .git'")).toEqual(await cells("ssh h ls"));
    expect(new Set(await cells("ssh h 'rm -rf /'"))).toEqual(new Set(["refused"]));
  });
});

describe("what a find deletes", () => {
  /** What asks once in every mode, whatever the mode. */
  const asks = (command: string) => {
    const { paths, unknownProtectedWrite } = inspectShellPermissionPaths(command, project);
    // A target whose place only the shell knows asks in every mode: on Windows that is what `/` is to Git Bash.
    return judgeTouches(paths, { escapeReason: "outside", deleteRoots: [project] }).floor?.code ?? (unknownProtectedWrite && "protected-path");
  };

  it.each([
    "find . -name '*.pyc' -delete", "find -name '*.pyc' -delete", "find . -name .DS_Store -type f -print -delete", "find . -name '*.log' -mtime +7 -delete",
    "find . -path './build/*' -delete", "find . -name '*.log' ! -path './.git/*' -delete",
    String.raw`find . \( -name '*.pyc' -o -name '*.pyo' \) -delete`, "find . -name '*.pyc' -delete -o -name '*.pyo' -delete",
    "flock f find . -name '*.pyc' -delete", `bash -c "find . -name '*.pyc' -delete"`, String.raw`find . -name '*.pyc' -exec echo {} \; -delete`, String.raw`find . -exec echo -delete \;`,
    // Below the project folder nothing asks, as before.
    "find src -delete", "find src -name '*' -exec rm {} +",
    String.raw`find . \( -name '*.pyc' -o -name '*.pyo' \) -exec rm -f {} +`, "find . -name node_modules -prune -exec rm -rf {} +",
    "find . -name '*.pyc' -exec rm {} + -o -name '*' -exec grep x {} +",
    // Not decided by the owner: a condition without a name in front of `-exec rm`.
    "find . -mtime +7 -exec rm {} +", "find . -type d -empty -exec rmdir {} +",
    // Reading and changing protected files is no deletion.
    "find . -name '*.json' -exec cat {} +",
  ])("lets the mode answer %s", (command) => { expect(asks(command)).toBeUndefined(); });

  it.each([
    // Nothing that narrows, or something that can hit Git's own files.
    "find . -delete", "find . -type f -delete", "find . -name '*' -delete",
    "find . -mtime +7 -delete", "find . -regex '.*pyc' -delete",
    // The tests do not hold for every deletion.
    "find . -delete -name '*.pyc'", "find . -name '*.pyc' -delete -o -delete", "find . ! -name '*.pyc' -delete", "find . -not -path './.git/*' -delete",
    String.raw`find . -exec true {} \; -delete`,
    // A protected file, whether it is there or not.
    "find . -name .mcp.json -delete", "find . -name '*.json' -delete", "find . -name config -delete", "find . -name '*.cfg' -delete", "find . -path '*/.git/*' -delete",
    "find src -name .mcp.json -delete",
    // Other start folders, links, and words that only the run fills in.
    "find .. -name '*.pyc' -delete", "cd .. && find . -name '*.pyc' -delete", "find / -name '*.pyc' -delete", "find -L . -name '*.pyc' -delete",
    `find . -name "$P" -delete`,
    "find . -name .mcp.json -exec rm {} +", "find . -path './.git/*' -exec rm {} +", "find . -name '*' -exec rm {} +", "find . ! -name '*.pyc' -exec rm {} +", "find . -name '*.json' -exec rm {} +",
    "find .. -name '*' -exec rm {} +", "find .. -name .mcp.json -exec rm {} +", "find src -name .mcp.json -exec rm {} +",
  ])("asks for %s", (command) => { expect(asks(command)).toMatch(/^(?:critical-delete|protected-path)$/u); });

  it("asks for a pattern that could hit a protected file only while such a file is there", () => {
    const lines = ["find . -name '*.json' -delete", "find . -name '*.json' -exec rm {} +"];
    for (const line of lines) expect(asks(line), line).toMatch(/^(?:critical-delete|protected-path)$/u);
    rmSync(join(project, ".mcp.json"));
    for (const line of lines) expect(asks(line), line).toBeUndefined();
    // A name that is written asks as with the bare command; Git's folder is there, so a name in it counts.
    for (const line of ["find . -name .mcp.json -exec rm {} +", "find . -name config -delete", "find .. -name config -exec rm {} +"]) expect(asks(line), line).toBeDefined();
  });

  it.each([
    "find . -type f -exec sed -i s/a/b/ {} +", "find . -type f -exec mv {} box/ ';'", "find . -exec chmod 644 {} +", "find . -type f -exec rm {} +", "find . -name '*.json' -exec sed -i s/a/b/ {} +",
    "find . -type f | xargs sed -i s/a/b/", "find . -type f -print0 | xargs -0 rm", "find . -name '*.json' | xargs -I{} mv {} box/", "find . -type f | xargs -I F cp a.pyc F",
  ])("asks when the command behind it changes a protected file: %s", (command) => { expect(asks(command)).toMatch(/^(?:critical-delete|protected-path)$/u); });

  it.each([
    "find . -name '*.ts' -exec sed -i s/a/b/ {} +", "find . -name '*.pyc' | xargs rm", "find src -type f -exec sed -i s/a/b/ {} +", "find . -type f | xargs grep x", "find . -type f -exec grep -l x {} +", "find . -name '*.json' | xargs cat",
  ])("lets the mode answer when it changes none: %s", (command) => { expect(asks(command)).toBeUndefined(); });

  it("leaves the excluded .git out of what a careful line changes", () => {
    for (const file of [".mcp.json", ".vscode"]) rmSync(join(project, file), { recursive: true });
    const change = ["-exec sed -i s/a/b/ {} +", "| xargs sed -i s/a/b/"];
    for (const tests of ["-type f -not -path './.git/*'", "-path ./.git -prune -o -type f", "-name .git -prune -o -type f"]) for (const end of change) {
      const line = `find . ${tests} ${end.startsWith("|") && tests.includes("prune") ? "-print " : ""}${end}`;
      expect(asks(line), line).toBeUndefined();
    }
    for (const end of change) expect(asks(`find . -type f ${end}`), end).toBe("protected-path");
    expect(asks("find . -path ./.git -prune -o -depth -type f -exec sed -i s/a/b/ {} +")).toBe("protected-path");
  });

  it("asks when there is too much to look up, but never counts Git's objects, also those of a submodule", () => {
    rmSync(join(project, ".mcp.json"));
    const fill = (folder: string) => {
      mkdirSync(join(project, folder), { recursive: true });
      for (let index = 0; index <= 2_000; index++) writeFileSync(join(project, folder, `${index}`), "");
    };
    const lines = ["find . -name '*.ts' -exec sed -i s/a/b/ {} +", "find . -name '*.ts' -exec rm {} +", "find . -name '*.ts' -delete"];
    fill(".git/modules/sub/objects/00");
    for (const line of lines) expect(asks(line), line).toBeUndefined();
    fill(".git/refs/tags");
    for (const line of lines) expect(asks(line), line).toMatch(/^(?:critical-delete|protected-path)$/u);
  });

  it.each(["/", "C:/", "/c/"].filter((root) => root === "/" || process.platform === "win32"))("asks for -delete from the root %s, answers what it hands to rm like rm there, and never lets a whole root go", (root) => {
    for (const command of [`find ${root} -name '*.pyc' -delete`, `find ${root} -mtime +7 -delete`]) expect(asks(command), command).toBeDefined();
    expect(asks(`find ${root} -name '*.pyc' -exec rm {} +`)).toBe(asks(`rm ${root}a.pyc`));
    for (const command of [`rm -rf ${root}`, `find ${root} -delete`]) expect(inspectShellPermissionPaths(command, project).deletesDriveRoot, command).toBe(true);
  });

  it("counts a folder below a removed one as gone with it", () => {
    const holdsNone = (command: string) => {
      const asked: string[] = [];
      inspectShellPermissionPaths(command, project, { dialect: "bash", environment: {}, holdsNoRepository: (folder) => { asked.push(folder); return false; } });
      return asked;
    };
    expect(holdsNone("git init gone/app")).not.toEqual([]);
    expect(holdsNone("rm -rf gone && git init gone")).toEqual([]);
    expect(holdsNone("rm -rf gone && git init gone/app")).toEqual([]);
    expect(holdsNone("rm -rf gone && git init gone-too")).not.toEqual([]);
  });

  it("answers a start folder outside the project like the bare rm there", () => {
    expect(asks("find .. -name '*.pyc' -exec rm {} +")).toBe(asks("rm ../a.pyc"));
  });

  it.each(["rm -rf .git", "git clone u", "git push --force", "find . -delete", "echo a > .mcp.json"])("takes no fact about this computer from ssh h '%s'", (command) => {
    for (const line of [`ssh h '${command}'`, `flock f ssh h '${command}'`, `bash -c "ssh h '${command}'"`]) {
      const facts = inspectShellPermissionPaths(line, project);
      expect(asks(line), line).toBeUndefined();
      expect(facts.createsRepository, line).toBeUndefined();
      expect(facts.deletesDriveRoot, line).toBeUndefined();
    }
    expect(asks(`ssh h '${command}' > .mcp.json`)).toBe("protected-path");
    expect(asks(`ssh h '${command}'; rm -rf .git`)).toBe("protected-path");
  });

  it.each(["rm -rf /", "cd / && rm -rf ./*", "find / -delete", "rm -rf C:/", "sudo rm -rf /"])("keeps one fact of the other computer, a whole root: ssh h '%s'", (command) => {
    for (const line of [`ssh h '${command}'`, `flock f ssh h '${command}'`, `ssh a "ssh h '${command}'"`]) {
      expect(inspectShellPermissionPaths(line, project).deletesDriveRoot, line).toBe(true);
      expect(asks(line), line).toBeUndefined();
    }
    for (const other of ["rm -rf /srv/x", "rm -rf ~", "ls /"]) expect(inspectShellPermissionPaths(`ssh h '${other}'`, project).deletesDriveRoot, other).toBeUndefined();
  });
});
