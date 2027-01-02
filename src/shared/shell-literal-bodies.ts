import type { AnalysisWork } from "./shell-analysis-limits.js";
import { classifySedArgumentSlots } from "./shell-sed-arguments.js";
import { classifySqliteArgumentSlots } from "../tools/shell-sqlite-arguments.js";
import { wrapperCommand } from "../permissions/rules/shell-prefix-policy.js";
import { isEncodedPowerShellParameter } from "../permissions/rules/powershell-encoded-command.js";
import { stripCommandPath } from "./shell-effective-command.js";
import { parseShellSyntax } from "./shell-parser.js";
import { sep } from "node:path";

interface LiteralShellBody {
  text: string;
  dialect: "bash" | "posix" | "powershell";
  index: number;
  packageCall?: true;
}

export type LiteralShellArgument = string | readonly string[] | undefined
  | { kind: "parenthesized"; values: readonly string[] }
  | { kind: "expression"; argv: readonly LiteralShellArgument[] }
  | { kind: "scriptblock"; text: string };

function executableName(value: string): string {
  if (sep === "\\") return stripCommandPath(value);
  return value.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/u, "");
}

const NPM_VALUE_OPTION = /^(?:-[a-z]*[pw]|--(?:before|cache|cafile|globalconfig|https?-proxy|include|location|loglevel|node-options|noproxy|omit|otp|package|prefix|proxy|registry|scope|script-shell|tag|userconfig|workspace))$/u;

/** cmd text with each command bare: without the `(`, `@` and `call` before it and the `)` that closes such a group. */
function bareCmdText(text: string): string {
  let open = 0;
  return text.replace(/"[^"]*"|(^\s*|[&|]\s*)((?:[@(]\s*|call\s+)+)|\)[\s)]*/giu, (found, before: string | undefined, lead: string | undefined, at: number) => {
    if (lead !== undefined) { open += lead.split("(").length - 1; return before ?? ""; }
    if (!found.startsWith(")") || !/^(?:$|[&|<>]|\d>)/u.test(text.slice(at + found.length, at + found.length + 2))) return found;
    return found.replace(/\)/gu, (close) => { if (open === 0) return close; open -= 1; return ""; });
  });
}

/** The command text of `npx -c`, `npx --call` and `npm exec -c`. On Windows cmd runs it: the text is read as that of `cmd /c`, and also as Bash where it parses. */
export function packageCallBodies(argv: readonly LiteralShellArgument[]): LiteralShellBody[] {
  const name = typeof argv[0] === "string" ? executableName(argv[0]).replace(/\.cmd$/u, "") : "";
  const start = name === "npx" ? 1 : name === "npm" ? argv.findIndex((value) => value === "exec" || value === "x") + 1 : 0;
  for (let index = start; start > 0 && index < argv.length; index++) {
    const value = argv[index];
    if (typeof value !== "string" || value === "--") return [];
    const option = /^(?:-[a-z]*c|--call(?:=([\s\S]*))?)$/u.exec(value);
    if (option) {
      const at = option[1] === undefined ? index + 1 : index;
      const text = option[1] ?? argv[at];
      if (typeof text !== "string") return [];
      if (sep !== "\\") return [{ text, dialect: "posix", index: at, packageCall: true }];
      // Both readings follow cmd's `cd /d` as a plain `cd`.
      const entered = bareCmdText(text).replace(/(^|[&|]\s*)(?:cd|chdir)\s*\/d\s+(?=[^\s&|])/giu, "$1cd ");
      const command: LiteralShellBody = { text: entered, dialect: "powershell", index: at, packageCall: true };
      // cmd's `set NAME=value` is no Bash `set`; it does nothing to a path.
      const slashed = entered.replace(/\\(?!")/gu, "/").replace(/(^|[&|]\s*)set\s+\w+=[^&|<>"'$`]*/giu, "$1: ");
      try { parseShellSyntax(slashed); } catch { return [command]; }
      return [{ text: slashed, dialect: "posix", index: at, packageCall: true }, command];
    }
    // What follows the package npx runs belongs to that package.
    if (name === "npx" && !value.startsWith("-") && !NPM_VALUE_OPTION.test(String(argv[index - 1]))) return [];
  }
  return [];
}

/** Programs whose own argument language starts another program. */
export const LANGUAGE_PROGRAMS: ReadonlySet<string> = new Set(["sed", "sqlite3"]);

/** Select executable literal bodies from parser-owned argv; this never evaluates or tokenizes source. */
export function literalShellBodies(
  argv: readonly LiteralShellArgument[], dialect: "bash" | "posix" | "powershell", raw?: readonly string[], stdin?: string,
): readonly LiteralShellBody[] {
  const head = argv[0];
  if (typeof head !== "string") return [];
  const name = dialect === "powershell" || process.platform === "win32" ? executableName(head) : head.split("/").at(-1)!.replace(/\.exe$/u, "");
  const strings = (values: readonly LiteralShellArgument[]): string[] | undefined => {
    const result: string[] = [];
    for (const value of values) {
      if (value === undefined) return undefined;
      if (typeof value === "string") result.push(value);
      else if (Array.isArray(value)) result.push(...value);
      else return undefined;
    }
    return result;
  };
  if (dialect === "powershell") {
    const parenthesized = (value: LiteralShellArgument): readonly string[] | undefined =>
      value !== undefined && typeof value === "object" && "kind" in value && value.kind === "parenthesized" ? value.values : undefined;
    const invoked = head === "&" || head === ".";
    const target = invoked ? argv[1] : head;
    if (invoked && target !== undefined && typeof target === "object" && "kind" in target && target.kind === "expression"
      && argv.length === 2) return literalShellBodies([head, ...target.argv], dialect);
    const parameters = invoked ? argv.slice(2) : argv.slice(1);
    if (typeof target === "string" && ((!invoked && /^\$ExecutionContext\.InvokeCommand\.InvokeScript$/iu.test(target))
      || (invoked && /^\[scriptblock\]::Create$/iu.test(target)))) {
      const values = parameters.length === 1 ? parenthesized(parameters[0]) : undefined;
      return values?.length === 1 ? [{ text: values[0]!, dialect, index: invoked ? 2 : 1 }] : [];
    }
    if (["foreach-object", "%"].includes(name)) {
      const member = argv.findIndex(value => typeof value === "string" && /^-membername$/iu.test(value));
      const argument = argv.findIndex(value => typeof value === "string" && /^-argumentlist$/iu.test(value));
      if (member > 0 && typeof argv[member + 1] === "string" && /^invokescript$/iu.test(argv[member + 1] as string)
        && argument > 0 && typeof argv[argument + 1] === "string" && argument + 2 === argv.length) {
        return [{ text: argv[argument + 1] as string, dialect, index: argument + 1 }];
      }
    }
    if (name === "invoke-command") {
      const parameter = argv.findIndex(value => typeof value === "string" && /^-scriptblock$/iu.test(value));
      const block = parameter > 0 ? argv[parameter + 1] : undefined;
      if (block !== undefined && typeof block === "object" && "kind" in block && block.kind === "scriptblock") {
        return [{ text: block.text, dialect, index: parameter + 1 }];
      }
    }
  }
  if (LANGUAGE_PROGRAMS.has(name)) {
    const values = strings(argv);
    if (values) {
      const slots = name === "sed" ? classifySedArgumentSlots(values) : classifySqliteArgumentSlots(values);
      return slots.nestedCommands.map(body => ({ text: body.value, index: body.index, dialect: "posix" as const }));
    }
  }
  if (dialect !== "powershell" && head === "exec" && argv.every((value): value is string => typeof value === "string")) {
    const child = wrapperCommand(argv);
    if (!child.ordinaryAsk && !child.runtimeArgv && !child.code && child.index > 0 && child.index < argv.length) {
      return literalShellBodies(argv.slice(child.index), dialect, raw?.slice(child.index))
        .map(body => ({ ...body, index: body.index + child.index }));
    }
  }
  if (dialect !== "powershell" && head === "eval") {
    const start = argv[1] === "--" ? 2 : 1;
    const values = strings(argv.slice(start));
    return values?.length ? [{ text: values.join(" "), dialect, index: start }] : [];
  }
  if (dialect === "powershell" && ["iex", "invoke-expression"].includes(name)) {
    const start = typeof argv[1] === "string" && /^-command$/iu.test(argv[1]) ? 2 : 1;
    return typeof argv[start] === "string" && argv.length === start + 1
      ? [{ text: argv[start], dialect, index: start }] : [];
  }
  if (dialect === "powershell" && ["start-process", "start"].includes(name)) {
    let executable: string | undefined;
    let argumentValues: string[] | undefined;
    let argumentIndex = 0;
    for (let index = 1; index < argv.length; index++) {
      const value = argv[index];
      if (typeof value !== "string") continue;
      const parameter = !/^["']/u.test(raw?.[index] ?? "") ? /^[-\u2013-\u2015](filepath|argumentlist)(?::(.*))?$/iu.exec(value) : null;
      if (parameter) {
        const inline = parameter[2];
        if (parameter[1]!.toLowerCase() === "filepath") {
          const target = inline || argv[++index];
          if (typeof target === "string") executable = target;
        } else {
          argumentIndex = inline ? index : index + 1;
          const values: LiteralShellArgument[] = inline ? [inline] : [];
          while (index + 1 < argv.length) {
            const next = argv[index + 1];
            if (typeof next === "string" && /^[-\u2013-\u2015][A-Za-z]/u.test(next)
              && !/^["']/u.test(raw?.[index + 1] ?? "")) break;
            index++;
            if (next !== ",") values.push(next);
          }
          argumentValues = strings(values);
        }
      } else if (executable === undefined && !value.startsWith("-")) executable = value;
    }
    if (!executable || !argumentValues) return [];
    const nested = literalShellBodies([executable, ...argumentValues], "powershell");
    const executableText = /[\s'"]/u.test(executable) ? "& '" + executable.replaceAll("'", "''") + "'" : executable;
    return nested.length ? nested.map(body => ({ ...body, index: argumentIndex }))
      : [{ text: [executableText, ...argumentValues].join(" "), dialect: "powershell", index: argumentIndex }];
  }
  const calls = packageCallBodies(argv);
  if (calls.length > 0) return calls;
  const shell = ["sh", "dash", "bash", "zsh", "ksh"].includes(name);
  const powerShell = ["pwsh", "powershell"].includes(name);
  const commandShell = name === "cmd";
  if (!shell && !powerShell && !commandShell) return [];
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index];
    if (typeof value !== "string") continue;
    if (powerShell && isEncodedPowerShellParameter(value)) return [];
    const shellOption = shell ? /^-[A-Za-z]*?c([\s\S]*)$/u.exec(value) : null;
    const command = shell ? shellOption !== null : commandShell ? /^\/(?:c|k)$/iu.test(value) : /^-(?:c|command)$/iu.test(value);
    if (!command) continue;
    if (shellOption?.[1]) return [{ text: shellOption[1], dialect: name === "bash" ? "bash" : "posix", index }];
    const start = index + 1;
    const values = strings(powerShell || commandShell ? argv.slice(start) : argv.slice(start, start + 1));
    return values?.length ? [{ text: commandShell ? bareCmdText(values.join(" ")) : values.join(" "), dialect: powerShell || commandShell ? "powershell" : name === "bash" ? "bash" : "posix", index: start }] : [];
  }
  const stdinSelected = argv.length === 1 || argv[1] === "-"
    || argv.slice(1).some(value => typeof value === "string" && /^-[A-Za-z]*s[A-Za-z]*$/u.test(value))
    || argv.slice(1).every(value => typeof value === "string" && value.startsWith("-"));
  return shell && stdin !== undefined && stdinSelected
    ? [{ text: stdin, dialect: name === "bash" ? "bash" : "posix", index: argv.length }]
    : [];
}

export interface LiteralBodyBudget { work: AnalysisWork; depth: number }

interface LiteralShellFlow { network: boolean; readsPath: boolean }
const literalFlows = new WeakMap<object, LiteralShellFlow>();

/** Keep typed child flow in memory without adding execution authority or serialized signal fields. */
export function recordLiteralShellFlow<T extends object>(result: T, flow: LiteralShellFlow): T {
  literalFlows.set(result, flow);
  return result;
}

export function literalShellFlow(result: object): LiteralShellFlow | undefined { return literalFlows.get(result); }
