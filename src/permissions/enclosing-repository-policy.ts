import { posix, win32 } from "node:path";

type GitMetadataExtent = "literal" | "subtree";

interface GitMetadataControl {
  readonly name: string;
  readonly extent: GitMetadataExtent;
}

interface EnclosingGitControl {
  readonly path: string;
  readonly extent: GitMetadataExtent;
}

// Exact controls from the Git 2.56 repository layout and names read by its binary.
const GIT_CONTROL_NAMES: readonly (readonly [string, GitMetadataExtent])[] = [
  ["config", "literal"],
  ["config.worktree", "literal"],
  ["hooks", "subtree"],
  ["info", "subtree"],
  ["objects/info", "subtree"],
  ["description", "literal"],
  ["shallow", "literal"],
  ["commondir", "literal"],
  ["gitdir", "literal"],
  ["modules", "subtree"],
  ["branches", "subtree"],
  ["remotes", "subtree"],
  ["worktrees", "subtree"],
  ["rebase-merge", "subtree"],
  ["rebase-apply", "subtree"],
  ["sequencer", "subtree"],
  ["rr-cache", "subtree"],
  ["common", "subtree"],
  ["BISECT_ANCESTORS_OK", "literal"],
  ["BISECT_EXPECTED_REV", "literal"],
  ["BISECT_FIRST_PARENT", "literal"],
  ["BISECT_HEAD", "literal"],
  ["BISECT_LOG", "literal"],
  ["BISECT_NAMES", "literal"],
  ["BISECT_RESET_WHEN_FOUND", "literal"],
  ["BISECT_RUN", "literal"],
  ["BISECT_START", "literal"],
  ["BISECT_TERMS", "literal"],
  ["NOTES_MERGE_PARTIAL", "subtree"],
  ["NOTES_MERGE_REF", "literal"],
  ["NOTES_MERGE_WORKTREE", "subtree"],
  ["MERGE_RR", "literal"],
  ["MERGE_AUTOSTASH", "literal"],
  ["SQUASH_MSG", "literal"],
  ["gc.pid", "literal"],
  ["gc.log", "literal"],
  ["objects/maintenance.lock", "literal"],
  ["fsmonitor--daemon.ipc", "literal"],
  ["fsmonitor--daemon", "subtree"],
];

export const ENCLOSING_GIT_DENIES: readonly GitMetadataControl[] = GIT_CONTROL_NAMES.flatMap(([name, extent]) => [
  { name, extent },
  { name: `${name}.lock`, extent: "literal" },
]);

const COMMON_FILE_SLOTS = ["packed-refs"] as const;
const WORKTREE_FILE_SLOTS = [
  "index", "HEAD", "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE",
  "AUTO_MERGE", "CHERRY_PICK_HEAD", "REVERT_HEAD",
] as const;
const COMMON_SUBTREE_SLOTS = ["objects", "refs", "logs", "reftable"] as const;

function fileAndLock(name: string): readonly string[] {
  return [name, `${name}.lock`];
}

/** Metadata rows for a layout whose roots and routing have already been verified. */
export function enclosingGitMetadataRows(gitdir: string, common: string, hookTargets: readonly string[]) {
  const { dirname, isAbsolute, join, relative } = posix.isAbsolute(gitdir) ? posix : win32;
  const linked = gitdir !== common;
  const worktrees = join(common, "worktrees");
  if (linked && dirname(gitdir) !== worktrees) throw new Error("Invalid active worktree entry");
  const controls: EnclosingGitControl[] = [];
  for (const root of new Set([gitdir, common])) {
    for (const { name, extent } of ENCLOSING_GIT_DENIES) {
      if (linked && root === common && name === "worktrees") continue;
      controls.push({ path: join(root, name), extent });
    }
    controls.push({ path: join(root, "ave-pins"), extent: "subtree" });
  }
  if (linked) {
    controls.push({ path: join(gitdir, "ave.id"), extent: "literal" });
    for (const name of WORKTREE_FILE_SLOTS.flatMap(fileAndLock)) {
      controls.push({ path: join(common, name), extent: "literal" });
    }
  }
  for (const path of hookTargets) controls.push({ path, extent: "subtree" });
  const compacted = controls.filter((control, index) => !controls.some((other, otherIndex) => {
    if (control.path === other.path) return control.extent === other.extent ? otherIndex < index : other.extent === "subtree";
    if (other.extent !== "subtree") return false;
    const suffix = relative(other.path, control.path);
    return suffix !== "" && !isAbsolute(suffix) && !/^\.\.(?:[/\\]|$)/u.test(suffix);
  }));
  return {
    writableRoots: linked ? [common, gitdir] : [common],
    readonlyCarrier: linked ? worktrees : undefined,
    controls: compacted,
    fileSlots: [
      ...COMMON_FILE_SLOTS.flatMap(fileAndLock).map((name) => join(common, name)),
      ...WORKTREE_FILE_SLOTS.flatMap(fileAndLock).map((name) => join(gitdir, name)),
    ],
    subtreeSlots: COMMON_SUBTREE_SLOTS.map((name) => join(common, name)),
  };
}

export type EnclosingGitMetadataRows = ReturnType<typeof enclosingGitMetadataRows>;
