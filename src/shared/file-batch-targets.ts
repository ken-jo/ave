/** Both directions use these names to keep persisted file operations and their model calls aligned. */
export const FILE_BATCH_READERS = {
  file: "read_file", document: "read_document", entries: "list_files", glob: "glob_files",
  grep: "grep_files", result: "read_tool_result_chunk", image: "view_image",
} as const;

export const FILE_BATCH_ACTIONS = {
  write: "write_file", open: "open_document", move: "move_file", delete: "delete_file", copy: "copy_path",
} as const;
