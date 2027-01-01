import { readdirSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../i18n/index.js";
import { foldersAbove, type LockedFolders } from "./closed-file-folders.js";
import { lookUpPattern, type FolderStamps } from "./kept-pattern-look-up.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { TEST_FOLDER_NAMES } from "../shared/test-folder-names.js";
import { refusedPaths } from "./rules/scoped-rule-matcher.js";
import { isSensitivePath } from "./sensitive-paths.js";

export const KEY_FILE_NAMES = ["id_rsa", "id_dsa", "id_ed25519", "id_ecdsa"] as const;
/** More keys than this are closed by their ending instead of one by one. */
const MAX_KEY_PATHS = 200;

/** What a command may not read while nobody is there to agree. The names of `.env` files and of `KEY_FILE_NAMES` are closed anywhere. */
export interface ClosedSecretFiles {
  readonly project: string;
  /** `*.pem` and `*.key` files that hold a private key, or undefined when they could not all be looked at: then every such name in the project is closed. */
  readonly keyFiles: readonly string[] | undefined;
  /** The folders above the key files: moved into a folder named for tests, or elsewhere, the keys would be open. */
  readonly locked: LockedFolders;
}

function inTestFolder(path: string, project: string): boolean {
  const names = posix.relative(project, path).split("/").slice(0, -1);
  return names[0] !== ".." && names.some(name => TEST_FOLDER_NAMES.some(test => test === name.toLowerCase()));
}

export async function closedSecretFiles(project: string, writes: readonly string[], signal: AbortSignal): Promise<ClosedSecretFiles> {
  const roots = [...new Set([project, ...writes])], seenNow: FolderStamps = new Map();
  try {
    const found: [string, string][] = [];
    for (const root of roots) {
      for (const name of ["*.pem", "*.key", ...KEY_FILE_NAMES]) {
        for (const path of await lookUpPattern(`${root}/**/${name}`, [root], signal, seenNow)) if (!inTestFolder(path, project)) found.push([root, path]);
      }
    }
    const keys = withLocalityDecision(() => found.filter(([, path]) => isSensitivePath(path, "read") !== null));
    const byContent = [...new Set(keys.map(([, path]) => path).filter(path => /\.(?:pem|key)$/iu.test(path)))];
    return { project, keyFiles: byContent.length > MAX_KEY_PATHS ? undefined : byContent, locked: foldersAbove(keys, []) };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "TimeoutError") return { project, keyFiles: undefined, locked: foldersAbove([], roots) };
    throw error;
  }
}

/** Whether the isolation closes this path while nobody is there. */
export function isClosedSecretFile(path: string, project: string): boolean {
  const pattern = isSensitivePath(path, "read");
  if (pattern === null) return false;
  const name = posix.basename(path).toLowerCase();
  if (name === ".env" || name.startsWith(".env.")) return true;
  return (KEY_FILE_NAMES.some(key => key === name) || /\.(?:pem|key)$/u.test(name)) && !inTestFolder(path, project);
}

/** What the result of a command says about secret files that its programs were refused. */
export function closedSecretNotices(output: string, cwd: string, project: string, failed: boolean): readonly string[] {
  return withLocalityDecision(() => {
    const named = [...new Set(refusedPaths(output, cwd).filter(path => isClosedSecretFile(path, project)).map(path => shownPath(path, cwd)))];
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
