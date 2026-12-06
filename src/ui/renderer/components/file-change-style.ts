import type { WorkspaceFileItem } from "../preview/preview-targets.js";

export const FILE_CHANGE_ADDED_CLASS = "text-file-add-fg";
export const FILE_CHANGE_REMOVED_CLASS = "text-file-delete-fg";
export const SESSION_FILE_BADGE_CLASS = "bg-file-session-bg text-file-session-fg";
export const FILE_CHANGE_FOLDER_BADGE_CLASS = "bg-file-modify-bg text-file-modify-fg";
export const FILE_CHANGE_SELECTED_CLASS = "bg-file-selection-bg text-foreground";
export function fileChangeLetter(operation: WorkspaceFileItem["operation"]): string {
  return operation === "create" ? "A" : operation === "delete" ? "D" : operation === "move" ? "R" : "M";
}
export function fileChangeBadgeClass(operation: WorkspaceFileItem["operation"]): string {
  return operation === "create" ? "bg-file-add-bg text-file-add-fg"
    : operation === "delete" ? "bg-file-delete-bg text-file-delete-fg"
      : operation === "move" ? SESSION_FILE_BADGE_CLASS : FILE_CHANGE_FOLDER_BADGE_CLASS;
}
