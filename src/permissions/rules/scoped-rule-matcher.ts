import { admitLocalRoute, localFs, rethrowLocalityFailure, withLocalityDecision } from "../../shared/local-path-io.js";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { compileGlobMatcher, globMatch, containsGlobMetacharacter } from "../../lib/glob-matcher.js";
import { resolveShellFilesystemPath } from "../../shared/shell-filesystem-path.js";
import { windowsOpensAs } from "../../shared/shell-native-path.js";
import { resolveToolPathForPermission } from "../../shared/tool-path-resolution.js";
import { expandLeadingTilde } from "../../shared/home-tilde.js";
import { isPathWithin } from "../../plugins/plugin-storage-containment.js";
import { caseFoldForMatch, createProjectMembership, foldCanonicalPathSeparators, isAdmissionDeniedPath, protectedControlEntryFor, resolvePathForPolicy } from "../sensitive-paths.js";
import type { LockedFolders } from "../closed-file-folders.js";
import { t } from "../../i18n/index.js";
import { validateDirectoryAddition } from "../allowed-directories.js";
import type { PathEffect } from "../allowed-directories.js";
import type { PermissionFloorCode } from "../decision-pipeline.js";
import type { PermissionRule } from "../permission-manager.js";
import { storedRuleInvalidReason } from "./rule-files.js";
import { projectRootFor } from "./project-rule-files.js";
import { formatRuleSpecifier, isRuleSpecifier, matchesMcpTool, matchesWebFetchHost, parseRuleSpecifier, type RuleSpecifier } from "./rule-specifier.js";

export type ScopedRuleSubject =
  | { kind: "edit"; paths: readonly string[]; pathEffects?: readonly PathEffect[]; cwd: string; targets?: readonly { filePath: string; canonicalPath: string }[] }
  | { kind: "webfetch"; url: string; privateNetwork?: boolean; requiresSiteApproval?: boolean }
  | { kind: "mcp"; server: string; tool: string; nonDestructive: boolean };

export interface ScopedRuleEvaluation {
  decision?: PermissionRule["action"];
  pattern?: string;
  // Mandatory gate, independent of allow rules and mode.
  floor?: string;
  floorCode?: PermissionFloorCode;
  admissionDenial?: string;
  exfiltration?: { reason: string };
}

function isWithinRoot(root: string, path: string): boolean {
  const base = caseFoldForMatch(foldCanonicalPathSeparators(root)).replace(/\//g, sep);
  const target = caseFoldForMatch(foldCanonicalPathSeparators(path)).replace(/\//g, sep);
  return isPathWithin(base, target);
}

function editPaths(subject: Extract<ScopedRuleSubject, { kind: "edit" }>, root: string) {
  if (subject.pathEffects && subject.pathEffects.length !== subject.paths.length) throw new Error("Edit path effects do not match sealed operands");
  const inProject = createProjectMembership(root);
  const isWindows = process.platform === "win32";
  return subject.paths.map((path, index) => {
    const absolute = resolveToolPathForPermission(path, subject.cwd);
    const lexical = foldCanonicalPathSeparators(absolute);
    const frozen = subject.targets?.find((target) => caseFoldForMatch(foldCanonicalPathSeparators(target.filePath)) === caseFoldForMatch(lexical));
    if (subject.targets && !frozen) throw new Error("Edit target was not sealed by the host");
    const resolved = isWindows
      ? resolveShellFilesystemPath(frozen ? absolute : expandLeadingTilde(path), subject.cwd)
      : frozen?.canonicalPath ?? resolveShellFilesystemPath(expandLeadingTilde(path), subject.cwd);
    if (!isWindows && (path.includes("\\") || subject.cwd.includes("\\") || resolved.includes("\\"))) {
      throw new Error("Write path cannot be represented by normalized rules");
    }
    const canonical = foldCanonicalPathSeparators(resolved);
    if (isWindows && frozen && caseFoldForMatch(canonical) !== caseFoldForMatch(foldCanonicalPathSeparators(frozen.canonicalPath))) {
      throw new Error("Sealed Edit target changed");
    }
    const effect = subject.pathEffects?.[index] ?? "write";
    if (effect !== "read" && effect !== "write") throw new Error("Edit target has no valid path effect");
    const control = effect === "write" ? protectedControlEntryFor(lexical) ?? protectedControlEntryFor(canonical) : undefined;
    // A path whose own words lead out (`../x`) is judged like the same place written in full.
    const escaped = isWithinRoot(root, lexical) && !inProject(canonical);
    return { lexical, canonical, floor: escaped ? "Write path escapes the project" : control !== undefined ? `Protected control path: ${control}` : undefined,
      floorCode: escaped ? "project-escape" as const : control !== undefined ? "protected-path" as const : undefined };
  });
}

/** Lines of refused accesses looked at for the rule behind them. */
const MAX_REFUSAL_LINES = 50;

type FileRuleSpecifier = Extract<RuleSpecifier, { kind: "edit" | "read" }>;

/** macOS opens one file by a composed and by a decomposed name, so a rule means both. */
const sameName = (name: string): string => name.normalize("NFC");

function matchesEditPattern(spec: FileRuleSpecifier, pattern: string, path: string): boolean {
  const fullPattern = spec.recursive ? `${pattern.replace(/\/$/, "")}/**` : pattern;
  return (spec.recursive && caseFoldForMatch(sameName(path)) === caseFoldForMatch(sameName(pattern))) || globMatch(sameName(path), sameName(fullPattern));
}

/** For a rule that closes or asks: also the name under which Windows programs open the path. */
function closesPath(spec: FileRuleSpecifier, pattern: string, path: string): boolean {
  const opened = windowsOpensAs(path);
  return matchesEditPattern(spec, pattern, path) || opened !== path && matchesEditPattern(spec, pattern, opened);
}

function editPattern(spec: FileRuleSpecifier, root: string): string {
  return !isAbsolute(spec.path) && !/^[A-Za-z]:\//.test(spec.path) ? `${root}/${spec.path}` : spec.path;
}

/** The pattern with its fixed beginning resolved, or undefined when that beginning leads out of a root the rule is bound to. */
function canonicalFilePattern(spec: FileRuleSpecifier, root: string, action: PermissionRule["action"]): string | undefined {
  const relative = !isAbsolute(spec.path) && !/^[A-Za-z]:\//.test(spec.path);
  const pattern = editPattern(spec, root);
  const wildcard = pattern.search(/[*?]/);
  const anchor = wildcard === -1 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", wildcard)) || "/";
  let resolvedAnchor: string;
  try { resolvedAnchor = resolveShellFilesystemPath(anchor, root); }
  catch (error) {
    // A link without a target, a network drive or a folder without access cannot be judged now: what the rule says is all there is to close.
    if (action === "allow") throw error;
    rethrowLocalityFailure(error);
    return pattern;
  }
  if (process.platform !== "win32" && resolvedAnchor.includes("\\")) throw new Error("Ambiguous rule path");
  const canonicalAnchor = foldCanonicalPathSeparators(resolvedAnchor);
  if ((relative || (action === "allow" && isWithinRoot(root, anchor))) && !isWithinRoot(root, canonicalAnchor)) return undefined;
  return canonicalAnchor + pattern.slice(anchor.length);
}

function matchesEdit(spec: FileRuleSpecifier, path: string, root: string, action: PermissionRule["action"]): boolean {
  // Relative patterns already start at root/ and require a root-contained canonical anchor below.
  if (!isAbsolute(spec.path) && !/^[A-Za-z]:\//.test(spec.path) && !isWithinRoot(root, path)) return false;
  const pattern = canonicalFilePattern(spec, root, action);
  return pattern !== undefined && (action === "allow" ? matchesEditPattern : closesPath)(spec, pattern, path);
}

/** The saved `Read(...)` and `Edit(...)` denies that hold in one project, as plain data for the places that enforce them. */
export interface SavedFileDenies {
  readonly root: string;
  readonly read: readonly string[];
  readonly edit: readonly string[];
}

export function savedFileDenies(root: string, ...scopes: ReadonlyArray<readonly PermissionRule[]>): SavedFileDenies | undefined {
  const of = (head: string) => [...new Set(scopes.flat().filter(rule => rule.action === "deny" && !rule.source && rule.pattern.startsWith(head)).map(rule => rule.pattern))];
  const read = of("Read("), edit = of("Edit(");
  return read.length + edit.length === 0 ? undefined : { root: foldCanonicalPathSeparators(root), read, edit };
}

/** The pattern as written and with its fixed beginning resolved. */
function filePatterns(written: FileRuleSpecifier, root: string): readonly string[] {
  // `/x` is a place on the drive of the project on Windows, and no place by itself.
  const spec = process.platform === "win32" && /^\/(?!\/)/u.test(written.path) ? { ...written, path: foldCanonicalPathSeparators(resolve(root, written.path)) } : written;
  return [...new Set([editPattern(spec, root), canonicalFilePattern(spec, root, "deny")])].filter(pattern => pattern !== undefined);
}

function withFoldersAbove(path: string): readonly string[] {
  const paths: string[] = [];
  for (let at = path; at !== "" && at !== "/"; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) paths.push(at);
  return path.startsWith("/") ? [...paths, "/"] : paths;
}

function fileSpecifier(pattern: string): FileRuleSpecifier {
  const spec = parseRuleSpecifier(pattern);
  if (spec.kind !== "read" && spec.kind !== "edit") throw new Error("Not a file rule");
  return spec;
}

/**
 * The saved rule that closes a path for reading, or undefined. A rule on a folder closes what lies in it. Both the path as written and where
 * it leads are judged, and a path that cannot be judged counts as closed. Create and use it inside one locality decision.
 */
export function closedForReading(denies: SavedFileDenies | undefined): ((path: string) => string | undefined) | undefined {
  const judge = closedByName(denies);
  return judge && (path => judge(path) ?? judge(resolvePathForPolicy(path)));
}

/** As `closedForReading`, for a path that leads nowhere else: only its words are judged. Create it inside a locality decision. */
export function closedByName(denies: SavedFileDenies | undefined, kind: "read" | "edit" = "read"): ((path: string) => string | undefined) | undefined {
  if (denies === undefined || denies[kind].length === 0) return undefined;
  const { root } = denies;
  const rules = denies[kind].map(rule => {
    const spec = fileSpecifier(rule);
    return { rule, spec, patterns: filePatterns(spec, root) };
  });
  const answers = new Map<string, string | undefined>();
  const judge = (path: string): string | undefined => {
    if (answers.has(path)) return answers.get(path);
    const hit = rules.find(({ spec, patterns }) => patterns.some(pattern => closesPath(spec, pattern, path)))?.rule;
    const parent = path.slice(0, path.lastIndexOf("/")) || (path.startsWith("/") ? "/" : "");
    const answer = hit ?? (parent === "" || parent === path ? undefined : judge(parent));
    answers.set(path, answer);
    return answer;
  };
  return path => judge(foldCanonicalPathSeparators(path));
}

export function closedForReadingReason(rule: string): string {
  return `Closed for ${rule.startsWith("Edit(") ? "changing" : "reading"} by the saved rule ${rule}`;
}

/** The saved rules one isolated command is held by, as its composer turns them into rows. */
export interface IsolatedFileDeny {
  readonly rule: string;
  readonly access: "read" | "edit";
  /** An absolute path, or a pattern with `*`, `**` and `?` as the file tools read them. Everything below it is closed too. */
  readonly path: string;
  readonly pattern: boolean;
}

export function isolatedFileDenies(denies: SavedFileDenies | undefined): readonly IsolatedFileDeny[] {
  if (denies === undefined) return [];
  // Everything below a folder is the folder: a new name in it is closed too.
  return withLocalityDecision(() => (["read", "edit"] as const).flatMap(access => denies[access].flatMap(rule =>
    filePatterns(fileSpecifier(rule), denies.root).map(path => path.replace(/(?:\/\*\*)+$/u, "").replace(/^([A-Za-z]:)\/$/u, "$1") || "/").map(path => ({ rule, access, path, pattern: containsGlobMetacharacter(path) })))));
}

/** The files the person closed, as every start of an extension, worker or server must give them, with the start's own folders. */
export interface StartFileDenies {
  readonly rules: readonly IsolatedFileDeny[];
  readonly own: readonly string[];
}

let knownFileDenies: () => Promise<readonly SavedFileDenies[]> = async () => [];

/** The app's permission manager answers for the processes that belong to no conversation: extensions, their workers and MCP servers. */
export function bindExtensionFileDenies(source: () => Promise<readonly SavedFileDenies[]>): void {
  knownFileDenies = source;
}

export async function extensionFileDenies(): Promise<readonly IsolatedFileDeny[]> {
  // Windows has one file under both cases of a name; elsewhere a volume may have two.
  const key = ({ access, path }: IsolatedFileDeny) => JSON.stringify([access, process.platform === "win32" ? caseFoldForMatch(path) : path]);
  return [...new Map((await knownFileDenies()).flatMap(isolatedFileDenies).map(deny => [key(deny), deny])).values()];
}

/** Such a process starts with the closed files closed. It cannot start when a rule closes its program or its whole folder. */
export function assertExtensionFoldersOpen(denies: readonly IsolatedFileDeny[], needed: readonly string[], written: readonly string[] = []): void {
  for (const path of [...needed, ...written]) {
    const rule = denies.find(deny => (deny.access === "read" || written.includes(path)) && (denyCovers(deny, path) || withLocalityDecision(() => denyCovers(deny, resolvePathForPolicy(path)))))?.rule;
    if (rule !== undefined) throw new Error(t("sandboxPolicy.savedRuleStopsExtension", { rule, path }));
  }
}

/** What the isolation cannot hold does not run in it. */
export function assertSavedRulesHeld(unheld: readonly string[]): void {
  if (unheld.length > 0) throw new Error(savedRulesNotHeldReason(unheld));
}

export function savedRulesNotHeldReason(unheld: readonly string[]): string {
  return [...new Set(unheld)].map(rule => t("sandboxPolicy.savedRuleNotHeld", { rule })).join("\n");
}

/** Whether a deny closes the whole folder at `path`, by its name or by a folder above it. */
export function denyCovers(deny: IsolatedFileDeny, path: string): boolean {
  return withFoldersAbove(foldCanonicalPathSeparators(path)).some(denyNames(deny));
}

/** Whether a deny can name anything in a folder: the words before its first wildcard lead there or begin in it. */
export function denyReaches(deny: IsolatedFileDeny, folder: string): boolean {
  const fold = (path: string) => `${caseFoldForMatch(sameName(path)).replace(/\/+$/u, "")}/`;
  const fixed = fold(deny.path.slice(0, deny.path.slice(0, deny.path.search(/[*?]/u)).lastIndexOf("/") + 1)), at = fold(folder);
  return fixed.startsWith(at) || at.startsWith(fixed);
}

/** Whether a deny names a path itself, for many paths: what lies in a folder it names is not asked here. */
export function denyNames(deny: IsolatedFileDeny): (path: string) => boolean {
  const names = compileGlobMatcher(sameName(deny.path));
  return path => {
    const opened = windowsOpensAs(path);
    return names(sameName(path)) || opened !== path && names(sameName(opened));
  };
}

/** The last one is what Git says of a file closed on Linux, which is a mount of its own there. */
const REFUSED_ACCESS = /permission denied|operation not permitted|read-only file system|device or resource busy|access (?:is denied|to the path)|\bE(?:ACCES|BUSY|PERM|ROFS)\b|can only add regular files/iu;

/** `cat: key.txt: <reason>`, as programs report in every language. */
const PROGRAM_ERROR = /^[^\s:][^:]*: .+: \D[^:]*$/u;

/** Whether a command that failed may have told the reason in another language than English, by the locale it ran with. */
export function mayTellTranslated(failed: boolean, env: Readonly<Record<string, string | undefined>>): boolean {
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "C";
  return failed && !/^(?:C|POSIX|en)(?:[_.@-]|$)/iu.test(locale);
}

/** The saved rules behind the refusals a command's output names with their paths. */
export function rulesBehindRefusals(output: string, cwd: string, denies: SavedFileDenies | undefined, translated: boolean): readonly string[] {
  if (denies === undefined) return [];
  return withLocalityDecision(() => {
    const judges = [closedByName(denies, "read"), closedByName(denies, "edit")].filter(judge => judge !== undefined);
    return [...new Set(refusedPaths(output, cwd, translated).flatMap(path =>
      judges.map(judge => judge(path) ?? judge(resolvePathForPolicy(path))).filter(rule => rule !== undefined)))];
  });
}

/** What may be a path in the lines of an output that say an access was refused. Of a translated error only what exists: it may also say that a file is missing. */
export function refusedPaths(output: string, cwd: string, translated: boolean): readonly string[] {
  const all = output.split(/\r?\n/u);
  const pathsOf = (told: (line: string) => boolean) => {
    const words = new Set(all.filter(told).slice(0, MAX_REFUSAL_LINES).flatMap(line => [
      ...[...line.matchAll(/'([^']+)'|"([^"]+)"|`([^`]+)`/gu)].map(match => match[1] ?? match[2] ?? match[3] ?? ""),
      ...line.split(/:\s+|\s+/u),
      // A part such as `cannot open 'a b.txt'` is no path; the quotes gave it above.
      ...line.split(/:\s+/u).filter(part => !/\s(['"`]).+\1[,.;]?$/u.test(part)),
    ].map(word => word.replace(/^['"`(]+|['"`),:;]+$/gu, "")).filter(word => word !== "" && !/[\0]/u.test(word))));
    return [...words].map(word => resolveToolPathForPermission(word, cwd));
  };
  return withLocalityDecision(() => [
    ...pathsOf(line => REFUSED_ACCESS.test(line)),
    ...(translated ? pathsOf(line => !REFUSED_ACCESS.test(line) && PROGRAM_ERROR.test(line)).filter(path => localFs.exists(admitLocalRoute(path).verdict)) : []),
  ]);
}

/** The read rule that closes the folder a command runs in. The Linux container cannot start there. */
export function ruleClosingFolder(denies: SavedFileDenies | undefined, folder: string): string | undefined {
  return isolatedFileDenies(denies).find(deny => deny.access === "read" && withLocalityDecision(() => denyCovers(deny, resolvePathForPolicy(folder))))?.rule;
}

/** One key for the spellings of a path that Windows takes for the same file, as the closed paths are kept with `/`. Elsewhere the path itself. */
export const closedPathKey = (path: string): string => process.platform === "win32" ? foldCanonicalPathSeparators(path).toLowerCase() : path;

/** What `ln` says of a file closed on Linux, which is a mount of its own there. Another disk gives the same words, so this alone tells no refusal. */
const OTHER_MOUNT = /cross-device link|\bEXDEV\b/iu;

/**
 * For a refusal that names no closed path, as `ln` and, on Linux, `mv` name only the new file: the closed files that the failed command names.
 * A word with a variable is compared by what follows it, and by the path the program told where it tells one. This says what is closed, not what refused.
 */
export function closedFilesNamedByCommand(
  output: string, command: string, cwd: string, held: LockedFolders | undefined, { failed, translated }: { readonly failed: boolean; readonly translated: boolean },
): readonly string[] {
  if (!failed || held === undefined || !output.split(/\r?\n/u).some(line => REFUSED_ACCESS.test(line) || OTHER_MOUNT.test(line) || translated && PROGRAM_ERROR.test(line))) return [];
  const located = (word: string) => closedPathKey(resolvePathForPolicy(resolveToolPathForPermission(word, cwd)));
  return withLocalityDecision(() => [...new Set(command.split(/[\s;&|<>()'"]+/u).flatMap(word => {
    const tail = /^.*\$(?:\{[^}]*\}|\w+)(\/.+)$/u.exec(word)?.[1];
    if (word === "" || tail === undefined && /[$`*?]/u.test(word)) return [];
    const told = tail === undefined ? [located(word)] : output.split(/[\s:'"`]+/u).filter(each => `/${each}`.endsWith(tail)).map(located);
    const by = held.closed.find(closed => told.length > 0 ? told.includes(closedPathKey(closed.path)) : tail !== undefined && closedPathKey(closed.path).endsWith(closedPathKey(tail)));
    if (by === undefined) return [];
    return [by.rule === undefined ? t("sandboxPolicy.secretFilesClosed", { paths: by.path }) : t("sandboxPolicy.closedFileNamed", { rule: by.rule, path: by.path })];
  }))]);
}

/** Why a command could not move, remove or replace a folder that a closed file keeps in its place. */
export function heldFolderNotices(output: string, cwd: string, held: LockedFolders | undefined, translated: boolean): readonly string[] {
  if (held === undefined) return [];
  return withLocalityDecision(() => [...new Set(refusedPaths(output, cwd, translated).flatMap(path => {
    const folder = resolvePathForPolicy(path), by = held.heldBy(folder);
    if (by === undefined) return [];
    const { rule, path: closed } = by, same = closedPathKey(folder) === closedPathKey(closed), inside = closedPathKey(folder).startsWith(`${closedPathKey(closed)}/`);
    if (inside && !isFolder(folder)) return [];
    // A secret file that was refused itself is named by its own notice.
    if (rule === undefined) return same ? [] : [t(inside ? "sandboxPolicy.foldersHeldForSecrets" : "sandboxPolicy.secretFileHoldsFolder", { path: closed })];
    if (same) return [t("sandboxPolicy.savedRuleRefused", { rule })];
    return [t(inside ? "sandboxPolicy.foldersHeldAsWhole" : "sandboxPolicy.closedFileHoldsFolder", { rule, path: closed })];
  }))]);
}

function isFolder(path: string): boolean {
  try { return localFs.stat(admitLocalRoute(path).verdict).isDirectory(); } catch { return false; }
}

const toldUnfinished = new Set<string>();

/** Says once which folder took too long to look through, and for which rule. */
export function unfinishedLookUpNotices(held: LockedFolders | undefined): readonly string[] {
  return (held?.unfinished ?? []).filter(({ rule, path }) => {
    const key = JSON.stringify([rule, path]);
    return !toldUnfinished.has(key) && toldUnfinished.add(key);
  }).map(({ rule, path }) => t("sandboxPolicy.lookUpUnfinished", { rule: rule ?? "", path }));
}

// One precedence calculation across the existing global and project stores.
export function evaluateScopedRules(
  subject: ScopedRuleSubject,
  root: string,
  ...scopes: ReadonlyArray<readonly PermissionRule[]>
): ScopedRuleEvaluation {
  return withLocalityDecision(() => {
    root = foldCanonicalPathSeparators(root);
    let paths: ReturnType<typeof editPaths> = [];
    let destination: URL | undefined;
    let floor: string | undefined;
    let grantable = true;
    let floorCode: PermissionFloorCode | undefined;
    let exfiltration: ScopedRuleEvaluation["exfiltration"];
    if (subject.kind === "edit") {
      // Broken sealed-target contracts must fail before a human can approve them.
      paths = editPaths(subject, root);
      const protectedTarget = paths.find((path) => path.floor);
      floor = protectedTarget?.floor;
      floorCode = protectedTarget?.floorCode;
    } else if (subject.kind === "webfetch") {
      grantable = subject.requiresSiteApproval !== true;
      destination = new URL(subject.url);
      if (!["http:", "https:"].includes(destination.protocol)) {
        return { admissionDenial: "Network target must use HTTP or HTTPS" };
      }
      if (destination.username || destination.password) {
        exfiltration = { reason: "Network target contains credentials" };
      }
    } else {
      // Unannotated tools follow server rules and mode without scoped grants.
      grantable = subject.nonDestructive;
    }
    const rules = scopes.flat().filter((rule) => !rule.source && storedRuleInvalidReason(rule) === null && isRuleSpecifier(rule.pattern));
    const matches = (rule: PermissionRule, index = 0): boolean => {
      const spec = parseRuleSpecifier(rule.pattern);
      if (subject.kind === "edit" && spec.kind === "edit") {
        const target = paths[index];
        if (!target) return false;
        try {
          // A deny on a folder closes what lies in it, as the isolation does.
          if (rule.action === "deny") {
            const patterns = filePatterns(spec, root);
            return [target.canonical, target.lexical].some(path => withFoldersAbove(path).some(at => patterns.some(pattern => closesPath(spec, pattern, at))));
          }
          // Restrictions see both spellings; grants must cover the resolved target.
          return matchesEdit(spec, target.canonical, root, rule.action)
            || (rule.action !== "allow" && closesPath(spec, editPattern(spec, root), target.lexical));
        } catch { return rule.action !== "allow"; }
      }
      if (subject.kind === "webfetch" && spec.kind === "webfetch" && destination) {
        return matchesWebFetchHost(spec, destination.hostname, Number(destination.port || (destination.protocol === "https:" ? 443 : 80)));
      }
      return subject.kind === "mcp" && spec.kind === "mcp" && matchesMcpTool(spec, subject.server, subject.tool);
    };
    for (const action of ["deny", "ask"] as const) {
      const hit = rules.find((rule) => rule.action === action && (subject.kind === "edit" ? paths.some((_, i) => matches(rule, i)) : matches(rule)));
      if (hit) return { decision: action, pattern: hit.pattern, floor, floorCode, exfiltration };
    }
    if (floor) return { floor, floorCode };
    if (!grantable) return exfiltration ? { exfiltration } : {};
    // A public host grant does not answer the separate private-network opt-in.
    if (subject.kind === "webfetch" && subject.privateNetwork) return exfiltration ? { exfiltration } : {};
    const allowed = rules.filter((rule) => rule.action === "allow" && rule.tier !== "read");
    if (subject.kind === "edit") {
      if (paths.length === 0 || !paths.every((_, i) => allowed.some((rule) => matches(rule, i)))) return {};
    } else if (!allowed.some((rule) => matches(rule))) return exfiltration ? { exfiltration } : {};
    return { decision: "allow", ...(exfiltration ? { exfiltration } : {}), pattern: allowed.filter((rule) => subject.kind === "edit" ? paths.some((_, i) => matches(rule, i)) : matches(rule)).map((rule) => rule.pattern).join(", ") };
  });
}

export interface EditDepthCandidate {
  depth: "file" | "parent" | "project";
  path: string;
  pattern: string;
}

// Host-resolved depth choices use ordinary Edit rules and the same store.
export function editDepthCandidates(path: string, cwd: string): EditDepthCandidate[] {
  try { return withLocalityDecision(() => editDepthCandidatesInDecision(path, cwd)); }
  catch { return []; }
}

function editDepthCandidatesInDecision(path: string, cwd: string): EditDepthCandidate[] {
  let target: string;
  try {
    const paths = editPaths({ kind: "edit", paths: [path], cwd }, projectRootFor(cwd));
    if (paths[0]?.floor) return [];
    target = paths[0]!.canonical;
  } catch { return []; }
  if (containsGlobMetacharacter(target) || isAdmissionDeniedPath(caseFoldForMatch(target), "write")) return [];
  try { parseRuleSpecifier(formatRuleSpecifier({ kind: "edit", path: target, recursive: false })); }
  catch { return []; }
  if (target.startsWith("//")) return [];
  let directory = false;
  try { directory = localFs.stat(admitLocalRoute(target).verdict).isDirectory(); } catch { /* A new target is a file candidate. */ }
  const parent = directory ? target : dirname(target);
  const project = projectRootFor(parent);
  const candidates: EditDepthCandidate[] = [];
  const add = (depth: EditDepthCandidate["depth"], candidate: string, recursive: boolean) => {
    candidate = foldCanonicalPathSeparators(candidate);
    if (recursive && !validateDirectoryAddition(candidate).ok) return;
    if (candidates.some((entry) => entry.path === candidate)) return;
    candidates.push({ depth, path: candidate, pattern: formatRuleSpecifier({ kind: "edit", path: candidate, recursive }) });
  };
  add("file", target, directory);
  add("parent", parent, true);
  add("project", project, true);
  return candidates;
}
