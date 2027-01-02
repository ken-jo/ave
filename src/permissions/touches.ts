import type { PermissionDecisionRequest } from "./decision-pipeline.js";
import { criticalDeleteTargetFor, escapesThroughLink, type PermissionPathEvidence } from "./sensitive-paths.js";
import { protectedEntryInSession } from "./stage-workspace-binding.js";

/*
 * The one judge for what a call touches: a path it reads, writes or deletes, whether a file tool or a command names it.
 * It is given the evidence and never makes it. The evidence says what the disk holds now, so it is made anew for each decision.
 */

type Spelled = Pick<PermissionPathEvidence, "lexical" | "canonical" | "runtimePath">;

const spellingsOf = (path: Spelled): readonly string[] => [path.lexical, path.canonical, path.runtimePath ?? path.canonical];

/** A spelling of the path names a protected entry; in the workspace of the session's own stage only the names below it count. The evidence says this for writes only. */
export function namesProtected(path: Spelled, sessionId?: string): boolean {
  return spellingsOf(path).some((spelling) => protectedEntryInSession(sessionId, spelling) !== undefined);
}

/** Every spelling lies in one of the folders. */
export function liesIn(path: Spelled, folders: readonly ((path: string) => boolean)[]): boolean {
  return spellingsOf(path).every((spelling) => folders.some((contains) => contains(spelling)));
}

/** No secret, no protected entry and no link out of the project. */
export function isPlainTouch(touch: PermissionPathEvidence): boolean {
  return touch.secret === null && !touch.protectedControl && !escapesThroughLink(touch);
}

/** A plain path of the project, by every spelling it resolved to. */
export function isPlainProjectPath(touch: PermissionPathEvidence, contains: (path: string) => boolean): boolean {
  return isPlainTouch(touch) && !touch.projectEscape && liesIn(touch, [contains]) && !namesProtected(touch);
}

export interface TouchFindings {
  admissionDenial?: NonNullable<PermissionDecisionRequest["admissionDenial"]>;
  /** The first reason in the order of the paths, and for one path: deletion of a root, a way out of the project, a protected entry. */
  floor?: NonNullable<PermissionDecisionRequest["floor"]>;
  readsSecret: boolean;
  protectedEntry?: string;
  secretPattern?: string;
}

export function judgeTouches(touches: readonly PermissionPathEvidence[], { escapeReason, deleteRoots = [], inspectHostFiles, leaves = () => false }: {
  escapeReason: string;
  deleteRoots?: readonly string[];
  inspectHostFiles?: boolean;
  /** A folder limit of the route itself. */
  leaves?: (touch: PermissionPathEvidence) => boolean;
}): TouchFindings {
  const found: TouchFindings = { readsSecret: false };
  for (const touch of touches) {
    if (touch.admissionDenial) found.admissionDenial ??= { code: "credential-store", reason: touch.admissionDenial };
    const root = touch.deleteIntent ? criticalDeleteTargetFor(touch, deleteRoots, { inspectHostFiles }) : undefined;
    if (root) found.floor ??= { code: "critical-delete", reason: root, target: root };
    if (escapesThroughLink(touch) || leaves(touch)) found.floor ??= { code: "project-escape", reason: escapeReason };
    if (touch.protectedControl) {
      found.floor ??= { code: "protected-path", reason: touch.protectedControl };
      found.protectedEntry ??= touch.protectedControl;
    }
    if ((touch.effect === "read" || touch.renamed) && touch.secret !== null) {
      found.readsSecret = true;
      found.secretPattern ??= touch.secret;
    }
  }
  return found;
}
