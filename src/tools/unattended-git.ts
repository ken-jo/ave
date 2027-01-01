import { resolve } from "node:path";
import { shellQuote } from "../lib/shell-resolver.js";
import { createSandboxProcessHome } from "../permissions/sandbox-process-home.js";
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
  work: Omit<UnattendedGitWork, "line">;
  /** Runs one command in the isolation, in the folder. `readable`: a private folder of Ave that this command alone may read. */
  execute(command: string, folder: string, readable?: string): Promise<ToolExecutionResult>;
}

/** Runs the parts of the line in the shell's order: a part after `&&` only when the one before succeeded, after `||` only when it failed. */
export async function runUnattendedGitLine(line: UnattendedGitLine, run: UnattendedGitRun): Promise<ToolExecutionResult> {
  const git = createHostGit({ timeoutMs: run.timeoutMs });
  const output: string[] = [];
  const quote = run.dialect === "bash" ? shellQuote : quotePowerShell;
  let cwd = run.cwd, code = 0, stopped: ToolExecutionResult | undefined;
  const tell = (text: string): void => { if (text.trim() !== "") output.push(text.trimEnd()); };
  const isolated = async (command: string, folder = cwd, readable?: string): Promise<{ ok: boolean; output: string }> => {
    const result = await run.execute(command, folder, readable);
    const returned = result.metadata?.returncode;
    // Without an exit code of its own the part was refused or cut short, so nothing after it may run.
    if (typeof returned !== "number" || result.metadata?.timedOut === true || result.metadata?.aborted === true) stopped = result;
    code = typeof returned === "number" ? returned : 1;
    return { ok: stopped === undefined && code === 0, output: result.output === "(no output)" ? "" : result.output };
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
        const home = createSandboxProcessHome();
        const result = violation !== null ? { ok: false, output: violation } : await runUnattendedGitStep({
          git, cwd: folder, privateFolder: home.path, ...run.work,
          runIsolatedGit: (commands, readable) => isolated(isolatedGitCommand(commands, run.dialect), folder, readable), timeoutMs: run.timeoutMs, ...(run.signal ? { signal: run.signal } : {}), isolatedCanWrite: run.isolatedCanWrite,
          runPrePush: hook => isolated(prePushCommand(hook, run.dialect), folder),
        }, at.step).finally(() => home.cleanup());
        tell(result.output);
        code = result.ok ? 0 : 1;
        if (!result.ok || result.merge === undefined || at.step.kind !== "fetch") return result.ok;
        const merged = await isolated(["git pull", ...at.step.merge ?? [], ".", quote(result.merge)].join(" "), folder);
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

/** `git hook run` starts the hook as a push does, and fails when the isolation cannot find or start it. */
export function prePushCommand({ folder, remote, url, updates }: PrePushHook, dialect: UnattendedGitRun["dialect"]): string {
  const quote = dialect === "bash" ? shellQuote : quotePowerShell;
  const hook = (list: string) => `git ${folder === undefined ? "" : `-c ${quote(`core.hooksPath=${folder}`)} `}hook run ${list} pre-push ${quote("--")} ${quote(remote)} ${quote(url)}`;
  if (dialect === "bash") return `${hook("--to-stdin=/dev/stdin")} <<'AVE_PUSH'\n${updates.join("\n")}\nAVE_PUSH`;
  return `$list = New-TemporaryFile; [IO.File]::WriteAllText($list.FullName, ${quote(`${updates.join("\n")}\n`)}); ${hook('"--to-stdin=$($list.FullName)"')}; exit $LASTEXITCODE`;
}
