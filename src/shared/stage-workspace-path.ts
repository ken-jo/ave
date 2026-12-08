export const PROJECT_HASH_ALPHABET = "abcdefghijklmnop";

export function isStageId(value: unknown): value is string { return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value); }

/** Project segments for new runs and for existing runs that can still prepare stages. */
export function isStageWorkspaceProjectSegment(segment: string): boolean {
  if (/^board-[1-9][0-9]*$/u.test(segment) && Number.isSafeInteger(Number(segment.slice("board-".length)))) return true;
  if (/^workspace_[a-p]{16}$/u.test(segment)) return true;
  // A resumed run prepares stages in the owned folder located through its workspace record.
  return /^workspace_[0-9a-f]{16}$/u.test(segment)
    || (segment.length <= 24 + 1 + 8 && /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$/u.test(segment));
}
