import type { WorkPlan } from "../permissions/rules/project-work.js";
import { staticShellWord, type ShellCommand, type ShellStatement } from "../shared/shell-analysis.js";
import type { UnattendedGitStep } from "../work-board/workflow/repository-remote.js";
import { CURRENT_BRANCH, readEverydayGitArguments } from "./shell-path-policy.js";

/**
 * A line of everyday git work in the order the shell would run it. What needs the person's sign-in or the repository's settings is a
 * `remote` part that Ave runs with arguments of its own; every other part is text for the isolated shell.
 */
export type UnattendedGitLine =
  | { kind: "isolated"; text: string }
  | { kind: "enter"; text: string; folder: string }
  | { kind: "remote"; folders: readonly string[]; step: UnattendedGitStep }
  | { kind: "and" | "or"; left: UnattendedGitLine; right: UnattendedGitLine }
  | { kind: "sequence"; parts: readonly UnattendedGitLine[] };

/** `runBegan`: when this process first ran a turn of the conversation. `addressRule`: what the person's saved rules say about a connection to a host. */
export interface UnattendedGitWork { line: UnattendedGitLine; runBegan: number | undefined; addressRule: (host: string) => Promise<"allow" | "refuse" | undefined> }

/** Undefined when no part is remote, or when a part has a form that is not read here; the line then runs isolated as a whole. */
export function readUnattendedGitLine(program: ShellStatement | undefined): UnattendedGitLine | undefined {
  const line = program && readBash(program);
  return line && hasRemotePart(line) ? line : undefined;
}

/** The same for PowerShell, whose plan lists the commands without what joins them: one kind of joint is read from the text, two are not. */
export function readUnattendedPowerShellGitLine(text: string, plan: WorkPlan | undefined): UnattendedGitLine | undefined {
  if (plan?.kind !== "sequence" || !plan.parts.every(part => part.kind === "command")) return undefined;
  const and = text.includes("&&");
  if (text.includes("||") || and && /[;\n]/u.test(text.trim())) return undefined;
  const parts = plan.parts.map(({ argv }) => readStep(argv, [argv[0], ...argv.slice(1).map(quotePowerShell)].join(" ")));
  if (!parts.every((part): part is UnattendedGitLine => part !== undefined) || !parts.some(hasRemotePart)) return undefined;
  return and ? parts.reduce((left, right) => ({ kind: "and", left, right })) : parts.length === 1 ? parts[0] : { kind: "sequence", parts };
}

export const PIPED_GIT_PUSH_REASON = "With nobody there, git push runs only on its own. Run the same git push command again without the pipe; its output is short.";

/** A push whose output goes to another program: the isolation has no sign-in for it, and Ave does not run the other program outside. */
export function pipesGitPush(program: ShellStatement): boolean {
  if (program.kind === "and" || program.kind === "or") return pipesGitPush(program.left) || pipesGitPush(program.right);
  if (program.kind !== "sequence" && program.kind !== "pipeline") return false;
  return program.statements.some(part => {
    const line = program.kind === "pipeline" ? readBash(part) : undefined;
    return line?.kind === "remote" && line.step.kind === "push" || pipesGitPush(part);
  });
}
/** The same from the text of a PowerShell command that is not read as git work. It only chooses the reason of a refusal. */
export const PIPED_POWERSHELL_GIT_PUSH = /(?:^|[;&\n])\s*git\s+(?:-C\s+\S+\s+)?push\b(?:[^;&|\n]|>&)*\|(?!\|)/u;

function hasRemotePart(line: UnattendedGitLine): boolean {
  return line.kind === "remote" || line.kind === "sequence" && line.parts.some(hasRemotePart)
    || (line.kind === "and" || line.kind === "or") && (hasRemotePart(line.left) || hasRemotePart(line.right));
}

function readBash(statement: ShellStatement): UnattendedGitLine | undefined {
  const { raw } = statement.source;
  if (statement.kind === "command") return readBashCommand(statement);
  if (statement.kind === "sequence") return joined(statement.statements.map(readBash), raw);
  if (statement.kind !== "and" && statement.kind !== "or") return undefined;
  const left = readBash(statement.left), right = readBash(statement.right);
  if (left?.kind === "isolated" && right?.kind === "isolated") return { kind: "isolated", text: raw };
  return left && right && { kind: statement.kind, left, right };
}

function joined(parts: readonly (UnattendedGitLine | undefined)[], text: string): UnattendedGitLine | undefined {
  if (!parts.every((part): part is UnattendedGitLine => part !== undefined)) return undefined;
  if (parts.length === 1) return parts[0];
  return parts.every(({ kind }) => kind === "isolated") ? { kind: "isolated", text } : { kind: "sequence", parts };
}

function readBashCommand(command: ShellCommand): UnattendedGitLine | undefined {
  // The text of a here-document stands outside the command's own span.
  if (command.redirects.some(({ heredocQuoted }) => heredocQuoted !== undefined)) return undefined;
  const words = command.words.map(staticShellWord);
  const step = readStep(words.map((word, index) => word ?? (words.includes("push") && CURRENT_BRANCH.test(command.words[index]?.source.raw ?? "") ? "HEAD" : undefined)), command.source.raw);
  // Both outputs of a remote part are one text, so `2>&1` changes nothing there.
  return step?.kind === "remote" && (command.assignments.length > 0 || command.redirects.some(({ descriptor, descriptorTarget }) => !descriptor || descriptorTarget !== "1"))
    ? undefined : step;
}

export const quotePowerShell = (word: string): string => `'${word.replace(/['\u2018-\u201b]/gu, "$&$&")}'`;

function readStep(argv: readonly (string | undefined)[], text: string): UnattendedGitLine | undefined {
  const isolated = { kind: "isolated", text } as const;
  if (/^(?:cd|set-location)$/iu.test(argv[0] ?? "")) {
    return argv.length === 2 && argv[1] && !/^[-~]/u.test(argv[1]) ? { kind: "enter", text, folder: argv[1] } : undefined;
  }
  const verb = argv.find((word, index) => index > 0 && ["push", "fetch", "pull", "config"].includes(word ?? "") && argv.slice(1, index).every((before, at) => before?.startsWith("-") || argv[at] === "-C" || argv[at] === "-c"));
  if (verb === undefined) return isolated;
  if (!argv.every((word): word is string => word !== undefined)) return undefined;
  if (verb === "config") {
    const [name = "", value, ...more] = argv.slice(2).filter((word, index) => index > 0 || word !== "--local");
    const key = name.toLowerCase();
    if (key !== "user.name" && key !== "user.email" || value === undefined) return isolated;
    return argv[1] === "config" && more.length === 0 ? { kind: "remote", folders: [], step: { kind: "author", key, value } } : undefined;
  }
  const git = readEverydayGitArguments(argv);
  if (git === undefined || !git.folders.every((folder): folder is string => folder !== undefined)) return undefined;
  const { options, folders, operands: [remote, ...refs] } = git;
  const given = (names: readonly string[]) => names.filter(name => options.has(name)).map(name => options.get(name) === undefined ? `--${name}` : `--${name}=${options.get(name)}`);
  if (["repo", "push-option", "multiple", "unshallow", "depth", "deepen", "shallow-since"].some(name => options.has(name)) || verb === "pull" && options.has("all")) return undefined;
  const common = { ...(remote === undefined ? {} : { remote }), refs };
  if (verb === "push") {
    return { kind: "remote", folders, step: { kind: "push", ...common, flags: given(["all", "tags", "follow-tags", "atomic"]),
      upstream: options.has("set-upstream"), dryRun: options.has("dry-run"), skipsHook: options.has("no-verify") } };
  }
  return { kind: "remote", folders, step: { kind: "fetch", ...common, all: options.has("all"),
    flags: given(["tags", "no-tags", "dry-run"]),
    ...(verb === "pull" ? { merge: given(["ff", "no-ff", "ff-only", "no-rebase", "no-edit", "squash", "quiet", "verbose"]) } : {}) } };
}
