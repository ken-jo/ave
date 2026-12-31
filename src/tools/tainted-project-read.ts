import { caseFoldForMatch, foldCanonicalPathSeparators, protectedControlEntryFor } from "../permissions/sensitive-paths.js";
import { isStagedTurnSource } from "../shared/staged-origins.js";
import { areProjectWriteTargetsInside } from "./project-write-scope.js";
import type { ToolSource, ToolTrustOrigin } from "./types.js";

// Rule "Tainted project read" in docs/architecture/permission-decision-tree.md.
const TAINTED_PROJECT_READ_TOOLS = new Set(["read_file", "grep_files", "list_files", "glob_files"]);
// Rule "Work after reading" in the same file: these ask again once web, extension or another agent's content is in the turn.
const OWN_READS_PROJECT_READ_TOOLS = new Set(["view_image", "read_document"]);

const fold = (path: string): string => caseFoldForMatch(foldCanonicalPathSeparators(path)).replace(/\/+$/u, "");

/** Every target lies inside a project root in both spellings, with no protected name (`.ave` included) below that root. */
export function areProjectReadTargetsClear(
  targets: readonly { filePath: string; canonicalPath: string }[],
  lexicalRoots: readonly string[],
  canonicalRoots: readonly string[],
  declaredPaths: readonly string[],
): boolean {
  if (!areProjectWriteTargetsInside(targets, lexicalRoots, canonicalRoots, declaredPaths)) return false;
  const belowRoots = (path: string, roots: readonly string[]): boolean => roots.map(fold).every((root) =>
    !(path === root || path.startsWith(`${root}/`))
    || protectedControlEntryFor(path.slice(root.length), (value) => value, { inspectHostFiles: false }) === undefined);
  return targets.every((target) => belowRoots(fold(target.filePath), lexicalRoots) && belowRoots(fold(target.canonicalPath), canonicalRoots));
}

/**
 * A built-in file read whose only extra principal is file content the turn already read, and whose targets are clear
 * project reads, may lift the other-principal floor; the permission manager re-checks its path evidence.
 */
export function isTaintedProjectReadExempt(input: {
  toolName: string;
  source: ToolSource;
  category: string;
  trustOrigin: ToolTrustOrigin | undefined;
  /** The turn's own built-in file reads are the only other content in it. */
  onlyFileReads: boolean;
  approvalReasonPrefix: string | undefined;
  overlayTriggerOrigin: string | null | undefined;
  /** A phone, share, bridge or job; the owner over their remote connection reads as at this computer. */
  remoteController: boolean;
  floorCode: string | undefined;
  targetsClear: () => boolean;
}): boolean {
  return input.source === "builtin" && input.category === "read"
    && (TAINTED_PROJECT_READ_TOOLS.has(input.toolName) || input.onlyFileReads && OWN_READS_PROJECT_READ_TOOLS.has(input.toolName))
    && input.trustOrigin === "file-content" && input.approvalReasonPrefix === undefined
    && !isStagedTurnSource(input.overlayTriggerOrigin) && !input.remoteController && input.floorCode === undefined
    && input.targetsClear();
}
