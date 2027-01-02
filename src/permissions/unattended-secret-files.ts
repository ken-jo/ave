import { lstatSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../i18n/index.js";
import { foldersAbove, withoutSharedTemporaryFolders, type LockedFolders } from "./closed-file-folders.js";
import { lookThrough, newLookUpRound } from "./kept-pattern-look-up.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { TEST_FOLDER_NAMES } from "../shared/test-folder-names.js";
import { atOrUnder } from "./mxc-posix.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { refusedPaths } from "./rules/scoped-rule-matcher.js";
import { isSensitivePath } from "./sensitive-paths.js";

/** Whether the isolation closes secret files to programs with nobody there. Windows opens here, once its container closes them too. */
export const isolationClosesSecretFiles = (platform: NodeJS.Platform | undefined): boolean => platform === "darwin" || platform === "linux";

export const KEY_FILE_NAMES = ["id_rsa", "id_dsa", "id_ed25519", "id_ecdsa"] as const;
const SECRET_NAMES = new RegExp(`^(?:\\.env(?:\\..*)?|${KEY_FILE_NAMES.join("|")}|.*\\.(?:pem|key))$`, "iu");
/** More keys than this would outgrow the profile of macOS. */
const MAX_KEY_PATHS = 400;

/** What a command may not read while nobody is there to agree. The names of `.env` files and of `KEY_FILE_NAMES` are closed anywhere. */
export interface ClosedSecretFiles {
  readonly project: string;
  /** Every file it closes now in the project and the write folders. */
  readonly files: readonly string[];
  /** Those of them named `*.pem` or `*.key`, which are closed for the private key they hold and never for the name alone. */
  readonly keyFiles: readonly string[];
  /** The folders above the key files: moved into a folder named for tests, or elsewhere, the keys would be open. */
  readonly locked: LockedFolders;
  /** The folders above all of them, to say why one could not be moved: Linux holds these too. */
  readonly held: LockedFolders;
}

function inTestFolder(path: string, project: string): boolean {
  const names = posix.relative(project, path).split("/").slice(0, -1);
  return names[0] !== ".." && names.some(name => TEST_FOLDER_NAMES.some(test => test === name.toLowerCase()));
}

function* secretNamesIn(folders: Iterable<readonly [folder: string, names: readonly string[] | undefined]>): Generator<undefined, readonly string[], undefined> {
  const found: string[] = [];
  for (const [folder, names] of folders) {
    for (const name of names ?? []) if (SECRET_NAMES.test(name)) found.push(posix.join(folder, name));
    yield;
  }
  return found;
}

/** Refuses the start when the files are too many or cannot all be looked at: a guess by name would close certificates too. */
export async function closedSecretFiles(project: string, writes: readonly string[], signal: AbortSignal): Promise<ClosedSecretFiles> {
  const roots = new Set([project, ...withoutSharedTemporaryFolders(writes)]), round = newLookUpRound();
  try {
    const found: [string, string][] = [];
    for (const root of roots) for (const path of await lookThrough(root, "secret names", signal, round, secretNamesIn)) found.push([root, path]);
    // A folder may have such a name too, as the `.env` of a Python environment.
    const closed = withLocalityDecision(() => found.filter(([, path]) => isClosedSecretFile(path, project) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false));
    const keys = closed.filter(([, path]) => !isEnvName(path));
    const byContent = [...new Set(keys.map(([, path]) => path).filter(path => /\.(?:pem|key)$/iu.test(path)))];
    if (byContent.length > MAX_KEY_PATHS) throw new Error(t("sandboxPolicy.tooManySecretFiles"));
    return { project, files: [...new Set(closed.map(([, path]) => path))], keyFiles: byContent, locked: foldersAbove(keys.map(([root, path]) => ({ root, path })), []), held: foldersAbove(closed.map(([root, path]) => ({ root, path })), []) };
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
    const root = [project, ...writes].find(each => atOrUnder(path, each, false));
    for (let above = posix.dirname(path); root !== undefined && above !== root && above !== "/"; above = posix.dirname(above)) mounts.add(above);
  }
  if (mounts.size > left) throw new Error(t("sandboxPolicy.tooManySecretFiles"));
  return { rows: files.map(path => policyFloorRow(path, "denied", "user-deny", true)), mounts: mounts.size };
}

function isEnvName(path: string): boolean {
  return /^\.env(?:\.|$)/iu.test(posix.basename(path));
}

/** Whether the isolation closes this path while nobody is there. */
export function isClosedSecretFile(path: string, project: string): boolean {
  const pattern = isSensitivePath(path, "read");
  if (pattern === null) return false;
  const name = posix.basename(path).toLowerCase();
  if (isEnvName(path)) return true;
  return (KEY_FILE_NAMES.some(key => key === name) || /\.(?:pem|key)$/u.test(name)) && !inTestFolder(path, project);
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
  const relative = posix.relative(cwd, path);
  return relative.startsWith("../") ? path : relative;
}

function closedNamesIn(folder: string, project: string): readonly string[] {
  try { return readdirSync(folder).filter(name => name.toLowerCase().startsWith(".env") && isClosedSecretFile(posix.join(folder, name), project)).sort(); }
  catch { return []; }
}
