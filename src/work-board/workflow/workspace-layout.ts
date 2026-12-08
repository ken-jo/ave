import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { isStageId } from "../template-graph.js";

/** `<aveHome>/worktrees/<project>/<run>/<stage>`: one folder per stage. The `_` names are host-only and can never be stage ids. */
export const WORKTREES_DIR = "worktrees";
export const JOIN_DIR = "_join";
export const OUT_DIR = "_out";
export const RUN_FILE = "_run.json";
/** The run folder's anchor: an empty file made with the folder and never changed, by which the record knows the folder is still the one it
 * was written in. Its pin is `<run>.pin` beside the run folder. */
export const RUN_MARK = "_run.id";
export const runPinOf = (slug: string): string => `${slug}.pin`;
/** The anchor the host makes in the admin folder git made for a run's worktree. Its pin is `<run>.<key>.pin` beside the run folder, or
 * in the repository's `PIN_DIR` for a repository on another device than the home. The sandbox write policy keeps both off a stage. */
export const ADMIN_MARK = "ave.id";
export const PIN_DIR = "ave-pins";
export const adminPinOf = (slug: string, key: string): string => `${slug}.${key}.pin`;
/** `_ignore-<random>`: an empty repository git's ignore matcher needs for a plain folder; one per seeding, there only while it runs. */
export const IGNORE_PREFIX = "_ignore-";
/** A matcher folder by its name, `_ignore` included: the one name an earlier build used, which a home carried over may still hold. */
export const isIgnoreFolder = (name: string): boolean => name === "_ignore" || name.startsWith(IGNORE_PREFIX);

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_HASH_ALPHABET = "abcdefghijklmnop";

const projectPathKey = (root: string): string => root.replace(/\\/g, "/").replace(/\/+$/u, "");

/** 12 characters of `[a-z0-9]`; the run id itself never enters a path or a branch name. */
const branchSlug = (runId: string): string => sha256(runId).slice(0, 12);

/** The run folder's name, 12 characters of `[a-z0-9]`: one per run of one item, so a run id named under another item is another folder. */
export function runSlug(itemId: number, runId: string): string {
  return sha256(`${itemId}\n${runId}`).slice(0, 12);
}

/** The stage id, which the template graph bounds to `^[a-z0-9][a-z0-9-]{0,31}$`. */
export function stageDirName(stageId: string): string {
  if (!isStageId(stageId)) throw new Error("stage id cannot name a workspace folder");
  return stageId;
}

export function runBranch(runId: string): string {
  return `ave/workflow/${branchSlug(runId)}`;
}

export function runRootOf(aveHome: string, canonicalProjectRoot: string | undefined, itemId: number, runId: string): string {
  // Encode each nibble as a letter so the project hash cannot form a digit run in approval text or tool output.
  const project = canonicalProjectRoot === undefined ? `board-${itemId}`
    : `workspace_${sha256(projectPathKey(canonicalProjectRoot)).slice(0, 16)
      .replace(/[0-9a-f]/gu, digit => PROJECT_HASH_ALPHABET[Number.parseInt(digit, 16)])}`;
  return join(aveHome, WORKTREES_DIR, project, runSlug(itemId, runId));
}

/** Project segments for new runs and for existing runs that can still prepare stages. */
export function isStageWorkspaceProjectSegment(segment: string): boolean {
  if (/^board-[1-9][0-9]*$/u.test(segment) && Number.isSafeInteger(Number(segment.slice("board-".length)))) return true;
  if (/^workspace_[a-p]{16}$/u.test(segment)) return true;
  // A resumed run prepares stages in the owned folder located through its workspace record.
  return /^workspace_[0-9a-f]{16}$/u.test(segment)
    || (segment.length <= 24 + 1 + 8 && /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$/u.test(segment));
}

/** Exact former paths, used when recognizing owned workspaces already on disk. */
export function legacyRunRootsOf(aveHome: string, canonicalProjectRoot: string, itemId: number, runId: string): string[] {
  const root = projectPathKey(canonicalProjectRoot);
  const name = basename(root).toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 24).replace(/-+$/u, "") || "project";
  const hash = sha256(root);
  const slug = runSlug(itemId, runId);
  return [
    join(aveHome, WORKTREES_DIR, `${name}-${hash.slice(0, 8)}`, slug),
    join(aveHome, WORKTREES_DIR, `workspace_${hash.slice(0, 16)}`, slug),
  ];
}
