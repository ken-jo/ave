import { lstatSync } from "node:fs";
import { win32 } from "node:path";
import { t } from "../i18n/index.js";
import { admitLocalPath, admitLocalRoute, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { windowsOpensAs } from "../shared/shell-native-path.js";
import { MAX_WINDOWS_CLOSED_FILES } from "../shared/windows-closed-files-limit.js";
import { atOrUnder, closedPathsBelow, closedPathsListed, type HeldBy } from "./closed-file-folders.js";
import { LOOK_UP_MS, newLookUpRound, withSlashes, type LookUpRound } from "./kept-pattern-look-up.js";
import { finishInTurns } from "./linux-read-deny-glob.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { closedPathKey, denyCovers, denyReaches, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";
import { resolvePathForPolicy } from "./sensitive-paths.js";
import { closedSecretFiles, closedSecretNotices } from "./unattended-secret-files.js";

/** A closed file by the name that a rule or the look-up gave it, and the place behind that name, where the container closes it. */
export interface ClosedPlace extends HeldBy {
  readonly at?: string;
  /** In none of the folders the command may open, so its row is left out when the container cannot take it. */
  readonly outside?: true;
}

export interface WindowsClosedFiles {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly floorPierces: readonly string[];
  /** One row for each of `closed`, in the same order. */
  readonly rows: readonly PolicyFloorRow[];
  /** What was closed, to say so in the result. Without a rule it is a secret file. */
  readonly closed: readonly ClosedPlace[];
  /** Every place that patterns named, also those that are not held. Set only when some are not, or not all could be looked at. */
  readonly foundBeyondLimit: number | undefined;
}

/** The last folder that a pattern spells out. */
const fixedFolder = ({ path }: IsolatedFileDeny): string => path.slice(0, path.slice(0, path.search(/[*?]/u)).lastIndexOf("/"));

/** The command is refused since its files cannot be closed. It says why to the person, and is no failure of the container. */
export class WindowsClosedFilesRefusal extends Error {
  static ofRules(rules: readonly string[], cause?: unknown): WindowsClosedFilesRefusal {
    return new WindowsClosedFilesRefusal([...new Set(rules)].map(rule => t("sandboxPolicy.savedRuleNotClosed", { rule })).join("\n"), { cause });
  }
}

/** `C:` alone is the folder a program is in on that drive, not the drive. */
const native = (path: string): string => win32.normalize(/^[a-z]:$/iu.test(path) ? `${path}/` : path);

/**
 * Where the container closes what a path names. It holds places and no links, so a link stands for its target, also one that is not there yet.
 * Of a name that is missing it is the first missing folder: that cannot be made then, nor anything in it. Below a file there is no place.
 * Spelled with `/`, as all paths here. `UNJUDGED` for a place that cannot be looked at, as on a network drive.
 */
function closingPlace(path: string): string | typeof UNJUDGED | undefined {
  const opened = native(windowsOpensAs(path));
  try {
    const at = withLocalityDecision(() => {
      const { physical = opened, existingAncestor } = admitLocalRoute(opened, { projectMissing: true });
      const [missing = ""] = existingAncestor === undefined ? [] : win32.relative(existingAncestor, physical).split("\\");
      if (existingAncestor === undefined || missing === "" || missing === "..") return physical;
      return localFs.lstat(admitLocalPath(existingAncestor))?.isDirectory() === false ? undefined : win32.join(existingAncestor, missing);
    });
    return at === undefined ? undefined : withSlashes(at);
  } catch { return UNJUDGED; }
}
const UNJUDGED = Symbol("unjudged place");

const isLink = (path: string): boolean => withLocalityDecision(() => {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch { return false; }
});

/** A drive that is not connected holds nothing to close. */
const onAbsentDrive = (path: string): boolean => withLocalityDecision(() => {
  try { return localFs.lstat(admitLocalPath(win32.parse(path).root)) === undefined; } catch { return false; }
});

/** Every container may read the folders of the system's programs, whatever it is granted. */
function inSystemFolder(path: string): boolean {
  const roots = [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432];
  return roots.some(root => root !== undefined && root !== "" && atOrUnder(path, withSlashes(root)));
}

function isSystemFile(path: string): boolean {
  return inSystemFolder(path) && withLocalityDecision(() => {
    try { return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
  });
}

/**
 * What one isolated command on Windows is kept from, as container rows. The container closes real paths, so a pattern is looked up when the
 * command starts. Rules that name a path come first and always hold, then secret files, which refuse the command when they are too many,
 * then what patterns find, up to the limit. Made once for a start: the check before the release uses the same rows.
 */
export async function closeWindowsFiles(input: {
  readonly denies: readonly IsolatedFileDeny[];
  /** The project, when nobody is there. */
  readonly secretsClosedIn: string | undefined;
  /** Folders of this run: open under every rule. */
  readonly own: readonly string[];
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly floorPierces: readonly string[];
  /** Folders of a repository around the project, which are granted apart from the lists. */
  readonly around?: { readonly reads: readonly string[]; readonly writes: readonly string[] };
  readonly signal: AbortSignal;
  /** How many bytes the places may take as JSON text. What patterns find beyond it is not held, as beyond the number of places. */
  readonly room?: number;
  /** What the same start has read already: each folder is looked at once for it. */
  readonly round?: LookUpRound;
}): Promise<WindowsClosedFiles> {
  const { signal, round: read = newLookUpRound() } = input;
  const known = new Map<string, string>();
  const resolved = (path: string): string => {
    const at = known.get(path) ?? withSlashes(resolvePathForPolicy(path));
    known.set(path, at);
    return at;
  };
  // A look-up goes by real folders, so a pattern is also taken from where its spelled-out beginning leads.
  const denies = input.denies.flatMap(deny => {
    if (!deny.pattern) return [deny];
    const fixed = fixedFolder(deny), at = resolved(native(fixed)).replace(/\/$/u, "");
    return closedPathKey(at) === closedPathKey(fixed) ? [deny] : [deny, { ...deny, path: `${at}${deny.path.slice(fixed.length)}` }];
  });
  const own = input.own.map(resolved);
  const isOwn = (path: string) => own.some(root => atOrUnder(path, root));
  const closes = (access: IsolatedFileDeny["access"], path: string) => !isOwn(resolved(path))
    && denies.some(deny => deny.access === access && denyCovers(deny, resolved(path)));
  const readable = (paths: readonly string[]) => paths.filter(path => !closes("read", path));
  const writes = readable(input.allowWrite), allowWrite = writes.filter(path => !closes("edit", path));
  const allowRead = [...readable(input.allowRead), ...writes.filter(path => !allowWrite.includes(path))];
  const floorPierces = readable(input.floorPierces);
  const searched = (paths: readonly string[]) => [...new Set(paths.map(resolved))].filter(path => !isOwn(path));
  const writable = searched([...allowWrite, ...input.around?.writes ?? []]);
  const granted = [...new Set([...writable, ...searched([...allowRead, ...floorPierces, ...input.around?.reads ?? []])])];

  const rows: PolicyFloorRow[] = [], closed: ClosedPlace[] = [];
  const held = { read: new Set<string>(), edit: new Set<string>() };
  const sizeOf = (at: string): number => Buffer.byteLength(JSON.stringify(native(at))) + 1;
  let used = 0;
  const isHeld = (access: IsolatedFileDeny["access"], path: string): boolean => {
    for (let at = closedPathKey(path); ; at = at.slice(0, at.lastIndexOf("/"))) {
      if (held.read.has(at) || access === "edit" && held.edit.has(at)) return true;
      if (!at.includes("/")) return false;
    }
  };
  const openRoots = (access: IsolatedFileDeny["access"]) => access === "edit" ? writable : granted;
  const close = (access: IsolatedFileDeny["access"], by: HeldBy, at: string): void => {
    held[access].add(closedPathKey(at));
    used += sizeOf(at);
    // A folder above the run's own is closed so that the run's own stays open in it.
    const aboveOwn = own.some(root => atOrUnder(root, at));
    const outside = !aboveOwn && !inSystemFolder(at) && !granted.some(root => atOrUnder(at, root) || atOrUnder(root, at));
    closed.push({ ...by, at, ...(outside ? { outside: true as const } : {}) });
    const mark = by.rule === undefined ? {} : { savedRule: true as const };
    rows.push(access === "edit" && !aboveOwn ? { ...policyFloorRow(native(at), "ro", "protected-name", true), ...mark }
      : { ...mark, ...policyFloorRow(native(at), "denied", aboveOwn ? "read-boundary" : "user-deny", true), ...(!aboveOwn && by.rule !== undefined && isSystemFile(at) ? { openToEveryContainer: true as const } : {}) });
  };
  // What lies in no folder that can be written cannot be changed.
  const matters = (access: IsolatedFileDeny["access"], path: string) => !isOwn(path)
    && (access === "read" || writable.some(root => closedPathKey(path) !== closedPathKey(root) && atOrUnder(path, root)));

  const writableAsWritten = [...input.allowWrite, ...input.around?.writes ?? []].map(withSlashes);
  const grantedAsWritten = [...writableAsWritten, ...[...input.allowRead, ...input.floorPierces, ...input.around?.reads ?? []].map(withSlashes)];
  const reachedOpen = (access: IsolatedFileDeny["access"], path: string): string | undefined => {
    try {
      const reached = resolved(native(path));
      return openRoots(access).some(root => atOrUnder(reached, root)) ? reached : undefined;
    } catch { return undefined; }
  };
  /** What a link leads to. A place that cannot be looked at may still be known to lie in a folder that is open, by a second name of its drive. */
  const linkTarget = (access: IsolatedFileDeny["access"], path: string): string | undefined => {
    const at = closingPlace(path);
    if (at !== UNJUDGED) return at;
    const reached = reachedOpen(access, path);
    return reached?.startsWith("//") ? undefined : reached;
  };

  const named = denies.filter(deny => !deny.pattern);
  const unheld = named.filter(deny => !win32.isAbsolute(native(deny.path)) || win32.parse(native(deny.path)).root === "\\").map(deny => deny.rule);
  if (unheld.length > 0) throw WindowsClosedFilesRefusal.ofRules(unheld);
  const unjudged: string[] = [];
  for (const { access, rule, path } of named) {
    if (onAbsentDrive(native(path))) continue;
    let at = closingPlace(path);
    if (at === UNJUDGED) {
      at = reachedOpen(access, path);
      // The container holds nothing on a share.
      if (at?.startsWith("//")) { unjudged.push(rule); continue; }
      const written = withSlashes(native(path));
      // Where the command can open nothing, there is nothing to close. Elsewhere the rule would not hold.
      if (at === undefined && !isOwn(written) && (inSystemFolder(written) || [...openRoots(access), ...access === "edit" ? writableAsWritten : grantedAsWritten].some(root => atOrUnder(written, root)))) unjudged.push(rule);
    }
    if (at !== undefined && matters(access, at) && !isHeld(access, at)) close(access, { rule, path }, at);
  }
  if (unjudged.length > 0) throw WindowsClosedFilesRefusal.ofRules(unjudged);

  if (input.secretsClosedIn !== undefined) {
    const { files } = await closedSecretFiles(resolved(input.secretsClosedIn), writable, signal, read).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new WindowsClosedFilesRefusal(error instanceof Error ? error.message : t("sandboxPolicy.tooManySecretFiles"), { cause: error });
    });
    for (const path of files) {
      const at = isLink(path) ? linkTarget("read", path) : path;
      if (at !== undefined && !isHeld("read", at)) close("read", { path }, at);
    }
    if (files.length > 0 && closed.length > MAX_WINDOWS_CLOSED_FILES) throw new WindowsClosedFilesRefusal(t("sandboxPolicy.tooManySecretFiles"));
  }

  // Where to look: from the last folder that a pattern spells out, so that a rule on a project does not walk what else is granted.
  const starts = new Map<string, { readonly root: string; readonly denies: IsolatedFileDeny[] }>();
  for (const deny of denies.filter(each => each.pattern)) {
    // In the spelling of the granted folders, so that every look at a folder is one and the same.
    const fixed = resolved(native(fixedFolder(deny))).replace(/\/$/u, "");
    if (closedPathKey(fixed) !== closedPathKey(fixedFolder(deny))) continue;
    const roots = (deny.access === "edit" ? writable : granted).filter(root => denyReaches(deny, root) && !denyCovers(deny, root))
      .map(root => atOrUnder(fixed, root) ? fixed : root);
    for (const root of new Set(roots)) {
      if (roots.some(other => closedPathKey(other) !== closedPathKey(root) && atOrUnder(root, other))) continue;
      const start = starts.get(closedPathKey(root)) ?? { root, denies: [] };
      if (!start.denies.includes(deny)) start.denies.push(deny);
      starts.set(closedPathKey(root), start);
    }
  }
  const round = { ...read, limit: AbortSignal.timeout(LOOK_UP_MS) };
  const places = new Set<string>();
  let complete = true;
  for (const start of starts.values()) {
    let found: readonly HeldBy[];
    try { found = await closedPathsBelow(start.root, start.denies, signal, round); }
    catch {
      signal.throwIfAborted();
      // A pattern keeps no command from starting: what was listed until now is held.
      complete = false;
      found = await closedPathsListed(start.root, start.denies, signal, round);
    }
    await finishInTurns((function* () {
      for (const { rule = "", path: name } of found) {
        yield;
        const access = rule.startsWith("Edit(") ? "edit" : "read";
        // A folder that cannot be listed is given as all that is in it.
        const path = name.endsWith("/*") ? name.slice(0, -2) : name;
        if (!matters(access, path) || isHeld(access, path) || places.has(`${access} ${closedPathKey(path)}`)) continue;
        // Only the target of a link can be closed, and only one in a folder that is open needs it.
        const link = isLink(path), at = link ? linkTarget(access, path) : path;
        if (at === undefined || !matters(access, at) || isHeld(access, at) || !openRoots(access).some(root => atOrUnder(at, root))) continue;
        places.add(`${access} ${closedPathKey(path)}`);
        // A link to a whole granted folder is left open and counted as not held: a pattern keeps no command from starting.
        if (closed.length >= MAX_WINDOWS_CLOSED_FILES || used + sizeOf(at) > (input.room ?? Infinity) || link && granted.some(root => atOrUnder(root, at))) continue;
        close(access, { rule, path }, at);
      }
    })(), signal);
  }
  const heldPlaces = closed.filter(({ path, rule }) => rule !== undefined && places.has(`${rule.startsWith("Edit(") ? "edit" : "read"} ${closedPathKey(path)}`)).length;
  return { allowRead, allowWrite, floorPierces, rows, closed, foundBeyondLimit: complete && heldPlaces === places.size ? undefined : places.size };
}

/** How many places a rule finds in a project now, when that is more than a command is started with, or not all could be looked at. */
export async function placesBeyondWindowsLimit(denies: readonly IsolatedFileDeny[], project: string): Promise<number | undefined> {
  const { foundBeyondLimit } = await closeWindowsFiles({
    denies, secretsClosedIn: undefined, own: [], allowRead: [], allowWrite: [project], floorPierces: [], signal: new AbortController().signal,
  });
  return foundBeyondLimit;
}

/**
 * What a failed command's output tells of the files that were closed for it. Programs say in the language of this computer that an access was
 * refused, so this goes by the paths Ave closed and not by their words. It says what is closed, not what refused.
 */
export function closedFileNotices(output: string, cwd: string, closed: readonly ClosedPlace[], project: string | undefined, failed: boolean): readonly string[] {
  if (!failed) return [];
  const lines = closed.length === 0 ? [] : output.split(/\r?\n/u).map(closedPathKey);
  // PowerShell breaks a long path at the width of its window, and may indent what follows.
  const wholes = [lines.join(""), lines.map(line => line.trimStart()).join("")];
  const tells = (path: string): boolean => {
    const key = closedPathKey(path), name = key.slice(key.lastIndexOf("/") + 1);
    if (!wholes.some(whole => whole.includes(name))) return false;
    const inside = closedPathKey(win32.relative(cwd, native(path))), relative = /^(?:\.\.(?:\/|$)|[a-z]:|$)/u.test(inside) ? undefined : inside;
    return wholes.some(whole => namesPath(whole, key) || relative !== undefined && namesPath(whole, relative, true))
      || lines.some(line => line.includes(name) && wordsOf(line).some(word => {
        const at = closedPathKey(win32.resolve(cwd, word));
        return at === key || at.startsWith(`${key}/`);
      }));
  };
  const told = closed.filter(({ path, at }) => tells(path) || at !== undefined && closedPathKey(at) !== closedPathKey(path) && tells(at));
  const rules = told.flatMap(({ rule, path }) => rule === undefined ? [] : [t("sandboxPolicy.closedFileNamed", { rule, path: native(path) })]);
  const secrets = told.filter(({ rule }) => rule === undefined).map(({ path }) => win32.relative(cwd, native(path)));
  if (secrets.length > 0) return [...rules, t("sandboxPolicy.secretFilesClosed", { paths: secrets.join(", ") })];
  return project === undefined || rules.length > 0 ? rules : closedSecretNotices(output, cwd, project, failed, false);
}

/** Whether a text holds this path and not only the beginning of a longer name, or for a relative one the end of another path. */
function namesPath(text: string, path: string, relative = false): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    if (!/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(text.slice(at + path.length, at + path.length + 2))
      && (!relative || /(?:^|[\s'"`(=])(?:\.\/)?$/u.test(text.slice(Math.max(0, at - 3), at)))) return true;
  }
  return false;
}

function wordsOf(line: string): readonly string[] {
  return [...[...line.matchAll(/'([^']+)'|"([^"]+)"/gu)].map(match => match[1] ?? match[2] ?? ""), ...line.split(/:\s+|\s+/u)]
    .map(word => word.replace(/^['"`(]+|['"`),.:;]+$/gu, "")).filter(word => word !== "" && !word.includes("\0"));
}
