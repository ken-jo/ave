import { useEffect, useId, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AveApi, ApprovalRequest } from "../../types.js";
import type { WorkBoardToolApprovalSurface, WorkItemResolved } from "../../../../shared/work-board-types.js";
import { isWorkBoardToolApprovalSurface } from "../../../../shared/work-board-types.js";
import { useApprovalSurface } from "../../hooks/use-approval.js";
import { parksConversationTurn } from "../chat-group-session-registry.js";
import { workflowOutputSessionPrefix } from "../../../../shared/workflow-run-view.js";
import { projectRootEquals } from "../../../../shared/project-identity.js";
import type { RunStateMap } from "../../hooks/use-work-board-run.js";

/** The setting's contract default: `DEFAULT_SETTINGS.workBoard.toolApprovalSurface`. Settings normalization guarantees a stored value, so
 * this is used only before the first read answers or when it could not be made. */
const DEFAULT_TOOL_APPROVAL_SURFACE: WorkBoardToolApprovalSurface = "chat";

/** Where this board draws its runs' tool approvals, read from settings and kept current as they change. */
export function useToolApprovalSurface(api: AveApi): WorkBoardToolApprovalSurface {
  const [surface, setSurface] = useState<WorkBoardToolApprovalSurface>(DEFAULT_TOOL_APPROVAL_SURFACE);
  useEffect(() => {
    if (typeof api.getSettings !== "function") return undefined;
    let active = true;
    let receivedUpdate = false;
    const apply = (value: unknown) => {
      if (!active) return;
      if (!isWorkBoardToolApprovalSurface(value)) {
        throw new Error(`settings carried an invalid workBoard.toolApprovalSurface: ${String(value)}`);
      }
      setSurface(value);
    };
    const unsubscribe = typeof api.onSettingsUpdated === "function"
      ? api.onSettingsUpdated((settings) => {
        receivedUpdate = true;
        apply(settings.workBoard?.toolApprovalSurface);
      })
      : () => {};
    void api.getSettings().then(
      (settings) => {
        if (!receivedUpdate) apply(settings.workBoard?.toolApprovalSurface);
      },
      (err: unknown) => {
        // A failed read keeps the contract default; the card is drawn either way.
        console.warn("[work-board] could not read the tool approval setting", err);
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);
  return surface;
}

/** One approval lane of a run: the requests of one template stage, head first, or of the run itself when no stage is named. */
export interface StageApprovalLane {
  /** The stage the host derived for the requests (`ApprovalRequest.runStage`), or null for a run that has no stages. */
  readonly stage: { readonly stageId: string; readonly stageName: string } | null;
  readonly requests: readonly ApprovalRequest[];
}

/** A run's requests split into one lane per stage, in the order each stage first asked. Parallel stages each keep their own head card,
 * so answering one stage never waits behind another's. */
export function stageApprovalLanes(requests: readonly ApprovalRequest[]): readonly StageApprovalLane[] {
  const lanes = new Map<string | null, { stage: StageApprovalLane["stage"]; requests: ApprovalRequest[] }>();
  for (const request of requests) {
    const stage = request.runStage === undefined ? null : { stageId: request.runStage.stageId, stageName: request.runStage.stageName };
    const key = stage?.stageId ?? null;
    const lane = lanes.get(key) ?? { stage, requests: [] };
    lane.requests.push(request);
    lanes.set(key, lane);
  }
  return [...lanes.values()];
}

export interface BoardApprovals {
  /** The requests this board draws, per item, head first. */
  byItem: ReadonlyMap<number, readonly ApprovalRequest[]>;
  /** Pending output approvals are visible on the board even when another surface owns the card. */
  pendingOutputItemIds: ReadonlySet<number>;
  /** Answer the head of `itemId`'s requests through the window's one signed decision path. */
  surface: ReturnType<typeof useApprovalSurface>;
}

export function workBoardApprovalMatchesProject(
  route: NonNullable<ApprovalRequest["workBoardProjectApproval"]>, scopeRoot: string | undefined, isDefault: boolean,
): boolean {
  return scopeRoot !== undefined && (route.projectRoot === undefined ? isDefault : projectRootEquals(route.projectRoot, scopeRoot));
}

/**
 * The tool approvals parked for board items (a run's approval held until the user opens its project), by item, in the window
 * queue's order: one project's, or every project's for an all-projects view. Every host of the 확인 필요 stack (the board, the project home) counts and draws the same set, so the
 * two never disagree on how many decisions wait.
 */
export function parkedApprovalsByItem(
  queue: readonly ApprovalRequest[], scope: { allProjects: true } | { allProjects: false; scopeRoot: string | undefined; isDefault: boolean },
): Map<number, ApprovalRequest[]> {
  const byItem = new Map<number, ApprovalRequest[]>();
  for (const request of queue) {
    const route = request.workBoardProjectApproval;
    if (!route?.parked) continue;
    if (!scope.allProjects && !workBoardApprovalMatchesProject(route, scope.scopeRoot, scope.isDefault)) continue;
    const requests = byItem.get(route.itemId) ?? [];
    requests.push(request);
    byItem.set(route.itemId, requests);
  }
  return byItem;
}

/**
 * Claim the tool approvals of this board's runs. A run's children are listed sessions that no tile can open (their transcripts live in
 * the subagent store), so without a claim their cards park behind a row dot with no surface to draw them. The board claims every phase
 * child it knows of, in both approval modes; the window's routing then holds those requests off the focused pane's lane, and the board
 * draws them: in the run's step panel ("chat") or over the board ("dialog"). Only the place changes; the request, its verdict path and
 * the decision stay the window's.
 */
export function useBoardApprovals(
  items: readonly WorkItemResolved[], runState: RunStateMap, scopeRoot: string | undefined, isDefault: boolean, openRun?: WorkItemResolved,
): BoardApprovals {
  const surface = useApprovalSurface();
  const { claims, queue } = surface;
  const surfaceId = `work-board:${useId()}`;

  const pendingOutputItemIds = useMemo(() => {
    const pending = new Set<number>();
    for (const item of items) {
      if (!item.runId) continue;
      const prefix = workflowOutputSessionPrefix(item.id, item.runId);
      if (queue.some(request => parksConversationTurn(request) && request.sessionId?.startsWith(prefix))) pending.add(item.id);
    }
    return pending;
  }, [items, queue]);

  // Session → item, for the children of the items this board lists. The run state also holds runs of items another project's board lists
  // (progress is window-wide); claiming those would hold their cards off the lane with no card here to draw them.
  const sessionToItem = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of items) {
      if (item.runSessionId) map.set(item.runSessionId, item.id);
      for (const id of runState[item.id]?.sessionIds ?? []) map.set(id, item.id);
    }
    const outputPrefix = openRun?.runId ? workflowOutputSessionPrefix(openRun.id, openRun.runId) : undefined;
    for (const request of queue) {
      if (openRun && outputPrefix && request.sessionId?.startsWith(outputPrefix)) {
        map.set(request.sessionId, openRun.id);
        continue;
      }
      const route = request.workBoardProjectApproval;
      if (!route || route.parked || request.sessionId === undefined) continue;
      const inScope = workBoardApprovalMatchesProject(route, scopeRoot, isDefault);
      if (inScope && items.some(item => item.id === route.itemId)) map.set(request.sessionId, route.itemId);
      else map.delete(request.sessionId);
    }
    return map;
  }, [items, runState, queue, scopeRoot, isDefault, openRun]);
  const signature = [...sessionToItem.keys()].sort().join("\n");

  // Re-claim whenever the set changes: the claim's version bump re-renders the window's routing, so a request that arrived before its
  // session was known moves off the lane at once instead of being drawn twice.
  useLayoutEffect(() => {
    const owned = new Set(signature === "" ? [] : signature.split("\n"));
    return claims.claim(surfaceId, (sessionId) => owned.has(sessionId));
  }, [claims, surfaceId, signature]);

  const claimsVersion = useSyncExternalStore(claims.subscribe, claims.readVersion);
  const byItem = useMemo(() => {
    void claimsVersion;
    const map = new Map<number, ApprovalRequest[]>();
    for (const request of queue) {
      if (request.workBoardProjectApproval?.parked || request.sessionId === undefined || !parksConversationTurn(request)) continue;
      const itemId = sessionToItem.get(request.sessionId);
      // Another board (a second pane) may hold the claim; only the owner draws.
      if (itemId === undefined || claims.ownerOf(request.sessionId) !== surfaceId) continue;
      const list = map.get(itemId) ?? [];
      list.push(request);
      map.set(itemId, list);
    }
    return map;
  }, [queue, sessionToItem, claims, surfaceId, claimsVersion]);

  return { byItem, pendingOutputItemIds, surface };
}
