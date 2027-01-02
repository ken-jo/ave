import { getDefaultWorkspaceRoot } from "../../main/default-workspace-root.js";
import { createLogger } from "../../lib/logger.js";
import { isAllReadOnlyVersion, qualifyUnattended } from "../../work-board/template-graph.js";
import { authoriseRunSource } from "../../work-board/workflow/run-authority.js";
import { assertPinnedVersion } from "../../work-board/workflow/stage-graph.js";
import { createPassConditionRegistry } from "../../work-board/workflow/stage-gates.js";
import type { WorkBoardStore } from "../../main/work-board-store.js";
import type { RemovedRun } from "../../main/workflow-run-store.js";
import type { WorkflowTemplateStore } from "../../main/workflow-template-store.js";
import { boardRunState } from "../../work-board/workflow/run-state.js";
import type { RemovedRunProject } from "../../work-board/workflow/stage-workspace.js";
import { createStageWorkspaceProvider, type StageWorkspaceOptions } from "../../work-board/workflow/stage-workspaces.js";
import { createRequestedOutputHooks, type GovernedOutputAdapter } from "../../work-board/workflow/requested-outputs.js";
import { createHostGit } from "../../work-board/workflow/host-git.js";
import { bindStageWorkspace, unbindStageWorkspace } from "../../permissions/stage-workspace-binding.js";
import type { PermissionManager } from "../../permissions/permission-manager.js";
import { createRunScopeHooks } from "../../permissions/run-scope.js";
import { getHostShellExecutionPlan, waitForShellRouteSettled, onSandboxStatusChanged } from "../../permissions/sandbox-capability.js";
import { programSearchPathPending } from "../../main/program-search-path.js";
import { getUnattendedPathReadRoots, protectedReadDenyMatcher } from "../../permissions/os-sandbox.js";
import { proveUnattendedIsolation } from "../../permissions/unattended-isolation.js";
import { policyHomeAnchors } from "../../shared/policy-home.js";
import { MAX_STAGE_TOOLCHAIN_ROOTS } from "../../shared/workflow-template-types.js";
import { activateUnattendedAdmission, reproveUnattendedStages, unattendedLaneHooks } from "../../permissions/unattended-lane-registry.js";
import type { ToolEffectResolver } from "../../permissions/tool-effect-evidence.js";
import type { StageRunEngineDeps } from "../../work-board/workflow/stage-run-engine.js";

const log = createLogger("ave");
/** How many removed records' projects are kept for a discard still to come; the oldest goes first. */
const KEPT_PROJECTS = 256;

type WorkflowEngineExtensions = Pick<
  StageRunEngineDeps,
  "runs" | "workspaceBinding" | "authoriseRunSource" | "passConditions" | "unattendedAllowed" | "lane" | "outputs" | "runScope"
> & { workspace: ReturnType<typeof createStageWorkspaceProvider> };

/** The stage scheduler's host dependencies. Run state
 * is the board store's covered run file. Every stage works in its own folder under the home's `worktrees`, bound to its session.
 * A run's "Allow for this run" grants and its stage sessions' reviewer
 * breakers are held by the permission manager and end as the run tells it. */
export function workflowEngineExtensions(store: WorkBoardStore, templates: Pick<WorkflowTemplateStore, "getAttachment" | "resolveVersion">, permissionManager: PermissionManager, outputAdapter: GovernedOutputAdapter, effects: ToolEffectResolver | null = null, seedPatterns?: StageWorkspaceOptions["seedPatterns"],
  scheduleChangesFiles: (scheduleId: string, projectRoot: string) => boolean = () => false): WorkflowEngineExtensions {
  const runs = boardRunState(store);
  // A run's output folder lives as long as its item. A record can go while its row is still listed (a later run superseded it and the
  // row's history let it go): that run's output stays until the row goes. A board that cannot be read removes nothing.
  const workspace = createStageWorkspaceProvider({ removable: () => store.runsWithoutItem(), seedPatterns });
  // The project of each run whose record this process saw go, as the run file last named it, with the run's item: a git run is taken
  // apart only against it, and its row may go after its record. An entry goes once a discard has used it or found no folder left of its run, and the
  // oldest goes when more than KEPT_PROJECTS wait. A run with none here (its record went in an earlier process, or its entry aged out) is left whole.
  const projects = new Map<string, RemovedRunProject>();
  const note = (runId: string, itemId: number, projectRoot: string): void => {
    projects.delete(runId);
    projects.set(runId, { projectRoot, itemId });
    for (const oldest of projects.keys()) {
      if (projects.size <= KEPT_PROJECTS) break;
      projects.delete(oldest);
    }
  };
  // The runs whose schedule's approved project is still being read.
  const unread = new Set<string>();
  // A row can also go when none of its runs has a record left to remove, so both a removed record and a removed row ask. One discard
  // runs at a time, and whatever asks meanwhile is answered by one more after it: a discard that began before a run's root was noted
  // would otherwise come to the run after a later one had used that root, and warn of a run with none.
  let running = false;
  let asked = false;
  const discard = (): void => {
    if (running) { asked = true; return; }
    running = true;
    // Only what this discard was given is used up by it: a root noted while it ran waits for the next.
    const given = new Map(projects);
    // A discard reads the stores after it was given its roots, and can so come to a run whose record went since. Such a run's root
    // is still being read, or was noted after: the run is left to the discard that removal asks for, which is given the root.
    const waits = (runId: string): boolean => unread.has(runId) || (projects.has(runId) && projects.get(runId) !== given.get(runId));
    void workspace.discard(given, waits)
      .then((taken) => { for (const runId of taken) if (projects.get(runId) === given.get(runId)) projects.delete(runId); })
      .catch((error: unknown) => log.warn("[workflow] a removed run's workspace was not discarded: %s", (error as Error).message))
      .finally(() => {
        running = false;
        if (!asked) return;
        asked = false;
        ask();
      });
  };
  // As the engine tells a run's project: the card's root for Create and run, the approved snapshot for a schedule. A card's root is
  // noted before anything is awaited, so a discard its row's removal asks for at once already has it. A schedule's is read first:
  // while such a read is open every discard waits for it, the one its row's removal asks for too, or that discard would find the
  // run with no root and leave it whole with a warning, only for the next to take it apart.
  const reading = new Set<Promise<void>>();
  // A read that failed says nothing of the project: the run waits, and the next removal reads it again.
  const failed = new Map<string, () => void>();
  const scheduled = (runId: string, itemId: number, attachmentId: string): void => {
    failed.delete(runId);
    const read = templates.getAttachment(attachmentId).then((attachment) => {
      const approved = attachment?.approvedScope;
      if (approved?.kind === "project") note(runId, itemId, approved.projectRoot);
      unread.delete(runId);
    }, (error: unknown) => {
      log.warn("[workflow] the schedule of removed run %s could not be read; its workspace waits: %s", runId, (error as Error).message);
      failed.set(runId, () => scheduled(runId, itemId, attachmentId));
    }).then(() => { reading.delete(read); });
    reading.add(read);
    unread.add(runId);
  };
  const ask = (): void => {
    if (reading.size === 0) discard();
    else void Promise.all(reading).then(ask);
  };
  const readFailedAgain = (): void => {
    for (const again of [...failed.values()]) again();
  };
  store.runs.onRunsRemoved = (removed: readonly RemovedRun[]) => {
    readFailedAgain();
    for (const { runId, itemId, runStartedBy: source } of removed) {
      if (source.kind === "schedule-attachment") scheduled(runId, itemId, source.attachmentId);
      else if (source.projectRoot !== undefined) note(runId, itemId, source.projectRoot);
    }
    ask();
  };
  store.onItemRemoved = () => {
    readFailedAgain();
    ask();
  };
  onSandboxStatusChanged(reproveUnattendedStages);
  return {
    runs,
    workspace,
    outputs: createRequestedOutputHooks(createHostGit(), outputAdapter, getDefaultWorkspaceRoot()),
    workspaceBinding: { bind: bindStageWorkspace, unbind: unbindStageWorkspace },
    authoriseRunSource,
    passConditions: createPassConditionRegistry(),
    unattendedAllowed: version => qualifyUnattended(version, effects),
    lane: {
      ...unattendedLaneHooks,
      admit: async ({ runKey, stageId, envelope, workspaceRoot, signal }) => {
        const unavailable = { ok: false, code: "lane-unavailable" } as const;
        const [, item, runId] = /^work-board:([1-9]\d*)#([^#]+)$/.exec(runKey) ?? [];
        const itemId = Number(item);
        if (!Number.isSafeInteger(itemId) || runId === undefined) return unavailable;
        try {
          const run = await runs.get(itemId, runId);
          if (!run || run.settled !== undefined || run.runStartedBy.kind !== "schedule-attachment") return unavailable;
          const version = await templates.resolveVersion(run.pin);
          assertPinnedVersion(version, run.pin);
          if (!envelope) return { ok: false, code: "envelope-missing" };
          if (isAllReadOnlyVersion(version)) return {
            ok: true,
            activate: () => activateUnattendedAdmission(runKey, stageId, { envelope, workspaceRoot }),
          };
          const attachment = await templates.getAttachment(run.runStartedBy.attachmentId);
          const scope = attachment?.approvedScope;
          const changesFiles = attachment && scope?.kind === "project" ? () => scheduleChangesFiles(attachment.scheduleId, scope.projectRoot) : undefined;
          // A pending container start check holds the proof (tree U3); past the bound its blocked plan proves nothing.
          await waitForShellRouteSettled(signal);
          await programSearchPathPending();
          let toolchainRoots: readonly string[] | undefined;
          const prove = () => {
            const plan = getHostShellExecutionPlan("default", "shell");
            try {
              const homes = policyHomeAnchors();
              const covered = protectedReadDenyMatcher();
              const proof = proveUnattendedIsolation({
                plan, envelope, workspaceRoot, home: homes[0], toolchainRoots: toolchainRoots ?? [],
                floorCovers: path => covered(path) !== undefined,
              });
              if (!proof.proven) return proof;
              toolchainRoots ??= getUnattendedPathReadRoots(homes, process.env.PATH ?? "");
              if (toolchainRoots.length > MAX_STAGE_TOOLCHAIN_ROOTS || toolchainRoots.some(root => root.length > 4096)) {
                return { proven: false, reason: "read-narrowing-unavailable" } as const;
              }
              return { proven: true, profile: {
                ...proof.profile, readDenyRoots: homes, readRoots: [workspaceRoot, ...envelope.readRoots, ...toolchainRoots],
                toolchainReadRoots: toolchainRoots,
              } } as const;
            } catch {
              return { proven: false, reason: "read-narrowing-unavailable" } as const;
            }
          };
          const proof = prove();
          if (!proof.proven) return { ok: false, code: "isolation-unproven", reason: proof.reason };
          return {
            ok: true,
            toolchainReadRoots: proof.profile.toolchainReadRoots,
            activate: () => activateUnattendedAdmission(runKey, stageId, {
              envelope, workspaceRoot, prove, ...(changesFiles ? { changesFiles } : {}),
            }),
          };
        } catch {
          return unavailable;
        }
      },
    },
    runScope: createRunScopeHooks(permissionManager),
  };
}
