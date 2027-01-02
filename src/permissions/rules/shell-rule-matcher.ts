// Deny outranks ask then allow, regardless of specificity; deny/ask inspect every command and nested body through wrappers. Allow requires every static command to be covered and rejects opaque syntax, substitutions, assignments, write redirects, functions and all floors.
// Literal code arguments retain exact argv identity; syntactically unreadable commands never satisfy allow rules.
import {
  staticShellWord,
  type ShellStatement,
  type ShellWord,
} from "../../shared/shell-analysis.js";
import { isDestructiveShellText } from "../reviewer/risk-classifier.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../shared/shell-analysis-limits.js";
import { isShellExecutionAnalysisLimit, isShellFloorLiteralData } from "./shell-floor-policy.js";
import { literalShellBodies } from "../../shared/shell-literal-bodies.js";
import { isDestructiveShellArgv, noReusableRuleReason, MAX_LITERAL_COMMAND_LENGTH, SHELLS } from "./shell-prefix-values.js";
import { inspectShellExecution, ShellExecutionError } from "../../shared/shell-execution.js";
import { errorMessage } from "../../shared/error-message.js";
import { readCommandLineText, type CommandLineText } from "./project-work.js";
import { literalRuleWord, type RuleSpecifier } from "./rule-specifier.js";
import { literalShellWord } from "./shell-exfiltration.js";
import { inspectShellCommand, shellScanOrdinaryAsk, shellScanProofBlocker } from "./literal-shell-inspection.js";
import { encodedPowerShellExecutionReason, readsPowerShellInput } from "./powershell-encoded-command.js";
import { OPEN_SIGN, signedWord, startsOtherShell, type StageWord } from "./named-program.js";
import { cmdRunText } from "../../shared/windows-native-command-operands.js";
import { nameShownStage } from "./powershell-exfiltration.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import {
  arithmeticEvaluationReason,
  asParsedShellCommand,
  shellFact,
  type ParsedShellCommand,
  type ShellCommandInput,
  opaqueRunnerReason,
  isShellWrapperProgram,
  globalOptionsEnd,
  wrapperCommand,
  wrapperPrefixLength,
} from "./shell-prefix-policy.js";

type BashRuleSpecifier = Extract<RuleSpecifier, { kind: "bash" }>;

interface ShellRuleCommand {
  // One entry per word; `undefined` where the word is not a static literal.
  argv: readonly (string | undefined)[];
  // Exact identity preserves each original literal word, including its quote spelling.
  rawWords: readonly (string | undefined)[];
  raw: string;
  // Reasons this simple command can never be covered by an allow rule.
  allowBlockers: readonly string[];
  // Set when the command sits after a `|` and so can read the previous stage's output on stdin.
  piped?: true;
  // The words as the line writes them.
  words?: readonly ShellWord[];
}

export type ShellRuleShape =
  | {
      ok: true;
      commands: readonly ShellRuleCommand[];
      // Reasons commands may be invisible to deny/ask matching.
      hidden: readonly string[];
      // Caller applies this at category fallback; matching rules or saved grants may satisfy it.
      ordinaryAsk?: string;
      // Whole-input reasons no allow rule can apply.
      allowBlockers: readonly string[];
    }
  | { ok: false; reason: string };

function baseProgram(token: string): string {
  return (token.split(/[\\/]/).pop() ?? token).replace(/\.exe$/i, "").replace(/^(python[23]?)\.\d+$/, "$1");
}

export function analyzeShellForRules(input: ShellCommandInput, cwd?: string): ShellRuleShape {
  if ((typeof input === "string" ? input : input.command).length > MAX_LITERAL_COMMAND_LENGTH) return { ok: false, reason: "literal command length limit exceeded" };
  const parsed = asParsedShellCommand(input);
  if (process.platform !== "win32") {
    return shellFact(parsed, `rule-shape\0${cwd ?? ""}`, () => buildSyntaxShape(parsed, { cwd }));
  }
  const shape = syntaxShapeOf(parsed);
  if (!shape.ok || shape.ordinaryAsk !== undefined) return shape;
  const ordinaryAsk = shellScanOrdinaryAsk(parsed, cwd);
  return ordinaryAsk === null ? shape : { ...shape, ordinaryAsk };
}

function syntaxShapeOf(parsed: ParsedShellCommand): ShellRuleShape {
  return shellFact(parsed, "rule-syntax-shape", () => buildSyntaxShape(parsed));
}

function buildSyntaxShape(parsed: ParsedShellCommand, hostScan?: { cwd: string | undefined }): ShellRuleShape {
  // A broken parser runtime is an internal failure the matcher cannot reason around; report it as unparseable (asks, never allows).
  if (parsed.parserError !== undefined) return { ok: false, reason: `shell parser failed: ${errorMessage(parsed.parserError)}` };
  const analysis = parsed.analysis;
  if (!analysis.ok) return { ok: false, reason: analysis.reason };
  if (analysis.totalTokens !== undefined && analysis.totalTokens > MAX_SHELL_ANALYSIS_TOKENS) return { ok: false, reason: "shell analysis token limit exceeded" };

  const commands: ShellRuleCommand[] = [];
  const hidden: string[] = [];
  let ordinaryAsk: string | undefined;
  const globalBlockers: string[] = [];
  // Depth of `|` stages (after the first) being visited.
  let downstream = 0;
  const literalWord = (word: ShellWord): string | undefined => {
    return literalShellWord(word);
  };

  const scanWord = (word: ShellWord, blockers: string[] | null): void => {
    if (literalWord(word) === undefined) (blockers ?? globalBlockers).push("non-literal argument");
    for (const part of word.parts) {
      switch (part.kind) {
        case "substitution":
          (blockers ?? globalBlockers).push("command substitution");
          visit(part.body);
          break;
        case "parameter-choice":
          scanWord(part.operand, blockers);
          break;
        case "unknown":
          hidden.push(part.reason);
          ordinaryAsk ??= part.reason;
          globalBlockers.push(part.reason);
          break;
        default:
          break;
      }
    }
  };

  const visit = (statement: ShellStatement): void => {
    switch (statement.kind) {
      case "command": {
        const blockers: string[] = [];
        if (statement.redirects.length > 0) blockers.push("redirection is outside literal argv identity");
        for (const word of statement.words) scanWord(word, blockers);
        for (const assignment of statement.assignments) {
          scanWord(assignment.value, blockers);
          for (const element of assignment.elements ?? []) scanWord(element, blockers);
        }
        for (const redirect of statement.redirects) {
          if (redirect.target) scanWord(redirect.target, blockers);
          if (redirect.data && !isShellFloorLiteralData(redirect.data)) scanWord(redirect.data, blockers);
          if (redirect.effect === "write" && !redirect.descriptor) {
            const target = redirect.target ? staticShellWord(redirect.target) : undefined;
            if (target !== "/dev/null") blockers.push("write redirection");
          }
        }
        const arithmetic = arithmeticEvaluationReason(statement);
        if (arithmetic) {
          hidden.push(arithmetic);
          ordinaryAsk ??= arithmetic;
          blockers.push(arithmetic);
        }
        if (statement.words.length === 0) {
          // Assignment-only statements change the environment of every later command (`PATH=/tmp/x; git status`). They are not a command a rule can name, so they block allow for the whole input.
          if (statement.assignments.length > 0) globalBlockers.push("environment assignment");
          return;
        }
        if (statement.assignments.length > 0) blockers.push("command-scoped environment assignment");
        const argv = statement.words.map((word) => literalWord(word) ?? staticShellWord(word));
        ordinaryAsk ??= wrapperCommand(argv).ordinaryAsk ?? opaqueRunnerReason(argv) ?? undefined;
        if (argv[0] === undefined) {
          hidden.push("dynamic program name");
          ordinaryAsk ??= "dynamic program name";
          blockers.push("dynamic program name");
        } else {
          const inner = wrapperPrefixLength(argv);
          if (inner > 0 && inner < argv.length && argv[inner] === undefined) ordinaryAsk ??= "dynamic program name behind a wrapper";
        }
        const rawWords = statement.words.map((word) => literalWord(word) === undefined ? undefined : word.source.raw);
        commands.push({ argv, rawWords, raw: statement.source.raw, allowBlockers: blockers, words: statement.words, ...(downstream > 0 ? { piped: true as const } : {}) });
        return;
      }
      case "sequence":
        for (const child of statement.statements) visit(child);
        return;
      case "pipeline":
        for (const [index, child] of statement.statements.entries()) {
          if (index > 0) downstream += 1;
          visit(child);
          if (index > 0) downstream -= 1;
        }
        return;
      case "and":
      case "or":
        visit(statement.left);
        visit(statement.right);
        return;
      case "subshell":
      case "background":
      case "negate":
        visit(statement.body);
        return;
      case "redirected":
        if (statement.redirects.length > 0) globalBlockers.push("redirection is outside literal argv identity");
        for (const redirect of statement.redirects) {
          if (redirect.target) scanWord(redirect.target, null);
          if (redirect.effect === "write" && !redirect.descriptor) {
            const target = redirect.target ? staticShellWord(redirect.target) : undefined;
            if (target !== "/dev/null") globalBlockers.push("write redirection");
          }
        }
        visit(statement.body);
        return;
      case "for":
        for (const value of statement.values ?? []) scanWord(value, null);
        visit(statement.body);
        return;
      case "if":
        visit(statement.condition);
        visit(statement.consequent);
        visit(statement.alternate);
        return;
      case "while":
        visit(statement.condition);
        visit(statement.body);
        return;
      case "function":
        // A definition can shadow a program name an allow rule trusts.
        globalBlockers.push("function definition");
        visit(statement.body);
        return;
      case "unsupported":
        hidden.push(statement.reason);
        ordinaryAsk ??= statement.reason;
        globalBlockers.push(statement.reason);
        return;
      default: {
        const exhaustive: never = statement;
        void exhaustive;
        hidden.push("unknown shell statement");
        ordinaryAsk ??= "unknown shell statement";
        globalBlockers.push("unknown shell statement");
      }
    }
  };

  visit(analysis.program);
  const encoded = encodedPowerShellExecutionReason(commands.flatMap((command) => command.argv), commands.flatMap((command) => command.rawWords));
  if (encoded !== null) globalBlockers.push(encoded);
  if (hostScan !== undefined) ordinaryAsk ??= shellScanOrdinaryAsk(parsed, hostScan.cwd) ?? undefined;
  return { ok: true, commands, hidden, ...(ordinaryAsk ? { ordinaryAsk } : {}), allowBlockers: globalBlockers };
}

export function proveLiteralShell(input: ShellCommandInput, cwd?: string): { proven: true; commands: readonly ShellRuleCommand[] } | { proven: false; reason: string } {
  const parsed = asParsedShellCommand(input);
  const shape = analyzeShellForRules(parsed, cwd);
  if (!shape.ok) return { proven: false, reason: shape.reason };
  const reason = shape.hidden[0] ?? shape.allowBlockers[0] ?? shape.commands.flatMap((cmd) => cmd.allowBlockers)[0];
  if (reason !== undefined) return { proven: false, reason };
  if (shape.commands.length === 0 || shape.commands.some((cmd) => cmd.argv.includes(undefined))) return { proven: false, reason: "non-literal command" };
  const incomplete = shellScanProofBlocker(parsed, cwd);
  if (incomplete !== null) return { proven: false, reason: incomplete };
  return { proven: true, commands: shape.commands };
}

// Exact/prefix match on static argv (allow semantics: no wrapper stripping, no basename folding).
function matchesBashRuleExact(spec: BashRuleSpecifier, argv: readonly (string | undefined)[]): boolean {
  if (argv.length < spec.tokens.length) return false;
  if (!spec.wildcard && spec.gitBash !== "prefix" && argv.length !== spec.tokens.length) return false;
  return spec.tokens.every((token, index) => argv[index] === token);
}

// Deny/ask semantics: argv0 compares by program basename (`/bin/rm`); when argv0 is a wrapper program (`sudo -u root rm`, `env A=1 rm`, `timeout 5 rm`, `xargs rm`, `busybox rm`) the rule may start at ANY later word — wrapper option grammars differ too much to skip them exactly; and a multi-verb tool's global options are also tried stripped (`git -C. push` matches `Bash(git push *)`). This only ever widens what a deny/ask rule sees; allow matching never strips wrappers or options.
let restrictionWorkRecorder: { steps: number } | undefined;
function chargeRestrictionWork(steps = 1): void {
  if (restrictionWorkRecorder !== undefined) restrictionWorkRecorder.steps += steps;
}

export function _recordShellRestrictionWorkForTest(): { readonly steps: number; stop(): void } {
  const previous = restrictionWorkRecorder;
  const record = { steps: 0 };
  restrictionWorkRecorder = record;
  return {
    get steps() { return record.steps; },
    stop() { if (restrictionWorkRecorder === record) restrictionWorkRecorder = previous; },
  };
}

function restrictionTailMatches(argv: readonly (string | undefined)[], tail: readonly string[], wildcard: boolean): Uint8Array {
  const matches = new Uint8Array(argv.length + 1);
  if (tail.length === 0) { matches.fill(1); return matches; }
  if (!wildcard) {
    const start = argv.length - tail.length;
    if (start < 0) return matches;
    for (let offset = 0; offset < tail.length; offset += 1) {
      chargeRestrictionWork();
      if (argv[start + offset] !== tail[offset]) return matches;
    }
    matches[start] = 1;
    return matches;
  }
  const fallback = new Uint32Array(tail.length);
  for (let index = 1, prefix = 0; index < tail.length;) {
    chargeRestrictionWork();
    if (tail[index] === tail[prefix]) fallback[index++] = ++prefix;
    else if (prefix > 0) prefix = fallback[prefix - 1]!;
    else index += 1;
  }
  for (let index = 0, prefix = 0; index < argv.length;) {
    chargeRestrictionWork();
    if (argv[index] === tail[prefix]) {
      index += 1; prefix += 1;
      if (prefix === tail.length) {
        matches[index - tail.length] = 1;
        prefix = fallback[prefix - 1]!;
      }
    } else if (prefix > 0) prefix = fallback[prefix - 1]!;
    else index += 1;
  }
  return matches;
}

function matchesBashRuleForRestriction(spec: BashRuleSpecifier, argv: readonly (string | undefined)[], literalTokens: readonly (string | undefined)[], optionSuffixes: Map<string, Map<number, number>>): boolean {
  if (literalTokens.length === 0 || literalTokens.some((token) => token === undefined)) return false;
  const tokens = literalTokens as readonly string[];
  const head = argv[0];
  const everyStart = head !== undefined && isShellWrapperProgram(head);
  const tailMatches = restrictionTailMatches(argv, tokens.slice(1), spec.wildcard);
  const finalStart = everyStart ? argv.length : Math.min(argv.length, 1);
  for (let start = 0; start < finalStart; start += 1) {
    chargeRestrictionWork();
    const actual = argv[start];
    if (actual === undefined || (actual !== tokens[0] && baseProgram(actual) !== tokens[0])) continue;
    if (tailMatches[start + 1]) return true;
    const optionStart = globalOptionsEnd(argv, start, optionSuffixes);
    if (optionStart !== start + 1 && tailMatches[optionStart]) return true;
  }
  return false;
}

export interface ShellRuleInput {
  pattern: string;
  spec: BashRuleSpecifier;
}

export interface ShellRuleSet {
  deny: readonly ShellRuleInput[];
  ask: readonly ShellRuleInput[];
  allow: readonly ShellRuleInput[];
}

export type ShellRuleEvaluation = {
  // Whether the applicable restrictive rules could inspect every command.
  analysisComplete: boolean;
  reason: string;
} & (
  | { decision: "deny"; pattern: string; askMatch?: never }
  | { decision: "ask"; askMatch: string }
  | { decision: "allow"; patterns: readonly string[]; askMatch?: never }
  | { decision: null; /** The line is past the limit of one reading. */ pastLimit?: true; /** The word that keeps open whether the deny rule is met. */ undecided?: { word: string; pattern: string }; askMatch?: never }
);

/** The commands that the line hands on, in shell text or behind a carrier such as `npx`, as the judgement of project work reads them.
 * For deny and ask rules (owner decision 2027-01-02); allow rules judge the command as written. */
function handedOnCommands({ carried }: Pick<CommandLineText, "carried">): readonly ShellRuleCommand[] {
  return carried.map((argv) => ({ argv, rawWords: argv, raw: argv.join(" "), allowBlockers: [] }));
}

interface LineValues { readonly commands: readonly ShellRuleCommand[]; readonly unread: boolean }

/** The commands with the values that the line itself gives its variables: `X=rm; $X a`. A value from elsewhere stays unknown. For deny and ask rules. */
function withLineValues({ command, analysis, facts }: ParsedShellCommand): LineValues {
  const known = facts.get("line-values") as LineValues | undefined;
  if (known) return known;
  // A line over the analysis limit counts as unread here too.
  if (!analysis.ok || !/\$/u.test(command) || !/\w\+?=|\bfor\b|\bprintf\b/u.test(command)) return { commands: [], unread: false };
  const found: ShellRuleCommand[] = [];
  let unread = false;
  // What the walk cannot follow is refused or asked elsewhere; the commands around it count. Past the limit of a reading, nothing more is known.
  const goesOn = (error: unknown): boolean => {
    if (!(error instanceof ShellExecutionError)) throw error;
    if (isShellExecutionAnalysisLimit(error.message)) unread = true;
    return !unread;
  };
  try {
    inspectShellExecution(command, "/", { dialect: "bash", environment: {} }, {
      path() {}, observeDirectory: () => "directory", unresolvedWord: (_word, error) => goesOn(error), unresolvedState: goesOn, unresolvedPath: () => true,
      command: ({ argv }) => { found.push({ argv, rawWords: argv.map((word) => word ?? ""), raw: argv.join(" "), allowBlockers: [] }); },
    });
  } catch (error) { goesOn(error); }
  const values: LineValues = { commands: found, unread };
  facts.set("line-values", values);
  return values;
}

/** These commands and those in the fixed text they give a nested shell. For deny and ask rules (owner decision 2027-01-02); allow rules judge the command as written. */
function withNestedShellText(commands: readonly ShellRuleCommand[]): readonly ShellRuleCommand[] {
  return commands.flatMap((command) => {
    const argv = command.argv.slice(wrapperPrefixLength(command.argv));
    const shell = SHELLS.includes(baseProgram(argv[0] ?? ""));
    // The first word that is no option: the text of `-c`, or a script, and what follows a script is its own.
    const operand = argv.findIndex((word, index) => index > 0 && !/^[-+]/u.test(word ?? "-") && !/^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/u.test(argv[index - 1] ?? ""));
    const texts = literalShellBodies(argv, "bash").filter((body) => body.dialect !== "powershell" && (!shell || operand < 0 || body.index <= operand)).map((body) => body.text);
    return [command, ...texts.flatMap((text) => {
      const shape = syntaxShapeOf(asParsedShellCommand(text));
      return shape.ok ? withNestedShellText(shape.commands) : [];
    })];
  });
}

type WrittenWord = StageWord & { readonly written?: string };
const OPEN_WORD: WrittenWord = { known: "open", text: OPEN_SIGN };

/** A word of a Bash command as far as the line shows it, an open part as one sign. The file names that a pattern finds and the home folder behind `~` are no code. */
function shownWord({ source, parts }: ShellWord): WrittenWord {
  const home = source.raw.startsWith("~") ? 1 : 0, rest = parts.slice(home);
  const open = rest.some(({ kind }) => kind !== "literal" && kind !== "unicode-escaped" && kind !== "pattern");
  return { known: open ? "open" : "fixed", written: source.raw,
    text: (home ? "~" : "") + rest.map((part) => "value" in part ? part.value : OPEN_SIGN).join("") };
}

/** The words from the one that starts cmd or PowerShell, also behind a wrapper such as `timeout`. */
function otherShellWords({ argv, words }: ShellRuleCommand): WrittenWord[][] {
  const wrapped = isShellWrapperProgram(argv[0] ?? "");
  const at = argv.findIndex((word, index) => (index === 0 || wrapped) && word !== undefined && startsOtherShell(word));
  return at < 0 ? [] : [argv.slice(at).map((text, index): WrittenWord => {
    const written = words?.[at + index];
    return text !== undefined ? { known: "fixed", text } : written ? shownWord(written) : OPEN_WORD;
  })];
}

/** `unread`: the word with a command that nobody can read. `unnamed`: an unknown program has arguments, which a line typed alone leaves open too. */
interface OtherShellStarts { readonly commands: ShellRuleCommand[]; unread?: string; unnamed?: true }

/** The words of a command, one with an open part as unknown; a program in an open folder keeps its name. */
function withOpenWords(argv: readonly (string | undefined)[]): (string | undefined)[] {
  return argv.map((word, index) => {
    if (!word?.includes(OPEN_SIGN)) return word;
    const name = index === 0 ? word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1) : word;
    return name === "" || name.includes(OPEN_SIGN) ? undefined : name;
  });
}

const isCmd = (program: string | undefined): boolean => /^cmd/iu.test(baseProgram(program ?? ""));

/** The same start with the text on its standard input as an argument: `cmd <<< "git push"` is `cmd /c "git push"`. */
function withShownInput({ argv: [name = "", ...args], text }: CommandLineText["fed"][number]): WrittenWord[][] {
  const reads = isCmd(name) ? cmdRunText(args) === undefined : readsPowerShellInput(args);
  return reads ? [[name, isCmd(name) ? "/c" : "-Command", text].map((word) => ({ known: "fixed", text: word }))] : [];
}

/**
 * What cmd and PowerShell start from the text that these commands give them, read by the reader of each language and then like a line typed alone. `carried` are the commands
 * that Ave finds behind a runner, where an empty word may be one it cannot read. For deny and ask rules on Windows; elsewhere `cmd` is a program like any other.
 */
function startedByOtherShells(shown: readonly ShellRuleCommand[], values: readonly ShellRuleCommand[], carried: readonly ShellRuleCommand[], fed: CommandLineText["fed"], source: string, found: OtherShellStarts = { commands: [] }, around = ""): OtherShellStarts {
  const fits = (known: readonly StageWord[], open: readonly StageWord[]) => known.length === open.length && open.every((word, index) => word.known === "open" || word.text === known[index]?.text);
  const written = shown.flatMap(otherShellWords), valued = values.flatMap(otherShellWords);
  // Every start in a loop or behind a changed variable fits each of its values: one of each is enough.
  const stages = [...new Map([...written.flatMap((words) => {
    const same = valued.filter((known) => fits(known, words));
    return same.length > 0 && same.every((known) => known.every((word) => word.known === "fixed")) ? same : [words];
  }), ...fed.flatMap(withShownInput)].map((words) => [JSON.stringify(words), words])).values()];
  stages.push(...valued.filter((known) => !written.some((words) => fits(known, words))));
  for (const { argv } of carried) {
    // The `;` or `+` that ends `find -exec` is no word of the command.
    const ended = /^[;+]$/u.test(argv.at(-1) ?? "") && carried.some((other) => other.argv.length === argv.length - 1 && other.argv.every((word, index) => word === argv[index]));
    if (ended || !startsOtherShell(argv[0] ?? "")) continue;
    // The same words where the line shows them: `find -exec cmd /c "type $F"`.
    const places = shown.flatMap((command) => command.argv.map((_, at) => ({ argv: command.argv.slice(at, at + argv.length), words: command.words?.slice(at) })));
    const place = places.find((found) => found.argv.length === argv.length && argv.every((text, index) => (text || undefined) === found.argv[index]));
    const words = argv.map((text, index): WrittenWord => {
      const written = place?.words?.[index];
      return text ? { known: "fixed", text } : written ? shownWord(written) : OPEN_WORD;
    });
    if (!stages.some((stage) => fits(stage, words))) stages.push(words);
  }
  for (const stage of stages) {
    // cmd fills in `%NAME%` as Bash does `$NAME`.
    const cmd = isCmd(stage[0]?.text);
    const texts = stage.map(({ text }) => cmd ? text.replace(/%\w+(?::[^%\s]*)?%/gu, OPEN_SIGN) : text);
    const shownAs = stage.map((word) => word.written ?? word.text).find((word, index) => texts[index]?.includes(OPEN_SIGN) && !word.includes(OPEN_SIGN)) ?? around;
    const named = nameShownStage(texts.map((text) => ({ known: "fixed", text })), source, 0, undefined, "bash");
    if (named.kind !== "program") continue;
    for (const { words, written, unread } of named.started) {
      const last = stage.at(-1), word = shownAs || (unread === undefined || unread.includes("$open") ? last?.written ?? last?.text ?? "" : unread);
      const line = asParsedShellCommand(words.map((text, index) => shellQuote(text ?? signedWord(written?.[index]))).join(" ")), shape = syntaxShapeOf(line);
      if (!shape.ok || !line.analysis.ok) {
        found.unread ??= word;
        continue;
      }
      const own = withNestedShellText(shape.commands), read = readCommandLineText(line.analysis.program), handed = handedOnCommands(read);
      found.commands.push(...handed.map((command) => ({ ...command, argv: withOpenWords(command.argv) })));
      for (const started of own) {
        const argv = withOpenWords(started.argv);
        found.commands.push({ ...started, argv });
        // One open value may be any command; with a written part or an argument it is a program without a name.
        if (argv[0] === undefined && started.argv.length === 1 && started.argv[0] === OPEN_SIGN) found.unread ??= word;
        else if (argv.length > 0 && argv[0] === undefined) found.unnamed = true;
      }
      // What a cmd or PowerShell inside the text starts stands in `started` already.
      if (!startsOtherShell(words[0] ?? "")) startedByOtherShells(own, [], handed, read.fed, source, found, word);
    }
  }
  return found;
}

export function evaluateShellRules(input: ShellCommandInput, rules: ShellRuleSet, cwd?: string): ShellRuleEvaluation {
  const parsed = asParsedShellCommand(input);
  const command = parsed.command;
  const hasRestrictions = rules.deny.length > 0 || rules.ask.length > 0;
  if (!hasRestrictions && rules.allow.length === 0) return { decision: null, analysisComplete: true, reason: "no shell rules" };
  const proofLimited = command.length > MAX_LITERAL_COMMAND_LENGTH;
  // Restrictive rules use the bounded syntax even when reusable identity is too long.
  const isWindows = process.platform === "win32";
  if (isWindows && proofLimited && !hasRestrictions) return { decision: null, analysisComplete: true, reason: "literal command length limit exceeded" };
  const shape = isWindows
    ? syntaxShapeOf(parsed)
    : hasRestrictions && proofLimited
      ? shellFact(parsed, `restriction-shape\0${cwd ?? ""}`, () => buildSyntaxShape(parsed, { cwd }))
      : analyzeShellForRules(parsed, cwd);

  if (hasRestrictions) {
    // A match on a visible command survives an opaque stage. Deny still takes precedence.
    const visible = shape.ok ? shape.commands : [];
    const ruleLiterals = new Map<BashRuleSpecifier, readonly (string | undefined)[]>();
    const optionSuffixes = new Map<ShellRuleCommand, Map<string, Map<number, number>>>();
    const matching = (list: readonly ShellRuleInput[], commands: readonly ShellRuleCommand[]): ShellRuleInput | undefined => list.find((rule) => {
      let tokens = ruleLiterals.get(rule.spec);
      if (tokens === undefined) {
        tokens = rule.spec.tokens.map((raw) => literalRuleWord(raw, "bash"));
        ruleLiterals.set(rule.spec, tokens);
      }
      return commands.some((cmd) => {
        let suffixes = optionSuffixes.get(cmd);
        if (suffixes === undefined) { suffixes = new Map(); optionSuffixes.set(cmd, suffixes); }
        return matchesBashRuleForRestriction(rule.spec, cmd.argv, tokens, suffixes);
      });
    });
    const values = withLineValues(parsed);
    const shown = withNestedShellText(visible), valued = withNestedShellText(values.commands), read = parsed.analysis.ok ? readCommandLineText(parsed.analysis.program) : undefined, carried = read ? handedOnCommands(read) : [];
    // `env` tells the reader of cmd that a name which the line sets may be the value behind `%name%`.
    const other = isWindows ? startedByOtherShells(shown, valued, carried, read?.fed ?? [], `env ${command}`) : undefined;
    const started = [...shown, ...valued, ...carried, ...other?.commands ?? []];
    const analysisComplete = shape.ok && shape.hidden.length === 0 && !values.unread && !other?.unnamed;
    const deny = matching(rules.deny, started);
    if (deny) return { decision: "deny", analysisComplete, pattern: deny.pattern, reason: `deny rule ${deny.pattern}` };
    const ask = matching(rules.ask, started);
    if (ask) return { decision: "ask", analysisComplete, askMatch: ask.pattern, reason: `ask rule ${ask.pattern}` };
    // Whether the rule is met cannot be told, so it asks.
    const unsure = values.unread && rules.deny.length === 0 || other?.unread !== undefined ? rules.ask[0] : undefined;
    if (unsure) return { decision: "ask", analysisComplete, askMatch: unsure.pattern, reason: `ask rule ${unsure.pattern}` };
    const [open] = rules.deny;
    if (open && other?.unread !== undefined) return { decision: null, analysisComplete, undecided: { word: other.unread, pattern: open.pattern }, reason: `deny rule ${open.pattern} could not be checked` };
    if (!analysisComplete) {
      return {
        decision: null,
        analysisComplete,
        ...(values.unread ? { pastLimit: true as const } : {}),
        reason: `shell rules could not inspect every command (${shape.ok ? shape.hidden[0] ?? (values.unread ? "the line is past the limit of one reading" : "a program without a name") : shape.reason})`,
      };
    }
  }

  if (proofLimited) return { decision: null, analysisComplete: true, reason: "literal command length limit exceeded" };
  if (rules.allow.length === 0) return { decision: null, analysisComplete: true, reason: "no allow rule" };
  if (!shape.ok) return { decision: null, analysisComplete: true, reason: `unparseable: ${shape.reason}` };
  if (shape.hidden.length > 0) return { decision: null, analysisComplete: true, reason: shape.hidden[0]! };
  if (shape.allowBlockers.length > 0) return { decision: null, analysisComplete: true, reason: shape.allowBlockers[0]! };
  if (shape.commands.length === 0) return { decision: null, analysisComplete: true, reason: "no command" };
  const floor = inspectShellCommand(parsed, cwd);
  if (floor.sensitive) return { decision: null, analysisComplete: true, reason: `sensitive path (floor): ${floor.sensitive}` };
  // Floor: destructive text anywhere is never covered by an allow rule.
  // An approved literal-evaluation payload is opaque. Its complete raw text is
  // the exact identity, while destructive checks still inspect the outer argv.
  if ((!floor.exactLiteralEvaluation && (isDestructiveShellText(command)
      || shape.commands.some((cmd) => isDestructiveShellText(cmd.raw))))
    || shape.commands.some((cmd) => isDestructiveShellArgv(floor.exactLiteralEvaluation ? cmd.argv.slice(0, 1) : cmd.argv))) {
    return { decision: null, analysisComplete: true, reason: "destructive command (floor)" };
  }
  // Irreversible forms remain outside reusable command permission.
  for (const cmd of shape.commands) {
    const unreusable = noReusableRuleReason(floor.exactLiteralEvaluation ? cmd.argv.slice(0, 1) : cmd.argv);
    if (unreusable) return { decision: null, analysisComplete: true, reason: `${unreusable} (no allow rule covers it)` };
  }
  if (floor.outcome === "unproven" && !floor.exactLiteralEvaluation) {
    return { decision: null, analysisComplete: true, reason: floor.ordinaryAsk ?? "Shell command requires runtime evaluation" };
  }
  if (floor.exactLiteralEvaluation) {
    if (shape.commands.length !== 1 || shape.commands[0]!.allowBlockers.length > 0) {
      return { decision: null, analysisComplete: true, reason: floor.ordinaryAsk ?? "Shell command requires runtime evaluation" };
    }
    const rule = rules.allow.find((candidate) => !candidate.spec.wildcard && candidate.spec.gitBash !== "prefix"
      && matchesBashRuleExact(candidate.spec, shape.commands[0]!.rawWords));
    return rule
      ? { decision: "allow", analysisComplete: true, patterns: [rule.pattern], reason: `allow rules ${rule.pattern}` }
      : { decision: null, analysisComplete: true, reason: floor.ordinaryAsk ?? "Shell command requires runtime evaluation" };
  }
  const patterns: string[] = [];
  for (const cmd of shape.commands) {
    if (cmd.allowBlockers.length > 0) return { decision: null, analysisComplete: true, reason: cmd.allowBlockers[0]! };
    const rule = rules.allow.find((candidate) => matchesBashRuleExact(candidate.spec, cmd.rawWords));
    if (!rule) return { decision: null, analysisComplete: true, reason: "a subcommand is not covered by any allow rule" };
    if (!patterns.includes(rule.pattern)) patterns.push(rule.pattern);
  }
  return { decision: "allow", analysisComplete: true, patterns, reason: `allow rules ${patterns.join(", ")}` };
}
