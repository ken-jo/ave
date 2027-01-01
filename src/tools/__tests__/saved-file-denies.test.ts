import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create as createTar } from "tar";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ToolExecutor } from "../executor.js";
import { createFileTools } from "../file-tools.js";
import { ToolRegistry } from "../registry.js";
import { userPermissionContext } from "./tool-context-fixture.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const MARK = "WORDS-OF-THE-CLOSED-FILE";
let root: string;
let project: string;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-saved-denies-")));
  project = join(root, "project");
  mkdirSync(join(project, "closed"), { recursive: true });
  mkdirSync(join(project, "open"));
  writeFileSync(join(project, "closed", "a.txt"), `${MARK}\n`);
  writeFileSync(join(project, "closed.txt"), `${MARK}\n`);
  writeFileSync(join(project, "closed.png"), MARK);
  writeFileSync(join(project, "closed.pdf"), MARK);
  writeFileSync(join(project, "open", "b.txt"), "ordinary words\n");
  await createTar({ cwd: project, file: join(project, "closed.tar") }, ["open"]);
});
afterEach(() => cleanupTmpDir(root));

const RULES = ["Read(closed/**)", "Read(closed.*)"];

async function executor(mode: "strict" | "auto" | "allow", rules: readonly string[] = RULES) {
  const permissions = new PermissionManager(join(root, "permissions.json"));
  await permissions.loadRulesFromFile();
  for (const pattern of rules) await permissions.addRulePersist({ pattern, action: "deny" }, { kind: "user" });
  permissions.setMode(mode);
  const registry = new ToolRegistry();
  for (const tool of createFileTools()) registry.register(tool);
  const tools = new ToolExecutor(registry, undefined, permissions);
  return async (name: string, input: Record<string, unknown>, headless = false) => {
    const [result] = await tools.executeConversationTools([{ id: `${name}-call`, name, input }],
      { executionCwd: project, sessionId: "saved-denies", permissionContext: userPermissionContext({ headless }) });
    if (result === undefined) throw new Error("no result");
    return result;
  };
}

const textOf = (result: { content: unknown }): string => typeof result.content === "string" ? result.content : JSON.stringify(result.content);

describe.each(["strict", "auto", "allow"] as const)("a saved Read deny in the mode %s", mode => {
  it.each([false, true])("refuses every tool that would show or carry the closed file (nobody there: %s)", async headless => {
    const call = await executor(mode);
    const before = readFileSync(join(project, "closed.txt"), "utf8");
    for (const [name, input] of [
      ["read_file", { path: "closed.txt" }], ["read_file", { path: "closed/a.txt" }],
      ["view_image", { path: "closed.png" }], ["read_document", { path: "closed.pdf" }],
      ["grep_files", { pattern: "WORDS", path: "closed.txt" }],
      ["edit_file", { path: "closed.txt", oldText: "WORDS", newText: "x" }],
      ["multi_edit", { path: "closed.txt", edits: [{ oldText: "WORDS", newText: "x" }] }],
      ["apply_patch", { patch: "*** Begin Patch\n*** Update File: closed.txt\n@@\n-WORDS\n+x\n*** End Patch" }],
      ["copy_path", { sourcePath: "closed.txt", destinationPath: "copy.txt" }],
      ["copy_path", { sourcePath: "closed", destinationPath: "copy" }],
      ["move_file", { sourcePath: "closed.txt", destinationPath: "moved.txt" }],
      ["extract_archive", { archivePath: "closed.tar", destinationPath: "unpacked" }],
    ] as const) {
      const result = await call(name, input, headless);
      expect(result.is_error, `${name} ${JSON.stringify(input)}: ${textOf(result)}`).toBe(true);
      expect(textOf(result), name).toMatch(/Read\(closed(?:\/\*\*|\.\*)\)/u);
      expect(textOf(result), name).not.toContain(MARK);
    }
    expect(readFileSync(join(project, "closed.txt"), "utf8")).toBe(before);
    for (const path of ["copy.txt", "copy", "moved.txt", "unpacked"]) expect(existsSync(join(project, path)), path).toBe(false);
  });

  it("passes it over in listings and searches and says so", async () => {
    const call = await executor(mode);
    for (const [name, input] of [["list_files", { path: ".", depth: 3 }], ["glob_files", { pattern: "**/*.txt" }],
      ["grep_files", { pattern: "WORDS|ordinary" }]] as const) {
      const result = await call(name, input), text = textOf(result);
      expect(result.is_error, text).not.toBe(true);
      expect(text, name).toContain("b.txt");
      expect(text, name).toMatch(/closed for reading/iu);
      expect(text, name).not.toContain(MARK);
    }
  });

  it("leaves everything else as it was", async () => {
    const call = await executor(mode);
    expect(textOf(await call("read_file", { path: "open/b.txt" }))).toContain("ordinary words");
    expect((await call("read_file", { path: "closedness.txt" })).content).not.toMatch(/closed for reading/iu);
  });
});

it("does not copy a folder that contains a closed file, not even in part", async () => {
  const call = await executor("allow");
  const result = await call("copy_path", { sourcePath: ".", destinationPath: join(root, "project-copy") });
  expect(result.is_error, textOf(result)).toBe(true);
  expect(existsSync(join(root, "project-copy"))).toBe(false);
  writeFileSync(join(project, "open", "closed.txt"), MARK);
  const nested = await executor("allow", ["Read(**/closed.txt)"]);
  const refused = await nested("copy_path", { sourcePath: "open", destinationPath: "open-copy" });
  expect(refused.is_error, textOf(refused)).toBe(true);
  expect(textOf(refused)).toContain("Read(**/closed.txt)");
  expect(existsSync(join(project, "open-copy"))).toBe(false);
});

it("says the same number of closed files whatever the search asks for", async () => {
  const call = await executor("allow");
  const note = async (pattern: string) => /\[[^\]]*closed for reading[^\]]*\]/u.exec(textOf(await call("grep_files", { pattern })))?.[0];
  const hit = await note(MARK), miss = await note("words that stand nowhere");
  expect(hit).toBeDefined();
  expect(miss).toBe(hit);
  expect(hit).not.toMatch(/closed\.txt|a\.txt/u);
});

it.skipIf(!canCreateSymlinks())("follows a link to the closed file", async () => {
  symlinkSync(join(project, "closed.txt"), join(project, "open", "link.txt"));
  const call = await executor("allow");
  const result = await call("read_file", { path: "open/link.txt" });
  expect(result.is_error).toBe(true);
  expect(textOf(result)).not.toContain(MARK);
});

it("leaves writing and deleting to Edit rules", async () => {
  const call = await executor("allow");
  expect((await call("write_file", { path: "closed/new.txt", content: "x" })).is_error).not.toBe(true);
  const edit = await executor("allow", ["Edit(open/**)"]);
  expect(textOf(await edit("read_file", { path: "open/b.txt" }))).toContain("ordinary words");
  expect((await edit("edit_file", { path: "open/b.txt", oldText: "ordinary", newText: "x" })).is_error).toBe(true);
});
