import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { canonicalizePathForMatch } from "../../permissions/sensitive-paths.js";
import { findShellPathPolicyViolation } from "../shell-path-policy.js";
import { _findPowerShellAstPathViolationForTest } from "../shell-tools.js";

// A Windows file name cannot hold < > | or ", so an argument with one is program text unless its program finds a path in it.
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
    // The file an MSYS program opens for `out>1`, here a link that leaves the project.
    await symlink(join(root, "outside"), join(project, `out${String.fromCharCode(0xf03e)} 1`), "junction");
  });
  afterAll(() => cleanupTmpDir(root));

  const bash = (text: string, tool = "tool") => findShellPathPolicyViolation(`${tool} '${text}'`, project, project, [], false);
  const powershell = (text: string) => _findPowerShellAstPathViolationForTest(canonicalizePathForMatch, { errors: [], redirections: [], unsupported: [], commands: [{
    name: "python", text: `python x.json '${text}'`,
    arguments: [{ kind: "literal", text: "x.json", value: "x.json" }, { kind: "literal", text: `'${text}'`, value: text }] }] }, project, project, [], false);

  it.each([".a > 1", "npm test 2>&1", "a | b", ".items | select(.n > 5)", "echo x > sub/a.txt", "a > b"])("admits %s", (text) => {
    expect(bash(text)).toBeNull();
    expect(powershell(text)).toBeNull();
  });

  it("admits a jq filter with an empty index in Bash", () => {
    expect(bash(".[] | .a > 1")).toBeNull();
  });

  it.each([
    ["a protected file", "echo x > .vscode/tasks.json"], ["a secret file", "cat .env | head"], ["a quoted secret name", 'cat .e"n"v > b'],
    ["the home folder", "cat ~/.ssh/id_rsa | head"], ["an unknown folder", "cat $HOME/notes > b"], ["an outside path", "cat ../x > y"],
    ["an outside absolute path", "echo x > /c/other/a.txt"], ["a link by its stored name", "out> 1"],
    ["a search that finds a secret file", ".en>"], ["a search by short name", "ENV~>"], ["a search with a star", "*<<<<<<<<<<<<<"], ["a padded short name", "E<<<<<<<<<<<<<"],
    ["a pattern in a word", "cat .en* | head"], ["a set in a word", "cat .en[v] | head"], ["a list in a word", "cat .e{nv,x} | head"],
    ["a path joined to an option", "tool -f.env | head"], ["a file sign", "curl -d @.env | head"], ["a long text", Array.from({ length: 80 }, (_, i) => `w${i}`).join("|")],
  ])("refuses %s and never asks for it as a folder", (_what, text) => {
    for (const violation of [bash(text), powershell(text)]) {
      expect(violation).not.toBeNull();
      expect(violation?.kind).not.toBe("sandbox-boundary");
    }
  });
});
