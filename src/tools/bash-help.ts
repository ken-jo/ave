import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { WORKLOAD_BROKER_LIMITS } from "../workload/protocol.js";

export const BASH_COMMAND_HELP = "Run a non-interactive shell command in the local repository under permission and path checks. " +
  "Prefer the dedicated tools when one fits: grep_files instead of grep/rg, glob_files or list_files instead of " +
  "find/ls, read_file instead of cat/head/tail, edit_file or apply_patch instead of sed -i, write_file instead of " +
  "echo/heredoc redirects. Quote paths that contain spaces. " +
  `A foreground command runs until it exits or timeoutSeconds (default ${TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000}) elapses. Set run_in_background to ` +
  "start an eligible command in the background, including isolated blocks on macOS and Linux. " +
  "Use bash_output (waitFor/waitMs) to read it and bash_kill to stop it. " +
  "Output is previewed up to 12,000 characters; when a result says it was truncated, page the rest with " +
  "read_tool_result_chunk instead of rerunning the command. ";

const RESULT_READ_HELP = "Run a non-interactive repository command under path and permission checks. Quote paths with spaces. " +
  "Prefer grep_files, glob_files, list_files, read_file, edit_file, apply_patch or write_file over shell equivalents. " +
  "For output beyond the 12,000-character preview, page with read_file using result.toolUseId instead of rerunning. ";

const BROKER_SECONDS = WORKLOAD_BROKER_LIMITS.maximumTimeoutMs / 1000;

const RESULT_READ_FIELDS = {
  cwd: "This call only. Relative paths start in the session directory. Foreground cd persists within workspace or allowed paths. Environment, functions and shell options reset.",
  timeoutSeconds: `Foreground kill timeout in seconds. Start at default ${TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000}. Increase only after timeout. Brokered maximum ${BROKER_SECONDS}. No local schema cap.`,
  run_in_background: "Eligible local, brokered or isolated commands (macOS/Linux) return a session shellId. " +
    "Read with bash_output (waitFor/waitMs), stop with bash_kill. Unsupported routes wait and set backgroundUnavailable. " +
    "Local jobs end on exit, stop or session close. Attended isolated jobs have no fixed deadline and end on stop, session close, app exit or container loss. " +
    `Headless isolated jobs default to ${TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundDefaultMs / 1000}s, maximum ${TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundMaxMs / 1000}s. ` +
    `Moved foreground jobs keep their deadline. Brokered maximum ${BROKER_SECONDS}s.`,
};

/** Replace only the command introduction. Keep restrictions and live platform guidance on every request. */
export function compactBashHelp(shell: { readonly description: string }) {
  if (!shell.description.startsWith(BASH_COMMAND_HELP)) return undefined;
  return {
    get description() { return shell.description.replace(BASH_COMMAND_HELP, RESULT_READ_HELP); },
    fields: RESULT_READ_FIELDS,
  };
}
