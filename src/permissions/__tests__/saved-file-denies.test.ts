import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldersOfClosedFiles } from "../closed-file-folders.js";
import { PermissionManager } from "../permission-manager.js";
import { assertExtensionFoldersOpen, bindExtensionFileDenies, closedByName, closedForReading, extensionFileDenies, isolatedFileDenies,
  mayTellTranslated, rulesBehindRefusals, savedFileDenies, savedRulesNotHeldReason } from "../rules/scoped-rule-matcher.js";

let root: string;
let project: string;
let store: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-file-denies-")));
  project = join(root, "project");
  store = join(root, "permissions.json");
  mkdirSync(project);
});
afterEach(() => { bindExtensionFileDenies(async () => []); rmSync(root, { recursive: true, force: true }); });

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

  it("moves no decision by reading the same rules again, and moves it when they changed", async () => {
    await new PermissionManager(store).addRulePersist({ pattern: "WebFetch(domain:example.test)", action: "allow" }, { kind: "user" });
    await new PermissionManager(store).addRulePersist({ pattern: "Read(one.txt)", action: "deny" }, { kind: "project", projectCwd: project });
    // Saving into a file this manager has not read leaves it to be read at the next question.
    const manager = new PermissionManager(store);
    await manager.addRulePersist({ pattern: "WebFetch(domain:example.test)", action: "allow" }, { kind: "user" });
    await manager.ensureProjectRulesLoaded(project);
    const epoch = manager.getPolicyEpoch();
    await manager.savedFileDenies(project);
    await manager.savedFileDeniesOfProjects([project]);
    writeFileSync(join(project, "one.txt"), "");
    await manager.savedFileDenies(project);
    expect(manager.getPolicyEpoch()).toBe(epoch);
    await new PermissionManager(store).addRulePersist({ pattern: "Read(two.txt)", action: "deny" }, { kind: "user" });
    await manager.savedFileDenies(project);
    expect(manager.getPolicyEpoch()).not.toBe(epoch);
  });

  it("gives extensions the rules of every known project in a process that has opened none", async () => {
    const manager = new PermissionManager(store), other = join(root, "other");
    mkdirSync(other);
    await manager.addRulePersist({ pattern: "Read(key.txt)", action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: `Read(${root}/vault/**)`, action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: "Read(**/own.txt)", action: "deny" }, { kind: "project", projectCwd: other });
    const closed = async (known: string[]) => {
      const started = new PermissionManager(store);
      bindExtensionFileDenies(() => started.savedFileDeniesOfProjects(known));
      return (await extensionFileDenies()).map(each => each.path).sort();
    };
    // A project with rules of its own counts although nothing names it.
    expect(await closed([])).toEqual([`${other}/**/own.txt`, `${other}/key.txt`, `${root}/vault`].sort());
    expect(await closed([project])).toEqual([`${other}/**/own.txt`, `${other}/key.txt`, `${project}/key.txt`, `${root}/vault`].sort());
  });
});

it("stops an extension only for its program or its whole folder", () => {
  const needed = [join(project, "server"), join(project, "server/run.js")];
  for (const open of ["Read(server/key.txt)", "Read(other/**)", "Edit(server/**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(open)), needed), open).not.toThrow();
  for (const closed of ["Read(server/**)", "Read(**/run.js)", "Read(**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(closed)), needed), closed).toThrow(closed);
});

it("finds the rule behind a refusal only where the output names the path", () => {
  const denies = deny("Read(key.txt)", "Edit(locked/**)");
  expect(rulesBehindRefusals("cat: key.txt: Operation not permitted", project, denies, false)).toEqual(["Read(key.txt)"]);
  expect(rulesBehindRefusals(`/bin/sh: ${project}/locked/a: Permission denied`, project, denies, false)).toEqual(["Edit(locked/**)"]);
  expect(rulesBehindRefusals("Error: EACCES: permission denied, open 'key.txt'", project, denies, false)).toEqual(["Read(key.txt)"]);
  expect(rulesBehindRefusals("cat: open.txt: Operation not permitted\nkey.txt", project, denies, false)).toEqual([]);
  // The same refusal as a program tells it in Korean.
  writeFileSync(join(project, "key.txt"), "");
  const korean = "cat: key.txt: 명령을 허용하지 않음";
  expect(rulesBehindRefusals(korean, project, denies, true)).toEqual(["Read(key.txt)"]);
  expect(rulesBehindRefusals(korean, project, denies, false)).toEqual([]);
  expect(rulesBehindRefusals("key.txt\ncat: open.txt: 명령을 허용하지 않음", project, denies, true)).toEqual([]);
  rmSync(join(project, "key.txt"));
  expect(rulesBehindRefusals("cat: key.txt: 그런 파일이나 디렉터리가 없습니다", project, denies, true)).toEqual([]);
  expect([{ LANG: "ko_KR.UTF-8" }, { LANG: "ko_KR.UTF-8", LC_ALL: "C" }, { LANG: "en_US.UTF-8" }, {}].map(env => mayTellTranslated(true, env))).toEqual([true, false, false, false]);
  expect(mayTellTranslated(false, { LANG: "ko_KR.UTF-8" })).toBe(false);
});

it.runIf(process.platform === "darwin")("means one file by a composed and a decomposed name", () => {
  const denies = deny("Read(비밀.txt)".normalize("NFC"));
  expect(closedForReading(denies)?.(join(project, "비밀.txt".normalize("NFD")))).toBeDefined();
});

describe("a command without isolation", () => {
  const decide = async (command: string, rule: string, runsSandboxed = false, mode: "strict" | "auto" | "allow" = "allow") => {
    const manager = new PermissionManager(store);
    await manager.addRulePersist({ pattern: rule, action: "deny" }, { kind: "user" });
    await manager.ensureProjectRulesLoaded(project);
    manager.setMode(mode);
    return manager.checkDetailed("bash", "builtin", "shell", null, {
      projectRulesCwd: project, invocationCwd: project, ruleSubject: { kind: "shell", dialect: "bash", command, cwd: project }, shellExecution: { runsSandboxed } });
  };

  it.each(["strict", "auto", "allow"] as const)("is refused when it names a closed file, in the mode %s", async mode => {
    for (const command of ["cat key.txt", "cat ./key.txt | wc -l", "mv key.txt other.txt", "cp key.txt other.txt", `cat ${project}/key.txt`, "echo x > key.txt"]) {
      const decision = await decide(command, "Read(key.txt)", false, mode);
      expect(decision, command).toMatchObject({ decision: "deny", reason: expect.stringContaining("Read(key.txt)") });
    }
    for (const command of ["echo x > key.txt", "rm key.txt", "mv other.txt key.txt"]) {
      const decision = await decide(command, "Edit(key.txt)", false, mode);
      expect(decision, command).toMatchObject({ decision: "deny", reason: expect.stringContaining("Edit(key.txt)") });
    }
  });

  it("is judged as before when it names none, or only reads what is closed for changing", async () => {
    for (const [command, rule] of [["cat other.txt", "Read(key.txt)"], ["cat key.txt", "Edit(key.txt)"]] as const) {
      expect((await decide(command, rule)).reason ?? "", command).not.toContain("saved rule");
    }
  });

  it.runIf(process.platform !== "win32")("is left to the isolation when it runs in one", async () => {
    expect((await decide("cat key.txt", "Read(key.txt)", true)).reason ?? "").not.toContain("saved rule");
  });
});

it("puts the rule into its messages as it is written", () => {
  expect(savedRulesNotHeldReason(["Read(**/*.md)"])).toMatch(/[^{]Read\(\*\*\/\*\.md\)[^}]/u);
  expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny("Read(**)")), [join(project, "run.js")])).toThrow(/[^{]Read\(\*\*\)[^}].*run\.js(?!\})/u);
});

it.skipIf(process.platform === "win32")("finds the folders of closed files where the rule can meet a write folder, and reads no other", async () => {
  const beside = join(root, "beside");
  for (const folder of [join(project, "a/b"), join(beside, "c")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "key.txt"), "");
  }
  const look = async (rule: string) => foldersOfClosedFiles(isolatedFileDenies(deny(rule)), [project, beside], new AbortController().signal);
  const reads = vi.spyOn(fs, "readdirSync");
  syncBuiltinESMExports();
  try {
    expect(await look("Read(**/key.txt)")).toEqual({ folders: [join(project, "a"), join(project, "a/b")], wholly: [] });
    expect(reads.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(beside))).toEqual([]);
  } finally {
    reads.mockRestore();
    syncBuiltinESMExports();
  }
  expect((await look(`Read(${root}/**/key.txt)`)).folders).toEqual([join(beside, "c"), join(project, "a"), join(project, "a/b")]);
});
