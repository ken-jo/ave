import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { type LocalPathVerdict, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import { withPowerShellErrorLines } from "../../shared/powershell-error-text.js";
import { closedPathsBelow, closedPathsListed } from "../closed-file-folders.js";
import * as readDenyGlob from "../linux-read-deny-glob.js";
import { newLookUpRound } from "../kept-pattern-look-up.js";
import { rankMxcFilesystem } from "../mxc-windows.js";
import { buildPolicyModel, policyGrantRow, requiredWriteDenyRow } from "../policy-model.js";
import { placesBeyondWindowsLimit, closedFileNotices, closeWindowsFiles } from "../windows-closed-files.js";
import { closedByName, closedFilesNamedByCommand, heldFolderNotices, isolatedFileDenies, ruleClosingFolder, savedFileDenies } from "../rules/scoped-rule-matcher.js";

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
    expect(rowsOf(result)).toEqual(["denied user-deny a\\key.txt", "denied user-deny app\\[id]\\Key.TXT", "denied user-deny later", "ro protected-name keep"]);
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
    const named = await close(Array.from({ length: 401 }, (_, at) => `Read(many/${at}.txt)`));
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

  it("closes what a link leads to, whether a rule names the link or a pattern finds it, and counts it for the limit", async () => {
    write("real/open.txt", "config/dev.local", "a/private/x.txt", "other/y.txt");
    symlinkSync(join(project, "real"), join(project, "x.link"), "junction");
    expect(rowsOf(await close(["Read(*.link)"]))).toEqual(["denied user-deny real"]);
    expect(rowsOf(await close(["Read(x.link/**)"]))).toContain("denied user-deny real");
    mkdirSync(join(project, "b"));
    symlinkSync(join(project, "config"), join(project, "b/private"), "junction");
    expect(rowsOf(await close(["Read(**/private/**)"]))).toEqual(["denied user-deny a\\private", "denied user-deny config"]);
    expect(rowsOf(await close(["Edit(**/private/**)"]))).toEqual(["ro protected-name a\\private", "ro protected-name config"]);
    // What lies in no folder of the command needs no row; a whole folder of the command is left open and told.
    const over = { allowWrite: [join(project, "b")] };
    expect([(await close(["Read(**/private/**)"], over)).rows, (await close(["Read(**/private/**)"], over)).foundBeyondLimit]).toEqual([[], undefined]);
    const whole = await close(["Read(b/pri*)"], { allowWrite: [project, join(project, "config")] });
    expect([whole.rows, whole.foundBeyondLimit]).toEqual([[], 1]);
    write(...Array.from({ length: 400 }, (_, at) => `many/${at}.link`));
    const past = await close(["Read(**/*.link)"]);
    expect([past.rows.length, past.foundBeyondLimit]).toEqual([400, 401]);
  }, 60_000);

  it.each([
    ["a network drive", "readlink", (): string => "\\\\made-up\\share"],
    ["a folder without access", "lstat", () => { throw Object.assign(new Error("made up"), { code: "EACCES" }); }],
  ] as const)("stops no command for a named place on %s that lies in none of its folders, and names the rule for one in them", async (_, lookUp, answer) => {
    write("in/open.txt", "out/open.txt", "real/open.txt");
    for (const folder of ["in", "out"]) symlinkSync(join(project, "real"), join(project, folder, "far"), "junction");
    const real = localFs[lookUp].bind(localFs) as (verdict: LocalPathVerdict) => never;
    vi.spyOn(localFs, lookUp).mockImplementation(verdict => verdict.path.toLowerCase().endsWith("\\far") ? answer() as never : real(verdict));
    const over = { allowWrite: [join(project, "in")] };
    for (const rule of ["out/far/key.txt", "out/far/**"]) {
      expect((await close([`Read(${rule})`, `Edit(${rule})`, "Read(in/open.txt)"], over)).rows, rule).toHaveLength(1);
    }
    for (const rule of ["Read(in/far/key.txt)", "Edit(in/far/**)"]) await expect(close([rule], over), rule).rejects.toThrow(rule);
    await expect(close(["Edit(in/far/**)"], { allowRead: [join(project, "in")], allowWrite: [] })).resolves.toMatchObject({ rows: [] });
    const judged = savedFileDenies(project, [{ pattern: "Read(out/far/key.txt)", action: "deny" }]);
    expect(ruleClosingFolder(judged, project)).toBeUndefined();
    expect(withLocalityDecision(() => closedByName(judged)?.(`${project.replaceAll("\\", "/")}/out/far/key.txt`))).toBe("Read(out/far/key.txt)");
  });

  it("looks at each folder once for a start, for patterns and secret files and with the repository around the project", async () => {
    write("a/one.key", "a/b/c/.env", "d/open.md");
    const walks = vi.spyOn(readDenyGlob, "expandReadDenyGlobLinuxSteps"), round = newLookUpRound();
    const over = { round, secretsClosedIn: project, denies: isolatedFileDenies(savedFileDenies(project.replace(/^[A-Z]/u, drive => drive.toLowerCase()), [{ pattern: "Read(**/*.key)", action: "deny" }])) };
    const first = await close([], over);
    expect(rowsOf(first)).toEqual(["denied user-deny a\\b\\c\\.env", "denied user-deny a\\one.key"]);
    expect(rowsOf(await close([], { ...over, around: { reads: [join(project, "..")], writes: [] } }))).toEqual(rowsOf(first));
    expect(walks).toHaveBeenCalledTimes(1);
    // The next start sees what is new.
    write("d/two.key");
    expect(rowsOf(await close([], { ...over, round: newLookUpRound() }))).toContain("denied user-deny d\\two.key");
  });

  it("stops no command for a rule on a share, unless the project lies there, and opens nothing on it", async () => {
    write("open.txt");
    const looks = (["lstat", "readlink", "realpathNative", "stat", "exists"] as const).map(name => vi.spyOn(localFs, name));
    for (const rule of ["Read(//made-up/share/key.txt)", "Edit(//made-up/share/**)", "Read(//made-up/share/*.key)"]) {
      expect((await close([rule, "Read(open.txt)"])).rows, rule).toHaveLength(1);
      expect(ruleClosingFolder(savedFileDenies(project, [{ pattern: rule, action: "deny" }]), project)).toBeUndefined();
    }
    for (const rule of ["Read(//made-up/share/key.txt)", "Edit(//made-up/share/a/**)"]) {
      await expect(close([rule], { allowWrite: ["\\\\made-up\\share"] }), rule).rejects.toThrow(rule);
    }
    expect(looks.flatMap(look => look.mock.calls.map(([verdict]) => verdict.path)).filter(path => /^[\\/]{2}/u.test(path))).toEqual([]);
    const judged = savedFileDenies(project, [{ pattern: "Read(//made-up/share/**)", action: "deny" }]);
    expect(withLocalityDecision(() => closedByName(judged)?.("//made-up/share/a/key.txt"))).toBe("Read(//made-up/share/**)");
  });

  it("takes a place without a drive as one on the project's drive", async () => {
    write("key.txt", "open.txt");
    const rule = `Read(${project.slice(2).replaceAll("\\", "/")}/key.txt)`;
    expect(rowsOf(await close([rule]))).toEqual(["denied user-deny key.txt"]);
    expect((await close(["Read(/ave-made-up/none.txt)", rule])).closed.map(each => each.rule)).toContain(rule);
    await expect(close(["Read(/**)"])).resolves.toMatchObject({ allowWrite: [] });
    expect(ruleClosingFolder(savedFileDenies(project, [{ pattern: "Read(/**)", action: "deny" }]), project)).toBe("Read(/**)");
  });

  /** What the container is given for the command, or why it is given nothing. */
  const listsOf = async (rules: readonly string[], over: Parameters<typeof close>[1] = {}) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const { rows, allowWrite } = await close(rules, over);
    const { denied, readonly } = rankMxcFilesystem(buildPolicyModel({ floors: [requiredWriteDenyRow(join(project, "tool\\settings.json")), ...rows],
      userGrants: [], extensionManifests: [], launchGrants: allowWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true)) }));
    const inside = (paths: readonly string[]) => paths.map(path => path.startsWith(project) ? path.slice(project.length + 1) : path).sort();
    return { denied: inside(denied), readonly: inside(readonly) };
  };

  it("keeps no command from starting for the way a rule spells a place, or for one that is not there", async () => {
    write("real/key.txt");
    symlinkSync(join(project, "real"), join(project, "link"), "junction");
    symlinkSync(join(project, "gone"), join(project, "broken"), "junction");
    const absent = [..."QRSTUVWXYZ"].find(letter => !existsSync(`${letter}:\\`));
    for (const [path, place] of [["link/**", "real"], ["link", "real"], ["LINK/key.txt", "real\\key.txt"], ["REAL/KEY.txt", "real\\key.txt"], ["real/key.txt.", "real\\key.txt"],
      ["link/new/x.txt", "real\\new"], ["later/x/y.txt", "later"], ["tool/made-up.txt", "tool"], ["broken/**", "gone"], ["real/key.txt/below.txt", ""], ["link/key.txt/x/**", ""], ...(absent === undefined ? [] : [[`${absent}:/x/y.txt`, ""] as const])] as const) {
      const closed = place === "" ? [] : [place];
      expect((await listsOf([`Read(${path})`])).denied, `Read(${path})`).toEqual(closed);
      const { denied, readonly } = await listsOf([`Edit(${path})`]);
      expect([...denied, ...readonly], `Edit(${path})`).toEqual(closed);
    }
  });

  it("tells the container of a file among the system's programs, which it may read without a grant", async () => {
    const file = join(process.env.SystemRoot ?? "", "win.ini"), spelled = file.replaceAll("\\", "/");
    expect((await listsOf([`Read(${spelled})`])).denied.map(path => path.toLowerCase())).toEqual([file.toLowerCase()]);
    expect((await listsOf([`Edit(${spelled})`])).denied).toEqual([]);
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
    expect(says("+ Get-Content a\\ke\r\n   y.txt\r\n+ ~~~")).toEqual([rule]);
    expect(says("+ Get-Content b\\a\\ke\r\ny.txt\r\n+ ~~~")).toEqual([]);
    const linked = [{ rule: "Read(link/**)", path: `${project.replaceAll("\\", "/")}/link`, at: join(project, "a") }];
    for (const name of ["link\\key.txt", "a\\key.txt"]) expect(closedFileNotices(`type: ${name}: denied`, project, linked, undefined, true), name).toHaveLength(1);
    const records = (...lines: readonly string[]) => `out\r\n#< CLIXML\r\n<Objs Version="1.1.0.1">${lines.map(line => `<S S="Error">${line}_x000D__x000A_</S>`).join("")}</Objs>`;
    expect(says(withPowerShellErrorLines(records("Get-Content : 1", "+ Get-Content a\\key.txt", "+ ~~~")))).toEqual([rule]);
    expect(withPowerShellErrorLines(records("a &amp;lt; _x005F_x000D_", "b"))).toBe("out\r\na &lt; _x000D_\r\nb\r\n");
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
