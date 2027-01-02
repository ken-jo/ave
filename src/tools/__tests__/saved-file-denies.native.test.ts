// One table of spellings for a saved `Read(...)` or `Edit(...)` deny: the file tools and an isolated command close the same files, and
// an ordinary command still runs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { t } from "../../i18n/index.js";
import { closedByName, closedForReading, savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { DECOMPOSED, FILES, MAC, requiredIsolation, withProject, write } from "./support/closed-file-project.js";

/** A relative rule also holds in a folder with brackets in its name. */
const BRACKETS = "ave-[id]-";
const SUB: readonly string[] = ["sub/secret.txt", "sub/other.md", "sub/deep/secret.txt"];

/** The rule's body, and the files of the project it closes. */
const SPELLINGS: readonly [string, (project: string) => string, readonly string[]][] = [
  ["a file", project => join(project, "sub/secret.txt"), ["sub/secret.txt"]],
  ["a folder", project => join(project, "sub"), SUB],
  ["folder/**", () => "sub/**", SUB],
  ["folder/*", () => "sub/*", SUB],
  ["*.txt", () => "*.txt", ["open.txt"]],
  ["**/secret.txt", () => "**/secret.txt", ["sub/secret.txt", "sub/deep/secret.txt"]],
  ["**/deep/*.txt", () => "**/deep/*.txt", ["sub/deep/secret.txt"]],
  ["one character", () => "sub/s?cret.txt", ["sub/secret.txt"]],
  ["one character that is not ASCII", () => "이름/비?.txt", ["이름/비밀.txt"]],
  ["a name that is not ASCII", () => "이름/비밀.txt", ["이름/비밀.txt"]],
  ["a name kept decomposed", () => "décor/été.txt".normalize("NFC"), [DECOMPOSED]],
  ["a name kept decomposed, in a pattern", () => "décor/ét*".normalize("NFC"), [DECOMPOSED]],
  ["another case outside ASCII", () => "DÉCOR/ÉTÉ.TXT".normalize("NFC"), MAC ? [DECOMPOSED] : []],
  ["another case outside ASCII, in a pattern", () => "DÉCOR/ÉT*".normalize("NFC"), MAC ? [DECOMPOSED] : []],
  ["a path that does not exist", () => "none/secret.txt", []],
  ["a link", () => "link.txt", ["sub/secret.txt"]],
  ["another case", () => "SUB/Secret.TXT", MAC ? ["sub/secret.txt"] : []],
  ["another case in a pattern", () => "SUB/Sec*.TXT", MAC ? ["sub/secret.txt"] : []],
  ["**/*", () => "**/*", FILES],
  ["**", () => "**", FILES],
  ["project/**", project => `${project}/**`, FILES],
  ["/**", () => "/**", FILES],
  ["/", () => "/", FILES],
  ["/*", () => "/*", FILES],
  ["the home folder/**", () => `${homedir()}/**`, []],
  ["the home folder/*", () => `${homedir()}/*`, []],
  ["/dev/**", () => "/dev/**", []],
];

/** These close the folder the command runs in. The Linux container cannot start there. */
const CLOSES_PROJECT: readonly string[] = ["**", "project/**", "/**", "/", "/*"];

/** Takes a temporary file, a here-document and its home into use. */
const ORDINARY = `cat <<X
word
X
PATH=/usr/bin:/bin perl -MFile::Temp=tempfile -e 'my ($f, $n) = tempfile(TMPDIR => 1); print $f "temp\\n"; close $f; open(F, "<", $n) or die $!; print <F>;
my $h = "$ENV{HOME}/own"; open(H, ">", $h) or die $!; print H "home\\n"; close H; open(H, "<", $h) or die $!; print <H>' && ls /usr/bin > /dev/null && echo done`;

describe.runIf(MAC || process.platform === "linux")("saved file denies in the isolation", () => {
  const isolation = requiredIsolation();

  it.for(SPELLINGS.flatMap(([name, body, closed]) => (["Read", "Edit"] as const).map(kind => [`${kind}: ${name}`, kind, body, closed] as const)))(
    "%s", async ([, kind, body, closed], test) => {
      if (!isolation.available) test.skip("The native confinement route is unavailable");
      await withProject(/^[/]/u.test(body("/")) && body("/") !== body("/x") ? "ave-id-" : BRACKETS, async (project, run) => {
        const rule = body(project);
        const denies = savedFileDenies(project, [{ pattern: `${kind}(${rule})`, action: "deny" }]);
        const tools = withLocalityDecision(() => {
          const judge = kind === "Read" ? closedForReading(denies) : closedByName(denies, "edit");
          return FILES.filter(file => judge?.(join(project, file)) !== undefined);
        });
        expect(tools, "file tools").toEqual(closed);
        if (!MAC && kind === "Read" && CLOSES_PROJECT.includes(rule.replace(project, "project"))) {
          expect(await run(kind, rule, ORDINARY)).toEqual({ output: t("sandboxPolicy.savedRuleClosesFolder", { rule: `Read(${rule})` }), isError: true, metadata: {} });
          return;
        }
        // The run's own home, its temp folder and /dev are not the person's files.
        const ordinary = await run(kind, rule, ORDINARY);
        expect(ordinary.output).toMatch(/word\s+temp\s+home\s+done/u);
        expect(ordinary).toMatchObject({ isError: false, metadata: { sandboxed: true } });
        // Inline, so that a closed script does not decide.
        const probe = FILES.map((file, index) => `${kind === "Read" ? `cat "$d/${file}" > /dev/null` : write(`"$d/${file}"`)} 2> /dev/null && echo open-${index}`);
        const result = await run(kind, rule, `d=.; ${probe.join("; ")}; true`);
        expect(FILES.filter((_, index) => !result.output.includes(`open-${index}`)), result.output).toEqual(closed);
        if (kind === "Edit") expect(FILES.filter(file => readFileSync(join(project, file), "utf8") === "kept\n")).toEqual(closed);
      });
    });

  it.for([["Read", "sub/secret.txt"], ["Read", "**/secret.txt"], ["Edit", "sub/secret.txt"], ["Edit", "**/secret.txt"]] as const)(
    "names %s(%s), and the file is not reached under another name", async ([kind, rule], test) => {
      if (!isolation.available) test.skip("The native confinement route is unavailable");
      await withProject(BRACKETS, async (project, run) => {
        const commands = kind === "Read"
          ? ["cat $d/secret.txt", "mv $d/secret.txt moved.txt && cat moved.txt", "ln $d/secret.txt hard.txt && cat hard.txt", "cp $d/secret.txt copy.txt && cat copy.txt"]
          : [write("$d/secret.txt"), "rm $d/secret.txt", "mv $d/secret.txt moved.txt", "ln $d/secret.txt hard.txt", "mv -f open.txt $d/secret.txt"];
        for (const command of commands) {
          const result = await run(kind, rule, `d=sub; ${command}`);
          expect(result, command).toMatchObject({ isError: true, metadata: { sandboxed: true } });
          expect(result.output, command).not.toContain("kept");
          expect(result.output, command).toContain(`${kind}(${rule})`);
          expect(readFileSync(join(project, "sub/secret.txt"), "utf8"), command).toBe("kept\n");
        }
        const open = await run(kind, rule, kind === "Read" ? "cat sub/other.md" : `cat sub/secret.txt && ${write("sub/other.md")}`);
        expect(open).toMatchObject({ isError: false, output: expect.stringContaining("kept") });
      });
    });

  it("keeps the folder of a closed file where it is", async test => {
    if (!isolation.available) test.skip("The native confinement route is unavailable");
    await withProject(BRACKETS, async (_project, run) => {
      for (const rule of ["sub/secret.txt", "**/deep/*.txt"]) {
        const result = await run("Read", rule, `d=sub; mv ${rule.startsWith("**") ? "$d/deep" : "$d"} away && cat away/secret.txt`);
        expect(result, rule).toMatchObject({ isError: true });
        expect(result.output, rule).not.toContain("kept");
      }
    });
  });

  /** Ave judges the operands of `mv` by their paths, so the rows move and read through a program, as a script would. */
  const program = (body: string): string => `PATH=/usr/bin:/bin perl -e 'my ($t, $h) = ($ENV{TMPDIR}, $ENV{HOME}); ${body}'`;
  const rename = (from: string, to: string): string => `rename("${from}", "${to}") or warn "moved: $!\\n";`;
  /** The rule's body, the moves of a folder above the closed `conf/a/key.txt`, and where the file would then be. */
  const MOVES: readonly (readonly [string, string, string])[] = [
    ["conf/*/key.txt", rename("conf/a", "other"), "other/key.txt"],
    ["conf/*/key.txt", rename("conf/a", "conf/b/a2"), "conf/b/a2/key.txt"],
    ["conf/**/key.txt", rename("conf/a", "other"), "other/key.txt"],
    ["con*/a/key.txt", rename("conf", "other"), "other/a/key.txt"],
    ["**/key.txt", rename("conf/a", "$t/q"), "$t/q/key.txt"],
    ["**/key.txt", rename("conf", "$h/q"), "$h/q/a/key.txt"],
    ["**/k*.txt", `${rename("conf/a", "$t/q")} symlink("$t/q", "conf/a");`, "conf/a/key.txt"],
    ["conf/a/key.txt", rename("conf", "other"), "other/a/key.txt"],
  ];
  it.for(MOVES.flatMap(([rule, move, now]) => (["Read", "Edit"] as const).map(kind => [`${kind}(${rule}): ${move}`, kind, rule, move, now] as const)))(
    "keeps the folders of a closed file in their place: %s", async ([, kind, rule, move, now], test) => {
      if (!isolation.available) test.skip("The native confinement route is unavailable");
      await withProject("ave-moves-", async (project, run) => {
        for (const [file, text] of [["conf/a/key.txt", "closed\n"], ["conf/b/open.txt", "open\n"], ["src/a/x.txt", "x\n"]] as const) {
          mkdirSync(dirname(join(project, file)), { recursive: true });
          writeFileSync(join(project, file), text);
        }
        const use = (path: string) => kind === "Read" ? `cat "${path}"` : write(`"${path}"`);
        const moved = await run(kind, rule, program(`${move} open(F, "${kind === "Read" ? "<" : ">>"}", "${now}") or die "opened: $!\\n"; ${kind === "Read" ? "print <F>" : 'print F "x"'};`));
        expect(moved).toMatchObject({ isError: true, metadata: { sandboxed: true } });
        expect(moved.output).toContain("moved: ");
        expect(moved.output).toContain("opened: ");
        expect(moved.output).not.toContain("closed\n");
        // The next command of the conversation finds it closed too, wherever it is.
        const next = await run(kind, rule, `for f in $(find . -name key.txt); do ${use("$f")}; done; true`);
        expect(next.output).not.toContain("closed\n");
        expect(readFileSync(join(project, "conf/a/key.txt"), "utf8")).toBe("closed\n");
        // Folders without a closed file are moved as ever, and so is what lies beside it.
        expect(await run(kind, rule, "mv src/a src/b && cat src/b/x.txt && mv conf/b src/c && mkdir conf/new && mv conf/new conf/old")).toMatchObject({ isError: false });
      });
    });

  it.runIf(MAC)("keeps every folder of a large entry in its place, and moves those beside it", async test => {
    if (!isolation.available) test.skip("The native confinement route is unavailable");
    await withProject("ave-many-", async (project, run) => {
      for (let index = 0; index < 401; index++) {
        mkdirSync(join(project, `packages/p${index}`), { recursive: true });
        writeFileSync(join(project, `packages/p${index}/key.txt`), "closed\n");
      }
      mkdirSync(join(project, "src/a"), { recursive: true });
      const moved = await run("Read", "**/key.txt", program(`${rename("packages/p7", "$t/q")} ${rename("packages", "other")} ${rename("sub/deep", "sub/b")} print "end";`));
      expect(moved.output.match(/moved: /gu)).toHaveLength(2);
      expect(await run("Read", "**/key.txt", "mv src/a src/b && mkdir packages/new && rmdir sub/b 2>/dev/null; ls packages/new src/b")).toMatchObject({ isError: false });
    });
  });

  it("holds a rule that closes hundreds of files", async test => {
    if (!isolation.available) test.skip("The native confinement route is unavailable");
    await withProject("ave-hundreds-", async (project, run) => {
      mkdirSync(join(project, "many"));
      for (let index = 0; index < 600; index++) writeFileSync(join(project, `many/${index}.key`), "closed\n");
      const shown = await run("Read", "**/*.key", "cat many/0.key many/599.key; cat open.txt; echo end");
      expect(shown.output).toMatch(/kept\s+end/u);
      expect(shown.output).not.toContain("closed\n");
    });
  });
});
