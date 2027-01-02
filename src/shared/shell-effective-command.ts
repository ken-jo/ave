import { sep } from "node:path";
import { displayShellWord, literalWord, staticShellWord, type ShellAssignment, type ShellCommand, type ShellRedirect, type ShellWord, type ShellWordPart } from "./shell-analysis.js";

export interface EffectiveShellCommand {
  words: readonly ShellWord[];
  assignments: readonly ShellAssignment[];
  environment: readonly ShellAssignment[];
  unsetEnvironment: readonly string[];
  resetEnvironment: boolean;
  environmentTransitions: readonly ShellEnvironmentTransition[];
  cwd?: ShellWord;
  wrappers: readonly string[];
  wrapperPaths: readonly ShellWord[];
  unsupported?: string;
}
type ShellEnvironmentTransition =
  | { kind: "reset" }
  | { kind: "unset"; name: string }
  | { kind: "set"; assignment: ShellAssignment }
  | { kind: "cwd"; path: ShellWord };
/** On win32, normalize both separators, .exe suffixes, and case for external program names; builtins require the exact raw head. */
export function stripCommandPath(word: string): string {
  if (sep !== "\\") return word.slice(word.lastIndexOf("/") + 1);
  if (word === ":" || word === ".") return word;
  const leaf = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase().split(":", 1)[0]!.replace(/[. ]+$/, "");
  return leaf.replace(/\.(?:exe|com|bat|cmd)$/, "");
}

export function namesCommandPath(word: string): boolean {
  return word.includes("/") || (sep === "\\" && word.includes("\\"));
}

const SHELL_EXECUTION_WRAPPERS: ReadonlySet<string> = new Set([
  "command", "env", "timeout", "nice", "ionice", "nohup", "stdbuf", "time", "watch", "xargs",
]);

export function isShellExecutionWrapper(verb: string): boolean {
  return SHELL_EXECUTION_WRAPPERS.has(verb);
}

/** Wrapper option arity belongs to the same command view all consumers use. */
export function effectiveShellWords(
  inputWords: readonly ShellWord[],
  assignments: readonly ShellAssignment[] = [],
): EffectiveShellCommand {
  let words = [...inputWords];
  const wrappers: string[] = [];
  const environment: ShellAssignment[] = [];
  const unsetEnvironment: string[] = [];
  const wrapperPaths: ShellWord[] = [];
  const environmentTransitions: ShellEnvironmentTransition[] = [];
  let resetEnvironment = false;
  let cwd: ShellWord | undefined;
  const result = (unsupported?: string): EffectiveShellCommand => ({ words, assignments,
    environment, unsetEnvironment, resetEnvironment, environmentTransitions, wrappers, wrapperPaths,
    ...(cwd ? { cwd } : {}), ...(unsupported ? { unsupported } : {}) });
  for (;;) {
    const head = words[0] && staticShellWord(words[0]);
    if (head === undefined) return result(words.length ? "Unresolved executed command" : undefined);
    const verb = stripCommandPath(head);
    if (!SHELL_EXECUTION_WRAPPERS.has(verb)) return result();
    // Case or .exe variants of command and time are external programs, not the builtin or keyword.
    if ((verb === "command" || verb === "time") && head !== verb && !namesCommandPath(head)) return result();
    if (verb === "xargs" || verb === "watch") return result(`Unsupported stream or string execution wrapper: ${verb}`);
    if (namesCommandPath(head)) wrapperPaths.push(words[0]!);
    wrappers.push(verb);
    let index = 1;
    let needsDuration = verb === "timeout";
    let envCwdSeen = false;
    while (index < words.length) {
      const word = words[index]!;
      const value = staticShellWord(word);
      if (value === undefined) return result(`Unresolved ${verb} wrapper operand`);
      if (value === "--") {
        index += 1;
        if (needsDuration) {
          if (!words[index] || staticShellWord(words[index]!) === undefined) return result("Missing timeout duration");
          index += 1;
          needsDuration = false;
        }
        break;
      }
      if (verb === "env") {
        if (value === "-i" || value === "--ignore-environment" || value === "-") {
          resetEnvironment = true;
          environmentTransitions.push({ kind: "reset" });
          index += 1; continue;
        }
        const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(value);
        if (assignment) {
          const parsed = { name: assignment[1]!, value: literalWord(value.slice(assignment[0].length), word.source), append: false, source: word.source };
          environment.push(parsed);
          environmentTransitions.push({ kind: "set", assignment: parsed });
          index += 1; continue;
        }
        const option = value.split("=", 1)[0]!;
        if (["-u", "--unset", "-C", "--chdir"].includes(option)) {
          const equals = value.indexOf("=");
          const argument = equals >= 0 ? literalWord(value.slice(equals + 1), word.source) : words[index + 1];
          if (!argument || staticShellWord(argument) === undefined) return result("Unresolved environment wrapper option");
          if (option === "-u" || option === "--unset") {
            const name = staticShellWord(argument)!;
            unsetEnvironment.push(name);
            environmentTransitions.push({ kind: "unset", name });
          } else {
            if (envCwdSeen) return result("Multiple env working-directory options are unsupported");
            envCwdSeen = true;
            cwd = argument;
            wrapperPaths.push(argument);
            environmentTransitions.push({ kind: "cwd", path: argument });
          }
          index += equals >= 0 ? 1 : 2; continue;
        }
      }
      if (value.startsWith("-")) {
        const option = value.split("=", 1)[0]!;
        const flags: Readonly<Record<string, readonly string[]>> = {
          command: ["-p"], timeout: ["--preserve-status", "--foreground", "--verbose"],
          nice: [], ionice: ["-t", "--ignore"], nohup: [], stdbuf: [], time: ["-p"], env: [],
        };
        const values: Readonly<Record<string, readonly string[]>> = {
          command: [], timeout: ["-k", "--kill-after", "-s", "--signal"], nice: ["-n", "--adjustment"],
          ionice: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"],
          nohup: [], stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"], time: [], env: [],
        };
        if (flags[verb]?.includes(value)) { index += 1; continue; }
        const attachedShort = values[verb]?.find((candidate) => candidate.length === 2 && value.startsWith(candidate) && value.length > 2);
        if (values[verb]?.includes(option) || attachedShort) {
          if (value.includes("=") || attachedShort) { index += 1; continue; }
          if (!words[index + 1] || staticShellWord(words[index + 1]!) === undefined) return result(`Missing ${verb} wrapper option value`);
          index += 2; continue;
        }
        // Querying a command or a wrapper never executes the remaining argv.
        if (verb === "command" && ["-v", "-V"].includes(value)) return result();
        return result(`Unsupported ${verb} wrapper option: ${value}`);
      }
      if (needsDuration) { needsDuration = false; index += 1; }
      break;
    }
    if (needsDuration) return result("Missing timeout wrapper duration");
    words = words.slice(index);
    if (words.length === 0) return result();
  }
}

export function effectiveShellCommand(command: ShellCommand): EffectiveShellCommand {
  return effectiveShellWords(command.words, command.assignments);
}

export interface ShellLeaf {
  argv: string[];
  redirectTargets: string[];
  inputRedirectTargets: string[];
  hasOutputRedirect: boolean;
  /** An output redirect other than a duplication onto fd 0–2 or a close (`2>&1`, `>&2`, `2>&-`), which names no file (owner card 2026-12-11). */
  hasFileOutputRedirect: boolean;
  hasInputRedirect: boolean;
  hasCommandSubstitution: boolean;
  hasProcessSubstitution: boolean;
  /** Any parameter, arithmetic or command expansion in the leaf's words, assignments, redirects or here-doc body. */
  hasExpansion: boolean;
  argvHasExpandableDollar: boolean[];
  strippedWrappers: string[];
  /** Those of them that a path names, as written. */
  wrapperPrograms?: string[];
  assignments: string[];
  raw: string;
}
function wordParts(word: ShellWord): ShellWordPart[] {
  return word.parts.flatMap((part) => part.kind === "parameter-choice" ? [part, ...wordParts(part.operand)] : [part]);
}
/** Duplicating onto stdin, stdout or stderr, or closing a descriptor. A launcher may hand the child control pipes at fd 3
 * and above, so a duplication onto one of those, or a move (`>&1-`), is not proven harmless (owner card 2026-12-11). */
function standardDescriptorDuplication(redirect: ShellRedirect): boolean {
  return redirect.descriptor && redirect.descriptorTarget !== undefined && /^(?:[012]|-)$/u.test(redirect.descriptorTarget);
}
export function commandLeaf(command: ShellCommand, effective = effectiveShellCommand(command)): ShellLeaf {
  const allWords = [...command.words, ...command.assignments.flatMap((assignment) => [assignment.value, ...(assignment.elements ?? [])]),
    ...command.redirects.flatMap((redirect) => [...(redirect.target ? [redirect.target] : []), ...(redirect.data ? [redirect.data] : [])])];
  const before = effective.wrappers.length === 0 ? [] : command.words.slice(0, command.words.length - effective.words.length).map(displayShellWord);
  const wrapperPrograms = before.filter((word) => namesCommandPath(word) && SHELL_EXECUTION_WRAPPERS.has(stripCommandPath(word)));
  return {
    argv: effective.words.map(displayShellWord),
    redirectTargets: command.redirects.filter((redirect) => redirect.effect === "write" && redirect.target).map((redirect) => displayShellWord(redirect.target!)),
    inputRedirectTargets: command.redirects.filter((redirect) => redirect.effect === "read" && redirect.target).map((redirect) => displayShellWord(redirect.target!)),
    hasOutputRedirect: command.redirects.some((redirect) => redirect.effect === "write"),
    hasFileOutputRedirect: command.redirects.some((redirect) => redirect.effect === "write" && !standardDescriptorDuplication(redirect)),
    hasInputRedirect: command.redirects.some((redirect) => redirect.effect === "read"),
    hasCommandSubstitution: allWords.some((word) => wordParts(word).some((part) => part.kind === "substitution" && !part.process)),
    hasProcessSubstitution: allWords.some((word) => wordParts(word).some((part) => part.kind === "substitution" && part.process)),
    hasExpansion: allWords.some((word) => wordParts(word).some((part) =>
      part.kind === "parameter" || part.kind === "parameter-choice" ||
      part.kind === "arithmetic-data" || part.kind === "substitution")),
    argvHasExpandableDollar: effective.words.map((word) => word.parts.some((part) => part.kind !== "literal")),
    strippedWrappers: [...effective.wrappers],
    ...(wrapperPrograms.length > 0 ? { wrapperPrograms } : {}),
    assignments: [...command.assignments, ...effective.environment].map((assignment) => `${assignment.name}=${displayShellWord(assignment.value)}`),
    raw: command.source.raw,
  };
}
