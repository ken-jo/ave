import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { closedPathsBelow, closedPathsListed } from "../closed-file-folders.js";
import { newLookUpRound } from "../kept-pattern-look-up.js";
import { placesBeyondWindowsLimit, closedFileNotices, closeWindowsFiles } from "../windows-closed-files.js";
import { closedFilesNamedByCommand, heldFolderNotices, isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";

describe.runIf(process.platform === "win32")("closed files of an isolated command on Windows", () => {
  let project: string;
  beforeEach(() => { project = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-win-closed-"))); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(project, { recursive: true, force: true }); });
  const write = (...names: readonly string[]) => {
    for (const name of names) { mkdirSync(join(project, name, ".."), { recursive: true }); writeFileSync(join(project, name), "made up"); }
  };
  const deniesOf = (...rules: readonly string[]) => isolatedFileDenies(savedFileDenies(project, rules.map(pattern => ({ pattern, action: "deny" as const }))));
  const close = (rules: readonly string[], over: Partial<Parameters<typeof closeWindowsFiles>[0]> = {}) => closeWindowsFiles({
    denies: deniesOf(...rules), secretsClosedIn: undefined, own: [], allowRead: [], allowWrite: [project], floorPierces: [], signal: new AbortController().signal, ...over,
  });
  const rowsOf = (result: Awaited<ReturnType<typeof close>>) => result.rows
    .map(row => { const { path, access, reason } = row as { path: string; access: string; reason: string }; return `${access} ${reason} ${path.slice(project.length + 1)}`; }).sort();

  it("closes what a rule names and what a pattern finds, brackets in names included", async () => {
    write("a/key.txt", "app/[id]/Key.TXT", "a/open.md", "keep/one.md");
    const result = await close(["Read(**/key.txt)", "Edit(keep/**)", "Read(later/none.txt)"]);
    expect(rowsOf(result)).toEqual(["denied user-deny a\\key.txt", "denied user-deny app\\[id]\\Key.TXT", "denied user-deny later\\none.txt", "ro protected-name keep"]);
    expect(result.foundBeyondLimit).toBeUndefined();
  });

  it("finds what a pattern names in a project reached by a link or a short name", async () => {
    write("a long folder name/a/key.txt");
    const real = join(project, "a long folder name"), link = join(project, "by-link");
    symlinkSync(real, link, "junction");
    const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${real}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
    for (const root of [link, short, real.toUpperCase()]) {
      const denies = isolatedFileDenies(savedFileDenies(root, [{ pattern: "Read(a/*.txt)", action: "deny" }, { pattern: "Read(**/key.txt)", action: "deny" }]));
      for (const deny of [denies.filter(({ rule }) => rule === "Read(a/*.txt)"), denies.filter(({ rule }) => rule !== "Read(a/*.txt)")]) {
        expect(rowsOf(await close([], { denies: deny, allowWrite: [root] })).map(row => row.toLowerCase()), `${root} ${deny[0]?.rule}`)
          .toEqual(["denied user-deny a long folder name\\a\\key.txt"]);
      }
    }
  });

  it("looks in folders that may only be read, for what is closed for reading alone", async () => {
    write("lib/key.txt", "work/key.txt");
    const over = { allowRead: [join(project, "lib")], allowWrite: [join(project, "work")] };
    expect(rowsOf(await close(["Read(**/key.txt)"], over))).toEqual(["denied user-deny lib\\key.txt", "denied user-deny work\\key.txt"]);
    expect(rowsOf(await close(["Edit(**/key.txt)"], over))).toEqual(["ro protected-name work\\key.txt"]);
  });

  it("takes a folder that a rule closes out of the granted ones, and keeps the run's own open under it", async () => {
    write("lib/a.txt", "run/own/b.txt");
    const result = await close(["Read(lib/**)", "Read(run/**)"], { own: [join(project, "run/own")], allowRead: [join(project, "lib"), join(project, "run/own")] });
    expect(result.allowRead).toEqual([join(project, "run/own")]);
    expect(rowsOf(result)).toEqual(["denied read-boundary run", "denied user-deny lib"]);
  });

  it("holds rules that name a path past the limit, then patterns up to it, and says how many they found", async () => {
    write(...Array.from({ length: 410 }, (_, at) => `many/${at}.key`));
    const result = await close(["Read(one.txt)", "Read(many/*.key)"]);
    expect(result.rows).toHaveLength(400);
    expect(rowsOf(result)).toContain("denied user-deny one.txt");
    expect(result.foundBeyondLimit).toBe(410);
    expect(await placesBeyondWindowsLimit(deniesOf("Read(many/*.key)"), project)).toBe(410);
    expect(await placesBeyondWindowsLimit(deniesOf("Read(many/1*.key)"), project)).toBeUndefined();
    const named = await close(Array.from({ length: 401 }, (_, at) => `Read(no/${at}.txt)`));
    expect([named.rows.length, named.foundBeyondLimit]).toEqual([401, undefined]);
  }, 60_000);

  it("closes every secret file with nobody there, and refuses past the limit", async () => {
    write(".env", "sub/.env.local", "sub/.env.example", "open.md");
    expect(rowsOf(await close([], { secretsClosedIn: project }))).toEqual(["denied user-deny .env", "denied user-deny sub\\.env.local"]);
    write(...Array.from({ length: 400 }, (_, at) => `many/${at}/.env`));
    await expect(close([], { secretsClosedIn: project })).rejects.toThrow(t("sandboxPolicy.tooManySecretFiles"));
  }, 60_000);

  it("keeps what was listed when the time for patterns runs out, and ends with the caller's signal", async () => {
    write("a/key.txt", "b/key.txt");
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("late", "TimeoutError")));
    expect((await close(["Read(**/key.txt)", "Read(named.txt)"])).foundBeyondLimit).toBeDefined();
    expect(rowsOf(await close(["Read(**/key.txt)", "Read(named.txt)"]))).toContain("denied user-deny named.txt");
    timeout.mockRestore();
    const top = project.replaceAll("\\", "/"), round = newLookUpRound(), signal = new AbortController().signal, denies = deniesOf("Read(**/key.txt)");
    const found = await closedPathsBelow(top, denies, signal, round);
    expect(found).toHaveLength(2);
    expect(await closedPathsListed(top, denies, signal, round)).toEqual(found);
    await expect(close(["Read(**/key.txt)"], { signal: AbortSignal.abort(new Error("stopped")) })).rejects.toThrow("stopped");
  });

  it("does not close a link that only a pattern finds, and closes the target of one that a rule names", async () => {
    write("real/open.txt");
    symlinkSync(join(project, "real"), join(project, "x.link"), "junction");
    expect(rowsOf(await close(["Read(*.link)"]))).toEqual([]);
    expect(rowsOf(await close(["Read(x.link/**)"]))).toContain("denied user-deny real");
  });

  it("says which closed file the output of a failed command names, in any language and broken over lines", () => {
    const closed = [{ rule: "Read(a/key.txt)", path: `${project.replaceAll("\\", "/")}/a/key.txt` }, { path: `${project.replaceAll("\\", "/")}/.env` }];
    const says = (output: string, failed = true) => closedFileNotices(output, project, closed, undefined, failed);
    const rule = t("sandboxPolicy.closedFileNamed", { rule: "Read(a/key.txt)", path: join(project, "a\\key.txt") });
    const whole = join(project, "A\\KEY.txt");
    expect(says(`Get-Content : '${whole.slice(0, 20)}\r\n${whole.slice(20)}' 경로에 대한 액세스가 거부되었습니다.`)).toEqual([rule]);
    expect(says("type: .\\a\\key.txt: denied")).toEqual([rule]);
    expect(says("type .env")).toEqual([t("sandboxPolicy.secretFilesClosed", { paths: ".env" })]);
    expect(says(`${whole}.bak and b\\key.txt`)).toEqual([]);
    expect(says(whole, false)).toEqual([]);
  });

  it("compares closed paths and the command's own words in one spelling", () => {
    write("sub/key.txt", "sub/Key2.txt");
    const spelled = (name: string) => `${project.replaceAll("\\", "/")}/${name}`;
    const rule = "Read(sub/key.txt)", by = { rule, path: spelled("sub/key.txt") };
    const held = { closed: [by], heldBy: (path: string) => path.endsWith("key.txt") ? by : undefined } as unknown as Parameters<typeof heldFolderNotices>[2];
    expect(heldFolderNotices(`type: ${join(project, "SUB\\key.txt")}: Permission denied`, project, held, false)).toEqual([t("sandboxPolicy.savedRuleRefused", { rule })]);
    expect(closedFilesNamedByCommand("Access is denied.", "type SUB\\KEY.txt", project, held, { failed: true, translated: false }))
      .toEqual([t("sandboxPolicy.closedFileNamed", by)]);
  });
});
