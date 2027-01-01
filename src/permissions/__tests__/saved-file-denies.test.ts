import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PermissionManager } from "../permission-manager.js";
import { assertExtensionFoldersOpen, bindExtensionFileDenies, closedByName, closedForReading, extensionFileDenies, isolatedFileDenies,
  rulesBehindRefusals, savedFileDenies } from "../rules/scoped-rule-matcher.js";

let root: string;
let project: string;
let store: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-file-denies-")));
  project = join(root, "project");
  store = join(root, "permissions.json");
  mkdirSync(project);
});
afterEach(() => { bindExtensionFileDenies(() => []); rmSync(root, { recursive: true, force: true }); });

const deny = (...patterns: string[]) => savedFileDenies(project, patterns.map(pattern => ({ pattern, action: "deny" as const })));

describe("saving a file rule", () => {
  it.each(["allow", "ask"] as const)("refuses Read(...) as %s, with the reason", async action => {
    const manager = new PermissionManager(store);
    await expect(manager.addRulePersist({ pattern: "Read(notes/**)", action }, { kind: "user" })).rejects.toThrow(/Read/u);
  });

  it("takes no hand-written Read allow into force, and says why", async () => {
    const row = { pattern: "Read(notes/**)", action: "allow" };
    writeFileSync(store, JSON.stringify({ version: 1, mode: "strict", updatedAt: new Date().toISOString(), rules: [row] }));
    const manager = new PermissionManager(store);
    await manager.loadRulesFromFile();
    await manager.ensureProjectRulesLoaded(project);
    expect((await manager.listScopedRules()).rules).toContainEqual(expect.objectContaining({ ...row, invalidReason: "read-takes-deny" }));
  });

  it.each(["Read(~/x)", "Read(a[bc].txt)", "Edit(a{b,c})", "Read(a/../b)", "Read(//host/x)"])("refuses %s, which no side could hold", async pattern => {
    await expect(new PermissionManager(store).addRulePersist({ pattern, action: "deny" }, { kind: "user" })).rejects.toThrow();
  });

  it.runIf(process.platform === "linux").each(["Read(/**/key.txt)", "Edit(/*/**)"])("refuses %s on Linux, which looks a pattern up at each start", async pattern => {
    await expect(new PermissionManager(store).addRulePersist({ pattern, action: "deny" }, { kind: "user" })).rejects.toThrow(/inside a folder/u);
  });
});

describe("the one list of saved file denies", () => {
  it("holds the user's and the project's denies and no other rule", async () => {
    const manager = new PermissionManager(store);
    await manager.addRulePersist({ pattern: "Read(private/**)", action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: "Edit(locked/**)", action: "deny" }, { kind: "project", projectCwd: project });
    await manager.addRulePersist({ pattern: "Edit(free/**)", action: "allow" }, { kind: "user" });
    const denies = await manager.savedFileDenies(project);
    expect(isolatedFileDenies(denies).map(({ rule, access }) => [rule, access])).toEqual([["Read(private/**)", "read"], ["Edit(locked/**)", "edit"]]);
    expect(closedForReading(denies)?.(join(project, "private/a"))).toBe("Read(private/**)");
    expect(closedForReading(denies)?.(join(project, "locked/a"))).toBeUndefined();
    expect(closedByName(denies ?? { root: project, read: [], edit: [] }, "edit")?.(join(project, "locked/a"))).toBe("Edit(locked/**)");
  });

  it("takes a rule saved after the first call", async () => {
    const manager = new PermissionManager(store);
    expect(await manager.savedFileDenies(project)).toBeUndefined();
    await new PermissionManager(store).addRulePersist({ pattern: "Read(late.txt)", action: "deny" }, { kind: "user" });
    expect(isolatedFileDenies(await manager.savedFileDenies(project)).map(each => each.rule)).toEqual(["Read(late.txt)"]);
  });

  it("gives extensions the rules of every open project, and absolute rules without one", async () => {
    const manager = new PermissionManager(store), other = join(root, "other");
    mkdirSync(other);
    await manager.addRulePersist({ pattern: "Read(key.txt)", action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: `Read(${root}/vault/**)`, action: "deny" }, { kind: "user" });
    bindExtensionFileDenies(() => manager.savedFileDeniesOfOpenProjects());
    const paths = () => extensionFileDenies().map(each => each.path).sort();
    expect(paths()).toEqual([`${root}/vault`]);
    for (const each of [project, other]) await manager.ensureProjectRulesLoaded(each);
    expect(paths()).toEqual([`${other}/key.txt`, `${project}/key.txt`, `${root}/vault`].sort());
  });
});

it("stops an extension only for its program or its whole folder", () => {
  const needed = [join(project, "server"), join(project, "server/run.js")];
  for (const open of ["Read(server/key.txt)", "Read(other/**)", "Edit(server/**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(open)), needed), open).not.toThrow();
  for (const closed of ["Read(server/**)", "Read(**/run.js)", "Read(**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(closed)), needed), closed).toThrow(closed);
});

it("finds the rule behind a refusal only where the output names the path", () => {
  const denies = deny("Read(key.txt)", "Edit(locked/**)");
  expect(rulesBehindRefusals("cat: key.txt: Operation not permitted", project, denies)).toEqual(["Read(key.txt)"]);
  expect(rulesBehindRefusals(`/bin/sh: ${project}/locked/a: Permission denied`, project, denies)).toEqual(["Edit(locked/**)"]);
  expect(rulesBehindRefusals("Error: EACCES: permission denied, open 'key.txt'", project, denies)).toEqual(["Read(key.txt)"]);
  expect(rulesBehindRefusals("cat: open.txt: Operation not permitted\nkey.txt", project, denies)).toEqual([]);
});

it.runIf(process.platform === "darwin")("means one file by a composed and a decomposed name", () => {
  const denies = deny("Read(비밀.txt)".normalize("NFC"));
  expect(closedForReading(denies)?.(join(project, "비밀.txt".normalize("NFD")))).toBeDefined();
});
