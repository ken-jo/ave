import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { canonicalizePathForMatch } from "../../permissions/sensitive-paths.js";
import { findShellPathPolicyViolation } from "../shell-path-policy.js";
import { _findPowerShellAstPathViolationForTest } from "../shell-tools.js";

// A Windows file name cannot hold < > | or ", so an argument with one is program text; only the names written in it are paths.
describe.runIf(process.platform === "win32")("program text that no Windows file name can be", () => {
  let root: string, project: string;
  beforeAll(async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-program-text-")));
    project = join(root, "project");
    await mkdir(join(project, ".vscode"), { recursive: true });
    await mkdir(join(root, "outside"));
    await writeFile(join(project, "x.json"), "{}");
    await writeFile(join(project, ".env"), "A=1");
  });
  afterAll(() => cleanupTmpDir(root));

  const bash = (text: string, tool = "tool") => findShellPathPolicyViolation(`${tool} '${text}'`, project, project, [], false);
  const powershell = (text: string) => _findPowerShellAstPathViolationForTest(canonicalizePathForMatch, { errors: [], redirections: [], unsupported: [], commands: [{
    name: "python", text: `python x.json '${text}'`,
    arguments: [{ kind: "literal", text: "x.json", value: "x.json" }, { kind: "literal", text: `'${text}'`, value: text }] }] }, project, project, [], false);

  it.each([".a > 1", "npm test 2>&1", "npm test 2>/dev/null", "a | b", ".items | select(.n > 5)", "echo x > sub/a.txt", "a > b", "{ if ($1/2 > 3) print }",
    "s|a/$|b|", "x{a,b} | y", ". / 2 > 1", '.a // "none"', "a\\|b", "\\bfoo|\\d+", "{name: .a} | .b", "<html>", "cat .en* | head", '"Done." > x',
    Array.from({ length: 80 }, (_, i) => `w${i}`).join("|")])("takes %s as text", (text) => {
    expect(bash(text)).toBeNull();
    expect(powershell(text)).toBeNull();
  });

  it.each([
    ["a protected file", "echo x > .vscode/tasks.json"], ["a secret file", "cat .env | head"], ["a quoted secret file", 'cat ".env" > b'],
    ["the home folder", "cat ~/.ssh/id_rsa | head"], ["a path joined to an option", "tool -f.env | head"], ["a file sign", "curl -d @.env | head"], ["a network share", "cat //server/share/a.txt > b"],
  ])("refuses %s", (_what, text) => {
    for (const violation of [bash(text), powershell(text)]) expect(violation?.kind).toBe("invalid-path");
  });

  it("asks for a place outside by its own path", () => {
    for (const violation of [bash("sort x.json > ../outside/a.txt"), powershell("sort x.json > ../outside/a.txt")]) {
      expect(violation).toMatchObject({ kind: "sandbox-boundary", path: join(root, "outside", "a.txt") });
    }
  });
});
