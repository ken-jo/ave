import fs, { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { t } from "../../i18n/index.js";
import { foldersOfClosedFiles } from "../closed-file-folders.js";
import { PermissionManager } from "../permission-manager.js";
import { projectRulesDirectory } from "../rules/project-rule-files.js";
import { assertExtensionFoldersOpen, denyCovers, bindExtensionFileDenies, closedByName, closedFilesNamedByCommand, closedForReading, extensionFileDenies, isolatedFileDenies,
  heldFolderNotices, mayTellTranslated, ruleClosingFolder, rulesBehindRefusals, savedFileDenies, savedRulesNotHeldReason, unfinishedLookUpNotices } from "../rules/scoped-rule-matcher.js";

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

  it("takes a rule on a share only where that is a place, and only to close", async () => {
    const add = (pattern: string, action: "allow" | "deny") => new PermissionManager(store).addRulePersist({ pattern, action }, { kind: "user" });
    await expect(add("Edit(//host/share/x)", "allow")).rejects.toThrow("Edit(//host/share/x)");
    if (process.platform === "win32") await expect(add("Read(//host/share/**)", "deny")).resolves.not.toThrow();
    else await expect(add("Read(//host/share/**)", "deny")).rejects.toThrow("Read(//host/share/**)");
  });

  it("takes no hand-written Read allow into force, and says why", async () => {
    const row = { pattern: "Read(notes/**)", action: "allow" };
    writeFileSync(store, JSON.stringify({ version: 1, mode: "strict", updatedAt: new Date().toISOString(), rules: [row] }));
    const manager = new PermissionManager(store);
    await manager.loadRulesFromFile();
    await manager.ensureProjectRulesLoaded(project);
    expect((await manager.listScopedRules()).rules).toContainEqual(expect.objectContaining({ ...row, invalidReason: "read-takes-deny" }));
  });

  it.each(["Read(~/x)", "Read(a[bc].txt)", "Edit(a{b,c})", "Read(a/../b)", "Read(//host)", "Read(//h*st/x)", "Read(//?/x)", "Read(//localhost/c$/x)", "Read(a//b)", "Read(//host/x//y)"])("refuses %s, which no side could hold", async pattern => {
    await expect(new PermissionManager(store).addRulePersist({ pattern, action: "deny" }, { kind: "user" })).rejects.toThrow();
  });

  it.runIf(process.platform === "linux").each(["Read(/**/key.txt)", "Edit(/*/**/key.txt)"])("refuses %s on Linux, which looks a pattern up at each start", async pattern => {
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

  it.each(["user", "project"] as const)("gives no answer, and names the file, when the %s rules cannot be read", async scope => {
    await new PermissionManager(store).addRulePersist({ pattern: "Read(user.txt)", action: "deny" }, { kind: "user" });
    await new PermissionManager(store).addRulePersist({ pattern: "Read(own.txt)", action: "deny" }, { kind: "project", projectCwd: project });
    const folder = projectRulesDirectory(dirname(store)), file = scope === "user" ? store : join(folder, fs.readdirSync(folder)[0] ?? "");
    const running = new PermissionManager(store);
    expect(await running.savedFileDenies(project)).toBeDefined();
    writeFileSync(file, "{ not json");
    // For one that had read them, and for one that starts now.
    for (const manager of scope === "user" ? [running, new PermissionManager(store)] : [new PermissionManager(store)]) {
      await expect(manager.savedFileDenies(project)).rejects.toThrow(file);
      await expect(manager.savedFileDeniesOfProjects([])).rejects.toThrow(file);
    }
    await expect(running.savedFileDeniesOfProjects([])).rejects.toThrow(file);
  });

  it("gives extensions the rules of every known project in a process that has opened none", async () => {
    const manager = new PermissionManager(store), other = join(root, "other");
    mkdirSync(other);
    await manager.addRulePersist({ pattern: "Read(key.txt)", action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: `Read(${root.replaceAll("\\", "/")}/vault/**)`, action: "deny" }, { kind: "user" });
    await manager.addRulePersist({ pattern: "Read(**/own.txt)", action: "deny" }, { kind: "project", projectCwd: other });
    const closed = async (known: string[]) => {
      const started = new PermissionManager(store);
      bindExtensionFileDenies(() => started.savedFileDeniesOfProjects(known));
      return (await extensionFileDenies()).map(each => written(each.path)).sort();
    };
    // Windows has one file under both cases of a name, and rules are written with forward slashes.
    const written = (path: string) => process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
    const own = [`${other}/**/own.txt`, `${other}/key.txt`, `${root}/vault`].map(written);
    // A project with rules of its own counts although nothing names it, and once although two places name it.
    expect(await closed([])).toEqual([...own].sort());
    expect(await closed([other])).toEqual([...own].sort());
    expect(await closed([project])).toEqual([...own, written(`${project}/key.txt`)].sort());
  });
});

it("stops an extension only for its program or its whole folder", () => {
  const needed = [join(project, "server"), join(project, "server/run.js")];
  for (const open of ["Read(server/key.txt)", "Read(other/**)", "Edit(server/**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(open)), needed), open).not.toThrow();
  for (const closed of ["Read(server/**)", "Read(**/run.js)", "Read(**)"]) expect(() => assertExtensionFoldersOpen(isolatedFileDenies(deny(closed)), needed), closed).toThrow(closed);
});

it("closes a file also by the names under which Windows programs open it", () => {
  const own = process.platform;
  for (const [rule, file] of [["Read(private/key.txt)", "private/key.txt"], ["Read(**/*.pem)", "a/b.pem"], ["Read(private)", "private/deep/a.txt"]] as const) {
    const denies = savedFileDenies(project, [{ pattern: rule, action: "deny" }]), [folder = "", ...rest] = file.split("/");
    const spellings = [`${file}.`, `${file} `, `${file}. .`, `${file}::$DATA`, `${folder}./${rest.join("/")}`].filter(each => rule !== "Read(**/*.pem)" || each.startsWith(file));
    for (const platform of ["win32", "darwin"] as const) for (const spelling of spellings) {
      const path = `${project}/${spelling}`, label = `${platform}: ${rule} for ${JSON.stringify(spelling)}`;
      const byName = closedByName(denies), [deny] = isolatedFileDenies(denies);
      if (!byName || !deny) throw new Error("no rule");
      // `Read(private)` closes whatever lies below, however the last name is spelled.
      const closed = platform === "win32" || rule === "Read(private)" && spelling.startsWith("private/");
      setProcessPlatform(platform);
      try { expect([byName(path) !== undefined, denyCovers(deny, path)], label).toEqual([closed, closed]); } finally { setProcessPlatform(own); }
    }
  }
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
    for (const command of ["cat key.txt", "cat ./key.txt | wc -l", "mv key.txt other.txt", "cp key.txt other.txt", `cat ${project.replaceAll("\\", "/")}/key.txt`, `cat "${join(project, "key.txt")}"`, "echo x > key.txt"]) {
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
    expect(await look("Read(**/key.txt)")).toMatchObject({ folders: [join(project, "a"), join(project, "a/b")], wholly: [], unfinished: [] });
    expect(reads.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(beside))).toEqual([]);
  } finally {
    reads.mockRestore();
    syncBuiltinESMExports();
  }
  expect((await look(`Read(${root}/**/key.txt)`)).folders).toEqual([join(beside, "c"), join(project, "a"), join(project, "a/b")]);
  const shared = await foldersOfClosedFiles(isolatedFileDenies(deny("Read(/**/key.txt)")), [realpathSync(tmpdir()), project], new AbortController().signal);
  expect(shared.folders).toEqual([join(project, "a"), join(project, "a/b")]);
});

it.skipIf(process.platform === "win32")("names the rule and the closed file when a folder could not be moved", async () => {
  const held = (rule: string) => foldersOfClosedFiles(isolatedFileDenies(deny(rule)), [project], new AbortController().signal);
  mkdirSync(join(project, "a/b"), { recursive: true });
  writeFileSync(join(project, "a/b/key.txt"), "");
  const refused = "mv: rename a to c: Operation not permitted", path = join(project, "a/b/key.txt");
  for (const rule of ["Read(**/key.txt)", "Read(a/b/key.txt)"])
    expect(heldFolderNotices(refused, project, await held(rule), false)).toEqual([t("sandboxPolicy.closedFileHoldsFolder", { rule, path })]);
  expect(heldFolderNotices("mv: cannot move 'a' to 'c': Device or resource busy", project, await held("Read(**/key.txt)"), false)).toHaveLength(1);
  expect(heldFolderNotices("mv: a: 명령을 허용하지 않음", project, await held("Read(**/key.txt)"), true)).toHaveLength(1);
  expect(heldFolderNotices("mv: rename c to d: Operation not permitted", project, await held("Read(**/key.txt)"), false)).toEqual([]);
  for (let index = 0; index < 401; index++) {
    mkdirSync(join(project, `many/${index}`), { recursive: true });
    writeFileSync(join(project, `many/${index}/key.txt`), "");
  }
  mkdirSync(join(project, "many/free"));
  expect(heldFolderNotices("mv: rename many/free to many/e: Operation not permitted", project, await held("Read(**/key.txt)"), false))
    .toEqual([t("sandboxPolicy.foldersHeldAsWhole", { rule: "Read(**/key.txt)", path: join(project, "many") })]);
});

it.skipIf(process.platform === "win32")("names a closed file that only the failed command names", async () => {
  for (const folder of ["sub", "other"]) { mkdirSync(join(project, folder)); writeFileSync(join(project, folder, "key.txt"), ""); }
  const held = await foldersOfClosedFiles(isolatedFileDenies(deny("Read(sub/*.txt)")), [project], new AbortController().signal);
  const say = (command: string, { output = "mv: cannot create special file 'new.txt': Operation not permitted", failed = true } = {}) =>
    closedFilesNamedByCommand(output, command, project, held, { failed, translated: false });
  const named = [t("sandboxPolicy.closedFileNamed", { rule: "Read(sub/*.txt)", path: join(project, "sub/key.txt") })];
  for (const command of ["mv sub/key.txt new.txt", "d=sub; mv $d/key.txt new.txt", `mv "$\{d}/key.txt" new.txt`, "(cd . && ln ./sub/key.txt new.txt)"]) expect(say(command), command).toEqual(named);
  for (const command of ["mv other/key.txt new.txt", "mv key.txt new.txt", "echo sub key.txt", "mv $d new.txt"]) expect(say(command), command).toEqual([]);
  const linked = "ln: failed to create hard link 'hard.txt' => 'sub/key.txt': Invalid cross-device link";
  expect(say("ln $d/key.txt hard.txt", { output: linked })).toEqual(named);
  // The program tells another file of that name.
  expect(say("d=other; ln $d/key.txt hard.txt", { output: linked.replace("sub/", "other/") })).toEqual([]);
  expect(say("ln other/key.txt hard.txt", { output: linked.replace("sub/", "other/") })).toEqual([]);
  expect(rulesBehindRefusals(linked, project, deny("Read(sub/*.txt)"), false)).toEqual([]);
  expect(say("mv sub/key.txt new.txt", { failed: false })).toEqual([]);
  expect(say("mv sub/key.txt new.txt", { output: "mv: no such option" })).toEqual([]);
  expect(ruleClosingFolder(deny("Read(**)"), project)).toBe("Read(**)");
  expect([deny("Read(**/*)"), deny("Edit(**)"), deny("Read(sub/**)")].map(each => ruleClosingFolder(each, project))).toEqual([undefined, undefined, undefined]);
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("holds a folder whose names can be listed but not entered, and looks through the rest", async () => {
  const shut = join(project, "shut");
  mkdirSync(join(shut, "inner"), { recursive: true });
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src/a.pem"), "");
  chmodSync(shut, 0o644);
  try {
    const look = (rule: string) => foldersOfClosedFiles(isolatedFileDenies(deny(rule)), [project], new AbortController().signal);
    for (const rule of ["Read(src/*.pem)", "Read(**/*.pem)"]) for (let start = 0; start < 2; start++) {
      const { folders } = await look(rule);
      expect(folders, rule).toEqual(expect.arrayContaining([join(project, "src"), shut, join(shut, "inner")]));
    }
  } finally { chmodSync(shut, 0o755); }
});

it.skipIf(process.platform === "win32")("goes on from where a look-up ran out of time, and says so once", async () => {
  for (let index = 0; index < 300; index++) mkdirSync(join(project, `wide/${index}`), { recursive: true });
  writeFileSync(join(project, "wide/299/key.txt"), "");
  await new Promise(resolve => setTimeout(resolve, 80));
  const look = () => foldersOfClosedFiles(isolatedFileDenies(deny("Read(**/key.txt)")), [project], new AbortController().signal);
  const list = fs.readdirSync, late = new AbortController();
  let listed = 0;
  const reads = vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof list>) => {
    if (++listed === 200) late.abort(new DOMException("too late", "TimeoutError"));
    return list(...args);
  }) as typeof list);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(late.signal);
  syncBuiltinESMExports();
  try {
    const first = await look();
    expect(first).toMatchObject({ wholly: [project], unfinished: [{ rule: "Read(**/key.txt)", path: project }] });
    expect([unfinishedLookUpNotices(first), unfinishedLookUpNotices(first)]).toEqual([[t("sandboxPolicy.lookUpUnfinished", { rule: "Read(**/key.txt)", path: project })], []]);
    const before = listed;
    expect(await look()).toMatchObject({ folders: [join(project, "wide"), join(project, "wide/299")], wholly: [] });
    expect(listed - before).toBeLessThanOrEqual(302 - 199);
  } finally {
    reads.mockRestore();
    timeout.mockRestore();
    syncBuiltinESMExports();
  }
});
