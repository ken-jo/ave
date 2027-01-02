import { dirname, resolve } from "node:path";
import { shellQuote } from "../lib/shell-resolver.js";
import { issuePrivateRead, type PrivateReadGrant } from "../permissions/sandbox-home-registry.js";
import { ConversationShellRouteChangedError } from "../permissions/host-shell-execution-plan-issuance.js";
import { createPrivateReadHome } from "../permissions/sandbox-process-home.js";
import { createHostGit } from "../work-board/workflow/host-git.js";
import { type PrePushHook, runUnattendedGitStep } from "../work-board/workflow/repository-remote.js";
import type { ToolExecutionResult } from "./types.js";
import { quotePowerShell, type UnattendedGitLine, type UnattendedGitWork } from "./unattended-git-line.js";

export interface UnattendedGitRun {
  cwd: string;
  dialect: "bash" | "powershell";
  timeoutMs: number;
  signal: AbortSignal | undefined;
  /** Why the line may not work in the folder, or null. */
  folderViolation(folder: string): string | null;
  isolatedCanWrite(path: string): boolean;
  /** Reports that the call contacts a host, as the proxy does for an isolated command. */
  contacts(): void;
  work: Omit<UnattendedGitWork, "line">;
  /** Runs one command in the isolation, in the folder. `privateRead`: leave for this command alone to read a private folder of Ave. */
  execute(command: string, folder: string, privateRead?: PrivateReadGrant): Promise<ToolExecutionResult>;
}

/** Runs the parts of the line in the shell's order: a part after `&&` only when the one before succeeded, after `||` only when it failed. */
export async function runUnattendedGitLine(line: UnattendedGitLine, run: UnattendedGitRun): Promise<ToolExecutionResult> {
  const git = createHostGit({ timeoutMs: run.timeoutMs });
  const output: string[] = [];
  let cwd = run.cwd, code = 0, began = false, stopped: ToolExecutionResult | undefined;
  const tell = (text: string): void => { if (text.trim() !== "") output.push(text.trimEnd()); };
  const isolated = async (command: string, folder = cwd, privateRead?: PrivateReadGrant): Promise<{ ok: boolean; output: string; started: boolean }> => {
    const result = await run.execute(command, folder, privateRead).catch((error: unknown): ToolExecutionResult => {
      // Judging the line again starts it from its first part, so only a line that did nothing yet may go back.
      if (!began || !(error instanceof ConversationShellRouteChangedError)) throw error;
      return { output: error.message, isError: true, metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } };
    });
    const returned = result.metadata?.returncode;
    began ||= typeof returned === "number" || result.metadata?.timedOut === true || result.metadata?.aborted === true;
    // Without an exit code of its own the part was refused or cut short, so nothing after it may run.
    if (typeof returned !== "number" || result.metadata?.timedOut === true || result.metadata?.aborted === true) stopped = result;
    code = typeof returned === "number" ? returned : 1;
    return { ok: stopped === undefined && code === 0, output: result.output === "(no output)" ? "" : result.output, started: typeof returned === "number" };
  };

  const part = async (at: UnattendedGitLine): Promise<boolean> => {
    run.signal?.throwIfAborted();
    if (stopped) return false;
    switch (at.kind) {
      case "sequence": {
        let ok = true;
        for (const next of at.parts) ok = await part(next);
        return ok;
      }
      case "and": return await part(at.left) && await part(at.right);
      case "or": return await part(at.left) || !stopped && await part(at.right);
      case "isolated": case "enter": {
        const result = await isolated(at.text);
        tell(result.output);
        if (result.ok && at.kind === "enter") cwd = resolve(cwd, at.folder);
        return result.ok;
      }
      case "remote": {
        const folder = at.folders.reduce((from, next) => resolve(from, next), cwd);
        const violation = run.folderViolation(folder);
        // No isolated command can read or write a home that is not its own.
        const home = createPrivateReadHome();
        const result = violation !== null ? { ok: false, output: violation } : await runUnattendedGitStep({
          git, cwd: folder, privateFolder: home.path, ...run.work,
          runIsolatedGit: (commands, readable) => isolated(isolatedGitCommand(commands, run.dialect), folder, readable === undefined ? undefined : issuePrivateRead(home.path, readable)), timeoutMs: run.timeoutMs, ...(run.signal ? { signal: run.signal } : {}), isolatedCanWrite: run.isolatedCanWrite, contacts: () => { began = true; run.contacts(); },
          runPrePush: hook => isolated(prePushCommand(hook, run.dialect), folder, issuePrivateRead(home.path, dirname(hook.list))),
        }, at.step).finally(() => home.cleanup());
        tell(result.output);
        code = result.ok ? 0 : 1;
        // A push that arrived stays one, even when the isolated step behind it could not run.
        if (result.ok) stopped = undefined;
        if (!result.ok || result.merge === undefined || at.step.kind !== "fetch") return result.ok;
        const merged = await isolated(isolatedGitCommand([result.merge], run.dialect), folder);
        tell(merged.output);
        return merged.ok;
      }
    }
  };
  const ok = await part(line);
  return { output: output.join("\n") || "(no output)", isError: !ok,
    metadata: { ...stopped?.metadata, returncode: ok ? 0 : code || 1, sandboxed: false, isolation: "none" } };
}

function isolatedGitCommand(commands: readonly (readonly string[])[], dialect: UnattendedGitRun["dialect"]): string {
  const texts = commands.map(words => `git ${words.map(dialect === "bash" ? shellQuote : quotePowerShell).join(" ")}`);
  return dialect === "bash" ? texts.join(" && ") : texts.map(text => `${text}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`).join("; ");
}

/** `git hook run` starts the hook as a push does, and fails when the isolation cannot find or start it. Every word is literal, so the checks of the shell tools can read it. */
function prePushCommand({ folder, remote, url, list }: PrePushHook, dialect: UnattendedGitRun["dialect"]): string {
  return isolatedGitCommand([[...folder === undefined ? [] : ["-c", `core.hooksPath=${folder}`], "hook", "run", "--to-stdin", list, "pre-push", "--", remote, url]], dialect);
}
