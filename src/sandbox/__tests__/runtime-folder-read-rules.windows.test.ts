import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { matchReadPatterns, rankMxcFilesystem, type MxcMatchedFolder } from "../../permissions/mxc-windows.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { registerSavedWriteFolderSource } from "../../permissions/saved-write-folders.js";
import { localFs } from "../../shared/local-path-io.js";
import { observeMxcShellFilesystem, shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { resolveShellPathRuntimes } from "../contained-path-runtime.js";

installVerifiedAveHomePrivacy();
withSourceHostResources();

describe.runIf(process.platform === "win32")("read rules of the person in an installed runtime's folder", () => {
  let root: string;
  let node: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-runtime-rules-")));
    node = join(root, "tools", "nodejs");
    project = join(root, "project");
    for (const folder of [join(node, "node_modules", "npm"), join(node, "certs"), project, join(root, "user", "temp")]) mkdirSync(folder, { recursive: true });
    for (const file of ["node.exe", ".env", "certs\\a.pem", "certs\\B.PEM", "certs\\note.txt", "node_modules\\npm\\npmrc"]) writeFileSync(join(node, file), "");
    writeFileSync(join(project, "own.pem"), "");
    // The install must not lie in the person's own temp folder, where no program is taken for installed.
    for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA"]) vi.stubEnv(name, join(root, "user"));
    for (const name of ["TEMP", "TMP"]) vi.stubEnv(name, join(root, "user", "temp"));
    vi.stubEnv("PATH", node);
    registerSavedWriteFolderSource(async () => []);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    registerSavedWriteFolderSource(async () => { throw new Error("No source"); });
    setProcessPlatform("darwin");
    await resetOsSandbox();
    setProcessPlatform("win32");
    rmSync(root, { recursive: true, force: true });
  });

  async function resolved(denyRead: readonly string[]) {
    setProcessPlatform("darwin");
    await initializeOsSandbox({ denyRead: [...denyRead] }, async () => false);
    setProcessPlatform("win32");
    return await resolveShellPathRuntimes([project]);
  }
  const rank = (reads: readonly string[], userDenyRead: readonly string[], matched: readonly MxcMatchedFolder[] = []) =>
    rankMxcFilesystem(shellPolicyModel({ allowWrite: [project], allowRead: reads, denyRead: [], denyWrite: [], protectedFloor: [], userDenyRead }),
      undefined, undefined, undefined, matched);

  it.each<[string, () => readonly string[], readonly string[]]>([
    ["a pattern anywhere", () => ["**/*.pem"], ["certs\\B.PEM", "certs\\a.pem"]],
    ["a bare name pattern", () => ["*.pem"], ["certs\\B.PEM", "certs\\a.pem"]],
    ["several patterns", () => ["**/.env", "*.key", "**/*.pem"], [".env", "certs\\B.PEM", "certs\\a.pem"]],
    ["a pattern without a match", () => ["*.key"], []],
    ["a pattern that starts in the folder", () => [join(node, "certs", "*.pem")], ["certs\\B.PEM", "certs\\a.pem"]],
    ["a pattern that starts above it", () => [join(root, "tools", "**", ".env")], [".env"]],
    ["a pattern elsewhere", () => [join(root, "other", "**", "*.pem")], []],
    ["a pattern that names a folder in it", () => ["**/certs"], ["certs"]],
  ])("opens the folder and closes the files that exist and match %s", async (_case, rules, closed) => {
    const { installed, folders } = await resolved(rules());
    expect(installed).toEqual([{ name: "node", image: join(node, "node.exe") }]);
    expect(folders).toMatchObject([{ folder: node, denyRead: [join(node, "node_modules", "npm", "npmrc")] }]);
    const matched = folders.flatMap(folder => folder.matched ?? []);
    expect(matched[0]?.matches).toEqual(closed.map(file => join(node, file)));
    const list = vi.spyOn(localFs, "opendir");
    const grants = rank([node], rules(), matched);
    expect(grants.readonly).toEqual([node]);
    expect(grants.denied.filter(path => path.startsWith(node))).toEqual(closed.map(file => join(node, file)));
    // The folder's entries do not count towards the walk that the person's other folders share.
    expect(list.mock.calls.filter(([verdict]) => verdict.path.startsWith(node))).toEqual([]);
    // Outside the folder every rule holds exactly as it does without it.
    const without = rank([], rules());
    expect({ ...grants, readonly: [], denied: grants.denied.filter(path => !path.startsWith(node)) }).toEqual({ ...without, readonly: [] });
  });

  it.each<[string, () => string]>([
    ["a pattern that names the folder", () => "**/nodejs"],
    ["a bare name for the folder", () => "nodejs"],
    ["a pattern that names a folder above it", () => "**/tools"],
    ["a bare name for a folder above it", () => "TOOLS"],
    ["a wildcard that names a folder above it", () => "**/too*"],
    ["a pattern over everything in it", () => join(root, "tools", "**")],
    ["the folder's own path", () => node],
    ["a path in it that is absent", () => join(node, "absent.txt")],
    ["a character class that may match in it", () => "**/*.[pk]em"],
  ])("keeps the folder closed and names the rule for %s", async (_case, rule) => {
    const { installed, folders } = await resolved(["**/*.none", rule()]);
    expect(folders).toEqual([]);
    expect(installed).toEqual([{ name: "node", image: join(node, "node.exe"), closedBy: rule() }]);
  });

  it("keeps the folder closed for a pattern spelled with a short name", async (context) => {
    mkdirSync(join(node, "certificates"));
    context.skip(!existsSync(join(node, "CERTIF~1")), "this disk makes no short names");
    const { installed, folders } = await resolved(["**/CERTIF~1/*.pem"]);
    expect(folders).toEqual([]);
    expect(installed).toMatchObject([{ closedBy: "**/CERTIF~1/*.pem" }]);
  });

  it("keeps the folder closed when the matches would not fit the container's request, and names the pattern with most of them", () => {
    const many = join(node, "many");
    mkdirSync(many);
    const name = "x".repeat(180);
    for (let index = 0; index < 1_200; index += 1) writeFileSync(join(many, `${name}${index}.md`), "");
    expect(matchReadPatterns(node, ["**/*.pem", "**/*.md"])).toEqual({ closedBy: "**/*.md" });
  }, 60_000);

  it("sends no row for an absent settings file that a read rule names, because the folder stays closed", async () => {
    const absent = join(node, "etc", "npmrc");
    const { folders } = await resolved([absent]);
    expect(folders).toEqual([]);
    expect(rank(folders.map(({ folder }) => folder), [absent]).denied).not.toContain(absent);
    // An open folder would send it, and the container refuses to start on an absent path.
    expect(rank([node], [absent]).denied).toContain(absent);
  });

  it("takes a single program file as a read grant and leaves the rest of its folder out", () => {
    const image = join(node, "node.exe");
    expect(rank([image], []).readonly).toEqual([image]);
  });

  it("does not list the folder again when a launch observes and re-checks its policy", async () => {
    const { folders } = await resolved(["**/*.pem"]);
    const list = vi.spyOn(localFs, "opendir");
    const { observation, seal } = observeMxcShellFilesystem({ closedFiles: undefined,
      cwd: project, sandboxHome: join(root, "user"), matchedFolders: folders.flatMap(({ matched }) => matched ?? []),
      filesystem: { allowWrite: [project], allowRead: folders.map(({ folder }) => folder), denyRead: [], denyWrite: [] },
    }, () => {}, undefined);
    seal.verify();
    expect(observation.grants.readonly).toEqual([node]);
    expect(observation.grants.denied).toEqual(expect.arrayContaining([join(node, "certs", "a.pem"), join(node, "certs", "B.PEM")]));
    const listed = list.mock.calls.map(([verdict]) => verdict.path);
    expect(listed.some(path => path.startsWith(project))).toBe(true);
    expect(listed.filter(path => path.startsWith(node))).toEqual([]);
  });

  it("lets the ranking walk the folder for a pattern the matches do not answer for", () => {
    const matched = matchReadPatterns(node, ["**/*.pem"]) as MxcMatchedFolder;
    expect(rank([node], ["**/*.pem", "**/.env"], [matched]).denied).toContain(join(node, ".env"));
  });

  it("does not let a grant of its own re-open a matching file", () => {
    const pem = join(node, "certs", "a.pem");
    const matched = matchReadPatterns(node, ["**/*.pem"]) as MxcMatchedFolder;
    const grants = rank([node, pem], ["**/*.pem"], [matched]);
    expect(grants.readonly).toEqual([node]);
    expect(grants.denied).toContain(pem);
  });
});
