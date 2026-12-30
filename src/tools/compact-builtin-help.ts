import { t } from "../i18n/index.js";

/** Short descriptions for the model. Keep validation, defaults and execution on the registered tool. */
export function compactBuiltinHelp(name: string): {
  description: string;
  fields?: Readonly<Record<string, string>>;
} | undefined {
  switch (name) {
    case "session_tasks":
      return {
        description: t("be_compactBuiltin.tasks"),
        fields: {
          action: t("be_compactBuiltin.action"),
          steps: t("be_compactBuiltin.steps"),
          after: t("be_compactBuiltin.after"),
          index: t("be_compactBuiltin.index"),
          text: t("be_compactBuiltin.text"),
          status: t("be_compactBuiltin.status"),
        },
      };
    case "agent_spawn":
      return {
        description: t("be_compactBuiltin.spawn"),
        fields: {
          title: t("be_compactBuiltin.title"),
          agentName: t("be_compactBuiltin.agentName"),
          instructions: t("be_compactBuiltin.instructions"),
          sourceTools: t("be_compactBuiltin.sourceTools"),
          resumeId: t("be_compactBuiltin.resumeId"),
          background: "Deprecated and ignored. Where supported, returns a handle immediately and delivers results as parent messages. Check agent_status for progress.",
        },
      };
    case "grep_files":
      return {
        description: "Search contents instead of shell grep/rg. Includes hidden files except .git. Skips protected paths. " +
          "Attended runs honor .gitignore/.ignore and filter binary files. Scheduled runs skip potential private keys by name without loading ignore files. " +
          "Results sort by path. Resume truncated results with offset=nextOffset.",
        fields: {
          pattern: "Rust regex without lookaround or backreferences. Escape metacharacters for literal matches.",
          path: "File or folder, absolute or relative to session cwd (default).",
          include: "Path glob, e.g. **/*.{ts,tsx}.",
          type: "File type, e.g. ts or py.",
          caseSensitive: "False ignores case.",
          outputMode: "content groups 'line: text' and 'line- context' by file. files_with_matches gives paths only. count gives matching lines per file.",
          context: "Lines on both sides, content mode only.",
          contextBefore: "Preceding lines, content mode only.",
          contextAfter: "Following lines, content mode only.",
          multiline: "Match across lines, including with dot.",
          limit: "Output lines in content mode, files otherwise.",
          offset: "Entries to skip.",
        },
      };
    case "read_file":
      return {
        description: "Read workspace UTF-8 text. Header gives path, range and total lines. The 1-based number and first tab on each line are added prefixes. " +
          "Page with zero-based offset and limit. Follow continuation notes for capped results or long lines. " +
          "Before edit_file, multi_edit, apply_patch or write_file changes a file, read it in this session and ensure it stays unchanged. " +
          "Disposable workloads require the read but cannot detect subsequent changes.",
      };
    case "list_files":
      return {
        description: "List workspace entries to depth. First line gives absolute root and any truncated or skippedUnreadable flags. " +
          "On limit or scan cap, narrow path or raise limit. Relative rows show path<TAB>size, path/ or path<TAB>symlink|other. " +
          "Tabs, newlines and initial quotes trigger JSON path quoting. Sensitive or denied paths and folders like .git, node_modules, dist and build " +
          "are silently skipped. Use glob_files for names and grep_files for content.",
        fields: {
          depth: "Levels below path.",
          limit: "Maximum entries.",
          includeMtime: "Append modification time in ISO-8601 UTC.",
        },
      };
    case "read_document":
      return {
        description: "Read CSV, TSV, XLSX, XLS, ODS, PDF, PPTX, DOCX or ODT. No editing, OCR or side panel. " +
          "sheet uses zero-based sheet and absolute row/column offsets, default 20x10, max 100x50 and 500 cells. Formulas show cached values. " +
          "info lists ten sheet labels. page uses 1-based pages and zero-based textOffset. Follow remainingWindows or nextTextOffset " +
          "past 6000 chars, 16 KiB or 1800 estimated tokens. PDF needs the renderer even for text. includeImage (default false) adds a PNG " +
          "(separate 2 MiB cap, extra context and provider-dependent token cost). Omit for text. PPTX, DOCX and ODT provide text outlines only.",
      };
    default:
      return undefined;
  }
}
