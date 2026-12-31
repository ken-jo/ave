// Git maps this spelling to the null device on every supported host.
const GIT_NULL_PATH = "/dev/null";

const CONFIGURATION = Object.freeze([
  ["core.fsmonitor", "false"],
  ["core.hooksPath", GIT_NULL_PATH],
  ["core.attributesFile", GIT_NULL_PATH],
  ["core.excludesFile", GIT_NULL_PATH],
  ["core.untrackedCache", "false"],
  ["diff.autoRefreshIndex", "false"],
  ["diff.submodule", "short"],
  ["status.submoduleSummary", "false"],
  ["submodule.recurse", "false"],
  ["log.showSignature", "false"],
  ["log.mailmap", "false"],
  ["log.decorate", "false"],
  ["format.pretty", "medium"],
  ["color.ui", "false"],
  ["credential.helper", ""],
  ["credential.interactive", "false"],
  ["core.askPass", ""],
  ["protocol.allow", "never"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
] as const);
const GLOBAL_ARGUMENTS = Object.freeze([
  "--no-pager", "--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects",
  ...CONFIGURATION.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
]);
const DIFF_ARGUMENTS = Object.freeze([
  "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--submodule=short", "--no-renames",
  "--no-color", "--no-relative", `-O${GIT_NULL_PATH}`,
]);
const REVISION_QUERIES = new Set([
  "--show-toplevel", "--show-prefix", "--git-dir", "--absolute-git-dir",
  "--is-inside-work-tree", "--is-bare-repository",
]);
const DIFF_OUTPUTS = new Set(["--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--raw"]);
export const ENVIRONMENT_SELECTORS = /^(?:GIT_.*|PAGER|MANPAGER|LESS|LV|LD_.*|DYLD_.*|_RLD.*|LDR_.*|LIBPATH|SHLIB_PATH|GCONV_PATH|BASH_ENV|ENV|ZDOTDIR|SHELLOPTS|BASHOPTS|BASH_FUNC_.*|CDPATH|IFS|NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|NODE_USE_ENV_PROXY|PYTHON.*|PERL.*|RUBY.*|GEM_.*|BUNDLE_.*|SSH_ASKPASS|SSH_ASKPASS_REQUIRE|SSH_AUTH_SOCK|SSLKEYLOGFILE)$/i;

function isRevision(value: string): boolean {
  const match = /^([A-Za-z0-9_][A-Za-z0-9_./-]*)(?:[~^][0-9]*)*$/.exec(value);
  if (match === null || match[0] !== value) return false;
  const name = match[1]!;
  return !name.includes("..") && name.split("/").every((part) =>
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) && !part.endsWith(".") && !part.endsWith(".lock"));
}

function isRevisionRange(value: string): boolean {
  const parts = value.split(/\.{2,3}/);
  return parts.length === 2 && parts.every(isRevision) && !value.includes("....");
}

function historyOperands(command: "log" | "show", args: readonly string[]) {
  let revision: { index: number; value: string } | undefined;
  let count: string | undefined;
  let oneline = false;
  let noPatch = false;
  let stat = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--no-patch" && !noPatch) {
      noPatch = true;
    } else if (arg === "--oneline" && !oneline) {
      oneline = true;
    } else if (command === "show" && arg === "--stat" && !stat) {
      stat = true;
    } else if (command === "log" && (arg === "-n" || arg === "--max-count" || arg.startsWith("--max-count="))) {
      if (count !== undefined) return null;
      const value = arg.startsWith("--max-count=") ? arg.slice("--max-count=".length) : args[++index];
      if (value === undefined || !/^(?:0|[1-9][0-9]{0,5})$/.test(value)) return null;
      count = value;
    } else if (revision === undefined && (isRevision(arg) || (command === "log" && isRevisionRange(arg)))) {
      revision = { index, value: arg };
    } else {
      return null;
    }
  }
  return { revision, count, oneline, noPatch, stat };
}

function historyArguments(command: "log" | "show", args: readonly string[]): readonly string[] | null {
  const operands = historyOperands(command, args);
  if (operands === null) return null;
  const { revision, count, oneline, noPatch, stat } = operands;
  if (command === "show" && ((!noPatch && revision === undefined) || (noPatch && stat))) return null;
  const output = command === "log" || noPatch ? "--no-patch" : stat ? "--stat" : "--patch";
  const attributeSource = revision !== undefined && output !== "--no-patch" ? [`--attr-source=${revision.value}`] : [];
  return [...attributeSource, command,
    ...(output === "--patch" ? ["--src-prefix=a/", "--dst-prefix=b/"] : []),
    ...DIFF_ARGUMENTS, "--no-show-signature", output, "--no-use-mailmap",
    "--no-notes", "--no-decorate", "--date=default", "--encoding=UTF-8",
    ...(oneline ? ["--format=oneline", "--abbrev-commit"] : ["--format=medium"]),
    ...(count === undefined ? [] : [`--max-count=${count}`]), ...(revision === undefined ? [] : [revision.value]), "--"];
}

function differenceOperands(args: readonly string[]) {
  const outputs = new Set<string>();
  const revisions: { index: number; value: string }[] = [];
  let range = false;
  for (const [index, arg] of args.entries()) {
    if (DIFF_OUTPUTS.has(arg) && !outputs.has(arg)) {
      outputs.add(arg);
    } else if (!range && isRevision(arg) && revisions.length < 2) {
      revisions.push({ index, value: arg });
    } else if (revisions.length === 0 && isRevisionRange(arg)) {
      revisions.push({ index, value: arg });
      range = true;
    } else {
      return null;
    }
  }
  return { outputs, revisions, range };
}

export function isStageWorktreeGitRead(argv: readonly string[]): boolean {
  if (argv[0] !== "git") return false;
  if (argv[1] === "diff" && argv[2] === "--name-status") {
    const operands = differenceOperands(argv.slice(2));
    return operands !== null && !operands.range && operands.revisions.length === 2
      && operands.outputs.size === 1 && operands.outputs.has("--name-status");
  }
  return argv.length === 2 && argv[1] === "status"
    || argv.length === 4 && argv[1] === "show" && argv[2] === "--no-patch" && argv[3] === "HEAD"
    || argv.length === 4 && argv[1] === "log" && argv[2] === "-n" && argv[3] === "3";
}

function differenceArguments(args: readonly string[]): readonly string[] | null {
  const operands = differenceOperands(args);
  if (operands === null) return null;
  const { outputs, revisions, range } = operands;
  const rightOperand = revisions.at(-1);
  // Index reads can update shared-index timestamps; worktree reads can run clean filters.
  if (rightOperand === undefined || outputs.size === 0 || (!range && revisions.length !== 2)) return null;
  if (outputs.has("--raw") && (range || outputs.size > 1)) return null;
  // The range form needs native merge-base semantics for three-dot comparisons.
  const command = range ? ["diff"] : ["diff-tree", "-r", "--no-commit-id", "--abbrev"];
  const [, rightRevision = rightOperand.value] = rightOperand.value.split(/\.{2,3}/);
  // Verified repositories use the default object format. Native range parsing can prefer
  // a commit while attribute lookup interprets the same short ID as an ambiguous tree-ish.
  if (range && /^[a-f0-9]{4,39}$/i.test(rightRevision)) return null;
  return [`--attr-source=${rightRevision}`, ...command, ...DIFF_ARGUMENTS, ...outputs, ...revisions.map(revision => revision.value), "--"];
}

function verifiedRevisionIndex(args: readonly string[]): number | undefined {
  const index = args[1] === "--quiet" ? 2 : 1;
  const value = args[index];
  return args[0] === "--verify" && args.length === index + 1 && value !== undefined && isRevision(value) ? index : undefined;
}

function revisionArguments(args: readonly string[]): readonly string[] | null {
  if (args.length === 1 && REVISION_QUERIES.has(args[0]!)) return ["rev-parse", ...args];
  return verifiedRevisionIndex(args) === undefined ? null : ["rev-parse", ...args];
}

/** Indices in the original argv, including the executable and subcommand. */
export function gitRevisionOperandIndices(argv: readonly string[]): ReadonlySet<number> {
  if (argv[0] !== "git") return new Set();
  const separator = argv.indexOf("--", 2);
  const args = argv.slice(2, separator === -1 ? undefined : separator);
  const command = argv[1];
  if (command === "diff") {
    return new Set(differenceOperands(args)?.revisions.map(revision => revision.index + 2));
  }
  const index = command === "log" || command === "show" ? historyOperands(command, args)?.revision?.index
    : command === "rev-parse" ? verifiedRevisionIndex(args) : undefined;
  return new Set(index === undefined ? [] : [index + 2]);
}

/** An embedded tilde is literal in a bare revision, even though generic rule words reject it. */
export function literalGitRevisionArgv(argv: (string | undefined)[], bareWords: readonly (string | undefined)[]): (string | undefined)[] {
  if (argv[0] !== "git" || !argv.includes(undefined)) return argv;
  const recovered = argv.map((word, index) => word ?? bareWords[index]);
  if (!recovered.every((word): word is string => word !== undefined) || readOnlyGitArguments(recovered, true) === null) return argv;
  const revisions = gitRevisionOperandIndices(recovered);
  return argv.every((word, index) => word !== undefined || revisions.has(index)) ? recovered : argv;
}

function branchArguments(args: readonly string[]): readonly string[] | null {
  let list = false;
  let scope: string | undefined;
  let sort: string | undefined;
  for (const arg of args) {
    if (arg === "--list" && !list) {
      list = true;
    } else if (scope === undefined && (arg === "-a" || arg === "--all" || arg === "-r" || arg === "--remotes")) {
      scope = arg === "-a" || arg === "--all" ? "--all" : "--remotes";
    } else if (sort === undefined && (arg === "--sort=refname" || arg === "--sort=-refname")) {
      sort = arg;
    } else {
      return null;
    }
  }
  return list ? ["branch", "--no-sort", sort ?? "--sort=refname", "--list", "--no-column", "--no-color",
    ...(scope === undefined ? [] : [scope])] : null;
}

function statusArguments(args: readonly string[]): readonly string[] | null {
  const seen = new Set<string>();
  for (const arg of args) {
    const option = /^(?:-s|--short)$/.test(arg) ? "short"
      : /^(?:-b|--branch)$/.test(arg) ? "branch"
      : /^--porcelain(?:=v[12])?$/.test(arg) ? "porcelain"
      : /^-z$/.test(arg) ? "nul"
      : /^(?:-u(?:no|normal|all)|--untracked-files=(?:no|normal|all))$/.test(arg) ? "untracked" : undefined;
    if (option === undefined || seen.has(option)) return null;
    seen.add(option);
  }
  if (seen.has("short") && seen.has("porcelain")) return null;
  return ["status", "--ignore-submodules=all", ...args, "--"];
}

function tagArguments(args: readonly string[]): readonly string[] | null {
  if (args[0] !== "--list" && args[0] !== "-l") return null;
  const patterns: string[] = [];
  let sort: string | undefined;
  for (const arg of args.slice(1)) {
    if (!sort && (arg === "--sort=refname" || arg === "--sort=-refname")) sort = arg;
    else if (/^[A-Za-z0-9_.?*[\]][A-Za-z0-9_./?*[\]!-]{0,127}$/u.test(arg) && patterns.length < 32) patterns.push(arg);
    else return null;
  }
  return ["tag", "--list", sort ?? "--sort=refname", "--no-column", "--no-color", "--", ...patterns];
}

/**
 * Accepts tokens including the literal executable and returns executable-free argv.
 * The caller must bind a checked installation and absolute inspected repository
 * roots, then execute with the matching owned environment.
 */
export function readOnlyGitArguments(argv: readonly string[], extended = false, hooksPath: string = GIT_NULL_PATH): readonly string[] | null {
  if (argv[0] !== "git" || argv.length < 2 || argv.length > 2_000) return null;
  let length = 0;
  for (const arg of argv) {
    length += arg.length;
    if (arg.length === 0 || /[\x00-\x1f\x7f]/.test(arg) || length > 65_536) return null;
  }
  const args = argv.slice(2);
  let result: readonly string[] | null;
  switch (argv[1]) {
    case "log":
    case "show": result = historyArguments(argv[1], args); break;
    case "diff": result = differenceArguments(args); break;
    case "rev-parse": result = revisionArguments(args); break;
    case "branch": result = branchArguments(args); break;
    case "status": result = extended ? statusArguments(args) : null; break;
    case "tag": result = extended ? tagArguments(args) : null; break;
    case "remote": result = extended && args.length === 1 && args[0] === "-v" ? ["remote", "-v"] : null; break;
    default: return null;
  }
  if (result === null) return null;
  return Object.freeze([...gitReadOnlyGlobalArguments(hooksPath), ...result]);
}

export function gitReadOnlyGlobalArguments(hooksPath: string): readonly string[] {
  return hooksPath === GIT_NULL_PATH ? GLOBAL_ARGUMENTS
    : GLOBAL_ARGUMENTS.map(arg => arg === `core.hooksPath=${GIT_NULL_PATH}` ? `core.hooksPath=${hooksPath}` : arg);
}

/** Repository identity is supplied only by the host's metadata inspection. */
export function gitReadOnlyEnvironment(
  base: Readonly<Record<string, string>>,
  repository: { readonly gitDirectory: string; readonly commonDirectory?: string; readonly workTree: string; readonly referenceBackend: "files" },
  indexFile: string,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!ENVIRONMENT_SELECTORS.test(key)) environment[key] = value;
  }
  return Object.assign(environment, {
    GIT_DIR: repository.gitDirectory,
    GIT_COMMON_DIR: repository.commonDirectory ?? repository.gitDirectory,
    GIT_WORK_TREE: repository.workTree,
    GIT_CEILING_DIRECTORIES: repository.workTree,
    GIT_DISCOVERY_ACROSS_FILESYSTEM: "0",
    GIT_REFERENCE_BACKEND: "files",
    GIT_INDEX_FILE: indexFile,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: GIT_NULL_PATH,
    GIT_CONFIG_SYSTEM: GIT_NULL_PATH,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_PAGER: "",
    GIT_TRACE: "0",
    GIT_TRACE2: "0",
    GIT_TRACE2_EVENT: "0",
    GIT_TRACE2_PERF: "0",
  });
}

/** The oldest native engine whose behavior the owned controls were proven against. */
export const GIT_VERSION_FLOOR = Object.freeze({ major: 2, minor: 54 });
/** The Git for Windows release line the owned controls were proven against; other lines ask. */
const WINDOWS_GIT_VERSION = Object.freeze({ major: 2, minor: 56 });

export function isSupportedGitVersion(output: string, platform: NodeJS.Platform = process.platform): boolean {
  return gitVersionSupport(output, platform) === true;
}

/** Undefined means the reply did not identify a version on this platform. */
export function gitVersionSupport(output: string, platform: NodeJS.Platform = process.platform): boolean | undefined {
  if (platform === "win32") {
    const match = /^git version (0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.windows\.([1-9][0-9]{0,3})(?:\r?\n)?$/.exec(output);
    if (match === null || match[0] !== output) return undefined;
    return Number(match[1]) === WINDOWS_GIT_VERSION.major && Number(match[2]) === WINDOWS_GIT_VERSION.minor;
  }
  const match = /^git version (0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(?:\r?\n)?$/.exec(output);
  if (match === null || match[0] !== output) return undefined;
  return Number(match[1]) === GIT_VERSION_FLOOR.major && Number(match[2]) >= GIT_VERSION_FLOOR.minor;
}
