import { hostExecutable } from "../main/host-resources.js";
import { matchesWindowsNativeBashEvent, windowsNativeInvocationFor } from "../permissions/windows-native-invocation.js";
import { isEnclosingPath } from "../permissions/enclosing-repository-discovery.js";
import { randomUUID } from "node:crypto";
import { readShellOptionValue as readOptionValue } from "../shared/shell-option-value.js";
import { cmdRunText, cmdTextPrograms } from "../shared/windows-native-command-operands.js";
import { classifySedArgumentSlots } from "../shared/shell-sed-arguments.js";
import { literalShellBodies, packageCallBodies, type LiteralBodyBudget } from "../shared/shell-literal-bodies.js";
import { basename as hostBasename, dirname as hostDirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { ENVIRONMENT_SELECTORS, gitRevisionOperandIndices, readOnlyGitArguments } from "../permissions/rules/git-readonly-argv.js";
import { isHarmlessGitVariable, isJudgedGitVariable, isReadOnlyGitLeaf, PROJECT_GIT_READS } from "../permissions/reviewer/host-risk-inspector.js";
import { hostScriptInvocationReadPaths, isHostScriptReadPath, isWindowsWorkbookScript, WINDOWS_WORKBOOK_LITERAL_REQUIRED } from "../main/host-script-runtime.js";
import { t } from "../i18n/index.js";
import { analyzeShell, displayShellWord, shellWordHasSingleField, staticShellWord, type PreparedShellAnalysis, type ShellWord } from "../shared/shell-analysis.js";
import { commandLeaf, effectiveShellWords, namesCommandPath, stripCommandPath } from "../shared/shell-effective-command.js";
import { assertStableShellEnvironmentVariable, inspectShellExecution, resolveGuestShellPath, SHELL_STATE_COMMANDS, ShellExecutionError, type EverydayGitFacts, type ShellExecutionFacts, type ShellCommandEvent } from "../shared/shell-execution.js";
import { pinSandboxLookups, validateSandboxPath, validateSandboxPaths } from "../sandbox/path-validator.js";
import type { VerifiedReadPath } from "../permissions/rules/verified-read-inputs.js";
import { observeWindowsShellDirectories } from "../permissions/admitted-obligation.js";
import { admitLocalRoute, type LocalEntry, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { canonicalizePathForMatch, caseFoldForMatch, foldCanonicalPathSeparators, isConfiguredSessionReadPath, isAdmissionDeniedPath, isDriveRoot, keepProjectEscapes, keepSecretNames, namesSecret, renamedByBackup, createProtectedNameTest, createPermissionPathEvidence, enterSettingsFolder, criticalDeleteTargetFor, GIT_CONTROL_ENTRIES, PROTECTED_ROOT_ENTRIES, SANDBOX_BARE_REPOSITORY_ENTRIES, type PermissionPathEvidence } from "../permissions/sensitive-paths.js";
import { readFindReach, type FindReach } from "./find-reach.js";
import { fileCompilesMagic, isReadOnlyShellLeaf, longOptionAbbreviates, shortClusterHas } from "../permissions/reviewer/host-risk-inspector.js";
import { localFilesystemRootKey, pathEffectIsConfined, type PathEffect } from "../permissions/allowed-directories.js";
import { parseTarListing } from "../shared/shell-tar-listing.js";
import { RECURSIVE_TRAVERSAL_COMMANDS, recursiveTraversalFlag } from "../shared/shell-recursive-traversal.js";
import { resolveShellFilesystemPath } from "../shared/shell-filesystem-path.js";
import { modelShellPath } from "../shared/shell-native-path.js";
import { expandLeadingTilde, expandShellTildePaths } from "../shared/home-tilde.js";
import { classifySqliteArgumentSlots } from "./shell-sqlite-arguments.js";
import { CURL_OPTION_TABLE, WGET_OPTION_TABLE, WGETRC_COMMAND_TABLE, type ShellOptionTable } from "./shell-option-tables.js";
import { isShellExecutionAnalysisLimit } from "../permissions/rules/shell-floor-policy.js";
import { MAX_SHELL_ANALYSIS_TOKENS, NESTED_READING_WORK, newAnalysisWork, spendAnalysisWork } from "../shared/shell-analysis-limits.js";
import { POWERSHELL_COMMAND_POLICIES } from "../permissions/rules/powershell-command-policy.js";
import { codeArgumentPlaces, codeNamesKeptFile, startsDirectly, STARTUP_VARIABLE, textsDirectly } from "../permissions/rules/project-work.js";
import { wrapperCommand, wrapperOptions } from "../permissions/rules/shell-prefix-policy.js";
import { shellQuote } from "../lib/shell-resolver.js";

type ShellPathPolicyViolationKind =
  | "dynamic-path"
  | "invalid-path"
  | "recursive-traversal"
  | "sandbox-boundary"
  | "analysis-limit"
  | "sensitive-path";

export interface ShellPathPolicyViolation {
  kind: ShellPathPolicyViolationKind;
  reason: string;
  candidate?: string;
  path?: string;
  /** Only an operand's value is unknown; every other check on the command passed. */
  unresolvedOperand?: true;
  /** The unknown target or command comes from a variable or a subexpression (a pipeline one feeds, or a command element that is one). */
  fromVariable?: true;
  /** The command was never judged: its parser could not run. */
  parserFailed?: true;
  /** The path lies outside the allowed folders and the command certainly writes it. Never decides admission. */
  outsideWrite?: true;
}

// Exempt only public child standard streams; arbitrary descriptor paths can expose other files.
const SHELL_DEVICE_PATHS: ReadonlySet<string> = new Set([
  "/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr",
]);

/** Native aliases must not evade the deny floor or acquire wider path authority. */
function windowsShellPathViolation(path: string, label: string, effect: PathEffect, canonicalize: (path: string) => string = canonicalizePathForMatch, missingRevision?: string): ShellPathPolicyViolation | null {
  if (process.platform !== "win32") return null;
  const slashed = path.replaceAll("\\", "/");
  const namespaced = /^\/\/[?.]\//.test(slashed);
  const ordinary = slashed.replace(/^\/\/[?.]\//, "").replace(/^UNC\//i, "//");
  const components = ordinary.split("/");
  const normalized = components.map((part, index) => {
    if (part === "." || part === ".." || (index === 0 && /^[a-z]:$/i.test(part))) return part;
    return part.split(":", 1)[0]!.replace(/[. ]+$/, "");
  }).join("/");
  const modeled = modelShellPath(normalized, { dialect: "bash" });
  const canonical = modeled.nativePath === undefined ? undefined : caseFoldForMatch(canonicalize(modeled.nativePath));
  let sensitive = canonical === undefined ? null : isAdmissionDeniedPath(canonical, effect, canonicalize);
  const sessionRead = effect === "read" && canonical !== undefined && isConfiguredSessionReadPath(canonical);
  if (!sessionRead) for (const candidate of modeled.floorPaths) sensitive ??= isAdmissionDeniedPath(caseFoldForMatch(candidate), effect, canonicalize);
  if (sensitive) return {
    kind: "sensitive-path",
    reason: `Sensitive path: command operand ${label} matches ${sensitive}`,
    candidate: label,
    path,
  };
  // Refuse short-name-like components even if they exist; alias replacement can change identity before execution.
  // Device namespaces, streams, and trimmed components have no authority until exact identity is known.
  const pathPrefix = missingRevision !== undefined && (ordinary === missingRevision || ordinary.endsWith(`/${missingRevision}`))
    ? components.slice(0, -missingRevision.split("/").length) : components;
  if (namespaced || normalized !== ordinary || pathPrefix.some(part => /~\d+(?:\.|$)/.test(part))) return {
    kind: "invalid-path",
    reason: `Shell path policy: ambiguous native path is not supported: ${label}`,
    candidate: label,
    path,
  };
  // Bare DOS device names identify devices; explicit device namespaces remain refused.
  return null;
}

function isMissingWindowsRevisionPath(cwd: string, revision: string): boolean {
  try {
    return localFs.lstat(admitLocalRoute(join(cwd, revision)).verdict) === undefined;
  } catch {
    return false;
  }
}

/**
 * The parts around the colons of a word that a native program gets as text and that names no Windows path: `build:web`, `image:tag`, `HEAD~1`.
 * Undefined for every other word, which stays a path: a drive or device, a `file:` or `shell:` address, a stream of an existing file, an option or `name=path`, a short name that exists.
 * Git and docker have their own table for colons (`isNonPathColonOperand`), a message such as `fix: text` aside, and an address `user@host:path` is no plain name.
 */
export function nativeNameParts(program: string, word: string, cwd: string): string[] | undefined {
  if (/:(?!\s|$)/u.test(word) && /^(?:git|docker)(?:\.exe)?$/iu.test(stripCommandPath(program)) || /@[^:]*:/u.test(word)) return undefined;
  if (!/:|~\d/u.test(word) || /^[-~\\/]|^(?:file:|shell:|::)|:[\\/~]|[=$*?[\]<>|"]|(?:^|[^\w.-])[a-z]:/iu.test(word)) return undefined;
  const entry = (name: string) => localFs.lstat(admitLocalRoute(join(cwd, name)).verdict);
  const parts = word.split(":").filter(Boolean);
  try {
    // `file::name` is no stream.
    const beforeStream = /^([^:]+):(?!:)/u.exec(word)?.[1];
    if (beforeStream !== undefined && entry(beforeStream)?.isDirectory() === false) return undefined;
    for (const part of parts) {
      const folders = part.split(/[\\/]/u);
      if (folders.some((name, index) => /~\d+(?:\.|$)/u.test(name) && entry(folders.slice(0, index + 1).join("/")) !== undefined)) return undefined;
    }
  } catch {
    return undefined;
  }
  return parts;
}

// How a protected-write reason starts; the approval card tells the reasons apart by these.
export const POSSIBLY_PROTECTED_WRITE = "The write target may be protected: ";
/** Stands where the text of a write target is not known. */
export const UNNAMED_OPERAND = "unresolved operand";
export const UNRESOLVED_WRITE = "The write target's identity is unresolved: ";
export const CLONES_REPOSITORY = "Clones ";
export const CREATES_REPOSITORY = "Creates a git repository (.git) at ";
export const MUTATES_REPOSITORY_SETTINGS = "The command mutates protected ";

export function validateShellWorkingDirectory(
  cwd: string,
  sandboxRoot: string,
  extraAllowedDirectories: readonly string[],
  canonicalize: (path: string) => string = canonicalizePathForMatch,
): string | null {
  const nativeViolation = windowsShellPathViolation(cwd, cwd, "write", canonicalize);
  if (nativeViolation) return nativeViolation.reason;
  const sensitive = isAdmissionDeniedPath(caseFoldForMatch(canonicalize(cwd)), "write", canonicalize);
  if (sensitive) {
    return `Sensitive path: cwd ${cwd} matches ${sensitive}`;
  }
  const check = validateSandboxPath(cwd, sandboxRoot, [...extraAllowedDirectories]);
  return check.allowed ? null : `Sandbox: ${check.reason}`;
}

export function findResolvedShellPathViolation(
  absolute: string,
  label: string,
  sandboxRoot: string,
  extraAllowedDirectories: readonly string[],
  effect: PathEffect,
  blockReadsOutsideWorkingDirectories: boolean,
  canonicalize: (path: string) => string = canonicalizePathForMatch,
  missingRevision?: string,
  enclosingReadRoot?: string,
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  const admission = checkResolvedShellPathAdmission(absolute, label, effect, canonicalize, missingRevision);
  if (admission !== undefined) return admission;
  if (!pathEffectIsConfined(effect, blockReadsOutsideWorkingDirectories)) return null;
  if (effect === "read" && enclosingReadRoot !== undefined && isEnclosingPath(absolute, enclosingReadRoot)
    && isEnclosingPath(canonicalize(absolute), enclosingReadRoot)) return null;
  return checkShellPathBoundary(absolute, label, sandboxRoot, extraAllowedDirectories, answeredRoots);
}

// A null result admits an exempt read; undefined leaves containment to the caller.
/** No Windows file name can hold these characters, so such an argument is program text (a jq filter, an awk program) and only the names written in it are paths. */
export function isWindowsProgramText(argument: string): boolean {
  return process.platform === "win32" && /[<>|"]/u.test(argument);
}

/** The words that literally name a file: no variable, wildcard, URL, regular-expression escape or lone operator. */
function namesInProgramText(text: string): string[] {
  return text.split(/[\s<>|"'`;&(){},=@]+/u).map((word) => word.replace(/^-\w(?=[./\\~])/u, "")).filter((word) =>
    /[\p{L}\p{N}]|^\.\.(?:[\\/]|$)/u.test(word) && !/[$%!*?[\]^+]|^\\(?!\\)|^[\\/]{2}[^\\/]*$/u.test(word) && !SHELL_DEVICE_PATHS.has(word)
    && !word.replace(/^[a-z]:(?=[\\/])/iu, "").includes(":"));
}

/** Judge each file that program text names as an operand of its own. */
export function findProgramTextViolation(
  text: string,
  cwd: string,
  label: string,
  sandboxRoot: string,
  extraAllowedDirectories: readonly string[],
  effect: PathEffect,
  blockReadsOutsideWorkingDirectories: boolean,
  canonicalize: (path: string) => string,
  enclosingReadRoot?: string,
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  const evidence = createPermissionPathEvidence(sandboxRoot, canonicalize);
  for (const name of namesInProgramText(text)) {
    let paths: readonly string[];
    try {
      paths = name.startsWith("~") ? expandShellTildePaths(name)
        : [resolveShellFilesystemPath(name, cwd, /^\/[a-z](?:\/|$)/iu.test(name) ? { dialect: "bash" } : undefined)];
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      if (!isAbsolute(name)) continue;
      return { kind: "invalid-path", candidate: label, reason: `Shell path policy: '${name}' in ${label} cannot be resolved` };
    }
    for (const path of paths) {
      const { secret, protectedControl } = evidence({ lexical: path, canonical: canonicalize(path), effect });
      if (secret !== null || protectedControl !== undefined) return { kind: "invalid-path", candidate: label, path,
        reason: `Shell path policy: '${name}' in ${label} is a protected or secret file` };
      const violation = findResolvedShellPathViolation(path, label, sandboxRoot, extraAllowedDirectories, effect,
        blockReadsOutsideWorkingDirectories, canonicalize, undefined, enclosingReadRoot, answeredRoots);
      // A relative word that is no valid file name is text.
      if (violation && (violation.kind !== "invalid-path" || isAbsolute(name))) return violation;
    }
  }
  return null;
}

function checkResolvedShellPathAdmission(
  absolute: string,
  label: string,
  effect: PathEffect,
  canonicalize: (path: string) => string,
  missingRevision?: string,
): ShellPathPolicyViolation | null | undefined {
  const nativeViolation = windowsShellPathViolation(absolute, label, effect, canonicalize, missingRevision);
  if (nativeViolation) return nativeViolation;
  const canonicalPath = caseFoldForMatch(canonicalize(absolute));
  const sensitive = isAdmissionDeniedPath(caseFoldForMatch(absolute), effect, canonicalize) ?? isAdmissionDeniedPath(canonicalPath, effect, canonicalize);
  if (sensitive) {
    return {
      kind: "sensitive-path",
      reason: `Sensitive path: command operand ${label} matches ${sensitive}`,
      candidate: label,
      path: absolute,
    };
  }
  if (effect === "read" && isConfiguredSessionReadPath(canonicalPath)) return null;
  if (effect === "read" && isHostScriptReadPath(absolute)) return null;
  return undefined;
}

function checkShellPathBoundary(
  absolute: string,
  label: string,
  sandboxRoot: string,
  extraAllowedDirectories: readonly string[],
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  const check = validateSandboxPath(absolute, sandboxRoot, [...extraAllowedDirectories]);
  if (!check.allowed) {
    const localRoot = check.outside === undefined ? undefined : localFilesystemRootKey(check.outside);
    // Only the root itself: a path below it is judged, and asked for, on its own.
    if (localRoot !== undefined && answeredRoots?.has(localRoot)) return null;
    return {
      kind: "sandbox-boundary",
      reason: `Sandbox: ${check.reason}`,
      candidate: label,
      path: absolute,
    };
  }
  return null;
}

/** Judge a traversal batch with fresh locality facts and only pin operands that need confinement. */
export function canReadVerifiedShellPaths(
  paths: readonly VerifiedReadPath[],
  sandboxRoot: string,
  extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
): boolean {
  return withLocalityDecision(() => {
    const confined: string[] = [];
    for (const path of paths) {
      const { lexical, physical } = path;
      const admission = checkResolvedShellPathAdmission(physical, lexical, "read", name => name === lexical ? physical : name);
      if (admission) return false;
      if (admission === undefined && pathEffectIsConfined("read", blockReadsOutsideWorkingDirectories)) confined.push(physical);
    }
    return validateSandboxPaths(confined, sandboxRoot, extraAllowedDirectories);
  });
}

// Recursive refusal must offer an equivalent scoped alternative or name missing capability without silently narrowing the request.
const SHELL_TRAVERSAL_GUIDANCE: Readonly<Record<string, {
  kind: "builtin" | "conditional" | "unavailable";
  messageKey: string;
}>> = {
  find: { kind: "builtin", messageKey: "be_shellPathPolicy.altFind" },
  fd: { kind: "builtin", messageKey: "be_shellPathPolicy.altFd" },
  fdfind: { kind: "builtin", messageKey: "be_shellPathPolicy.altFdfind" },
  rg: { kind: "builtin", messageKey: "be_shellPathPolicy.altRg" },
  tree: { kind: "builtin", messageKey: "be_shellPathPolicy.altTree" },
  tar: { kind: "conditional", messageKey: "be_shellPathPolicy.altTar" },
  unzip: { kind: "unavailable", messageKey: "be_shellPathPolicy.altUnzip" },
  zip: { kind: "unavailable", messageKey: "be_shellPathPolicy.altZip" },
  grep: { kind: "builtin", messageKey: "be_shellPathPolicy.altGrep" },
  egrep: { kind: "builtin", messageKey: "be_shellPathPolicy.altEgrep" },
  fgrep: { kind: "builtin", messageKey: "be_shellPathPolicy.altFgrep" },
  cp: { kind: "builtin", messageKey: "be_shellPathPolicy.altCp" },
  mv: { kind: "unavailable", messageKey: "be_shellPathPolicy.altMv" },
};

// Only exact interface roles can exempt data; unknown positionals stay file operands, including leading @ or embedded =.
interface NonPathOperandSpec {
  /** Execution uses a command language this analysis cannot inspect safely. */
  unsupportedExecution?: true;
  /** Options whose value — next token, or `--opt=value` — is code/pattern/format. */
  valueOptions?: ReadonlySet<string>;
  // Consume path-valued options without exemption so their values cannot displace the program slot and hide a file.
  pathValueOptions?: ReadonlySet<string>;
  writePathValueOptions?: ReadonlySet<string>;
  /** Possible value-option abbreviations consume their operand without exempting it. */
  abbreviatedValueOptions?: true;
  /** Forwarding options; possible abbreviations conservatively end option roles. */
  forwardingOptions?: ReadonlySet<string>;
  /** Cluster form of a code-carrying option, e.g. perl's `-ne` / `-lpe`. */
  clusteredCodeOption?: RegExp;
  /** True when the first non-option operand is the program/pattern. */
  firstPositionalIsProgram?: true;
  /** Options that supply the program elsewhere, freeing the first positional to be a path again. */
  programSuppliedBy?: ReadonlySet<string>;
  // Re-enter shell-command option values through full policy rather than exempting executable payloads.
  nestedCommandOptions?: ReadonlySet<string>;
}

// Keep code options interpreter-specific; identical letters can mean boolean flags or config files elsewhere.
const SHELL_CODE_OPTIONS = new Set(["-c"]);
const PYTHON_CODE_OPTIONS = new Set(["-c"]);
const NODE_CODE_OPTIONS = new Set(["-e", "--eval", "-p", "--print"]);
const DENO_CODE_OPTIONS = new Set(["-e", "--eval"]);
/** php: `-r` runs code, `-B`/`-R`/`-E` are begin/each-line/end code. `-F` takes a FILE. */
const PHP_CODE_OPTIONS = new Set(["-r", "-B", "-R", "-E"]);
const EXPRESSION_CODE_OPTIONS = new Set(["-e", "--eval"]);
/** perl/ruby: `-e` and perl's feature-enabled `-E`. */
const PERL_CODE_OPTIONS = new Set(["-e", "-E"]);
/** perl/ruby cluster options ending in `e` take the program as the next word (`-ne`, `-lpe`). */
const PERL_CLUSTERED_CODE_OPTION = /^-[A-Za-z]*[eE]$/;
const OPENSSL_PASSPHRASE_OPTIONS = new Set(["-passin", "-passout", "-pass"]);
const DEBUGGER_CODE_OPTIONS = new Set([
  "-ex", "-eval-command", "--eval-command",
  "-iex", "-init-eval-command", "--init-eval-command",
  "-eiex", "-early-init-eval-command", "--early-init-eval-command",
]);
const DEBUGGER_PATH_OPTIONS = new Set([
  "-x", "-command", "--command",
  "-ix", "-init-command", "--init-command",
  "-eix", "-early-init-command", "--early-init-command",
  "-e", "-exec", "--exec", "-s", "-symbols", "--symbols", "-se", "--se",
  "-c", "-core", "--core", "-d", "-directory", "--directory",
  "-cd", "--cd", "-data-directory", "--data-directory",
  "-t", "-tty", "--tty",
]);

const NON_PATH_OPERAND_SPECS: ReadonlyMap<string, NonPathOperandSpec> = new Map<string, NonPathOperandSpec>([
  ...(["pwsh", "powershell", "cmd"] as const).map((verb) => [verb, {
    unsupportedExecution: true,
  }] as [string, NonPathOperandSpec]),
  ["ssh-keygen", { pathValueOptions: new Set(["-f"]) }],
  ["patch", { pathValueOptions: new Set(["-o", "--output", "-i", "--input"]), valueOptions: new Set(["-p", "--strip", "-F", "--fuzz"]) }],
  ["gzip", { pathValueOptions: new Set(["-S", "--suffix"]) }],
  ["gdb", {
    valueOptions: DEBUGGER_CODE_OPTIONS,
    pathValueOptions: DEBUGGER_PATH_OPTIONS,
    abbreviatedValueOptions: true,
    forwardingOptions: new Set(["--args", "--no-escape-args"]),
  }],
  // Re-enter shell -c values as command lines, not opaque code.
  ...(["sh", "bash", "zsh", "dash", "ksh"] as const).map((verb) => [verb, {
    valueOptions: SHELL_CODE_OPTIONS,
    nestedCommandOptions: SHELL_CODE_OPTIONS,
  }] as [string, NonPathOperandSpec]),
  ...(["python", "python2", "python3"] as const).map((verb) => [verb, {
    valueOptions: PYTHON_CODE_OPTIONS,
  }] as [string, NonPathOperandSpec]),
  ["node", { valueOptions: NODE_CODE_OPTIONS, }],
  ...(["deno", "bun"] as const).map((verb) => [verb, {
    valueOptions: DENO_CODE_OPTIONS,
  }] as [string, NonPathOperandSpec]),
  ["php", { valueOptions: PHP_CODE_OPTIONS, }],
  ...(["rscript", "r", "lua", "osascript"] as const).map((verb) => [verb, {
    valueOptions: EXPRESSION_CODE_OPTIONS,
  }] as [string, NonPathOperandSpec]),
  ...(["perl", "ruby"] as const).map((verb) => [verb, {
    valueOptions: PERL_CODE_OPTIONS,
    clusteredCodeOption: PERL_CLUSTERED_CODE_OPTION,
  }] as [string, NonPathOperandSpec]),
  // awk's first positional is code unless -f supplies a checked file; field separators are data.
  // Keep -v assignments checked because variables can name files opened by the program.
  ...(["awk", "gawk", "mawk", "nawk"] as const).map((verb) => [verb, {
    valueOptions: new Set(["-F", "--field-separator", "--source"]),
    pathValueOptions: new Set(["-v", "--assign", "-f", "--file"]),
    firstPositionalIsProgram: true,
    programSuppliedBy: new Set(["-f", "--file", "--source"]),
  }] as [string, NonPathOperandSpec]),
  // grep's first positional is a pattern; of the globs, only the file name that one looks for counts as named.
  ...(["rg", "ag", "ack"] as const).map((verb) => [verb, {
    valueOptions: new Set([
      "-e", "--regexp", "-g", "--glob", "--iglob",
      "--include", "--exclude", "--include-dir", "--exclude-dir",
    ]),
    pathValueOptions: new Set(["-f", "--file"]),
    firstPositionalIsProgram: true,
    programSuppliedBy: new Set(["-e", "--regexp", "-f", "--file"]),
  }] as [string, NonPathOperandSpec]),
  ["sort", {
    valueOptions: new Set(["-k", "--key", "-t", "--field-separator", "-S", "--buffer-size"]),
    pathValueOptions: new Set(["-o", "--output", "-T", "--temporary-directory", "--files0-from"]),
  }],
  ...(["cp", "mv", "install", "ln"] as const).map((verb) => [verb, {
    valueOptions: new Set([
      "-S", "--suffix",
      ...(verb === "install" ? ["-m", "--mode", "-o", "--owner", "-g", "--group"] : []),
    ]),
    pathValueOptions: new Set(["-t", "--target-directory"]),
  }] as [string, NonPathOperandSpec]),
  ["tee", {}],
  ["shuf", { pathValueOptions: new Set(["-o", "--output"]) }],
  ["make", { pathValueOptions: new Set(["-C", "--directory", "-f", "--file"]) }],
  ["tar", {
    valueOptions: new Set(["-b", "--blocking-factor", "-H", "--format"]),
    pathValueOptions: new Set(["-f", "--file", "-C", "--directory", "-T", "--files-from", "-X", "--exclude-from"]),
  }],
  // Passphrase option values are data except their documented file: source.
  ["openssl", { valueOptions: new Set(["-subj", ...OPENSSL_PASSPHRASE_OPTIONS]), pathValueOptions: new Set(["-out", "-keyout"]), writePathValueOptions: new Set(["-out", "-keyout"]) }],
  // Data-only builtin arguments do not exempt executed substitutions or downstream consumers.
  ["printf", { firstPositionalIsProgram: true, }],
  // Format escapes can look like Windows paths but remain data.
  ["stat", { valueOptions: new Set(["-c", "--format", "--printf"]) }],
  ["dpkg-query", { valueOptions: new Set(["-f", "--showformat"]) }],
  ...(["identify", "convert", "magick"] as const).map((verb) => [verb, {
    valueOptions: new Set(["-format"]),
  }] as [string, NonPathOperandSpec]),
]);

interface ShellPathCandidate {
  value: string;
  index: number;
  effect?: PathEffect;
  deleteIntent?: true;
  refuseAfterCheck?: boolean;
}

interface OperandSlotClassification {
  nonPathIndices: ReadonlySet<number>;
  /** File operands of a known reader retain read effects without proving its execution safe. */
  operandEffect?: PathEffect;
  /** Program roles that require exact expansion even when they contain no literal file effect. */
  programIndices?: ReadonlySet<number>;
  /** Values of a transfer option that may name a file, with the option and where the value starts in the word. */
  transferValues?: ReadonlyMap<number, { option: string; start: number }>;
  /** Fixed child command boundary owned by an execution wrapper. */
  childCommandIndex?: number;
  /** Proven option position disables automatic transfer configuration. */
  defaultConfigDisabled?: boolean;
  // Recover file spans inside sed program operands; ordinary argv scanning cannot see them.
  extraCandidates: readonly ShellPathCandidate[];
  // Re-enter sed e COMMAND payloads through the full shell policy.
  nestedCommands: readonly { value: string; index: number }[];
  // Refuse operands that execute text unavailable to static inspection.
  dynamicExecution: string | null;
  unknownWriteTarget?: string;
  /** Like unknownWriteTarget, for a script that is outside the grammar. It applies only when every word of the script is known. */
  unreadProgram?: string;
}

const COMPILER_COMMANDS = new Set(["cc", "c++", "gcc", "g++", "clang", "clang++"]);

const GIT_COMMIT_MESSAGE_OPTIONS = new Set(["-m", "--message"]);
const GIT_COMMIT_FILE_OPTIONS = new Set(["-F", "--file", "-t", "--template", "--pathspec-from-file"]);
const GIT_COMMIT_VALUE_OPTIONS = new Set([
  ...GIT_COMMIT_MESSAGE_OPTIONS, ...GIT_COMMIT_FILE_OPTIONS,
  "-C", "--reuse-message", "-c", "--reedit-message", "--author", "--date",
  "--cleanup", "--fixup", "--squash", "--trailer",
]);
const GIT_COMMIT_SWITCHES = new Set([
  "-a", "--all", "-p", "--patch", "--interactive", "-s", "--signoff",
  "-v", "--verbose", "-q", "--quiet", "-n", "--no-verify", "--amend",
  "-e", "--edit", "--no-edit", "--reset-author", "--allow-empty",
  "--allow-empty-message", "--dry-run", "-i", "--include", "-o", "--only",
  "--pathspec-file-nul",
]);

/** Only proven commit message values are text; other commands keep their roles. */
function classifyGitCommitOperandSlots(argv: readonly string[]): OperandSlotClassification {
  const unclassified: OperandSlotClassification = {
    nonPathIndices: new Set(), extraCandidates: [], nestedCommands: [], dynamicExecution: null,
  };
  const nonPathIndices = new Set<number>();
  const extraCandidates: { value: string; index: number }[] = [];
  let i = 1;
  // Recognize only this global option's arity. Its directory remains a path.
  while (argv[i]?.startsWith("-C")) {
    const token = argv[i]!;
    nonPathIndices.add(i);
    const value = token === "-C" ? argv[++i] : token.slice(2);
    if (value === undefined) return unclassified;
    nonPathIndices.add(i);
    extraCandidates.push({ value, index: i });
    i += 1;
  }
  if (argv[i] !== "commit") return unclassified;
  for (i += 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-") continue;
    const long = token.startsWith("--");
    const equals = token.indexOf("=");
    const options = long
      ? [equals < 0 ? token : token.slice(0, equals)]
      : token.slice(1).split("").map((flag) => `-${flag}`);
    for (let j = 0; j < options.length; j += 1) {
      const option = options[j]!;
      if (!GIT_COMMIT_VALUE_OPTIONS.has(option)) {
        // Unknown arity may consume -- as data; never guess a separator.
        if (!GIT_COMMIT_SWITCHES.has(option) || (long && equals >= 0)) {
          return { ...unclassified, dynamicExecution: "unsupported git commit option arity" };
        }
        continue;
      }
      const attached = long ? equals >= 0 : j + 2 < token.length;
      const value = attached ? token.slice(long ? equals + 1 : j + 2) : argv[i + 1];
      if (value === undefined) return unclassified;
      const message = GIT_COMMIT_MESSAGE_OPTIONS.has(option);
      const file = GIT_COMMIT_FILE_OPTIONS.has(option);
      if (message || file) nonPathIndices.add(i);
      if (!attached) i += 1;
      if (message || file) nonPathIndices.add(i);
      if (file) extraCandidates.push({ value, index: i });
      // A value consumes the rest of a short cluster, including any 'm'.
      break;
    }
  }
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null };
}

// Named options precede any shorter option prefix that could claim their value.
const COMPILER_PATH_OPTIONS = [
  "-include-pch", "-idirafter", "-isysroot", "-isystem", "-iquote", "-include", "-imacros",
  "--dependency-file", "--serialize-diagnostics", "-MF", "-MJ", "-I", "-L", "-B", "-o",
];

function classifyCompilerOperandSlots(argv: readonly string[], verbIndex: number): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const extraCandidates: ShellPathCandidate[] = [];
  for (let i = verbIndex + 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    const option = COMPILER_PATH_OPTIONS.find(prefix => token === prefix || (prefix.startsWith("--") ? token.startsWith(prefix + "=") : token.startsWith(prefix)));
    if (!option) continue;
    const attached = token.slice(option.length);
    const value = token === option ? argv[++i] : option.startsWith("--") && attached.startsWith("=") ? attached.slice(1) : attached;
    // Sysroot-relative values require interpretation; retain conservative scanning instead of treating = as directory data.
    if (!value || value.startsWith("=")) continue;
    nonPathIndices.add(i);
    extraCandidates.push({ value, index: i, effect: SHELL_OUTPUT_PATH_OPTIONS.has(option) ? "write" : "read" });
  }
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null };
}

const GREP_LITERAL_OPTIONS = new Set([
  "-e", "--regexp", "-A", "--after-context", "-B", "--before-context",
  "-C", "--context", "-m", "--max-count", "-d", "--directories",
  "-D", "--devices", "--binary-files", "--label", "--include", "--exclude",
  "--exclude-dir", "--group-separator",
]);
const GREP_FILE_OPTIONS = new Set(["-f", "--file", "--exclude-from"]);
const GREP_SWITCHES = new Set([
  ..."abcEFGHIhiLlnoPqRrsUuVvwxyZz".split("").map((flag) => `-${flag}`),
  "--basic-regexp", "--extended-regexp", "--fixed-strings", "--perl-regexp",
  "--ignore-case", "--no-ignore-case", "--invert-match", "--word-regexp",
  "--line-regexp", "--count", "--files-without-match", "--files-with-matches",
  "--only-matching", "--quiet", "--silent", "--no-messages", "--byte-offset",
  "--with-filename", "--no-filename", "--line-number", "--initial-tab",
  "--null", "--recursive", "--dereference-recursive", "--text", "--binary",
  "--unix-byte-offsets", "--null-data", "--no-group-separator", "--help", "--version",
]);

const PROCESS_PATTERN_FILE_OPTIONS = new Set(["-F", "--pidfile"]);
const PROCESS_PATTERN_LITERAL_OPTIONS = new Set([
  "-d", "--delimiter", "-g", "--pgroup", "-G", "--group", "-O", "--older",
  "-p", "--pid", "-P", "--parent", "-s", "--session", "--signal", "-t", "--terminal",
  "-u", "--euid", "-U", "--uid", "-r", "--runstates", "--cgroup", "--ns", "--nslist", "--env",
]);
const PROCESS_PATTERN_SWITCHES = new Set([
  "-a", "--list-full", "-l", "--list-name", "--quiet", "-v", "--inverse",
  "-w", "--lightweight", "-c", "--count", "-f", "--full", "-i", "--ignore-case",
  "-n", "--newest", "-o", "--oldest", "-x", "--exact", "-L", "--logpidfile",
  "-A", "--ignore-ancestors", "-Q", "--shell-quote", "-h", "--help", "-V", "--version",
]);

/** Process selection patterns are text; pidfile options still open files. */
function classifyProcessPatternOperandSlots(argv: readonly string[], verbIndex: number): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const extraCandidates: { value: string; index: number }[] = [];
  const positionals: number[] = [];
  const unclassified: OperandSlotClassification = {
    nonPathIndices: new Set(), extraCandidates: [], nestedCommands: [], dynamicExecution: null,
  };
  let optionsEnded = false;
  for (let i = verbIndex + 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !token.startsWith("-") || token === "-") {
      positionals.push(i);
      continue;
    }
    const long = token.startsWith("--");
    const equals = token.indexOf("=");
    const options = long
      ? [equals < 0 ? token : token.slice(0, equals)]
      : token.slice(1).split("").map((flag) => `-${flag}`);
    for (let j = 0; j < options.length; j += 1) {
      const option = options[j]!;
      const fileValue = PROCESS_PATTERN_FILE_OPTIONS.has(option);
      if (!fileValue && !PROCESS_PATTERN_LITERAL_OPTIONS.has(option)) {
        if (!PROCESS_PATTERN_SWITCHES.has(option) || (long && equals >= 0)) return unclassified;
        continue;
      }
      const attached = long ? equals >= 0 : j + 2 < token.length;
      const value = attached ? token.slice(long ? equals + 1 : j + 2) : argv[i + 1];
      if (value === undefined) return unclassified;
      nonPathIndices.add(i);
      if (!attached) nonPathIndices.add(++i);
      if (fileValue) extraCandidates.push({ value, index: i });
      break;
    }
  }
  // Unknown options or extra positionals prevent proving the pattern slot; grant no text exemption.
  if (positionals.length > 1) return unclassified;
  if (positionals[0] !== undefined) nonPathIndices.add(positionals[0]);
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null };
}

/** The file that a search looks for by a glob (`rg -g .env`, `grep --include=.env`) is named like an operand. A glob behind `!` leaves files out. */
function lookedForFile(option: string, value: string, index: number): ShellPathCandidate[] {
  const name = value.replace(/^.*\//u, "");
  if (!["-g", "--glob", "--iglob", "--include"].includes(option) || value.startsWith("!") || /^[*?]*$/u.test(name)) return [];
  return ["", "x"].map((found) => ({ value: name.replace(/[*?]+/gu, found), index, effect: "read" }));
}

/** Pattern text never opens a file; -f and later positionals do. */
function classifyGrepOperandSlots(argv: readonly string[], verbIndex: number): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const extraCandidates: { value: string; index: number }[] = [];
  const positionals: number[] = [];
  const unclassified: OperandSlotClassification = {
    nonPathIndices: new Set(), extraCandidates: [], nestedCommands: [], dynamicExecution: null,
  };
  let suppliedPattern = false;
  let optionsEnded = false;
  for (let i = verbIndex + 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !token.startsWith("-") || token === "-") {
      positionals.push(i);
      continue;
    }
    if (/^-\d+$/.test(token)) continue;
    const long = token.startsWith("--");
    const equals = token.indexOf("=");
    const options = long
      ? [equals < 0 ? token : token.slice(0, equals)]
      : token.slice(1).split("").map((flag) => `-${flag}`);
    for (let j = 0; j < options.length; j += 1) {
      const option = options[j]!;
      if (option === "--color" || option === "--colour") {
        nonPathIndices.add(i);
        continue;
      }
      const fileValue = GREP_FILE_OPTIONS.has(option);
      if (!fileValue && !GREP_LITERAL_OPTIONS.has(option)) {
        // Unknown options may consume a following word. Do not guess its role.
        if (!GREP_SWITCHES.has(option) || (long && equals >= 0)) return unclassified;
        continue;
      }
      const attached = long ? equals >= 0 : j + 2 < token.length;
      const value = attached ? token.slice(long ? equals + 1 : j + 2) : argv[i + 1];
      if (value === undefined) return unclassified;
      nonPathIndices.add(i);
      if (!attached) nonPathIndices.add(++i);
      extraCandidates.push(...fileValue ? [{ value, index: i }] : lookedForFile(option, value, i));
      if (["-e", "--regexp", "-f", "--file"].includes(option)) suppliedPattern = true;
      // A short option's attached remainder is its value, never more flags.
      break;
    }
  }
  if (!suppliedPattern && positionals[0] !== undefined) nonPathIndices.add(positionals[0]);
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null };
}

type FindOperandRole = "literal" | "path" | "write-path";

// Consume find predicate values before primaries so primary-like data cannot alter roles; unknown syntax stays checked.
const FIND_PRIMARY_OPERANDS: ReadonlyMap<string, readonly FindOperandRole[]> = new Map([
  ...[
    "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
    "-lname", "-ilname", "-regex", "-iregex", "-printf", "-context",
    "-amin", "-atime", "-cmin", "-ctime", "-mmin", "-mtime", "-used",
    "-inum", "-links", "-size", "-uid", "-gid", "-user", "-group",
    "-perm", "-type", "-xtype", "-fstype", "-maxdepth", "-mindepth", "-regextype",
  ].map((primary): [string, readonly FindOperandRole[]] => [primary, ["literal"]]),
  ...[
    "-newer", "-anewer", "-cnewer", "-samefile", "-files0-from",
  ].map((primary): [string, readonly FindOperandRole[]] => [primary, ["path"]]),
  ...["-fprint", "-fprint0", "-fls"].map((primary): [string, readonly FindOperandRole[]] => [primary, ["write-path"]]),
  ["-fprintf", ["write-path", "literal"]],
  ...[
    "-true", "-false", "-empty", "-readable", "-writable", "-executable",
    "-nouser", "-nogroup", "-print", "-print0", "-ls", "-quit", "-prune",
    "-delete", "-depth", "-daystart", "-follow", "-mount", "-xdev", "-noleaf",
    "-ignore_readdir_race", "-noignore_readdir_race", "-warn", "-nowarn",
    "!", "-not", "-a", "-and", "-o", "-or", ",",
  ].map((primary): [string, readonly FindOperandRole[]] => [primary, []]),
]);

/** `file -C` compiles each magic source into a `.mgc` file: older versions write it beside the source, newer ones in the working directory. */
function classifyFileOperandSlots(argv: readonly string[]): OperandSlotClassification {
  const extraCandidates: ShellPathCandidate[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") break;
    const equals = token.indexOf("=");
    let attached: string | undefined;
    if (longOptionAbbreviates(token, ["--magic-file"])) attached = equals < 0 ? undefined : token.slice(equals + 1);
    else if (shortClusterHas(token, "m")) attached = token.slice(token.indexOf("m") + 1) || undefined;
    else continue;
    const at = attached === undefined ? index + 1 : index;
    for (const source of (attached ?? argv[at] ?? "").split(":").filter(Boolean)) {
      for (const value of new Set([`${source}.mgc`, `${source.replace(/^.*[\\/]/u, "")}.mgc`])) extraCandidates.push({ value, index: at, effect: "write" });
    }
  }
  if (extraCandidates.length === 0) extraCandidates.push({ value: "magic.mgc", index: 0, effect: "write" });
  return { nonPathIndices: new Set(), extraCandidates, nestedCommands: [], dynamicExecution: null };
}

/** `tree -R` writes one listing into each folder that it prints. With `o` in a cluster, any later word can be the output file. */
function classifyTreeOutputs(argv: readonly string[]): OperandSlotClassification {
  const outputOption = argv.findIndex((arg) => shortClusterHas(arg, "o"));
  const perFolder = argv.some((arg) => shortClusterHas(arg, "R"));
  const extraCandidates: ShellPathCandidate[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index] ?? "";
    if (value.startsWith("-")) continue;
    if (outputOption >= 0 && index > outputOption) extraCandidates.push({ value, index, effect: "write" });
    if (perFolder) extraCandidates.push({ value: `${value}/00Tree.html`, index, effect: "write" });
  }
  return { nonPathIndices: new Set(), extraCandidates, nestedCommands: [], dynamicExecution: null };
}

function classifyFindOperandSlots(argv: readonly string[], verbIndex: number): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const extraCandidates: ShellPathCandidate[] = [];
  const unclassified: OperandSlotClassification = {
    nonPathIndices: new Set(), extraCandidates, nestedCommands: [], dynamicExecution: null,
  };
  let i = verbIndex + 1;
  // Global find options do not consume roots; debugging categories consume a separate literal.
  while (i < argv.length) {
    const token = argv[i]!;
    if (["-H", "-L", "-P", "--"].includes(token) || /^-O[0-3]$/.test(token)) { i += 1; continue; }
    if (token !== "-D") break;
    if (argv[i + 1] === undefined) return unclassified;
    nonPathIndices.add(i + 1);
    i += 2;
  }
  // Starting points end at the first primary/operator; every root remains a path.
  const roots: number[] = [];
  while (i < argv.length && !argv[i]!.startsWith("-")
    && !["!", "(", "\\(", ")", "\\)", ","].includes(argv[i]!)) roots.push(i++);
  let groups = 0;
  for (; i < argv.length; i += 1) {
    const primary = argv[i]!;
    if (primary === "-delete") {
      if (roots.length === 0) extraCandidates.push({ value: ".", index: verbIndex, effect: "write", deleteIntent: true });
      for (const index of roots) {
        nonPathIndices.add(index);
        extraCandidates.push({ value: argv[index]!, index, effect: "write", deleteIntent: true });
      }
    }
    if (primary === "(" || primary === "\\(") { groups += 1; continue; }
    if (primary === ")" || primary === "\\)") {
      if (--groups < 0) return unclassified;
      continue;
    }
    // -newerXY uses a reference file unless Y=t selects a timestamp.
    const roles = /^-newer[acmB][acmBt]$/.test(primary)
      ? [primary.endsWith("t") ? "literal" : "path"] as const
      : FIND_PRIMARY_OPERANDS.get(primary);
    // -exec, -execdir, and -ok carry variable child argv; never reinterpret them as find primaries.
    if (roles === undefined || i + roles.length >= argv.length) {
      // A `-delete` behind them deletes all the same; whether the word is one is read with the tests.
      if (argv.includes("-delete", i) && !extraCandidates.some(({ deleteIntent }) => deleteIntent)) {
        const starts = roots.length > 0 ? roots.map((index) => ({ value: argv[index] ?? "", index })) : [{ value: ".", index: verbIndex }];
        extraCandidates.push(...starts.map((start) => ({ ...start, effect: "write" as const, deleteIntent: true as const })));
      }
      return unclassified;
    }
    for (const role of roles) {
      i += 1;
      if (role === "literal") nonPathIndices.add(i);
      else {
        nonPathIndices.add(i);
        extraCandidates.push({ value: argv[i]!, index: i, effect: role === "write-path" ? "write" : "read" });
      }
    }
  }
  if (groups !== 0) return unclassified;
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null };
}

// Accept only proven uv run [--] child boundaries; unmodelled options fail closed instead of granting guessed roles.
function classifyUvRunOperandSlots(argv: readonly string[]): OperandSlotClassification | null {
  if (argv[1] !== "run") return null;

  const nonPathIndices = new Set<number>([1]);
  const extraCandidates: ShellPathCandidate[] = [];
  const nestedCommands: { value: string; index: number }[] = [];
  let childIndex = 2;
  if (argv[childIndex] === "--") {
    nonPathIndices.add(childIndex);
    childIndex += 1;
  } else if (argv[childIndex]?.startsWith("-")) {
    return {
      nonPathIndices,
      extraCandidates,
      nestedCommands,
      dynamicExecution: "unsupported uv run option before child command",
    };
  }

  const childHead = argv[childIndex];
  if (childHead === undefined || childHead.length === 0 || childHead.startsWith("-")) {
    return {
      nonPathIndices,
      extraCandidates,
      nestedCommands,
      dynamicExecution: "missing or unsupported uv run child command",
      programIndices: new Set([childIndex]),
    };
  }

  const childArgv = argv.slice(childIndex);
  const childVerb = transferCommandVerb(childHead) ?? stripCommandPath(childHead).toLowerCase();
  const childSlots = classifyOperandSlots(childArgv);
  const programIndices = new Set<number>([childIndex]);

  // Bare executables use PATH; explicit executable paths remain checked.
  nonPathIndices.add(childIndex);
  if (namesCommandPath(childHead)) extraCandidates.push({ value: childHead, index: childIndex });

  for (const index of childSlots.nonPathIndices) nonPathIndices.add(childIndex + index);
  for (const index of childSlots.programIndices ?? []) programIndices.add(childIndex + index);
  extraCandidates.push(...childSlots.extraCandidates.map((candidate) => ({
    ...candidate,
    index: childIndex + candidate.index,
  })));

  // Apply child-verb roles before exempting outer wrapper operands so direct and wrapped file authority stays identical.
  let optionsEnded = false;
  for (let index = 1; index < childArgv.length; index += 1) {
    const absoluteIndex = childIndex + index;
    const argument = childArgv[index]!;
    if (childSlots.nonPathIndices.has(index)) continue;
    if (!optionsEnded && argument === "--") {
      optionsEnded = true;
      nonPathIndices.add(absoluteIndex);
      continue;
    }
    nonPathIndices.add(absoluteIndex);
    extraCandidates.push(...operandPaths(argument, !optionsEnded, childVerb)
      .map((value) => ({ value, index: absoluteIndex })));
  }

  return {
    nonPathIndices,
    programIndices,
    childCommandIndex: childIndex,
    extraCandidates,
    nestedCommands,
    dynamicExecution: childSlots.dynamicExecution,
    ...(childSlots.unknownWriteTarget ? { unknownWriteTarget: childSlots.unknownWriteTarget } : {}),
    ...(childSlots.unreadProgram ? { unreadProgram: childSlots.unreadProgram } : {}),
  };
}

/** `curl.exe` has the options of `curl` on every host; read as an unknown program, its `@file` would look like a file of that name. */
function transferCommandVerb(head: string): "curl" | "wget" | null {
  const verb = stripCommandPath(head).toLowerCase().replace(/\.exe$/, "");
  return verb === "curl" || verb === "wget" ? verb : null;
}

// Native policies are keyed by spelling ("copy.exe" has no bare key: "copy" is copy-item's alias); stripCommandPath drops the extension, so try the typed leaf first.
function nativeOperandPolicy(head: string, verb: string): (typeof POWERSHELL_COMMAND_POLICIES)[string] | undefined {
  const typed = process.platform === "win32"
    ? head.slice(Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\")) + 1).toLowerCase().split(":", 1)[0]!.replace(/[. ]+$/, "")
    : verb;
  return POWERSHELL_COMMAND_POLICIES[typed] ?? POWERSHELL_COMMAND_POLICIES[verb] ?? POWERSHELL_COMMAND_POLICIES[verb.replace(/\.exe$/u, "")];
}

function ambiguousTransferPath(): never {
  throw new PathPolicyError({
    kind: "invalid-path",
    reason: "Shell path policy: ambiguous structured option path is not supported",
  });
}

/** Split form delimiters without splitting quoted filenames or display names. */
function splitFormValue(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quoted && char === "\\" && /["\\]/.test(value[i + 1] ?? "")) {
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === delimiter) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  if (quoted) ambiguousTransferPath();
  parts.push(value.slice(start));
  return parts;
}

function decodeFormValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.includes('"')) return trimmed;
  if (!/^"(?:[^"\\]|\\.)*"$/.test(trimmed)) ambiguousTransferPath();
  return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
}

/** Percent escapes are consumed left to right; escaped percent signs are data. */
function writeOutPaths(value: string): string[] {
  const paths: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] !== "%") continue;
    if (value[i + 1] === "%") {
      i += 1;
      continue;
    }
    const output = value.startsWith("%output", i);
    if (!output && value[i + 1] !== "{") continue;
    const open = i + (output ? 7 : 1);
    if (value[open] !== "{") ambiguousTransferPath();
    const close = value.indexOf("}", open + 1);
    if (close < 0) ambiguousTransferPath();
    const body = value.slice(open + 1, close);
    if (!body || body.includes("{")) ambiguousTransferPath();
    if (output) {
      const path = body.startsWith(">>") ? body.slice(2) : body;
      if (!path) ambiguousTransferPath();
      paths.push(path);
    }
    i = close;
  }
  return paths;
}

function readWgetrcCommand(value: string): { name: string; value: string } {
  const match = /^\s*([a-z0-9_-]+)\s*=\s*(.*?)\s*$/i.exec(value);
  if (!match) ambiguousTransferPath();
  return { name: match[1]!.replace(/[-_]/g, "").toLowerCase(), value: match[2]! };
}

/** Return only actual local references, never a display filename or payload. */
function transferStructuredPaths(verb: string, option: string, value: string): string[] {
  if (/[\0\r\n]/.test(value)) ambiguousTransferPath();
  const file = (path: string): string[] => {
    if (path.length === 0) ambiguousTransferPath();
    return path === "-" ? [] : [path];
  };
  if (verb === "wget" && (option === "-e" || option === "--execute")) {
    const command = readWgetrcCommand(value);
    const name = command.name;
    const normalize = (command: string): string => command.replaceAll("_", "");
    if ([...WGETRC_COMMAND_TABLE.path, ...WGETRC_COMMAND_TABLE.writePath].some(command => normalize(command) === name)) return file(command.value);
    if (WGETRC_COMMAND_TABLE.data.some(command => normalize(command) === name)) return [];
    if (WGETRC_COMMAND_TABLE.structured.some(command => normalize(command) === name)) {
      return transferStructuredPaths(verb, "--pinnedpubkey", command.value);
    }
    return ambiguousTransferPath();
  }
  if (["--pinnedpubkey", "--proxy-pinnedpubkey"].includes(option)) {
    return value.startsWith("sha256//") ? [] : file(value);
  }
  if (option === "--url") return value.startsWith("@") ? file(value.slice(1)) : operandPaths(value, false, verb);
  if (["-w", "--write-out"].includes(option)) return writeOutPaths(value);
  if (["-F", "--form"].includes(option)) {
    const equals = value.indexOf("=");
    if (equals < 0) ambiguousTransferPath();
    const parts = splitFormValue(value.slice(equals + 1), ";");
    const content = parts[0]!;
    // Nested multipart grammars are unsupported until their file roles are known.
    if (/^[()]/.test(content)) ambiguousTransferPath();
    const paths: string[] = [];
    const fileContent = /^[<@]/.test(content);
    if (fileContent) {
      const files = content.startsWith("@") ? splitFormValue(content.slice(1), ",") : [content.slice(1)];
      for (const path of files) paths.push(...file(decodeFormValue(path)));
    }
    for (const attribute of parts.slice(1)) {
      // A comma after upload attributes may start another file; refuse unsupported multipart grammar.
      if (fileContent && splitFormValue(attribute, ",").length !== 1) ambiguousTransferPath();
      const match = /^(type|filename|headers|encoder)=(.*)$/.exec(attribute.trim());
      if (!match) ambiguousTransferPath();
      const attributeValue = decodeFormValue(match[2]!);
      if (match[1] === "headers" && /^[<@]/u.test(attributeValue)) paths.push(...file(attributeValue.slice(1)));
    }
    return paths;
  }
  if (["-b", "--cookie"].includes(option)) return value === "" || value.includes("=") ? [] : file(value);
  if (["-E", "--cert", "--proxy-cert"].includes(option)) {
    let path = "";
    for (let i = 0; i < value.length; i += 1) {
      const char = value[i]!;
      if (char === "\\" && /[:"\\]/.test(value[i + 1] ?? "")) {
        path += value[++i]!;
      } else if (char === ":" && !(i === 1 && /^[a-z]:/i.test(value))) {
        break;
      } else {
        path += char;
      }
    }
    return file(path);
  }
  if (["-z", "--time-cond"].includes(option)) return file(value.replace(/^-/, ""));
  if (option === "--variable") {
    // These grammars can resolve files or environment values at runtime.
    return ambiguousTransferPath();
  }
  if (option === "--url-query" && value.startsWith("+")) return [];
  if (["--data-urlencode", "--url-query"].includes(option)) {
    const at = value.indexOf("@");
    const equals = value.indexOf("=");
    return at >= 0 && (equals < 0 || at < equals) ? file(value.slice(at + 1)) : [];
  }
  if (["-d", "--data", "--data-ascii", "--data-binary", "--json", "-H", "--header", "--proxy-header"].includes(option)) {
    return value.startsWith("@") ? file(value.slice(1)) : [];
  }
  return ambiguousTransferPath();
}

/** curl sends these values as they are and never opens a file for them. */
const SENT_AS_WRITTEN = new Set(["--data-raw", "--form-string", "-u", "--user", "-A", "--user-agent", "-e", "--referer", "--oauth2-bearer"]);

/** The written start of a value already makes the rest data, whatever a variable adds: curl looks for `@` and a file name only before it. */
function startsAsTransferData(option: string, start: string): boolean {
  if (SENT_AS_WRITTEN.has(option)) return true;
  if (["-b", "--cookie"].includes(option)) return start.includes("=");
  if (option === "--url-query" && start.startsWith("+")) return true;
  if (["--data-urlencode", "--url-query"].includes(option)) return /^[^@=]*=/u.test(start);
  return ["-d", "--data", "--data-ascii", "--data-binary", "--json", "-H", "--header", "--proxy-header"].includes(option) && /^[^@]/u.test(start);
}

const CURL_OWN_NAME_OPTIONS = new Set(["-O", "--remote-name", "--remote-name-all", "-J", "--remote-header-name"]);

/** The file name curl takes from a URL, or undefined when the text does not show one. */
function curlUrlFileName(url: string): string | undefined {
  // A path that ends in a folder gives that folder's name.
  const place = url.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "").replace(/[?#].*$/su, "").replace(/(?:\/\.?)+$/u, "");
  const name = /^[^/]+\/(?:.*[\\/])?([^\\/]+)$/su.exec(place)?.[1];
  return name === undefined || /^\.+$|["'$`*:<>|[\]{}\0\r\n]/u.test(name) ? undefined : name;
}

function classifyTransferOperandSlots(argv: readonly string[], verb: string, table: ShellOptionTable): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const programIndices = new Set<number>();
  const transferValues = new Map<number, { option: string; start: number }>();
  const extraCandidates: ShellPathCandidate[] = [];
  let optionsEnded = false;
  let defaultConfigDisabled = verb === "curl" && (argv[1] === "-q" || argv[1] === "--disable");
  type OptionRole = keyof ShellOptionTable;
  const roles = new Map<string, OptionRole>();
  for (const role of ["flag", "data", "optionalData", "path", "writePath", "config", "structured"] as const) {
    for (const option of table[role]) {
      roles.set(option, role);
      if (role === "flag" && option.startsWith("--")) {
        roles.set(option.startsWith("--no-") ? `--${option.slice(5)}` : `--no-${option.slice(2)}`, role);
      }
    }
  }
  // A curl transfer that names its own file writes into --output-dir, or else into the current folder. The file is judged where a URL
  // shows its name, and the folder where none does or the server may choose it.
  let ownNameIndex: number | undefined;
  let serverNames = false;
  let outputDirectory = "";
  let urls: string[] = [];
  const endTransfer = (): void => {
    if (ownNameIndex !== undefined) {
      const folder = outputDirectory || ".";
      const names = [...urls.map(curlUrlFileName), ...(serverNames || urls.length === 0 ? [undefined] : [])];
      for (const name of new Set(names)) extraCandidates.push({ value: name === undefined ? folder : `${folder}/${name}`, index: ownNameIndex, effect: "write" });
    }
    ownNameIndex = undefined;
    serverNames = false;
    outputDirectory = "";
    urls = [];
  };
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !token.startsWith("-") || token === "-") {
      urls.push(token);
      continue;
    }
    const long = token.startsWith("--");
    const equals = long ? token.indexOf("=") : -1;
    const name = equals >= 0 ? token.slice(0, equals) : token;
    // Runtime-expanded option values cannot inherit literal data exemptions.
    if (verb === "curl" && name.startsWith("--expand-")) ambiguousTransferPath();
    let options = long || roles.has(token) ? [name] : [...token.slice(1)].map(letter => `-${letter}`);
    if (long && !roles.has(name) && verb === "wget") {
      // Long abbreviations have the same file authority as the full option.
      const matches = [...roles.keys()].filter(option => option.startsWith(name));
      if (matches.length === 1) options = matches;
      else if (matches.length > 1) ambiguousTransferPath();
    }
    for (let j = 0; j < options.length; j += 1) {
      const option = options[j]!;
      const role = roles.get(option);
      // Advance clusters only for proven flags; unknown arity keeps every possible value suffix path-checked.
      if (role === undefined) break;
      if (role === "flag") {
        if (equals >= 0 && (verb !== "wget" || !/^(on|off|yes|no|0|1)$/i.test(token.slice(equals + 1)))) ambiguousTransferPath();
        if (verb === "wget" && option === "--no-config" && (equals < 0 || /^(on|yes|1)$/i.test(token.slice(equals + 1)))) defaultConfigDisabled = true;
        if (verb === "curl" && CURL_OWN_NAME_OPTIONS.has(option)) ownNameIndex = i;
        if (option === "-J" || option === "--remote-header-name") serverNames = true;
        if (verb === "curl" && (option === "--next" || option === "-:")) endTransfer();
        if (j === options.length - 1) nonPathIndices.add(i);
        continue;
      }
      const attached = long ? (equals >= 0 ? token.slice(equals + 1) : undefined) : token.slice(j + 2) || undefined;
      const valueIndex = attached === undefined ? i + 1 : i;
      const value = attached ?? argv[valueIndex];
      if (role === "optionalData" && attached === undefined && (value === undefined || value.startsWith("-"))) {
        nonPathIndices.add(i);
        break;
      }
      if (value === undefined) ambiguousTransferPath();
      // Process-side upload globbing occurs after shell expansion and cannot provide exact file authority.
      if (verb === "curl" && ["-T", "--upload-file"].includes(option) && /[\[\]{}]/.test(value)) ambiguousTransferPath();
      const writeOut = verb === "curl" && ["-w", "--write-out"].includes(option);
      const fileFormat = writeOut && value.startsWith("@");
      if (fileFormat && (value === "@" || value === "@-" || /[\0\r\n]/.test(value))) ambiguousTransferPath();
      const rcCommand = verb === "wget" && ["-e", "--execute"].includes(option) ? readWgetrcCommand(value) : undefined;
      if (option === "--output-dir") outputDirectory = value;
      if (option === "--url") urls.push(value);
      const fileOutput = role === "writePath" || rcCommand !== undefined
        && WGETRC_COMMAND_TABLE.writePath.some(command => command.replaceAll("_", "") === rcCommand.name);
      const config = role === "config" || (rcCommand !== undefined
        && WGETRC_COMMAND_TABLE.config.some(command => command.replaceAll("_", "") === rcCommand.name));
      const configPath = rcCommand?.value ?? value;
      if (config && (configPath === "" || configPath === "-" || /[\0\r\n]/.test(configPath))) ambiguousTransferPath();
      const paths = config ? [configPath] : fileFormat ? [value.slice(1)] : role === "path" || role === "writePath" ? [value] : role === "structured" ? transferStructuredPaths(verb, option, value) : [];
      nonPathIndices.add(i);
      nonPathIndices.add(valueIndex);
      if (role === "structured") programIndices.add(valueIndex);
      if (role === "structured" || role === "data") transferValues.set(valueIndex, { option, start: attached === undefined ? 0 : token.length - attached.length });
      extraCandidates.push(...paths.map(path => ({
        value: path, index: valueIndex,
        ...(config || fileFormat ? { effect: "read" as const, refuseAfterCheck: true } : writeOut || fileOutput ? { effect: "write" as const } : {}),
      })));
      i = valueIndex;
      // The first value option owns the entire suffix, even if it spells flags.
      break;
    }
  }
  endTransfer();
  return { nonPathIndices, programIndices, transferValues, extraCandidates, nestedCommands: [], dynamicExecution: null, defaultConfigDisabled };
}

// Classify non-path argv slots and embedded file references; -- ends options.
function classifyFindstrOperandSlots(argv: readonly string[], verbIndex: number): OperandSlotClassification {
  const nonPathIndices = new Set<number>();
  const extraCandidates: ShellPathCandidate[] = [];
  let patternSupplied = false;
  for (let index = verbIndex + 1; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value === "--%") { nonPathIndices.add(index); continue; }
    const attached = /^[-/]([belrsixvnmpo]*[cfgda]):(.*)$/is.exec(value);
    if (attached) {
      nonPathIndices.add(index);
      const option = attached[1]!.at(-1)!.toLowerCase();
      if (option === "c" || option === "g") patternSupplied = true;
      if (["f", "g", "d"].includes(option)) {
        const paths = option === "d" ? attached[2]!.split(";") : [attached[2]!];
        extraCandidates.push(...paths.filter(path => path.length > 0).map(path => ({ value: path, index, effect: "read" as const })));
      }
      continue;
    }
    if (/^[-/](?:[belrsixvnmpo](?:\/?[belrsixvnmpo])*|off(?:line)?)$/i.test(value)) {
      nonPathIndices.add(index);
      continue;
    }
    // Unknown options cannot prove a data exemption; their possible paths are still reads.
    if (/^[-/]/.test(value)) continue;
    if (!patternSupplied) { nonPathIndices.add(index); patternSupplied = true; }
  }
  return { nonPathIndices, extraCandidates, nestedCommands: [], dynamicExecution: null, operandEffect: "read" };
}

function classifyOperandSlots(argv: readonly string[]): OperandSlotClassification {
  const slots = classifyCommandOperandSlots(argv);
  const multiCall = argv[0] !== undefined && MULTI_CALL_BINARIES.has(commandName(argv[0]));
  const archiveArgv = multiCall ? argv.slice(1) : argv;
  const program = archiveArgv[0] === undefined ? undefined : archiveProgram(archiveArgv[0]);
  return program !== undefined && archiveMembersChooseTargets(program, archiveArgv, multiCall)
    ? { ...slots, unknownWriteTarget: slots.unknownWriteTarget ?? "The archive's members choose their own write targets." }
    : slots;
}

function classifyCommandOperandSlots(argv: readonly string[]): OperandSlotClassification {
  const skip = new Set<number>();
  const extraCandidates: ShellPathCandidate[] = [];
  const nestedCommands: { value: string; index: number }[] = [];
  const programIndices = new Set<number>();
  let dynamicExecution: string | null = null;
  const empty = { nonPathIndices: skip, programIndices, extraCandidates, nestedCommands, dynamicExecution };
  const verbIndex = 0;
  const head = argv[verbIndex];
  if (head === undefined) return empty;
  const verb = archiveProgram(head) ?? transferCommandVerb(head) ?? stripCommandPath(head).toLowerCase();
  const tarCreation = verb === "tar" && tarCreatesArchive(argv);
  const filePolicy = nativeOperandPolicy(head, verb);
  if (filePolicy?.native !== undefined && filePolicy.destination?.position !== undefined) {
    const nativeCopySwitches = /^(?:\/[a-z?]+(?:\/-?[a-z]+)*|\/-y|\/d(?::[^\\/]*)?|\/(?:[a-z]\/)+d:[^\r\n]*|\/(?:mir|purge|mov|move|compress|noclone|-?sparse|lev:\d+|mt(?::\d+)?|r:\d+|w:\d+|copy:[a-z]+|dcopy:[a-z]+|sec|secfix|timfix|xo|xn|xc|xx|xl|is|it|sl|sj|xj|xjd|xjf|fft|dst|256|njh|njs|ndl|nfl|np|eta|tee))$/iu;
    const positional: number[] = [];
    for (let index = 1; index < argv.length; index++) {
      const argument = argv[index]!;
      const output = /^\/(?:uni)?log\+?:(.*)$/iu.exec(argument);
      const input = /^\/exclude:(.*)$/iu.exec(argument);
      if (output || input) {
        skip.add(index);
        extraCandidates.push({ value: (output ?? input)![1]!, index, effect: output ? "write" : "read" });
      } else if (nativeCopySwitches.test(argument)) skip.add(index);
      else { skip.add(index); positional.push(index); }
    }
    for (const [position, index] of positional.entries()) extraCandidates.push({ value: argv[index]!, index,
      effect: position === 0 && !argv.some(argument => /^\/(?:mov|move)$/iu.test(argument)) ? "read" : "write" });
    return { ...empty, nonPathIndices: skip, extraCandidates };
  }
  if (filePolicy?.native === undefined && filePolicy?.effects.includes("file-write") && filePolicy.destination?.kind === undefined
    && filePolicy.destination?.position !== undefined) {
    const destination = filePolicy.destination;
    const destinationPosition = filePolicy.destination.position;
    const sourceEffect = filePolicy.sourceEffect ?? (filePolicy.effects.includes("read") ? "read" : "write");
    const positional: number[] = [];
    const bound = new Map<string, { value: string; index: number }>();
    for (let index = 1; index < argv.length; index++) {
      const argument = argv[index]!;
      if (argument.startsWith("-")) {
        skip.add(index);
        const colon = argument.indexOf(":");
        const key = argument.slice(1, colon < 0 ? undefined : colon).toLowerCase();
        const parameters = filePolicy.parameters.filter(parameter => parameter.replace(/[?*]$/u, "").startsWith(key));
        const parameter = parameters.length === 1 ? parameters[0] : parameters.find(parameter => parameter.replace(/[?*]$/u, "") === key);
        if (!parameter || parameter.endsWith("?")) continue;
        const valueIndex = colon < 0 ? ++index : index;
        const value = colon < 0 ? argv[valueIndex] : argument.slice(colon + 1);
        if (value === undefined) continue;
        skip.add(valueIndex);
        bound.set(parameter.replace(/[?*]$/u, ""), { value, index: valueIndex });
      } else { skip.add(index); positional.push(index); }
    }
    if (!destination.variableParameters?.some(parameter => bound.has(parameter))) {
      for (const [name, target] of bound) {
        if (destination.parameters.includes(name)) extraCandidates.push({ ...target, effect: "write" });
        else if (["path", "literalpath", "filepath"].includes(name)) extraCandidates.push({ ...target, effect: sourceEffect });
      }
      const positions = Array.from({ length: destinationPosition + 1 }, (_, position) => position).filter(position =>
        position === destinationPosition ? !destination.parameters.some(parameter => bound.has(parameter))
          : !["path", "literalpath", "filepath"].some(parameter => bound.has(parameter)));
      for (const [position, index] of positional.entries()) {
        const binding = positions[position];
        if (binding === undefined) break;
        extraCandidates.push({ value: argv[index]!, index, effect: binding === destinationPosition ? "write" : sourceEffect });
      }
    }
    return { ...empty, nonPathIndices: skip, extraCandidates };
  }
  // A short filename alias cannot prove which executable's grammar applies.
  if (process.platform === "win32" && /~[0-9]/.test(verb)) {
    return { ...empty, dynamicExecution: "unresolved short command name" };
  }
  if (verb === "curl") return classifyTransferOperandSlots(argv, verb, CURL_OPTION_TABLE);
  if (verb === "wget") return classifyTransferOperandSlots(argv, verb, WGET_OPTION_TABLE);
  if (verb === "uv") {
    const uvRun = classifyUvRunOperandSlots(argv);
    if (uvRun) return uvRun;
  }
  if (verb === "git") return classifyGitCommitOperandSlots(argv);
  const [call] = packageCallBodies(argv);
  if (call) return { ...empty, nonPathIndices: new Set([call.index]), programIndices: new Set([call.index]) };
  if (verb === "sqlite3") return classifySqliteArgumentSlots(argv);
  if (verb === "sed") return classifySedArgumentSlots(argv);
  if (verb === "find") return classifyFindOperandSlots(argv, verbIndex);
  if (verb === "file" && fileCompilesMagic(argv)) return classifyFileOperandSlots(argv);
  if (verb === "tree" && argv.some((arg) => shortClusterHas(arg, "oR"))) return classifyTreeOutputs(argv);
  if (verb === "findstr" || verb === "findstr.exe") return classifyFindstrOperandSlots(argv, verbIndex);
  if (["grep", "egrep", "fgrep"].includes(verb)) return classifyGrepOperandSlots(argv, verbIndex);
  if (verb === "pgrep") return classifyProcessPatternOperandSlots(argv, verbIndex);
  if (verb === "kill") {
    // Signals and PIDs are data; substitutions and redirects retain independent checks.
    for (let i = verbIndex + 1; i < argv.length; i += 1) skip.add(i);
    return empty;
  }
  if (COMPILER_COMMANDS.has(verb)) return classifyCompilerOperandSlots(argv, verbIndex);
  if (verb === "tar") {
    const listing = parseTarListing(argv.slice(verbIndex));
    if (listing) {
      for (let i = verbIndex + 1; i < argv.length; i += 1) skip.add(i);
      extraCandidates.push(...listing.archivePaths.map((value, index) => ({ value, index: listing.archiveArgIndices[index]!, effect: "read" as const })));
      return empty;
    }
  }
  const spec = NON_PATH_OPERAND_SPECS.get(verb);
  if (!spec) return empty;
  if (spec.unsupportedExecution) return { ...empty, dynamicExecution: "nested shell dialect is not supported" };
  const valueOptions = new Set([...spec.valueOptions ?? [], ...spec.pathValueOptions ?? []]);

  // A normally data-only slot stays path-checked when its value opens or executes content.
  const exempts = (value: string, index: number, option?: string): boolean => {
    if (verb === "openssl" && option && OPENSSL_PASSPHRASE_OPTIONS.has(option) && value.startsWith("file:")) {
      extraCandidates.push({ value: value.slice(5), index });
      return true;
    }
    return true;
  };

  let programTaken = spec.firstPositionalIsProgram !== true;
  let optionsEnded = false;
  for (let i = verbIndex + 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    // Forwarding abbreviations cannot grant debugger roles to child arguments; normalize only the option prefix.
    const optionName = token.replace(/^--?/, "--");
    const mayForward = token.startsWith("-") && optionName.length > 2
      && spec.forwardingOptions !== undefined
      && [...spec.forwardingOptions].some((option) => option.startsWith(optionName));
    if (!optionsEnded && (token === "--" || mayForward)) {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith("-") && token.length > 1) {
      // The numeric key-size form is data; other algorithm operands can load files.
      if (verb === "openssl" && token === "-newkey" && /^rsa:\d+$/.test(argv[i + 1] ?? "")) {
        skip.add(++i);
        continue;
      }
      // Value-taking short options own the remaining token; preserve leading - and = as path bytes.
      const carried = readOptionValue(argv, i, valueOptions);
      if (carried) {
        const index = carried.consumedNext ? i + 1 : i;
        if (spec.programSuppliedBy?.has(carried.option)) programTaken = true;
        if (spec.pathValueOptions?.has(carried.option)) {
          skip.add(i);
          skip.add(index);
          const values = ["awk", "gawk", "mawk", "nawk"].includes(verb)
            ? operandPaths(carried.value, false, verb) : [carried.value];
          let effect: PathEffect | undefined;
          if (spec.writePathValueOptions?.has(carried.option)) effect = "write";
          else if (verb === "ssh-keygen" && carried.option === "-f") effect = keyGenerationInspectsInput(argv) ? "read" : "write";
          else if (verb === "sort" && ["-T", "--temporary-directory"].includes(carried.option)) effect = "write";
          else if (verb === "tar") effect = ["-f", "--file"].includes(carried.option) ? tarCreation ? "write" : "read"
            : ["-C", "--directory"].includes(carried.option) ? tarCreation ? "read" : "write" : "read";
          else if (SHELL_OUTPUT_PATH_OPTIONS.has(carried.option) && !NON_OUTPUT_COMMANDS.has(verb)
            || ["cp", "mv", "install", "ln"].includes(verb) && ["-t", "--target-directory"].includes(carried.option)) effect = "write";
          extraCandidates.push(...values.map(value => ({ value, index, ...(effect ? { effect } : {}) })));
        } else {
          if (spec.nestedCommandOptions?.has(carried.option)) programIndices.add(index);
          if (["rg", "ag", "ack"].includes(verb)) extraCandidates.push(...lookedForFile(carried.option, carried.value, index));
          if (exempts(carried.value, index, carried.option)) {
            skip.add(i);
            skip.add(index);
          }
        }
        if (carried.consumedNext) i += 1;
        continue;
      }
      const equals = token.indexOf("=");
      const name = equals > 0 ? token.slice(0, equals) : token;
      const carriedPath = spec.valueOptions?.has(name) ? null
        : spec.pathValueOptions && readOptionValue(argv, i, spec.pathValueOptions);
      if (carriedPath) {
        if (spec.programSuppliedBy?.has(carriedPath.option)) programTaken = true;
        const index = carriedPath.consumedNext ? i + 1 : i;
        // A value beginning with '-' is still a path, not another option.
        if (carriedPath.value.startsWith("-")) extraCandidates.push({ value: carriedPath.value, index });
        if (carriedPath.consumedNext) i += 1;
        continue;
      }
      if (spec.programSuppliedBy?.has(name)) programTaken = true;
      const normalizedName = name.replace(/^--?/, "--");
      const mayConsumeValue = spec.abbreviatedValueOptions === true
        && spec.valueOptions?.has(name) !== true
        && [...spec.pathValueOptions ?? [], ...spec.valueOptions ?? []]
          .some((option) => option.replace(/^--?/, "--").startsWith(normalizedName));
      if (spec.pathValueOptions?.has(name) === true || mayConsumeValue) {
        // Consume path-valued options without exempting their values.
        if (equals < 0) i += 1;
        continue;
      }
      const carriesCode = spec.valueOptions?.has(name) === true
        || spec.clusteredCodeOption?.test(token) === true;
      if (!carriesCode) continue;
      if (equals > 0) {
        if (exempts(token.slice(equals + 1), i, name)) skip.add(i);
        continue;
      }
      if (i + 1 < argv.length) {
        if (exempts(argv[i + 1]!, i + 1, name)) skip.add(i + 1);
        i += 1;
      }
      continue;
    }
    if (!programTaken) {
      if (exempts(token, i)) skip.add(i);
      programTaken = true;
    }
  }
  if (tarCreation) for (let index = 1; index < argv.length; index++) {
    if (!skip.has(index) && !argv[index]!.startsWith("-")) {
      skip.add(index);
      extraCandidates.push({ value: argv[index]!, index, effect: "read" });
    }
  }
  if (verb === "patch" || verb === "gzip") {
    const separator = argv.indexOf("--");
    const positionals = argv.flatMap((argument, index) => index > 0 && index !== separator && !skip.has(index)
      && (separator >= 0 && index > separator || !argument.startsWith("-") || argument === "-") ? [index] : []);
    const output = verb === "patch" && extraCandidates.some(candidate => candidate.effect === "write");
    const reads = argv.some((argument, index) => !skip.has(index) && (separator < 0 || index < separator)
      && (verb === "patch" ? !output && ["--dry-run", "--check"].includes(argument)
        : ["--stdout", "--to-stdout", "--test", "--list"].includes(argument) || /^-[^-]*[ctl]/u.test(argument)));
    for (const [position, index] of positionals.entries()) {
      skip.add(index);
      extraCandidates.push({ value: argv[index]!, index, effect: verb === "gzip" ? reads ? "read" : "write" : position === 0 && !output && !reads ? "write" : "read" });
    }
  }
  return { nonPathIndices: skip, programIndices, extraCandidates, nestedCommands, dynamicExecution };
}

function keyGenerationInspectsInput(argv: readonly string[]): boolean {
  const readFlags = new Set(["-l", "-L", "-y", "-e", "-i", "-F", "-Q", "-r"]);
  const mutatingFlags = new Set(["-p", "-c", "-A", "-R", "-H", "-s", "-k", "-M"]);
  const valueOptions = new Set(["-f", "-a", "-b", "-t", "-m", "-C", "-N", "-P", "-I", "-n", "-V", "-z", "-s", "-D", "-O", "-w", "-R", "-M"]);
  let reads = false;
  let mutates = false;
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]!;
    if (!/^-[^-]/u.test(argument)) continue;
    for (let position = 1; position < argument.length; position++) {
      const option = "-" + argument[position];
      reads ||= readFlags.has(option);
      mutates ||= mutatingFlags.has(option);
      if (valueOptions.has(option)) { if (position === argument.length - 1) index++; break; }
    }
  }
  return reads && !mutates;
}

interface CommandPolicyView {
  argv: readonly (string | undefined)[];
  words: readonly ShellWord[];
  knownArgv: readonly string[];
  slots: OperandSlotClassification;
  offset: number;
  executableHeads: readonly { value: string; word: ShellWord; cwd: string | null }[];
  wrapperPaths: readonly { value: string; word: ShellWord; cwd: string | null }[];
  wrapperCwds: readonly { value: string; word: ShellWord; cwd: string | null }[];
  environment: Readonly<Record<string, string | undefined>>;
  unsetVariables: readonly string[];
  cwd: string | null;
  unsupported?: { reason: string; word?: ShellWord };
}

/** Follow only wrapper boundaries whose complete child position is proven. */
function projectCommandPolicyView(
  event: ShellCommandEvent,
  initialSlots?: OperandSlotClassification,
  resolveDirectory: (path: string, cwd: string) => string = (path, cwd) => resolveShellFilesystemPath(path, cwd, { dialect: "bash" }),
): CommandPolicyView {
  let projectedArgv = event.argv;
  let projectedWords = event.effective.words;
  let offset = 0;
  const executableHeads: { value: string; word: ShellWord; cwd: string | null }[] = [];
  const wrapperPaths: { value: string; word: ShellWord; cwd: string | null }[] = [];
  const wrapperCwds: { value: string; word: ShellWord; cwd: string | null }[] = [];
  // Crossing a process wrapper preserves only exported variables before applying canonical env changes.
  let environment: Record<string, string | undefined> = { ...event.exportedEnvironment };
  const unsetVariables = new Set(event.unsetVariables);
  let cwd = event.cwd;
  let unsupported: { reason: string; word?: ShellWord } | undefined;
  const captureExecutableHead = (): void => {
    const head = projectedArgv[0];
    const word = projectedWords[0];
    if (head !== undefined && namesCommandPath(head) && word) executableHeads.push({ value: head, word, cwd });
  };
  let knownArgv: readonly string[] = [];
  let slots = initialSlots ?? classifyOperandSlots([]);
  for (;;) {
    const effective = effectiveShellWords(projectedWords);
    for (const path of effective.wrapperPaths) {
      const value = staticShellWord(path);
      if (value === undefined) {
        unsupported = { reason: "unresolved projected wrapper path", word: path };
        break;
      }
      wrapperPaths.push({ value, word: path, cwd });
    }
    if (unsupported) break;
    for (const transition of effective.environmentTransitions) {
      if (transition.kind === "reset") {
        environment = {};
        unsetVariables.clear();
      } else if (transition.kind === "unset") {
        delete environment[transition.name];
        unsetVariables.add(transition.name);
      } else if (transition.kind === "set") {
        const assignment = transition.assignment;
        assertStableShellEnvironmentVariable(assignment.name, assignment.value, "environment");
        environment[assignment.name] = staticShellWord(assignment.value);
        unsetVariables.delete(assignment.name);
      } else {
        const value = staticShellWord(transition.path);
        if (value === undefined) {
          unsupported = { reason: "unresolved projected wrapper working directory", word: transition.path };
          break;
        }
        wrapperCwds.push({ value, word: transition.path, cwd });
        try { cwd = cwd === null ? null : resolveDirectory(value, cwd); }
        catch (error) {
          if (!(error instanceof Error) || !("code" in error)) throw error;
          unsupported = { reason: "cannot resolve projected wrapper working directory", word: transition.path };
          break;
        }
      }
    }
    if (unsupported) break;
    projectedWords = effective.words;
    projectedArgv = projectedWords.map((word) => staticShellWord(word));
    if (effective.unsupported) {
      unsupported = { reason: effective.unsupported, word: projectedWords[0] };
      break;
    }
    captureExecutableHead();
    knownArgv = projectedArgv.map((argument, index) =>
      argument ?? displayShellWord(projectedWords[index]!));
    slots = offset === 0 && initialSlots ? initialSlots : classifyOperandSlots(knownArgv);
    if (slots.childCommandIndex === undefined) break;
    const childIndex = slots.childCommandIndex;
    offset += childIndex;
    projectedArgv = projectedArgv.slice(childIndex);
    projectedWords = projectedWords.slice(childIndex);
  }
  return {
    argv: projectedArgv, words: projectedWords, knownArgv, slots, offset,
    executableHeads, wrapperPaths, wrapperCwds, environment, unsetVariables: [...unsetVariables], cwd,
    ...(unsupported ? { unsupported } : {}),
  };
}

export interface ProjectedShellCommand {
  argv: readonly (string | undefined)[];
  words: readonly ShellWord[];
  environment: Readonly<Record<string, string | undefined>>;
  unsetVariables: readonly string[];
  cwd: string | null;
}

/** Structural consumers apply command-head rules to the same proven child. */
export function projectFixedChildShellCommand(event: ShellCommandEvent): ProjectedShellCommand {
  const view = projectCommandPolicyView(event);
  return {
    argv: view.argv,
    words: view.words,
    environment: view.environment,
    unsetVariables: view.unsetVariables,
    cwd: view.cwd,
  };
}


function buildRecursiveBlockMessage(
  commandToken: string,
  commandName: string,
  flag?: string,
): string {
  const head = flag
    ? `Sandbox: recursive shell filesystem traversal is not allowed: ${commandToken} ${flag}`
    : `Sandbox: recursive shell filesystem traversal is not allowed: ${commandToken}`;
  const capability = SHELL_TRAVERSAL_GUIDANCE[commandName];
  if (!capability) return `${head} ${t("be_shellPathPolicy.guidanceNoAlt")}`;
  const guidanceKey = capability.kind === "builtin"
    ? "be_shellPathPolicy.guidanceWithAlt"
    : capability.kind === "conditional"
      ? "be_shellPathPolicy.guidanceConditional"
      : "be_shellPathPolicy.guidanceUnavailable";
  return `${head} ${t(guidanceKey, { alt: t(capability.messageKey) })}`;
}

export type { ShellExecutionFacts } from "../shared/shell-execution.js";
class PathPolicyError extends Error {
  constructor(readonly violation: ShellPathPolicyViolation) { super(violation.reason); }
}
function decline(reason: string, word?: ShellWord): never {
  throw new ShellExecutionError(reason, word?.source.raw);
}

// Unknown bytes get data roles only when expansion cannot erase or split the word; state expansion handles known arrays and empty scalars.
function assertProjectedOperandCardinality(
  argv: readonly (string | undefined)[],
  words: readonly ShellWord[],
): void {
  const unknown = argv.findIndex((argument, index) => argument === undefined
    && !shellWordHasSingleField(words[index]!));
  if (unknown >= 0) decline("unresolved command argument count", words[unknown]);
}

// These commands mutate control files without naming those files as operands.
const IMPLICIT_GIT_WRITE_TARGETS: Readonly<Record<string, string>> = Object.freeze({
  config: "config", clone: "config", remote: "config", "update-ref": "refs", "symbolic-ref": "HEAD",
  init: "hooks", add: "index", commit: "HEAD", checkout: "HEAD", switch: "HEAD",
  reset: "HEAD", restore: "index", merge: "HEAD", rebase: "HEAD",
  "cherry-pick": "HEAD", revert: "HEAD", fetch: "refs", pull: "refs", push: "refs",
  branch: "refs/heads", tag: "refs/tags", stash: "refs/stash", "update-index": "index",
  "read-tree": "index", repack: "objects", "pack-refs": "packed-refs", gc: "objects",
  prune: "objects", worktree: "worktrees", submodule: "config", reflog: "logs",
  notes: "refs/notes", replace: "refs/replace", bisect: "BISECT_LOG",
});
// Options of git clone and git init: long options that take a value, long flags, and short letters mapped to their long option.
interface GitOptionTable { values: readonly string[]; flags: readonly string[]; short: Readonly<Record<string, string>> }
const GIT_CLONE_OPTIONS: GitOptionTable = {
  values: ["origin", "branch", "upload-pack", "reference", "reference-if-able", "depth", "config", "template", "filter", "jobs", "server-option",
    "shallow-since", "shallow-exclude", "bundle-uri", "ref-format", "revision", "separate-git-dir"],
  flags: ["local", "no-local", "no-hardlinks", "shared", "dissociate", "quiet", "verbose", "progress", "no-progress", "checkout", "no-checkout",
    "reject-shallow", "no-reject-shallow", "bare", "mirror", "sparse", "also-filter-submodules", "single-branch", "no-single-branch", "tags", "no-tags",
    "recurse-submodules", "recursive", "shallow-submodules", "no-shallow-submodules", "remote-submodules", "no-remote-submodules", "ipv4", "ipv6"],
  short: { o: "origin", b: "branch", u: "upload-pack", c: "config", j: "jobs", l: "local", s: "shared", q: "quiet", v: "verbose", n: "no-checkout" },
};
const GIT_INIT_OPTIONS: GitOptionTable = {
  values: ["template", "separate-git-dir", "object-format", "ref-format", "initial-branch"],
  flags: ["quiet", "bare", "shared"],
  short: { q: "quiet", b: "initial-branch" },
};

// Everyday work in a repository that exists. The tables are closed: an option missing here deletes or overwrites history, throws
// changes away, or names a program, and the command keeps its floor. `settings` are the options that write the repository's configuration.
const EVERYDAY_GIT: Readonly<Record<string, GitOptionTable & { settings?: readonly string[] }>> = {
  add: {
    values: ["chmod"], flags: ["all", "update", "force", "verbose", "dry-run", "intent-to-add", "renormalize", "ignore-errors", "sparse"],
    short: { A: "all", u: "update", f: "force", v: "verbose", n: "dry-run", N: "intent-to-add" },
  },
  commit: {
    values: ["message", "file", "author", "date", "trailer", "reuse-message", "cleanup", "fixup", "squash"],
    flags: ["all", "quiet", "verbose", "no-verify", "allow-empty", "allow-empty-message", "signoff", "no-gpg-sign", "only", "include", "no-edit", "dry-run"],
    short: { m: "message", F: "file", C: "reuse-message", a: "all", q: "quiet", v: "verbose", n: "no-verify", s: "signoff", o: "only", i: "include" },
  },
  branch: {
    values: ["set-upstream-to"], flags: ["quiet", "track", "no-track", "move", "unset-upstream"],
    short: { u: "set-upstream-to", t: "track", m: "move", q: "quiet" }, settings: ["set-upstream-to", "track", "move", "unset-upstream"],
  },
  checkout: { values: ["new-branch"], flags: ["quiet", "track", "no-track", "detach", "progress"], short: { b: "new-branch", q: "quiet", t: "track", d: "detach" }, settings: ["track"] },
  switch: { values: ["create"], flags: ["quiet", "track", "no-track", "detach", "progress"], short: { c: "create", q: "quiet", t: "track", d: "detach" }, settings: ["track"] },
  merge: {
    values: ["message", "file", "into-name"],
    flags: ["ff", "no-ff", "ff-only", "squash", "no-squash", "commit", "no-commit", "no-edit", "quiet", "verbose", "stat", "no-stat", "signoff", "allow-unrelated-histories", "continue"],
    short: { m: "message", F: "file", q: "quiet", v: "verbose", n: "no-stat" },
  },
  fetch: {
    values: ["depth", "deepen", "shallow-since", "jobs"], flags: ["all", "tags", "no-tags", "quiet", "verbose", "unshallow", "multiple", "progress", "dry-run"],
    short: { t: "tags", n: "no-tags", q: "quiet", v: "verbose", m: "multiple", j: "jobs" },
  },
  pull: {
    values: ["depth", "jobs"], flags: ["all", "tags", "no-tags", "ff", "no-ff", "ff-only", "no-rebase", "no-edit", "squash", "quiet", "verbose", "progress"],
    short: { q: "quiet", v: "verbose", t: "tags", j: "jobs" },
  },
  push: {
    values: ["push-option", "repo"], flags: ["all", "tags", "follow-tags", "set-upstream", "atomic", "no-verify", "quiet", "verbose", "progress", "porcelain", "dry-run"],
    short: { u: "set-upstream", q: "quiet", v: "verbose", n: "dry-run", o: "push-option" }, settings: ["set-upstream"],
  },
};
// Settings given for one command that name no program.
const HARMLESS_GIT_SETTING = /^(?:(?:user\.(?:name|email)|init\.defaultbranch|core\.quotepath|color\.[a-z.]+|advice\.[a-z.]+)(?:=|$)|(?:commit|tag)\.gpgsign=(?:false|no|off|0)$)/iu;
const HARMLESS_GIT_OPTIONS = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs"]);
// Variables through which git runs a program or reads other settings. The author's are none.
const GIT_PROGRAM_VARIABLE = /^(?:GIT_(?!(?:(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)|TERMINAL_PROMPT|MERGE_AUTOEDIT)$)\w+|EDITOR|VISUAL|PAGER|SSH_ASKPASS|HOME|XDG_CONFIG_HOME)$/u;

const NETWORK_URL_OPERAND = /^(?:https?|wss?|ftps?|ssh|git|git\+https|git\+ssh):\/\/(?!(?:[^/\\?#@]*@)?-)[^/\\?#\s]/i;
const DOS_DEVICE_SEGMENT = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$/i;

// Win32 collapses a segment of dots or one that ends in a dot or a space (`x./..` climbs too), and opens a device by its name.
function keepsItsSegments(path: string): boolean {
  return !path.includes("\\") && path.split(/[/?#]/).every((segment) => !/[. ]$/.test(segment) && !DOS_DEVICE_SEGMENT.test(segment));
}

function keepsColonSegments(value: string): boolean {
  return keepsItsSegments(value) && value.split(":").every(keepsItsSegments);
}
function gitSubcommandIndex(argv: readonly (string | undefined)[]): number {
  let start = 1;
  while (start < argv.length) {
    const token = argv[start];
    if (token === "-C" || token === "-c") { if (argv[start + 1] === undefined) return -1; start += 2; }
    else if (HARMLESS_GIT_OPTIONS.has(token ?? "")) start += 1;
    else break;
  }
  return start;
}

/** The values of git's `-C` options in order; git enters each folder from the one before. An unknown value is undefined. */
function gitFolderOptions(argv: readonly (string | undefined)[]): (string | undefined)[] {
  const folders: (string | undefined)[] = [];
  for (let index = 1; index < argv.length; index++) {
    const option = argv[index];
    if (!option?.startsWith("-")) break;
    if (option === "-C") folders.push(argv[++index]);
    else if (option.startsWith("-C")) folders.push(option.slice(2));
    else if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"].includes(option)) index++;
  }
  return folders;
}

function isGitOutputOperand(argv: readonly (string | undefined)[], index: number): boolean {
  return argv[index - 1] === "--output" || argv[index]?.startsWith("--output=") === true;
}

/** The file git writes for an output operand, spelled from the folder git was started in, or undefined when a `-C` folder is unknown. */
function gitOutputPath(argv: readonly (string | undefined)[], path: string): string | undefined {
  let target: string | undefined = "";
  for (const next of [...gitFolderOptions(argv), path]) {
    // A drive-relative name keeps its own spelling, so the path check sees it.
    if (next !== undefined && (isAbsolute(next) || process.platform === "win32" && /^[A-Za-z]:/u.test(next))) target = next;
    else if (next === undefined || target === undefined) target = undefined;
    else target = target && next ? `${target}/${next}` : target || next;
  }
  return target;
}

// A network URL operand, left to the egress proxy, skips the path checks. Any command may still open it as a Win32 path
// (`curl -o`, `tar -xf`): `cwd\https:\host\...`, which cannot be opened through its `scheme:` component unless a segment collapses it.
export function isNetworkUrlOperand(value: string): boolean {
  return NETWORK_URL_OPERAND.test(value) && keepsItsSegments(value.slice(value.indexOf("//") + 2));
}

const everydayGitWith = (verb: string, flags: readonly string[], short: GitOptionTable["short"]): GitOptionTable =>
  ({ values: EVERYDAY_GIT[verb]?.values ?? [], flags: [...EVERYDAY_GIT[verb]?.flags ?? [], ...flags], short: { ...EVERYDAY_GIT[verb]?.short, ...short } });
// Commands whose first operand is another repository.
const GIT_REMOTE_COMMANDS: Readonly<Record<string, GitOptionTable>> = {
  clone: GIT_CLONE_OPTIONS,
  fetch: everydayGitWith("fetch", ["force", "prune", "no-prune", "no-prune-tags", "no-recurse-submodules", "update-shallow", "no-write-fetch-head"], { f: "force", p: "prune" }),
  pull: everydayGitWith("pull", ["force", "prune", "rebase"], { f: "force", p: "prune", r: "rebase" }),
  push: everydayGitWith("push", ["force", "force-with-lease", "delete", "mirror", "prune"], { f: "force", d: "delete" }),
  "ls-remote": { values: ["sort"], flags: ["heads", "branches", "tags", "refs", "quiet", "exit-code", "symref"], short: { h: "heads", b: "branches", t: "tags", q: "quiet" } },
};
// The same after the remote's name.
const GIT_REMOTE_SUBCOMMANDS: Readonly<Record<string, GitOptionTable>> = {
  add: { values: ["track", "master"], flags: ["fetch", "tags", "no-tags", "mirror"], short: { t: "track", m: "master", f: "fetch" } },
  "set-url": { values: [], flags: ["push", "add"], short: {} },
};
// The address a hook is told, also by an ssh name without a user. Two letters at least, so no drive.
const HOOK_ADDRESS = /^(?:[\w.-]+@)?[a-z0-9][\w.-]+:([\w./~-]+)$/i;
const SSH_REPOSITORY = /^[\w.][\w.-]*@[a-z0-9][a-z0-9.-]*:([\w./~-]+)$/i;

/** Whether `argv[index]` is a repository on another computer (`user@host:path`) where git reads one. Anywhere else the spelling can name a file stream. */
export function isGitSshRepository(argv: readonly (string | undefined)[], index: number): boolean {
  const start = /^git(?:\.exe)?$/i.test(stripCommandPath(argv[0] ?? "")) ? gitSubcommandIndex(argv) : -1;
  if (start < 0 || index <= start) return false;
  // `git hook run <hook> -- <remote> <address>`, as a push starts its hook.
  const toHook = argv[start] === "hook" && argv[start + 1] === "run" && argv[index - 2] === "--";
  const path = (toHook ? HOOK_ADDRESS : SSH_REPOSITORY).exec(argv[index] ?? "")?.[1];
  if (path === undefined || !keepsItsSegments(path)) return false;
  if (toHook) return true;
  const remote = argv[start] === "remote";
  const table = remote ? GIT_REMOTE_SUBCOMMANDS[argv[start + 1] ?? ""] : GIT_REMOTE_COMMANDS[argv[start] ?? ""];
  if (table === undefined) return false;
  const first = start + (remote ? 2 : 1);
  // The word is replaced by one no command holds, which shows whether git takes it as that operand.
  const args = argv.slice(first).map((word, at) => at === index - first ? "\0" : word);
  return parseGitOptions(args, table)?.operands[remote ? 1 : 0] === "\0";
}

const GIT_DIFF_FLAGS = ["stat", "numstat", "shortstat", "name-only", "name-status", "raw", "patch", "no-patch", "quiet", "no-color", "color", "no-ext-diff", "no-textconv"];
const GIT_COLON_COMMANDS: Readonly<Record<string, GitOptionTable>> = {
  log: { values: ["max-count", "skip", "since", "until", "after", "before", "author", "committer", "grep", "date", "encoding", "abbrev", "unified"], flags: [...GIT_DIFF_FLAGS, "format", "pretty", "oneline", "graph", "decorate", "no-decorate", "all", "branches", "tags", "remotes", "first-parent", "merges", "no-merges", "reverse", "abbrev-commit", "no-abbrev-commit", "follow"], short: { n: "max-count", p: "patch", s: "no-patch", q: "quiet", U: "unified" } },
  show: { values: ["date", "encoding", "abbrev", "unified"], flags: [...GIT_DIFF_FLAGS, "format", "pretty", "oneline", "no-notes", "no-decorate", "abbrev-commit", "no-abbrev-commit", "check"], short: { p: "patch", s: "no-patch", q: "quiet", U: "unified" } },
  diff: { values: ["unified", "abbrev", "submodule"], flags: [...GIT_DIFF_FLAGS, "cached", "staged", "ignore-all-space", "ignore-space-change", "ignore-space-at-eol", "no-renames", "check", "summary", "no-prefix"], short: { p: "patch", s: "no-patch", q: "quiet", w: "ignore-all-space", b: "ignore-space-change", U: "unified" } },
  "cat-file": { values: [], flags: ["allow-unknown-type", "follow-symlinks"], short: { p: "-p", t: "-t", s: "-s", e: "-e" } },
};
const DOCKER_RUN_OPTIONS: GitOptionTable = { values: ["publish", "name", "env", "network", "platform", "pull", "restart", "user", "workdir", "entrypoint", "hostname", "memory", "cpus", "expose", "label"], flags: ["detach", "rm", "interactive", "tty", "init", "publish-all", "read-only"], short: { d: "detach", i: "interactive", t: "tty", P: "publish-all", p: "publish", e: "env", u: "user", w: "workdir", m: "memory", l: "label" } };
const DOCKER_IMAGE_OPTIONS: GitOptionTable = { values: ["platform"], flags: ["all-tags", "quiet", "disable-content-trust"], short: { a: "all-tags", q: "quiet" } };
const DOCKER_COLON_COMMANDS: Readonly<Record<string, { table: GitOptionTable; imageOperands: number; stopAtOperand?: true }>> = {
  run: { table: DOCKER_RUN_OPTIONS, imageOperands: 1, stopAtOperand: true }, create: { table: DOCKER_RUN_OPTIONS, imageOperands: 1, stopAtOperand: true },
  pull: { table: DOCKER_IMAGE_OPTIONS, imageOperands: 1 }, push: { table: DOCKER_IMAGE_OPTIONS, imageOperands: 1 }, tag: { table: { values: [], flags: [], short: {} }, imageOperands: 2 },
};
// A source can be empty for deletion or just @ for HEAD. An SSH address is not a refspec.
const GIT_REFSPEC = /^\+?(?:@|(?![-/.])[^:\s/@][^:\s@]*)?:(?![/.])[^:\s/@][^:\s@]*$/;
const GIT_OBJECT_SPEC = /^(?:[A-Za-z0-9_][A-Za-z0-9_./~^{}@-]*|:[0-3])?:(?![/\\])[^\s:]+$/;
const DOCKER_PORT_SPEC = /^(?:(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):)?(?:\d+(?:-\d+)?)?:\d+(?:-\d+)?(?:\/(?:tcp|udp|sctp))?$/;
const DOCKER_IMAGE_REF = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::\d+)?\/)?[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@[a-z0-9]+:[0-9a-fA-F]{32,})?$/;

/** Whether `argv[index]` is a proven non-file colon operand for git or docker. */
export function isNonPathColonOperand(argv: readonly (string | undefined)[], index: number): boolean {
  const word = argv[index];
  if (word === undefined || !word.includes(":")) return false;
  const head = stripCommandPath(argv[0] ?? "");
  if (/^git(?:\.exe)?$/i.test(head)) {
    const start = gitSubcommandIndex(argv);
    const subcommand = start >= 0 && index > start ? argv[start] ?? "" : "";
    const table = GIT_COLON_COMMANDS[subcommand] ?? (subcommand === "push" || subcommand === "fetch" ? GIT_REMOTE_COMMANDS[subcommand] : undefined);
    const parsed = table && parseGitOptions(argv.slice(start + 1), table);
    if (parsed === undefined) return false;
    const rel = index - (start + 1), opt = parsed.optionValues.get(rel);
    if (opt !== undefined) return (subcommand === "log" || subcommand === "show") && (opt.name === "format" || opt.name === "pretty") && (word.startsWith("--format=") || word.startsWith("--pretty=")) && opt.value.includes(":") && keepsColonSegments(opt.value);
    const pos = parsed.operandIndices.indexOf(rel);
    if (pos < 0) return false;
    if (subcommand === "push" || subcommand === "fetch") return pos >= 1 && !(subcommand === "fetch" && parsed.options.has("multiple")) && GIT_REFSPEC.test(word) && keepsColonSegments(word);
    if (pos >= parsed.beforeSeparator) return false;
    if (subcommand === "cat-file") {
      const hasMode = ["-p", "-t", "-s", "-e"].some((flag) => parsed.options.has(flag));
      if (!(hasMode ? parsed.operands.length === 1 && pos === 0 : parsed.operands.length === 2 && ["blob", "tree", "commit", "tag"].includes(parsed.operands[0] ?? "") && pos === 1)) return false;
    } else if (subcommand !== "show" && subcommand !== "diff") return false;
    return GIT_OBJECT_SPEC.test(word) && keepsColonSegments(word);
  }
  if (!/^docker(?:\.exe)?$/i.test(head) || index < 2) return false;
  const spec = DOCKER_COLON_COMMANDS[argv[1] ?? ""];
  const parsed = spec && parseGitOptions(argv.slice(2), spec.table, { exactLong: true, ...(spec.stopAtOperand ? { stopAtOperand: true as const } : {}) });
  if (spec === undefined || parsed === undefined) return false;
  const rel = index - 2, opt = parsed.optionValues.get(rel);
  if (opt !== undefined) return opt.name === "publish" && DOCKER_PORT_SPEC.test(opt.value) && keepsColonSegments(opt.value);
  const pos = parsed.operandIndices.indexOf(rel);
  return pos >= 0 && pos < spec.imageOperands && (spec.stopAtOperand === true || parsed.operands.length <= spec.imageOperands) && DOCKER_IMAGE_REF.test(word) && keepsColonSegments(word);
}

/** Whether the command gave such a variable another value than the one it started with. */
function setsGitProgramVariable(environment: EverydayGitFacts["environment"], started: EverydayGitFacts["environment"]): boolean {
  const nameOf = (name: string): string => process.platform === "win32" ? name.toUpperCase() : name;
  return Object.entries(environment).some(([name, value]) => GIT_PROGRAM_VARIABLE.test(nameOf(name))
    && (value === undefined || value !== Object.entries(started).find(([key]) => nameOf(key) === nameOf(name))?.[1]));
}
// Operands known only when the command runs that are still harmless: a file pattern gives add and commit file names, and these two give push the current branch.
const FILE_PATTERN = /^(?!-)(?=.*[*?[])[\w.@%+=,:~/\\*?[\]!^-]+$/u;
export const CURRENT_BRANCH = /^("?)\$\((?:git branch --show-current|git rev-parse --abbrev-ref HEAD)\)\1$/u;

/** The arguments are a git read by one of Ave's two checks; the two reads that name the current branch belong to a push. */
export function isProvenGitRead(argv: readonly (string | undefined)[]): boolean {
  return argv[0] === "git" && argv.every((word) => word !== undefined)
    && (readOnlyGitArguments(argv, true) !== null || isReadOnlyGitLeaf(argv) || CURRENT_BRANCH.test(`$(${argv.join(" ")})`));
}

/** A proven git read that without isolation and a person runs only in the project: the settings of another repository can name programs. */
export function isProjectGitRead(argv: readonly (string | undefined)[]): boolean {
  return isProvenGitRead(argv) && (argv[1]?.startsWith("-") === true || PROJECT_GIT_READS.has(argv[1] ?? ""));
}

/** Whether these arguments are everyday work of `verb`: nothing is deleted, overwritten or thrown away, and no program is named. "settings" when it also writes the repository's settings. */
function isEverydayGit(verb: string, args: readonly (string | undefined)[], written: readonly (string | undefined)[], facts: EverydayGitFacts, pathOf: (operand: string) => string): boolean | "settings" {
  const table = EVERYDAY_GIT[verb];
  // A message made at run time is still only a message.
  const harmless = verb === "push" ? CURRENT_BRANCH : verb === "add" || verb === "commit" ? FILE_PATTERN : undefined;
  const known = args.map((arg, index) => arg ?? (/^(?:-[a-zA-Z]*m|--message)$/u.test(args[index - 1] ?? "") || harmless?.test(written[index] ?? "") ? "operand" : undefined));
  const parsed = table && parseGitOptions(known, table);
  if (table === undefined || parsed === undefined) return false;
  const { options, operands } = parsed;
  if (verb === "checkout" && !options.has("new-branch")) {
    const [name, ...others] = operands;
    return !args.includes("--") && name !== undefined && others.length === 0 && /^(?![./])[\w@{}~^/.-]+$/u.test(name) && facts.absent(pathOf(name));
  }
  // `+a:b` overwrites and `:b` deletes.
  if (["push", "fetch", "pull"].includes(verb) && operands.some((operand) => /^[+:]/u.test(operand))) return false;
  return table.settings?.some((name) => options.has(name)) ? "settings" : true;
}

/** How many words of a git command name no file that git writes: all from its subcommand on for a proven read or everyday work, otherwise none. `undefined` is a word the shell fills in, `written` its text. */
export function gitWordsWithoutTarget(argv: readonly (string | undefined)[], written: readonly (string | undefined)[]): number {
  const start = gitSubcommandIndex(argv), verb = argv[start];
  if (start < 0 || verb === undefined) return 0;
  const reads = isProvenGitRead(["git", verb, ...argv.slice(start + 1).map((word) => word ?? "HEAD")]);
  return reads || isEverydayGit(verb, argv.slice(start + 1), written.slice(start + 1), { allowed: true, environment: {}, settings: false, absent: () => false }, (operand) => operand) !== false
    ? argv.length - start : 0;
}

/** The folders, options and operands of a git command of literal words whose every option is in the everyday tables. */
export function readEverydayGitArguments(argv: readonly string[]) {
  const start = gitSubcommandIndex(argv), verb = argv[start] ?? "";
  const table = EVERYDAY_GIT[verb];
  const parsed = argv[0] === "git" && start > 0 && table && !argv.slice(1, start).includes("-c") ? parseGitOptions(argv.slice(start + 1), table) : undefined;
  return parsed && { verb, folders: gitFolderOptions(argv), options: parsed.options, operands: parsed.operands };
}

/** A push that overwrites or deletes at the remote: `--force`, `--delete`, `--mirror`, `--prune` (also shortened), `+a:b` or `:b`. */
function isOverwritingPush(args: readonly (string | undefined)[], options: readonly (string | undefined)[]): boolean {
  return args.some((arg) => arg !== undefined && /^[+:]/u.test(arg)) || options.some((arg) => arg !== undefined && (arg.startsWith("--")
    ? ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune"].some((name) => name.startsWith(arg.split("=", 1)[0] ?? arg))
    : /^-[a-np-z0-9]*[fd]/iu.test(arg)));
}

// Reads options as git does (unique long prefixes, bundled short letters); undefined when a word could be read more than one way.
function parseGitOptions(args: readonly (string | undefined)[], table: GitOptionTable, mode?: { exactLong?: true; stopAtOperand?: true }) {
  const options = new Map<string, string | undefined>(), operands: string[] = [], operandIndices: number[] = [];
  const optionValues = new Map<number, { name: string; value: string }>();
  let beforeSeparator: number | undefined, cursor = 0;
  const take = (name: string, inline: string | undefined, next: () => string | undefined): boolean => {
    if (!table.values.includes(name)) {
      if (mode?.exactLong && inline !== undefined) return false;
      options.set(name, undefined);
      if (inline !== undefined) optionValues.set(cursor, { name, value: inline });
      return true;
    }
    const value = inline ?? next();
    if (value === undefined) return false;
    options.set(name, value); optionValues.set(cursor, { name, value });
    return true;
  };
  for (; cursor < args.length; cursor++) {
    const arg = args[cursor];
    if (arg === undefined) return undefined;
    if (arg === "--") {
      beforeSeparator = operands.length;
      const rest = mode?.stopAtOperand ? args.slice(cursor + 1, cursor + 2) : args.slice(cursor + 1);
      if (rest.includes(undefined)) return undefined;
      for (const [offset, item] of rest.entries()) { operands.push(item as string); operandIndices.push(cursor + 1 + offset); }
      break;
    }
    const next = () => args[++cursor];
    if (arg.startsWith("--")) {
      const [written = "", ...value] = arg.slice(2).split("=");
      const known = [...table.values, ...table.flags];
      const matches = known.includes(written) ? [written] : mode?.exactLong ? [] : known.filter((name) => name.startsWith(written));
      if (written === "" || matches.length !== 1 || !take(matches[0] ?? "", value.length > 0 ? value.join("=") : undefined, next)) return undefined;
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let letter = 1; letter < arg.length; letter++) {
        const name = table.short[arg[letter] ?? ""];
        if (name === undefined) return undefined;
        if (table.values.includes(name)) {
          if (!take(name, letter + 1 < arg.length ? arg.slice(letter + 1) : undefined, next)) return undefined;
          break;
        }
        options.set(name, undefined);
      }
    } else { operands.push(arg); operandIndices.push(cursor); if (mode?.stopAtOperand) break; }
  }
  return { options, operands, operandIndices, beforeSeparator: beforeSeparator ?? operands.length, optionValues };
}

// `mv --exchange` makes the target a source too, so it is left out.
const TRANSFER_TABLES: Readonly<Record<string, GitOptionTable>> = {
  cp: {
    values: ["suffix", "target-directory", "no-preserve", "sparse"],
    flags: ["archive", "attributes-only", "backup", "copy-contents", "debug", "no-dereference", "force", "interactive", "link", "dereference", "no-clobber", "preserve",
      "parents", "recursive", "reflink", "remove-destination", "strip-trailing-slashes", "symbolic-link", "no-target-directory", "update", "verbose",
      "keep-directory-symlink", "one-file-system", "context"],
    short: { a: "archive", b: "backup", d: "no-dereference", f: "force", i: "interactive", H: "dereference", l: "link", L: "dereference", n: "no-clobber", P: "no-dereference",
      p: "preserve", r: "recursive", R: "recursive", s: "symbolic-link", S: "suffix", t: "target-directory", T: "no-target-directory", u: "update", v: "verbose", x: "one-file-system", Z: "context" },
  },
  mv: {
    values: ["suffix", "target-directory"],
    flags: ["backup", "debug", "force", "interactive", "no-clobber", "no-copy", "strip-trailing-slashes", "no-target-directory", "update", "verbose", "context"],
    short: { b: "backup", f: "force", i: "interactive", n: "no-clobber", S: "suffix", t: "target-directory", T: "no-target-directory", u: "update", v: "verbose", Z: "context" },
  },
  ln: {
    values: ["suffix", "target-directory"],
    flags: ["backup", "directory", "force", "interactive", "logical", "no-dereference", "physical", "relative", "symbolic", "no-target-directory", "verbose"],
    short: { b: "backup", d: "directory", F: "directory", f: "force", i: "interactive", L: "logical", n: "no-dereference", P: "physical", r: "relative", s: "symbolic", S: "suffix",
      t: "target-directory", T: "no-target-directory", v: "verbose" },
  },
};

interface TransferOperands {
  sources: readonly number[];
  target?: number;
  folder: "yes" | "no" | "look";
  /** What a replaced file's name may get added; empty without a backup, null for a suffix that the words do not show. */
  backupSuffixes: readonly (string | null)[];
}

/** Which words of `cp`, `mv` or `ln` are sources and which one is the target; undefined when a word is unknown or could be read more than one way. */
function transferOperands(argv: readonly (string | undefined)[], verb: string, defaultSuffix: string | null = "~"): TransferOperands | undefined {
  const table = Object.hasOwn(TRANSFER_TABLES, verb) ? TRANSFER_TABLES[verb] : undefined;
  if (!table || argv[0] === undefined || (argv[0].split(/[\\/]/u).at(-1) ?? "").replace(/\.exe$/iu, "").toLowerCase() !== verb) return undefined;
  const parsed = parseGitOptions(argv.slice(1), table);
  if (!parsed) return undefined;
  const words = parsed.operandIndices.map((index) => index + 1);
  const folders = [...parsed.optionValues].filter(([, { name }]) => name === "target-directory").map(([index]) => index + 1);
  if (folders.length > 1) return undefined;
  const { options } = parsed;
  const control = [...parsed.optionValues.values()].filter(({ name }) => name === "backup").at(-1)?.value;
  const suffix = options.get("suffix");
  const backup = (options.has("backup") || suffix !== undefined) && control !== "none" && control !== "off";
  const backupSuffixes = backup ? [suffix === undefined || suffix === "" || /[\\/]/u.test(suffix) ? defaultSuffix : suffix, ".~1~"] : [];
  if (folders.length === 1) return { sources: words, target: folders[0], folder: "yes", backupSuffixes };
  // `cp -S FILE TARGET` of macOS: its source is judged where the words are checked.
  if (verb === "cp" && words.length === 1 && suffix !== undefined) return { sources: [], target: words[0], folder: "look", backupSuffixes };
  // A lone operand of `ln` gets its name in the working directory.
  if (words.length < 2) return { sources: words, folder: "no", backupSuffixes };
  const target = words.at(-1) ?? 0;
  // With these the target is a name, also where it is a link to a folder.
  const plainName = options.has("no-target-directory") || verb === "ln" && options.has("no-dereference");
  return { sources: words.slice(0, -1), target, folder: plainName ? "no" : words.length > 2 || /[\\/]$/u.test(argv[target] ?? "") ? "yes" : "look", backupSuffixes };
}

// git clone's default directory: the source's last path part without a trailing .git (a bare clone keeps .git).
function cloneDirectoryName(source: string, bare: boolean): string {
  const trimmed = source.replace(/[\\/]+$/u, "").replace(/\/\.git$/u, "");
  const last = trimmed.split(/[\\/:]/u).at(-1) ?? "";
  const name = last.replace(/\.git$/u, "");
  return bare ? `${name}.git` : name;
}
const GIT_CONFIG_READ_OPTIONS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "--get-color", "--get-colorbool"]);
const GIT_CONFIG_WRITE_OPTIONS = new Set(["--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "--edit", "-e"]);
const SHELL_OUTPUT_PATH_OPTIONS = new Set(["-o", "--output", "--output-file", "--output-document", "-out", "--out", "-MF", "-MJ", "--dependency-file", "--serialize-diagnostics"]);
const DIRECT_PATH_MUTATORS = new Set(["tee", "mv", "touch", "mkdir", "mkfifo", "mknod", "rm", "rmdir", "unlink", "truncate", "chmod", "chown", "chgrp", "ln", "install"]);
const SHELL_DATA_ONLY_COMMANDS = new Set(["echo", "printf", "tr", "true", "false", ":", "pwd"]);
const NON_OUTPUT_COMMANDS = new Set(["ls", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "ssh", "git", "test", "["]);

// The archive programs whose output targets this grammar owns, by every name they install under.
type ArchiveProgram = "tar" | "unzip" | "7z" | "cpio" | "pax";

// libarchive installs bsdtar, bsdcpio and bsdunzip (macOS ships /usr/bin/bsdtar, and its cpio is bsdcpio); GNU tar
// installs as gtar or gnutar beside another tar; Schily star shares tar's -x, -f and -C; p7zip installs 7z, 7za and
// 7zr, and 7-Zip's own Linux and macOS build installs 7zz; pax is POSIX (/bin/pax on macOS).
const ARCHIVE_PROGRAMS: ReadonlyMap<string, ArchiveProgram> = new Map([
  ["tar", "tar"], ["bsdtar", "tar"], ["gtar", "tar"], ["gnutar", "tar"], ["star", "tar"],
  ["unzip", "unzip"], ["bsdunzip", "unzip"],
  ["7z", "7z"], ["7za", "7z"], ["7zr", "7z"], ["7zz", "7z"],
  ["cpio", "cpio"], ["bsdcpio", "cpio"],
  ["pax", "pax"],
]);

function commandName(head: string): string {
  return stripCommandPath(head).replace(/\.exe$/iu, "").toLowerCase();
}

/** The archive program a command head runs, whatever its directory, `.exe` suffix or letter case. */
export function archiveProgram(head: string): ArchiveProgram | undefined {
  return ARCHIVE_PROGRAMS.get(commandName(head));
}

// Multi-call binaries run their first operand as the applet of that name.
const MULTI_CALL_BINARIES: ReadonlySet<string> = new Set(["busybox", "toybox"]);

// sudo(8), doas(1), su(1), pkexec(1), runuser(1) and systemd's run0(1) run an argv operand, or su's -c text, as another
// account. The command view keeps them visible (the bash validator refuses sudo on the projected head, and the reviewer
// and exact-action grants judge the whole command), so path evidence follows the operand separately, as the bare
// command would get it.
const PRIVILEGE_ESCALATION_COMMANDS: ReadonlySet<string> = new Set(["sudo", "doas", "su", "pkexec", "runuser", "run0"]);
// A directory below the start, named afresh for each check, used only to tell which write targets depend on the start. A
// fixed name could be planted as a link back to the start (a cloned repository can ship one), which would hide the move.
function escalationProbeName(): string {
  return `ave-unresolved-start-${randomUUID()}`;
}

// The directory a wrapped command starts in is proven only for these spellings; every other wrapper, option set or
// unknown option leaves it unresolved (sudo(8) -i/--login and -D, su(1)/runuser(1) -/-l/--login, polkit pkexec.c
// chdir to the target's home unless --keep-cwd, systemd run.c parse_argv_sudo_mode ~ for -u/--area/-i/--login).
function escalationDirectory(program: string, options: readonly { name: string; value?: string | undefined }[]): { directory?: string } | undefined {
  const has = (...names: string[]) => options.some((option) => names.includes(option.name));
  const chdir = (option: { value?: string | undefined } | undefined) =>
    option === undefined ? {} : option.value === undefined || option.value === "" || option.value.startsWith("~") ? undefined : { directory: option.value };
  switch (program) {
    case "doas": return {};
    case "su": case "runuser": return has("-", "-l", "--login") ? undefined : {};
    case "pkexec": return has("--keep-cwd") ? {} : undefined;
    case "sudo": return has("-i", "--login") ? undefined : chdir(options.findLast((option) => ["-D", "--chdir"].includes(option.name)));
    case "run0": {
      if (has("--machine")) return undefined;
      const last = options.findLast((option) => ["-D", "--chdir", "-i", "--login"].includes(option.name));
      if (last !== undefined) return ["-i", "--login"].includes(last.name) ? undefined : chdir(last);
      return has("-u", "--user", "--area") ? undefined : {};
    }
    default: return undefined;
  }
}

/**
 * The shell texts an escalation wrapper may run, with the directory they start in when the wrapper grammar proves it.
 * A wrapper the grammar cannot prove yields every word that could start its command, so a missing option fails closed.
 */
function escalatedOperands(argv: readonly (string | undefined)[], words: readonly ShellWord[]): { texts: string[]; directory?: string; unresolvedDirectory: boolean } {
  const render = (from: number) => argv.slice(from).map((value, index) => value === undefined ? words[from + index]?.source.raw ?? "" : shellQuote(value)).join(" ");
  const inner = wrapperCommand(argv);
  const options = inner.ordinaryAsk === undefined && inner.candidateRange === undefined
    ? wrapperOptions(argv, inner.code === undefined ? inner.index : argv.length) : undefined;
  if (options === undefined) {
    const texts: string[] = [];
    for (let index = 1; index < argv.length; index++) {
      const word = argv[index];
      if (word?.startsWith("-") === true) continue;
      texts.push(render(index));
      // A word with shell syntax may be a -c or -s payload.
      if (word !== undefined && /[\s;&|<>]/u.test(word)) texts.push(word);
    }
    return { texts, unresolvedDirectory: true };
  }
  const place = escalationDirectory(commandName(argv[0] ?? ""), options);
  const where = place === undefined ? { unresolvedDirectory: true } : { ...place, unresolvedDirectory: false };
  if (inner.code !== undefined) {
    const text = argv[inner.code.range.from];
    return { texts: text === undefined ? [] : [text], ...where };
  }
  if (inner.index >= argv.length) return { texts: [], ...where };
  // sudo -s/-i and run0 --via-shell/-i/--login hand a single operand to a shell.
  const viaShell = options.some((option) => ["-s", "-i", "--shell", "--login", "--via-shell"].includes(option.name));
  const only = argv[inner.index];
  return { texts: [viaShell && inner.index === argv.length - 1 && only !== undefined ? only : render(inner.index)], ...where };
}

/** A long option spelled as any prefix, of at least `minimum` characters, of one of the given names. */
function abbreviatesLongOption(option: string, names: readonly string[], minimum = 4): boolean {
  const [name = ""] = option.split("=", 1);
  return name.startsWith("--") && name.length >= minimum && names.some((candidate) => candidate.startsWith(name));
}

// Long options GNU tar and bsdtar accept by any unambiguous prefix that keep or rewrite member paths on extraction.
const TAR_MEMBER_PATH_OPTIONS = ["--absolute-names", "--absolute-paths", "--transform", "--xform"];

/**
 * Whether an extraction lets the archive's own member names choose where files land: tar `-P`/`--absolute-names`
 * (bsdtar `--absolute-paths`), `--transform`/`--xform` and bsdtar `-s`; unzip `-:`; 7-Zip `-spf`/`-spf2`.
 */
function archiveMembersChooseTargets(program: ArchiveProgram, argv: readonly string[], multiCall: boolean): boolean {
  const separator = argv.indexOf("--");
  const options = argv.slice(1, separator < 0 ? undefined : separator);
  if (program === "tar") {
    // star keeps leading slashes with -/, keeps /../ names with -.., and -copy writes into its last operand.
    if (options.some((option) => /^--?(?:\/|\.\.|copy)$/u.test(option))) return true;
    if (parseTarListing(argv) || tarCreatesArchive(argv)) return false;
    return options.some((option, index) => {
      if (option.startsWith("--")) return abbreviatesLongOption(option, TAR_MEMBER_PATH_OPTIONS);
      // A short cluster, or the dashless first word, ends where a path-valued option takes the rest of the word.
      const cluster = option.startsWith("-") ? option.slice(1) : index === 0 && /^[A-Za-z]+$/u.test(option) ? option : "";
      return /^[^fCTX]*[Ps]/u.test(cluster);
    });
  }
  if (program === "unzip") return options.some((option) => /^-[^d]*:/u.test(option));
  // pax -r (read, or -rw copy) creates every member under the name it carries, absolute or with `..`.
  if (program === "pax") return options.some((option) => /^-[^-bfopsxBGTU]*r/u.test(option));
  if (program === "cpio") {
    const copyIn = options.some((option) => /^-[^-CDEFHIMORW]*i/u.test(option) || abbreviatesLongOption(option, ["--extract"]));
    const copyPass = options.some((option) => /^-[^-CDEFHIMORW]*p/u.test(option) || abbreviatesLongOption(option, ["--pass-through"]));
    if (!copyIn && !copyPass) return false;
    // GNU cpio's --absolute-filenames undoes --no-absolute-filenames when it comes later; any spelling of it asks.
    if (options.some((option) => abbreviatesLongOption(option, ["--insecure", "--absolute-filenames"]))) return true;
    // bsdcpio refuses absolute and `..` names unless --insecure. GNU cpio keeps both in copy-in unless
    // --no-absolute-filenames, and the flag covers copy-in only; busybox cpio has no such option.
    if (!multiCall && commandName(argv[0] ?? "") === "bsdcpio") return false;
    return multiCall || copyPass || !options.some((option) => abbreviatesLongOption(option, ["--no-absolute-filenames"], 6));
  }
  const command = options.find((option) => !option.startsWith("-"))?.toLowerCase();
  return (command === undefined || command === "x" || command === "e") && options.some((option) => /^-spf/iu.test(option));
}

function tarCreatesArchive(argv: readonly string[]): boolean {
  // In a short cluster a path-valued option takes the rest of the word: the `r` of `-xfa.tar` is file name, not -r.
  return argv.some(arg => ["--create", "--append", "--update", "--concatenate"].includes(arg) || /^-[^-fCTX]*[cruA]/u.test(arg));
}

function gitSubcommand(argv: readonly (string | undefined)[]): string | undefined {
  return argv.find((value, at) => at > 0 && value !== undefined && !value.startsWith("-") && !/^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/u.test(argv[at - 1] ?? ""));
}

/** Text that git searches for, not a path: the pattern of `git grep`, or an option's value in the history commands. */
function isGitSearchText(argv: readonly (string | undefined)[], index: number): boolean {
  const start = gitSubcommandIndex(argv);
  const before = argv[index - 1] ?? "";
  if (argv[start] === "grep") return before === "-e" || !argv.slice(start + 1, index).some((value) => value === undefined || !value.startsWith("-") || /^-[ef]/u.test(value));
  return ["log", "shortlog", "rev-list", "diff", "show"].includes(argv[start] ?? "") && /^(?:--grep|--author|--committer|-G|-S)$/u.test(before);
}

/** Operands that are a file pattern in a written folder. A program, an option's value, a URL and what stands before git's subcommand stay unread. */
function filePatternOperands({ argv, words, slots }: CommandPolicyView): Map<number, FilePattern> {
  const patterns = new Map<number, FilePattern>();
  const verb = commandName(argv[0] ?? "").toLowerCase();
  if (["curl", "wget"].includes(verb)) return patterns;
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] !== undefined || slots.programIndices?.has(index) || slots.extraCandidates.some((candidate) => candidate.index === index)) continue;
    // The operand check passes over `git config`, so a file it names by a pattern stays unread.
    if (verb === "git" && [undefined, "config"].includes(gitSubcommand(argv.slice(0, index)))) continue;
    const pattern = filePatternOf(words[index]);
    if (pattern) patterns.set(index, pattern);
  }
  return patterns;
}

interface FilePattern { folder: string; name: string; tail: string; matches: (name: string) => boolean }

function filePatternOf(word: ShellWord | undefined): FilePattern | undefined {
  const signs = word?.parts.flatMap((part) => part.kind === "literal" || part.kind === "pattern" ? [...part.value].map((char) => ({ char, sign: part.kind === "pattern" })) : [undefined]);
  return signs?.every((entry) => entry !== undefined) ? readFilePattern(signs, false) : undefined;
}

/** The folder with `*` when a word names everything in a written folder, else undefined. */
function everythingIn(word: ShellWord | undefined): string | undefined {
  const parts = word?.parts ?? [];
  const last = parts.at(-1);
  return last?.kind === "pattern" && last.value === "*" && parts.slice(0, -1).every((part) => part.kind === "literal")
    ? parts.map((part) => part.kind === "literal" || part.kind === "pattern" ? part.value : "").join("") : undefined;
}

/** The same for a PowerShell provider path, whose `*` also finds a leading dot. */
export function wildcardFilePattern(path: string): FilePattern | undefined {
  const closer = path.lastIndexOf("]");
  return readFilePattern([...path].map((char, index) => ({ char, sign: "*?".includes(char) || char === "[" && index < closer })), true);
}

/** A file pattern in the last part of a path whose folder is written out. `name` stands for the files it finds; nothing is read to expand it. */
function readFilePattern(signs: readonly { char: string; sign: boolean }[], powerShell: boolean): FilePattern | undefined {
  if (!signs.some(({ sign }) => sign)) return undefined;
  const separates = ({ char }: { char: string }): boolean => char === "/" || (powerShell || process.platform === "win32") && char === "\\";
  const text = (part: typeof signs): string => part.map(({ char }) => char).join("");
  const first = signs.findIndex(({ sign }) => sign);
  const start = signs.findLastIndex((entry, index) => index < first && separates(entry)) + 1;
  const next = signs.findIndex((entry, index) => index > first && separates(entry));
  const end = next < 0 ? signs.length : next;
  if (!signs.slice(end).every(separates)) return undefined;
  let name = "";
  let expression = "";
  const lastCloser = signs.findLastIndex((entry, at) => at < end && entry.char === "]");
  // A bracket group stands for one character, whichever it is. A `]` right behind the opening or of a class such as `[:alpha:]` does not close it.
  // Bash words do not show which `]` is quoted: with several, the group stands for anything up to the last one.
  const bracketEnd = (inner: number): number => {
    const rest = text(signs.slice(inner, end));
    const length = /^[!^]?\]?(?:\[:\w+:\]|[^\]])*(?=\])/u.exec(rest)?.[0].length;
    return length === undefined || !powerShell && rest.indexOf("]") !== rest.lastIndexOf("]") ? -1 : inner + length;
  };
  let closer = start - 1;
  for (const [offset, { char, sign }] of signs.slice(start, end).entries()) {
    if (start + offset <= closer) continue;
    name += sign ? "_" : char;
    const group = sign && char === "[";
    if (group) closer = bracketEnd(start + offset + 1);
    expression += !sign ? char.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&") : char === "?" || group && closer >= 0 ? "." : expression.endsWith(".*") ? "" : ".*";
    if (group && closer < 0) closer = lastCloser;
  }
  // No file name is longer, and an expression of any length cannot be built.
  if (name.replaceAll("_", "").length > 255) return { folder: text(signs.slice(0, start)), name, tail: text(signs.slice(end)), matches: () => false };
  const pattern = new RegExp(`^${expression}$`, powerShell ? "siu" : "su");
  // A leading dot is found only by a written dot.
  return { folder: text(signs.slice(0, start)), name, tail: text(signs.slice(end)), matches: (candidate) => (powerShell || candidate.startsWith(".") === name.startsWith(".")) && pattern.test(candidate) };
}

/** Folders listed for the file patterns of one command. */
export type FolderListings = Map<string, readonly LocalEntry[]>;

/** The files a pattern finds that may be protected: a name that a row could mean, and a link, whose target counts. The caller judges each as if it were written.
 * A link that leads nowhere counts only for a command that could write through it: nothing can be read there, and removing or moving takes the link. */
export function protectedFilesFound({ folder, matches }: FilePattern, cwd: string | null, listings: FolderListings, writesThrough: boolean): string[] {
  if (cwd === null && !isAbsolute(folder)) return [];
  let entries: readonly LocalEntry[];
  let path: string;
  try {
    path = resolveShellFilesystemPath(folder || ".", cwd ?? "", { dialect: "bash" });
    entries = listings.get(path) ?? localFs.entries(admitLocalRoute(path).verdict);
    listings.set(path, entries);
  } catch {
    // A folder that cannot be listed gives the shell no names either; its own path is checked by the caller.
    return [];
  }
  const mayBeProtected = createProtectedNameTest();
  const leadsNowhere = (name: string): boolean => {
    try { localFs.stat(admitLocalRoute(join(path, name)).verdict); return false; }
    catch (error) { return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ELOOP"); }
  };
  return entries.filter((entry) => matches(entry.name) && (entry.isSymbolicLink() ? writesThrough || !leadsNowhere(entry.name) : mayBeProtected(entry.name))).map((entry) => folder + entry.name);
}

function isUnknownWriteTarget(verb: string, index: number, argv: readonly (string | undefined)[], knownArgv: readonly string[], slots: OperandSlotClassification, word?: ShellWord): boolean {
  let prefix = "";
  for (const part of word?.parts ?? []) {
    if (part.kind !== "literal") break;
    prefix += part.value;
  }
  const raw = prefix || knownArgv[index] || "";
  const previous = argv[index - 1];
  if (SHELL_DATA_ONLY_COMMANDS.has(verb)) return false;
  if (slots.extraCandidates.some((candidate) => candidate.index === index && candidate.effect === "write")) return true;
  if (slots.programIndices?.has(index)) return false;
  if (slots.extraCandidates.some((candidate) => candidate.index === index && candidate.effect === "read")) {
    const policy = nativeOperandPolicy(knownArgv[0] ?? "", stripCommandPath(knownArgv[0] ?? "").toLowerCase());
    const fixedPathPrefix = prefix.length > 0 && (!/^[-/]/u.test(prefix) || /[\\/]/u.test(prefix.slice(1)));
    return policy?.native !== undefined && policy.destination?.position !== undefined && argv[index] === undefined && !fixedPathPrefix;
  }
  if (slots.nonPathIndices.has(index) && !slots.extraCandidates.some((candidate) => candidate.index === index)) return false;
  if (verb === "git" && (previous === "--output" || raw.startsWith("--output="))) return true;
  if (!NON_OUTPUT_COMMANDS.has(verb) && (previous !== undefined && SHELL_OUTPUT_PATH_OPTIONS.has(previous)
    || /^(?:--output(?:-file|-document)?|--out)=/u.test(raw)
    || /^-o[^-]/u.test(raw) || raw === "-o" && argv[index] === undefined)) return true;
  if (verb === "sort" && [raw, previous?.includes("=") ? "" : previous ?? ""].some((option) => longOptionAbbreviates(option, ["--output", "--temporary-directory"]))) return true;
  if (verb === "sort" && (/^-[^-]*o$/u.test(previous ?? "") || shortClusterHas(raw, "o"))) return true;
  if (verb === "tree" && argv.slice(0, index + 1).some((arg) => arg !== undefined && shortClusterHas(arg, "o"))) return true;
  if (verb === "file") return fileCompilesMagic(knownArgv);
  if (["cp", "mv", "install", "ln"].includes(verb) && (previous === "-t" || previous === "--target-directory"
    || raw.startsWith("--target-directory=") || /^-t[^-]/u.test(raw) || raw === "-t" && argv[index] === undefined)) return true;
  if (verb === "dd") return raw.startsWith("of=");
  const archive = archiveProgram(verb);
  if (archive === "tar") {
    if (parseTarListing(knownArgv)) return false;
    const creates = tarCreatesArchive(knownArgv);
    if (previous === "-C" || previous === "--directory" || raw.startsWith("--directory=")) return true;
    if (previous === "-f" || previous === "--file" || /^-[^-]*f$/u.test(previous ?? "")) return creates;
    if (raw.startsWith("--file=") || /^-[^-]*f/u.test(raw)) return creates;
    const separator = argv.indexOf("--");
    return separator < 0 || index < separator;
  }
  if (archive === "unzip" || archive === "7z" || archive === "cpio" || archive === "pax") {
    const separator = argv.indexOf("--");
    return previous === "-d" || raw.startsWith("-o") || separator < 0 || index < separator;
  }
  if (slots.nonPathIndices.has(index)) return false;
  if (COMPILER_COMMANDS.has(verb)) {
    const separator = argv.indexOf("--");
    return argv[index] === undefined && (separator < 0 || index < separator);
  }
  const transfer = verb === "cp" ? transferOperands(argv, verb) : undefined;
  if (transfer) return index === transfer.target;
  if (verb === "cp" || verb === "install" || verb === "rsync") {
    const targetDirectory = knownArgv.findIndex((value) => value === "-t" || value === "--target-directory" || value.startsWith("--target-directory=") || /^-[^-]*t/.test(value));
    const separator = argv.indexOf("--");
    const nonOptionSource = prefix.length > 0 && !prefix.startsWith("-") || word?.source.raw.startsWith("~/") === true;
    if (argv[index] === undefined && (separator < 0 || index < separator) && !nonOptionSource) return true;
    return targetDirectory >= 0 ? index === targetDirectory + 1 || index === targetDirectory : index === argv.length - 1;
  }
  if (DIRECT_PATH_MUTATORS.has(verb)) return !raw.startsWith("-");
  return verb === "sed" && classifySedArgumentSlots(knownArgv).inPlace;
}

/** Native adapters preserve unknown argument positions and reuse these operand roles. */
export function inspectUnknownNativeWriteArguments(argv: readonly (string | undefined)[], rawWords: readonly string[] = []): string | undefined {
  const head = argv[0];
  if (head === undefined) return undefined;
  const knownArgv = argv.map((value, index) => value ?? rawWords[index] ?? "");
  const verb = transferCommandVerb(head) ?? stripCommandPath(head).replace(/\.exe$/iu, "").toLowerCase();
  knownArgv[0] = head;
  const slots = classifyOperandSlots(knownArgv);
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] === undefined && isUnknownWriteTarget(verb, index, argv, knownArgv, slots)) {
      return "The native command's write target is unresolved and may be protected.";
    }
  }
  return undefined;
}

/** A native adapter with an unknown cwd must retain relative write targets as unresolved. */
export function inspectUnknownNativeWriteLocation(argv: readonly (string | undefined)[], rawWords: readonly string[] = []): string | undefined {
  const head = argv[0];
  if (head === undefined) return undefined;
  const verb = transferCommandVerb(head) ?? stripCommandPath(head).replace(/\.exe$/iu, "").toLowerCase();
  const knownArgv = argv.map((value, index) => value ?? rawWords[index] ?? "");
  knownArgv[0] = head;
  const slots = classifyOperandSlots(knownArgv);
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index];
    if (value === undefined || !isUnknownWriteTarget(verb, index, argv, knownArgv, slots)) continue;
    const candidates = slots.extraCandidates.filter((candidate) => candidate.index === index).map((candidate) => candidate.value);
    for (const target of candidates.length > 0 ? candidates : operandPaths(value, true, verb)) {
      if (!isAbsolute(target) && !/^(?:[a-z]:[\\/]|\\\\)/iu.test(target)) return "The native write target depends on an unresolved working directory.";
    }
  }
  return undefined;
}

/**
 * The output targets of an archive program, read by the native archive grammar this module owns, or undefined for any
 * other command. Each glued option value is expanded the way {@link operandPaths} reads an unknown short option.
 * `unresolved` names a target operand only known at run time; member-chosen targets stay with the permission evidence.
 */
export function nativeArchiveWriteTargets(argv: readonly (string | undefined)[]): { targets: readonly string[]; unresolved?: string } | undefined {
  const head = argv[0];
  const program = head === undefined ? undefined : archiveProgram(head);
  if (head === undefined || program === undefined) return undefined;
  const knownArgv = argv.map((value) => value ?? "");
  const slots = classifyOperandSlots(knownArgv);
  const targets: string[] = [];
  let unresolved: string | undefined;
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index];
    if (!isUnknownWriteTarget(program, index, argv, knownArgv, slots)) continue;
    if (value === undefined) {
      unresolved ??= "The native command's write target is unresolved and may be protected.";
      continue;
    }
    const candidates = slots.extraCandidates.filter((candidate) => candidate.index === index).map((candidate) => candidate.value);
    targets.push(...(candidates.length > 0 ? candidates : operandPaths(value, true, program)));
  }
  return { targets, ...(unresolved ? { unresolved } : {}) };
}

function gitActionOperand(args: readonly (string | undefined)[], valueOptions: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return args[index + 1];
    if (arg === undefined) return undefined;
    if (valueOptions.includes(arg)) { index++; continue; }
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** Implicit targets feed the same path collector as explicit shell operands. */
export function inspectImplicitGitWriteTargets(
  argv: readonly (string | undefined)[], cwd: string | null,
  environment: Readonly<Record<string, string | undefined>>,
  checkPath: (path: string, label: string, cwd: string | null, effect: PathEffect) => void,
  onCommand?: (verb: string) => void,
  inspectionOptions: { inspectHostFiles?: boolean; onRepositoryCreation?: (verb: "init" | "clone") => void; holdsNoRepository?: ShellExecutionFacts["holdsNoRepository"]; everydayGit?: EverydayGitFacts;
    /** Each argument as the command writes it. */ written?: readonly (string | undefined)[];
    /** The command is everyday git work, or creates a repository where none is, by the rules of Allow mode. */ onGitWork?: () => void;
    /** The repositories this same command creates, by control directory. */ repositories?: { attempted: boolean; created: Set<string>; clonedInto: Set<string> } } = {},
): string | undefined {
  if (argv[0] === undefined || stripCommandPath(argv[0]).toLowerCase().replace(/\.exe$/u, "") !== "git") return undefined;
  const resolveDirectory = (path: string, base: string): string => {
    if (inspectionOptions.inspectHostFiles === false) return resolveGuestShellPath(path, base);
    try { return resolveShellFilesystemPath(path, base); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENETWORKSHAREPATH") throw error;
      // Retain lexical routing and feed the refused identity to the same collector.
      checkPath(path, path, base, "read");
      return win32.resolve(base, path);
    }
  };
  const joinPath = inspectionOptions.inspectHostFiles === false ? posix.join : join;
  let index = 1;
  let gitDirectory: string | undefined = environment.GIT_DIR;
  let unknownGitDirectory = false;
  let bare = false;
  // A template puts hooks of its own choice into the new repository.
  let ownTemplate = environment.GIT_TEMPLATE_DIR !== undefined;
  // Options before the command that leave everyday work what it is.
  let everyday = true;
  while (index < argv.length) {
    const arg = argv[index];
    if (["--help", "-h", "--version"].includes(arg ?? "")) return undefined;
    if (arg === "--bare") { bare = true; everyday = false; index++; continue; }
    if (arg === "-C") { index += 2; continue; }
    if (arg?.startsWith("-C")) { index++; continue; }
    if (arg === "--git-dir" || arg?.startsWith("--git-dir=")) {
      gitDirectory = arg === "--git-dir" ? argv[++index] : arg.slice("--git-dir=".length);
      if (gitDirectory === undefined) unknownGitDirectory = true;
      index++; continue;
    }
    if (arg === "--config-env" || arg?.startsWith("--config-env=") || arg === "-c" && /^init\.templatedir/iu.test(argv[index + 1] ?? "init.templatedir")) ownTemplate = true;
    if (arg === "-c" ? !HARMLESS_GIT_SETTING.test(argv[index + 1] ?? "") : arg?.startsWith("-") && !HARMLESS_GIT_OPTIONS.has(arg)) everyday = false;
    if (arg === "-c" || arg === "--work-tree" || arg === "--namespace" || arg === "--config-env") { index += 2; continue; }
    if (arg?.startsWith("-")) { index++; continue; }
    break;
  }
  const directory = gitFolderOptions(argv).reduce<string | null>((base, folder) => {
    if (folder === undefined || base === null) return null;
    try { return resolveDirectory(folder, base); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EUNRESOLVEDSHELLPATH") return null;
      throw error;
    }
  }, cwd);
  const verb = argv[index];
  if (verb === undefined || IMPLICIT_GIT_WRITE_TARGETS[verb] === undefined) return undefined;
  let metadataTarget = IMPLICIT_GIT_WRITE_TARGETS[verb]!;
  onCommand?.(verb);
  const args = argv.slice(index + 1);
  const separator = args.indexOf("--");
  const options = separator < 0 ? args : args.slice(0, separator);
  if (options.includes("--help") || options.includes("-h")) return undefined;
  const { repositories } = inspectionOptions;
  const facts = inspectionOptions.everydayGit;
  const everydayGit = facts && everyday && gitDirectory === undefined && !unknownGitDirectory && !setsGitProgramVariable(environment, facts.environment) ? facts : undefined;
  const gitWork = (): void => { if (everydayGit?.allowed) inspectionOptions.onGitWork?.(); };
  /** Whether nobody is asked for a change of the settings; where the isolation holds them, the caller hears that it cannot succeed. */
  const settingsPass = (base: string): boolean => {
    if (everydayGit?.onHostSettings && (verb === "config" || verb === "push")) { everydayGit.onHostSettings(base); return everydayGit.allowed; }
    if (everydayGit?.settings === false && repositories?.attempted !== true) everydayGit.onHeldSettings?.(base);
    return everydayGit?.settings === true && everydayGit.allowed;
  };
  if (verb === "init" || verb === "clone") {
    inspectionOptions.onRepositoryCreation?.(verb);
    if (repositories) repositories.attempted = true;
  }
  // In a command that creates a repository: work in that one, or where no folder up to the root holds one (its creation or a cd failed), touches none that was there.
  const touchesNoEarlierRepository = (control: string): boolean => {
    const holdsNone = inspectionOptions.holdsNoRepository;
    if (repositories?.attempted !== true || holdsNone === undefined || directory === null) return false;
    if (repositories.created.has(control)) return true;
    if (gitDirectory !== undefined) return false;
    const { dirname } = inspectionOptions.inspectHostFiles === false ? posix : { dirname: hostDirname };
    const folders = [directory];
    for (let above = dirname(directory); above !== folders.at(-1); above = dirname(above)) folders.push(above);
    return !folders.map((folder) => holdsNone(folder, true)).includes(false);
  };
  if (verb === "config") {
    const operands: Array<string | undefined> = [];
    for (let cursor = 0; cursor < args.length; cursor++) {
      const arg = args[cursor];
      if (arg === "--") { operands.push(...args.slice(cursor + 1)); break; }
      if (["--file", "-f", "--type", "--blob", "--default"].includes(arg ?? "")) { cursor++; continue; }
      if (arg === undefined || !arg.startsWith("-")) operands.push(arg);
    }
    const explicitWrite = options.some((arg) => arg !== undefined && GIT_CONFIG_WRITE_OPTIONS.has(arg))
      || ["set", "unset", "rename-section", "remove-section", "edit"].includes(args[0] ?? "");
    const query = options.some((arg) => arg !== undefined && GIT_CONFIG_READ_OPTIONS.has(arg))
      || ["get", "list"].includes(args[0] ?? "") || !explicitWrite && operands.length < 2 && !args.includes(undefined);
    const effect: PathEffect = query ? "read" : "write";
    const fileIndex = options.findIndex((arg) => arg === "--file" || arg === "-f" || arg?.startsWith("--file="));
    if (fileIndex >= 0) {
      const option = args[fileIndex]!;
      const file = option.startsWith("--file=") ? option.slice(7) : args[fileIndex + 1];
      if (file === undefined) return query ? undefined : "The configuration write target is unresolved.";
      checkPath(file, "repository configuration", directory, effect);
      return undefined;
    }
    if (options.includes("--global")) {
      const home = environment.HOME ?? environment.USERPROFILE ?? expandLeadingTilde("~");
      checkPath(environment.GIT_CONFIG_GLOBAL ?? joinPath(home, ".gitconfig"), "global repository configuration", directory, effect);
      return query ? undefined : `${MUTATES_REPOSITORY_SETTINGS}global repository configuration.`;
    }
    if (options.includes("--system")) {
      checkPath(environment.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig", "system repository configuration", directory, effect);
      return undefined;
    }
    if (directory === null || unknownGitDirectory) return query ? undefined : "The implicit repository write target is unresolved.";
    const base = gitDirectory === undefined ? joinPath(directory, ".git") : resolveDirectory(gitDirectory, directory);
    // Who commits in a repository this command creates; any other setting can name a program or a hooks folder.
    if (operands.every((operand) => operand !== undefined) && /^user\.(?:name|email)$/iu.test(operands[0] ?? "") && !query && (touchesNoEarlierRepository(base) || settingsPass(base))) { gitWork(); return undefined; }
    checkPath(joinPath(base, "config"), "repository configuration", directory, effect);
    return query ? undefined : `${MUTATES_REPOSITORY_SETTINGS}repository configuration.`;
  }
  if (verb === "clone") {
    const parsed = parseGitOptions(args, GIT_CLONE_OPTIONS);
    if (parsed === undefined) return "The new repository write target is unresolved.";
    if (parsed.options.has("separate-git-dir")) return "The new repository control directory is unresolved.";
    bare ||= parsed.options.has("bare") || parsed.options.has("mirror");
    const [source, named] = parsed.operands;
    if (source === undefined || directory === null) return "The new repository write target is unresolved.";
    const destination = resolveDirectory(named ?? cloneDirectoryName(source, bare), directory);
    repositories?.clonedInto.add(destination);
    // Configuration, a template or a server program of the command's own choice keeps the floor, as it does for git init.
    if (gitDirectory === undefined && !ownTemplate && !["config", "template", "upload-pack"].some((option) => parsed.options.has(option)) && inspectionOptions.holdsNoRepository?.(destination, bare)) {
      checkPath(destination, "new repository", directory, "write");
      repositories?.created.add(bare ? destination : joinPath(destination, ".git"));
      gitWork();
      return undefined;
    }
    checkPath(bare ? destination : joinPath(destination, ".git"), "new repository control directory", directory, "write");
    return `${CLONES_REPOSITORY}${source} into ${destination} (creates its .git)`;
  }
  if (verb === "remote") {
    const action = args.find((arg) => arg === undefined || !["-v", "--verbose", "--no-verbose", "--"].includes(arg));
    if (action === undefined && args.includes(undefined)) return "The repository configuration mutation is unresolved.";
    if (!["add", "set-url", "remove", "rm", "rename", "set-head", "set-branches", "update", "prune"].includes(action ?? "")) return undefined;
  }
  if (verb === "symbolic-ref" && !args.includes("--delete") && !args.includes("-d") && args.filter((arg) => arg !== undefined && !arg.startsWith("-")).length < 2) return undefined;
  const workIn = (folder: string) => everydayGit !== undefined && isEverydayGit(verb, args, inspectionOptions.written?.slice(index + 1) ?? [], everydayGit, (operand) => resolveDirectory(operand, folder));
  // However the remote is written, and also from a repository just made: what it held would be lost.
  const overwritesRemote = verb === "push" && isOverwritingPush(args, options);
  if (verb === "push") {
    if (options.includes("--dry-run") || options.includes("-n")) return undefined;
    const upstream = options.includes("--set-upstream") || options.includes("-u");
    if (upstream) metadataTarget = "config";
    const repositoryFlag = options.find((arg) => arg?.startsWith("--repo="));
    const repositoryIndex = options.indexOf("--repo");
    const remote = repositoryFlag?.slice(7) ?? (repositoryIndex >= 0 ? options[repositoryIndex + 1]
      : gitActionOperand(args, ["--receive-pack", "--exec", "-o", "--push-option"]));
    if (!upstream && !overwritesRemote && remote !== undefined && (/^[a-z][a-z0-9+.-]*:\/\//iu.test(remote) || /^(?:[^/\s]+@)?[^/:\s]+:.+/u.test(remote) || /^(?:[/.~]|[a-z]:[\\/])/iu.test(remote))) {
      if (directory !== null && workIn(directory)) gitWork();
      return undefined;
    }
  }
  if (verb === "branch" || verb === "tag") {
    const mutationFlags = verb === "branch"
      ? ["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "--edit-description", "--unset-upstream"]
      : ["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-f", "--force", "-m", "--message", "-F", "--file"];
    const mutation = options.some((arg) => arg !== undefined && (mutationFlags.includes(arg) || arg.startsWith("--set-upstream-to")));
    const listing = options.some((arg) => arg !== undefined && ["-l", "--list", "-a", "--all", "-r", "--remotes", "--show-current", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "-v", "--verify"].includes(arg));
    const name = gitActionOperand(args, ["--sort", "--format", "--color", "--column"]);
    if (!mutation && (args.length === 0 || listing || name === undefined && !args.includes(undefined))) return undefined;
  }
  const action = gitActionOperand(args, ["--ref", "--git-dir", "--work-tree"]);
  if (verb === "stash" && ["list", "show"].includes(action ?? "")) return undefined;
  if (verb === "reflog" && !["expire", "delete", "drop", "write"].includes(action ?? "") && !args.includes(undefined)) return undefined;
  if (verb === "worktree" && !["add", "move", "remove", "lock", "unlock", "prune", "repair"].includes(action ?? "") && !args.includes(undefined)) return undefined;
  if (verb === "submodule" && !["add", "init", "deinit", "update", "set-branch", "set-url", "sync", "absorbgitdirs"].includes(action ?? "") && !args.includes(undefined)) return undefined;
  if (verb === "notes" && !["add", "append", "copy", "edit", "merge", "prune", "remove"].includes(action ?? "") && !args.includes(undefined)) return undefined;
  if (verb === "replace" && (args.length === 0 || options.includes("-l") || options.includes("--list"))) return undefined;
  if (verb === "bisect" && ["log", "terms", "visualize", "view"].includes(args[0] ?? "")) return undefined;
  if (directory === null || unknownGitDirectory) return "The implicit repository write target is unresolved.";
  if (verb === "init") {
    const parsed = parseGitOptions(args, GIT_INIT_OPTIONS);
    if (parsed === undefined) return "The new repository write target is unresolved.";
    bare ||= parsed.options.has("bare");
    gitDirectory = parsed.options.has("separate-git-dir") ? parsed.options.get("separate-git-dir") : gitDirectory;
    const named = parsed.operands.at(-1);
    const destination = named === undefined ? directory : resolveDirectory(named, directory);
    const base = gitDirectory === undefined ? bare ? destination : joinPath(destination, ".git") : resolveDirectory(gitDirectory, directory);
    if (gitDirectory === undefined && !ownTemplate && !parsed.options.has("template") && inspectionOptions.holdsNoRepository?.(destination, bare)) {
      checkPath(destination, "new repository", directory, "write");
      repositories?.created.add(base);
      gitWork();
      return undefined;
    }
    checkPath(joinPath(base, "hooks"), "implicit repository hooks write", directory, "write");
    return `${CREATES_REPOSITORY}${destination}`;
  }
  const base = gitDirectory === undefined ? joinPath(directory, ".git") : resolveDirectory(gitDirectory, directory);
  // The first commits, branches and remotes of a repository this command creates touch nothing that was there before. A submodule or a
  // worktree reaches into other repositories and keeps the floor.
  if (verb !== "submodule" && verb !== "worktree" && !overwritesRemote && touchesNoEarlierRepository(base)) {
    if (verb === "remote" || verb === "branch" || workIn(directory)) gitWork();
    return undefined;
  }
  const work = workIn(directory);
  if (work === "settings" ? settingsPass(base) : work && everydayGit?.allowed) { gitWork(); return undefined; }
  checkPath(joinPath(base, metadataTarget), "implicit repository control write", directory, "write");
  return `${MUTATES_REPOSITORY_SETTINGS}repository control metadata.`;
}

type PowerShellPathInspector = (command: string, cwd: string, environment: Readonly<Record<string, string | undefined>>, budget: LiteralBodyBudget, options?: { inspectHostFiles?: boolean; holdsNoRepository?: ShellExecutionFacts["holdsNoRepository"]; everydayGit?: EverydayGitFacts }) => {
  paths: readonly PermissionPathEvidence[];
  unproven: boolean;
  unknownProtectedWrite?: string;
  /** Everything the line leaves open about its writes, also what alone asks for nothing: the folder of a repository it creates. */
  openWrites?: readonly string[];
  evidenceLimitExceeded?: true;
  createsRepository?: true;
  deletesDriveRoot?: true;
};

/** Whether deleting `target`, or everything in it (`D:\*`), deletes the root of a drive. A target that cannot be resolved is none. */
export function reachesDriveRoot(target: string, directory: string | null, guestPosixPaths = false, otherComputer = false): boolean {
  const folder = target.replace(/(^|[\\/])\*(?:\.\*)?$/u, "$1") || ".";
  if (isDriveRoot(folder) || otherComputer && isDriveRoot(folder, true)) return true;
  if (directory === null && !isAbsolute(folder)) return false;
  if (/^(?:\.[\\/]*)+$/u.test(folder) && isDriveRoot(directory ?? "")) return true;
  try {
    return isDriveRoot(guestPosixPaths ? resolveGuestShellPath(folder, directory)
      : canonicalizePathForMatch(resolveShellFilesystemPath(folder, directory ?? "", { dialect: "bash" })));
  } catch { return false; }
}

// A name that no written pattern means: a test that lets it pass keeps nothing back.
const ANY_NAME = "\u0001";
const PROTECTED_NAMES: ReadonlySet<string> = new Set([...PROTECTED_ROOT_ENTRIES.filter((entry) => !entry.includes("/")), ".ave"]);
/** Git's objects are too many to list; one of each kind stands for them. */
const GIT_OBJECTS: readonly string[] = [`00/${"0".repeat(38)}`, "pack/pack-0.pack", "pack/pack-0.idx"];
/** What stands for a project whose files cannot be looked at. */
const PROTECTED_UNSEEN: readonly string[] = [...PROTECTED_NAMES, ...[...GIT_OBJECTS.map((name) => `objects/${name}`), ...GIT_CONTROL_ENTRIES, ...SANDBOX_BARE_REPOSITORY_ENTRIES, "index"].map((name) => `.git/${name}`)];
const MAX_LISTED_PROTECTED = 2_000;

/** The protected files that are in a folder now, with everything in its protected folders. Undefined when that is too much to list. */
function protectedFilesIn(project: string): string[] | undefined {
  const found: string[] = [];
  const open: string[] = [];
  try {
    for (const entry of localFs.entries(admitLocalRoute(project).verdict)) {
      if (!PROTECTED_NAMES.has(entry.name.toLowerCase())) continue;
      found.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
      if (entry.isDirectory()) open.push(entry.name);
    }
  } catch { return undefined; }
  for (let folder = open.pop(); folder !== undefined; folder = open.pop()) {
    let entries: readonly LocalEntry[];
    try { entries = localFs.entries(admitLocalRoute(join(project, folder)).verdict); } catch { continue; }
    for (const entry of entries) {
      const path = `${folder}/${entry.name}`;
      found.push(entry.isDirectory() ? `${path}/` : path);
      if (/^\.git\/(?:modules\/.+\/)?objects$/u.test(path)) found.push(...GIT_OBJECTS.map((name) => `${path}/${name}`));
      else if (entry.isDirectory()) open.push(path);
    }
    if (found.length > MAX_LISTED_PROTECTED) return undefined;
  }
  return found;
}

/** The folders a `find` without a filter lists with everything in them. */
function listedFolders(args: readonly string[]): string[] {
  const first = args.findIndex((arg) => /^-[a-z]{2,}/u.test(arg));
  const tests = first < 0 ? [] : args.slice(first);
  if (!tests.every((arg) => /^(?:-(?:delete|depth|xdev|mount|mindepth|maxdepth|type|print|print0)|\d+|[a-z])$/u.test(arg))) return [];
  const roots = args.slice(0, args.length - tests.length).filter((arg) => !arg.startsWith("-"));
  return roots.length > 0 ? roots : ["."];
}

/** What `find` hands to the command of an action: all that a start folder holds, or with a filter a name below it, the written one where there is one.
 * `args` are the words before `-exec`, for a `find` whose tests cannot be read. */
function foundNames(args: readonly string[], reach: FindReach | undefined, action: number | undefined): string[] {
  if (reach === undefined || action === undefined) {
    const whole = listedFolders(args), firstTest = args.findIndex((word) => /^(?:-[a-z]{2,}|[!(])/u.test(word));
    const folders = args.slice(0, firstTest < 0 ? undefined : firstTest).filter((word) => !word.startsWith("-"));
    return whole.length > 0 ? whole : (folders.length > 0 ? folders : ["."]).map((root) => `${root.replace(/\/$/u, "")}/x`);
  }
  return reach.roots.flatMap((root) => {
    const base = root.replace(/\/$/u, "");
    if (["yes", "kind"].includes(reach.answer(action, `${base}/${ANY_NAME}`))) return [root];
    const written = reach.names.filter((name) => !/[*?[]/u.test(name)).map((name) => name.includes("/") ? name : `${base}/${name}`).filter((name) => reach.answer(action, name) !== "no");
    return written.length > 0 ? written : [`${base}/x`];
  });
}

/** The folders a command deletes with everything in them, as written: `rm -r`, an unfiltered `find` with `-delete` or `-exec rm -r`, `cmd /c rd /s`, `format D:` and `git clean -d`. */
function deletedFolders(verb: string, argv: readonly string[]): string[] {
  const name = verb.toLowerCase().replace(/\.(?:exe|com)$/u, "");
  const args = argv.slice(1);
  const end = args.indexOf("--");
  const options = (end < 0 ? args : args.slice(0, end)).filter((arg) => arg.startsWith("-"));
  const operands = [...(end < 0 ? args : args.slice(0, end)).filter((arg) => !arg.startsWith("-")), ...(end < 0 ? [] : args.slice(end + 1))];
  if (name === "rm") return options.some((option) => /^(?:-[a-z]*r[a-z]*|--recursive)$/iu.test(option)) ? operands : [];
  if (name === "format") return operands.filter((operand) => /^[a-z]:$/iu.test(operand));
  if (name === "find") {
    const exec = args.findIndex((arg) => /^-(?:exec|execdir)$/u.test(arg));
    const execEnd = args.findIndex((arg, index) => index > exec && (arg === ";" || arg === "+"));
    const removes = exec >= 0 && execEnd > exec && deletedFolders(stripCommandPath(args[exec + 1] ?? ""), args.slice(exec + 1, execEnd)).includes("{}");
    return removes || args.includes("-delete") ? listedFolders(removes ? args.filter((_, index) => index < exec || index > execEnd) : args) : [];
  }
  if (name === "git") {
    const at = gitSubcommandIndex(argv);
    const flags = argv.slice(at + 1);
    const cleans = argv[at] === "clean" && flags.every((flag) => /^(?:-[dfxX]+|--force)$/u.test(flag)) && flags.some((flag) => /^-[a-zA-Z]*d/u.test(flag));
    return cleans ? [argv.slice(0, at).filter((_, index) => argv[index - 1] === "-C").reduce((from, folder) => isAbsolute(folder) ? folder : `${from}/${folder}`, ".")] : [];
  }
  // Windows npx hands its text to cmd.
  const call = packageCallBodies(argv).find((entry) => entry.dialect === "powershell");
  if (name !== "cmd" && !call) return [];
  const text = call ? [call.text] : cmdRunText(args)?.words ?? args;
  let entered = "";
  let named = "";
  // A cmd started inside the text is read in the same pass, however deep.
  return cmdTextPrograms(text).commands.flatMap(([head = "", ...words]) => {
    const switches = words.filter((word) => /^(?:\/{1,2}[a-z](?::[a-z-]*)?)+$/iu.test(word));
    const operands = words.filter((word) => word !== "" && !switches.includes(word));
    if (/^(?:cd|chdir|pushd)$/iu.test(head)) entered = named = operands[0] ?? "";
    // `D:` alone goes to the folder last entered on that drive, or to its root.
    if (/^[a-z]:$/iu.test(head) && words.length === 0) entered = named.toLowerCase().startsWith(head.toLowerCase()) ? named : `${head}\\`;
    return /^(?:rd|rmdir|del|erase)$/iu.test(head) && switches.some((word) => /\/s(?:\/|$)/iu.test(word)) || /^format(?:\.com)?$/iu.test(head)
      ? operands.map((operand) => isDriveRoot(entered) && /^(?:\.[\\/]*)?(?:\*(?:\.\*)?)?$/u.test(operand) ? entered : operand) : [];
  });
}

interface ShellWriteTargetProof {
  /** Everything the line leaves open about its writes. */
  openWrites: Set<string>;
  dynamicWords: Set<ShellWord>;
  boundTargets: Set<ShellWord>;
  commands: number;
  simpleDataCommand: boolean;
  /** Every command is everyday git work, the creation of a repository, or a `cd` between them. */
  gitWorkOnly: boolean;
  /** One of them is a git read that isProjectGitRead keeps to the project. */
  projectGitRead?: true;
  /** That read gets other variables than the shell was started with. */
  otherGitVariables?: true;
  /** A file it names has no place that can be resolved, so it may be a key. */
  unresolvedFile?: true;
  /** It names an absolute path that is no folder of this computer, such as `/etc/passwd` on Windows. */
  unmappedFile?: true;
  /** curl or wget sends text that a variable or a substitution adds to. */
  composedTransfer?: true;
  /** A word of curl or wget holds something that the text does not show. */
  unreadTransfer?: true;
  createsRepository?: true;
  deletesDriveRoot?: true;
  /** Control folders of the repositories the command creates where none was before. */
  newRepositories?: ReadonlySet<string>;
  /** Folders it clones into, in every mode. */
  clonedInto?: ReadonlySet<string>;
  /** Allow mode: a write through a variable the command itself set. Its path is known and checked. */
  unboundWrite?: string;
}

// win32 prepares PWD in shell form (/c/x) while analysis tracks the host form (C:\x). Both name one directory, so compare their canonical identity; any other change of value, or any other variable, still compares byte-for-byte.
function sameBoundValue(name: string, incoming: string, current: string | undefined): boolean {
  if (incoming === current) return true;
  if (name !== "PWD" || current === undefined || process.platform !== "win32") return false;
  const left = modelShellPath(incoming, { dialect: "bash" }).nativePath;
  const right = modelShellPath(current, { dialect: "bash" }).nativePath;
  return left !== undefined && right !== undefined && caseFoldForMatch(foldCanonicalPathSeparators(left)) === caseFoldForMatch(foldCanonicalPathSeparators(right));
}

const GIT_AUTHOR_VARIABLE = /^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$/u;

/**
 * Whether git gets the variables the shell was started with. Another one can name a program, a settings file or a file to write, so a git read
 * needs this to go without a question, in Bash and in PowerShell. A value that is not known counts as another one.
 */
export function keepsGitVariables(
  environment: Readonly<Record<string, string | undefined>>, started: Readonly<Record<string, string | undefined>> = {}, unset: readonly string[] = [],
  accepts: (name: string, value: string | undefined) => boolean = (name, value) => value !== undefined && isHarmlessGitVariable(name, value),
): boolean {
  return unset.every((name) => started[name] === undefined) && Object.entries(environment).every(([name, value]) => name === "PWD" || name === "OLDPWD"
    || GIT_AUTHOR_VARIABLE.test(name) || value !== undefined && value === started[name] || accepts(name, value));
}

/** Whether a variable of this name can choose a program, a folder, a file or a connection of git. The value of another one need not be known. */
function choosesForGit(name: string): boolean {
  return name === "XDG_CONFIG_HOME" || isJudgedGitVariable(name) || ENVIRONMENT_SELECTORS.test(name) || STARTUP_VARIABLE.test(name);
}
/** Whether the command is exactly `git` or `cd`, started as the shell itself would: no wrapper, function or changed variable stands between. */
function runsAsPlainGit(event: ShellCommandEvent, started: Readonly<Record<string, string | undefined>>): boolean {
  return (event.argv[0] === "git" || event.argv[0] === "cd") && !event.functionCall && event.definedFunctions.length === 0 && event.effective.wrappers.length === 0
    && keepsGitVariables(event.environment, started, event.unsetVariables, (name, value) => value === undefined && started[name] === undefined && !choosesForGit(name));
}

function hostBoundPathWord(word: ShellWord, incoming: Readonly<Record<string, string | undefined>>, current: Readonly<Record<string, string | undefined>>): boolean {
  return word.parts.some((part) => part.kind === "parameter") && word.parts.every((part) => part.kind === "literal" || part.kind === "pattern"
    || part.kind === "parameter" && part.index === undefined && incoming[part.name] !== undefined && sameBoundValue(part.name, incoming[part.name]!, current[part.name]));
}

// One analysis is one locality decision: its operands share drive answers and pin facts; the next analysis reads them again.
export function findShellPathPolicyViolation(...args: Parameters<typeof findShellPathPolicyViolationInDecision>): ShellPathPolicyViolation | null {
  return withLocalityDecision(() => findShellPathPolicyViolationInDecision(...args));
}

/** Reuse filesystem facts within one synchronous shell path decision. */
export function createShellPathCanonicalizer(): (path: string) => string {
  const chainFacts = new Map<string, { canonical: string; missing: boolean }>();
  const chainFactsHooks = {
    knownPath: (path: string) => chainFacts.get(path),
    onLocalPath: (path: string, canonical: string, missing: boolean) => { chainFacts.set(path, { canonical, missing }); },
  };
  const canonMemo = new Map<string, string>();
  return (path: string): string => {
    const hit = canonMemo.get(path);
    if (hit !== undefined) return hit;
    const resolved = canonicalizePathForMatch(path, undefined, chainFactsHooks);
    canonMemo.set(path, resolved);
    return resolved;
  };
}

function findShellPathPolicyViolationInDecision(
  command: string, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
  facts: ShellExecutionFacts & { readonly enclosingReadRoot?: string; readonly answeredRoots?: ReadonlySet<string> } = { dialect: "bash", environment: {} },
  evidence?: PermissionPathEvidence[],
  onUnknownWrite?: (reason: string) => void,
  targetProof?: ShellWriteTargetProof,
  prepared?: PreparedShellAnalysis,
  literalBudget: LiteralBodyBudget = { work: newAnalysisWork(), depth: 0 },
  inspectPowerShellBody?: PowerShellPathInspector,
  argumentView?: { rootAlreadyParsed: true; literalBodiesAlreadyInspected: boolean },
  observeDirectory = observeWindowsShellDirectories,
): ShellPathPolicyViolation | null {
  const repositories = { attempted: false, created: new Set<string>(), clonedInto: new Set<string>() };
  if (targetProof) {
    targetProof.newRepositories = repositories.created;
    targetProof.clonedInto = repositories.clonedInto;
  }
  const noteOpenWrites = (reasons: readonly string[]): void => { for (const reason of reasons) targetProof?.openWrites.add(reason); };
  const reportUnboundWrite = (raw: string): void => {
    const reason = `The write target lacks a deterministic host environment binding: ${raw}`;
    noteOpenWrites([reason]);
    if (targetProof && facts.holdsNoRepository !== undefined) targetProof.unboundWrite ??= reason;
    else onUnknownWrite?.(reason);
  };
  /** Allow mode: a folder the command removed whole before holds no repository either, whatever it held. */
  const holdsNoRepositoryNow = (removedFolders: readonly string[]): ShellExecutionFacts["holdsNoRepository"] => {
    const before = facts.holdsNoRepository;
    if (before === undefined || removedFolders.length === 0) return before;
    const removed = removedFolders.flatMap((path) => {
      if (facts.guestPosixPaths) return [path];
      // Removing a link leaves the folder it names, so only a path that is its own place counts.
      try {
        const own = join(resolveShellFilesystemPath(hostDirname(path), cwd), hostBasename(path));
        return resolveShellFilesystemPath(path, cwd) === own ? [own] : [];
      } catch { return []; }
    });
    return (folder, bare) => removed.some((path) => folder === path || folder.startsWith(path + (facts.guestPosixPaths ? "/" : sep))) || before(folder, bare);
  };
  const { enclosingReadRoot, answeredRoots } = facts;
  const native = windowsNativeInvocationFor(facts.windowsNativeInvocation, command, cwd, "bash");
  const canonicalize = createShellPathCanonicalizer();
  const opaqueEvidenceForPath = evidence ? createPermissionPathEvidence(sandboxRoot, undefined, { inspectHostFiles: false }) : undefined;
  const evidenceForPath = facts.guestPosixPaths ? opaqueEvidenceForPath : evidence ? createPermissionPathEvidence(sandboxRoot, canonicalize, {
    resolveNativePath: path => resolveShellFilesystemPath(path, cwd, { dialect: facts.dialect }),
  }) : undefined;
  const resolvedEvidencePaths = evidence ? new Map<string, string>() : undefined;
  let unresolvedEvidence: ShellPathPolicyViolation | null = null;
  if (!evidence) {
    const nativeCwdViolation = windowsShellPathViolation(cwd, cwd, "write", canonicalize);
    if (nativeCwdViolation) return nativeCwdViolation;
    const cwdError = validateShellWorkingDirectory(cwd, sandboxRoot, extraAllowedDirectories, canonicalize);
    if (cwdError) return { kind: cwdError.startsWith("Sensitive") ? "sensitive-path" : "sandbox-boundary", reason: cwdError, path: cwd };
  }
  const listings: FolderListings = new Map();
  // Operands of a command on a host fault path continued past its starting directory: only writes are checked.
  let enteredRoot: string | null = null;
  let commandWritesOnly = false;
  // What the deletions of a `find` reach. Its start folder holds protected files, so the tests must leave those out, and not only some others.
  // Below the project folder only a test that names a protected file counts.
  const findDeletes = (args: readonly string[], folder: string | null) => {
    const reach = readFindReach(args, (primary) => FIND_PRIMARY_OPERANDS.get(primary)?.length);
    if (reach === undefined || folder === null) return undefined;
    const resolve = (path: string): string | undefined => {
      try { return facts.guestPosixPaths ? resolveGuestShellPath(path, folder) : canonicalize(resolveShellFilesystemPath(path, folder, { dialect: "bash" })); } catch { return undefined; }
    };
    const project = facts.guestPosixPaths ? sandboxRoot : canonicalize(sandboxRoot);
    const named = reach.names.filter((name) => name.toLowerCase().split("/").some((part) => PROTECTED_NAMES.has(part))).map((name) => name.replace(/\[[^\]]*\]|[*?]/gu, "x"));
    const result = {
      reach,
      /** The start folder is the project folder itself, and that is neither the home folder nor a drive. */
      isProject: (root: string): boolean => resolve(root) === project && criticalDeleteTargetFor({ lexical: project, canonical: project }, [], { inspectHostFiles: !facts.guestPosixPaths }) === undefined,
      /** What an action deletes that asks: the start folder, when it takes any file, or the protected files. Undefined when that cannot be told. */
      reached: (root: string, actions: readonly number[]): readonly string[] | undefined => {
        const at = resolve(root);
        if (at === undefined) return undefined;
        const base = root.replace(/\/+$/u, "");
        const below = (path: string): string => path.startsWith("/") || path === base || path.startsWith(`${base}/`) ? path : `${base}/${path}`;
        const reaches = (path: string): boolean => actions.some((action) => reach.answer(action, path) !== "no");
        const protectedFiles = named.map(below);
        let whole = false;
        // Both are canonical, with forward slashes on every system.
        if (project === at || project.startsWith(at.endsWith("/") ? at : `${at}/`)) {
          whole = reaches(`${base}/${ANY_NAME}`);
          for (const place of new Set([at, project])) {
            const files = facts.guestPosixPaths ? PROTECTED_UNSEEN : protectedFilesIn(place);
            if (files === undefined) return undefined;
            const inside = (facts.guestPosixPaths ? posix.relative(at, place) : relative(at, place).replaceAll(sep, "/"));
            protectedFiles.push(...files.map((path) => [base, inside, path].filter((part, index) => index === 0 || part !== "").join("/")));
          }
        }
        return [...whole ? [root] : [], ...protectedFiles.filter(reaches).slice(0, 3)];
      },
      /** What a command gets for `{}` that it must not change unasked. A condition without a name that only some files meet says nothing of these. */
      handsOn: (action: number): readonly string[] => reach.roots.flatMap((root) => reach.names.length === 0
        && !["yes", "kind"].includes(reach.answer(action, `${root.replace(/\/+$/u, "")}/${ANY_NAME}`)) ? []
        // What cannot be looked up counts as reached.
        : result.reached(root, [action]) ?? [root, `${root.replace(/\/+$/u, "")}/.git`]),
    };
    return result;
  };
  // Whatever command gets the files that `find` hands on, as `{}`: the protected ones that it deletes or writes count like in the bare command.
  const judgeHandedOn = (command: readonly string[], files: readonly string[], shown: ReadonlySet<string>, folder: string): void => {
    if (files.length === 0) return;
    const text = command.flatMap((word) => word.includes("{}") ? files.map((name) => word.replaceAll("{}", name)) : [word])
      .map((word) => [...shown].some((part) => word.startsWith(part)) ? word : shellQuote(word)).join(" ");
    const { paths, gitWorkOnly } = inspectPosixShellPermissionPaths(text, folder, facts, undefined, { work: literalBudget.work, depth: literalBudget.depth + 1 }, inspectPowerShellBody, undefined, observeDirectory);
    evidence?.push(...paths.filter((path) => path.deleteIntent || path.effect === "write" && path.protectedControl && !gitWorkOnly));
  };
  // A command behind a runner that this walk does not open deletes and changes protected files like one that stands alone.
  // `docker exec` works on the files of its container and `ssh` on those of the other computer, and the words behind `sudo` and its kind are read below.
  const judgeStarted = (argv: readonly (string | undefined)[], words: readonly ShellWord[], folder: string): void => {
    const runner = commandName(argv[0] ?? "");
    if (!evidence || runner === "docker" || PRIVILEGE_ESCALATION_COMMANDS.has(runner)) return;
    const raw = (index: number): string => words[index]?.source.raw ?? "";
    const shown = new Set(argv.flatMap((value, index) => value === undefined ? [raw(index)] : []));
    const known = argv.map((value, index) => value ?? raw(index));
    // `find` puts what it finds in place of `{}`: with a filter a name below its start folders, without one all that they hold.
    // `xargs` adds the names at the end, unless an option gives them a place.
    const deletes = runner === "find" ? findDeletes(known.slice(1), folder) : undefined;
    const handedOn: [string[], readonly string[]][] = [];
    let place = 0;
    const texts = textsDirectly(argv.map((value, index) => value ?? raw(index).replace(/^"([\s\S]*)"$/u, "$1")));
    for (let started of startsDirectly(known)) {
      const action = deletes?.reach.starts[place++];
      // The same runner again says nothing new, and a chain of them must not go one reading deeper for each.
      while (commandName(started[0] ?? "") === runner) {
        const [next, ...others] = startsDirectly(started);
        if (next === undefined || others.length > 0) break;
        started = next;
      }
      // A runner starts programs: behind `corepack`, `enable` is its own word and no command of the shell.
      if (SHELL_STATE_COMMANDS.has(started[0] ?? "") && runner !== "command" && runner !== "builtin") continue;
      const found = runner === "find" ? foundNames(known.slice(1, known.findIndex((word) => /^-(?:exec|ok)(?:dir)?$/u.test(word))), deletes?.reach, action) : [];
      if (deletes && action !== undefined) handedOn.push([started, deletes.handsOn(action)]);
      if (runner === "find") started = started.flatMap((word) => word.includes("{}") ? found.map((name) => word.replaceAll("{}", name)) : [word]);
      // What `xargs` reads goes into the words that the transfer sends.
      if (targetProof && runner === "xargs" && ["curl", "wget"].includes(commandName(started[0] ?? ""))) targetProof.unreadTransfer = true;
      const adds = runner === "xargs" && !known.slice(1, known.length - started.length).some((word) => /^(?:-[IJi]|--replace)/u.test(word));
      texts.push([...started.map((word) => shown.has(word) || runner === "find" && [...shown].some((part) => word.startsWith(part)) ? word : shellQuote(word)), ...adds ? ["{}"] : []].join(" "));
    }
    for (const text of texts) {
      const nested = inspectPosixShellPermissionPaths(text, folder, runner === "ssh" ? { ...facts, otherComputer: true } : facts, undefined, { work: literalBudget.work, depth: literalBudget.depth + 1 }, inspectPowerShellBody, undefined, runner === "ssh" ? undefined : observeDirectory);
      // Of the other computer one thing counts: a whole root is never deleted, on a server either.
      if (runner === "ssh") {
        if (nested.deletesDriveRoot && targetProof) targetProof.deletesDriveRoot = true;
        continue;
      }
      if (nested.unproven?.kind === "analysis-limit") throw new ShellExecutionError("Shell analysis total token limit exceeded");
      // What is known of the command counts as if it stood alone, also what a later version learns of it. Named here is only what must not:
      // everyday git is known by its bare name alone, so neither that mark nor the writes that it covers go on;
      // and whether `find` deletes a whole root depends on its tests too, and is read where those are known.
      const { paths, unproven, unknownProtectedWrite, openWrites: _openWrites, newRepositories, clonedInto, gitWorkOnly, resolvedWriteTargetsOnly: _plainDataOnly, ...counts } = nested;
      if (runner === "find" && known.some((word) => word.includes("{}"))) delete counts.deletesDriveRoot;
      evidence.push(...gitWorkOnly ? paths.filter((path) => !(path.effect === "write" && path.protectedControl)) : paths);
      unresolvedEvidence ??= unproven;
      if (unknownProtectedWrite) onUnknownWrite?.(unknownProtectedWrite);
      noteOpenWrites(openWritesOf(nested));
      for (const folder of newRepositories ?? []) repositories.created.add(folder);
      for (const folder of clonedInto ?? []) repositories.clonedInto.add(folder);
      if (targetProof) Object.assign(targetProof, counts satisfies Partial<ShellWriteTargetProof>);
    }
    for (const [command, files] of handedOn) judgeHandedOn(command, files, shown, folder);
  };
  /** The command being read is a `cd`. */
  let entersFolder = false;
  const checkPath = (path: string, label: string, cwd: string | null, effect: PathEffect, deleting = false, role?: "directory" | "git-revision"): void => {
    if (commandWritesOnly && (effect !== "write" || role === "directory")) return;
    if (evidence && role === "directory") effect = "read";
    // Public standard-stream operands identify child descriptors; host resolution would inspect different resources.
    if (SHELL_DEVICE_PATHS.has(path)) return;
    if (evidence && facts.guestPosixPaths === true) {
      if (!posix.isAbsolute(path) && cwd === null) {
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: working directory is unresolved", candidate: label };
        if (effect === "write") onUnknownWrite?.("The write target's working directory is unresolved.");
        return;
      }
      const guestPath = resolveGuestShellPath(path, cwd);
      evidence.push({ ...opaqueEvidenceForPath!({ lexical: guestPath, canonical: guestPath, effect }), ...(deleting ? { deleteIntent: true as const } : {}) });
      return;
    }
    if (!evidence && cwd !== null && isWindowsProgramText(path)) {
      const violation = findProgramTextViolation(path, cwd, label, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, enclosingReadRoot, answeredRoots);
      if (violation) throw new PathPolicyError(violation);
      return;
    }
    const missingRevision = role === "git-revision" && cwd !== null && /~\d+(?:[./]|$)/.test(path) && isMissingWindowsRevisionPath(cwd, path) ? path : undefined;
    if (!evidence) {
      const nativeViolation = windowsShellPathViolation(path, label, effect, canonicalizePathForMatch, missingRevision);
      if (nativeViolation) throw new PathPolicyError(nativeViolation);
    }
    // Check prepared HOME and OS home tilde anchors without granting either workspace authority.
    if (!evidence && (label === "~" || label.startsWith("~/"))) {
      for (const candidate of expandShellTildePaths(label)) {
        const sensitive = isAdmissionDeniedPath(caseFoldForMatch(canonicalize(candidate)), effect, canonicalize);
        if (sensitive) throw new PathPolicyError({ kind: "sensitive-path", reason: `Sensitive path: command operand ${label} matches ${sensitive}`, candidate: label, path: candidate });
      }
    }
    // Drive-relative targets depend on a per-drive cwd that was not captured, so a write there is unresolved.
    if (process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(path)) {
      if (effect === "write") onUnknownWrite?.("The drive-relative write target depends on that drive's unresolved working directory.");
      if (evidence) {
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: drive-relative command operand is unresolved", candidate: label };
        if (targetProof) targetProof.unresolvedFile = true;
        return;
      }
      decline("drive-relative command operand is unresolved");
    }
    if (!isAbsolute(path) && cwd === null) {
      if (effect === "write") onUnknownWrite?.("The write target's working directory is unresolved.");
      if (evidence) {
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: working directory is unresolved", candidate: label };
        return;
      }
      decline("working directory is unresolved");
    }
    if (!evidence) {
      const lexical = isAbsolute(path) ? path : `${cwd ?? sandboxRoot}/${path}`;
      const admission = isAdmissionDeniedPath(caseFoldForMatch(lexical), effect, canonicalize);
      if (admission) throw new PathPolicyError({ kind: "sensitive-path", reason: `Sensitive path: command operand ${label} matches ${admission}`, candidate: label, path: lexical });
    }
    let absolute: string;
    try {
      const key = resolvedEvidencePaths ? JSON.stringify([cwd, path]) : undefined;
      absolute = key === undefined ? resolveShellFilesystemPath(path, cwd ?? sandboxRoot, { dialect: "bash" })
        : resolvedEvidencePaths!.get(key) ?? resolveShellFilesystemPath(path, cwd ?? sandboxRoot, { dialect: "bash" });
      if (key !== undefined) resolvedEvidencePaths!.set(key, absolute);
    }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      if (error.code === "ENETWORKSHAREPATH") {
        if (evidence) {
          const lexical = isAbsolute(path) ? path : win32.resolve(cwd ?? sandboxRoot, path);
          // A share or device spelling can pass outside the sandbox's folder rules, so it escapes. Its evidence comes from the
          // spelling and the lexical identity it reaches, as for native tools; nothing past the share is opened.
          evidence.push({ ...evidenceForPath!({ lexical, canonical: canonicalize(lexical), effect }), projectEscape: true, parentPathOnly: undefined,
            ...(deleting ? { deleteIntent: true as const } : {}) });
          return;
        }
        throw new PathPolicyError({ kind: "sandbox-boundary", reason: `Shell path policy: network or device operand escapes the project: ${label}`, candidate: label, path });
      }
      if (evidence) {
        unresolvedEvidence ??= { kind: "invalid-path", reason: "Shell path policy: cannot resolve command operand", candidate: label };
        if (targetProof) targetProof.unresolvedFile = true;
        if (targetProof && error.code === "EUNRESOLVEDSHELLPATH") targetProof.unmappedFile = true;
        if (effect === "write") onUnknownWrite?.(`${UNRESOLVED_WRITE}${label}`);
        return;
      }
      if (error.code === "EUNRESOLVEDSHELLPATH") throw new PathPolicyError({
        kind: "dynamic-path", reason: `Shell path policy: filesystem namespace is unresolved: ${label}`, candidate: label,
      });
      throw new PathPolicyError({ kind: "invalid-path", reason: "Shell path policy: cannot resolve command operand", candidate: label });
    }
    if (evidence) {
      const lexical = isAbsolute(path) ? path : `${cwd ?? sandboxRoot}/${path}`;
      const found = evidenceForPath!({ lexical, canonical: absolute, runtimePath: absolute, effect });
      evidence.push({
        ...(entersFolder ? enterSettingsFolder(found) : found),
        runtimePath: absolute,
        ...(deleting ? { deleteIntent: true as const } : {}),
      });
      return;
    }
    if (pending) { pending.push({ absolute, label, effect, missingRevision }); return; }
    const violation = findResolvedShellPathViolation(absolute, label, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, undefined, enclosingReadRoot, answeredRoots);
    if (violation) throw new PathPolicyError(violation);
  };
  // On Windows the resolved operands of every cwd state are judged after the walk, in walk order, so their lookups share one
  // batched pin (pinAll chunks argv at 32,767 - 4,096 command-line units per launch). The first deferred violation still wins over anything the walk raised
  // after it, so outcomes match judging each operand as it is reached.
  const pending: { absolute: string; label: string; effect: PathEffect; missingRevision: string | undefined }[] | undefined = !evidence && process.platform === "win32" ? [] : undefined;
  const firstPendingViolation = (): ShellPathPolicyViolation | null => {
    if (!pending?.length) return null;
    const confined = pending.filter(entry => pathEffectIsConfined(entry.effect, blockReadsOutsideWorkingDirectories));
    if (confined.length > 0) pinSandboxLookups([...confined.map(entry => entry.absolute), sandboxRoot, ...extraAllowedDirectories]);
    for (const { absolute, label, effect, missingRevision } of pending.splice(0)) {
      const violation = findResolvedShellPathViolation(absolute, label, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, missingRevision, enclosingReadRoot, answeredRoots);
      if (violation) return violation;
    }
    return null;
  };
  // A projected argv reuses its original input charge and separately inspected bodies.
  try {
    inspectShellExecution(command, cwd, facts, { rootPaid: argumentView?.rootAlreadyParsed === true, path: (path, raw, at, effect, role) => { commandWritesOnly = false;
      if (targetProof && effect === "write" && role !== "directory" && !SHELL_DEVICE_PATHS.has(path)) targetProof.gitWorkOnly = false; checkPath(path, raw, at, effect, false, role); },
      observeDirectory,
      word(word) {
        if (word.parts.some((part) => part.kind !== "literal")) targetProof?.dynamicWords.add(word);
      },
      unresolvedState(error) {
        if (targetProof) targetProof.gitWorkOnly = false;
        if (!evidence || isShellExecutionAnalysisLimit(error.message)) return;
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: " + error.message, ...(error.operand ? { candidate: error.operand } : {}) };
        return true;
      },
      unresolvedWord(word, error) {
        if (!evidence || isShellExecutionAnalysisLimit(error.message)) return;
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: unresolved command operand", candidate: word.source.raw };
        return true;
      },
      resolvedRedirect(target, _path, effect, environment) {
        if (effect !== "write" || target.parts.every((part) => part.kind === "literal")) return;
        if (hostBoundPathWord(target, facts.environment, environment)) targetProof?.boundTargets.add(target);
        else reportUnboundWrite(target.source.raw);
      },
      unresolvedPath(raw, _cwd, effect, error, role) {
        if (targetProof) targetProof.gitWorkOnly = false;
        if (error && isShellExecutionAnalysisLimit(error.message)) return;
        if (evidence && role === "directory") effect = "read";
        if (effect === "write") onUnknownWrite?.(`${POSSIBLY_PROTECTED_WRITE}${raw}`);
        if (evidence) {
          unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: unresolved redirect target", candidate: raw };
          return true;
        }
      }, unreadCommand(words, at) {
        judgeStarted(words.map((word) => staticShellWord(word)), words, at ?? cwd);
      }, command(event) {
      commandWritesOnly = event.faultWritesOnly === true;
      const {node, effective} = event;
      if (targetProof) targetProof.gitWorkOnly &&= runsAsPlainGit(event, facts.environment);
      const nativeRoles = matchesWindowsNativeBashEvent(native, event) ? native : undefined;
      const bodies = evidence && !nativeRoles?.directoryListing && !argumentView?.literalBodiesAlreadyInspected
        ? literalShellBodies(event.argv, event.dialect, effective.words.map(word => word.source.raw)) : [];
      for (const body of bodies) {
        if (!evidence || body.dialect !== "powershell") continue;
        if (!inspectPowerShellBody) throw new Error("Missing cross-dialect shell path inspector");
        const nested = inspectPowerShellBody(body.text, event.cwd ?? (facts.guestPosixPaths ? "" : cwd), event.environment, { work: literalBudget.work, depth: literalBudget.depth + 1 }, { inspectHostFiles: facts.guestPosixPaths !== true, holdsNoRepository: facts.holdsNoRepository, everydayGit: facts.everydayGit });
        evidence.push(...bodies.length > 1 ? keepProjectEscapes(nested.paths, sandboxRoot) : nested.paths);
        if (nested.unknownProtectedWrite) onUnknownWrite?.(nested.unknownProtectedWrite);
        noteOpenWrites(openWritesOf(nested));
        if (nested.createsRepository && targetProof) targetProof.createsRepository = true;
        if (nested.deletesDriveRoot && targetProof) targetProof.deletesDriveRoot = true;
        if (nested.evidenceLimitExceeded) throw new ShellExecutionError("Shell analysis total token limit exceeded");
      }
      const outerKnownArgv = event.argv.map((argument,index) => argument ?? displayShellWord(effective.words[index]!));
      const classifiedSlots = classifyOperandSlots(outerKnownArgv);
      const outerSlots = nativeRoles === undefined ? classifiedSlots
        : { ...classifiedSlots, nonPathIndices: new Set(nativeRoles.nonPathIndices), dynamicExecution: null };
      if (evidence && outerSlots.unknownWriteTarget) onUnknownWrite?.(outerSlots.unknownWriteTarget);
      const view = projectCommandPolicyView(event, outerSlots, facts.guestPosixPaths ? resolveGuestShellPath : undefined);
      const {
        words, slots, offset, executableHeads,
        wrapperPaths, wrapperCwds, environment: projectedEnvironment, cwd: projectedCwd,
      } = view;
      // A file pattern in a written folder is judged as a file of that folder and as each protected name it finds there.
      const patterns = facts.guestPosixPaths ? new Map<number, FilePattern>() : filePatternOperands(view);
      const patternName = <T,>(value: T, index: number): T | string => {
        const pattern = patterns.get(index);
        return pattern ? pattern.folder + pattern.name + pattern.tail : value;
      };
      // Code for an interpreter is text. No Windows file name holds `*` or `?`, so the check answers as if an operator without that meaning stood there.
      const code = new Set(process.platform === "win32" && !facts.guestPosixPaths ? codeArgumentPlaces(view.knownArgv).filter((index) => {
        const text = words[index] && staticShellWord(words[index]);
        return text !== undefined && /[*?]/.test(text) && !codeNamesKeptFile(text, projectedCwd ?? cwd, sandboxRoot);
      }) : []);
      const asRead = <T extends string | undefined>(value: T, index: number): T | string => code.has(index) && value !== undefined ? value.replace(/[*?]/g, "+") : patternName(value, index);
      const argv = view.argv.map(asRead);
      const knownArgv = view.knownArgv.map(asRead);
      if (evidence && slots.unknownWriteTarget) onUnknownWrite?.(slots.unknownWriteTarget);
      if (evidence && !event.functionCall) judgeStarted(argv, words, projectedCwd ?? cwd);
      if (view.unsupported) decline(view.unsupported.reason, view.unsupported.word);
      const head = argv[0];
      if (head === undefined) {
        if (!argumentView?.literalBodiesAlreadyInspected) inspectEmbeddedShellPrograms(event, outerSlots);
        return;
      }
      const verb = transferCommandVerb(head) ?? stripCommandPath(head);
      if (event.functionCall) return;
      // Git Bash has a `/` of its own that resolves to no host folder, so a `cd` into a root is kept as written.
      if (verb === "cd") enteredRoot = argv[1] !== undefined && isDriveRoot(argv[1]) ? argv[1] : null;
      const written = view.argv.map((argument, index) => argument ?? everythingIn(words[index]) ?? "-");
      const reaches = (folder: string): boolean => reachesDriveRoot(folder, projectedCwd ?? enteredRoot, facts.guestPosixPaths === true, facts.otherComputer);
      // `find <root> | xargs rm -r` deletes what it lists. The analysis stops at xargs, so its words are read here.
      const next = event.pipeline?.[event.pipeline.indexOf(event.original) + 1];
      const fed = verb === "find" && next?.kind === "command" ? next.words.map((word) => staticShellWord(word) ?? "-") : [];
      const remover = stripCommandPath(fed[0] ?? "") === "xargs" ? fed.findIndex((word) => stripCommandPath(word) === "rm") : -1;
      const deleted = remover > 0 && deletedFolders("rm", [...fed.slice(remover), "{}"]).length > 0 ? listedFolders(written.slice(1)) : deletedFolders(verb, written);
      if (targetProof && deleted.some(reaches)) targetProof.deletesDriveRoot = true;
      if (evidence && next?.kind === "command" && commandName(fed[0] ?? "") === "xargs") {
        // `xargs` adds the names at the end, or puts them where its option says.
        const words = next.words.map((word) => staticShellWord(word) ?? word.source.raw), shown = new Set(next.words.flatMap((word) => staticShellWord(word) === undefined ? [word.source.raw] : []));
        const files = findDeletes(written.slice(1), projectedCwd);
        for (const started of startsDirectly(words)) {
          const options = words.slice(1, words.length - started.length), option = options.findIndex((word) => /^(?:-[Ii]|--replace)/u.test(word));
          const mark = options[option] === "-I" ? options[option + 1] : options[option]?.replace(/^(?:-[Ii]|--replace=?)/u, "") || "{}";
          const command = option < 0 || mark === undefined ? [...started, "{}"] : started.map((word) => word.replaceAll(mark, "{}"));
          for (const action of files?.reach.prints ?? []) judgeHandedOn(command, files?.handsOn(action) ?? [], shown, projectedCwd ?? cwd);
        }
      }
      if (targetProof) {
        targetProof.commands++;
        targetProof.simpleDataCommand &&= ["echo", "printf"].includes(head) && event.original.assignments.length === 0
          && event.original.words.every((word) => staticShellWord(word) !== undefined)
          && event.effective.wrappers.length === 0 && !event.fromPipe && event.activeFunctions.length === 0 && event.definedFunctions.length === 0;
      }
      if (evidence && PRIVILEGE_ESCALATION_COMMANDS.has(commandName(verb))) {
        // Path evidence only: the wrapper stays visible to the reviewer, grants and the bash validator. The operand
        // starts in the directory the grammar proves; otherwise a write whose target depends on it is unresolved.
        const operand = escalatedOperands(argv, words);
        const base = projectedCwd ?? cwd;
        // The named directory resolves as `env -C` and `cd` do; one that cannot be resolved leaves the start unknown.
        const resolveDirectory = facts.guestPosixPaths ? resolveGuestShellPath : (path: string, from: string) => resolveShellFilesystemPath(path, from, { dialect: "bash" });
        let directory = base;
        let unresolvedDirectory = operand.unresolvedDirectory;
        if (operand.directory !== undefined) {
          try { directory = resolveDirectory(operand.directory, base); } catch { unresolvedDirectory = true; }
        }
        const budget = { work: literalBudget.work, depth: literalBudget.depth + 1 };
        for (const text of operand.texts) {
          const nested = inspectPosixShellPermissionPaths(text, directory, facts, undefined, budget, inspectPowerShellBody, undefined, observeDirectory);
          if (nested.unproven?.kind === "analysis-limit") throw new ShellExecutionError("Shell analysis total token limit exceeded");
          if (unresolvedDirectory) {
            // The same text from a directory below the start, in the host's own path syntax: a write that moves with it
            // is relative to the unknown start.
            const probe = (facts.guestPosixPaths ? posix.join : join)(directory, escalationProbeName());
            // A probe that exists cannot stand for an unknown directory; the start stays unknown.
            if (!facts.guestPosixPaths && localFs.lstat(admitLocalRoute(probe).verdict) !== undefined) {
              onUnknownWrite?.("The wrapped command's working directory is not proven, so its relative write targets are unresolved.");
            }
            const elsewhere = inspectPosixShellPermissionPaths(text, probe, facts, undefined, budget, inspectPowerShellBody);
            const writes = new Set(nested.paths.filter((path) => path.effect === "write").map((path) => path.canonical));
            if (elsewhere.paths.some((path) => path.effect === "write" && !writes.has(path.canonical))
              || (elsewhere.unknownProtectedWrite !== undefined && nested.unknownProtectedWrite === undefined)) {
              onUnknownWrite?.("The wrapped command's working directory is not proven, so its relative write targets are unresolved.");
            }
          }
          evidence.push(...nested.paths);
          if (nested.deletesDriveRoot && targetProof) targetProof.deletesDriveRoot = true;
          if (nested.unknownProtectedWrite) onUnknownWrite?.(nested.unknownProtectedWrite);
        noteOpenWrites(openWritesOf(nested));
          if (nested.unproven) unresolvedEvidence ??= nested.unproven;
        }
      }
      let implicitGitCommand: string | undefined;
      const isGit = verb.toLowerCase().replace(/\.exe$/u, "") === "git";
      if (evidence && isGit) {
        let gitWork = isProvenGitRead(argv);
        const unknownTarget = inspectImplicitGitWriteTargets(argv, projectedCwd, projectedEnvironment, checkPath, (command) => { implicitGitCommand = command; },
          { inspectHostFiles: facts.guestPosixPaths !== true, holdsNoRepository: holdsNoRepositoryNow(event.removedFolders ?? []), everydayGit: facts.everydayGit, written: words.map((word) => word.source.raw), repositories, onRepositoryCreation: () => { if (targetProof) targetProof.createsRepository = true; },
            onGitWork: () => { gitWork = true; } });
        if (targetProof) targetProof.gitWorkOnly &&= gitWork;
        if (targetProof && isProjectGitRead(["git", ...argv.slice(1)])) {
          targetProof.projectGitRead = true;
          if (!keepsGitVariables(event.environment, facts.environment, event.unsetVariables)) targetProof.otherGitVariables = true;
        }
        if (unknownTarget) onUnknownWrite?.(unknownTarget);
      }
      // Text checks protect startup config paths and refuse selector overrides without rewriting commands.
      // Arbitrary code can bypass them without OS isolation; native sandbox denial is that boundary.
      if ((verb === "curl" || verb === "wget") && !slots.defaultConfigDisabled) {
        const selectors = verb === "curl" ? ["CURL_HOME", "XDG_CONFIG_HOME"] : ["WGETRC", "SYSTEM_WGETRC"];
        const homeSelectors = ["HOME", ...(verb === "curl" && process.platform === "win32" ? ["APPDATA", "USERPROFILE"] : [])];
        const normalizeName = (name: string): string => process.platform === "win32" ? name.toUpperCase() : name;
        const started = (normalized: string): string | undefined => Object.entries(facts.environment).find(([key]) => normalizeName(key) === normalized)?.[1];
        const present = new Set(Object.keys(projectedEnvironment).map(normalizeName));
        // The isolation starts a shell with a configuration home of its own. Only a command that changes or removes a selector
        // redirects the program; a relative one would follow the working directory.
        const redirected = selectors.some((name) => !present.has(name) && started(name) !== undefined)
          || Object.entries(projectedEnvironment).some(([name, value]) => {
            const normalized = normalizeName(name);
            const selector = selectors.includes(normalized);
            return (selector || homeSelectors.includes(normalized))
              && (value === undefined || value !== started(normalized) || (selector && !isAbsolute(value)));
          });
        if (redirected) decline("transfer configuration environment is unsupported", words[0]);
      }
      // State analysis checks cd semantics; builtin exit consumes status data after expansion and redirect checks.
      // External executables and functions named exit keep operand checks; infer no numeric result and keep conservative scanning.
      const sourceBuiltin = evidence && event.builtin && ["source", "."].includes(verb);
      const opaqueBuiltin = sourceBuiltin || evidence && event.builtin && ["eval", "alias", "unalias", "shopt"].includes(verb);
      if (sourceBuiltin) {
        const fileIndex = argv[1] === "--" ? 2 : 1;
        const file = argv[fileIndex];
        if (file !== undefined) checkPath(file, words[fileIndex]!.source.raw, projectedCwd, "read");
      }
      const dataOnly = opaqueBuiltin || SHELL_DATA_ONLY_COMMANDS.has(verb)
        || (offset === 0 && event.builtin
          && ["export", "readonly", "unset", "read", "cd", "exit", "break"].includes(verb));
      // Prove mixed data/program argv shape before consuming option values.
      if (verb === "sqlite3") assertProjectedOperandCardinality(argv, words);
      // Unknown values may be flags; prove option positions from literal/bound messages and keep substitutions checked.
      if (verb.toLowerCase() === "git") {
        const unknown = argv.findIndex((argument) => argument === undefined);
        if (unknown >= 0) {
          if (!evidence) decline("unresolved command operand", words[unknown]);
          unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: unresolved command operand", candidate: words[unknown]?.source.raw };
        }
      }
      const leaf = commandLeaf(node, effective);
      entersFolder = verb === "cd";
      const effect: PathEffect = slots.operandEffect ?? (verb === "cd" ? evidence ? "read" : "write" : isReadOnlyShellLeaf(leaf, {ignoreRedirects:true}) ? "read" : "write");
      if (!evidence && pathEffectIsConfined(effect, blockReadsOutsideWorkingDirectories)) {
        if (RECURSIVE_TRAVERSAL_COMMANDS.has(verb) && !(verb === "tar" && parseTarListing(knownArgv) && !projectedEnvironment.TAR_OPTIONS)) {
          throw new PathPolicyError({kind:"recursive-traversal",reason:buildRecursiveBlockMessage(head,verb),candidate:head});
        }
        const selected=recursiveTraversalFlag(verb, knownArgv);
        if(selected) throw new PathPolicyError({kind:"recursive-traversal",reason:buildRecursiveBlockMessage(head,verb,selected),candidate:selected});
      }
      const projectedSlots = offset === 0 && event.testExpression ? {
        ...slots,
        nonPathIndices: new Set([...slots.nonPathIndices, ...event.testExpression.dataIndices]),
      } : slots;
      if(projectedSlots.dynamicExecution) decline(projectedSlots.dynamicExecution);
      if (projectedSlots.unreadProgram && ![...projectedSlots.programIndices ?? []].some((index) => argv[index] === undefined)) {
        if (!evidence) decline(projectedSlots.unreadProgram);
        onUnknownWrite?.(projectedSlots.unreadProgram);
      }
      const unknowns = argv.flatMap((argument, index) => argument === undefined && !dataOnly
        && !(["curl", "wget"].includes(verb) && isQuotedRemoteUrl(words[index]!))
        && !isTransferData(words[index], projectedSlots.transferValues?.get(index))
        && (verb === "curl" || projectedSlots.programIndices?.has(index) || !projectedSlots.nonPathIndices.has(index) || projectedSlots.extraCandidates.some((path) => path.index === index)) ? [index] : []);
      if (targetProof && words.some((word, index) => argv[index] === undefined && (isTransferData(word, projectedSlots.transferValues?.get(index))
        || ["curl", "wget"].includes(verb) && isQuotedRemoteUrl(word) && word.parts.some((part) => part.kind === "substitution")))) targetProof.composedTransfer = true;
      if (targetProof && ["curl", "wget"].includes(verb) && (argv.includes(undefined) || event.original.words.some((word) => staticShellWord(word) === undefined))) targetProof.unreadTransfer = true;
      for (const unknown of unknowns) {
        if (isUnknownWriteTarget(verb, unknown, argv, knownArgv, projectedSlots, words[unknown])) onUnknownWrite?.(`${POSSIBLY_PROTECTED_WRITE}${words[unknown]?.source.raw ?? UNNAMED_OPERAND}`);
        else if (evidence && words[unknown]?.source.raw.startsWith("~/")) {
          for (const candidate of expandShellTildePaths(words[unknown]!.source.raw)) checkPath(candidate, words[unknown]!.source.raw, projectedCwd, "read");
        }
        // A file pattern left unread may find a key, so it is no everyday git work.
        const pattern = words[unknown]?.parts.some((part) => part.kind === "pattern") === true;
        if (targetProof && pattern) targetProof.unresolvedFile = true;
        if (!evidence) decline(pattern
          ? `unresolved command operand ${words[unknown]?.source.raw}: a file pattern may stand only in the last part of a written path. Name the files, or list them first with find and -name` : "unresolved command operand", words[unknown]);
        unresolvedEvidence ??= { kind: "dynamic-path", reason: "Shell path policy: unresolved command operand", candidate: words[unknown]?.source.raw };
      }
      // Removing, moving or overwriting by a pattern asks a person in every mode, as an unknown target does.
      if (evidence) for (const index of patterns.keys()) {
        if (isUnknownWriteTarget(verb, index, view.argv, view.knownArgv, projectedSlots, words[index])) onUnknownWrite?.(`${POSSIBLY_PROTECTED_WRITE}${words[index]?.source.raw}`);
      }
      if (evidence) {
        for (let index = 1; index < argv.length; index++) {
          if (argv[index] === undefined || !isUnknownWriteTarget(verb, index, argv, knownArgv, projectedSlots, words[index])) continue;
          const originalWord = event.original.words.find((word) => word.source === words[index]?.source);
          // `X='mkdir a'; $X`: the variable that names the program gives these words with it, and each is judged as written out.
          if (originalWord && originalWord.source !== words[0]?.source && originalWord.parts.some((part) => part.kind !== "literal" && !(part.kind === "pattern" && patterns.has(index)))
            && !hostBoundPathWord(originalWord, facts.environment, projectedEnvironment)) {
            reportUnboundWrite(originalWord.source.raw);
          }
        }
      }
      // Executable paths inherit the command's proven effect; readable bytes alone cannot prove read-only execution.
      if (!facts.guestPosixPaths && argv[0] === hostExecutable() && isWindowsWorkbookScript(argv[1])) {
        throw new PathPolicyError({ kind: "dynamic-path", reason: WINDOWS_WORKBOOK_LITERAL_REQUIRED });
      }
      const hostScriptReads = facts.guestPosixPaths ? [] : hostScriptInvocationReadPaths(argv, projectedEnvironment);
      const beforeHeads = evidence?.length ?? 0;
      for (const executable of executableHeads) {
        checkPath(executable.value, executable.word.source.raw, executable.cwd,
          evidence || nativeRoles !== undefined || hostScriptReads.includes(executable.value) ? "read" : effect);
      }
      for (const head of evidence?.slice(beforeHeads) ?? []) head.startsProgram = true;
      if (nativeRoles?.directoryListing) checkPath(cwd, cwd, cwd, "read", false, "directory");
      for (const wrapperPath of wrapperPaths) {
        checkPath(wrapperPath.value, wrapperPath.word.source.raw, wrapperPath.cwd, "read");
      }
      for (const wrapperCwd of wrapperCwds) {
        checkPath(wrapperCwd.value, wrapperCwd.word.source.raw, wrapperCwd.cwd, "write", false, "directory");
      }
      if(!dataOnly && implicitGitCommand !== "config" && implicitGitCommand !== "remote"){
        const gitRevisions = !evidence && process.platform === "win32" && head === "git" && projectedCwd !== null
          && event.original.words.every(word => staticShellWord(word) !== undefined)
          && words.every((word, index) => staticShellWord(word) === argv[index] && argv[index] !== undefined)
          ? gitRevisionOperandIndices(knownArgv) : undefined;
        let optionsEnded=false;
        const transfer = evidence ? transferOperands(argv, verb, command.includes("SIMPLE_BACKUP_SUFFIX") ? null : "~") : undefined;
        const operandTouches = new Map<number, PermissionPathEvidence[]>();
        const firstTouch = evidence?.length ?? 0;
        const noteTouches = (index: number, from: number): void => {
          if (evidence && (transfer || verb === "mv" || verb === "ln") && evidence.length > from) operandTouches.set(index, [...operandTouches.get(index) ?? [], ...evidence.slice(from)]);
        };
        // A git read enters each `-C` folder from the one before and finds its operands there, as after `cd`.
        const entersFolders = isGit && argv.includes("-C") && isProvenGitRead(["git", ...argv.slice(1)]) ? gitSubcommandIndex(argv) : 0;
        let operandCwd = projectedCwd;
        const filesFound = (pattern: FilePattern, index: number): string[] => protectedFilesFound(pattern, operandCwd, listings, effect === "write" && !["rm", "rmdir", "unlink", "mv"].includes(verb)
          && !(verb === "git" && ["add", "rm", "mv", "checkout", "restore"].includes(gitSubcommand(argv) ?? ""))
          && (verb !== "cp" || index === knownArgv.length - 1 || knownArgv.some((value) => /^-[^-]*t|^--target/u.test(value))));
        // A word that only the program expands stays the argument it is, beside the protected files it finds. Git leaves its own folder out.
        const filesProgramFinds = (path: string, index: number): string[] => {
          if (!evidence || !facts.programsExpandPatterns) return [];
          const pattern = wildcardFilePattern(path);
          if (pattern) return filesFound(pattern, index).filter((file) => verb !== "git" || file !== `${pattern.folder}.git`);
          // A pattern of folders still writes the file's name out, and Windows drops spaces and dots behind a name.
          const name = /[*?[].*[\\/]/u.test(path) ? path.replace(/^.*[\\/]/u, "") : path.replace(/(?<=[^\\/. ])[ .]+$/u, "");
          return name === path ? [] : [name];
        };
        for(let index=1;index<knownArgv.length;index++){
          const argument=knownArgv[index]!;
          if (evidence && argv[index] === undefined) continue;
          if(projectedSlots.nonPathIndices.has(index))continue;
          // On Windows the address of another computer would read as a file stream. A program that reads or writes files keeps it as a path.
          if (!evidence && process.platform === "win32"
            && ((verb === "git" || effect === "write" && !["cp", "install", "rsync"].includes(verb))
              && (isNetworkUrlOperand(argument) || isGitSshRepository(argv, index))
              || isNonPathColonOperand(argv, index))
            && !isUnknownWriteTarget(verb, index, argv, knownArgv, projectedSlots, words[index])) continue;
          // A URL in an opaque command is data; a proven output slot still names a filesystem target.
          if (evidence && !["curl", "wget"].includes(verb) && /^[a-z][a-z0-9+.-]*:\/\//iu.test(argument)
            && !isUnknownWriteTarget(verb, index, argv, knownArgv, projectedSlots, words[index])) continue;
          if(!optionsEnded && argument === "--"){optionsEnded=true;continue;}
          // Every word is accounted for: what is neither source nor target is an option or its value.
          if (transfer && index !== transfer.target && !transfer.sources.includes(index)) continue;
          if(offset === 0 && event.testExpression?.pathIndices.has(index)){
            checkPath(argument,words[index]!.source.raw,projectedCwd,effect);
            continue;
          }
          const found = patterns.get(index);
          const searchesText = verb === "git" && isGitSearchText(argv, index);
          const names = found ? filesFound(found, index) : searchesText ? [] : operandPaths(argument, !optionsEnded, verb).flatMap((path) => filesProgramFinds(path, index));
          for(const path of [argument, ...names].flatMap((name) => operandPaths(name, !optionsEnded, verb))) {
            const copySource = evidence && verb === "cp" && (transfer ? transfer.sources.includes(index) : index < knownArgv.length - 1
              || knownArgv.some((value) => value === "-t" || value.startsWith("--target-directory") || /^-[^-]*t/.test(value)));
            const inputFile = evidence && verb === "dd" && argument.startsWith("if=");
            const operandEffect = evidence ? isUnknownWriteTarget(verb, index, argv, knownArgv, projectedSlots, words[index]) ? "write" : "read" : effect;
            const target = isGit && isGitOutputOperand(argv, index) ? gitOutputPath(argv, path) : path;
            const from = evidence?.length ?? 0;
            checkPath(target ?? path, words[index]!.source.raw, target === undefined ? null : operandCwd,
              copySource || inputFile || (index === 1 && hostScriptReads.includes(path)) ? "read" : operandEffect,
              ["rm", "rmdir", "unlink"].includes(verb),
              path === argument && gitRevisions?.has(index) ? "git-revision" : undefined);
            noteTouches(index, from);
          }
          if (index < entersFolders && argv[index - 1] === "-C" && operandCwd !== null) {
            try { operandCwd = facts.guestPosixPaths ? resolveGuestShellPath(argument, operandCwd) : resolveShellFilesystemPath(argument, operandCwd, { dialect: "bash" }); }
            catch { operandCwd = null; }
          }
        }
        let foundDeletes: ReturnType<typeof findDeletes>;
        for(const path of projectedSlots.extraCandidates){
          if (evidence && argv[path.index] === undefined) continue;
          const from = evidence?.length ?? 0;
          if (evidence && path.deleteIntent && verb === "find") {
            foundDeletes ??= findDeletes(knownArgv.slice(1), projectedCwd);
            if (foundDeletes?.reach.deletions.length === 0) continue;
            const reached = foundDeletes?.reached(path.value, foundDeletes.reach.deletions);
            // With tests that leave the protected files out, files in the project folder go and not the folder, as with `rm a.txt`.
            const keepsFolder = reached?.length === 0 && foundDeletes?.isProject(path.value) === true;
            const files = keepsFolder ? [`${path.value.replace(/\/+$/u, "")}/x`] : reached?.filter((file) => file !== path.value) ?? [];
            checkPath(path.value, words[path.index]?.source.raw ?? path.value, projectedCwd, "write", !keepsFolder);
            for (const file of files) checkPath(file, file, projectedCwd, "write", true);
            continue;
          }
          for (const value of [path.value, ...filesProgramFinds(path.value, path.index)]) checkPath(value,words[path.index]!.source.raw,projectedCwd,evidence ? path.effect ?? (isUnknownWriteTarget(verb, path.index, argv, knownArgv, projectedSlots, words[path.index]) ? "write" : "read") : path.refuseAfterCheck ? path.effect ?? effect : effect, path.deleteIntent === true);
          noteTouches(path.index, from);
          // File-backed options are reads, but can redirect output at runtime.
          if(path.refuseAfterCheck)ambiguousTransferPath();
        }
        // On macOS `-S` of `cp` and `install` takes no value, so the word behind it is a file. It counts on every system when it names a secret file: a suffix does not look like one.
        if (evidence && (verb === "cp" || verb === "install")) {
          const separator = argv.indexOf("--");
          for (const [index, word] of argv.entries()) {
            if (word === undefined || !/^-[^-]*S$/u.test(argv[index - 1] ?? "") || separator >= 0 && index > separator) continue;
            const from = evidence.length;
            checkPath(word, words[index]?.source.raw ?? word, projectedCwd, "read");
            evidence.push(...evidence.splice(from).filter(namesSecret));
          }
        }
        if (evidence && evidenceForPath && operandTouches.size > 0) {
          // A move or link gives its sources another name. With words that cannot be told apart, each may be a source.
          const sources = [...operandTouches].filter(([index]) => transfer === undefined || transfer.sources.includes(index)).flatMap(([, touches]) => touches);
          const targets = operandTouches.get(transfer?.target ?? -1) ?? [];
          const facts = { evidenceFor: evidenceForPath, folder: transfer?.folder ?? "look", before: evidence.slice(0, firstTouch) };
          // The source of a copy is a read as it is.
          if (verb !== "cp") {
            for (const source of sources) source.renamed = true;
            keepSecretNames(sources, targets, facts);
          }
          evidence.push(...renamedByBackup(sources, targets, transfer?.backupSuffixes ?? [], facts));
        }
      }
      if (!nativeRoles?.directoryListing && !argumentView?.literalBodiesAlreadyInspected) inspectEmbeddedShellPrograms(event,outerSlots);
    }}, literalBudget.work, prepared);
    return firstPendingViolation() ?? unresolvedEvidence;
  }catch(error){
    if (targetProof) targetProof.gitWorkOnly = false;
    const earlier = firstPendingViolation();
    if(earlier)return earlier;
    if(error instanceof PathPolicyError)return error.violation;
    if(error instanceof ShellExecutionError)return {kind:isShellExecutionAnalysisLimit(error.message) ? "analysis-limit" : "dynamic-path",reason:"Shell path policy: "+error.message,...(error.operand?{candidate:error.operand}:{})};
    throw error;
  }
}

export const openWritesOf = (found: { unknownProtectedWrite?: string; openWrites?: readonly string[] }): readonly string[] =>
  found.openWrites ?? (found.unknownProtectedWrite ? [found.unknownProtectedWrite] : []);

/** Collect parsed operands, retaining repeated spellings and their individual effects.
 * A non-null unproven result means paths may be partial; route that uncertainty through the pipeline. */
export function inspectPosixShellPermissionPaths(command: string, cwd: string, facts: ShellExecutionFacts = { dialect: "bash", environment: {} }, prepared?: PreparedShellAnalysis, literalBudget: LiteralBodyBudget = { work: newAnalysisWork(), depth: 0 }, inspectPowerShellBody?: PowerShellPathInspector, argumentView?: { rootAlreadyParsed: true; literalBodiesAlreadyInspected: boolean }, observeDirectory?: typeof observeWindowsShellDirectories): {
  paths: readonly PermissionPathEvidence[];
  unproven: ShellPathPolicyViolation | null;
  unknownProtectedWrite?: string;
  /** Everything the line leaves open about its writes, also what alone asks for nothing: the folder of a repository it creates. */
  openWrites?: readonly string[];
  resolvedWriteTargetsOnly?: true;
  /** Control folders of the repositories it creates where the check found none before. */
  newRepositories?: readonly string[];
  /** Folders it clones into, in every mode. */
  clonedInto?: readonly string[];
  /** A stage runs git init or git clone. */
  createsRepository?: true;
  /** A command deletes the root of a drive, or everything in it. */
  deletesDriveRoot?: true;
  /** Nothing but everyday git work and the creation of repositories, by the rules of Allow mode. */
  gitWorkOnly?: true;
  projectGitRead?: true;
  /** That read gets other variables than the shell was started with. */
  otherGitVariables?: true;
  /** A file it names has no place that can be resolved, so a git read of it is not proven. */
  unresolvedFile?: true;
  /** It names an absolute path that is no folder of this computer, so it lies outside every project. */
  /** curl or wget sends text that a variable or a substitution adds to. */
  composedTransfer?: true;
  /** A word of curl or wget holds something that the text does not show. */
  unreadTransfer?: true;
  unmappedFile?: true;
} {
  prepared ??= { command, analysis: analyzeShell(command, "bash", { totalTokens: MAX_SHELL_ANALYSIS_TOKENS }) };
  if (!spendAnalysisWork(literalBudget.work, NESTED_READING_WORK) || literalBudget.depth >= 16) return { paths: [], unproven: { kind: "analysis-limit", reason: "Shell analysis total token limit exceeded" } };
  const paths: PermissionPathEvidence[] = [];
  let unknownProtectedWrite: string | undefined;
  const targetProof: ShellWriteTargetProof = { openWrites: new Set(), dynamicWords: new Set(), boundTargets: new Set(), commands: 0, simpleDataCommand: true, gitWorkOnly: true };
  const unproven = findShellPathPolicyViolation(command, cwd, cwd, [], false, facts, paths, (reason) => { unknownProtectedWrite ??= reason; targetProof.openWrites.add(reason); }, targetProof, prepared, literalBudget, inspectPowerShellBody, argumentView, observeDirectory);
  // Naming the folder of a new repository through a variable of the same command is part of creating it; any other such write keeps the floor.
  if (!targetProof.createsRepository) unknownProtectedWrite ??= targetProof.unboundWrite;
  const resolvedWriteTargetsOnly = unproven === null && !unknownProtectedWrite && targetProof.commands > 0 && targetProof.simpleDataCommand
    && targetProof.dynamicWords.size > 0 && [...targetProof.dynamicWords].every((word) => targetProof.boundTargets.has(word));
  return { paths, unproven, ...(unknownProtectedWrite ? { unknownProtectedWrite } : {}), ...(targetProof.openWrites.size > (unknownProtectedWrite ? 1 : 0) ? { openWrites: [...targetProof.openWrites] } : {}), ...(resolvedWriteTargetsOnly ? { resolvedWriteTargetsOnly: true as const } : {}),
    ...(targetProof.newRepositories?.size ? { newRepositories: [...targetProof.newRepositories] } : {}),
    ...(targetProof.clonedInto?.size ? { clonedInto: [...targetProof.clonedInto] } : {}),
    ...(targetProof.createsRepository ? { createsRepository: true as const } : {}),
    ...(targetProof.deletesDriveRoot ? { deletesDriveRoot: true as const } : {}),
    ...(targetProof.unresolvedFile ? { unresolvedFile: true as const } : {}),
    ...(targetProof.unmappedFile ? { unmappedFile: true as const } : {}),
    ...(targetProof.composedTransfer ? { composedTransfer: true as const } : {}),
    ...(targetProof.unreadTransfer ? { unreadTransfer: true as const } : {}),
    ...(targetProof.gitWorkOnly && !targetProof.otherGitVariables && !targetProof.unresolvedFile && targetProof.commands > 0 && !unknownProtectedWrite ? { gitWorkOnly: true as const } : {}),
    ...(targetProof.projectGitRead ? { projectGitRead: true as const } : {}), ...(targetProof.otherGitVariables ? { otherGitVariables: true as const } : {}) };
}

function operandPaths(value: string, option: boolean, verb: string): string[] {
  if (["curl", "wget"].includes(verb) && /^file:/i.test(value)) {
    // This protocol is unsupported by wget and grants no local file authority.
    if (verb === "wget") return [];
    // Preserve link and parent components; URL normalization would erase them before filesystem inspection.
    const match = /^file:(?:\/\/([^/]*))?(.*)$/i.exec(value);
    if (!match || (match[1] && match[1].toLowerCase() !== "localhost") || /[?#\0\r\n]/.test(value)) ambiguousTransferPath();
    let path: string;
    try { path = decodeURIComponent(match[2]!); } catch { return ambiguousTransferPath(); }
    if (!path || /[\0\r\n]/.test(path) || path.includes("\\")) ambiguousTransferPath();
    if (process.platform === "win32" && /^\/[a-z]:\//i.test(path)) path = path.slice(1);
    return [path];
  }
  if (["curl", "wget"].includes(verb) && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return [];
  }
  if (value === "-" && ["cat", "sed", "awk", "head", "tail", "sort", "diff", "tee"].includes(verb)) return [];
  // star spells its output directory C=dir.
  if (/^C=/u.test(value) && archiveProgram(verb) === "tar") return [value.slice(2)];
  // 7-Zip's -o{dir} and unzip's -d{exdir} own the rest of their word; other glued options keep every possible suffix.
  if (option && (archiveProgram(verb) === "7z" && /^-o./iu.test(value) || archiveProgram(verb) === "unzip" && /^-d./u.test(value))) return [value.slice(2)];
  let paths = [value];
  if (option && value.startsWith("-") && value.length > 1) {
    const equals = value.indexOf("=");
    if (value.startsWith("--") && equals > 0) return [value.slice(equals + 1)];
    // For unknown arity, check every possible nonempty value suffix through path policy without granting data exemptions.
    // Never split values already owned by a known option contract.
    return value.startsWith("--") ? [] : Array.from({ length: value.length - 2 }, (_, index) => value.slice(index + 2));
  }
  if (["awk", "gawk", "mawk", "nawk"].includes(verb)) {
    return paths.map((path) => {
      const equals = path.indexOf("=");
      return equals > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(path.slice(0, equals)) ? path.slice(equals + 1) : path;
    });
  }
  if (verb === "dd" && (value.startsWith("if=") || value.startsWith("of="))) return [value.slice(3)];
  return paths;
}

function isQuotedRemoteUrl(word: ShellWord): boolean {
  const first = word.parts[0];
  return first?.kind === "literal" && /^https?:\/\//i.test(first.value)
    && word.parts.every((part) => part.kind === "literal" || (part.kind === "parameter" && part.quoted) || (part.kind === "substitution" && part.quoted && !part.process));
}
export function validateShellCommandPathPolicy(
  command: string, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean, facts?: ShellExecutionFacts,
): string | null {
  return findShellPathPolicyViolation(command, cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, facts)?.reason ?? null;
}

/** Program roles and recursive admission are shared by structural and path checks. */
function isTransferData(word: ShellWord | undefined, value: { option: string; start: number } | undefined): boolean {
  if (word === undefined || value === undefined || !shellWordHasSingleField(word)) return false;
  const unknown = word.parts.findIndex((part) => part.kind !== "literal");
  const written = word.parts.slice(0, unknown).map((part) => part.kind === "literal" ? part.value : "").join("");
  return startsAsTransferData(value.option, written.slice(value.start));
}

export function inspectEmbeddedShellPrograms(event: ShellCommandEvent, suppliedSlots?: OperandSlotClassification): void {
  const view = projectCommandPolicyView(event, suppliedSlots);
  if (view.unsupported) decline(view.unsupported.reason, view.unsupported.word);
  const nestedContext = {
    cwd: view.cwd,
    environment: view.environment,
    unsetVariables: view.unsetVariables,
  };
  const inspectProgramView = (
    argv: readonly (string | undefined)[],
    words: readonly ShellWord[],
    slots: OperandSlotClassification,
  ): void => {
    if (slots.dynamicExecution) decline(slots.dynamicExecution);
    const unknownProgram = argv.findIndex((argument, index) =>
      argument === undefined && slots.programIndices?.has(index) && !isTransferData(words[index], slots.transferValues?.get(index)));
    if (unknownProgram >= 0) decline("unresolved embedded program", words[unknownProgram]);
    // Leave unresolved non-program operands to the path gate without guessing arity or roles.
    if (argv.some((argument) => argument === undefined)) {
      if (stripCommandPath(argv[0]!) === "sqlite3") assertProjectedOperandCardinality(argv, words);
      return;
    }
    assertProjectedOperandCardinality(argv, words);
    const knownArgv = argv as readonly string[];

    const verb = stripCommandPath(knownArgv[0]!);
    const shellOptions = NON_PATH_OPERAND_SPECS.get(verb)?.nestedCommandOptions;
    // Native executable aliases retain the grammar already selected by the path policy.
    const literalArgv = process.platform === "win32" && shellOptions ? [verb, ...knownArgv.slice(1)] : knownArgv;
    const inputProgram = event.inputRedirect?.data ? staticShellWord(event.inputRedirect.data) : undefined;
    if (shellOptions && event.inputRedirect?.data && inputProgram === undefined
      && literalShellBodies(literalArgv, event.dialect, words.map(word => word.source.raw), "").length > 0) decline("unresolved shell input program", event.inputRedirect.data);
    const bodies = literalShellBodies(literalArgv, event.dialect, words.map(word => word.source.raw), inputProgram);
    for (const body of bodies) {
      // The cmd reading beside a Bash one adds path evidence only.
      if (body.dialect === "powershell" && bodies.length > 1) continue;
      if (body.dialect === "powershell") decline("nested shell dialect is not supported", words[0]);
      event.inspectNested(body.text, body.dialect, nestedContext, words[body.index]?.source);
    }
    if (!shellOptions) return;
    const carriesCommand = bodies.length > 0;
    if (!carriesCommand && event.fromPipe) decline("unresolved shell program from a pipe", words[0]);
  };

  inspectProgramView(view.argv, view.words, view.slots);
}
