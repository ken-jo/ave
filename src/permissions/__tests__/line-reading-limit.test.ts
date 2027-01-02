import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Each line is decided in a process of its own: without the limit it would stop, or never leave, the one of the other tests.
const home = mkdtempSync(join(tmpdir(), "line-limit-"));
mkdirSync(join(home, "project"));
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

function decide(command: string): { decision: string; reason: string; structure: string } {
  const child = spawnSync(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { PermissionManager } from "./src/permissions/permission-manager.ts";
    import { BashAstValidator } from "./src/main/bash-ast-validator.ts";
    const [home, command] = process.argv.slice(-2);
    const manager = new PermissionManager(home + "/permissions.json");
    manager.setMode("allow");
    manager.setRules([{ pattern: "*", action: "allow" }]);
    const { decision, reason } = manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd: home + "/project" }, shellExecution: { runsSandboxed: false }, approvalCacheKey: "line", headless: false,
    });
    const structure = new BashAstValidator().validate("bash", { command });
    console.log("ANSWER" + JSON.stringify({ decision, reason, structure: structure.reason ?? structure.decision }));
    process.exit(0);
  `, "--", home, command], {
    cwd: process.cwd(), encoding: "utf8", timeout: 45_000, killSignal: "SIGKILL",
    env: { ...process.env, AVE_HOME: join(home, "state"), ELECTRON_RUN_AS_NODE: "1" },
  });
  const answer = child.stdout.split("\n").find((line) => line.startsWith("ANSWER"));
  if (answer === undefined) throw new Error(`no answer: ${child.signal ?? child.status} ${child.stderr.slice(-800)}`);
  return JSON.parse(answer.slice("ANSWER".length));
}

const VALUE = `$${"{X:-$X}"}`;
const LIST = `"$${"{A[@]}"}"`;
const twice = (count: number, last: string): string =>
  `${Array.from({ length: count }, (_, at) => `f${at}() { f${at + 1}; f${at + 1}; }; `).join("")}f${count}() { ${last}; }; f0`;

describe("a line whose reading grows without end", () => {
  it.each([
    ["a value that doubles", `X=a; ${"X=$X$X; ".repeat(200)}echo $X`],
    ["a value that is appended to itself", `X=a; ${"X+=$X; ".repeat(200)}echo $X`],
    ["a default that doubles", `X=a; ${`X=${VALUE}${VALUE}; `.repeat(200)}echo $X`],
    ["a list that doubles", `A=(a b); ${`A=(${LIST} ${LIST}); `.repeat(60)}echo ${LIST}`],
    ["a file pattern that doubles", `for v0 in *.a; do ${Array.from({ length: 40 }, (_, at) => `for v${at + 1} in $v${at}$v${at}; do `).join("")}cat $v40; ${"done; ".repeat(40)}done`],
    ["functions that each call the next one twice", twice(16, "echo a")],
    ["the same with a nested shell at the end", twice(30, 'bash -c "git status; rm -rf a"')],
  ])("counts as unreadable: %s", (_name, command) => {
    const answer = decide(command);
    expect(answer.decision).toBe("ask");
    expect(answer.reason).toContain("ran out of budget");
    expect(answer.structure).toBe("execution-step limit exceeded");
  }, 60_000);

  it("leaves a long ordinary script readable", () => {
    const script = ["set -e", 'PREFIX="/tmp/app"', ...Array.from({ length: 100 }, (_, at) => [
      `echo "step ${at}"`, `V${at}="$PREFIX/dir${at}"`, `mkdir -p "$V${at}"`, `if [ -f "a${at}" ]; then cp "a${at}" "$V${at}/a"; fi`, `chmod +x "$V${at}/a" || exit 1`,
    ]).flat()].join("\n");
    expect(decide(script).structure).toBe("allow");
  }, 60_000);

  it("asks the same about a file pattern however often its signs are repeated", () => {
    expect(decide(`cat ${"*".repeat(200)}x`).decision).toBe(decide("cat *x").decision);
  }, 60_000);
});
