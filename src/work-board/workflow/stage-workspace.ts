import type { RunWorkspace, TemplateStage } from "../../shared/workflow-template-types.js";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { JoinConflict } from "./shipped-shapes.js";

/** `projectRoot`: the project the caller has the run open on, as the caller holds it now; none for a run of no project, and none
 * when the call is made for a run nobody has open. A provider checks what its own record says of the project against it. */
export interface RunRef { itemId: number; runId: string; runKey: string; projectRoot?: string; provisional?: true }
interface StageWorkspace { root: string; kind: "git" | "folder"; baseCommit?: string }
/** Every code a workspace provider refuses with; each has its text in the catalogs. */
export const WORKSPACE_REFUSALS = [
  "workspace-unavailable", "home-boundary-unverified", "git-unavailable", "inputs-need-project", "seed-too-large", "seed-unreadable", "identity-missing", "volume-unsupported",
] as const;
type WorkspaceRefusal = typeof WORKSPACE_REFUSALS[number];

/** What the host's run file named for a run when its record went: its project root, and the item it was a run of. */
export interface RemovedRunProject { projectRoot: string; itemId: number }

/** Boot cleanup for unaccepted starts. Completion requires a verified absence of the owned workspace. */
interface ProvisionalWorkspaceRecovery {
  projects: ReadonlyMap<string, RemovedRunProject>;
  onVerified(runId: string): void;
}

/** Where a run's stages work. Every stage child gets its own folder under the run root; there is no shared-folder mode. */
export interface StageWorkspaceProvider {
  /** Once, at start. */
  open(run: RunRef, projectRoot: string | undefined): Promise<{ ok: true; workspace: RunWorkspace } | { ok: false; code: WorkspaceRefusal }>;
  /** Reopens the same workspace for a run/stage/attempt; repetition never creates another attempt.
   * A queued launch can expire before or during preparation. */
  prepare(run: RunRef, stage: TemplateStage, attempt: number, isCurrent?: () => boolean): Promise<{
    ok: true; workspace: StageWorkspace; seedFailures?: WorktreeSeedFailure[];
    writers?: { start(): Promise<void>; drained(): Promise<void> };
  } | { ok: false; code: WorkspaceRefusal }>;
  /** Freeze one immutable result for the passed attempt. Repetition returns the same seal, without another snapshot.
   * A non-idempotent implementation must commit its receipt atomically with the freeze. */
  seal(run: RunRef, stageId: string, attempt?: number): Promise<{ ok: true; sealCommit?: string; seedFailures?: WorktreeSeedFailure[] } | { ok: false; code: WorkspaceRefusal }>;
  /** Install one immutable result per run/join from the stage seals; repetition returns that result without another merge.
   * A non-idempotent implementation must commit its receipt atomically with the integration. The engine passes the run's `authority`
   * (WorkBoardStore.runAuthority): queued behind other calls of the run, the integration rejects with its reason, merging and collecting
   * nothing, when it is revoked by the time the call starts. */
  integrate(run: RunRef, joinId: string, stageIds: readonly string[], authority?: AbortSignal): Promise<{ ok: true } | { ok: false; conflict: JoinConflict }>;
  /** Open the checked, owned Git join folder while serialized with workspace mutations. */
  openJoinFolder(run: RunRef, open: (path: string) => Promise<boolean>): Promise<boolean>;
  /** Stage folders only; the run branch and the output folder stay. Already absent folders are a no-op. A git run is released only
   * with its project open (`run.projectRoot`): without it nothing of the run is touched. */
  release(run: RunRef, stageIds: readonly string[] | "all", isCurrent?: () => boolean): Promise<void>;
  /** Everything left under the run root, the output folder included, of each run that has no record and whose item is gone. A run
   * whose item is still listed keeps its output folder whether or not its record stays. The run branch stays. `projects` gives,
   * by run id, what the host's run file named for a run when its record went; a git run is taken apart only against that root, as
   * in `sweep`, and one with none is left whole, with a warning. Resolves to the ids of the runs it took in hand, taken apart or
   * left whole, and of the runs in `projects` that have no folder left: what `projects` held for them has been used. A run has no
   * folder left when every level was listed and no folder that could not be read carries the name its item and id give.
   * `waits` is asked of a run just before it would be taken in hand: a run it answers true for is left to a later discard, untold. */
  discard(projects: ReadonlyMap<string, RemovedRunProject>, waits?: (runId: string) => boolean): Promise<readonly string[]>;
  /** Boot: drop what no active run owns, and with it what `discard` would remove. An active run loses only what a stop during a
   * seeding left of its ignore matcher. `projects` gives, by run id, the project root the host's own run state names for a run; a
   * git run is taken apart only against that root, and one with none is left whole, with a warning. Nothing a run folder holds is
   * ever taken for it. 'recovery' additionally authorizes dropping an unaccepted start's output and reports verified cleanup. */
  sweep(activeRunIds: readonly string[], projects?: ReadonlyMap<string, string>, recovery?: ProvisionalWorkspaceRecovery): Promise<void>;
}
