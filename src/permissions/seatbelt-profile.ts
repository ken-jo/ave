import type { LockedFolders } from "./closed-file-folders.js";
import { ENV_TEMPLATE_NAMES } from "./sensitive-paths.js";
import { KEY_FILE_NAMES, type ClosedSecretFiles } from "./unattended-secret-files.js";
import { TEST_FOLDER_NAMES } from "../shared/test-folder-names.js";
import { denyCovers, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";
import type { ClosedGitContainer } from "./sandbox-write-policy.js";
import type { EnclosingRepositoryGrant } from "./enclosing-repository-discovery.js";
import { posix } from "node:path";
import { escapeSeatbeltRegex, GIT_METADATA_RULES, inspectMacWriteRootNamedLinks, MAX_SEATBELT_STRING_BYTES, macWriteRootLinkedNameRules, macWriteRootNameRules, seatbeltQuotedString, seatbeltRegexArgument } from "./macos-sandbox-wrap.js";
import { atOrUnder, canonicalPath, pathCoverage, rankPosixContainerRows, type PosixFilesystemGrants, type PosixPolicyLookups } from "./mxc-posix.js";
import { isPolicyFloorRow, isPolicyGrantRow, type PolicyFloorRow, type PolicyModel } from "./policy-model.js";

interface SuffixLookups {
  readonly home: string;
  readonly foldsCase: boolean;
  canonical(path: string): string;
}

const PATTERN_SPELLING = /[*?[\]{}]/u;
const UNREPRESENTABLE_PATH = /[\0\p{Cs}]/u;

class SeatbeltDenyError extends Error {
  constructor(readonly code: "unknown-row" | "pattern-row" | "pattern-undecidable" | "relative-row"
    | "profile-control-character" | "profile-string-too-long" | "profile-reserved-name" | "proxy-invalid", detail: string) {
    super(detail);
    this.name = "SeatbeltDenyError";
  }
}

export function splitSeatbeltPolicyRows(model: PolicyModel): {
  literalModel: PolicyModel;
  patternRows: PolicyFloorRow[];
} {
  const literalRows: PolicyModel["rows"][number][] = [];
  const patternRows: PolicyFloorRow[] = [];
  for (const row of model.rows) {
    // The kind is checked before anything reads the row: past this boundary a row that is not a floor is a grant.
    if (!isPolicyFloorRow(row) && !isPolicyGrantRow(row)) {
      throw new SeatbeltDenyError("unknown-row", `Container row has an unknown reason: ${String((row as { reason: unknown }).reason)}`);
    }
    checkProfileString(row.path);
    const unanchored = !posix.isAbsolute(row.path) && row.path !== "~" && !row.path.startsWith("~/");
    if (row.literal || !(unanchored || PATTERN_SPELLING.test(row.path))) {
      literalRows.push(row);
    } else if (isPolicyFloorRow(row)) {
      patternRows.push(row);
    } else {
      throw new SeatbeltDenyError("pattern-row", `Container grant is a pattern: ${row.path}`);
    }
  }
  return { literalModel: { ...model, rows: literalRows }, patternRows };
}

export function rankSeatbeltPolicy(model: PolicyModel, lookups: PosixPolicyLookups): PosixFilesystemGrants {
  const { literalModel } = splitSeatbeltPolicyRows(model);
  return rankPosixContainerRows(literalModel, "seatbelt", lookups, inspectMacWriteRootNamedLinks);
}

function undecidable(pattern: string): never {
  throw new SeatbeltDenyError("pattern-undecidable", `Cannot determine what container deny pattern covers: ${pattern}`);
}

function globBody(pattern: string, trustedClasses: boolean): string {
  let output = "";
  const tokens = /\*+\/?|\?|\[[^\]]*\]|\[|\]|[^*?[\]]+/gu;
  for (const [token] of pattern.matchAll(tokens)) {
    if (token.startsWith("*")) {
      const slash = token.endsWith("/");
      const count = token.length - Number(slash);
      if (!slash) output += count === 1 ? "[^/]*" : ".*";
      else if (count === 1) output += "[^/]*/";
      else if (count === 2) output += "(.*/)?";
      else output += count === 3 ? "[^/]*(.*/)?" : ".*";
    } else if (token === "?") {
      output += "[^/]";
    } else if (token.startsWith("[") || token === "]") {
      // Only host-generated ASCII case pairs have a known interpretation here.
      if (!trustedClasses || !/^\[[a-z][A-Z]\]$/u.test(token) || token[1]?.toUpperCase() !== token[2]) {
        undecidable(pattern);
      }
      output += token;
    } else {
      output += escapeSeatbeltRegex(token);
    }
  }
  return output;
}

function denyGlobParts(pattern: string, trustedClasses: boolean, lookups?: SuffixLookups): [prefix: string, body: string, suffix: string] {
  if (pattern === "" || UNREPRESENTABLE_PATH.test(pattern)) undecidable(pattern);
  const glob = pattern.replace(/(?:\/\*\*)+$/u, "") || "/";
  if (glob === "/") return ["^/", ".*", "$"];
  if (glob === "~" && lookups !== undefined) return [`^${escapeSeatbeltRegex(lookups.canonical(lookups.home))}`, "", "(/.*)?$"];
  // Resolve the literal directory prefix without interpreting metacharacters in its canonical spelling.
  const firstPattern = glob.search(PATTERN_SPELLING);
  const staticEnd = glob.lastIndexOf("/", firstPattern === -1 ? glob.length : firstPattern);
  const absolute = posix.isAbsolute(glob) || glob.startsWith("~/");
  if (lookups === undefined) return ["^", globBody(glob, trustedClasses), "(/.*)?$"];
  if (!absolute) return ["^/(.*/)?", globBody(glob.replace(/^\*\*\//u, ""), trustedClasses), "(/.*)?$"];
  const prefix = glob.slice(0, staticEnd + 1);
  const canonicalPrefix = lookups.canonical(prefix.startsWith("~/") ? lookups.home + prefix.slice(1) : prefix);
  if (UNREPRESENTABLE_PATH.test(canonicalPrefix) || !posix.isAbsolute(canonicalPrefix)) undecidable(pattern);
  const tail = glob.slice(staticEnd + 1);
  return [`^${escapeSeatbeltRegex(canonicalPrefix.replace(/\/+$/u, ""))}/`, globBody(tail, trustedClasses), "(/.*)?$"];
}

function seatbeltDenyGlob(pattern: string, trustedClasses: boolean): string {
  return denyGlobParts(pattern, trustedClasses).join("");
}

function groupedRegexFilters(prefix: string, bodies: ReadonlySet<string>, suffix: string): string[] {
  const filters: string[] = [];
  let alternatives: string[] = [];
  const flush = () => {
    if (alternatives.length === 1) filters.push(regexFilter(prefix + alternatives[0] + suffix));
    if (alternatives.length > 1) filters.push(regexFilter(`${prefix}(${alternatives.join("|")})${suffix}`));
    alternatives = [];
  };
  for (const body of bodies) {
    const combined = `${prefix}(${[...alternatives, body].join("|")})${suffix}`;
    if (alternatives.length > 0 && regexArgumentBytes(combined) > MAX_SEATBELT_STRING_BYTES) flush();
    alternatives.push(body);
  }
  flush();
  return filters;
}

function regexArgumentBytes(regex: string): number {
  const argument = seatbeltRegexArgument(regex);
  return Buffer.byteLength(argument) - (argument.startsWith("#") ? 3 : 2);
}

function regexFilter(regex: string): string {
  if (regexArgumentBytes(regex) > MAX_SEATBELT_STRING_BYTES) undecidable(regex);
  return `(regex ${seatbeltRegexArgument(regex)})`;
}

const SHELL_BASELINE = `(version 1)
(deny default)
(allow process-fork)
(allow process-exec)
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow mach-lookup
    (global-name "com.apple.system.notification_center")
    (global-name "com.apple.system.logger")
    (global-name "com.apple.distributed_notifications@Uv3")
    (global-name "com.apple.CoreServices.coreservicesd")
    (global-name "com.apple.FSEvents"))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read*
    (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/sbin")
    (subpath "/usr/lib") (subpath "/usr/libexec") (subpath "/usr/share") (subpath "/System")
    (subpath "/Library") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")
    (subpath "/private/var/select") (subpath "/private/etc"))
(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* (subpath "/dev/fd"))`;

// Each operation a rule names is compiled again with all of its paths, at every start. The wildcard holds create and unlink
// unless a rule allows them by name, and only the absent `.git` folders of `buildSeatbeltShellProfile` do, above every rule.
const FILE_WRITE_DENY = "file-write*";
const FILE_READ_DENY = "file-read* file-read-metadata";
// A path filter on a network operation matches Unix sockets alone, and those are open only beneath a socket root.
const SOCKET_DENY = "network-bind network-outbound";
const MOVE_DENY = "file-write-unlink file-write-create";
// The SDK's run-cleanup names, and Ave's holder labels: only their own builders write rules for them.
const RESERVED_PROFILE_TEXT = ["com.microsoft.mxc.run.", "dev.ave.holder."] as const;
/** Every holder label starts with this; `holder-label-sweep.ts` builds the labels under it. */
export const HOLDER_LABEL_PREFIX = "dev.ave.holder.";
const HOLDER_LABEL = /^dev\.ave\.holder\.[a-z0-9.]{1,96}$/u;
/**
 * A shell or holder profile (a holder's label included) larger than this is refused before anything is spawned. The
 * kernel's compile time grows with profile size, faster than linearly for the write-root rules (probe V-P1, this Mac:
 * 290 KB of rows for 380 write roots 1.2 s; synthetic 256 KiB 5-10 s, 512 KiB about 20 s), and longer profiles are
 * refused by the kernel outright, so a larger bound would turn an oversized policy into a stalled or unnamed failure.
 * Real holder profiles measured 25-32 KB on a real account.
 */
const SEATBELT_PROFILE_MAX_BYTES = 128 * 1024;

/** Whether a container launch was refused because its policy renders past the profile bound: the shell names that
 * cause to the user, since narrowing the granted folders is the remedy. */
export function isSeatbeltProfileTooLarge(error: unknown): boolean {
  return error instanceof SeatbeltDenyError && error.code === "profile-string-too-long";
}

function assertSeatbeltProfileSize(profile: string, what: string): string {
  if (Buffer.byteLength(profile) > SEATBELT_PROFILE_MAX_BYTES) {
    throw new SeatbeltDenyError("profile-string-too-long", `${what} profile exceeds the size limit`);
  }
  return profile;
}

function checkProfileString(value: string): void {
  if (UNREPRESENTABLE_PATH.test(value)) {
    throw new SeatbeltDenyError("profile-control-character", "Container profile string cannot be represented");
  }
  if (Buffer.byteLength(seatbeltQuotedString(value)) - 2 > MAX_SEATBELT_STRING_BYTES) {
    throw new SeatbeltDenyError("profile-string-too-long", `Container profile string exceeds the limit: ${value}`);
  }
  if (RESERVED_PROFILE_TEXT.some(reserved => value.includes(reserved))) {
    throw new SeatbeltDenyError("profile-reserved-name", `Container profile string uses a reserved name: ${value}`);
  }
}

function pathFilter(operation: "literal" | "subpath", path: string): string {
  checkProfileString(path);
  if (!posix.isAbsolute(path)) throw new SeatbeltDenyError("relative-row", `Invalid container profile path: ${path}`);
  return `(${operation} ${seatbeltQuotedString(path)})`;
}

const PLAIN_PATH = /^\/[\x20-\x7e]*$/u;
const MIN_GROUPED_NAMES = 3;

/**
 * Filters for many paths, with the names of one folder in one regular expression. It decides every path as a filter for
 * each name does, case included (`mxc-macos-boundary.native.test.ts`), and compiles several times faster, which every
 * start waits for. Where a volume does not fold case, and for a name outside ASCII, each path keeps its own filter.
 */
function manyPathFilters(operation: "literal" | "subpath", paths: readonly string[], foldsCase: boolean): string[] {
  const names = new Map<string, Set<string>>();
  const folderOf = (path: string) => foldsCase && path !== "/" && PLAIN_PATH.test(path) ? posix.dirname(path) : undefined;
  const unique = [...new Set(paths)].map(path => ({ path, folder: folderOf(path), filter: pathFilter(operation, path) }));
  for (const { path, folder } of unique) {
    if (folder !== undefined) names.set(folder, (names.get(folder) ?? new Set()).add(escapeSeatbeltRegex(posix.basename(path))));
  }
  const written = new Set<string>();
  return unique.flatMap(({ folder, filter }) => {
    const grouped = folder === undefined ? undefined : names.get(folder);
    if (folder === undefined || grouped === undefined || grouped.size < MIN_GROUPED_NAMES) return [filter];
    if (written.has(folder)) return [];
    written.add(folder);
    return groupedRegexFilters(`^${escapeSeatbeltRegex(folder === "/" ? "" : folder)}/`, grouped, operation === "subpath" ? "(/|$)" : "$");
  });
}

function addDeny(forms: string[], operations: string, filters: readonly string[]): void {
  if (filters.length > 0) forms.push(`(deny ${operations} ${[...new Set(filters)].join(" ")})`);
}

function patternBase(path: string, lookups: SuffixLookups): string | undefined {
  if (!posix.isAbsolute(path) && !path.startsWith("~/")) return undefined;
  const firstPattern = path.search(PATTERN_SPELLING);
  const prefix = path.slice(0, path.lastIndexOf("/", firstPattern === -1 ? path.length : firstPattern) + 1);
  return lookups.canonical(prefix.startsWith("~/") ? lookups.home + prefix.slice(1) : prefix);
}

function caseVariantFilter(path: string, root: string, subtree = true): string {
  const tail = path.slice(root.length).replace(/[a-z]|[^a-z]+/giu, part => /^[a-z]$/iu.test(part)
    ? `[${part.toLowerCase()}${part.toUpperCase()}]` : escapeSeatbeltRegex(part));
  return regexFilter(`^${escapeSeatbeltRegex(root)}${tail}${subtree ? "(/.*)?" : ""}$`);
}

/** The profile's one IP egress rule matches the proxy port on this host's local addresses. */
function seatbeltProxyEgressAllow(proxyPort: number): string {
  return `(allow network-outbound (remote ip "localhost:${proxyPort}"))`;
}

type SeatbeltForm = string | readonly SeatbeltForm[];

/** The profile's top-level forms, with string and regex literals kept whole; undefined if it does not parse. */
function parseSeatbeltForms(profile: string): readonly SeatbeltForm[] | undefined {
  const stack: SeatbeltForm[][] = [[]];
  for (let index = 0; index < profile.length;) {
    const character = profile[index] as string;
    if (/\s/u.test(character)) {
      index += 1;
    } else if (character === ";") {
      const end = profile.indexOf("\n", index);
      index = end === -1 ? profile.length : end + 1;
    } else if (character === "(") {
      stack.push([]);
      index += 1;
    } else if (character === ")") {
      const form = stack.pop();
      const parent = stack.at(-1);
      if (form === undefined || parent === undefined) return undefined;
      parent.push(form);
      index += 1;
    } else if (character === "\"" || profile.startsWith("#\"", index)) {
      let end = index + (character === "#" ? 2 : 1);
      while (end < profile.length && profile[end] !== "\"") end += profile[end] === "\\" ? 2 : 1;
      if (end >= profile.length) return undefined;
      (stack.at(-1) as SeatbeltForm[]).push(profile.slice(index, end + 1));
      index = end + 1;
    } else {
      const atom = /^[^\s()";]+/u.exec(profile.slice(index))?.[0];
      if (atom === undefined) return undefined;
      (stack.at(-1) as SeatbeltForm[]).push(atom);
      index += atom.length;
    }
  }
  return stack.length === 1 ? stack[0] : undefined;
}

const sameForm = (left: SeatbeltForm, right: SeatbeltForm): boolean => typeof left === "string" || typeof right === "string"
  ? left === right : left.length === right.length && left.every((item, index) => sameForm(item, right[index] as SeatbeltForm));

/**
 * Structural IPv6 evidence: the profile, as staged, denies by default and its only IP egress allow is exactly the rule
 * the builder emits for the proxy port. Judged on the parsed rules, not on lines: an allow that names any network
 * operation (or `default`) passes only with Unix-socket filters or that one proxy filter, and an allow with no filter
 * at all opens every address. The rule is compared with what `buildSeatbeltShellProfile` itself writes.
 */
/** True when a rule could hide below the top level: an `allow` or `import` inside another form. */
function hidesNestedRule(form: SeatbeltForm, depth: number): boolean {
  if (typeof form === "string") return false;
  if (depth > 0 && (form[0] === "allow" || form[0] === "import")) return true;
  return form.some(item => hidesNestedRule(item, depth + 1));
}

/** A Unix-socket filter exactly as the builder writes it: `(local|remote unix-socket (subpath|literal|regex <literal>))`. */
function isUnixSocketFilter(filter: SeatbeltForm): boolean {
  if (typeof filter === "string" || filter.length !== 3) return false;
  const [side, kind, path] = filter;
  return (side === "local" || side === "remote") && kind === "unix-socket" && typeof path !== "string" && path !== undefined
    && path.length === 2 && (path[0] === "subpath" || path[0] === "literal" || path[0] === "regex")
    && typeof path[1] === "string" && (path[1].startsWith("\"") || path[1].startsWith("#\""));
}

export function seatbeltProfileAllowsOnlyProxyIpEgress(profile: string, proxyPort: number): boolean {
  const forms = parseSeatbeltForms(profile);
  const proxyAllow = parseSeatbeltForms(seatbeltProxyEgressAllow(proxyPort))?.[0];
  if (forms === undefined || proxyAllow === undefined || typeof proxyAllow === "string") return false;
  // The check reads top-level rules only, so anything that could carry a rule elsewhere fails it.
  if (forms.some(form => typeof form === "string" || form[0] === "import" || hidesNestedRule(form, 0))) return false;
  if (!forms.some(form => sameForm(form, ["deny", "default"]))) return false;
  let proxyAllows = 0;
  for (const form of forms) {
    if (typeof form === "string" || form[0] !== "allow") continue;
    const operations = form.slice(1).filter((item): item is string => typeof item === "string");
    if (!operations.some(operation => operation === "default" || operation.startsWith("network"))) continue;
    if (sameForm(form, proxyAllow)) {
      proxyAllows += 1;
      continue;
    }
    const filters = form.slice(1).filter(item => typeof item !== "string");
    const unixSocketOnly = filters.length > 0 && filters.every(isUnixSocketFilter);
    if (!unixSocketOnly) return false;
  }
  return proxyAllows === 1;
}

interface SeatbeltProfileInput {
  readonly model: PolicyModel;
  readonly grants: PosixFilesystemGrants;
  readonly lookups: PosixPolicyLookups;
  readonly unixSocketRoots: readonly string[];
  readonly routingPins?: readonly string[];
  readonly closedGitContainers?: readonly ClosedGitContainer[];
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  /** The person's saved rules for files, and the folders of this run that no rule of theirs is about. */
  readonly fileDenies?: SavedFileDenyInput;
  /** Only with nobody there, with the run's own folders. */
  readonly closedSecrets?: { readonly files: ClosedSecretFiles; readonly own: readonly string[] };
}

export function buildSeatbeltShellProfile(input: SeatbeltProfileInput & {
  readonly proxyPort: number;
  readonly allowLocalPorts?: boolean;
  /** Absent `.git` folders this one command may create. */
  readonly newRepositories?: readonly string[];
}): string {
  let profile = buildSeatbeltProfile(input, input.proxyPort);
  if (input.allowLocalPorts) {
    profile += '(allow network-bind network-inbound (local ip "*:*"))\n';
  }
  // Last, so that it stands above the rules for every `.git`; create and unlink are named because those rules name them.
  for (const path of input.newRepositories ?? []) profile += `(allow file-write* file-write-create file-write-unlink (subpath ${seatbeltQuotedString(path)}))\n`;
  if (input.closedSecrets !== undefined) profile += closedSecretForms(input.closedSecrets.files, input.closedSecrets.own, input.lookups);
  if (input.fileDenies !== undefined) profile += savedFileDenyForms(input.fileDenies, input.lookups);
  return assertSeatbeltProfileSize(profile, "Container shell");
}

interface SavedFileDenyInput {
  readonly rules: readonly IsolatedFileDeny[];
  /** The run's own home and temporary folder. */
  readonly own: readonly string[];
  /** The folders above the files that a pattern closes now. */
  readonly locked: LockedFolders;
  /** Where a shell starts. */
  readonly shellFolder?: string;
}

/** What the baseline opens so that a program can start. A rule on one of these, or inside one, still closes it; only a rule on a folder above leaves it open. */
const SYSTEM_FOLDERS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/share", "/System", "/Library",
  "/private/var/db/timezone", "/private/var/db/dyld", "/private/var/select", "/private/etc"] as const;

/** A saved pattern read as the file tools read it: brackets and braces are part of a name. */
function savedPatternBody(pattern: string): string {
  return pattern.replace(/\*\*\/|\*\*|\*|\?|[^*?]+/gu, token => token === "**/" ? "(.*/)?" : token === "**" ? ".*" : token === "*" ? "[^/]*"
    // The filter reads bytes, so beside one ASCII character `?` takes a run of others: wider than the file tools, never narrower.
    : token === "?" ? "([^/]|[^ -~/]+)" : escapeSeatbeltRegex(token));
}

/** One name in both forms the disk may keep it in. macOS opens the same file by either. */
function storedNames(path: string): readonly string[] {
  return [...new Set([path.normalize("NFC"), path.normalize("NFD")])];
}

function savedFileDenyFilters(deny: IsolatedFileDeny): readonly string[] {
  return storedNames(deny.path).map(path => deny.pattern ? regexFilter(`^${savedPatternBody(path)}(/.*)?$`) : pathFilter("subpath", path));
}

/** Whether this system can hold a saved rule as written. */
export function seatbeltHoldsFileDeny(deny: IsolatedFileDeny): boolean {
  try { savedFileDenyFilters(deny); return true; }
  catch (error) {
    if (error instanceof SeatbeltDenyError) return false;
    throw error;
  }
}

/**
 * The person's saved rules, above every other rule of the profile. A closed file's name and size stay visible; a file closed for
 * reading cannot be changed or moved either, since under another name it would be open. The folders above a closed file cannot
 * be moved away, removed or replaced.
 */
function savedFileDenyForms({ rules, own, locked, shellFolder }: SavedFileDenyInput, lookups: PosixPolicyLookups): string {
  const kept = [...new Set(own.flatMap(path => [path, canonicalPath(path, true, lookups)])), "/dev"];
  // A program that starts reads the root folder. The shell of macOS keeps the text of a here-document in its working folder.
  const unheld = [pathFilter("literal", "/"), ...(shellFolder === undefined ? [] : storedNames(shellFolder).map(path => regexFilter(`^${escapeSeatbeltRegex(path)}/sh-thd-[0-9]+$`)))];
  const groups = new Map<string, { operations: string; open: readonly string[]; filters: Set<string> }>();
  const moves = new Set<string>();
  for (const deny of rules) {
    const covered = deny.access === "read" ? SYSTEM_FOLDERS.filter(folder => deny.path.toLowerCase() !== folder.toLowerCase() && denyCovers(deny, folder)) : [];
    const operations = `${deny.access === "read" ? "file-read* file-read-data " : ""}${FILE_WRITE_DENY} file-write-create file-write-unlink`;
    const open = [...kept, ...covered];
    const key = JSON.stringify([operations, open]);
    const group = groups.get(key) ?? { operations, open, filters: new Set<string>() };
    for (const filter of savedFileDenyFilters(deny)) group.filters.add(filter);
    groups.set(key, group);
    const wildcard = deny.path.search(/[*?]/u);
    for (let parent = posix.dirname(wildcard === -1 ? deny.path : `${deny.path.slice(0, wildcard)}x`); parent !== "/"; parent = posix.dirname(parent)) {
      for (const path of storedNames(parent)) moves.add(pathFilter("literal", path));
    }
  }
  const outside = (filters: ReadonlySet<string>, open: readonly string[]) => `(require-all (require-any ${[...filters].join(" ")}) ${
    [...open.map(path => pathFilter("subpath", path)), ...unheld].map(filter => `(require-not ${filter})`).join(" ")})`;
  const forms = [...groups.values()].map(({ operations, open, filters }) => `(deny ${operations} ${outside(filters, open)})\n`);
  if (moves.size > 0) forms.push(`(deny ${MOVE_DENY} ${outside(moves, kept)})\n`);
  return `${forms.join("")}${lockedFolderForms(locked, kept, lookups)}`;
}

/** Folders that keep their place, apart from the run's own. */
function lockedFolderForms({ folders, wholly }: LockedFolders, open: readonly string[], lookups: PosixPolicyLookups): string {
  const outside = (filters: readonly string[]) => `(require-any ${filters.join(" ")}) ${open.map(path => `(require-not ${pathFilter("subpath", path)})`).join(" ")}`;
  return (folders.length === 0 ? "" : `(deny ${MOVE_DENY} (require-all ${outside([...manyPathFilters("literal", folders.flatMap(storedNames), lookups.foldsCase)])}))\n`)
    + (wholly.length === 0 ? "" : `(deny file-write-unlink (require-all (vnode-type DIRECTORY) ${outside(wholly.map(root => pathFilter("subpath", root)))}))\n`);
}

/** Secret files no program reads while nobody is there to agree. Writing a new one stays possible; moving or linking one away does not. */
function closedSecretForms({ project, keyFiles, locked }: ClosedSecretFiles, own: readonly string[], lookups: PosixPolicyLookups): string {
  const any = (names: Iterable<string>) => `(${[...names].map(escapeSeatbeltRegex).join("|")})`;
  const tests = regexFilter(`^${escapeSeatbeltRegex(project)}/(.*/)?${any(TEST_FOLDER_NAMES)}/`);
  const keys = [regexFilter(`/${any(KEY_FILE_NAMES)}$`), ...keyFiles?.flatMap(path => storedNames(path).map(name => pathFilter("literal", name)))
    ?? [regexFilter(`^${escapeSeatbeltRegex(project)}/.*\\.(pem|key)$`)]];
  const open = [...new Set(own.flatMap(path => [path, canonicalPath(path, true, lookups)]))];
  const kept = open.map(path => `(require-not ${pathFilter("subpath", path)})`).join(" ");
  const closed = `(require-any (require-all ${regexFilter("/\\.env(\\.[^/]*)?$")} (require-not ${regexFilter(`/${any(ENV_TEMPLATE_NAMES)}$`)})) (require-all (require-any ${keys.join(" ")}) (require-not ${tests})))`;
  return `(deny file-read* file-read-data file-write-unlink file-link (require-all (vnode-type REGULAR-FILE) ${closed} ${kept}))\n${lockedFolderForms(locked, open, lookups)}`;
}

/** One holder start's label names (`holder-label-sweep.ts`): its own, its app run's, and its instance's. */
export interface SeatbeltHolderLabels {
  readonly holder: string;
  readonly boot: string;
  readonly instance: string;
}

/**
 * A holder's profile: the shell's profile for the same rows, then the label lines, always last. The label is how the
 * stop finds every process the holder started (`native/macos-holder-sweep/README.md`); no row may render a rule for it.
 * An offline holder (`proxyPort: null`) has no network allow at all.
 */
export function buildSeatbeltHolderProfile(input: SeatbeltProfileInput & {
  readonly proxyPort: number | null;
  readonly labels: SeatbeltHolderLabels;
}): string {
  const { labels } = input;
  const names = [labels.holder, labels.boot, labels.instance];
  if (!names.every(name => HOLDER_LABEL.test(name)) || new Set(names).size !== names.length) {
    throw new SeatbeltDenyError("profile-reserved-name", "Container holder labels are malformed");
  }
  const profile = buildSeatbeltProfile(input, input.proxyPort) + (input.fileDenies === undefined ? "" : savedFileDenyForms(input.fileDenies, input.lookups));
  const withLabels = `${profile}(deny mach-lookup (global-name-prefix ${JSON.stringify(HOLDER_LABEL_PREFIX)}))
(allow mach-lookup ${names.map(name => `(global-name ${JSON.stringify(name)})`).join(" ")})
`;
  return assertSeatbeltProfileSize(withLabels, "Container holder");
}

function buildSeatbeltProfile(input: SeatbeltProfileInput, proxyPort: number | null): string {
  const { model, grants, lookups, unixSocketRoots } = input;
  if (proxyPort !== null && (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)) {
    throw new SeatbeltDenyError("proxy-invalid", "Container profile requires a valid loopback proxy port");
  }
  const { literalModel, patternRows } = splitSeatbeltPolicyRows(model);
  const { readwrite, readonly, denied, chainFolders, ungrantedDenies, carvedWrites } = grants;
  const subpath = (path: string) => pathFilter("subpath", path);
  const literal = (path: string) => pathFilter("literal", path);
  const filtersFor = (operation: "literal" | "subpath", paths: readonly string[]) => manyPathFilters(operation, paths, lookups.foldsCase);
  const atOrBelow = pathCoverage(lookups.foldsCase);
  // `(deny default)` already refuses what no rule allows, so a deny names an operation only where some rule could allow it.
  const withSockets = (operations: string) => unixSocketRoots.length === 0 ? operations : `${operations} ${SOCKET_DENY}`;
  const WRITE_DENY = withSockets(FILE_WRITE_DENY);
  const READ_DENY = `${FILE_READ_DENY} ${WRITE_DENY}`;

  const rows = [...new Set([...readwrite, ...readonly])];
  const writable = new Set(readwrite);
  const carvedWriteRoots = carvedWrites?.roots ?? [];
  const effectiveWriteRoots = [...writable, ...carvedWriteRoots];
  const forms = [SHELL_BASELINE];
  // A writable subpath already allows reads of its children, including the
  // entries ranked read-only for the write floor. Keep their denies and any
  // carve exceptions. Compare exact spellings as the native subpath filter does.
  const readFilters = filtersFor("subpath", readonly.filter(path => !readwrite.some(root => atOrUnder(path, root, false))));
  for (const [operations, filters] of [
    ["file-read* file-write*", [...writable].map(subpath)],
    ["file-read*", readFilters],
    ["file-write*", carvedWriteRoots.map(subpath)],
  ] as const) {
    if (filters.length > 0) forms.push(`(allow ${operations} ${filters.join(" ")})`);
  }
  for (const root of new Set(unixSocketRoots)) {
    forms.push(`(allow network-bind (local unix-socket ${subpath(root)}))`);
    forms.push(`(allow network-outbound (remote unix-socket ${subpath(root)}))`);
  }
  if (proxyPort !== null) forms.push(seatbeltProxyEgressAllow(proxyPort));

  const strips = [...new Set([...readonly, ...(carvedWrites?.readonly ?? [])])].flatMap(path => {
    const root = effectiveWriteRoots.filter(parent => atOrBelow(path, parent)).sort((a, b) => b.length - a.length)[0];
    return root === undefined ? [] : [{ path, root }];
  });
  addDeny(forms, WRITE_DENY, [
    ...filtersFor("subpath", strips.map(({ path }) => path)),
    ...(lookups.foldsCase ? [] : strips.map(({ path, root }) => caseVariantFilter(path, root))),
  ]);
  // A carved deny reopens chain entries for metadata. Keep writes to the entries
  // themselves closed while the original grant permits ordinary children beside them.
  const coveredByCarvedWrite = (path: string) => carvedWriteRoots.some(root => atOrBelow(path, root));
  addDeny(forms, FILE_WRITE_DENY, chainFolders.filter(folder => coveredByCarvedWrite(folder)
    && !readwrite.some(root => atOrBelow(folder, root))).map(literal));
  const readDenies: string[] = [];
  const wholeDenies = [...denied];
  for (const path of ungrantedDenies) {
    const exceptions = [
      ...rows.filter(root => root !== path && atOrBelow(root, path)).map(subpath),
      ...chainFolders.filter(folder => atOrBelow(folder, path)).map(literal),
    ];
    if (exceptions.length === 0) wholeDenies.push(path);
    else readDenies.push(`(require-all ${subpath(path)} ${[...new Set(exceptions)].map(exception => `(require-not ${exception})`).join(" ")})`);
  }
  const openToWrites = [...effectiveWriteRoots, ...unixSocketRoots, "/dev"];
  const foldedAtOrBelow = pathCoverage(true);
  const meetsWrites = (path: string) => openToWrites.some(root => foldedAtOrBelow(path, root) || foldedAtOrBelow(root, path));
  addDeny(forms, FILE_READ_DENY, filtersFor("subpath", wholeDenies.filter(path => !meetsWrites(path))));
  addDeny(forms, READ_DENY, [...filtersFor("subpath", wholeDenies.filter(meetsWrites)), ...readDenies]);

  forms.push(macWriteRootNameRules(effectiveWriteRoots, true), macWriteRootLinkedNameRules(effectiveWriteRoots, true), GIT_METADATA_RULES);
  // These names identify the directory entries traversed during discovery. Resolving them would pin their targets instead.
  const closedGitContainers = input.closedGitContainers ?? [];
  const openStores = closedGitContainers.flatMap(container => container.openStores);
  const routingPins = [...(input.routingPins ?? []), ...(input.enclosingRepository?.movementPins ?? [])];
  for (const path of [...routingPins, ...openStores]) {
    if (!posix.isAbsolute(path)) throw new SeatbeltDenyError("relative-row", "Container routing pin must be absolute");
  }
  const pins = new Set(routingPins);
  const carvedDenyPins = ungrantedDenies.filter(coveredByCarvedWrite);
  for (const path of [...routingPins, ...openStores, ...strips.map(strip => strip.path), ...denied, ...carvedDenyPins, ...literalModel.rows.filter(row => row.access === "ro" && isPolicyFloorRow(row))
    .map(row => canonicalPath(row.path, row.literal, lookups))]) {
    for (let parent = posix.dirname(path); parent !== "/"; parent = posix.dirname(parent)) pins.add(parent);
  }
  const patterns = new Map<string, { operations: string; prefix: string; suffix: string; bodies: Set<string> }>();
  for (const row of patternRows) {
    const operations = row.access === "ro" ? FILE_WRITE_DENY : READ_DENY;
    const [prefix, body, suffix] = denyGlobParts(row.path, row.reason === "protected-name", lookups);
    // Preserve the per-pattern refusal even when the common prefix fits a group.
    if (regexArgumentBytes(prefix + body + suffix) > MAX_SEATBELT_STRING_BYTES) undecidable(row.path);
    const key = JSON.stringify([operations, prefix, suffix]);
    const group = patterns.get(key) ?? { operations, prefix, suffix, bodies: new Set<string>() };
    group.bodies.add(body);
    patterns.set(key, group);
    const base = patternBase(row.path, lookups);
    if (base !== undefined) {
      if (!posix.isAbsolute(base)) throw new SeatbeltDenyError("relative-row", `Invalid container pattern base: ${base}`);
      for (let parent = posix.normalize(base).replace(/\/+$/u, "") || "/"; parent !== "/"; parent = posix.dirname(parent)) pins.add(parent);
    }
  }
  for (const operations of [FILE_WRITE_DENY, READ_DENY]) {
    addDeny(forms, operations, [...patterns.values()].filter(group => group.operations === operations)
      .flatMap(({ prefix, bodies, suffix }) => groupedRegexFilters(prefix, bodies, suffix)));
  }
  // One regex for many stores: a filter for each of them makes the profile slow to compile.
  const storeFilters = (container: ClosedGitContainer, suffix: string): string[] => groupedRegexFilters(
    `^${escapeSeatbeltRegex(container.path)}/`, new Set(container.openStores.map(store => escapeSeatbeltRegex(posix.relative(container.path, store)))), suffix);
  addDeny(forms, FILE_WRITE_DENY, closedGitContainers.map(container => container.openStores.length === 0 ? subpath(container.path)
    : `(require-all ${[subpath(container.path), ...storeFilters(container, "(/|$)").map(filter => `(require-not ${filter})`)].join(" ")})`));
  const enclosing = input.enclosingRepository;
  if (enclosing !== undefined) {
    const spellings = (path: string) => [...new Set([path, canonicalPath(path, true, lookups)])];
    const variants = (path: string, subtree: boolean): string[] => spellings(path).flatMap(spelling => {
      const direct = subtree ? subpath(spelling) : literal(spelling);
      const root = effectiveWriteRoots.find(root => spelling !== root && atOrBelow(spelling, root));
      if (root === undefined) return [direct];
      const tail = spelling.slice(root.length);
      if (/\P{ASCII}/u.test(tail)) undecidable(spelling);
      return [direct, caseVariantFilter(spelling, root, subtree)];
    });
    const filters = enclosing.rows.controls.flatMap(({ path, extent }) => variants(path, extent === "subtree"));
    if (enclosing.markerFile) filters.push(...variants(enclosing.marker, false));
    const carrier = enclosing.rows.readonlyCarrier;
    if (carrier !== undefined) {
      const active = spellings(enclosing.gitdir).map(path => `(require-not ${subpath(path)})`).join(" ");
      filters.push(...variants(carrier, true).map(filter => `(require-all ${filter} ${active})`));
    }
    addDeny(forms, FILE_WRITE_DENY, filters);
    for (const path of enclosing.movementPins.flatMap(spellings)) pins.add(path);
  }
  addDeny(forms, MOVE_DENY, [...filtersFor("literal", [...pins]), ...closedGitContainers.flatMap(container => storeFilters(container, "$"))]);
  const profile = `${forms.filter(Boolean).join("\n")}\n`;
  if (RESERVED_PROFILE_TEXT.some(reserved => profile.includes(reserved))) {
    throw new SeatbeltDenyError("profile-reserved-name", "Container profile uses a reserved name");
  }
  return profile;
}

export { seatbeltDenyGlob as _seatbeltDenyGlobForTest };
