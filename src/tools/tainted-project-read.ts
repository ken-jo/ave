import { caseFoldForMatch, foldCanonicalPathSeparators, protectedControlEntryFor } from "../permissions/sensitive-paths.js";
import { onlyFileReads, onlyReadContent, type TurnContent } from "../shared/turn-content.js";
import { areProjectWriteTargetsInside } from "./project-write-scope.js";
import type { ToolSource } from "./types.js";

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
  content: TurnContent | undefined;
  floorCode: string | undefined;
  toolName: string;
  source: ToolSource;
  category: string;
  targetsClear: () => boolean;
}): boolean {
  return input.source === "builtin" && input.category === "read"
    && (TAINTED_PROJECT_READ_TOOLS.has(input.toolName) || (input.content?.speaks === "schedule" || onlyFileReads(input.content)) && OWN_READS_PROJECT_READ_TOOLS.has(input.toolName))
    && onlyReadContent(input.content) && input.floorCode === undefined && input.targetsClear();
}
