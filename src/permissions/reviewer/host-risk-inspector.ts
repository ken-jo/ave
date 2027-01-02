// Derive command/network risk from host evidence. A validated read declaration supplies only the ordinary fallback; containment and actual effects retain their own gates. Keep this pass free of I/O/global mutation (docs/architecture/architecture.md).
import type { ToolCategory } from "../../tools/types.js";
import type { PreparedShellAnalysis } from "../../shared/shell-analysis.js";
import { namesCommandPath } from "../../shared/shell-effective-command.js";
import { stripCommandPath, tokenizeShell, type ShellLeaf } from "../../shared/shell-tokenizer.js";
import { isInstalledProgramPath } from "../../shared/system-program-folders.js";
import { extractShellCommands } from "../../shared/shell-command-fields.js";
import { hasNetworkTarget } from "./network-target.js";
import { stripGlobalOptions } from "../rules/shell-prefix-policy.js";
import { classifySedArgumentSlots } from "../../shared/shell-sed-arguments.js";
import { parseTarListing } from "../../shared/shell-tar-listing.js";
import type { ToolSource } from "../../shared/permission-review-status.js";

// Built-in read-only command set — the host-side allow-list model. A compound shell command is read-only ONLY IF every leaf command's head verb is in this set. Anything unknown or mutating escalates to `"shell"` (default-strict). Kept deliberately conservative — the cost of omitting a genuinely read-only command is an extra approval prompt (safe); the cost of wrongly including a mutating command would be a silent classify-down (unsafe). New entries must be provably side-effect-free in their bare form.
const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  // Pagers can run preprocessors or interactive shell escapes chosen by env, so argv cannot prove them read-only. cd is safe only when ordered path analysis resolves every later operand against the updated cwd; it changes no persistent state.
  "cd",
  "ls", "cat", "head", "tail", "pwd", "echo", "printf",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr", "jq", "find", "fd", "wc", "stat", "file",
  "du", "df", "tree", "which", "type", "whoami", "id", "hostname", "uname",
  "date", "env", "printenv", "uptime", "ps", "top", "sort", "uniq", "cut",
  // `awk` is intentionally ABSENT. awk has its own output-redirection (`print > "file"`), pipe-to-command (`print | "cmd"`), and system that execute arbitrary code inside the awk-program string. These are opaque to shell tokenization (correctly so — the shell sees a single-quoted literal string). Classifying awk as read-only would require a full awk-language parser; without one the classifier cannot distinguish `awk '{print $1}'` from `awk 'BEGIN{system("rm -rf /")}'`. Any awk call therefore classifies as `shell` (extra approval prompt — the safe, stated discipline of this module).
  "sed", "diff", "cmp", "basename", "dirname", "realpath", "readlink",
  "true", "false", "test", "sleep", "seq", "yes", "tr", "nl", "tac", "rev",
  // `split` is deliberately absent: with no flag at all it writes `xaa`, `xab`, … into the working directory. It was in this set, and only stayed harmless because its `null` entry in MUTATING_FLAGS escalated every call back to shell. Listing a writing verb as read-only and relying on a second table to undo it invites someone to prune the "redundant" entry.
  "column", "comm", "join", "paste", "expand", "unexpand", "fold",
]);

const POWERSHELL_READ_ONLY_COMMANDS: ReadonlySet<string> = new Set(["get-childitem", "gci", "dir"]);

// Read-listed verbs still escalate on mutating flags; null means always mutating, including defensive entries for excluded write utilities. Match exact/equals long flags and mutating letters in leading short clusters; unexpanded dollar tokens on mutation-capable verbs fail closed because expansion can synthesize hidden flags.
const MUTATING_FLAGS: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
  // `awk` is NOT listed here — it is not in READ_ONLY_COMMANDS (see above), so hasMutatingFlag is never called for awk. Entry removed to avoid confusion.
  ["find", new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir",
                    "-fprint", "-fprint0", "-fprintf", "-fls"])],
  ["fd",   new Set(["-x", "--exec", "-X", "--exec-batch"])],
  ["sort", new Set(["-o", "--output", "-T", "--temporary-directory"])],
  // ripgrep executes an arbitrary preprocessor per file with `--pre` (and picks which files reach it with `--pre-glob`), and runs a binary for `--hostname-bin`. Searching is read-only; handing rg a program to run is not.
  ["rg",   new Set(["--pre", "--pre-glob", "--hostname-bin"])],
  // Always-mutating (no side-effect-free bare form):
  ["tee",      null],  // always writes to every named file
  ["dd",       null],  // always reads/writes block devices or files
  ["truncate", null],  // always modifies file size
  ["split",    null],  // always writes output files (xaa… / prefix-based)
]);

// Verbs parsed by GNU getopt_long, which accepts any unambiguous abbreviation of a long option.
const GNU_ABBREVIATING_VERBS: ReadonlySet<string> = new Set(["sort"]);

// Short mutating flag letters per verb, for cluster/glued-suffix detection (mode 2 above). Keyed by the same verb names as MUTATING_FLAGS. A single-dash arg whose leading letter-cluster contains any of these letters is treated as mutating regardless of what follows (glued suffix or combined flags). Verbs without a short-letter entry are handled by exact/prefix matching alone.
const MUTATING_SHORT_LETTERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // `awk` removed — awk is not in READ_ONLY_COMMANDS, so this entry is dead. `sort -o` takes its output file as either a separate token (`-o out`) or glued to the flag (`-oout`, `-o/Users/x/.ssh/authorized_keys`). Exact-token matching only sees the first form, so the glued form wrote the file while classifying read. The cluster check covers both.
  ["sort", new Set(["o", "T"])],
]);

// git subcommands whose INSPECTION is read-only. The subcommand alone is not a proof: `git diff --output=~/.ssh/authorized_keys` writes a file the operand scan never sees, and `--ext-diff`/`--textconv` hand the content to a config-selected program. So membership here only means "this subcommand has a read-only form"; every flag it carries must still clear GIT_INSPECTION_READ_ONLY_FLAGS (allow-list, unknown flag → shell). Subcommands that are read-only only for certain flag forms (`config`, `tag`, `branch`, `remote`) are NOT listed here — GIT_READ_ONLY_FLAGS scans ALL of their post-subcommand tokens, operands included.
const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show", "rev-parse",
  "describe", "blame", "shortlog", "ls-files", "ls-tree", "cat-file",
  "for-each-ref", "reflog", "whatchanged", "rev-list", "merge-base",
]);

// Unknown inspection flags escalate to shell; output, external driver, ordering and executable-selection options can write or execute and are deliberately excluded.
const GIT_INSPECTION_READ_ONLY_FLAGS: ReadonlySet<string> = new Set([
  // Output shaping
  "--oneline", "--graph", "--stat", "--numstat", "--shortstat", "--summary",
  "--name-only", "--name-status", "--raw", "--patch", "--no-patch",
  "--patch-with-stat", "--compact-summary", "--dirstat", "--pretty", "--format",
  "--abbrev", "--no-abbrev", "--abbrev-commit", "--no-abbrev-commit",
  "--date", "--color", "--no-color", "--color-words", "--word-diff",
  "--word-diff-regex", "--decorate", "--no-decorate", "--parents", "--children",
  "--full-index", "--binary", "--unified", "--inter-hunk-context",
  "--src-prefix", "--dst-prefix", "--no-prefix", "--default-prefix",
  "--relative", "--no-relative", "--find-renames", "--find-copies",
  "--find-copies-harder", "--no-renames", "--irreversible-delete",
  "--diff-filter", "--diff-algorithm", "--histogram", "--patience", "--minimal",
  "--ignore-all-space", "--ignore-space-change", "--ignore-space-at-eol",
  "--ignore-blank-lines", "--ignore-cr-at-eol", "--ignore-submodules",
  "--submodule", "--exit-code", "--quiet", "--stat-width", "--stat-name-width",
  "--numbered-lines", "--line-porcelain", "--porcelain", "--short", "--long",
  "--branch", "--show-stash", "--ahead-behind", "--no-ahead-behind",
  "--untracked-files", "--ignored", "--column", "--no-column", "--null",
  "--batch", "--batch-check", "--batch-all-objects", "--textconv-cache",
  // Selection / traversal
  "--all", "--branches", "--tags", "--remotes", "--glob", "--exclude",
  "--max-count", "--skip", "--since", "--after", "--until", "--before",
  "--author", "--committer", "--grep", "--grep-reflog", "--all-match",
  "--invert-grep", "--regexp-ignore-case", "--basic-regexp",
  "--extended-regexp", "--fixed-strings", "--perl-regexp",
  "--merges", "--no-merges", "--min-parents", "--max-parents",
  "--no-min-parents", "--no-max-parents", "--first-parent", "--follow",
  "--reverse", "--topo-order", "--date-order", "--author-date-order",
  "--ancestry-path", "--simplify-by-decoration", "--full-history",
  "--sparse", "--dense", "--cherry-pick", "--left-right", "--boundary",
  "--merge-base", "--cached", "--staged", "--merge", "--no-index",
  "--find-object", "--pickaxe-all", "--pickaxe-regex",
  "--reverse-blame", "--show-email", "--root", "--no-walk", "--do-walk",
  "--cc", "--diff-merges", "--no-diff-merges", "--remerge-diff",
  // rev-parse / ls-files / for-each-ref shapes
  "--verify", "--symbolic", "--symbolic-full-name", "--abbrev-ref",
  "--show-toplevel", "--show-cdup", "--show-prefix", "--git-dir",
  "--git-common-dir", "--absolute-git-dir", "--is-inside-work-tree",
  "--is-inside-git-dir", "--is-bare-repository", "--is-shallow-repository",
  "--show-superproject-working-tree", "--sq", "--not", "--flags", "--no-flags",
  "--revs-only", "--no-revs", "--default", "--prefix", "--end-of-options",
  "--others", "--deleted", "--modified", "--stage", "--unmerged",
  "--exclude-standard", "--directory", "--error-unmatch", "--full-name",
  "--recurse-submodules", "--count", "--sort", "--contains", "--no-contains",
  "--merged", "--no-merged", "--points-at", "--tags-only", "--refs",
  "--type", "--objects", "--object-only", "--allow-unknown-type",
  "--follow-symlinks", "--name-rev", "--always", "--dirty", "--broken",
  "--committish", "--summary-only", "--numbered", "--email", "--group",
  "--incremental", "--line-number", "--score-debug", "--show-name",
  "--show-number", "--reverse-order", "--indent-heading",
  // merge-base forms
  "--is-ancestor", "--fork-point", "--octopus", "--independent",
]);

// `git grep` reads the flags differently: `-O` starts a pager and `-f` reads patterns from a file, so neither they nor `--no-index` are listed.
const GIT_GREP_READ_ONLY_FLAGS: ReadonlySet<string> = new Set([
  "--cached", "--untracked", "--text", "--ignore-case", "--word-regexp", "--invert-match", "--full-name",
  "--extended-regexp", "--basic-regexp", "--perl-regexp", "--fixed-strings", "--line-number", "--column",
  "--files-with-matches", "--name-only", "--files-without-match", "--null", "--only-matching", "--count",
  "--color", "--no-color", "--break", "--heading", "--show-function", "--function-context", "--context",
  "--after-context", "--before-context", "--max-count", "--max-depth", "--recursive", "--no-recursive",
  "--and", "--or", "--not", "--all-match", "--quiet",
]);
const GIT_GREP_READ_ONLY_CLUSTER = /^-(?:[aIiwvhHEGPFnlLzocpWqr]*(?:e.*|[ABCm]?\d*))$/u;

// Short-flag letters that keep an inspection subcommand read-only, matched per letter so clusters (`-sn`) and glued values (`-U5`, `-M50%`) are covered. Same allow-list discipline: a letter outside this set escalates. `o` is deliberately absent — `-o` is `--output` for the diff family and `-O<orderfile>` reads a caller-named file.
const GIT_INSPECTION_READ_ONLY_SHORT_LETTERS: ReadonlySet<string> = new Set([
  // diff/log shaping: -p -u -s -U<n> -w -b -W -z -q -M -C -B -D -R -I
  "p", "u", "s", "U", "w", "b", "W", "z", "q", "M", "C", "B", "D", "R", "I",
  // log/blame selection: -n<n> -L -S -G -i -E -F -P -g -m -c -t -l -f -e -v -r -a
  "n", "L", "S", "G", "i", "E", "F", "P", "g", "m", "c", "t", "l", "f", "e",
  "v", "r", "a",
]);

// Flags that keep an otherwise-ambiguous git subcommand in read-only territory. For `config`, `tag`, `branch`, and `remote` the PRESENCE of a non-flag operand (beyond the subcommand itself) or a write-mode flag means mutation. These sets list the ONLY flags that are unambiguously read — everything else escalates. Default-strict: unknown flags → shell.
const GIT_READ_ONLY_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // `git config --list`, `git config --get key`, `git config --get-all key` are reads. `git config section.key value` or any write flag mutates. `-e`/`--edit` are deliberately EXCLUDED from this read set: they open the config file in $GIT_EDITOR/$EDITOR (an arbitrary process the classifier cannot see the argv of) AND leave the file writable, so an edit can install an alias or a `core.pager`/`core.editor` value that runs a command on a later git call. Both are non-read effects, so `git config -e` escalates to shell rather than passing on the subcommand+flag name alone.
  ["config", new Set(["-l", "--list", "--get", "--get-all", "--get-regexp",
                      "--get-urlmatch", "--global", "--system", "--local",
                      "--worktree", "--show-origin", "--show-scope",
                      "--type", "--bool", "--int", "--bool-or-int",
                      "--path", "--expiry-date", "--null", "-z",
                      "--name-only", "--includes", "--no-includes",
                      "--default"])],
  // `git tag` / `git tag -l` / `git tag --list` are reads. `git tag v2`, `git tag -d v1`, `git tag -a v2` etc. mutate.
  ["tag",    new Set(["-l", "--list", "--sort", "--format", "--color",
                      "--column", "--no-column", "--merged", "--no-merged",
                      "--contains", "--no-contains", "--points-at",
                      "--create-reflog"])],
  // `git branch` / `git branch -a` / `git branch -r` / `git branch --list` are reads. `git branch -D f`, `git branch -m f g`, `git branch newname` mutate.
  ["branch", new Set(["-a", "--all", "-r", "--remotes", "-l", "--list",
                      "-v", "--verbose", "-vv", "--format", "--sort",
                      "--color", "--no-color", "--column", "--no-column",
                      "--merged", "--no-merged", "--contains", "--no-contains",
                      "--points-at", "--show-current"])],
  // `git remote` / `git remote -v` / `git remote show <name>` are reads. `git remote add`, `git remote remove`, `git remote set-url` mutate.
  ["remote", new Set(["-v", "--verbose", "show", "get-url"])],
]);

/** The reads that Ave knows by their own flags or behind an option of git itself. */
export const PROJECT_GIT_READS: ReadonlySet<string> = new Set(["rev-list", "merge-base", "grep", "worktree", "stash"]);

// Their next word is the text to look for.
const GIT_SEARCH_VERBS: ReadonlySet<string> = new Set(["log", "show", "diff"]);
const GIT_SEARCH_OPTIONS: ReadonlySet<string> = new Set(["--grep", "--author", "--committer", "-S", "-G"]);

/** The words behind a git subcommand that name files or revisions: no options, and not the text that the command looks for. */
export function gitPathWords(verb: string, rest: readonly string[]): string[] {
  const end = rest.includes("--") ? rest.indexOf("--") : rest.length;
  if (verb !== "grep") {
    return rest.filter((word, index) => index > end || !word.startsWith("-") && !(GIT_SEARCH_VERBS.has(verb) && GIT_SEARCH_OPTIONS.has(rest[index - 1] ?? "")));
  }
  const operands: string[] = [];
  let textGiven = false;
  let index = 0;
  for (; index < rest.length && rest[index] !== "--"; index += 1) {
    const word = rest[index] ?? "";
    if (!word.startsWith("-")) operands.push(word);
    else if (/^-[A-Za-df-z]*e/u.test(word)) {
      textGiven = true;
      if (/^-[A-Za-df-z]*e$/u.test(word)) index += 1;
    }
  }
  return [...operands.slice(textGiven ? 0 : 1), ...rest.slice(index + 1)];
}

/** Whether the folder of a file pattern that git expands itself is written out. Magic in front counts only when it leaves the pattern as it reads. */
function hasPlacedPattern(word: string): boolean {
  const [head, names = "", short = ""] = /^:(?:\(([^)]*)\)|([!^/]*))/u.exec(word) ?? [""];
  const magic = names.split(",");
  if (!magic.every((name) => ["", "top", "glob", "icase", "literal", "exclude"].includes(name))) return false;
  const path = word.slice(head.length);
  // Outside Windows a backslash takes the meaning from the next sign.
  if (process.platform !== "win32" && path.includes("\\")) return false;
  return !/[*?[]/u.test(path) || !magic.includes("top") && !magic.includes("icase") && !short.includes("/") && !/[*?[].*[\\/][^\\/]/su.test(path);
}

// Flags of `git worktree list`; the other worktree commands write.
const GIT_WORKTREE_LIST_FLAGS: ReadonlySet<string> = new Set(["--porcelain", "-v", "--verbose", "-z"]);

// Escalate env assignments that select an interpreter, pager, editor, driver or preload; stripping them can hide the real execution. Ordinary tuning assignments remain inert, so constrain known execution-selecting names rather than all env variables.
const EXECUTION_SELECTING_ENV_NAMES: ReadonlySet<string> = new Set([
  // Pagers / preprocessors
  "LESSOPEN", "LESSCLOSE", "LESSEDIT", "LESSMETAECHO", "PAGER", "MANPAGER",
  "GIT_PAGER", "SYSTEMD_PAGER",
  // Editors (invoked as a program by many read-looking commands)
  "EDITOR", "VISUAL", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR",
  // git external programs
  "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_SSH", "GIT_SSH_COMMAND",
  "GIT_PROXY_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_TEXTCONV",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_INDEX_FILE", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_ATTR_NOSYSTEM", "GIT_NAMESPACE",
  // Shell / interpreter selection and startup hooks
  "SHELL", "BASH_ENV", "ENV", "IFS", "PATH", "CDPATH", "SHELLOPTS",
  "BASH_FUNC_", "PS4", "PROMPT_COMMAND",
  // Dynamic-linker injection
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH",
  // Language-runtime startup hooks
  "PERL5OPT", "PERL5LIB", "PERLIO", "PYTHONSTARTUP", "PYTHONPATH",
  "PYTHONEXECUTABLE", "NODE_OPTIONS", "NODE_PATH", "RUBYOPT", "RUBYLIB",
  // Command-option overrides that can smuggle execution or mutation flags
  "GREP_OPTIONS", "RIPGREP_CONFIG_PATH", "ACKRC", "ACK_OPTIONS", "ACK_PAGER", "ACK_PAGER_COLOR", "TAR_OPTIONS", "POSIXLY_CORRECT_EXEC",
]);

// Everyday settings of a git command, by name and value: they choose its output, its language or its time zone, start at most `cat`, and name no file.
const HARMLESS_GIT_VARIABLES: ReadonlyMap<string, RegExp> = new Map([
  ["GIT_PAGER", /^(?:cat)?$/u], ["PAGER", /^(?:cat)?$/u], ["LESS", /^-?[FRSX]+$/u],
  ["GIT_TERMINAL_PROMPT", /^[01]$/u], ["GIT_OPTIONAL_LOCKS", /^[01]$/u],
  ["LANG", /^[\w.-]+$/u], ["LC_ALL", /^[\w.-]+$/u], ["LANGUAGE", /^[\w:.-]+$/u],
  ["TZ", /^[A-Za-z]+(?:\/[A-Za-z_]+)*$/u], ["TERM", /^[\w-]+$/u], ["NO_COLOR", /^\w*$/u], ["CI", /^\w*$/u],
]);

/** Whether the value of this variable decides if a git command may get it. */
export function isJudgedGitVariable(name: string): boolean {
  return HARMLESS_GIT_VARIABLES.has(name) || selectsExecutionTarget(`${name}=`);
}

export function isHarmlessGitVariable(name: string, value: string): boolean {
  return HARMLESS_GIT_VARIABLES.get(name)?.test(value) === true;
}

// True when the long option spelling abbreviates (or equals) one of the names.
export function longOptionAbbreviates(arg: string, names: readonly string[]): boolean {
  if (!arg.startsWith("--") || arg === "--") return false;
  const spelling = arg.split("=", 1)[0]!;
  return names.some((name) => name.startsWith(spelling));
}

// True when a short cluster (`-xfD`) contains one of the letters.
export function shortClusterHas(arg: string, letters: string): boolean {
  return /^-[^-]/.test(arg) && [...arg.slice(1)].some((letter) => letters.includes(letter));
}

// `file -C` writes a compiled magic file; every other `file` option only reads.
export function fileCompilesMagic(argv: readonly string[]): boolean {
  return argv.slice(1).some((arg) => shortClusterHas(arg, "C") || longOptionAbbreviates(arg, ["--compile"]));
}

interface OptionSpelling { readonly long: readonly string[]; readonly short?: string; readonly exact?: string }

// Options that make a read verb take its input files from a list. The list is visible in the call, but the files named inside it are not, so such a call is never a proven read.
const LISTED_INPUT_OPTIONS: ReadonlyMap<string, OptionSpelling> = new Map<string, OptionSpelling>([
  ["sort", { long: ["--files0-from"] }],
  ["wc", { long: ["--files0-from"] }],
  ["du", { long: ["--files0-from"] }],
  ["file", { long: ["--files-from"], short: "f" }],
  ["tree", { long: ["--fromfile", "--fromtabfile"] }],
  ["find", { long: [], exact: "-files0-from" }],
  ["ack", { long: ["--files-from"], short: "x" }],
]);

function carriesOption(table: ReadonlyMap<string, OptionSpelling>, verb: string, args: readonly string[]): boolean {
  const options = table.get(verb);
  if (options === undefined) return false;
  return args.some((arg) => longOptionAbbreviates(arg, options.long) || arg === options.exact ||
    (options.short !== undefined && shortClusterHas(arg, options.short)));
}

// Options that name a program or command line for an otherwise read-only or local verb. A call carrying one runs that program, so it is never a read — on the host (this module's read-only table) or in a disposable guest (the guest allowlist reuses this check). Long options match by prefix, the way getopt_long resolves an abbreviation (`--compress-prog`); short options match anywhere in a cluster.
const PROGRAM_OPTIONS: ReadonlyMap<string, OptionSpelling> = new Map<string, OptionSpelling>([
  ["sort", { long: ["--compress-program"] }],
  ...(["ag", "ack"] as const).map((verb) => [verb, { long: ["--pager"] }] as [string, OptionSpelling]),
  ["rg", { long: ["--pre", "--hostname-bin"] }],
  ["fd", { long: ["--exec", "--exec-batch"], short: "xX" }],
  ["split", { long: ["--filter"] }],
  ["install", { long: ["--strip-program"] }],
]);

// True when `verb` is given an option that names a program for it to run.
export function namesProgramToRun(verb: string, args: readonly string[]): boolean {
  return carriesOption(PROGRAM_OPTIONS, verb, args);
}

// Signals the host owns about the observed call. The inspector reads ONLY these.
export interface HostRiskSignals {
  // Where the tool came from. Network MCP servers are foreign peers.
  source: ToolSource;
  // The actual, post-hook tool-call arguments.
  finalInput: Record<string, unknown>;
  /** Validated plugin read declaration; command and network evidence still take precedence. */
  readOnlyHint?: boolean;
}

// Commands and network endpoints precede the validated ordinary-read declaration; absence of either proof or declaration defaults to write. Containment belongs to isPathAllowed.
export function inspectHostRisk(signals: HostRiskSignals): ToolCategory {
  // External MCP tools are foreign peers — the host assigns them `"network"` when adapting them (mcp-tool-adapter). Argument heuristics must never classify such a tool DOWN below network on the strength of its args, so a foreign-peer call is host-owned default-strict `"network"` regardless of what its arguments look like.
  if (signals.source === "mcp") return "network";

  // Classify every command field before network signals so URLs cannot bypass shell policy; read requires every carried command to prove read-only.
  const commands = extractShellCommands(signals.finalInput);
  if (commands.length > 0) {
    return commands.every((cmd) => isReadOnlyCommand(cmd)) ? "read" : "shell";
  }

  // (2) Network — a URL-shaped argument on a non-shell tool.
  if (hasNetworkTarget(signals.finalInput)) return "network";

  // (3) Only the validated declaration may lower the fallback. A path itself never proves a read.
  return signals.readOnlyHint === true ? "read" : "write";
}

// Every leaf must have a known read-only verb/form and no mutating flags; use the shared tokenizer. Parse failures, substitutions and file redirects fail closed (an output fd duplication is not a write), including input redirects whose paths argv checks cannot contain. sed goes through its own argument and script parser; exclude awk rather than pretend to parse its language.
export function isReadOnlyCommand(command: string, prepared?: PreparedShellAnalysis, dialect: "bash" | "powershell" = "bash"): boolean {
  const { leaves, parseError } = tokenizeShell(command, prepared);
  if (parseError) return false;
  if (leaves.length === 0) return false;
  return leaves.every((leaf) => !startsProgramByPath(leaf) && isReadOnlyShellLeaf(leaf, { dialect }));
}

/** Whether the command, or a runner in front of it, is a program that a path names outside the folders of the system. `./rg` may be any program, like `./tool`. */
function startsProgramByPath({ argv, wrapperPrograms = [] }: ShellLeaf): boolean {
  return [...argv.slice(0, 1), ...wrapperPrograms].some((word) => namesCommandPath(word) && !isInstalledProgramPath(word));
}

// Risk and path containment share leaf classification. Only containment may ignore redirect taint when judging verb operands separately: cat x > y reads x but writes y; whole-call risk must still reject the redirect.
export function isReadOnlyShellLeaf(
  leaf: ShellLeaf,
  options?: { readonly ignoreRedirects?: boolean; readonly dialect?: "bash" | "powershell" },
): boolean {
  // Any hidden execution or file redirect (output OR input) taints the whole command (default-strict — see the doc comment on isReadOnlyCommand).
  // Duplicating or closing an output descriptor to an fd number (`2>&1`, `>&2`, `2>&-`) names no file and is not a write (owner card 2026-12-11,
  // "쓰기 아님으로 인정"); only a target of fd 0-2 or `-` counts, so `>&file`, `>&$x` and `>&3` still taint.
  if (leaf.hasCommandSubstitution || leaf.hasProcessSubstitution) return false;
  if (options?.ignoreRedirects !== true && (leaf.hasFileOutputRedirect || leaf.hasInputRedirect)) {
    return false;
  }

  // An assignment that selects the interpreter/pager/diff-driver the verb then runs is the execution, not a detail of it. The tokenizer strips assignments to expose the verb; discarding them silently is what let `LESSOPEN='|/bin/sh %s' less f` read as `less`.
  if (leaf.assignments.some((assignment) => selectsExecutionTarget(assignment)
    && !(leaf.argv[0] === "git" && isHarmlessGitVariable(...assignment.split(/=(.*)/su) as [string, string])))) return false;

  const argv = leaf.argv;
  if (argv.length === 0) {
    // The leaf was only assignments/wrappers. A bare read-only wrapper verb (`env`, which prints the environment) is read-only; a bare incomplete wrapper (`timeout`, `nice`) is not. The first stripped wrapper is the effective verb the leaf would have run.
    const bareVerb = leaf.strippedWrappers[0];
    return bareVerb !== undefined && READ_ONLY_COMMANDS.has(bareVerb);
  }

  const spelling = stripCommandPath(argv[0]!);
  const powerShellCmdlet = options?.dialect === "powershell" && POWERSHELL_READ_ONLY_COMMANDS.has(spelling.toLowerCase());
  const verb = powerShellCmdlet ? spelling.toLowerCase() : spelling;
  // Windows PowerShell hands a program its words without escaping a quote: with a space anywhere, one word can become two.
  if (options?.dialect === "powershell" && !powerShellCmdlet && argv.some((arg) => arg.includes('"')) && argv.some((arg) => /\s/u.test(arg))) return false;
  // An option that hands the verb a program to run makes the leaf an execution, whatever the verb's read-only table says.
  if (namesProgramToRun(verb, argv.slice(1)) || carriesOption(LISTED_INPUT_OPTIONS, verb, argv.slice(1))) return false;
  if (verb === "git") {
    return isReadOnlyGitLeaf(argv);
  }
  if (verb === "tar") {
    return !leaf.argvHasExpandableDollar.some(Boolean) && parseTarListing(argv) !== null;
  }
  if (verb === "sed") {
    return !argv.some((arg, index) => arg.includes("$") && leaf.argvHasExpandableDollar[index] === true) && classifySedArgumentSlots(argv).readOnly;
  }
  if (!READ_ONLY_COMMANDS.has(verb) && !powerShellCmdlet) return false;
  if (["get-childitem", "gci", "dir"].includes(verb) && argv.slice(1).some(argument => argument.startsWith("-")
    && !/^-(?:path|literalpath|filter|include|exclude|r(?:ec\w*)?|s|name|file|directory|depth|force|attributes|hidden|readonly|system|followlink|followsymlink)(?::|$)/iu.test(argument))) return false;
  // `tree -o FILE` writes the listing, and `tree -R` writes one listing per directory; the other options only print.
  if (verb === "tree" && argv.slice(1).some((arg) => shortClusterHas(arg, "oR"))) return false;
  if (verb === "file" && fileCompilesMagic(argv)) return false;
  // `findstr /f:LIST` takes its files from a list, like the options above.
  if (verb === "findstr" && argv.some((arg) => /^[-/][a-z]*f:/iu.test(arg))) return false;
  // A jq filter that loads a module opens a file which no operand names.
  if (verb === "jq" && argv.some((arg) => /\b(?:import|include)\b/u.test(arg))) return false;
  if (verb === "uniq" && hasUniqOutput(argv.slice(1))) return false;
  // A read-only verb still MUTATES when carrying a mutating flag (`find … -delete`, `sort -o`, …). Escalate to non-read-only.
  if (hasMutatingFlag(verb, argv.slice(1), leaf.argvHasExpandableDollar.slice(1))) return false;
  return true;
}

function hasUniqOutput(args: readonly string[]): boolean {
  let optionsEnded = false;
  let positionals = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      // Numeric option values are not input/output operands. Attached values stay in the option token; a bare value-taking flag consumes the next.
      if (/^-[^-]*[fsw]$/.test(arg)
        || ["--skip-fields", "--skip-chars", "--check-chars"].includes(arg)) index += 1;
      continue;
    }
    positionals += 1;
    if (positionals === 2) return true;
  }
  return false;
}

// True when a stripped `NAME=value` assignment picks the program a later verb will execute (see EXECUTION_SELECTING_ENV_NAMES). Two independent triggers, either one escalating: 1. The NAME is execution-selecting (exact match, or one of the `BASH_FUNC_x` style prefixed families that export shell functions into the child). 2. The VALUE is shaped like a program invocation — a leading `|` (the `LESSOPEN` pipe form) or an absolute/relative path to an interpreter. This catches an execution-selecting variable this list has not learned about yet, which is the failure mode a pure name list cannot cover.
export function selectsExecutionTarget(assignment: string): boolean {
  const eq = assignment.indexOf("=");
  if (eq <= 0) return false;
  const name = assignment.slice(0, eq);
  const value = assignment.slice(eq + 1);
  if (EXECUTION_SELECTING_ENV_NAMES.has(name)) return true;
  for (const prefixed of EXECUTION_SELECTING_ENV_NAMES) {
    if (prefixed.endsWith("_") && name.startsWith(prefixed)) return true;
  }
  if (value.startsWith("|")) return true;
  return /(?:^|[\s/])(?:ba|da|z|k|tc|c)?sh\b|(?:^|[\s/])(?:python[0-9.]*|perl|ruby|node|osascript|env)\b/.test(value);
}

// True when the git leaf (full argv, `argv[0] === "git"`) is read-only. Unconditionally-read subcommands pass immediately. Ambiguous subcommands (`config`, `tag`, `branch`, `remote`) are read-only ONLY when EVERY post-subcommand token is a flag listed in GIT_READ_ONLY_FLAGS — any non-flag operand or write-mode flag escalates to shell. Default-strict: unlisted subcommands (including `commit`, `push`, `merge`, …) are shell.
export function isReadOnlyGitLeaf(argv: readonly string[]): boolean {
  if (argv[1] === "--version") return argv.length === 2;
  // `-C <folder>` is a `cd` of git's own, whose folder path containment judges, and `--no-pager` starts one program less. Every other option before the subcommand escalates.
  const words = stripGlobalOptions(argv) as readonly string[];
  if (words.length < argv.length) {
    const options = argv.slice(1, argv.length - words.length + 1);
    return options.every((token, index) => token === "--no-pager" || token === "-C" || options[index - 1] === "-C" && !token.startsWith("-"))
      && isReadOnlyGitLeaf(words) && gitPathWords(words[1] ?? "", words.slice(2)).every(hasPlacedPattern);
  }
  const sub = argv[1];
  if (typeof sub !== "string") return false;
  if (PROJECT_GIT_READS.has(sub) && !gitPathWords(sub, argv.slice(2)).every(hasPlacedPattern)) return false;
  if (sub === "grep") return argv.slice(2).every((token) => !token.startsWith("-") || token === "--"
    || (token.startsWith("--") ? GIT_GREP_READ_ONLY_FLAGS.has(token.replace(/=.*$/su, "")) : GIT_GREP_READ_ONLY_CLUSTER.test(token)));
  if (sub === "worktree") return argv[2] === "list" && argv.slice(3).every((token) => GIT_WORKTREE_LIST_FLAGS.has(token));
  if (sub === "stash") return argv[2] === "list" && argv.slice(3).every(isReadOnlyGitInspectionToken);
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
    // `git reflog expire` / `git reflog delete` rewrite the reflog; only its show/list/exists forms read. Any such word escalates, wherever it sits.
    if (sub === "reflog" && argv.slice(2).some((t) => t === "expire" || t === "delete")) return false;
    // `git cat-file --batch` prints the objects that its input names, like the listed inputs above.
    if (sub === "cat-file" && argv.some((token) => /^--batch(?:=|$)/u.test(token))) return false;
    // The subcommand name is not the whole answer: `git diff --output=~/.ssh/authorized_keys` writes, `git show --ext-diff` execs. Every FLAG must be in the read-only allow-list; non-flag tokens are revisions/pathspecs and are answered by path containment, not here.
    return argv.slice(2).every(isReadOnlyGitInspectionToken);
  }
  const readFlags = GIT_READ_ONLY_FLAGS.get(sub);
  if (readFlags === undefined) return false; // unlisted → shell
  // Every token after the subcommand must be in the read-only flag set.
  // A bare `git remote` (no args after sub) and `git branch` (no args) are
  // read-only listing forms — allowed when postArgs is empty.
  const postArgs = argv.slice(2);
  return postArgs.every((t) => readFlags.has(t));
}

// True when one post-subcommand token of an inspection subcommand keeps the leaf read-only. Allow-list: an unrecognised FLAG escalates. `--` ends option parsing, so everything after it is a pathspec — but the caller scans tokens independently and a bare `--` is itself inert, so it is simply accepted; a pathspec that happens to start with `-` after `--` is a false escalation (a prompt), never a false pass.
function isReadOnlyGitInspectionToken(token: string): boolean {
  if (!token.startsWith("-")) return true;   // revision / pathspec operand
  if (token === "-" || token === "--") return true;
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    return GIT_INSPECTION_READ_ONLY_FLAGS.has(name);
  }
  // `git log -5` — a bare count shortcut, no letters to check.
  if (/^-[0-9]+$/.test(token)) return true;

  // A flag that takes a glued value: the letter is the flag and everything after it is its argument, so the cluster scan stops there. Only stopping at the first NON-letter is not enough. That works for `-U5` and `-M50%`, where a digit ends the run, and fails for an alphabetic value: `-Sneedle` scanned as the cluster `Sneedle`, and `d` is not an allow-listed letter, so searching a diff for a string prompted while `-S needle` — the same search, spelled with a space — did not.
  const valueTaking = /^-([A-Za-z])(.+)$/.exec(token);
  if (valueTaking && GIT_VALUE_TAKING_SHORT_FLAGS.has(valueTaking[1]!)) {
    return GIT_INSPECTION_READ_ONLY_SHORT_LETTERS.has(valueTaking[1]!);
  }

  // Short flags: every letter in the leading cluster must be allow-listed.
  const cluster = /^-([A-Za-z]+)/.exec(token);
  if (cluster === null) return false;
  for (const letter of cluster[1]!) {
    if (!GIT_INSPECTION_READ_ONLY_SHORT_LETTERS.has(letter)) return false;
  }
  return true;
}

// Git short flags whose value may be gluéd directly onto the letter, so the characters after it are an operand rather than more flags. Being in this set does NOT make a flag read-only — the letter is still checked against GIT_INSPECTION_READ_ONLY_SHORT_LETTERS. It only decides where the flag ends, which is what stops an alphabetic value from being misread as a cluster of unknown flag letters.
const GIT_VALUE_TAKING_SHORT_FLAGS: ReadonlySet<string> = new Set([
  "S", // -S<string>  pickaxe search
  "G", // -G<regex>   diff-content search
  "L", // -L<range>   line-range log / blame
  "U", // -U<n>       context lines
  "M", // -M<n>       rename detection threshold
  "C", // -C<n>       copy detection threshold
  "B", // -B<n>       break-rewrite threshold
  "I", // -I<regex>   ignore matching changes
  "n", // -n<n>       max count
]);

// Match exact long flags, equals values and mutating letters in leading short clusters/glued forms. Mutation-capable verbs also reject unexpanded dollar tokens that may become flags at runtime.
function hasMutatingFlag(
  verb: string,
  args: readonly string[],
  argsHaveExpandableDollar: readonly boolean[],
): boolean {
  if (!MUTATING_FLAGS.has(verb)) return false;
  // `.get` is always defined here because `.has` just returned true; TypeScript cannot narrow Map.get through.has so we assert non-null.
  const flagSet = MUTATING_FLAGS.get(verb)!;
  if (flagSet === null) return true; // always-mutating verb

  const shortLetters = MUTATING_SHORT_LETTERS.get(verb);

  for (const [index, arg] of args.entries()) {
    // Mode 4: dollar-expansion in any arg for this mutating-capable verb. Keyed on whether the shell will actually EXPAND that `$`, not on the character being present. A `$` inside `'...'` is literal, so it cannot split into a flag this scan never saw — which is the entire reason this mode exists. Without the distinction `rg 'foo$'` classified shell while `grep 'foo$' f` classified read, purely because rg has an entry in MUTATING_FLAGS and grep does not.
    if (arg.includes("$") && argsHaveExpandableDollar[index] === true) return true;

    // Mode 1: exact token.
    if (flagSet.has(arg)) return true;

    // Mode 2: `--flag=value` prefix for long flags, and for GNU getopt_long verbs an abbreviated spelling (`sort --out=f`), which the tool resolves to the full flag.
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0 && flagSet.has(arg.slice(0, eq))) return true;
      if (GNU_ABBREVIATING_VERBS.has(verb) && longOptionAbbreviates(arg, [...flagSet].filter((flag) => flag.startsWith("--")))) {
        return true;
      }
      continue; // long flag — skip short-cluster check
    }

    // Mode 3: short-flag cluster/glue matching. Applies only to single-dash args and verbs with known mutating letters.
    if (arg.startsWith("-") && shortLetters !== undefined) {
      // Extract the leading letter-cluster (stops at first non-ASCII-letter).
      const cluster = /^-([A-Za-z]+)/.exec(arg);
      if (cluster !== null) {
        for (const letter of cluster[1]!) {
          if (shortLetters.has(letter)) return true;
        }
      }
    }
  }
  return false;
}

// Reduce `/usr/bin/ls` → `ls`; leave bare verbs unchanged.
