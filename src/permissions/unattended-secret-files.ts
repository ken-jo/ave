import { lstatSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../i18n/index.js";
import { atOrUnder, foldersAbove, withoutSharedTemporaryFolders, type LockedFolders } from "./closed-file-folders.js";
import { lookThrough, newLookUpRound, withSlashes, type LookUpRound } from "./kept-pattern-look-up.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { TEST_FOLDER_NAMES } from "../shared/test-folder-names.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { refusedPaths } from "./rules/scoped-rule-matcher.js";
import { createProtectedNameTest, createSensitivePathMatcher, isSensitivePath } from "./sensitive-paths.js";

export const KEY_FILE_NAMES = ["id_rsa", "id_dsa", "id_ed25519", "id_ecdsa"] as const;
/** More files closed by their path than this would outgrow the profile of macOS. */
const MAX_CLOSED_PATHS = 400;

/** What a command may not read or change while nobody is there to agree. The names of `.env` files and of `KEY_FILE_NAMES` are closed anywhere. */
export interface ClosedSecretFiles {
  readonly project: string;
  /** Every file it closes now in the project and the write folders. */
  readonly files: readonly string[];
  /** Those of them that macOS closes by their path: every one but the names above. A `*.pem` or `*.key` is closed for the private key it holds. */
  readonly byPath: readonly string[];
  /** The folders above all but the `.env` files: moved into a folder named for tests, or elsewhere, the keys would be open. */
  readonly locked: LockedFolders;
  /** The folders above all of them, to say why one could not be moved: Linux holds these too. */
  readonly held: LockedFolders;
}

function inTestFolder(path: string, project: string): boolean {
  const names = posix.relative(withSlashes(project), withSlashes(path)).split("/").slice(0, -1);
  return names[0] !== ".." && names.some(name => TEST_FOLDER_NAMES.some(test => test === name.toLowerCase()));
}

function* secretNamesIn(folders: Iterable<readonly [folder: string, names: readonly string[] | undefined]>): Generator<undefined, readonly string[], undefined> {
  const found: string[] = [], secret = createSensitivePathMatcher("read", undefined, undefined, { inspectKeyMaterial: false }), test = createProtectedNameTest();
  // Most names of a large project come many times, such as `index.js`.
  const known = new Map<string, boolean>(), named = (name: string): boolean => {
    const answer = known.get(name) ?? test(name);
    known.set(name, answer);
    return answer;
  };
  for (const [folder, names] of folders) {
    // In most folders only a file with a name of the list can be secret; in `.ssh` and the like every one is.
    const all = folder.split("/").some(named) && secret(posix.join(folder, "any")) !== null;
    for (const name of names ?? []) {
      if (!all && !named(name)) continue;
      const path = posix.join(folder, name);
      if (secret(path) !== null) found.push(path);
    }
    yield;
  }
  return found;
}

/** Refuses the start when the files are too many or cannot all be looked at: a guess by name would close certificates too. */
export async function closedSecretFiles(project: string, writes: readonly string[], signal: AbortSignal, round: LookUpRound = newLookUpRound()): Promise<ClosedSecretFiles> {
  const roots = new Set([withSlashes(project), ...withoutSharedTemporaryFolders(writes)]);
  try {
    const found: [string, string][] = [];
    for (const root of roots) for (const path of await lookThrough(root, "secret names", signal, round, secretNamesIn)) found.push([root, path]);
    // A folder may have such a name too, as the `.env` of a Python environment.
    const closed = withLocalityDecision(() => found.filter(([, path]) => isClosedSecretFile(path, project) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false));
    const keys = closed.filter(([, path]) => !isEnvName(path));
    const byPath = [...new Set(keys.map(([, path]) => path).filter(path => !KEY_FILE_NAMES.some(key => key === posix.basename(path).toLowerCase())))];
    if (byPath.length > MAX_CLOSED_PATHS) throw new Error(t("sandboxPolicy.tooManySecretFiles"));
    return { project, files: [...new Set(closed.map(([, path]) => path))], byPath, locked: foldersAbove(keys.map(([root, path]) => ({ root, path })), []), held: foldersAbove(closed.map(([root, path]) => ({ root, path })), []) };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "TimeoutError") throw new Error(t("sandboxPolicy.tooManySecretFiles"), { cause: error });
    throw error;
  }
}

/** The rows that close these files on Linux, which holds real paths only, and how many mounts they take with the folders above them. */
export function linuxSecretFileRows({ project, files }: ClosedSecretFiles, writes: readonly string[], left: number): { readonly rows: readonly PolicyFloorRow[]; readonly mounts: number } {
  const mounts = new Set(files);
  for (const path of files) {
    const root = [project, ...writes].find(each => atOrUnder(path, each));
    for (let above = posix.dirname(path); root !== undefined && above !== root && above !== "/"; above = posix.dirname(above)) mounts.add(above);
  }
  if (mounts.size > left) throw new Error(t("sandboxPolicy.tooManySecretFiles"));
  return { rows: files.map(path => policyFloorRow(path, "denied", "user-deny", true)), mounts: mounts.size };
}

function isEnvName(path: string): boolean {
  return /^\.env(?:\.|$)/iu.test(posix.basename(path));
}

/**
 * Whether the isolation closes this path while nobody is there: what Ave's own read tool holds for secret, but for two
 * answers of the owner (2027-01-02). Package managers read `.npmrc`, and the keys in a folder named for tests stay open.
 */
export function isClosedSecretFile(path: string, project: string): boolean {
  const name = posix.basename(withSlashes(path)).toLowerCase();
  if (name === ".npmrc" || isSensitivePath(path, "read") === null) return false;
  const key = KEY_FILE_NAMES.some(each => each === name) || /\.(?:pem|key)$/u.test(name);
  return !key || !inTestFolder(path, project);
}

/** What the result of a command says about secret files that its programs were refused. */
export function closedSecretNotices(output: string, cwd: string, project: string, failed: boolean, translated: boolean): readonly string[] {
  return withLocalityDecision(() => {
    const named = [...new Set(refusedPaths(output, cwd, translated).filter(path => isClosedSecretFile(path, project)).map(path => shownPath(path, cwd)))];
    if (named.length > 0) return [t("sandboxPolicy.secretFilesClosed", { paths: named.join(", ") })];
    // Many programs say only that a setting is missing. Name the files that could have held it.
    const near = failed ? closedNamesIn(cwd, project) : [];
    return near.length === 0 ? [] : [t("sandboxPolicy.secretFilesMayBeMissing", { paths: near.join(", ") })];
  });
}

function shownPath(path: string, cwd: string): string {
  const relative = posix.relative(withSlashes(cwd), withSlashes(path));
  return relative.startsWith("../") ? path : relative;
}

function closedNamesIn(folder: string, project: string): readonly string[] {
  try { return readdirSync(folder).filter(name => name.toLowerCase().startsWith(".env") && isClosedSecretFile(posix.join(folder, name), project)).sort(); }
  catch { return []; }
}
