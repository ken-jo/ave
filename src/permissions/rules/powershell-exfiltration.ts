import { windowsNativeInvocationFor, type WindowsNativeInvocation } from "../windows-native-invocation.js";
import { admitLocalRoute, localFs, withLocalityDecision, withLookupsSharedOnce } from "../../shared/local-path-io.js";
import { literalGitRevisionArgv } from "./git-readonly-argv.js";
import { effectiveShellWords } from "../../shared/shell-effective-command.js";
import { literalWord, type ShellStatement, type ShellWord } from "../../shared/shell-analysis.js";
import { literalShellBodies, literalShellFlow, recordLiteralShellFlow, type LiteralShellArgument, type LiteralBodyBudget } from "../../shared/shell-literal-bodies.js";
// One bounded parse supplies both exact raw identity and a single static floor pass.
// Runtime values, generated code, callbacks and file mutation are never simulated.
import { COMMON_PARAMETER_ALIASES, COMMON_PARAMETERS,
  bindsPowerShellProviderPaths,
  canonicalPowerShellName,
  hasPowerShellCmdletShape,
  POWERSHELL_COMMAND_POLICIES,
  POWERSHELL_ANALYSIS_LIMITS,
  PowerShellAnalysisContext,
  PowerShellStructuralLimitError,
} from "./powershell-command-policy.js";
import { literalRuleWord } from "./rule-specifier.js";
import { MAX_LITERAL_COMMAND_LENGTH, SHELLS } from "./shell-prefix-values.js";
import type { ShellCommandInput } from "./shell-prefix-policy.js";
import { encodedPowerShellExecutionReason } from "./powershell-encoded-command.js";
import { inspectPosixShellCommand, inspectLiteralShellArgvFacts, literalNativeBoundary, NETWORK_PROGRAMS, sensitivePathInArgumentText, sensitivePathInLiteralArgumentText } from "./shell-exfiltration.js";
import type { VerifiedArgvResolver } from "./verified-argv-authority.js";
import { behindPlainRunner, filesNamedIn, holdsCode, isProgramFile, planCode, planShownCommand, plansConnection, planWorkCommand, type WorkPlan } from "./project-work.js";
import { type NamedStage, nameStage, type StageWord, type StartedCommand, startsItsArgument, type TextReading, unreadStart } from "./named-program.js";
import { proveStaticArgv, type StaticArgvProof } from "./shell-argument-grammar.js";
import { shellFloorBudgetSignals, type ShellFloorSignals, ShellFloorContext, ShellFloorLimitError } from "./shell-floor-policy.js";
import { MAX_SHELL_ANALYSIS_TOKENS, newAnalysisWork, RECORD_WORK, spendAnalysisWork } from "../../shared/shell-analysis-limits.js";
import { isWindowsContainerShell } from "../../shared/container-platform.js";
import { isPowerShellStartupPinned, POWERSHELL_STARTUP_UNPROVEN_REASON } from "../../shared/powershell-startup-policy.js";
import type { HostShellExecutionPlan } from "../host-shell-execution-plan.js";
import {
  classifyPowerShellArchiveTraversal,
  isDefinitePowerShellRecursion,
  mayCarryNativeRecursionSwitch,
  isPowerShellRecursionParameter,
  type PowerShellTraversalArgument,
  type PowerShellTraversalValue,
} from "../../shared/powershell-recursive-traversal.js";

import { createPermissionPathEvidence, enterSettingsFolder, keepProjectEscapes, keepSecretNames, PROTECTED_ROOT_ENTRIES, resolvePathForPolicy, SENSITIVE_PATH_ENTRIES, SENSITIVE_PATH_PATTERNS, type PermissionPathEvidence } from "../sensitive-paths.js";
import { aveHome } from "../../shared/ave-home.js";
import { isPowerShellFilesystemSyntax, localDriveAlias, modelShellPath, powerShellProviderPathReadings } from "../../shared/shell-native-path.js";
import { resolveShellFilesystemPath } from "../../shared/shell-filesystem-path.js";
import { isHarmlessGitVariable } from "../reviewer/host-risk-inspector.js";
import { isWindowsProgramSwitch } from "../../shared/windows-native-command-operands.js";
import { archiveProgram, CURRENT_BRANCH, type FolderListings, keepsGitVariables, inspectImplicitGitWriteTargets, inspectPosixShellPermissionPaths, reachesDriveRoot, openWritesOf, inspectUnknownNativeWriteArguments, inspectUnknownNativeWriteLocation, isProjectGitRead, isProvenGitRead, protectedFilesFound, wildcardFilePattern } from "../../tools/shell-path-policy.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { homedir } from "node:os";
import { isAbsolute, posix, win32 } from "node:path";
import { resolveGuestShellPath, type EverydayGitFacts, type ShellExecutionFacts } from "../../shared/shell-execution.js";
import { platformHost } from "../../main/platform-host.js";

class SharedPowerShellContext extends PowerShellAnalysisContext {
  readonly floor = new ShellFloorContext("powershell");
}

function sharedWork(context: PowerShellAnalysisContext): ShellFloorContext {
  if (!(context instanceof SharedPowerShellContext)) throw new Error("Missing shell analysis context");
  return context.floor;
}

const VISIBLE_SENDER = /(?:[\w.]+\\)?(?:iwr|irm|invoke-webrequest|invoke-restmethod)(?=\s)/iy;

// A sender at a statement or pipeline-stage start of the direct program, optionally module-qualified. Text in quotes or
// nested bodies is not simulated here; inspectParsed binds a nested body's literal -InFile operand.
function directVisibleSender(visible: string): boolean {
  let depth = 0, quote: string | null = null, start = true;
  for (let index = 0; index < visible.length; index += 1) {
    const char = visible[index]!;
    if (quote !== null) {
      if (char === "`" && quote === '"') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (start && depth === 0) {
      if (/\s/.test(char)) continue;
      VISIBLE_SENDER.lastIndex = index;
      if (VISIBLE_SENDER.test(visible)) return true;
    }
    start = false;
    if (char === "`") index += 1;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "{" || char === "(") depth += 1;
    else if (char === "}" || char === ")") depth = Math.max(0, depth - 1);
    else if (char === ";" || char === "|" || char === "\n" || char === "\r") start = true;
  }
  return false;
}

// Publish visible upload evidence before syntax or structural refusal can discard a frame.
// This adds a floor only; it never proves a computed command's launch identity.
function visibleUploadReason(command: string): string | null {
  const visible = normalizeDashes(command.slice(0, POWERSHELL_ANALYSIS_LIMITS.inputChars));
  let sender = directVisibleSender(visible);
  // Literal fragments can identify a sender for a floor without proving its launch.
  for (const expression of visible.matchAll(/&\s*\((\s*(?:'[^']*'|"[^"$`]*")\s*(?:\+\s*(?:'[^']*'|"[^"$`]*")\s*)*)\)/g)) {
    const name = [...expression[1]!.matchAll(/'([^']*)'|"([^"$`]*)"/g)].map(part => part[1] ?? part[2]).join("");
    sender ||= HTTP_CMDLETS.has(canonicalName(name));
  }
  // PowerShell binds any prefix of -InFile on these cmdlets (common -Information* lose), even -I.
  if (sender && /(?:^|[\s"'])-i(?:n(?:f(?:i(?:le?)?)?)?)?(?::|\s)/i.test(visible) && /https?:\/\//i.test(visible)) {
    return "PowerShell upload of a file (visible -InFile)";
  }
  return null;
}

// Lexer

// Every reason the lexer can flag a token with; each one takes the analysis limit.
export const TOKEN_REASONS = { expansion: "runtime here-string expansion", escape: "unsupported here-string escape" } as const;

interface PsWord {
  kind: "word";
  // Source text of the token.
  raw: string;
  // Dequoted text (quotes and backtick escapes removed).
  text: string;
  quoted: boolean;
  // Adjacent bare/quoted fragments are retained for floor inspection, but their argv identity is not modeled.
  adjacent?: true;
  // The whole value of the option before it (`--call='…'`).
  optionValue?: true;
  // `$(…)` bodies inside the word or an expandable string.
  nested: PsPipeline[][];
  reason?: (typeof TOKEN_REASONS)[keyof typeof TOKEN_REASONS];
}

interface PsGroup {
  kind: "group";
  raw: string;
  open: "(" | "$(" | "@(" | "{" | "@{";
  body: PsPipeline[];
  // A block with something glued to its `}` or a member call inside: it may start a program its body does not name.
  unread?: true;
}

type PsToken = PsWord | PsGroup;

interface PsCommand {
  tokens: PsToken[];
  // Where the `&` stands that calls a program for the assignment or the `return` in front of it.
  call?: number;
}

interface PsRedirection {
  target: PsToken;
  commandTokens: readonly PsToken[];
}

interface PsPipeline {
  stages: PsCommand[];
  // Lower-cased variable names this pipeline's output is assigned to.
  assign: string[];
  compound: boolean;
  // Hashtable entry key (`@{ InFile = 'x' }`), when this is one.
  key?: string;
  container?: PsGroup["open"];
}

class PsUnreadable extends Error {}

const GROUP_CLOSER: Record<PsGroup["open"], ")" | "}"> = { "(": ")", "$(": ")", "@(": ")", "{": "}", "@{": "}" };
const WORD_END = /[\s;|&(){},'"]/;
const NULL_VARIABLE_SET = /\$\{?(?:\w+:)?null\}?\s*(?:(?:[-+*/%]|\?\?)?=(?!=)|\+\+|--|in\b)|(?:^|[^\w-])(?:set-variable|new-variable|sv|nv)(?![\w-])|(?:^|[^\w])variable:/iu;

/**
 * PowerShell compiles `$null` as a constant and sends a redirect with an empty target to its null pipe, so `> $null` names no file.
 * A command that tries to set `$null` keeps the reading of any other variable.
 */
export function mayDiscardToPowerShellNull(source: string): boolean {
  return !NULL_VARIABLE_SET.test(source);
}
const MAX_DEPTH = 32;

const UNSUPPORTED_ESCAPE = "unsupported escape";
const UNSUPPORTED_REDIRECTION = "unsupported redirection";

// The tokenizer's complete IsDash set, including parameter and operator spellings.
function normalizeDashes(text: string): string {
  return text.replace(/[\u2013-\u2015]/g, "-");
}

const CONTROL_ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

const ALTERNATE_QUOTE = /[\u2018-\u201e]/;

class Lexer {
  private index = 0;
  private depth = 0;
  private grammarRecords = 0;
  private memberCalls = 0;
  private awaitsMember = false;
  private namesMember = false;
  // Complete command tokens remain usable for positive effects after refusal.
  readonly readable: PsCommand[] = [];
  private nullRedirects: boolean | undefined;
  private readonly nullRedirectSpans: { start: number; end: number }[] = [];
  private quoteScanStart = 0;
  private quoteDelimiterUnproven = false;
  private rootPartial: PsToken[] = [];
  constructor(private readonly source: string, private readonly analysis: PowerShellAnalysisContext) {}

  parseProgram(): PsPipeline[] {
    const body = this.parseBody(undefined);
    if (this.quoteDelimiterUnproven) this.analysis.facts.set("unproven-quote-delimiter", true);
    if (body.some((pipeline) => pipeline.key !== undefined)) throw new PsUnreadable("unsupported assignment target");
    if (this.index < this.source.length) throw new PsUnreadable("unbalanced group");
    return body;
  }

  // Scan consumed source for unsupported delimiters between line comments.
  private scanQuoteDelimiters(): void {
    if (!this.quoteDelimiterUnproven && ALTERNATE_QUOTE.test(this.source.slice(this.quoteScanStart, this.index))) {
      this.quoteDelimiterUnproven = true;
    }
    this.quoteScanStart = this.index;
  }

  // Statements up to `closer` (consumed) or the end of input.
  private parseBody(closer: ")" | "}" | undefined): PsPipeline[] {
    if (++this.depth > MAX_DEPTH) throw new PsUnreadable("nesting too deep");
    const pipelines: PsPipeline[] = [];
    let stages: PsCommand[] = [];
    let tokens: PsToken[] = [];
    let call: number | undefined;
    const chargeToken = (token: PsToken): void => {
      const records = originalRecordCount(token, this.analysis);
      this.grammarRecords += records;
      this.analysis.visits.grammarRecords += records;
      if (this.grammarRecords > MAX_SHELL_ANALYSIS_TOKENS) throw new PowerShellStructuralLimitError("PowerShell total token limit exceeded");
    };
    const pushToken = (token: PsToken): void => {
      chargeToken(token);
      tokens.push(token);
      // Space, a line break or a comment may stand between `.` or `::` and the member.
      this.namesMember = this.awaitsMember;
      this.awaitsMember = token.kind === "word" && !token.quoted && /(?:\.|::)$/u.test(token.raw);
      if (this.depth === 1) this.rootPartial = tokens;
    };
    const endCommand = (): void => {
      if (tokens.length > 0) {
        const command: PsCommand = { tokens, ...(call === undefined ? {} : { call }) };
        stages.push(command);
        this.readable.push(command);
      }
      tokens = [];
      call = undefined;
      if (this.depth === 1) this.rootPartial = [];
    };
    const endPipeline = (): void => {
      if (this.depth === 1) this.scanQuoteDelimiters();
      endCommand();
      if (stages.length > 0) {
        pipelines.push(toPipeline(stages, this.analysis));
      }
      stages = [];
    };
    const src = this.source;
    while (this.index < src.length) {

      const char = src[this.index]!;
      const next = src[this.index + 1];
      if (char === " " || char === "\t") { this.index += 1; continue; }
      if (char === ",") { pushToken(word(",", ",", false, [])); this.index += 1; continue; }
      if (char === "`" && (next === "\n" || next === "\r")) { this.index += next === "\r" && src[this.index + 2] === "\n" ? 3 : 2; continue; }
      // A comma continues its list across line breaks.
      if ((char === "\n" || char === "\r") && isListComma(tokens.at(-1))) { this.index += 1; continue; }
      if (char === "\n" || char === "\r" || char === ";") {
        endPipeline();
        this.index += 1;
        continue;
      }
      if (char === "<" && next === "#") {
        this.analysis.facts.set("unproven-comment", true);
        const end = src.indexOf("#>", this.index + 2);
        if (end === -1) throw new PsUnreadable("unterminated comment");
        this.index = end + 2;
        continue;
      }
      if (char === "#") {
        this.scanQuoteDelimiters();
        this.analysis.facts.set("unproven-comment", true);
        while (this.index < src.length && src[this.index] !== "\n" && src[this.index] !== "\r") { this.index += 1; }
        this.quoteScanStart = this.index;
        continue;
      }
      if (char === ">") {
        if (this.skipNullRedirect(tokens)) continue;
        this.analysis.facts.set("unproven-redirection", true);
        // `2>` names the stream, not an operand.
        const stream = tokens.at(-1);
        if (stream?.kind === "word" && !stream.quoted && /^[1-6*]$/u.test(stream.raw) && src[this.index - 1] === stream.raw && /^\s?$/u.test(src[this.index - 2] ?? "")) tokens.pop();
        this.index += next === ">" ? 2 : 1;
        // Stream merges name another stream, not a filesystem target.
        if (src[this.index] === "&" && /^[1-6](?:$|[\s;|)}])/.test(src.slice(this.index + 1))) {
          this.index += 2;
          continue;
        }
        while (src[this.index] === " " || src[this.index] === "\t") this.index += 1;
        const targetStart = src[this.index];
        if (targetStart === undefined || /[\n\r;|&<>]/.test(targetStart)) throw new PsUnreadable("missing redirection target");
        const targetOpen = groupOpenAt(src, this.index);
        const target = targetOpen ? this.parseGroup(targetOpen) : targetStart === "'" ? this.parseSingleQuoted()
          : targetStart === '"' ? this.parseDoubleQuoted() : this.parseBareword();
        chargeToken(target);
        const redirects = this.analysis.facts.get("filesystem-redirections") as PsRedirection[] | undefined;
        if (redirects) redirects.push({ target, commandTokens: tokens });
        else this.analysis.facts.set("filesystem-redirections", [{ target, commandTokens: tokens }]);
        continue;
      }
      if (char === "|" ) {
        if (next === "|") { endPipeline(); this.index += 2; continue; }
        endCommand();
        this.index += 1;
        continue;
      }
      if (char === "&") {
        if (next === "&") { endPipeline(); this.index += 2; continue; }
        if (tokens.length > 0) {
          if (call !== undefined || stages.length > 0 || !awaitsValue(tokens, closer === "}")) {
            this.analysis.facts.set("unproven-background", true);
            endPipeline();
            this.index += 1;
            continue;
          }
          call = tokens.length;
        }
        pushToken(word("&", "&", false, []));
        this.index += 1;
        continue;
      }
      if (char === ")" || char === "}") {
        if (char !== closer) throw new PsUnreadable("unbalanced group");
        this.index += 1;
        endPipeline();
        this.depth -= 1;
        return pipelines;
      }
      const open = groupOpenAt(src, this.index);
      if (open) {
        if (this.mayCallMember(open, tokens)) this.memberCalls += 1;
        pushToken(this.parseGroup(open));
        continue;
      }
      if ((char === "@") && (next === "'" || next === "\"") && /^[ \t]*\r?\n/.test(src.slice(this.index + 2))) {
        pushToken(this.parseHereString(next));
        continue;
      }
      if (char === "'" || char === "\"") {
        // Argument-mode quote concatenation must not split one runtime path or command name into independently bound operands.
        const previous = src[this.index - 1];
        if (previous && !/[\s;|&(){},:=+<>]/.test(previous)) throw new PsUnreadable("unsupported adjacent string fragment");
        const token = char === "'" ? this.parseSingleQuoted() : this.parseDoubleQuoted();
        if (previous && /[:=+]/.test(previous)) token.adjacent = true;
        const following = src[this.index];
        if (following && !/[\s;|&(){},=+\-<>]/.test(following)) throw new PsUnreadable("unsupported adjacent string fragment");
        if (following && /[=+-]/.test(following)) token.adjacent = true;
        else if (previous === "=") token.optionValue = true;
        pushToken(token);
        continue;
      }
      // `?.`, `?[` or `??` glued to a group is a PowerShell 7 operator, not a wildcard word.
      const glued = /[)}\]]/.test(src[this.index - 1] ?? "") && char === "?";
      const bare = this.parseBareword();
      if (glued) bare.adjacent = true;
      pushToken(bare);
    }
    if (closer !== undefined) throw new PsUnreadable("unterminated group");
    endPipeline();
    this.depth -= 1;
    return pipelines;
  }

  partialCommand(): PsCommand | undefined {
    return this.rootPartial.length === 0 ? undefined : { tokens: [...this.rootPartial] };
  }

  // A member call glues its arguments to the member. So whatever a `(` or `{` is glued to may be one, except what is known to call none:
  // a separator, a keyword, a word operator, an attribute (`[Parameter(`) and a cast (`[int](`).
  private mayCallMember(open: PsGroup["open"], tokens: readonly PsToken[]): boolean {
    if (open !== "(" && open !== "{" || /[\s;|&({,=+*/%<>!?.:-]/u.test(this.source[this.index - 1] ?? " ")) return false;
    const before = tokens.at(-1);
    const keyword = (token: PsToken | undefined): boolean => token?.kind === "word" && !token.quoted && CALLS_NO_MEMBER.has(token.raw.toLowerCase().replace(/^\]/u, ""));
    // `if (…){`
    if (before?.kind === "group") return !(open === "{" && before.open === "(" && keyword(tokens.at(-2)));
    if (before === undefined || this.namesMember) return true;
    const starts = /[\s;|&({,=+*/%<>!]/u.test(this.source[this.index - before.raw.length - 1] ?? " ");
    return !(keyword(before) || WORD_OPERATOR.test(before.raw) || starts && /^(?:\[[\w.]+|(?:\[[\w.,\s[\]]+\])+)$/u.test(before.raw));
  }

  private parseGroup(open: PsGroup["open"]): PsGroup {
    const start = this.index;
    const calls = this.memberCalls;
    const firstSpan = this.nullRedirectSpans.length;
    this.index += open.length;
    const body = this.parseBody(GROUP_CLOSER[open]).map((pipeline) => ({ ...pipeline, container: open }));
    if (open !== "@{" && body.some((pipeline) => pipeline.key !== undefined)) throw new PsUnreadable("unsupported assignment target");
    // The native reading of a group judges its text, which must name no more targets than its body does.
    let raw = "";
    let from = start;
    for (const span of this.nullRedirectSpans.slice(firstSpan)) { raw += this.source.slice(from, span.start); from = span.end; }
    const unread = open === "{" && (this.memberCalls > calls || !/[\s;|&)}>]/u.test(this.source[this.index] ?? " "));
    return { kind: "group", raw: raw + this.source.slice(from, this.index), open, body, ...(unread ? { unread } : {}) };
  }

  private parseSingleQuoted(): PsWord {
    const start = this.index;
    let text = "";
    this.index += 1;
    for (;;) {

      if (this.index >= this.source.length) throw new PsUnreadable("unterminated string");
      const char = this.source[this.index]!;
      if (char === "'") {
        if (this.source[this.index + 1] === "'") { text += "'"; this.index += 2; continue; }
        this.index += 1;
        break;
      }
      text += char;
      this.index += 1;
    }
    return word(this.source.slice(start, this.index), text, true, []);
  }

  private parseDoubleQuoted(): PsWord {
    const start = this.index;
    let text = "";
    const nested: PsPipeline[][] = [];
    this.index += 1;
    for (;;) {

      if (this.index >= this.source.length) throw new PsUnreadable("unterminated string");
      const char = this.source[this.index]!;
      if (char === "`") { text += this.readEscape(); continue; }
      if (char === "\"") {
        if (this.source[this.index + 1] === "\"") { text += "\""; this.index += 2; continue; }
        this.index += 1;
        break;
      }
      if (char === "$" && this.source[this.index + 1] === "(") {
        const group = this.parseGroup("$(");
        nested.push(group.body);
        text += group.raw;
        continue;
      }
      text += char;
      this.index += 1;
    }
    return word(this.source.slice(start, this.index), text, true, nested);
  }

  private parseHereString(quote: "'" | "\""): PsWord {
    const start = this.index;
    const terminator = new RegExp(`\\r?\\n${quote}@`, "g");
    terminator.lastIndex = this.index + 2;
    const end = terminator.exec(this.source);
    if (!end) throw new PsUnreadable("unterminated here-string");
    const contentStart = this.source.indexOf("\n", this.index + 2) + 1;
    let text = this.source.slice(contentStart, end.index);
    this.index = end.index + end[0].length;
    const nested: PsPipeline[][] = [];
    let reason: PsWord["reason"];
    if (quote === "\"") {
      if (subexpressionBodies(text).length > 0) reason = TOKEN_REASONS.expansion;
      text = text.replace(/`(.)/gs, (raw, char: string) => {

        if (/[0abefuv$]/.test(char)) { reason = TOKEN_REASONS.escape; return raw; }
        return CONTROL_ESCAPES[char] ?? char;
      });
    }
    if (reason !== undefined) this.analysis.facts.set("lexer-flagged", true);
    return { ...word(this.source.slice(start, this.index), text, true, nested), reason };
  }

  /**
   * Reads past a redirect to the bare `$null` that follows a command, with the stream number glued to it. Only one that stands
   * after unescaped white space is read so: inside a word `>` is an ordinary character, and `one>$null` is an argument.
   */
  private skipNullRedirect(tokens: PsToken[]): boolean {
    const before = /(?<!`)[ \t\r\n]([1-6*]?)$/.exec(this.source.slice(Math.max(0, this.index - 3), this.index));
    if (!before) return false;
    const redirect = />>?[ \t]*\$null(?=$|[ \t\r\n;|)}]|&&)/iy;
    redirect.lastIndex = this.index;
    if (!redirect.test(this.source)) return false;
    this.nullRedirects ??= mayDiscardToPowerShellNull(this.source);
    const stream = before[1] !== "";
    if (!this.nullRedirects || tokens.length < (stream ? 2 : 1)) return false;
    if (stream) tokens.pop();
    this.nullRedirectSpans.push({ start: stream ? this.index - 1 : this.index, end: redirect.lastIndex });
    this.index = redirect.lastIndex;
    return true;
  }

  private parseBareword(): PsWord {
    const start = this.index;
    let text = "";
    const nested: PsPipeline[][] = [];
    const src = this.source;
    // `--%` stops parsing: the rest of the line is passed verbatim.
    if (normalizeDashes(src.slice(this.index, this.index + 3)) === "--%") {
      let end = this.index;
      while (end < src.length && src[end] !== "\n") {  end += 1; }
      const raw = src.slice(this.index, end);
      this.index = end;
      return word(raw, raw, false, []);
    }
    while (this.index < src.length) {

      const char = src[this.index]!;
      if (char === "`") { text += this.readEscape(); continue; }
      if (char === "<") throw new PsUnreadable(UNSUPPORTED_REDIRECTION);
      if (char === ">") break;
      if (char === "$" && src[this.index + 1] === "(") {
        const group = this.parseGroup("$(");
        nested.push(group.body);
        text += group.raw;
        continue;
      }
      // `${env:HOME}` is one variable token.
      if (char === "$" && src[this.index + 1] === "{") {
        const close = src.indexOf("}", this.index + 2);
        if (close === -1) throw new PsUnreadable("unterminated variable");
        text += src.slice(this.index, close + 1);
        this.index = close + 1;
        continue;
      }
      if (WORD_END.test(char)) break;
      if (char === "@" && (src[this.index + 1] === "{" || src[this.index + 1] === "(")) break;
      text += char;
      this.index += 1;
    }
    if (this.index === start) {
      throw new PsUnreadable("unsupported token");
    }
    return word(src.slice(start, this.index), normalizeDashes(text), false, nested);
  }

  private readEscape(): string {
    const next = this.source[this.index + 1];
    if (next === undefined || /[0abefuv]/.test(next)) throw new PsUnreadable(UNSUPPORTED_ESCAPE);
    this.index += 2;
    if (next === "\r" && this.source[this.index] === "\n") this.index += 1;
    return next === "\r" || next === "\n" ? "" : CONTROL_ESCAPES[next] ?? next;
  }
}

function isListComma(token: PsToken | undefined): boolean {
  return token?.kind === "word" && !token.quoted && token.raw === ",";
}

function word(raw: string, text: string, quoted: boolean, nested: PsPipeline[][]): PsWord {
  return { kind: "word", raw, text, quoted, nested };
}

function originalRecordCount(token: PsToken, analysis: PowerShellAnalysisContext): number {
  if (token.kind !== "word" || token.quoted) return 1;
  if (ASSIGNMENT_OPERATOR.test(token.text)) return 0;
  const text = token.text;
  let cursor = 0;
  const visit = (): string | undefined => {
    analysis.visits.recordScanChars += 1;
    return text[cursor];
  };
  while (visit() === "[") {
    cursor += 1;
    while (cursor < text.length && visit() !== "]") cursor += 1;
    if (cursor >= text.length) return 1;
    cursor += 1;
  }
  if (visit() !== "$") return 1;
  cursor += 1;
  if (visit() === "{") {
    cursor += 1;
    const start = cursor;
    while (cursor < text.length && visit() !== "}") cursor += 1;
    if (cursor === start || cursor >= text.length) return 1;
    cursor += 1;
  } else {
    const start = cursor;
    while (cursor < text.length && /[\w:?]/.test(visit()!)) cursor += 1;
    if (cursor === start) return 1;
  }
  let assignments = 0;
  let lastEquals = -1;
  for (let index = cursor; index < text.length; index += 1) {
    analysis.visits.recordScanChars += 1;
    if (text[index] !== "=") continue;
    assignments += 1;
    lastEquals = index;
  }
  if (assignments === 0) return 1;
  return assignments + Number(lastEquals + 1 < text.length);
}

function groupOpenAt(src: string, index: number): PsGroup["open"] | undefined {
  const char = src[index];
  const next = src[index + 1];
  if (char === "(" || char === "{") return char;
  if ((char === "$" || char === "@") && next === "(") return `${char}(` as "$(" | "@(";
  if (char === "@" && next === "{") return "@{";
  return undefined;
}

// `$(…)` bodies of expandable text (here-strings).
function subexpressionBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "`") { index += 1; continue; }
    if (text[index] !== "$" || text[index + 1] !== "(") continue;
    const start = index + 2;
    let depth = 1;
    for (index = start; index < text.length; index += 1) {
      if (text[index] === "(") {
        if (++depth > MAX_DEPTH) throw new PsUnreadable("nesting too deep");
      } else if (text[index] === ")" && --depth === 0) break;
    }
    if (depth !== 0) throw new PsUnreadable("unterminated subexpression");
    // The body lexer owns nested groups. Recording them again duplicates both
    // their analysis and their semantic word count.
    bodies.push(text.slice(start, index));
  }
  return bodies;
}

const VARIABLE = /^(?:\[[^\]]*\])*\$(?:\{([^}]+)\}|([\w:?]+))$/;
// Every assignment operator: `=`, the arithmetic compounds and the null-coalescing `??=`.
const ASSIGNMENT_OPERATOR = /^(?:[+\-*/%]|\?\?)?=$/;
// A word that starts with an assignment operator, glued (`=Remove-Item`) or not.
const ASSIGNMENT_PREFIX = /^(?:[+\-*/%]|\?\?)?=/;

// Assignments are structural refusal markers. Their tokens stay untouched;
// no value is rewritten, evaluated or reparsed.
function toPipeline(stages: PsCommand[], _budget: PowerShellAnalysisContext): PsPipeline {
  const assign: string[] = [];
  let compound = false;
  let key: string | undefined;
  const first = stages[0]!;
  const head = first.tokens[0];
  const second = first.tokens[1];
  if (head?.kind === "word" && !head.quoted) {
    const inline = /^((?:\[[^\]]*\])*\$(?:\{[^}]+\}|[\w:]+))((?:[+\-*/%]|\?\?)?=)/.exec(head.text);
    const name = inline === null ? VARIABLE.exec(head.text) : VARIABLE.exec(inline[1]!);
    if (inline !== null && name !== null) {
      assign.push((name[1] ?? name[2]!).toLowerCase());
      compound = inline[2] !== "=";
    } else if (second?.kind === "word" && !second.quoted && ASSIGNMENT_OPERATOR.test(second.text)) {
      if (name !== null) assign.push((name[1] ?? name[2]!).toLowerCase());
      else key = head.text;
      compound = second.text !== "=";
    } else if (/^[A-Za-z_][\w-]*=/.test(head.text)) key = head.text.slice(0, head.text.indexOf("="));
  }
  return { stages, assign, compound, ...(key === undefined ? {} : { key }) };
}

/** Where the first statement behind `[CmdletBinding()] param(…)` on the same line starts; 0 without a declaration. */
function behindDeclaration(tokens: readonly PsToken[]): number {
  const param = tokens.findIndex((token, at) => token.kind === "word" && !token.quoted && tokens[at + 1]?.raw.startsWith("(") === true &&
    (at === 0 ? /^param$/iu : /(?:^|\])param$/iu).test(token.raw) && (at === 0 || tokens[0]?.raw.startsWith("[") === true));
  return param < 0 ? 0 : param + 2;
}

/** `foreach ($name in …`: the command that gives the list follows. */
function listsFor(tokens: readonly PsToken[]): boolean {
  const [variable, word] = tokens;
  return variable?.kind === "word" && !variable.quoted && variable.raw.startsWith("$") && word?.kind === "word" && !word.quoted && /^in$/iu.test(word.raw);
}

// An assignment operator, with the targets glued to it.
const ENDS_TARGET = /^(?=.)(?:(?:[+\-*/%]|\?\?)?=)?(?:(?:\[[^\]]*\])*\$(?:\{[^}]+\}|[\w:]+)(?:[+\-*/%]|\?\?)?=)*$/u;

/**
 * Whether a command must follow what the statement holds so far, so that `&` calls it: behind a declaration, `return`, `throw`, `exit`, `foreach ($x in`
 * and assignment targets. In `git config x = &` the `=` is an argument, and `&` ends the command.
 */
function awaitsValue(all: readonly PsToken[], inBraces: boolean): boolean {
  const bare = (token: PsToken | undefined): string => token?.kind === "word" && !token.quoted ? token.text : "";
  const statement = all.slice(behindDeclaration(all));
  const tokens = /^(?:return|throw|exit)$/iu.test(bare(statement[0])) ? statement.slice(1) : statement;
  const [head] = tokens;
  if (!head || tokens.length === 2 && listsFor(tokens)) return true;
  const target = (token: PsToken): boolean => token.kind === "group" || /^[$@[]/u.test(token.text) && !token.quoted;
  // The key of a hashtable is a target as well.
  const key = inBraces && tokens.length === 1 && /^[\w-]+=$/u.test(bare(head));
  return key || ENDS_TARGET.test(bare(tokens.at(-1))) && (target(head) || bare(head) === "" || inBraces && tokens.length === 2 || ENDS_TARGET.test(bare(head)))
    && tokens.every((token, at) => at === 0 || !ENDS_TARGET.test(bare(tokens[at - 1])) || target(token) || ENDS_TARGET.test(bare(token)));
}

const commandAfterAssignment = new WeakMap<PsCommand, PsCommand | null>();
const assignmentStage = new WeakMap<PsCommand, PsCommand>();

/** A variable, cast or index head followed by an assignment operator, spaced or glued to either side. */
function assignmentShaped(tokens: readonly PsToken[]): boolean {
  const head = tokens[0];
  if (head?.kind !== "word" || head.quoted || !/^[$@[(]/u.test(head.text)) return false;
  return /^[^=]*=/su.test(head.text) || tokens.slice(1).some((token) => token.kind === "word" && !token.quoted && ASSIGNMENT_PREFIX.test(token.text));
}

// Targets glued to their operators at the start of a word (`$a=$b=`), and the start of a command name.
const GLUED_TARGETS = /^(?:(?:\[[^\]]*\])*\$(?:\{[^}]+\}|[\w:]+)(?:[+\-*/%]|\?\?)?=)+/u;
const COMMAND_START = /^[\p{L}_&.`]/u;

/**
 * The command a stage runs: the first stage of an assignment pipeline, or of an assignment chain (`$x = $y = …`),
 * without its targets and operators, of a `return`/`exit`/`throw` statement without its keyword, or of the list of a `foreach`. null when the
 * assignment cannot be split here (`$x=Remove-Item`, `$x =Remove-Item`, `$a, $b = …`), so its command stays unread.
 */
function stageCommand(pipeline: PsPipeline, stageIndex: number): PsCommand | null {
  const command = pipeline.stages[stageIndex]!;
  if (stageIndex !== 0) return command;
  const cached = commandAfterAssignment.get(command);
  if (cached !== undefined) return cached;
  const { tokens } = command;
  const head = tokens[0];
  const operator = tokens.findIndex((token) => token.kind === "word" && !token.quoted && ASSIGNMENT_OPERATOR.test(token.text));
  let result: PsCommand | null = command;
  if (pipeline.assign.length > 0 || pipeline.key !== undefined) {
    const inline = head?.kind === "word" && !head.quoted && operator !== 1 ? /^[^=]*=(.*)$/su.exec(head.text) : null;
    // A command name glued to the operator is not split here; a glued value (`a=1`) is not a command.
    result = inline !== null && COMMAND_START.test((inline[1] ?? "").replace(GLUED_TARGETS, "")) ? null
      : { tokens: tokens.slice(operator >= 0 ? operator + 1 : 1) };
  } else if (assignmentShaped(tokens)) result = null;
  // `return`, `exit` and `throw` run the pipeline that follows them.
  else if (head?.kind === "word" && !head.quoted && /^(?:return|exit|throw)$/iu.test(head.text) && tokens.length > 1) result = { tokens: tokens.slice(1) };
  else if (tokens.length > 2 && listsFor(tokens)) result = { tokens: tokens.slice(2) };
  if (result !== null && command.call !== undefined) result = { tokens: tokens.slice(command.call) };
  else if (result !== null && result !== command) {
    let start = tokens.length - result.tokens.length;
    for (;;) {
      const target = tokens[start];
      const next = tokens[start + 1];
      if (target?.kind !== "word" || target.quoted || !/^[$@[(]/u.test(target.text)) break;
      const glued = /^[^=]*=(.*)$/su.exec(target.text);
      let rest: string;
      if (glued !== null) {
        rest = glued[1] ?? "";
        start += 1;
      } else if (next?.kind === "word" && !next.quoted && ASSIGNMENT_PREFIX.test(next.text)) {
        rest = next.text.replace(ASSIGNMENT_PREFIX, "");
        start += 2;
      } else break;
      if (COMMAND_START.test(rest.replace(GLUED_TARGETS, ""))) {
        result = null;
        break;
      }
    }
    if (result !== null && start !== tokens.length - result.tokens.length) result = { tokens: tokens.slice(start) };
  }
  commandAfterAssignment.set(command, result);
  if (result !== null && result !== command) assignmentStage.set(result, command);
  return result;
}

// Static command facts

const RUNTIME_EVALUATION_REASON = "Shell command requires runtime evaluation";
const HTTP_CMDLETS = new Set(["invoke-webrequest", "invoke-restmethod"]);
const literalWordValues = new WeakMap<PsWord, string | null>();

function literalWordValue(token: PsToken): string | undefined {
  if (token.kind !== "word") return undefined;
  const cached = literalWordValues.get(token);
  if (cached !== undefined) return cached ?? undefined;
  let value = token.nested.length === 0 && token.reason === undefined && !token.adjacent
    ? literalRuleWord(token.raw, "powershell") : undefined;
  // In argument mode an embedded `@` is ordinary text (`user@host`); only a
  // leading `@` can introduce splatting or a collection literal.
  if (value === undefined && !token.quoted && token.raw[0] !== "@" && token.raw.includes("@")
    && literalRuleWord(token.raw.replaceAll("@", "a"), "powershell") !== undefined) value = token.text;
  // A command name reads as the native parser resolves it (`Set-C\`ontent`); an escaped argument stays unread.
  if (value !== token.text && commandNameTokens.has(token) && readableSpelling(token)) value = token.text;
  literalWordValues.set(token, value ?? null);
  return value;
}

function readableSpelling(token: PsWord): boolean {
  return token.nested.length === 0 && token.reason === undefined && !token.adjacent && token.raw.includes("`")
    && !/\p{Cc}/u.test(token.text) && literalRuleWord(token.text, "powershell") === token.text;
}
const SPELLING_VARIANT = /[`\u2013-\u2015]/u;

const commandNameTokens = new WeakSet<PsToken>();

// Outside quotes the native parser splits on these separators, keeps an escaped line break in the token, and keeps a
// dash variant inside a word (it folds one only where a parameter starts); a control character is unproven too.
const UNPROVEN_BARE_TEXT = /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|`[\r\n]|(?![\t\n\r])\p{Cc}/u;
const INNER_DASH_VARIANT = /^.+[\u2013-\u2015]/su;
// PowerShell 7 operators the 5.1 reading does not model: `??`, `??=`, and `?.`/`?[` after a braced variable or a group
// (a word glued to a group, checked where the word is read).
const POWERSHELL_7_OPERATOR = /^\?\?$|\?\?=|[})\]]\?(?:\?|\.|\[)/u;

const BLOCK_STATEMENTS = new Set(["if", "elseif", "else", "switch", "foreach", "for", "while", "do", "until", "try", "catch", "finally", "trap",
  "function", "filter", "workflow", "data", "class", "enum", "configuration"]);
const STATEMENT_CONTINUATIONS = new Set(["else", "elseif", "catch", "finally", "while", "until"]);

/**
 * Whether a block statement is followed by more text in the same stage. The native parser ends the statement at its
 * block and starts a new one (`if (1) {} Remove-Item x`), which this reading would take as arguments.
 */
function statementTail(tokens: readonly PsToken[]): boolean {
  const head = tokens[0];
  if (head?.kind !== "word" || head.quoted || !BLOCK_STATEMENTS.has(head.text.toLowerCase())) return false;
  const block = tokens.findIndex((token) => token.kind === "group" && token.open === "{");
  if (block < 0) return false;
  let previous = "";
  for (const token of tokens.slice(block + 1)) {
    if (token.kind === "group") { previous = ""; continue; }
    const text = token.quoted ? "" : token.text.toLowerCase();
    const catchType = text.startsWith("[") && (previous === "catch" || previous === "," || previous.startsWith("["));
    if (!STATEMENT_CONTINUATIONS.has(text) && !catchType && text !== ",") return true;
    previous = text;
  }
  return false;
}

/**
 * Marks every command-name token, and reports whether the lexer's reading is unproven: a name whose escape does not
 * read as plain text or that keeps a dash variant, or a bare word the native parser may split or spell differently.
 */
function unprovenPowerShellReading(pipelines: readonly PsPipeline[], redirects: readonly PsRedirection[] = []): boolean {
  let unproven = false;
  const pending = [...pipelines];
  const readToken = (token: PsToken) => {
    if (token.kind === "group") pending.push(...token.body);
    else {
      unproven ||= !token.quoted && (UNPROVEN_BARE_TEXT.test(token.raw) || INNER_DASH_VARIANT.test(token.raw) || POWERSHELL_7_OPERATOR.test(token.raw)
        || token.adjacent === true && /^\?(?:\?|\.|\[)/u.test(token.raw));
      for (const body of token.nested) pending.push(...body);
    }
  };
  for (const redirect of redirects) readToken(redirect.target);
  for (let pipeline = pending.pop(); pipeline !== undefined; pipeline = pending.pop()) {
    for (const [stageIndex, stage] of pipeline.stages.entries()) {
      const command = stageCommand(pipeline, stageIndex);
      unproven ||= command === null;
      const [head, target] = command?.tokens ?? [];
      const name = head?.kind === "word" && !head.quoted && (head.text === "&" || head.text === ".") ? target : head;
      if (name?.kind === "word") commandNameTokens.add(name);
      // The assignment target keeps the spelling proof it had as the stage head.
      // A quoted text that nothing calls is a value.
      for (const word of [name === head && head?.kind === "word" && head.quoted ? undefined : name, command === stage ? undefined : stage.tokens[0]]) {
        if (word?.kind !== "word" || !SPELLING_VARIANT.test(word.raw)) continue;
        const value = literalWordValue(word);
        unproven ||= value === undefined || SPELLING_VARIANT.test(value) || /`[\r\n]/u.test(word.raw);
      }
      for (const token of stage.tokens) readToken(token);
      unproven ||= command !== null && statementTail(command.tokens);
      // A ternary `?` stands after the stage head; at the head it is the Where-Object alias.
      unproven ||= stage.tokens.slice(1).some((token) => token.kind === "word" && !token.quoted && token.raw === "?");
    }
  }
  return unproven;
}


/** Every stage's command name, nested ones included, in source order as the decision reads it, for parity with the native parser. */
export function _powerShellCommandNamesForTest(command: string): { limited: boolean; names: (string | undefined)[] } {
  const parsed = parsePowerShellCommand(command);
  const names: (string | undefined)[] = [];
  const visit = (pipelines: readonly PsPipeline[]) => {
    for (const [pipeline, stageIndex, stage] of pipelines.flatMap((pipeline) => pipeline.stages.map((stage, index) => [pipeline, index, stage] as const))) {
      const [head, target] = stageCommand(pipeline, stageIndex)?.tokens ?? [];
      const name = head?.kind === "word" && !head.quoted && (head.text === "&" || head.text === ".") ? target : head;
      names.push(name?.kind === "word" ? literalWordValue(name) : undefined);
      for (const token of stage.tokens) {
        if (token.kind === "group") visit(token.body);
        else for (const body of token.nested) visit(body);
      }
    }
  };
  visit(parsed.syntax.pipelines ?? []);
  return { limited: parsed.analysisLimited || parsed.syntax.pipelines === null, names };
}

function commandArgv(command: PsCommand): (string | null)[] | null {
  return command.tokens.length === 0 ? null : command.tokens.map((token) => literalWordValue(token) ?? null);
}

/** The folder that one of Windows PowerShell's own functions enters: `cd..`, `cd\` and `D:`. */
function shorthandFolder(head: PsToken | undefined): string | undefined {
  const [, folder, drive] = head?.kind === "word" && !head.quoted && /^(?:cd(\.\.|\\)|([a-z]:))$/iu.exec(head.raw) || [];
  return folder ?? drive;
}

function literalCommandArgv(command: PsCommand): (string | undefined)[] {
  const argv = command.tokens.map(literalWordValue);
  if (argv[0] !== "git" || !argv.includes(undefined)) return argv;
  return literalGitRevisionArgv(argv, command.tokens.map(token =>
    token.kind === "word" && !token.quoted && token.nested.length === 0 && token.reason === undefined && !token.adjacent ? token.raw : undefined));
}

function ruleArgv(command: PsCommand): (string | null)[] | null {
  if (command.tokens[0]?.kind !== "word" || command.tokens[0].quoted) return null;
  const argv = command.tokens.map((token, index) => {
    const value = literalWordValue(token);
    return value === undefined ? null : index === 0 ? value : token.raw;
  });
  return argv.length === 0 || argv[0] === null || argv[0] === "." ? null : argv;
}

function canonicalName(text: string): string { return canonicalPowerShellName(text); }

interface StaticStage {
  command: PsCommand;
  argv: readonly (string | undefined)[];
  visible: readonly (string | undefined)[];
  raw: readonly string[];
  name: string | undefined;
  fedByPipeline: boolean;
  pipelineId: number;
  proof: StaticArgvProof;
  /** Pattern data is known only to effect inspection, never reusable argv identity. */
  permissionPatternArgv?: readonly string[];
}

/**
 * Every name the command may define as an alias or function: the word after `function` or `filter`, and each literal
 * operand of Set-Alias or New-Alias (the alias and its target alike, whatever parameter binds them).
 */
function inlineDefinedCommandNames(stages: readonly StaticStage[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stage of stages) {
    const head = stage.argv[0]?.toLowerCase();
    if ((head === "function" || head === "filter") && stage.argv[1] !== undefined) names.add(canonicalName(stage.argv[1]));
    if (stage.name === "set-alias" || stage.name === "new-alias") {
      for (const value of stage.argv.slice(1)) if (value !== undefined && !value.startsWith("-")) names.add(canonicalName(value));
    }
  }
  return names;
}

/** A literal call target retains its effects without acquiring reusable argv proof. */
function permissionEffectStage(stage: StaticStage): StaticStage {
  if (stage.permissionPatternArgv !== undefined) return { ...stage, argv: stage.permissionPatternArgv };
  const first = stage.command.tokens[0];
  // Dot-sourcing a command runs it like `&`, in the caller's scope.
  if (first?.kind !== "word" || !["&", "."].includes(first.raw) || first.quoted || stage.argv[1] === undefined) return stage;
  return { ...stage, command: { tokens: stage.command.tokens.slice(1) }, argv: stage.argv.slice(1),
    visible: stage.visible.slice(1), raw: stage.raw.slice(1), name: canonicalName(stage.argv[1]),
    proof: stage.proof.kind === "literal-evaluation"
      ? { ...stage.proof, payloadIndexes: stage.proof.payloadIndexes.filter(index => index > 0).map(index => index - 1) }
      : stage.proof };
}

interface StaticProgram {
  stages: StaticStage[];
  /** An HTTP upload in a nested body; its stage is not part of the direct program. */
  nestedUpload: string | null;
  dynamic: boolean;
  /** An isolated read-only cmdlet whose unknown argv slots are typed patterns. */
  permissionPatternData?: true;
  literalEvaluation: StaticStage | null;
  encodedReason: string | null;
}

function optionName(text: string): string { return normalizeDashes(text).toLowerCase(); }

/** The words of a command whose only unread words are wildcards: a filter of Get-ChildItem, or a path whose folder is written out. */
function patternArgv(command: PsCommand, analysis: PowerShellAnalysisContext): readonly string[] | undefined {
  const head = command.tokens[0];
  if (head?.kind !== "word" || head.quoted || head.nested.length !== 0 || head.adjacent
    || literalWordValue(head) === undefined) return undefined;
  const lists = canonicalName(literalWordValue(head) ?? "") === "get-childitem";
  const argv = command.tokens.map(literalWordValue);
  let changed = false;
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] !== undefined) continue;
    const previous = command.tokens[index - 1];
    const token = command.tokens[index]!;
    const namedValue = lists && previous?.kind === "word" && !previous.quoted
      && /^-(?:filter|include|exclude)$/iu.test(previous.raw);
    const inline = lists && token.kind === "word" && !token.quoted
      ? /^-(filter|include|exclude):(.*)$/iu.exec(token.raw) : null;
    const value = namedValue ? wildcardWordValue(token) : inline ? wildcardText(inline[2]!) : previous?.kind === "word" && /^-l/iu.test(previous.raw) ? undefined : writtenFolderWildcard(token);
    if (value === undefined || token.kind !== "word" || token.nested.length !== 0
      || token.adjacent || token.reason !== undefined) return undefined;
    argv[index] = inline ? "-" + inline[1] + ":" + value : value;
    changed = true;
  }
  if (!changed || argv.some(value => value === undefined)) return undefined;
  const raw = command.tokens.map(token => token.raw);
  const proof = proveStaticArgv(argv, "powershell", raw, analysis.visits);
  return proof.kind === "static-complete" && !proof.changesState ? argv as string[] : undefined;
}

/** The whole text as the decision reads it, and what each of its commands became. */
interface PowerShellReading { plan: WorkPlan; parts: ReadonlyMap<PsCommand, PlannedCommand>; named: ReadonlyMap<PsCommand, readonly NamedCommand[]> }
type PlannedCommand = ReturnType<typeof planCode>;

// A value given to an environment variable. A bare word there is a command.
const ENVIRONMENT_VALUE = /^\$(?:env:|\{env:)(\w+)\}?\s*(?:=\s*(?:'([^'\u2018-\u201b]*)'|"([^"$`\u201c-\u201e]*)"|(\d+))$|\S*=|)/iu;
// `7z` is a program, `1kb` and `1..3` are values.
const EXPRESSION_HEAD = /^(?:[$[!-]|\d+(?:\.\.?\S*|[dl]|[kmgtp]b)?$)/iu;
/** A tilde inside a bare word is no home folder: `HEAD~1` is a revision. A word with a path separator stays unread. */
function withRevisions(argv: readonly (string | undefined)[], raw: readonly string[]): (string | undefined)[] {
  return argv.map((value, index) => value ?? (/^[\w.^-]+~[\w.^~-]*$/u.test(raw[index] ?? "") ? raw[index] : undefined));
}

/** The words of a command, with the revisions a proven git read names. */
function workArgv(argv: (string | undefined)[], raw: readonly string[]): (string | undefined)[] {
  const revisions = withRevisions(argv, raw);
  return isProvenGitRead(revisions) ? revisions : argv;
}

// The text behind it is a pattern, not a file.
const PATTERN_OPERATOR = /^-(?:[ci]?(?:not)?(?:match|replace|split)|pattern)$/iu;
// `"\\n"` and `/\s/` in code name no other computer: that takes a share too.
const ESCAPED_START = /^[\\/]{2,}(?=[^\\/]*[\\/]*$)/u;
const WILDCARD_ENDING = /^\*?\.\w+$/u;
// Types whose objects open connections, and methods that delete.
const CONNECTING_TYPE = /\bnet\.(?:web|http|sockets|mail|dns)|\b(?:http|web|tcp|udp|smtp)client\b/iu;
const DELETING_METHOD = /(?:::|\.)delete$/iu;
// They act outside the isolation, or on what runs there. What only reads (`Get-Service`) does not.
const ACTS_OUTSIDE = /^(?:(?!get-|test-).*-(?:scheduled(?:task|job)\w*|wmi\w*|cim\w*|service|computer|pssession)|register-\w+event|invoke-(?:command|item)|stop-process|kill|spps|set-executionpolicy)$/u;

/** The words of a command as code; the blocks and expressions in it are read on their own. */
function codeText(tokens: readonly PsToken[]): string {
  const words = tokens.filter((token, index) => token.kind === "word" && !PATTERN_OPERATOR.test(tokens[index - 1]?.raw ?? ""));
  // `*.env` finds `.env`, `*.pem` any key.
  return words.flatMap(({ raw }) => WILDCARD_ENDING.test(raw) ? [raw.replace("*", ""), raw.replace("*", "x")].map((name) => `"${name}"`) : [raw]).join(" ")
    .replace(/\b[a-z][a-z\d+.-]+:\/\/[^\s'",;)]*/giu, "")
    .replace(/\$(?:\{home\}|home|\{?env:(?:userprofile|home)\}?)(?=[\\/])/giu, "~")
    .replace(/\$\{?env:appdata\}?(?=[\\/])/giu, "~/AppData/Roaming").replace(/\$\{?env:localappdata\}?(?=[\\/])/giu, "~/AppData/Local");
}

const isNoPolicyOption = (word: string | undefined): boolean => !/^-(?:ep|ex\w*)$/iu.test(word ?? "");

/** A command named by its words: with a question of its own, as a program Ave knows how to judge, or undefined where only its text is left. */
function planNamedCommand(argv: readonly (string | undefined)[], raw: readonly string[], piped: boolean, fromCmd: boolean): PlannedCommand | undefined {
  const words = argv.map((word) => word ?? "");
  const first = words[0] ?? "", name = fromCmd ? first.toLowerCase() : canonicalName(first);
  const program = name.replace(/^.*[\\/]/u, "").replace(/\.exe$/u, "");
  const policy = fromCmd ? undefined : POWERSHELL_COMMAND_POLICIES[name];
  // The policy of a program names everything it could do, a cmdlet's what it does.
  const connects = policy !== undefined && policy.native === undefined && policy.effects.includes("network");
  const sends = connects || NETWORK_PROGRAMS.has(program);
  const known = (command: PlannedCommand): PlannedCommand => sends ? { ...command, sends: true } : command;
  const always: PlannedCommand = known({ ...planCode(""), argv: words, code: [], asks: "always" });
  if (!fromCmd && (name === "remove-item" || connects || ACTS_OUTSIDE.test(name)
    || name === "start-process" && raw.some((word) => /^-(?:verb?|c(?:r[a-z]*)?)(?::|$)/iu.test(word))
    || name === "new-object" && raw.some((word) => /^-com/iu.test(word)))
    // The execution policy is no part of what the command does.
    || encodedPowerShellExecutionReason(argv.filter(isNoPolicyOption), raw.filter(isNoPolicyOption)) !== null) return always;
  const literal = argv.every((word) => word !== undefined);
  const work = literal ? planWorkCommand(words, raw, "powershell", piped) : undefined;
  const switches = words.filter((word, index) => isWindowsProgramSwitch(words, index, fromCmd) || isFindstrSwitch(program, word));
  const planned = work?.operands && switches.length > 0 ? { ...work, operands: work.operands.filter((word) => !switches.includes(word)) } : work;
  if (planned) return known(planned);
  const shown = planShownCommand(words, sends);
  if (shown) return known(shown);
  // Ave reads no text of another system's shell.
  return SHELLS.includes(program) && !["powershell", "pwsh", "cmd"].includes(program) && literal ? always : undefined;
}

/** `/s` is a switch of findstr, never a file. */
const isFindstrSwitch = (program: string, word: string): boolean => program === "findstr" && /^\/[a-z]+$/iu.test(word);

/** A program with open words keeps the answer for its place and for the words that can be read; a word without a variable or an escape is given on as it stands. */
function planReadableWords(argv: readonly (string | undefined)[], raw: readonly string[], piped: boolean): PlannedCommand[] {
  if (argv.every((word) => word !== undefined)) return [];
  const readable = argv.flatMap((word, index) => word ?? (/["'`$(){}]/u.test(raw[index] ?? "") ? [] : (raw[index] ?? "").replace(/^-[^~]*(?=~[\\/])/u, "")));
  const program = planWorkCommand(readable, readable, "powershell", piped);
  return program?.unknown ? [{ ...program, operands: program.operands?.filter((word) => !isFindstrSwitch(canonicalName(readable[0] ?? "").replace(/\.exe$/u, ""), word)) }] : [];
}

/** A command that the line names in another way than by its first word, as it reads when it is written out. */
interface NamedCommand { readonly argv: readonly (string | undefined)[]; readonly raw: readonly string[]; readonly piped: boolean; readonly fromCmd: boolean }

/** Git by its full path is Git: only under its own name do its words have the grammar that tells a read from a change. */
function writtenName<T extends string | undefined>(program: T): T | string {
  return program !== undefined && isAbsolute(program) && /[\\/]git(?:\.exe)?$/iu.test(program) ? "git" : program;
}

/** The commands a stage names although its own words do not show them: the program, when its first word is open, and what it starts. Each gets the questions it has when it is written out. */
function namedCommands(stage: NamedStage, raw: readonly string[], openHead: boolean, piped: boolean): NamedCommand[] {
  if (stage.kind === "unknown") return [];
  const fromCmd = canonicalName(stage.words[0] ?? "").replace(/\.exe$/u, "") === "cmd";
  const found: readonly (StartedCommand & { readonly fromCmd?: true })[] = [
    ...openHead ? [{ words: stage.words, written: raw, ...stage.openFolder ? { openFolder: true as const } : {}, ...piped ? { piped: true as const } : {} }] : [],
    // The code of the whole stage already stands for a started program without a name.
    ...stage.started.filter(({ words }) => words[0] != null).map((command) => ({ ...command, ...fromCmd ? { fromCmd: true as const } : {} }))];
  return found.map(({ words, written, openFolder, piped: behindPipe, fromCmd: cmd }) => {
    const [program = null, ...rest] = words;
    const leaf = openFolder ? program?.replace(/^\.\\/u, "") : undefined, bare = leaf?.replace(/\.(?:exe|com|cmd|bat)$/iu, "");
    // Without its ending the name may be another command: `curl` is a cmdlet.
    const head = bare !== undefined && canonicalName(bare) === bare.toLowerCase() ? bare : writtenName(program ?? undefined);
    const argv = [head, ...rest].map((word) => word ?? undefined);
    return { argv, raw: argv.map((word, index) => word ?? written?.[index] ?? "$"), piped: behindPipe === true, fromCmd: cmd === true };
  });
}

/**
 * Reads the text once, blocks and expressions included: each command Ave can name gets the question it has alone, and everything else counts as the
 * lines of a script file do, by the files it names.
 */
function readPowerShell(parsed: ParsedPowerShellCommand, pipelines: readonly PsPipeline[], redirects: readonly PsRedirection[]): PowerShellReading | undefined {
  const plans: WorkPlan[] = [], parts = new Map<PsCommand, PlannedCommand>(), named = new Map<PsCommand, readonly NamedCommand[]>();
  const programs = programValues(parsed);
  const expression = (tokens: readonly PsToken[]): PlannedCommand => {
    const own = tokens.filter((token) => token.kind === "word" && !token.quoted).map(({ raw }) => raw);
    return { ...planCode(codeText(tokens)), ...(own.some((word) => CONNECTING_TYPE.test(word)) ? { sends: true as const } : {}),
      ...(own.some((word) => DELETING_METHOD.test(word) || CONNECTING_TYPE.test(word)) ? { asks: "always" as const } : {}) };
  };
  // The one answer for a program without a name: in the isolation it counts like a script file (owner answer 2027-01-01). A saved rule that cannot be compared with it refuses it elsewhere.
  const unknownProgram = expression;
  const planNamed = (command: PsCommand, found: readonly NamedCommand[]): PlannedCommand[] => {
    named.set(command, found);
    return found.flatMap(({ argv, raw, piped, fromCmd }) => planNamedCommand(argv, raw, piped, fromCmd) ?? planReadableWords(argv, raw, piped));
  };
  const planStage = (command: PsCommand, before: PsToken | undefined, piped: boolean): PlannedCommand[] => {
    const called = command.tokens[0]?.kind === "word" && !command.tokens[0].quoted && ["&", "."].includes(command.tokens[0].raw);
    const tokens = called ? command.tokens.slice(1) : command.tokens;
    const [head] = tokens;
    if (!head) return [];
    if (programs.has(head)) return [planCode("")];
    const folder = shorthandFolder(head);
    const argv = folder === undefined ? workArgv(literalCommandArgv({ tokens }), tokens.map((token) => token.raw)) : ["set-location", folder];
    if (head.kind === "group" || !called && (argv[0] === undefined || head.quoted || EXPRESSION_HEAD.test(head.raw))
      || !called && POWERSHELL_KEYWORDS.has(head.raw.toLowerCase())) return [expression(tokens)];
    const stage = namePowerShellStage(tokens, called, before, parsed);
    if (argv[0] === undefined) {
      if (stage.kind === "unknown") return [unknownProgram(tokens)];
      return [expression(tokens), ...planNamed(command, namedCommands(stage, tokens.map(({ raw }) => raw), true, piped))];
    }
    argv[0] = writtenName(argv[0]);
    const raw = folder === undefined ? [argv[0], ...tokens.slice(1).map((token) => token.raw)] : ["set-location", folder];
    const planned = planNamedCommand(argv, raw, piped, false);
    if (planned) return [planned];
    const name = canonicalName(argv[0]).replace(/\.exe$/u, "");
    const code = planCode(codeText(tokens.filter(({ raw }) => !isFindstrSwitch(name, raw))));
    if (name === "new-object" && raw.some((word) => CONNECTING_TYPE.test(word))) return [{ ...code, sends: true, asks: "always" }];
    if (NETWORK_PROGRAMS.has(name)) return [{ ...code, sends: true }];
    return [code, ...planReadableWords(argv, raw, piped), ...planNamed(command, namedCommands(stage, raw, false, piped))];
  };
  const variables: Record<string, string | undefined> = {};
  let readsGit = false, gitOnly = false, runsOther = false;
  const visit = (body: readonly PsPipeline[]): void => {
    for (const pipeline of body) {
      const stages: WorkPlan[] = [], entered: WorkPlan[] = [];
      for (const [index, source] of pipeline.stages.entries()) {
        for (const token of source.tokens) if (token.kind === "group") visit(token.body); else token.nested.forEach(visit);
        const command = stageCommand(pipeline, index);
        const [match, variable, single, double, digits] = index === 0 && ENVIRONMENT_VALUE.exec(source.tokens.map(({ raw }) => raw).join(" ")) || [];
        // A variable that decides what starts, or where its connections go, keeps its question whatever its value is.
        const value = single ?? double ?? digits;
        let set = variable === undefined || pipeline.assign.length === 0 ? undefined : planWorkCommand([], [], "powershell", false, [], [[variable, value ?? ""]]);
        // `$env:GIT_PAGER = 'cat'` is harmless for git alone.
        if (!set && variable !== undefined && pipeline.assign.length > 0 && !pipeline.compound && value !== undefined && isHarmlessGitVariable(variable.toUpperCase(), value)) {
          set = { ...planCode(""), code: undefined, values: [value] };
          gitOnly = true;
        }
        if (variable !== undefined && pipeline.assign.length > 0) variables[variable.toUpperCase()] = pipeline.compound ? undefined : value;
        const found: PlannedCommand[] = match !== undefined && pipeline.assign.length > 0 && set === undefined ? [{ ...planCode(""), asks: "always" }]
          : set !== undefined && value !== undefined && !pipeline.compound ? [set] : planStage(command ?? source, pipedWord(pipeline, index), index > 0);
        for (const { target } of redirects.filter(({ commandTokens }) => commandTokens === source.tokens)) {
          const file = literalWordValue(target);
          found.push(file === undefined ? planCode(codeText([target])) : { ...planCode(""), code: [], targets: [file] });
        }
        readsGit ||= found.some(({ argv }) => isProvenGitRead(argv));
        runsOther ||= found.some(({ unknown, code }) => unknown || code?.some((text) => text !== "") === true);
        if (found[0]) parts.set(command ?? source, found[0]);
        stages.push(...found.slice(0, 1));
        plans.push(...found.slice(1));
        // PowerShell changes the folder for what follows from inside a pipeline too.
        if (pipeline.stages.length > 1) entered.push(...found.filter(({ enters }) => enters !== undefined));
      }
      if (stages[0]) plans.push(stages.length === 1 ? stages[0] : { kind: "pipeline", parts: stages }, ...entered);
    }
  };
  visit(pipelines);
  // A git read with a variable that may change what git does is no plain read.
  if (gitOnly && (!readsGit || runsOther)) plans.push({ ...planCode(""), asks: "always" });
  else if (readsGit && !keepsGitVariables(variables)) plans.push({ ...planCode(""), asks: "person" });
  return plans.length > 0 ? { plan: { kind: "sequence", parts: plans }, parts, named } : undefined;
}

/**
 * Whether the decision alone judges a PowerShell text, from this reading, and nothing refuses it afterwards: the isolation of Windows holds what the
 * text leaves open.
 */
export function powerShellReadFromText(plan: HostShellExecutionPlan | undefined): boolean {
  return plan?.mode === "os-sandbox" && isWindowsContainerShell(plan) && isPowerShellStartupPinned(plan.platform, plan);
}

/** The one reading of a text that the lexer reads; a redirection keeps its command readable. */
function powerShellReading(parsed: ParsedPowerShellCommand): PowerShellReading | undefined {
  const cached = parsed.facts.get("reading") as { found: PowerShellReading | undefined } | undefined;
  if (cached) return cached.found;
  const pipelines = linePipelines(parsed.syntax);
  const found = parsed.analysisLimited || !pipelines ? undefined : readPowerShell(parsed, pipelines, parsed.facts.get("filesystem-redirections") as readonly PsRedirection[] | undefined ?? []);
  parsed.facts.set("reading", { found });
  return found;
}

function staticProgram(pipelines: readonly PsPipeline[], analysis: PowerShellAnalysisContext): StaticProgram {
  const only = pipelines.length === 1 ? pipelines[0] : undefined;
  const verified = only !== undefined && only.stages.length === 1 && only.assign.length === 0
    && !only.compound && only.key === undefined && only.container === undefined
    && analysis.facts.get("unproven-comment") !== true
    ? analysis.facts.get("verified-argv-resolver") as VerifiedArgvResolver | undefined : undefined;
  const stages: StaticStage[] = [];
  const staticStage = (command: PsCommand, argv: readonly (string | undefined)[], stageIndex: number, pipelineId: number, resolver?: VerifiedArgvResolver): StaticStage => {
    const raw = command.tokens.map(token => token.raw);
    return { command, argv, visible: command.tokens.map(token => token.kind === "word" ? token.text : undefined), raw,
      name: argv[0] === undefined ? undefined : canonicalName(argv[0]), fedByPipeline: stageIndex > 0, pipelineId,
      proof: resolver?.(argv, raw) ?? proveStaticArgv(argv, "powershell", raw, analysis.visits) };
  };
  // Comments may carry directives processed before the startup prelude.
  // They remain visible to the lexer, but never supply positive argv proof.
  let dynamic = analysis.facts.get("unproven-comment") === true || analysis.facts.get("unproven-background") === true;
  let maximumDepth = 1;
  let nestedUpload: string | null = null;
  // `inline`: every enclosing body is a control-statement body; `switchBody`: the pipelines are switch clauses.
  const pending: { pipeline: PsPipeline; depth: number; direct: boolean; inline: boolean; switchBody: boolean; pipelineId: number }[] = [];
  for (let index = pipelines.length - 1; index >= 0; index -= 1) {
    pending.push({ pipeline: pipelines[index]!, depth: 1, direct: true, inline: true, switchBody: false, pipelineId: index });
  }
  while (pending.length > 0) {
    const { pipeline, depth, direct, inline, switchBody, pipelineId } = pending.pop()!;
    maximumDepth = Math.max(maximumDepth, depth);
    analysis.visits.staticNodes += 1;
    if (pipeline.assign.length > 0 || pipeline.compound || pipeline.key !== undefined || pipeline.container !== undefined) dynamic = true;
    for (let stageIndex = 0; stageIndex < pipeline.stages.length; stageIndex += 1) {
      const command = pipeline.stages[stageIndex]!;
      analysis.visits.stages += 1;
      analysis.visits.staticNodes += 1;
      analysis.visits.staticTokens += command.tokens.length;
      const argv = literalCommandArgv(command);
      analysis.visits.staticArguments += Math.max(0, argv.length - 1);
      const statement = stageIndex === 0 ? controlStatement(command, switchBody) : undefined;
      for (const token of command.tokens) {
        // Nested/group spans include descendant source; charge only work actually
        // performed here so the counter cannot double-count overlapping ranges.
        analysis.visits.staticChars += token.kind === "word" && token.nested.length === 0 ? token.raw.length : 1;
        if (token.kind === "group") {
          dynamic = true;
          const body = statement !== undefined && token.open === "{";
          for (let index = token.body.length - 1; index >= 0; index -= 1) {
            pending.push({ pipeline: token.body[index]!, depth: depth + 1, direct: false, inline: inline && body,
              switchBody: body && statement === "switch", pipelineId });
          }
        } else if (token.nested.length > 0) {
          dynamic = true;
          for (let bodyIndex = token.nested.length - 1; bodyIndex >= 0; bodyIndex -= 1) {
            const body = token.nested[bodyIndex]!;
            for (let index = body.length - 1; index >= 0; index -= 1) {
              pending.push({ pipeline: body[index]!, depth: depth + 1, direct: false, inline: false, switchBody: false, pipelineId });
            }
          }
        }
      }
      if (argv.some((value) => value === undefined) || argv.length === 0) dynamic = true;
      if (!direct && inline && argv[0] !== undefined && HTTP_CMDLETS.has(canonicalName(argv[0])) && inFileValue(argv) !== undefined) {
        nestedUpload ??= `PowerShell upload sink (${canonicalName(argv[0])} -InFile)`;
      }
      if (direct && argv.length > 0) {
        if (ruleArgv(command) === null) dynamic = true;
        const permissionPatternArgv = only?.stages.length === 1 && only.assign.length === 0
          && !only.compound && only.key === undefined && only.container === undefined
          && analysis.facts.get("unproven-comment") !== true
          && analysis.facts.get("unproven-background") !== true ? patternArgv(command, analysis) : undefined;
        const stage: StaticStage = { ...staticStage(command, argv, stageIndex, pipelineId, verified), ...(permissionPatternArgv ? { permissionPatternArgv } : {}) };
        if (stage.proof.kind === "unproven") dynamic = true;
        stages.push(stage);
      }
    }
  }
  analysis.requireAdditionalFrameDepth(maximumDepth - 1);
  const literalEvaluation = !dynamic && stages.length === 1 && stages[0]!.proof.kind === "literal-evaluation" ? stages[0]! : null;
  if (stages.some((stage) => stage.proof.kind === "literal-evaluation")) dynamic = true;
  if (literalEvaluation !== null) dynamic = true;
  const changes = stages.some((stage) => stage.proof.kind === "static-complete" && stage.proof.changesState);
  if (stages.length > 1 && changes) dynamic = true;
  const encodedReason = encodedPowerShellExecutionReason(stages.flatMap((stage) => stage.argv), stages.flatMap((stage) => stage.raw));
  return { stages, nestedUpload, dynamic, literalEvaluation, encodedReason,
    ...(stages.length === 1 && stages[0]?.permissionPatternArgv && encodedReason === null
      ? { permissionPatternData: true as const } : {}) };
}

// Control statements run their `{}` bodies inline in the same scope. Script blocks and callbacks do not prove
// reusable argv; separately bound executable bodies may still contribute floor evidence.
const CONTROL_KEYWORDS = new Set(["if", "elseif", "else", "switch", "foreach", "for", "while", "do", "until", "try", "catch", "finally"]);

/** The control keyword heading this statement, `"clause"` for a switch clause, or undefined for any other command. */
function controlStatement(command: PsCommand, switchBody: boolean): string | undefined {
  if (switchBody) return "clause";
  const head = command.tokens[0];
  if (head?.kind !== "word" || head.quoted || head.nested.length > 0) return undefined;
  const keyword = head.text.toLowerCase();
  return CONTROL_KEYWORDS.has(keyword) ? keyword : undefined;
}

function parameterValue(argv: readonly (string | undefined)[], name: string): string | undefined {
  const expected = `-${name.toLowerCase()}`;
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === undefined) continue;
    const value = optionName(argv[index]!);
    if (value === expected) return argv[index + 1];
    if (value.startsWith(`${expected}:`)) {
      const inline = argv[index]!.slice(argv[index]!.indexOf(":") + 1);
      return inline.length > 0 ? inline : argv[index + 1];
    }
  }
  return undefined;
}

// Invoke-WebRequest/Invoke-RestMethod bind every prefix of -InFile (-I through -InFile); ambiguity fails closed.
const IN_FILE_PREFIX = /^-i(?:n(?:f(?:i(?:le?)?)?)?)?(?::|$)/;
function inFileValue(argv: readonly (string | undefined)[]): string | undefined {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || !IN_FILE_PREFIX.test(optionName(token))) continue;
    const separator = token.indexOf(":");
    return separator >= 0 && separator + 1 < token.length ? token.slice(separator + 1) : argv[index + 1];
  }
  return undefined;
}

function hasSwitch(argv: readonly (string | undefined)[], name: string): boolean {
  const expected = `-${name.toLowerCase()}`;
  return argv.slice(1).some((value) => value !== undefined && (optionName(value) === expected || optionName(value).startsWith(`${expected}:`)));
}

function positionalValues(stage: StaticStage): string[] {
  const policy = stage.name === undefined ? undefined : POWERSHELL_COMMAND_POLICIES[stage.name];
  const switches = new Set((policy?.parameters ?? []).filter((name) => name.endsWith("?")).map((name) => name.slice(0, -1).toLowerCase()));
  const parameters = new Set((policy?.parameters ?? []).map((name) => name.replace(/[?*]$/, "").toLowerCase()));
  const values: string[] = [];
  for (let index = 1; index < stage.visible.length; index += 1) {
    const value = stage.visible[index];
    if (value === undefined) continue;
    const option = optionName(value);
    if (option.startsWith("-") && parameters.has(option.slice(1).split(":", 1)[0]!)) {
      const name = option.slice(1).split(":", 1)[0]!;
      if (!switches.has(name) && !option.includes(":")) index += 1;
      continue;
    }
    values.push(value);
  }
  return values;
}

// Filesystem evidence resolves parameter prefixes before selecting positional paths.
// An ambiguous binding retains candidates and uncertainty instead of hiding later targets.
interface FilesystemArgumentBinding { value: string; dynamic: boolean }

function permissionArgumentBinding(token: PsToken | undefined, environment: Readonly<Record<string, string | undefined>>): FilesystemArgumentBinding | undefined {
  if (token === undefined) return undefined;
  if (token.kind === "word" && !token.raw.startsWith("'") && /[\u2018-\u201e]/.test(token.raw)) return { value: token.raw, dynamic: true };
  const literal = literalWordValue(token) ?? wildcardWordValue(token);
  if (literal !== undefined) return { value: literal, dynamic: false };
  if (token.kind !== "word" || token.nested.length > 0 || token.adjacent || token.reason !== undefined) return { value: token.raw, dynamic: true };
  const expression = /\$\{env:([A-Za-z_][A-Za-z0-9_()]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)(?=[\\/]|$)/gi;
  let cursor = 0, value = "", dynamic = false, matched = false;
  for (const match of token.text.matchAll(expression)) {
    matched = true;
    const before = token.text.slice(cursor, match.index);
    dynamic ||= before.includes("$");
    const name = match[1] ?? match[2]!;
    const key = process.platform === "win32" ? Object.keys(environment).find((key) => key.toLowerCase() === name.toLowerCase()) : name;
    const replacement = key !== undefined && Object.hasOwn(environment, key) ? environment[key] : undefined;
    if (replacement === undefined || replacement.includes("\0")) dynamic = true;
    value += before + (replacement ?? match[0]);
    cursor = match.index! + match[0].length;
  }
  const tail = token.text.slice(cursor);
  dynamic ||= !matched || tail.includes("$");
  return { value: value + tail, dynamic };
}

function filesystemArgumentBindings(stage: StaticStage, environment: Readonly<Record<string, string | undefined>>): {
  named: Map<string, FilesystemArgumentBinding[]>;
  /** One slot per positional operand; a comma list fills one slot with every element. */
  positional: FilesystemArgumentBinding[][];
  unproven: boolean;
  ambiguous: boolean;
  splat: boolean;
} {
  const policy = stage.name === undefined ? undefined : POWERSHELL_COMMAND_POLICIES[stage.name];
  const declared = (policy?.parameters ?? []).map((specification) => ({
    name: specification.replace(/[?*]$/, "").toLowerCase(),
    switch: specification.endsWith("?"),
  }));
  // Common parameters belong to cmdlets. A program the table binds by parameter (tar, unzip, 7z) keeps `-d` and `-v`
  // as its own options, which name or precede its operands.
  const cmdlet = policy !== undefined && stage.name !== undefined && hasPowerShellCmdletShape(stage.name);
  const parameters = !cmdlet ? declared
    : [...declared, ...COMMON_PARAMETERS.filter((common) => !declared.some((parameter) => parameter.name === common.name))];
  const named = new Map<string, FilesystemArgumentBinding[]>();
  const positional: FilesystemArgumentBinding[][] = [];
  let unproven = false, ambiguous = false, splat = false;
  const bind = (index: number) => permissionArgumentBinding(stage.command.tokens[index], environment);
  const isComma = (index: number) => { const token = stage.command.tokens[index]; return token?.kind === "word" && !token.quoted && token.raw === ","; };
  // An argument followed by commas is one array operand: every element binds to the same slot.
  const listFrom = (first: FilesystemArgumentBinding | undefined): FilesystemArgumentBinding[] => {
    const list = first ? [first] : [];
    while (isComma(index + 1)) {
      index += 2;
      const element = index < stage.visible.length ? bind(index) : undefined;
      if (element === undefined) { unproven = true; break; }
      unproven ||= element.dynamic;
      list.push(element);
    }
    return list;
  };
  let index = 1;
  for (; index < stage.visible.length; index += 1) {
    const token = stage.command.tokens[index];
    splat ||= token?.kind === "word" && !token.quoted && /^@[A-Za-z_][A-Za-z0-9_]*$/.test(token.raw);
    const value = stage.visible[index];
    if (value === undefined) { unproven = true; const list = listFrom(bind(index)); if (list.length) positional.push(list); continue; }
    const option = optionName(value);
    if (!option.startsWith("-") || /^["']/.test(stage.raw[index] ?? "")) {
      const binding = bind(index); if (binding) unproven ||= binding.dynamic;
      const list = listFrom(binding); if (list.length) positional.push(list);
      continue;
    }
    const spelling = option.slice(1).split(":", 1)[0]!;
    const alias = !cmdlet ? undefined : COMMON_PARAMETER_ALIASES.get(spelling);
    const exact = parameters.find((parameter) => parameter.name === (alias ?? spelling));
    const aliasesRecurse = stage.name === "get-childitem" && spelling === "s";
    const matches = exact ? [exact] : aliasesRecurse ? parameters.filter((parameter) => parameter.name === "recurse")
      : parameters.filter((parameter) => parameter.name.startsWith(spelling));
    const colon = value.indexOf(":");
    if (matches.length !== 1) {
      unproven = true;
      ambiguous = true;
      if (colon >= 0 && colon + 1 < value.length) positional.push([{ value: value.slice(colon + 1), dynamic: true }]);
      continue;
    }
    const parameter = matches[0]!;
    if (parameter.switch) continue;
    const argument = colon >= 0 && colon + 1 < value.length
      ? permissionArgumentBinding(token?.kind === "word" ? { ...token, raw: token.raw.slice(token.raw.indexOf(":") + 1), text: value.slice(colon + 1) } : token, environment)
      : bind(++index);
    if (argument === undefined) { unproven = true; continue; }
    unproven ||= argument.dynamic;
    const values = named.get(parameter.name) ?? [];
    values.push(...listFrom(argument));
    named.set(parameter.name, values);
  }
  return { named, positional, unproven, ambiguous, splat };
}

function nativeCredentialStore(stage: StaticStage, work: ShellFloorContext): string | null {
  const boundary = literalNativeBoundary(stage.argv, work);
  for (let index = 0; index < stage.argv.length; index += 1) {
    if (!boundary.headIndexes.has(index)) continue;
    const name = stage.argv[index];
    if (name === undefined) continue;
    const credential = POWERSHELL_COMMAND_POLICIES[canonicalName(name)]?.credential;
    if (credential === true || credential instanceof RegExp && credential.test(stage.visible.slice(index).filter(value => value !== undefined).join(" "))) {
      return "Host credential store access";
    }
  }
  return null;
}

function isUncPath(text: string): boolean {
  const path = text.replace(/^[^:]+::/, "");
  return /^(?:\\\\|\/\/)(?:\?\\UNC\\)?[^\\/]+[\\/][^\\/]+/i.test(path);
}

/** A share or device spelling other than a local drive alias, which is judged as the drive path it names. */
function isRemoteUncPath(text: string): boolean {
  return isUncPath(text) && localDriveAlias(text.replace(/^[^:]+::/, "")) === undefined;
}

function containsVisibleUncPath(text: string, share: (text: string) => boolean): boolean {
  const candidates = [text];
  const equals = text.indexOf("=");
  if (equals >= 0) candidates.push(text.slice(equals + 1));
  const optionValue = /^[-/][^:]*:(.*)$/s.exec(text)?.[1];
  if (optionValue !== undefined) candidates.push(optionValue);
  return candidates.some(share);
}

function visiblePowerShellExfiltration(stage: StaticStage, fedByPipeline: boolean, skipped: ReadonlySet<number>): string | null {
  const { name, argv } = stage;
  if (name === undefined) return null;
  const policy = POWERSHELL_COMMAND_POLICIES[name];
  const visibleArgs = stage.visible.map((value, index) => skipped.has(index) ? undefined : value);
  // A local drive alias is judged as its drive path only where the stage can do nothing but read it.
  const readOnly = policy?.effects.every(effect => effect === "read") === true
    && policy.destination === undefined && policy.sink === undefined && policy.native === undefined && policy.credential === undefined;
  const share = readOnly ? isRemoteUncPath : isUncPath;
  if (visibleArgs.slice(1).some((value) => value !== undefined && containsVisibleUncPath(value, share))) return "PowerShell visible UNC upload";
  const visibleText = normalizeDashes(visibleArgs.filter((value): value is string => value !== undefined).join(" "));
  if (policy?.sink?.test(visibleText)) return `${name} catalogued transfer`;
  const bare = name.replace(/\.exe$/, "");
  if (bare === "ftp" && visibleArgs.some((value) => value !== undefined && /^-s:/i.test(value))) return "ftp scripted file transfer";
  if (bare === "tftp" && visibleArgs.some((value) => value !== undefined && /^put$/i.test(value))) return "tftp file upload";
  if (HTTP_CMDLETS.has(name)) {
    if (inFileValue(argv) !== undefined) return `PowerShell upload sink (${name} -InFile)`;
    if (fedByPipeline && (parameterValue(argv, "body") !== undefined || parameterValue(argv, "method") !== undefined)) return `PowerShell upload sink (${name} pipeline)`;
  }
  if (name === "start-bitstransfer" && optionName(parameterValue(argv, "transfertype") ?? "") === "upload") return "PowerShell upload sink (start-bitstransfer)";
  if (name === "send-mailmessage" && parameterValue(argv, "attachments") !== undefined) return "PowerShell upload sink (send-mailmessage attachments)";
  if (name === "copy-item" && hasSwitch(argv, "tosession")) return "PowerShell upload sink (copy-item tosession)";
  if (policy?.destination?.kind === "mail") return `${name} output upload`;
  if (policy?.destination?.kind === "printer") return `${name} printer output upload`;
  if (policy?.destination !== undefined) {
    const named = policy.destination.parameters.map((parameter) => parameterValue(visibleArgs, parameter)).filter((value): value is string => value !== undefined);
    const positional = positionalValues({ ...stage, visible: visibleArgs });
    const destination = named.length > 0 ? named : policy.destination.position === undefined ? [] : [positional[policy.destination.position]];
    if (destination.some((value) => value !== undefined && isUncPath(value))) return `${name} UNC file upload`;
  }
  return null;
}

function visibleSensitive(stage: StaticStage, cwd: string | undefined, work: ShellFloorContext, skipped: ReadonlySet<number>): string | null {
  const credential = stage.name === undefined ? undefined : POWERSHELL_COMMAND_POLICIES[stage.name]?.credential;
  if (credential === true) return `sensitive credential store (${stage.name})`;
  if (credential instanceof RegExp && credential.test(stage.visible.filter((value): value is string => value !== undefined).join(" "))) return `sensitive credential store (${stage.name})`;
  for (let index = 1; index < stage.argv.length; index += 1) {
    if (skipped.has(index)) continue;
    const value = stage.visible[index];
    if (value === undefined) continue;
    const profilePath = value.replace(/\//g, "\\");
    const profileRoot = /^(?:\$env:(?:userprofile|appdata|localappdata)|\$home|~|[a-z]:\\users\\[^\\]+)(?:\\|$)/i.test(profilePath);
    const shortSensitiveStore = /(?:^|\\)(?:micros~\d|microsoft)(?:\\(?:creden~\d|credentials|protec~\d|protect|vault~\d|vault|crypto~\d|crypto))(?:\\|$)/i.test(profilePath);
    if (profileRoot && shortSensitiveStore) return "sensitive PowerShell profile store";
    const hit = stage.argv[index] === undefined
      ? sensitivePathInArgumentText(value, cwd, work)
      : sensitivePathInLiteralArgumentText(stage.argv[index]!, cwd, work);
    if (hit !== null) return hit;
  }
  return null;
}

function finalizeSignals(sensitive: string | null, exfiltration: string | null, dynamic: boolean, exactLiteralEvaluation: boolean): ShellFloorSignals {
  if (sensitive !== null || exfiltration !== null) return { outcome: "visible-floor", sensitive, exfiltration };
  if (dynamic) return { outcome: "unproven", sensitive: null, exfiltration: null, ordinaryAsk: RUNTIME_EVALUATION_REASON,
    ...(exactLiteralEvaluation ? { exactLiteralEvaluation: true as const } : {}) };
  return { outcome: "static-complete", sensitive: null, exfiltration: null };
}

// Parsing and reusable exact identity

type LexedPowerShell = { pipelines: PsPipeline[] | null; reason?: string; readable?: PsCommand[]; permissionPipelines?: PsPipeline[] };
let powerShellLexObserver: ((command: string) => void) | undefined;

function lex(command: string, context: PowerShellAnalysisContext): LexedPowerShell {
  context.visits.lexes += 1;
  powerShellLexObserver?.(command);
  const lexer = new Lexer(command, context);
  try {
    const pipelines = lexer.parseProgram();
    if (context.facts.get("unproven-quote-delimiter") === true) {
      return { pipelines: null, reason: "unsupported quote delimiter", readable: lexer.readable, permissionPipelines: pipelines };
    }
    if (context.facts.get("unproven-redirection") === true) {
      return { pipelines: null, reason: UNSUPPORTED_REDIRECTION, readable: lexer.readable, permissionPipelines: pipelines };
    }
    return { pipelines };
  }
  catch (error) {
    if (error instanceof PsUnreadable) {
      const partial = lexer.partialCommand();
      return { pipelines: null, reason: error.message, readable: partial === undefined ? lexer.readable : [...lexer.readable, partial] };
    }
    throw error;
  }
}

/** The line as read. A redirection to a file or a stream leaves it read: only its target is judged elsewhere. */
function linePipelines(syntax: LexedPowerShell): readonly PsPipeline[] | undefined {
  return syntax.pipelines ?? (syntax.reason === UNSUPPORTED_REDIRECTION ? syntax.permissionPipelines : undefined);
}

// The cmdlets that read a file, and those that only cut, order, count, print or drop what the pipe gives them.
const READS_OR_SHOWS = new Set(["get-content", "select-string", "where-object", "select-object", "sort-object", "measure-object", "group-object", "format-table", "format-list", "out-string", "out-null"]);
// They open the place that a pipe hands them; `select-string` takes text as text.
const OPENS_PIPED_NAMES = new Set(["get-content", "get-childitem", "set-location"]);

/**
 * Whether a line that is fixed to the last word only reads: every command is one of these cmdlets or one that `program` knows as a reader. Only where no profile can give
 * a name another meaning. `writes`: it also writes files that redirections name.
 */
export function powerShellOnlyReads(parsed: ParsedPowerShellCommand, program: (argv: readonly string[]) => boolean): { writes: boolean } | undefined {
  const line = linePipelines(parsed.syntax);
  if (parsed.analysisLimited || line === undefined || line.length === 0 || ["unproven-quote-delimiter", "unproven-comment", "unproven-background"].some((fact) => parsed.facts.has(fact))) return undefined;
  const reads = line.every(({ stages }) => {
    // Whether the pipe carries the names of a listing, whose folder is judged. Any other name that arrives through a pipe is unknown.
    let listed = false;
    return stages.every(({ tokens }, place) => {
      const argv = workArgv(tokens.map((token) => literalWordValue(token) ?? wildcardWordValue(token)), tokens.map((token) => token.raw));
      if (!argv.every((word) => word !== undefined) || argv.length === 0) return false;
      const name = canonicalName(argv[0] ?? "");
      if (place > 0 && !listed && OPENS_PIPED_NAMES.has(name)) return false;
      listed = name === "get-childitem" || name === "git" && argv[1] === "ls-files" && !argv.some((word) => word.startsWith("--format")) || listed && KEEPS_NAMES.has(name);
      // `env:X` and `variable:x` are no files, and `./gc` is a program.
      return READS_OR_SHOWS.has(name) && /^(?:Microsoft\.PowerShell\.\w+\\)?[\w-]+$/iu.test(argv[0] ?? "") ? !argv.some((word) => /^(?:-\w+:)?\w{2,}:/u.test(word)) : program(argv);
    });
  });
  return reads ? { writes: parsed.facts.has("filesystem-redirections") } : undefined;
}

/** Every pipeline of the line, those of a redirected line, of blocks, subexpressions and redirection targets included. Undefined when the line cannot be read. */
export function allPipelines(parsed: ParsedPowerShellCommand): readonly PsPipeline[] | undefined {
  const line = linePipelines(parsed.syntax);
  if (parsed.analysisLimited || line === undefined) return undefined;
  const all: PsPipeline[] = [];
  const inside = (token: PsToken): void => token.kind === "word" ? token.nested.forEach(visit) : visit(token.body);
  const visit = (pipelines: readonly PsPipeline[]): void => pipelines.forEach((pipeline) => {
    all.push(pipeline);
    for (const { tokens } of pipeline.stages) tokens.forEach(inside);
  });
  visit(line);
  for (const { target } of (parsed.facts.get("filesystem-redirections") as PsRedirection[] | undefined) ?? []) inside(target);
  return all;
}

export interface ParsedPowerShellCommand {
  readonly command: string;
  readonly syntax: LexedPowerShell;
  readonly analysisLimited: boolean;
  readonly facts: Map<string, unknown>;
  readonly context: PowerShellAnalysisContext;
  readonly visibleUpload?: string | null;
}
export type PowerShellCommandInput = ShellCommandInput | ParsedPowerShellCommand;

export function parsePowerShellCommand(command: string, resolver?: VerifiedArgvResolver): ParsedPowerShellCommand {
  const windows = process.platform === "win32";
  const context = windows ? new PowerShellAnalysisContext() : new SharedPowerShellContext();
  if (resolver !== undefined) context.facts.set("verified-argv-resolver", resolver);
  if (!windows) sharedWork(context).retained.exfiltration = visibleUploadReason(command);
  let syntax: LexedPowerShell;
  let analysisLimited = false;
  try {
    context.enter(command);
    syntax = lex(command, context);
    // The one fallback: a command is read by name only when the lexer proves every name and bare word as the native
    // parser reads them. A lexer refusal, or an unproven reading, is the analysis limit in every mode and on every
    // route. Only a redirection the lexer does not model keeps its read pipelines; its target reaches the path floors.
    const read = linePipelines(syntax);
    if (read === undefined || unprovenPowerShellReading(read, context.facts.get("filesystem-redirections") as PsRedirection[] | undefined)) {
      analysisLimited = true;
    }
    if (syntax.pipelines !== null) context.facts.set("static-program", staticProgram(syntax.pipelines, context));
  } catch (error) {
    if (!(error instanceof PowerShellStructuralLimitError)) throw error;
    syntax = { pipelines: null, reason: error.message };
    analysisLimited = true;
  } finally { if (context.currentFrameDepth() > 0) context.leave(); }
  return { command, syntax, analysisLimited: analysisLimited || context.limited, facts: context.facts, context,
    ...(windows ? { visibleUpload: visibleUploadReason(command) } : {}) };
}

function asPowerShellCommand(input: PowerShellCommandInput): ParsedPowerShellCommand {
  if (typeof input === "string") return parsePowerShellCommand(input);
  if ("syntax" in input) return input;
  const key = "powershell-parsed";
  const cached = input.facts.get(key) as ParsedPowerShellCommand | undefined;
  if (cached !== undefined) return cached;
  const parsed = parsePowerShellCommand(input.command);
  input.facts.set(key, parsed);
  return parsed;
}

function staticProgramFor(parsed: ParsedPowerShellCommand): StaticProgram {
  const cached = parsed.facts.get("static-program") as StaticProgram | undefined;
  if (cached !== undefined) return cached;
  const line = linePipelines(parsed.syntax);
  if (line === undefined) throw new Error("PowerShell static program requires readable syntax");
  const program = staticProgram(line, parsed.context);
  parsed.facts.set("static-program", program);
  return program;
}

export function _recordPowerShellLexesForTest(): { readonly lexed: readonly string[]; stop(): void } {
  const lexed: string[] = [];
  const previous = powerShellLexObserver;
  powerShellLexObserver = (command) => { previous?.(command); lexed.push(command); };
  return { lexed, stop: () => { powerShellLexObserver = previous; } };
}

export type PowerShellRuleShape =
  | { ok: true; commands: (string | null)[][]; opaque: string | null; exactLiteralEvaluation?: true }
  /** `named`: only a redirection keeps the line from an allow rule; every command of it has a name. */
  | { ok: false; reason: string; visible: (string | null)[][]; named?: true };

export function powerShellRuleShape(input: PowerShellCommandInput, options?: { restrictionsOnly: true }): PowerShellRuleShape {
  const command = typeof input === "string" ? input : input.command;
  if (!options?.restrictionsOnly && command.length > MAX_LITERAL_COMMAND_LENGTH) return { ok: false, reason: "literal command length limit exceeded", visible: [] };
  const parsed = asPowerShellCommand(input);
  if (parsed.analysisLimited) return { ok: false, reason: "PowerShell structural limit exceeded", visible: [] };
  const cacheKey = options?.restrictionsOnly ? "restriction-shape" : "rule-shape";
  const cached = parsed.facts.get(cacheKey) as PowerShellRuleShape | undefined;
  if (cached !== undefined) return cached;
  if (parsed.syntax.pipelines === null) {
    const visible = (parsed.syntax.readable ?? []).map(commandArgv).filter((argv): argv is (string | null)[] => argv !== null);
    const program = linePipelines(parsed.syntax) && staticProgramFor(parsed);
    const named = program !== undefined && !program.dynamic && program.encodedReason === null;
    const shape = { ok: false as const, reason: parsed.syntax.reason ?? "unreadable", visible, ...(named ? { named } : {}) };
    parsed.facts.set(cacheKey, shape);
    return shape;
  }
  const program = staticProgramFor(parsed);
  const commands = program.stages.map((stage) => ruleArgv(stage.command)).filter((argv): argv is (string | null)[] => argv !== null);
  const encoded = program.encodedReason;
  const exactLiteralEvaluation = program.literalEvaluation !== null && encoded === null;
  const opaque = encoded ?? (program.dynamic && !exactLiteralEvaluation ? RUNTIME_EVALUATION_REASON : null);
  const shape: PowerShellRuleShape = { ok: true, commands, opaque, ...(exactLiteralEvaluation ? { exactLiteralEvaluation: true } : {}) };
  parsed.facts.set(cacheKey, shape);
  return shape;
}

const LAST_PART = String.raw`([\p{L}\p{N}_+. -]*[\p{L}\p{N}_+-])`;
// One expandable string, or a bare word whose variable ends at a separator: in `$x.y\\git.exe` the program is `$x.y`.
const KNOWN_NAME = [new RegExp(String.raw`^"[^"\u201c-\u201e]*[\\/]${LAST_PART}"$`, "u"),
  new RegExp(String.raw`^\$(?:\w+(?::\w+)?|\{[^{}\x60]+\})(?=[\\/])[^\s'"\u2018-\u201e(){}\x60,;|&<>@#]*[\\/]${LAST_PART}$`, "u")];

/** The last part of a word whose folder is open: PowerShell keeps the value one word, so whatever the folder holds, the name stays. */
function nameBehindFolder(raw: string): string | undefined {
  return KNOWN_NAME.map((form) => form.exec(raw)?.[1]).find((found) => found !== undefined);
}

// PowerShell sets these itself.
const OWN_VARIABLES = new Set(["_", "args", "input", "psitem", "matches", "foreach", "switch", "this", "error", "stacktrace"]);
// What may give a variable a value without `$name =`, and the text that may do so once it runs.
const SETS_VARIABLES = /variable|(?<![-\w])(?:sv|nv|clv|rv|param|function|filter|workflow|class|ref|trap|using)\b|(?:^|\s)-(?:[oewip]v|outv|errorv|warningv|informationv|pipelinev|var)|executioncontext|sessionstate|invokecommand/iu;
const RUNS_IN_SCOPE = /\b(?:iex|invoke-expression)\b|(?:^|[\s;|&({=])\.(?=[\s'"$({])/iu;
const WRITTEN_VALUE = /^\$(?:(\w+)|\{(\w+)\})\s*=\s*(?:'([^'\u2018-\u201b]*)'|("[^"\x60\u201c-\u201e]*"))$/u;
const WHOLE_VARIABLE = /^("?)\$(?:(\w+)|\{(\w+)\})\1$/u;

/**
 * The text of the line that can name a command, an option or a drive. A quoted text with a space in it is a value, unless the line can run a text in its own scope:
 * then all of it counts.
 */
function actingText(line: readonly PsPipeline[], parsed: ParsedPowerShellCommand): string {
  if (RUNS_IN_SCOPE.test(parsed.command) || /scriptblock/iu.test(parsed.command)) return parsed.command;
  const words: string[] = [];
  const read = (token: PsToken): void => {
    if (token.kind === "group") { visit(token.body); return; }
    if (!token.quoted || token.reason !== undefined || !/\s/u.test(token.text.trim())) words.push(token.quoted ? token.text.trim() : token.raw);
    token.nested.forEach(visit);
  };
  const visit = (body: readonly PsPipeline[]): void => { for (const { stages } of body) for (const { tokens } of stages) tokens.forEach(read); };
  visit(line);
  for (const { target } of parsed.facts.get("filesystem-redirections") as readonly PsRedirection[] | undefined ?? []) read(target);
  return words.join(" ");
}

/** `$a = 'x', 'y'` or `$a = @('x', 'y')`, when nothing in the line reaches into the list. */
function writtenList(tokens: readonly PsToken[], command: string): readonly [string, StageWord] | undefined {
  const at = tokens[0]?.raw.endsWith("=") ? 1 : 2, name = /^\$(\w+)\s*=$/u.exec(tokens.slice(0, at).map(({ raw }) => raw).join(" "))?.[1]?.toLowerCase();
  const items = name === undefined || OWN_VARIABLES.has(name) || tokens.length === at || new RegExp(String.raw`\$\{?${name}\}?[.[]`, "iu").test(command) ? undefined : listItems([tokens.slice(at)]);
  return name && items ? [name, { known: "open", text: `$${name}`, items }] : undefined;
}

/** The words that are a variable to which the line gave one written value before, with nothing in between or anywhere else that may change it, and what is known of that value. */
function knownVariables(parsed: ParsedPowerShellCommand): ReadonlyMap<PsToken, StageWord> {
  const cached = parsed.facts.get("known-variables") as ReadonlyMap<PsToken, StageWord> | undefined;
  if (cached) return cached;
  const found = new Map<PsToken, StageWord>();
  parsed.facts.set("known-variables", found);
  const { command } = parsed, line = linePipelines(parsed.syntax);
  if (!line || !/\$[\w{]+\s*=/u.test(command) || parsed.facts.has("unproven-background") || SETS_VARIABLES.test(actingText(line, parsed))) return found;
  const runs = RUNS_IN_SCOPE.test(command);
  const written = (body: readonly PsPipeline[]): (readonly [string, StageWord] | undefined)[] => body.map(({ stages, compound }) => {
    const [, bare, braced, single, double] = stages.length === 1 && !compound && WRITTEN_VALUE.exec(stages[0]?.tokens.map(({ raw }) => raw).join(" ") ?? "") || [];
    const name = (bare ?? braced ?? "").toLowerCase(), text = single ?? double?.slice(1, -1) ?? "";
    if (name === "" && stages.length === 1 && !compound) return writtenList(stages[0]?.tokens ?? [], command);
    const ending = double === undefined ? undefined : nameBehindFolder(double);
    if (name === "" || OWN_VARIABLES.has(name)) return undefined;
    return [name, double === undefined || !text.includes("$") ? { known: "fixed", text } : ending === undefined ? { known: "open", text } : { known: "ending", text, name: ending }];
  });
  /** How often the line, its texts included, names this variable as a target. */
  const counts = new Map<string, number>();
  const targets = (name: string): number => {
    const count = counts.get(name) ?? Array.from(command.matchAll(new RegExp(String.raw`(?:\+\+|--)\s*\$\{?(?:\w+:)?${name}\b|\$\{?(?:\w+:)?${name}\b\}?\s*(?:(?:[+\-*/%]|\?\?)?=|\+\+|--|,|\)?\s+in\b)`, "giu"))).length;
    counts.set(name, count);
    return count;
  };
  const visit = (body: readonly PsPipeline[], outer: ReadonlyMap<string, StageWord>): void => {
    const given = written(body), values = new Map(outer);
    for (const [index, { stages }] of body.entries()) {
      // A block may run later or more than once, so there only the one value of the whole line counts.
      const inside = new Map([...values].filter(([name]) => !runs && targets(name) === 1));
      for (const token of stages.flatMap(({ tokens }) => tokens)) {
        if (token.kind === "group") { visit(token.body, inside); continue; }
        token.nested.forEach((nested) => { visit(nested, inside); });
        const [, , bare, braced] = token.adjacent ? [] : WHOLE_VARIABLE.exec(token.raw) ?? [];
        const value = values.get((bare ?? braced ?? "").toLowerCase());
        if (value) found.set(token, value);
      }
      if (runs && RUNS_IN_SCOPE.test(stages.flatMap(({ tokens }) => tokens.map(({ raw }) => raw)).join(" "))) values.clear();
      const [name, value] = given[index] ?? [];
      if (name !== undefined && value && targets(name) === given.filter((other) => other?.[0] === name).length) values.set(name, value);
    }
  };
  visit(line, new Map());
  return found;
}

/** The program files that the line writes into a variable and only calls: like the first word of a command, such a path is no file that code names. */
function programValues(parsed: ParsedPowerShellCommand): ReadonlySet<PsToken> {
  const known = knownVariables(parsed), found = new Set<PsToken>();
  if (known.size === 0) return found;
  const pipelines = allPipelines(parsed) ?? [], calls = new Map<string, number>();
  for (const pipeline of pipelines) for (const index of pipeline.stages.keys()) {
    const [sign, program] = stageCommand(pipeline, index)?.tokens ?? [];
    const [, , bare, braced] = program && known.has(program) && ["&", "."].includes(sign?.raw ?? "") ? WHOLE_VARIABLE.exec(program.raw) ?? [] : [];
    const name = (bare ?? braced)?.toLowerCase();
    if (name !== undefined) calls.set(name, (calls.get(name) ?? 0) + 1);
  }
  for (const pipeline of pipelines) {
    const [name] = pipeline.assign, [value, more] = stageCommand(pipeline, 0)?.tokens ?? [];
    if (name === undefined || !/^\w+$/u.test(name) || value?.kind !== "word" || more || pipeline.stages.length !== 1 || !isProgramFile(value.text)) continue;
    const named = Array.from(parsed.command.matchAll(new RegExp(String.raw`[$@]\{?(?:\w+:)?${name}\b`, "giu"))).length;
    if (calls.has(name) && named === (calls.get(name) ?? 0) + pipelines.filter(({ assign }) => assign.includes(name)).length) found.add(value);
  }
  return found;
}

/** What is known of a word of this text. */
function stageWord(token: PsToken, values?: ReadonlyMap<PsToken, StageWord>): StageWord {
  const text = literalWordValue(token), given = values?.get(token), quoted = token.kind === "word" && token.quoted;
  if (text !== undefined) return { known: "fixed", text, quoted };
  if (given) return given;
  // The commands in brackets are read on their own.
  if (token.kind === "group") return { known: "open", text: "$()", items: /^@?\($/u.test(token.open) ? listItems(token.body.map(({ stages }) => stages.length === 1 ? stages[0]?.tokens : undefined), values) : undefined };
  const name = token.reason === undefined && !token.adjacent ? nameBehindFolder(token.raw) : undefined;
  return name === undefined ? { known: "open", text: token.text, quoted } : { known: "ending", text: token.text, name };
}

/** The items of a list that is written as one: quoted texts, whole variables and further lists, with commas or line by line. Any other word is code that gives the items. */
function listItems(lines: readonly (readonly PsToken[] | undefined)[], values?: ReadonlyMap<PsToken, StageWord>): readonly StageWord[] | undefined {
  const comma = (token: PsToken): boolean => token.raw === ",";
  if (!lines.every((line) => line?.every((token) => comma(token) || token.kind === "group" || token.quoted || WHOLE_VARIABLE.test(token.raw)))) return undefined;
  return lines.flatMap((line = []) => line.filter((token) => !comma(token))).flatMap((token) => { const word = stageWord(token, values); return word.items ?? [word]; });
}

/**
 * The program of a stage without its call operator, and the commands it starts. Only a `called` first word can be open and still name a program. `piped` is the one word in front
 * of the pipe. The words that a program gets stay as open as they are written; those that it runs take the value of their variable.
 */
function namePowerShellStage(words: readonly PsToken[], called: boolean, piped: PsToken | undefined, parsed: ParsedPowerShellCommand, depth = 0, source = parsed.command, texts?: ParsedPowerShellCommand[], rulesOf?: TextReading["rulesOf"]): NamedStage {
  const values = knownVariables(parsed), [first, ...rest] = words;
  const literal = first && literalWordValue(first);
  const head: StageWord | undefined = first && (called ? stageWord(first, values) : { known: literal === undefined ? "open" : "fixed", text: literal ?? "" });
  const runs = startsItsArgument(head);
  const stage = head ? [head, ...rest.map((token) => stageWord(token, runs ? values : undefined))] : [];
  // `'text' | iex` hands on the text.
  const fed = stage.length === 1 && runs && canonicalName(literal ?? "") === "invoke-expression" && piped?.kind === "word" && (piped.quoted || values.get(piped)?.items === undefined && values.has(piped)) ? [stageWord(piped, values)] : [];
  return nameShownStage([...stage, ...fed], source, depth, texts, rulesOf);
}

/** The program of a stage whose words another reader took from the line, Bash for one, and the commands it starts. */
export function nameShownStage(stage: readonly StageWord[], source: string, depth = 0, texts?: ParsedPowerShellCommand[], rulesOf?: TextReading["rulesOf"]): NamedStage {
  return nameStage(stage, { source, depth, rulesOf, readPowerShell: (text, inner) => {
    const read = parsePowerShellCommand(text);
    texts?.push(read);
    return powerShellStartedCommands(read, inner, `${source}\n${text}`, texts, rulesOf);
  } });
}

/** The word that alone makes up the stage in front of a pipe. */
function pipedWord({ stages }: PsPipeline, index: number): PsToken | undefined {
  const before = index > 0 ? stages[index - 1]?.tokens : undefined;
  return before?.length === 1 ? before[0] : undefined;
}

/**
 * Every command the text starts, nested ones included, without its call operator. A word Ave cannot read is null; a null first word is a program it
 * cannot name. `texts` collects every PowerShell text the line hands on. A bare `$x`, a value or a method call is no command. Undefined when the text itself cannot be read.
 */
export function powerShellStartedCommands(parsed: ParsedPowerShellCommand, depth = 0, source = parsed.command, texts?: ParsedPowerShellCommand[], rulesOf?: TextReading["rulesOf"]): StartedCommand[] | undefined {
  const pipelines = allPipelines(parsed);
  if (pipelines === undefined) return undefined;
  const started: StartedCommand[] = [];
  for (const pipeline of pipelines) for (const [index, { tokens: all }] of pipeline.stages.entries()) {
    // An assignment in front (`$a = & $x`) is not part of the command.
    const command = stageCommand(pipeline, index);
    const given = command?.tokens ?? [];
    const text = (tokens: readonly PsToken[]) => unreadStart(tokens.map((token) => token.raw).join(" "));
    if (command === null) started.push(text(all));
    // `[CmdletBinding()] param(…) git push`: the command follows the declaration on the same line.
    const declared = behindDeclaration(given);
    const tokens = given.slice(declared);
    const called = tokens[0]?.raw === "&" || tokens[0]?.raw === ".";
    const words = called ? tokens.slice(1) : tokens;
    const argv: (string | null)[] = words.map((token) => literalWordValue(token) ?? null);
    // `& { … }` names no program of its own: its commands are read below.
    const block = words[0]?.kind === "group" && words[0].open === "{" && !words[0].unread;
    if (declared > 0 && !called && argv.length > 0 && !(typeof argv[0] === "string" && words[0]?.kind === "word" && !words[0].quoted)) started.push(text(words));
    if (argv.length > 0 && !block && (called || typeof argv[0] === "string" && words[0]?.kind === "word" && !words[0].quoted)) {
      const named = namePowerShellStage(words, called, pipedWord(pipeline, index), parsed, depth, source, texts, rulesOf);
      // The text in front of a pipe is no word of the command.
      const known = named.kind === "program" ? named.words.slice(0, words.length) : argv;
      const missing = words[known.indexOf(null)]?.raw;
      started.push({ words: known, written: words.map(({ raw }) => raw), ...missing === undefined ? {} : { unread: missing }, ...index > 0 ? { piped: true as const } : {} });
      if (named.kind === "unknown") continue;
      if (named.more || rulesOf !== "bash" && argv.length === 1 && named.words.length === 1 && canonicalName(argv[0] ?? "") === "invoke-expression") started.push(unreadStart(missing ?? words[0]?.raw ?? ""));
      started.push(...named.started);
    }
  }
  return started;
}

/** A single canonical command has no expression, wrapper, pipeline or shell suffix. */
export function literalStandalonePowerShellArgv(parsed: ParsedPowerShellCommand): readonly string[] | undefined {
  const pipeline = parsed.syntax.pipelines?.[0];
  const stage = pipeline?.stages[0];
  if (parsed.analysisLimited || parsed.syntax.pipelines?.length !== 1 || !pipeline || !stage ||
      pipeline.stages.length !== 1 || pipeline.assign.length || pipeline.compound || pipeline.container ||
      stage.tokens[0]?.kind !== "word" || stage.tokens[0].quoted) return undefined;
  const argv = literalCommandArgv(stage);
  if (!argv.every((value): value is string => value !== undefined)) return undefined;
  // Match the complete source using literal token lengths, with whitespace as the only delimiter.
  let rest = parsed.command.trim();
  for (const token of stage.tokens) {
    if (!rest.startsWith(token.raw)) return undefined;
    rest = rest.slice(token.raw.length);
    if (rest && !/^[\t ]/u.test(rest)) return undefined;
    rest = rest.trimStart();
  }
  return rest ? undefined : argv;
}

const POWERSHELL_LITERAL_ARGUMENT = /^(?:[^\s$@`(){}[\];|&<>,'"#\u2018-\u201e\u2013-\u2015-][^\s$@`(){}[\];|&<>,'"#\u2018-\u201e]*|'[^'\u2018-\u201b]*')$/u;

/** `pwd`/`Get-Location` alone, or `echo`/`Write-Output` with bare or single-quoted literal words: no parameter, variable, subexpression, redirection or pipeline. */
export function isLiteralPowerShellPwdOrEcho(parsed: ParsedPowerShellCommand): boolean {
  const argv = literalStandalonePowerShellArgv(parsed);
  const tokens = parsed.syntax.pipelines?.[0]?.stages[0]?.tokens;
  if (argv === undefined || tokens === undefined || tokens.length !== argv.length) return false;
  const head = argv[0]?.toLowerCase();
  if (head === "pwd" || head === "get-location") return argv.length === 1;
  return (head === "echo" || head === "write-output") &&
    tokens.slice(1).every(token => token.kind === "word" && POWERSHELL_LITERAL_ARGUMENT.test(token.raw));
}

export function proveLiteralPowerShell(input: PowerShellCommandInput, plan?: HostShellExecutionPlan): { proven: true; commands: readonly (readonly string[])[] } | { proven: false; reason: string } {
  const shape = powerShellRuleShape(input);
  if (!shape.ok) return { proven: false, reason: shape.reason };
  if (shape.opaque !== null) return { proven: false, reason: shape.opaque };
  if (shape.commands.length === 0) return { proven: false, reason: "no command" };
  if (!isPowerShellStartupPinned(process.platform, plan)) return { proven: false, reason: POWERSHELL_STARTUP_UNPROVEN_REASON };
  return { proven: true, commands: shape.commands as readonly (readonly string[])[] };
}

function literalStageBodies(stage: StaticStage) {
  const call = stage.command.tokens[0]?.raw === "&";
  const constructedCall = ["&", "."].includes(stage.command.tokens[0]?.raw ?? "")
    && /^\[scriptblock\]::Create$/iu.test(stage.command.tokens[1]?.raw ?? "");
  if (!constructedCall) stage = permissionEffectStage(stage);
  if (!call && stage.command.tokens[0]?.kind === "word" && stage.command.tokens[0].quoted) return [];
  const argument = (token: PsToken): LiteralShellArgument => {
    if (token.kind === "word") {
      if (!token.quoted && ["&", "."].includes(token.raw)) return token.raw;
      if (!token.quoted && /^(?:\$ExecutionContext\.InvokeCommand\.InvokeScript|\[scriptblock\]::Create)$/iu.test(token.raw)) return token.raw;
      return token.raw === "," ? "," : literalWordValue(token);
    }
    if (token.open === "{") return { kind: "scriptblock", text: token.raw.slice(1, -1) };
    if (!["@(", "("].includes(token.open) || token.body.length !== 1) return undefined;
    const pipeline = token.body[0]!;
    if (pipeline.assign.length || pipeline.stages.length !== 1) return undefined;
    if (token.open === "(" && /^\[scriptblock\]::Create$/iu.test(pipeline.stages[0]!.tokens[0]?.raw ?? "")) {
      return { kind: "expression", argv: pipeline.stages[0]!.tokens.map(argument) };
    }
    const values: string[] = [];
    for (const [index, element] of pipeline.stages[0]!.tokens.entries()) {
      const value = element.kind === "word" && element.raw === "," ? "," : literalWordValue(element);
      if (value === undefined || (index % 2 === 1 ? value !== "," : value === ",")) return undefined;
      if (index % 2 === 0) values.push(value);
    }
    return token.open === "(" ? { kind: "parenthesized", values } : values;
  };
  // `--call='…'` is one word to the program; its parts are read as the option and its text.
  const argv = stage.command.tokens.map((token, index, tokens) => {
    const next = tokens[index + 1];
    if (token.raw === "--call=" && next?.kind === "word" && next.optionValue) return "--call";
    return token.kind === "word" && token.optionValue && tokens[index - 1]?.raw === "--call=" && token.nested.length === 0
      ? literalRuleWord(token.raw, "powershell") : argument(token);
  });
  if (argv.every((value): value is string => typeof value === "string")) {
    const words = argv.map((value, index) => literalWord(value, { raw: stage.raw[index]!, start: index, end: index + 1 }));
    const effective = effectiveShellWords(words);
    if (!effective.unsupported && effective.words.length < words.length) {
      const from = words.indexOf(effective.words[0]!);
      if (from >= 0) return literalShellBodies(argv.slice(from), "powershell", stage.raw.slice(from));
    }
  }
  return literalShellBodies(argv, "powershell", stage.raw);
}

// A protected-path write the stage reading may have missed: a write cmdlet name and a protected-path literal in a
// command that is not a plain sequence of pipelines.
const FLOOR_WRITE_WORD = new RegExp(`(?<![\\w-])(?:${Object.entries(POWERSHELL_COMMAND_POLICIES)
  .filter(([, policy]) => policy.effects.some((effect) => effect === "provider-write" || effect === "file-write"))
  .flatMap(([name, policy]) => [name, ...policy.aliases]).map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})(?![\\w-])`, "iu");
// Protected and home-anchored sensitive roots by their first segment, dot-named sensitive files, and the Ave home's own name.
const PROTECTED_NAMES = [...new Set([
  ...PROTECTED_ROOT_ENTRIES.map((entry) => entry.split("/")[0] ?? ""),
  ...SENSITIVE_PATH_ENTRIES.filter((entry) => entry.anchor === "home").map((entry) => entry.segments[0] ?? ""),
  ...SENSITIVE_PATH_PATTERNS.map((pattern) => pattern.split("/").at(-1) ?? "").filter((name) => /^\.[\w.-]+$/u.test(name)),
])];
// Names matched as a whole path segment, except those whose sensitive pattern also covers a dotted suffix (`.env.*`).
const DOTTED_NAMES = new Set(PROTECTED_NAMES.filter((name) => SENSITIVE_PATH_PATTERNS.includes(`**/${name}.*`)));
let protectedLiteral: { home: string; pattern: RegExp } | undefined;
function protectedLiteralPattern(): RegExp {
  let home = "";
  try { home = posix.basename(aveHome().replaceAll("\\", "/")); } catch { /* no configured home: the fixed names still apply */ }
  if (protectedLiteral?.home !== home) {
    const alternation = (names: readonly string[]) => names.filter((name) => name.length > 0).map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
    const whole = alternation([...PROTECTED_NAMES, home].filter((name) => !DOTTED_NAMES.has(name)));
    const dotted = alternation([...DOTTED_NAMES]);
    // Windows drops a segment's trailing dots and spaces, so `.git./config` is `.git/config`.
    protectedLiteral = { home, pattern: new RegExp(`(?<![\\w.-])(?:(?:${whole})[. ]*(?![\\w.-])${dotted ? `|(?:${dotted})(?![\\w-])` : ""})`, "iu") };
  }
  return protectedLiteral.pattern;
}

function plainPipelines(pipelines: readonly PsPipeline[]): boolean {
  return pipelines.every((pipeline) => pipeline.assign.length === 0 && pipeline.key === undefined && pipeline.stages.every((stage, index) =>
    stageCommand(pipeline, index) === stage && !statementTail(stage.tokens)
    && stage.tokens.every((token) => token.kind === "word" && token.nested.length === 0 && token.reason === undefined)));
}

function protectedWriteBackstop(parsed: ParsedPowerShellCommand, pipelines: readonly PsPipeline[]): boolean {
  const text = parsed.command.replaceAll("`", "");
  return FLOOR_WRITE_WORD.test(text) && protectedLiteralPattern().test(text) && !plainPipelines(pipelines);
}

function inspectParsed(...inspected: Parameters<typeof inspectParsedWithin>): ShellFloorSignals {
  try { return inspectParsedWithin(...inspected); } catch (error) { if (error instanceof ShellFloorLimitError) return shellFloorBudgetSignals(); throw error; }
}
function inspectParsedWithin(parsed: ParsedPowerShellCommand, cwd: string | undefined, budget: LiteralBodyBudget, supplied?: ShellFloorContext): ShellFloorSignals {
  const paid = spendAnalysisWork(budget.work, RECORD_WORK * parsed.context.visits.grammarRecords);
  if (budget.depth >= POWERSHELL_ANALYSIS_LIMITS.depth || !paid) return shellFloorBudgetSignals();
  const shared = process.platform === "win32" ? undefined : sharedWork(parsed.context);
  const work = supplied ?? shared ?? new ShellFloorContext("powershell");
  work.work = budget.work;
  const retained = shared === undefined ? { sensitive: null, exfiltration: parsed.visibleUpload ?? null } : {
    sensitive: work.retained.sensitive ?? shared.retained.sensitive,
    exfiltration: work.retained.exfiltration ?? shared.retained.exfiltration,
  };
  if (parsed.analysisLimited) return { ...shellFloorBudgetSignals(), ...retained,
    ...(retained.sensitive !== null || retained.exfiltration !== null ? { outcome: "visible-floor" as const } : {}) };
  const { pipelines, reason, readable } = parsed.syntax;
  if (pipelines === null) {
    let sensitive: string | null = retained.sensitive, exfiltration: string | null = retained.exfiltration;
    for (const command of readable ?? []) {
      const argv = command.tokens.map(literalWordValue);
      if (argv.length === 0 || argv.some((value) => value === undefined)) continue;
      const values = argv as string[];
      const raw = command.tokens.map((token) => token.raw);
      const stage = permissionEffectStage({ command, argv: values, visible: values, raw, name: canonicalName(values[0]!), fedByPipeline: false, pipelineId: 0,
        proof: { kind: "unproven" } });
      sensitive ??= visibleSensitive(stage, cwd, work, new Set());
      const native = inspectLiteralShellArgvFacts(values, cwd, work);
      sensitive ??= native.sensitive;
      exfiltration ??= native.exfiltration ?? visiblePowerShellExfiltration(stage, false, new Set());
    }
    if (sensitive !== null || exfiltration !== null) return { outcome: "visible-floor", sensitive, exfiltration };
    if (parsed.facts.get("lexer-flagged") === true) return shellFloorBudgetSignals();
    const reading = powerShellReading(parsed);
    return { outcome: "unproven", sensitive: null, exfiltration: null, ...(reading && !plansConnection(reading.plan) ? { unregisteredProgramOnly: true as const } : {}),
      ordinaryAsk: `PowerShell syntax is not statically provable (${reason ?? "unreadable"})` };
  }
  const program = staticProgramFor(parsed);
  let sensitive: string | null = retained.sensitive, exfiltration: string | null = retained.exfiltration;
  let pipelineId = -1;
  let pipelineReadsPath = false;
  let readsPath = false, network = false, connects = false;
  const childFlows = new Map<PsCommand, { readsPath: boolean; network: boolean; limited: boolean; backstop: boolean }>();
  let childBackstop = false;
  const inspectStageBodies = (stage: StaticStage) => {
    const cached = childFlows.get(stage.command);
    if (cached) return cached;
    const childFlow = { readsPath: false, network: false, limited: false, backstop: false };
    for (const body of literalStageBodies(stage)) {
      const childBudget = { work: budget.work, depth: budget.depth + 1 };
      const childContext = work.createChild(body.dialect === "powershell" ? "powershell" : "bash");
      const child = body.dialect === "powershell" ? inspectPowerShellCommand(body.text, cwd, childBudget, undefined, childContext)
        : inspectPosixShellCommand(body.text, cwd, childContext, childBudget, inspectPowerShellCommand);
      sensitive ??= child.sensitive;
      exfiltration ??= child.exfiltration;
      const flow = literalShellFlow(child);
      childFlow.readsPath ||= flow?.readsPath === true;
      childFlow.network ||= flow?.network === true;
      childFlow.limited ||= child.analysisLimited === true && child.protectedWriteBackstop !== true;
      childFlow.backstop ||= child.protectedWriteBackstop === true;
    }
    readsPath ||= childFlow.readsPath;
    network ||= childFlow.network;
    childBackstop ||= childFlow.backstop;
    childFlows.set(stage.command, childFlow);
    return childFlow;
  };
  /** Collects the facts of one command; false past a limit. */
  const inspectStage = (originalStage: StaticStage): boolean => {
    const stage = permissionEffectStage(originalStage);
    if (stage.pipelineId !== pipelineId) { pipelineId = stage.pipelineId; pipelineReadsPath = false; }
    const skipped = new Set(stage.proof.kind === "literal-evaluation" ? stage.proof.payloadIndexes : []);
    const unresolvedPath = work.unresolvedPath;
    sensitive ??= visibleSensitive(stage, cwd, work, skipped);
    const native = inspectLiteralShellArgvFacts(originalStage.argv, cwd, work, new Set(originalStage.proof.kind === "literal-evaluation" ? originalStage.proof.payloadIndexes : []));
    sensitive ??= native.sensitive;
    exfiltration ??= native.exfiltration ?? visiblePowerShellExfiltration(stage, stage.fedByPipeline, skipped);
    const childFlow = inspectStageBodies(originalStage);
    if (childFlow.limited) return false;
    const stageNetwork = native.network || childFlow.network;
    const stageReadsPath = native.readsPath || childFlow.readsPath;
    if (stage.fedByPipeline && pipelineReadsPath && stageNetwork) exfiltration ??= "PowerShell pipeline sends file data to a network command";
    pipelineReadsPath ||= stageReadsPath;
    readsPath ||= stageReadsPath || POWERSHELL_COMMAND_POLICIES[stage.name ?? ""]?.effects.includes("read") === true;
    const policy = POWERSHELL_COMMAND_POLICIES[stage.name ?? ""];
    network ||= stageNetwork || policy?.effects.includes("network") === true;
    // What a listed program could do is no connection that the text opens.
    connects ||= stageNetwork || policy?.native === undefined && policy?.effects.includes("network") === true;
    if (stage.proof.kind === "static-complete" && stage.proof.dataOnly) work.unresolvedPath = unresolvedPath;
    return true;
  };
  for (const stage of program.stages) if (!inspectStage(stage)) return { ...shellFloorBudgetSignals(), sensitive, exfiltration };
  for (const { stage } of permissionStages(pipelines, program)) {
    if (inspectStageBodies(stage).limited) return { ...shellFloorBudgetSignals(), sensitive, exfiltration };
  }
  exfiltration ??= program.nestedUpload;
  if (sensitive === null && exfiltration === null && (childBackstop || protectedWriteBackstop(parsed, pipelines))) {
    return { ...shellFloorBudgetSignals(), protectedWriteBackstop: true };
  }
  if (childBackstop) return { ...shellFloorBudgetSignals(), sensitive, exfiltration, outcome: "visible-floor", protectedWriteBackstop: true };
  // A lexer-flagged token holds code the permission reading did not see: only a visible floor outranks the limit.
  if (parsed.facts.get("lexer-flagged") === true) return { ...shellFloorBudgetSignals(), sensitive, exfiltration,
    ...(sensitive !== null || exfiltration !== null ? { outcome: "visible-floor" as const } : {}) };
  const signals = finalizeSignals(sensitive, exfiltration, program.dynamic && !program.permissionPatternData || program.encodedReason !== null || work.unresolvedPath,
    !work.unresolvedPath && program.literalEvaluation !== null && program.encodedReason === null);
  const flow = { readsPath, network };
  const reading = signals.outcome === "unproven" && !connects ? powerShellReading(parsed) : undefined;
  // What a word leaves open in code is open in a script file too.
  if (reading && !plansConnection(reading.plan) && (!work.unresolvedPath || holdsCode(reading.plan))) signals.unregisteredProgramOnly = true;
  return recordLiteralShellFlow(signals, flow);
}

function applyStartupPolicy(signals: ShellFloorSignals, executionPlan?: HostShellExecutionPlan): ShellFloorSignals {
  // Only there does what the reading leaves open count as the lines of a script file.
  if (!powerShellReadFromText(executionPlan)) delete signals.unregisteredProgramOnly;
  if (signals.outcome === "visible-floor" || signals.analysisLimited
    || (signals.outcome === "unproven" && signals.exactLiteralEvaluation !== true)) return signals;
  if (isPowerShellStartupPinned(process.platform, executionPlan)) return signals;
  const result: ShellFloorSignals = { outcome: "unproven", sensitive: null, exfiltration: null, ordinaryAsk: POWERSHELL_STARTUP_UNPROVEN_REASON };
  const flow = literalShellFlow(signals);
  return flow ? recordLiteralShellFlow(result, flow) : result;
}

const HOME_WRITE = "The shell write target is in the home folder.";
const HOME_PREFIX = /^(?:~|\$HOME|\$env:USERPROFILE)(?=[\\/]|$)/i;
/** The places of the computer that an isolated command finds in its environment as they are here. */
const COMPUTER_PLACE = /\$(?:\{env:(ProgramData|SystemDrive|SystemRoot|windir|ComSpec|USERNAME)\}|env:(ProgramData|SystemDrive|SystemRoot|windir|ComSpec|USERNAME)(?=[\\/]|$))/giu;

interface PermissionStage { stage: StaticStage; conditional: boolean; uncertainLocation?: true }

function permissionCallKey(name: string): string {
  let value = name.toLowerCase();
  if (value.startsWith("${") && value.endsWith("}")) value = "$" + value.slice(2, -1);
  return value.startsWith("$") ? "$" + value.slice(1).replace(/^(?:global|script|local|private):/, "")
    : value.replace(/^(?:global|script|local|private):/, "");
}

// Nested code contributes only path evidence; it never joins the reusable command proof.
/**
 * A script block that does not run where it stands: the whole right-hand side of a one-stage assignment (`$x = { … }`).
 * A statement body or a block argument in an assignment pipeline runs, so it is read as code.
 */
function assignedValueBlock(pipeline: PsPipeline, token: PsGroup): boolean {
  if (token.open !== "{" || pipeline.assign.length === 0 || pipeline.stages.length !== 1) return false;
  const value = stageCommand(pipeline, 0)?.tokens;
  return value?.length === 1 && value[0] === token;
}

function permissionStages(pipelines: readonly PsPipeline[], program: StaticProgram): PermissionStage[] {
  const direct = new Map(program.stages.map((stage) => [stage.command, stage]));
  const stages: PermissionStage[] = [];
  const calls = new Set<string>();
  const unresolvedCalls = new Set<string>();
  let unknownCall = false;
  const definitions = new Map<PsGroup, { keys: readonly string[]; expanded: boolean }>();
  const gatherCalls = (body: readonly PsPipeline[]): void => {
    for (const pipeline of body) for (const [stageIndex, stage] of pipeline.stages.entries()) {
      const command = stageCommand(pipeline, stageIndex) ?? stage;
      const head = command.tokens[0];
      const literal = head === undefined ? undefined : literalWordValue(head);
      const name = literal === undefined ? undefined : canonicalName(literal);
      if (head?.kind === "word" && !head.quoted && ["&", "."].includes(head.raw)) {
        const target = command.tokens[1];
        if (target?.kind === "word") {
          const key = permissionCallKey(target.text);
          calls.add(key);
          if (literalWordValue(target) === undefined) unresolvedCalls.add(key);
        } else unknownCall = true;
      } else if (literal !== undefined) calls.add(permissionCallKey(literal));
      for (const token of stage.tokens) {
        if (token.kind === "group") {
          if (token.open === "{" && name === "write-output") continue;
          const declaration = token.open === "{" && ["function", "filter"].includes(name ?? "");
          const assignedCode = assignedValueBlock(pipeline, token);
          if (declaration || assignedCode) {
            if (!definitions.has(token)) definitions.set(token, { keys: declaration
              ? [permissionCallKey(literalWordValue(command.tokens[1]!) ?? "")] : pipeline.assign.map((name) => permissionCallKey("$" + name)), expanded: false });
          } else gatherCalls(token.body);
        } else for (const nested of token.nested) gatherCalls(nested);
      }
    }
  };
  gatherCalls(pipelines);
  let expanded: boolean;
  do {
    expanded = false;
    const unknownInvocation = unknownCall || unresolvedCalls.size > 0;
    for (const [group, definition] of definitions) {
      if (definition.expanded || !unknownInvocation && !definition.keys.some((name) => calls.has(name))) continue;
      for (const key of definition.keys) calls.add(key);
      definition.expanded = true;
      expanded = true;
      gatherCalls(group.body);
    }
  } while (expanded);
  const visit = (body: readonly PsPipeline[], conditional: boolean, uncertainLocation = false): void => {
    for (const pipeline of body) for (const [stageIndex, source] of pipeline.stages.entries()) {
      const command = stageCommand(pipeline, stageIndex) ?? source;
      const argv = command.tokens.map(literalWordValue);
      const name = argv[0] === undefined ? undefined : canonicalName(argv[0]);
      const branch = controlStatement(command, false) !== undefined;
      for (const token of source.tokens) {
        if (token.kind === "group") {
          // Code values and definitions do not execute merely because they are constructed.
          if (token.open === "{" && name === "write-output") continue;
          const declaration = token.open === "{" && ["function", "filter"].includes(name ?? "");
          const assignedCode = assignedValueBlock(pipeline, token);
          if (declaration && !calls.has(permissionCallKey(argv[1] ?? ""))) continue;
          if (assignedCode && !pipeline.assign.some((name) => calls.has(permissionCallKey("$" + name)))) continue;
          visit(token.body, conditional || branch, uncertainLocation || declaration || assignedCode);
        } else for (const nested of token.nested) visit(nested, conditional, uncertainLocation);
      }
      const stage = direct.get(command) ?? { command, argv, visible: command.tokens.map((token) => token.kind === "word" ? token.text : undefined),
        raw: command.tokens.map((token) => token.raw), name, fedByPipeline: false, pipelineId: -1, proof: { kind: "unproven" as const } };
      stages.push({ stage, conditional, ...(uncertainLocation ? { uncertainLocation: true as const } : {}) });
    }
  };
  visit(pipelines, false);
  return stages;
}

/** Report parsed filesystem bindings, retaining repeated targets and their individual effects.
 * When unproven is true, paths may be partial; route uncertainty through the pipeline. */
export function inspectPowerShellPermissionPaths(
  ...args: Parameters<typeof inspectPowerShellPermissionPathsInDecision>
): ReturnType<typeof inspectPowerShellPermissionPathsInDecision> {
  return withLookupsSharedOnce(() => inspectPowerShellPermissionPathsInDecision(...args));
}

function inspectPowerShellPermissionPathsInDecision(input: PowerShellCommandInput, cwd: string, environment: Readonly<Record<string, string | undefined>> = {}, budget: LiteralBodyBudget = { work: newAnalysisWork(), depth: 0 }, options: { inspectHostFiles?: boolean; holdsNoRepository?: ShellExecutionFacts["holdsNoRepository"]; everydayGit?: EverydayGitFacts; windowsNativeInvocation?: WindowsNativeInvocation;
  /** The isolation holds every write: a target that the text does not name is no question, and what stands beside code is judged by the files it names. */ isolated?: boolean } = {}): {
  paths: readonly PermissionPathEvidence[];
  unproven: boolean;
  /** The commands of the text, and its code, where every path of a named command is complete. */
  plan?: WorkPlan;
  /** The paths of its named commands, without the files that code names. */
  commandPaths: readonly PermissionPathEvidence[];
  /** A connection opens, and a file read beside it lies in a folder that the text does not name. */
  sendsFromUnknownFolder?: true;
  credentialStore: string | null;
  /** As `onePlainTransfer` for a Bash line. */
  onePlainTransfer?: PlainTransfer;
  /** A sender takes something from the pipe or in a word that the text does not show. */
  unreadTransfer?: true;
  unknownProtectedWrite?: string;
  openWrites?: readonly string[];
  evidenceLimitExceeded?: true;
  /** A stage runs git init or git clone. */
  createsRepository?: true;
  deletesDriveRoot?: true;
  /** Nothing but everyday git work and the creation of repositories, by the rules of Allow mode. */
  gitWorkOnly?: true;
  /** One of its git reads is one that isProjectGitRead keeps to the project. */
  projectGitRead?: true;
  /** Every place in the line is known, also where the missing grammar of a program leaves it unproven. */
  placed?: true;
} {
  const parsed = asPowerShellCommand(input);
  const paid = spendAnalysisWork(budget.work, RECORD_WORK * parsed.context.visits.grammarRecords);
  if (parsed.analysisLimited || budget.depth >= POWERSHELL_ANALYSIS_LIMITS.depth || !paid) return { paths: [], commandPaths: [], unproven: true, credentialStore: null, evidenceLimitExceeded: true };
  const paths: PermissionPathEvidence[] = [];
  const inspectHostFiles = options.inspectHostFiles !== false;
  const work = process.platform === "win32" ? new ShellFloorContext("powershell", { inspectHostFiles }) : sharedWork(parsed.context);
  const native = inspectHostFiles ? windowsNativeInvocationFor(options.windowsNativeInvocation, parsed.command, cwd, "powershell") : undefined;
  const initialDirectory = inspectHostFiles || posix.isAbsolute(cwd) && !cwd.includes("\0") ? cwd : null;
  const shellFacts = (directory: string | null, values: Readonly<Record<string, string | undefined>>): ShellExecutionFacts => ({
    dialect: "bash", environment: values,
    ...(!inspectHostFiles ? { guestPosixPaths: true as const, guestCwd: directory ?? undefined } : {}), holdsNoRepository: options.holdsNoRepository, everydayGit: options.everydayGit,
  });
  const evidenceForPath = createPermissionPathEvidence(cwd, undefined, { inspectHostFiles });
  const redirectFacts = parsed.facts.get("filesystem-redirections") as readonly PsRedirection[] | undefined;
  const evidencePipelines = parsed.syntax.pipelines ?? parsed.syntax.permissionPipelines;
  const fallback = parsed.syntax.pipelines === null && evidencePipelines === undefined ? inspectPosixShellPermissionPaths(parsed.command, cwd, shellFacts(initialDirectory, {}), undefined, budget, inspectPowerShellPermissionPaths) : undefined;
  if (fallback && (parsed.syntax.readable ?? []).length === 0) {
    return { paths: fallback.paths, commandPaths: [], unproven: true, credentialStore: null,
      ...(fallback.unknownProtectedWrite ? { unknownProtectedWrite: fallback.unknownProtectedWrite } : {}),
      ...(fallback.openWrites ? { openWrites: fallback.openWrites } : {}),
      ...(fallback.unproven?.kind === "analysis-limit" ? { evidenceLimitExceeded: true as const } : {}),
      ...(fallback.createsRepository ? { createsRepository: true as const } : {}), ...(fallback.deletesDriveRoot ? { deletesDriveRoot: true as const } : {}) };
  }
  if (fallback) paths.push(...fallback.paths);
  const isolated = options.isolated === true && inspectHostFiles;
  // In the isolation a redirected line is read like the line without it, and its targets are judged below. Elsewhere evidence-only redirection lexing
  // never creates a reusable argv or read-only proof.
  const readable = isolated ? linePipelines(parsed.syntax) !== undefined : parsed.syntax.pipelines !== null;
  const program: StaticProgram = !readable
    ? { stages: (parsed.syntax.readable ?? []).map((command, pipelineId) => {
      const argv = command.tokens.map(literalWordValue);
      return { command, argv, visible: command.tokens.map((token) => token.kind === "word" ? token.text : undefined),
        raw: command.tokens.map((token) => token.raw), name: argv[0] === undefined ? undefined : canonicalName(argv[0]),
        fedByPipeline: false, pipelineId, proof: { kind: "unproven" as const } };
    }), nestedUpload: null, dynamic: true, literalEvaluation: null, encodedReason: null }
    : staticProgramFor(parsed);
  // Track path uncertainty independently. The public unproven verdict still includes the missing program grammar.
  let unproven = parsed.analysisLimited || !readable || program.encodedReason !== null;
  const noGrammar = program.dynamic && !program.permissionPatternData;
  // What a native program does with its words; it says nothing about how the text was read.
  let nativeUnproven = false, bodyUnproven = false;
  const reading = native === undefined ? powerShellReading(parsed) : undefined;
  // A path of a named command that cannot be placed: the text has no complete plan then.
  let unplaced = false;
  const commandPaths: PermissionPathEvidence[] = [];
  let credentialStore: string | null = null;
  let unreadTransfer = false;
  let unknownProtectedWrite: string | undefined = fallback?.unknownProtectedWrite;
  const openWrites = new Set(fallback ? openWritesOf(fallback) : []);
  const noteUnknownWrite = (reason: string | undefined): void => {
    unknownProtectedWrite ??= reason;
    if (reason) openWrites.add(reason);
  };
  // The isolation holds a write that the text leaves open, so it is no question there; a paired page still learns of it.
  const leaveOpen = (reason: string): void => {
    if (isolated) openWrites.add(reason);
    else noteUnknownWrite(reason);
  };
  const noteNestedWrites = (found: Parameters<typeof openWritesOf>[0]): void => {
    noteUnknownWrite(found.unknownProtectedWrite);
    for (const reason of openWritesOf(found)) openWrites.add(reason);
  };
  let evidenceLimitExceeded = fallback?.unproven?.kind === "analysis-limit";
  let createsRepository = fallback?.createsRepository === true;
  let deletesDriveRoot = fallback?.deletesDriveRoot === true;
  // Earlier stages may change environment or location; only an isolated stage can use the launch snapshot.
  const stages: PermissionStage[] = evidencePipelines ? permissionStages(evidencePipelines, program) : program.stages.map(stage => ({ stage, conditional: false }));
  // A variable an earlier stage, or the command around this one, assigned has a value nobody knows here.
  const assigned = stages.flatMap(({ stage: { command } }) => /^\$(?:env:|\{env:)(\w+)/iu.exec((assignmentStage.get(command) ?? command).tokens[0]?.raw ?? "")?.[1] ?? []);
  const unknown = [...Object.keys(environment).filter((name) => environment[name] === undefined), ...assigned];
  const stageEnvironment: Readonly<Record<string, string | undefined>> = stages.length === 1 ? environment : Object.fromEntries(unknown.map((name) => [name, undefined]));
  // Names this command defines as an alias or function can run a cmdlet, so their arguments may be provider paths.
  const inlineCommandNames = inlineDefinedCommandNames(stages.map(({ stage }) => stage));
  let projectGitRead = false;
  let gitWorkOnly = fallback === undefined && readable && stages.length > 0 && assigned.length === 0 && (redirectFacts ?? []).length === 0;
  let currentDirectory: string | null = initialDirectory;
  const listings: FolderListings = new Map();
  /** The stage being read changes into a folder. */
  let entersFolder = false;
  const add = (binding: FilesystemArgumentBinding, effect: "read" | "write", deleting = false, literalPath = false, directory = currentDirectory) => {
    // The FileSystem provider qualifier names the same file, so the remainder gets the ordinary floor checks.
    let value = binding.value.replace(/^(?:(?:Microsoft\.PowerShell\.Core\\)?FileSystem::)+/i, "");
    if (isolated && binding.dynamic) value = value.replace(COMPUTER_PLACE, (written, braced?: string, bare?: string) => {
      const name = (braced ?? bare ?? "").toLowerCase();
      return assigned.some((changed) => changed.toLowerCase() === name) ? written : process.env[name] ?? written;
    });
    if (effect === "write" && (binding.dynamic || !literalPath && /[*?[\]]/.test(value))) {
      (deleting ? noteUnknownWrite : leaveOpen)("The shell write target may resolve to a protected path.");
    }
    if (isolated && HOME_PREFIX.test(value)) {
      unproven = unplaced = true;
      if (effect === "write") noteUnknownWrite(HOME_WRITE);
    }
    // A wildcard in a written folder is a file of that folder and each protected name it finds there; a redirect has no folder here.
    const pattern = inspectHostFiles && directory !== null && !literalPath && !binding.dynamic && namesWrittenFolder(value) ? wildcardFilePattern(value) : undefined;
    if (pattern) {
      for (const file of protectedFilesFound(pattern, directory, listings, effect === "write")) add({ value: file, dynamic: false }, effect, deleting, true, directory);
      value = pattern.folder + pattern.name + pattern.tail;
    }
    // The isolation has an environment of its own.
    if (isolated && effect === "read" && /^env:(?!.*[\\/]\.\.)/iu.test(value)) return;
    if (!isPowerShellFilesystemSyntax(value)) {
      unproven = unplaced = true;
      // Only a drive or provider qualifier before any separator names no project file; every other colon keeps the floor checks.
      if (/^[^\\/]{2,}:/.test(value)
        || /^[A-Za-z][\w.]*\\(?:Alias|Certificate|Environment|Function|Registry|Variable|WSMan)::/i.test(value)) return;
    }
    unproven ||= binding.dynamic;
    if (inspectHostFiles) value = value.replace(HOME_PREFIX, homedir());
    else if (HOME_PREFIX.test(value)) {
      if (environment.HOME === undefined || !posix.isAbsolute(environment.HOME)) {
        unproven = true;
        if (effect === "write") noteUnknownWrite("The shell write location may be a protected directory.");
        return;
      }
      value = value.replace(HOME_PREFIX, environment.HOME);
    }
    if (!literalPath && /[*?[\]]/.test(value)) unproven = true;
    if (!inspectHostFiles) {
      // The guest runs Linux pwsh, whose provider reads `\` as a separator.
      for (const reading of powerShellProviderPathReadings(value, true)) {
        if (reading.includes("\0") || !posix.isAbsolute(reading) && directory === null) {
          unproven = true;
          if (effect === "write") noteUnknownWrite("The shell write location may be a protected directory.");
          continue;
        }
        const guestPath = resolveGuestShellPath(reading, directory);
        paths.push({ ...evidenceForPath({ lexical: guestPath, canonical: guestPath, effect }), ...(deleting ? { deleteIntent: true as const } : {}) });
      }
      return;
    }
    const uncRelative = isUncPath(value) ? win32.relative(cwd, value) : undefined;
    if (effect === "write" && !binding.dynamic && uncRelative !== undefined
      && (!isUncPath(cwd) || win32.isAbsolute(uncRelative) || uncRelative === ".." || uncRelative.startsWith("..\\"))) {
      // A parsed external share write has a known boundary even when the share is unavailable locally.
      paths.push({ ...evidenceForPath({ lexical: value, canonical: resolvePathForPolicy(value), effect }), projectEscape: true, parentPathOnly: undefined,
        ...(deleting ? { deleteIntent: true as const } : {}) });
      return;
    }
    // pwsh on a POSIX host reads `\` as a separator, so `..\x` leaves the folder just as `../x` does.
    for (const reading of powerShellProviderPathReadings(value)) {
      addHostReading(reading, effect, deleting, directory);
      if (!/^(?:[a-z]:)?[\\/]/iu.test(reading)) for (const folder of earlier) if (folder !== directory) addHostReading(reading, effect, deleting, folder);
    }
  };
  const addRenamed = (binding: FilesystemArgumentBinding, literalPath = false) => {
    const from = paths.length;
    add(binding, "write", false, literalPath);
    for (const path of paths.slice(from)) path.renamed = true;
  };
  const addHostReading = (value: string, effect: "read" | "write", deleting: boolean, directory: string | null) => {
    const absolute = /^(?:[a-z]:[\\/]|[\\/])/i.test(value);
    if (!absolute && directory === null && effect === "write") noteUnknownWrite("The shell write location may be a protected directory.");
    const base = directory ?? cwd;
    const modeled = modelShellPath(value, { dialect: "powershell", location: base });
    const lexical = absolute ? value : base + "/" + value;
    let canonical = modeled.normalizedPath;
    let runtimePath: string | undefined;
    if (modeled.nativePath !== undefined) {
      try { canonical = runtimePath = resolveShellFilesystemPath(modeled.nativePath, base); }
      catch (error) {
        const network = error instanceof Error && "code" in error && error.code === "ENETWORKSHAREPATH";
        if (network && (effect === "write" || deleting)) {
          const target = absolute ? value : win32.resolve(base, value);
          paths.push({ ...evidenceForPath({ lexical: target, canonical: resolvePathForPolicy(target), effect }), projectEscape: true, parentPathOnly: undefined,
            ...(deleting ? { deleteIntent: true as const } : {}) });
          return;
        }
        // A share or device spelling can pass outside the sandbox's folder rules, so it stays unproven; match its drive.
        if (network) canonical = resolvePathForPolicy(lexical);
        unproven = true; if (effect === "write") noteUnknownWrite("The shell write target cannot be resolved away from protected paths.");
      }
    } else { unproven = true; if (effect === "write") noteUnknownWrite("The shell write target cannot be resolved away from protected paths."); }
    const found = evidenceForPath({ lexical, canonical, effect });
    paths.push({
      ...(entersFolder ? enterSettingsFolder(found) : found),
      ...(runtimePath === undefined ? {} : { runtimePath }),
      ...(deleting ? { deleteIntent: true as const } : {}),
    });
  };
  if (evidencePipelines === undefined) for (const redirect of redirectFacts ?? []) {
    const binding = permissionArgumentBinding(redirect.target, {});
    if (binding) add(binding, "write", false, false, null);
  }
  let listsRoot = false;
  // Folders that a later relative name may start from as well: a change of folder that may have failed leaves both.
  const earlier = new Set<string>();
  let unknownFolder = false;
  let current: PlannedCommand | undefined, earlierOpen: readonly [boolean, boolean, boolean] = [unproven, nativeUnproven, work.unresolvedPath];
  let counted = paths.length;
  const settle = () => {
    // A named command of literal words has to be placed completely; what code leaves open stays open, as in a script file.
    if (current && current.argv.length > 0 && !current.argv.includes("") && (unproven || work.unresolvedPath || nativeUnproven && !current.asks)) unplaced = true;
    unproven ||= earlierOpen[0]; nativeUnproven ||= earlierOpen[1]; work.unresolvedPath ||= earlierOpen[2];
    // An outside file that a cmdlet or code only reads is no outside work.
    const reads = current !== undefined && (current.argv.length === 0 || POWERSHELL_COMMAND_POLICIES[canonicalName(current.argv[0] ?? "")]?.native === undefined && POWERSHELL_COMMAND_POLICIES[canonicalName(current.argv[0] ?? "")] !== undefined);
    commandPaths.push(...paths.slice(counted).filter(({ effect }) => !reads || effect === "write"));
    counted = paths.length;
  };
  if (isolated) for (const name of opensListedFiles(parsed) ?? []) add({ value: name, dynamic: false }, "read", false, true);
  for (const { stage: parsedStage, conditional, uncertainLocation } of stages) {
    settle();
    current = reading?.parts.get(parsedStage.command);
    earlierOpen = [unproven, nativeUnproven, work.unresolvedPath];
    unproven = nativeUnproven = work.unresolvedPath = false;
    if (isolated && current?.argv.length === 0) for (const name of new Set((current.code ?? []).flatMap(filesNamedIn).map((file) => file.replace(ESCAPED_START, "/")))) add({ value: name, dynamic: false }, "read", false, true);
    const listedBefore = listsRoot;
    listsRoot = false;
    if (uncertainLocation) { if (isolated) unknownFolder = true; else currentDirectory = null; }
    // A literal path in the pipeline: `'D:\' | Remove-Item -Recurse`.
    if (parsedStage.command.tokens[0]?.kind === "word" && parsedStage.command.tokens[0].quoted) {
      listsRoot = parsedStage.command.tokens.some((token) => reachesDriveRoot(literalWordValue(token) ?? "-", currentDirectory, !inspectHostFiles));
    }
    // These always take a whole volume or disk.
    deletesDriveRoot ||= parsedStage.name === "format-volume" || parsedStage.name === "clear-disk";
    for (const redirect of redirectFacts ?? []) {
      if (redirect.commandTokens !== (assignmentStage.get(parsedStage.command) ?? parsedStage.command).tokens) continue;
      if (isolated && HOME_PREFIX.test(redirect.target.raw.replace(/^"/u, ""))) noteUnknownWrite(HOME_WRITE);
      const binding = permissionArgumentBinding(redirect.target, stageEnvironment);
      if (binding && (binding.dynamic || !/[*?[\]]/.test(binding.value))) add(binding, "write");
      else leaveOpen("The shell redirection target may resolve to a protected path.");
    }
    // A literal call target has the same filesystem and credential effects as
    // direct invocation. Keep the original program and rule proof untouched.
    const shorthand = isolated ? shorthandFolder(parsedStage.command.tokens[0]) : undefined;
    const stage = shorthand === undefined ? permissionEffectStage(parsedStage) : { ...parsedStage, name: "set-location" };
    entersFolder = stage.name === "set-location";
    const nativeRoles = native !== undefined && stages.length === 1 && native.argv.length === stage.raw.length
      && native.argv.every((word, index) => word === stage.raw[index] && word === stage.argv[index]) ? native : undefined;
    const literalBodies = nativeRoles === undefined ? literalStageBodies(parsedStage) : [];
    for (const body of literalBodies) {
      const childBudget = { work: budget.work, depth: budget.depth + 1 };
      if (body.dialect === "powershell") {
        const nested = inspectPowerShellPermissionPaths(body.text, currentDirectory ?? (inspectHostFiles ? cwd : ""), stageEnvironment, childBudget, options);
        // The cmd reading beside a Bash one counts for what it finds, not for what it leaves open.
        paths.push(...literalBodies.length > 1 ? keepProjectEscapes(nested.paths, cwd) : nested.paths);
        if (literalBodies.length === 1) bodyUnproven ||= nested.unproven;
        unplaced ||= isolated && nested.plan === undefined;
        credentialStore ??= nested.credentialStore;
        noteNestedWrites(nested);
        evidenceLimitExceeded ||= nested.evidenceLimitExceeded === true;
        createsRepository ||= nested.createsRepository === true;
        deletesDriveRoot ||= nested.deletesDriveRoot === true;
      } else {
        const nested = inspectPosixShellPermissionPaths(body.text, currentDirectory ?? (inspectHostFiles ? cwd : ""), shellFacts(currentDirectory, stageEnvironment), undefined, childBudget, inspectPowerShellPermissionPaths);
        paths.push(...nested.paths);
        bodyUnproven ||= nested.unproven !== null;
        noteNestedWrites(nested);
        evidenceLimitExceeded ||= nested.unproven?.kind === "analysis-limit";
        createsRepository ||= nested.createsRepository === true;
        deletesDriveRoot ||= nested.deletesDriveRoot === true;
      }
    }
    // Ave runs Windows PowerShell on a Windows host and PowerShell 7 elsewhere, where `curl` is the program and no alias.
    const curlProgram = (process.platform !== "win32" || !inspectHostFiles) && stage.argv[0]?.toLowerCase() === "curl";
    const policy = stage.name === undefined ? undefined : POWERSHELL_COMMAND_POLICIES[curlProgram ? "curl.exe" : stage.name];
    unreadTransfer ||= (curlProgram || stage.name !== undefined && HTTP_CMDLETS.has(stage.name) || /^(?:curl|wget)\.exe$/iu.test(stage.argv[0] ?? "")) && (stage.fedByPipeline || stage.argv.includes(undefined));
    const credential = policy?.credential;
    if (credential === true || (credential instanceof RegExp && credential.test(stage.visible.filter((value): value is string => value !== undefined).join(" ")))) {
      credentialStore ??= "Host credential store access";
    }
    const revisions = withRevisions(stage.argv, stage.raw);
    let gitWork = /^(?:cd|Set-Location)$/iu.test(stage.raw[0] ?? "") || isProvenGitRead(revisions);
    const implicitWrite = inspectImplicitGitWriteTargets(stage.argv, currentDirectory, stageEnvironment, (path, _label, directory, effect) => add({ value: path, dynamic: false }, effect, false, false, directory), undefined,
      { inspectHostFiles, holdsNoRepository: options.holdsNoRepository, everydayGit: options.everydayGit, written: stage.raw, onRepositoryCreation: () => { createsRepository = true; },
        onGitWork: () => { gitWork = stage.raw[0] === "git"; } });
    projectGitRead ||= isProjectGitRead(revisions);
    gitWorkOnly &&= gitWork && (isProvenGitRead(revisions) ? revisions : stage.argv).every((value, index) => value !== undefined || CURRENT_BRANCH.test(stage.raw[index] ?? ""));
    noteUnknownWrite(implicitWrite);
    for (const { argv, raw } of reading?.named.get(parsedStage.command) ?? []) {
      noteUnknownWrite(inspectImplicitGitWriteTargets(argv, currentDirectory, stageEnvironment, (path, _label, directory, effect) => add({ value: path, dynamic: false }, effect, false, false, directory), undefined,
        { inspectHostFiles, holdsNoRepository: options.holdsNoRepository, everydayGit: options.everydayGit, written: raw, onRepositoryCreation: () => { createsRepository = true; } }));
    }
    if (stage.proof.kind === "static-complete" && stage.proof.dataOnly) continue;
    // The archive programs are native binaries whose output options the native archive grammar owns.
    const archive = stage.name !== undefined && archiveProgram(stage.name) !== undefined;
    if (policy === undefined || policy.native || archive) {
      credentialStore ??= nativeCredentialStore(stage, work);
      // A value is no program; the files it names are added with its code.
      if (isolated && current?.argv.length === 0 && EXPRESSION_HEAD.test(parsedStage.command.tokens[0]?.raw ?? "")) continue;
      if (nativeRoles !== undefined) {
        add({ value: nativeRoles.image.path, dynamic: false }, "read", false, true);
        if (nativeRoles.directoryListing) add({ value: cwd, dynamic: false }, "read", false, true);
        continue;
      }
      const values = stage.command.tokens.map((token, index) => stage.argv[index] === undefined ? permissionArgumentBinding(token, stageEnvironment) : { value: stage.argv[index]!, dynamic: false });
      // A block or a value in brackets is read as commands and as code of its own.
      const isSwitch = (index: number) => isolated && (stage.command.tokens[index]?.kind === "group" || isWindowsProgramSwitch(stage.argv, index));
      const source = values.map((binding, index) => isSwitch(index) ? "--" : binding && !binding.dynamic ? shellQuote(binding.value) : stage.raw[index] ?? "").join(" ");
      noteUnknownWrite(inspectUnknownNativeWriteArguments(values.map((binding) => binding && !binding.dynamic ? binding.value : undefined), stage.raw));
      // An unlisted cmdlet binds provider paths, so its arguments are also judged under the reading pwsh gives `\`; the
      // archive programs keep that stricter reading too (see bindsPowerShellProviderPaths).
      const foldedSource = (policy === undefined || archive) && stage.name !== undefined && (bindsPowerShellProviderPaths(stage.name) || inlineCommandNames.has(stage.name))
        ? values.map((binding, index) => {
          const [reading] = index > 0 && binding && !binding.dynamic ? powerShellProviderPathReadings(binding.value, inspectHostFiles ? undefined : true) : [];
          return reading !== undefined ? shellQuote(reading) : binding && !binding.dynamic ? shellQuote(binding.value) : stage.raw[index] ?? "";
        }).join(" ")
        : source;
      for (const text of foldedSource === source ? [source] : [source, foldedSource]) {
        const native = inspectPosixShellPermissionPaths(text, currentDirectory ?? (inspectHostFiles ? cwd : ""), { ...shellFacts(currentDirectory, {}), ...(inspectHostFiles ? { programsExpandPatterns: true as const } : {}) }, undefined, budget, inspectPowerShellPermissionPaths, { rootAlreadyParsed: true, literalBodiesAlreadyInspected: literalBodies.length > 0 });
        paths.push(...native.paths);
        nativeUnproven ||= native.unproven !== null;
        evidenceLimitExceeded ||= native.unproven?.kind === "analysis-limit";
        noteNestedWrites(native);
        createsRepository ||= native.createsRepository === true;
        deletesDriveRoot ||= native.deletesDriveRoot === true;
        if (native.unresolvedFile) { gitWorkOnly = false; unplaced ||= current === undefined || current.argv.length > 0 && !current.argv.includes(""); }
      }
      if (currentDirectory === null) noteUnknownWrite(inspectUnknownNativeWriteLocation(values.map((binding) => binding && !binding.dynamic ? binding.value : undefined), stage.raw));
      continue;
    }
    const effects = policy.effects;
    const destination = policy.destination;
    if (destination?.kind !== undefined) continue;
    const writes = effects.some((effect) => ["file-write", "provider-write"].includes(effect)) || destination !== undefined;
    if (!writes && !effects.some((effect) => ["read", "cwd-write", "network"].includes(effect))) continue;
    const effect = writes ? "write" : "read";
    const sourceEffect = policy.sourceEffect ?? effect;
    const bindings = filesystemArgumentBindings(stage, stageEnvironment);
    unproven ||= bindings.unproven;
    for (const upload of bindings.named.get("infile") ?? []) add(upload, "read");
    if (writes && bindings.splat) (stage.name === "remove-item" ? noteUnknownWrite : leaveOpen)("Runtime splatting may replace the shell write destination.");
    // `Get-ChildItem <root> | Remove-Item -Recurse` deletes what the stage before it lists.
    const removes = stage.name === "remove-item" && stage.raw.some((word) => /^-r[a-z]*(?::\$true)?$/iu.test(word));
    const lists = (stage.name === "get-childitem" || stage.name === "get-item") && bindings.positional.length <= 1
      && !stage.raw.some((word) => /^-(?:fi|in(?!f)|ex|di|h|sy|reado|at|a[dfhrs]$)/iu.test(word));
    if (removes || lists) {
      const targets = [...bindings.named.get("path") ?? [], ...bindings.named.get("literalpath") ?? [], ...bindings.positional.flat()];
      const reaches = targets.some((target) => !target.dynamic && reachesDriveRoot(target.value.replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/iu, ""), currentDirectory, !inspectHostFiles));
      deletesDriveRoot ||= removes && (reaches || stage.fedByPipeline && listedBefore);
      listsRoot = lists && (reaches || targets.length === 0 && reachesDriveRoot(".", currentDirectory, !inspectHostFiles));
    }
    const pathParameters = new Set(["path", "literalpath", "filepath", "destination", "destinationpath", "newname", "workingdirectory", ...(stage.name === "new-item" || stage.name === "mkdir" ? ["name"] : []), ...(destination?.parameters ?? [])]);
    const renames = stage.name === "move-item" || stage.name === "rename-item";
    const stageStart = paths.length;
    // A link's -Value or -Target is the path it points to; only a literal File or Directory prefix keeps it content.
    if (stage.name === "new-item") {
      const type = bindings.named.get("itemtype")?.[0] ?? bindings.named.get("type")?.[0];
      const kind = type?.value.toLowerCase() ?? "";
      // Pipeline input binds -Path, -Name and -ItemType by property name wherever the command leaves them unset.
      if (stage.fedByPipeline && (!bindings.named.has("name") || (!bindings.named.has("path") && !bindings.named.has("literalpath") && bindings.positional.length === 0))) {
        leaveOpen("Pipeline input may name the New-Item path.");
      }
      if (type === undefined ? stage.fedByPipeline : type.dynamic || kind === "" || !("file".startsWith(kind) || "directory".startsWith(kind))) {
        const targets = [...bindings.named.get("value") ?? [], ...bindings.named.get("target") ?? []];
        for (const target of targets) addRenamed(target);
        if (targets.length === 0) noteUnknownWrite("A New-Item link may point at a target given at run time.");
      }
    }
    // New-Item creates -Name under its -Path, or under the working directory without one.
    const namedParents = bindings.named.get("path") ?? bindings.named.get("literalpath");
    const itemParents = stage.name === "new-item" || stage.name === "mkdir" ? namedParents ?? bindings.positional[0] ?? [] : [];
    // An unknown parameter's value may be the first positional, so the bare -Name stays a candidate too.
    const parentIsGuess = itemParents.length > 0 && namedParents === undefined && bindings.ambiguous;
    for (const name of pathParameters) {
      for (const binding of bindings.named.get(name) ?? []) {
        const joined = name === "name" && itemParents.length > 0
          ? itemParents.map(parent => ({
            value: `${parent.value.replace(/[\\/]+$/u, "")}${process.platform === "win32" ? "\\" : "/"}${binding.value}`, dynamic: parent.dynamic || binding.dynamic,
          }))
          : [binding];
        if (renames && ["path", "literalpath"].includes(name)) for (const target of joined) addRenamed(target, name === "literalpath");
        else for (const target of joined) add(target, ["path", "literalpath"].includes(name) ? sourceEffect : effect, stage.name === "remove-item", name === "literalpath");
        if (name === "name" && parentIsGuess) add(binding, effect);
      }
    }
    for (const binding of bindings.named.get("outfile") ?? []) add(binding, "write");
    // The name a listing looks for is the file its reader opens.
    if (isolated && stage.name === "get-childitem" && opensListedFiles(parsed) !== undefined) for (const name of ["filter", "include"]) for (const file of bindings.named.get(name) ?? []) {
      const folders = [...bindings.named.get("path") ?? [], ...bindings.named.get("literalpath") ?? [], ...bindings.positional[0] ?? []];
      if (!file.dynamic) for (const folder of folders.length > 0 ? folders : [{ value: ".", dynamic: false }]) if (!folder.dynamic) {
        const path = `${folder.value.replace(/[\\/]+$/u, "")}/${file.value}`, pattern = wildcardFilePattern(path);
        for (const found of pattern ? protectedFilesFound(pattern, currentDirectory, listings, false) : [path]) add({ value: found, dynamic: false }, "read", false, true);
      }
    }
    if (!writes && !effects.some((effect) => ["read", "cwd-write"].includes(effect))) continue;
    if (destination?.variableParameters?.some((name) => bindings.named.has(name))) continue;
    const values = stage.name === "select-string" ? bindings.positional.slice(1) : bindings.positional;
    if (["copy-item", "expand-archive"].includes(stage.name!)) {
      const slots = [
        { parameters: ["path", "literalpath"], effect: sourceEffect },
        { parameters: stage.name === "expand-archive" ? ["destinationpath"] : ["destination"], effect: "write" as const },
      ].filter(slot => !slot.parameters.some(name => bindings.named.has(name)));
      for (const [index, list] of values.slice(0, slots.length).entries()) for (const binding of list) add(binding, slots[index]!.effect);
    } else {
      const count = renames ? 2 : 1;
      const candidates = bindings.ambiguous ? values : values.slice(0, count);
      const sourceSlot = renames && !bindings.named.has("path") && !bindings.named.has("literalpath") ? 0 : -1;
      for (const [index, list] of candidates.entries()) for (const binding of list) {
        // Behind an unknown parameter every word may be the source.
        if (index === sourceSlot || renames && bindings.ambiguous) addRenamed(binding);
        else add(binding, index === 0 ? sourceEffect : effect, stage.name === "remove-item");
      }
    }
    const touched = paths.slice(stageStart), sources = touched.filter((path) => path.renamed);
    if (sources.length > 0) keepSecretNames(sources, touched.filter((path) => !path.renamed),
      stage.name === "move-item" ? { evidenceFor: evidenceForPath, folder: "look", before: paths.slice(0, stageStart) } : undefined);
    if (effects.includes("cwd-write")) {
      const slot = bindings.positional[0];
      const target = bindings.named.get("path")?.[0] ?? bindings.named.get("literalpath")?.[0] ?? (slot?.length === 1 ? slot[0] : undefined);
      if (!inspectHostFiles) {
        currentDirectory = null;
        unproven = true;
      } else if (isolated) {
        const from = currentDirectory ?? cwd;
        const folder = shorthand ?? (target?.dynamic === false ? target.value : undefined);
        const [read, other] = folder === undefined || /[*?[\]]/.test(folder) ? [] : powerShellProviderPathReadings(folder.slice(0, 2).toLowerCase() === from.slice(0, 2).toLowerCase() && folder.length === 2 ? "." : folder);
        let next: string | undefined;
        try { next = read === undefined || other !== undefined ? undefined : resolveShellFilesystemPath(read, from); } catch { next = undefined; }
        if (next === undefined) unknownFolder = true;
        else {
          if (conditional || !isFolder(next)) earlier.add(from);
          currentDirectory = next;
        }
      } else if (conditional || !target || target.dynamic || /[*?[\]]/.test(target.value) || currentDirectory === null) currentDirectory = null;
      else {
        // A location with two possible readings has no single next directory.
        const [reading, alternate] = powerShellProviderPathReadings(target.value);
        try { currentDirectory = reading !== undefined && alternate === undefined ? resolveShellFilesystemPath(reading, currentDirectory) : null; }
        catch { currentDirectory = null; }
      }
    }
    if (stage.argv.some((value, index) => value === undefined && (stage.command.tokens[index] === undefined || wildcardWordValue(stage.command.tokens[index]) === undefined))) unproven = true;
  }
  settle();
  const plan = reading && !unplaced && !unknownProtectedWrite && !evidenceLimitExceeded ? reading.plan : undefined;
  const code = reading !== undefined && holdsCode(reading.plan);
  return { paths, commandPaths: code ? commandPaths : paths, unproven: unproven || noGrammar || nativeUnproven || bodyUnproven, ...(!unproven && !nativeUnproven && !bodyUnproven && !unknownFolder ? { placed: true as const } : {}), credentialStore, ...(unknownProtectedWrite ? { unknownProtectedWrite } : {}), ...(openWrites.size > (unknownProtectedWrite ? 1 : 0) ? { openWrites: [...openWrites] } : {}),
    ...(plan ? { plan } : {}), ...(unknownFolder && reading && plansConnection(reading.plan) ? { sendsFromUnknownFolder: true as const } : {}),
    onePlainTransfer: onePlainPowerShellTransfer(parsed.command, program.stages), ...(unreadTransfer ? { unreadTransfer: true as const } : {}), ...(evidenceLimitExceeded ? { evidenceLimitExceeded: true as const } : {}), ...(createsRepository ? { createsRepository: true as const } : {}), ...(deletesDriveRoot ? { deletesDriveRoot: true as const } : {}),
    ...(gitWorkOnly && !unknownProtectedWrite ? { gitWorkOnly: true as const } : {}), ...(projectGitRead ? { projectGitRead: true as const } : {}) };
}

export function inspectPowerShellCommand(input: PowerShellCommandInput, cwd?: string, budget: LiteralBodyBudget = { work: newAnalysisWork(), depth: 0 }, executionPlan?: HostShellExecutionPlan, context?: ShellFloorContext): ShellFloorSignals {
  const parsed = asPowerShellCommand(input);
  // `2>&1` writes no file: in the isolation the line has the facts of the line without it.
  const merged = parsed.syntax.pipelines === null && powerShellReadFromText(executionPlan) && !parsed.facts.has("filesystem-redirections") ? linePipelines(parsed.syntax) : undefined;
  return withLocalityDecision(() => applyStartupPolicy(inspectParsed(merged ? { ...parsed, syntax: { pipelines: [...merged] } } : parsed, cwd, budget, context), executionPlan));
}
export function inspectPowerShellVisibleText(command: string, cwd?: string): ShellFloorSignals { return inspectPowerShellCommand(command, cwd); }
export function powerShellSensitivePathSignal(input: ShellCommandInput, cwd?: string): string | null { return inspectPowerShellCommand(input, cwd).sensitive; }
export function powerShellExfiltrationSignal(input: ShellCommandInput, cwd?: string): string | null { return inspectPowerShellCommand(input, cwd).exfiltration; }

export function _inspectPowerShellForTest(input: ShellCommandInput, cwd?: string) {
  const inspect = () => {
    const parsed = parsePowerShellCommand(typeof input === "string" ? input : input.command);
    const { context } = parsed;
    const work = process.platform === "win32" ? new ShellFloorContext("powershell") : sharedWork(context);
    const result = applyStartupPolicy(inspectParsed(parsed, cwd, { work: newAnalysisWork(), depth: 0 }, work));
    return { ...result, limited: parsed.analysisLimited, visits: context.visits, shellVisits: work.visits, limits: POWERSHELL_ANALYSIS_LIMITS };
  };
  return platformHost.withLocality(inspect);
}

// Recursive traversal

const POWERSHELL_KEYWORDS = new Set(["begin", "break", "catch", "continue", "data", "do", "dynamicparam", "else", "elseif", "end", "exit",
  "filter", "finally", "for", "foreach", "function", "if", "param", "process", "return", "switch", "throw", "trap", "try", "until", "while", "workflow"]);
// What may stand glued before a `(` or `{` without a member call: the keywords and the word operators of the language.
const CALLS_NO_MEMBER = new Set([...POWERSHELL_KEYWORDS, "in"]);
const WORD_OPERATOR = /^-(?:not|and|or|xor|bnot|band|bor|bxor|shl|shr|f|as|is|isnot|join|[ci]?(?:eq|ne|gt|ge|lt|le|split|replace|(?:not)?(?:like|match|contains|in)))$/iu;
// A parameter token, optionally colon-bound (`-Recurse:$x`, or `-Recurse: $x` with the value in the next token).
const PARAMETER_TOKEN = /^-([A-Za-z_?][\w-]*)(:?)([\s\S]*)$/;

function traversalValue(token: PsToken | undefined): PowerShellTraversalValue {
  const value = token === undefined ? undefined : literalWordValue(token) ?? wildcardWordValue(token);
  return value === undefined ? { kind: "dynamic" } : { kind: "literal", value };
}

function isFolder(path: string): boolean {
  try { return localFs.stat(admitLocalRoute(path).verdict)?.isDirectory() === true; } catch { return false; }
}

/** No home, variable, provider or drive-relative spelling, whose folder the text does not give. */
function namesWrittenFolder(path: string): boolean {
  return !/^(?:~|\$|[a-z]:(?![\\/])|[^\\/]{2,}:)/iu.test(path) && isPowerShellFilesystemSyntax(path);
}

function writtenFolderWildcard(token: PsToken): string | undefined {
  const value = wildcardWordValue(token);
  return value !== undefined && namesWrittenFolder(value) && wildcardFilePattern(value) ? value : undefined;
}

// The host AST passes an unquoted wildcard word as a literal; keep the same view so both layers agree.
function wildcardWordValue(token: PsToken): string | undefined {
  if (token.kind !== "word" || token.quoted || token.nested.length > 0 || token.adjacent) return undefined;
  return wildcardText(token.raw);
}

function wildcardText(text: string): string | undefined {
  if (!/[*?[]/.test(text)) return undefined;
  return literalRuleWord(text.replace(/[*?[\]]/g, "a"), "powershell") === undefined ? undefined : text;
}

function boundTraversalValue(token: PsWord, text: string): PowerShellTraversalValue {
  if (token.nested.length > 0 || token.adjacent) return { kind: "dynamic" };
  const constant = /^\$(true|false)$/i.exec(text);
  if (constant !== null) return { kind: "literal", value: constant[1]!.toLowerCase() };
  if (token.reason !== undefined) return { kind: "dynamic" };
  const value = literalRuleWord(text, "powershell") ?? wildcardText(text);
  return value === undefined ? { kind: "dynamic" } : { kind: "literal", value };
}

function traversalArguments(tokens: readonly PsToken[]): PowerShellTraversalArgument[] {
  const result: PowerShellTraversalArgument[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const match = token.kind === "word" && !token.quoted ? PARAMETER_TOKEN.exec(normalizeDashes(token.raw)) : null;
    if (match === null) { result.push(traversalValue(token)); continue; }
    const [, name, colon, rest] = match as unknown as [string, string, string, string];
    if (colon === "") result.push({ kind: "parameter", name });
    else if (rest === "") {
      const next = tokens[++index];
      result.push({ kind: "parameter", name, argument: next?.kind === "word" ? boundTraversalValue(next, next.raw) : traversalValue(next) });
    }
    else result.push({ kind: "parameter", name, argument: boundTraversalValue(token as PsWord, rest) });
  }
  return result;
}

interface TraversalStage { name: string | undefined; args: readonly PowerShellTraversalArgument[] }

// null: an expression-mode element, which is a value; its nested bodies are walked separately.
function traversalStage(pipeline: PsPipeline, stageIndex: number): TraversalStage | null {
  const command = stageCommand(pipeline, stageIndex);
  if (command === null) return { name: undefined, args: [] };
  const { tokens } = command;
  const head = tokens[0];
  if (head?.kind === "word" && !head.quoted && (head.text === "&" || head.text === ".")) {
    const target = tokens[1] === undefined ? undefined : literalWordValue(tokens[1]);
    return { name: target === undefined ? undefined : canonicalName(target), args: traversalArguments(tokens.slice(2)) };
  }
  // A digit-led word is a number unless it names a known command (`7z`).
  if (head === undefined || head.kind === "group" || head.quoted || /^[$@[(-]/.test(head.text)
    || (/^\d/.test(head.text) && POWERSHELL_COMMAND_POLICIES[canonicalName(head.text)] === undefined)) return null;
  const literal = literalWordValue(head);
  const name = literal === undefined ? undefined : canonicalName(literal);
  if (name !== undefined && POWERSHELL_KEYWORDS.has(name)) return null;
  return { name, args: traversalArguments(tokens.slice(1)) };
}

function stageDefinitelyTraverses(stage: TraversalStage): boolean {
  return stage.name !== undefined && isDefinitePowerShellRecursion(stage.name, stage.args);
}

// Fail-closed: unknown, launcher and dynamic command names, an archiver with an unresolved mode or operand, and
// Get-ChildItem with any unresolved operand may walk.
function stageMayTraverse(stage: TraversalStage): boolean {
  if (stage.name === undefined || classifyPowerShellArchiveTraversal(stage.name, stage.args) === "undecidable") return true;
  const policy = POWERSHELL_COMMAND_POLICIES[stage.name];
  if (policy === undefined || policy.effects.includes("launcher") || stageDefinitelyTraverses(stage)) return true;
  if (mayCarryNativeRecursionSwitch(stage.name, stage.args)) return true;
  // A wildcard operand stays unresolved here, as it was before wildcards were read as literals.
  if (stage.name === "get-childitem" && stage.args.some((argument) => unresolvedOperand(argument)
    || (argument.kind === "parameter" && argument.argument !== undefined && unresolvedOperand(argument.argument)))) return true;
  return stage.args.some((argument) => argument.kind === "parameter" && isPowerShellRecursionParameter(stage.name!, argument));
}

function unresolvedOperand(argument: PowerShellTraversalArgument): boolean {
  return argument.kind === "dynamic" || (argument.kind === "literal" && /[*?[]/.test(argument.value));
}

function someTraversalStage(parsed: ParsedPowerShellCommand, predicate: (stage: TraversalStage, place: number) => boolean): boolean {
  return allPipelines(parsed)?.some((pipeline) => pipeline.stages.some((_, place) => {
    const stage = traversalStage(pipeline, place);
    return stage !== null && predicate(stage, place);
  })) === true;
}

/** Hand on or count what a listing names, and open no file. */
const KEEPS_NAMES = new Set(["get-childitem", "where-object", "foreach-object", "sort-object", "select-object", "measure-object", "group-object", "format-table", "format-list", "out-string"]);

// The same work named through .NET.
const LISTS_BY_TYPE = /\bio\.directory(?:info)?\]::(?:get|enumerate)file/iu;
// The value behind it is the name of a file that is looked for.
const LOOKS_FOR = /^-(?:fi\w*|inc\w*|[ci]?(?:eq|like|in))$/iu;
const READS_BY_TYPE = /\bio\.(?:file|streamreader)\]::(?:new|open|read)/iu;

/**
 * Whether the text opens files that only a listing names, and the names it looks for: a reader that a pipe feeds, or whose path is a value of the listing. That is a search of the
 * listed folder, like `Get-Content *`, whatever the reader is.
 */
function opensListedFiles(parsed: ParsedPowerShellCommand): readonly string[] | undefined {
  const cached = parsed.facts.get("opens-listed-files") as readonly string[] | false | undefined;
  if (cached !== undefined) return cached || undefined;
  let lists = false, opens = false;
  const names: string[] = [];
  for (const pipeline of allPipelines(parsed) ?? []) {
    for (const [place, { tokens }] of pipeline.stages.entries()) {
      const words = (stageCommand(pipeline, place)?.tokens ?? tokens).filter((token) => token.kind === "word");
      // `foreach ($file in Get-ChildItem)`
      const start = words[1]?.raw.toLowerCase() === "in" ? 2 : 0;
      const literal = words[start] === undefined ? undefined : literalWordValue(words[start]);
      const name = literal === undefined ? "" : canonicalName(literal);
      const policy = POWERSHELL_COMMAND_POLICIES[name];
      lists ||= name === "get-childitem" || name === "get-item" || words.some(({ raw }) => LISTS_BY_TYPE.test(raw));
      opens ||= words.some(({ raw }) => READS_BY_TYPE.test(raw)) || policy !== undefined && policy.native === undefined && policy.effects[0] === "read" && !KEEPS_NAMES.has(name) && name !== "get-item"
        && (place > 0 || tokens.slice(1).some((token) => token.kind === "group" || literalWordValue(token) === undefined && wildcardWordValue(token) === undefined));
      for (const [index, token] of words.entries()) {
        let before = index - 1;
        while (words[before]?.raw === ",") before -= 2;
        const value = !LOOKS_FOR.test(words[before]?.raw ?? "") ? undefined : literalWordValue(token) ?? wildcardWordValue(token);
        if (value !== undefined && /^\*?[\w.-]+$/u.test(value)) names.push(`./${value.replace("*", "x")}`, ...value.startsWith("*.") ? [`./${value.slice(1)}`] : []);
      }
    }
  }
  parsed.facts.set("opens-listed-files", lists && opens && names);
  return lists && opens ? names : undefined;
}

// The Bash check (bash-ast-validator.ts) refuses these too; the last three run a pipe's text in PowerShell's own way.
const ESCALATORS = new Set(["sudo", "su", "doas"]);
const PIPED_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "fish", "powershell", "pwsh", "invoke-expression"]);

/** Why a program is refused as in Bash: it raises rights, or it is a shell that runs what a pipe hands it. */
export function refusedPowerShellProgram(name: string, piped: boolean, args: readonly { kind: string; name?: string }[]): string | undefined {
  const program = canonicalName(name).replace(/\.exe$/u, "");
  if (ESCALATORS.has(program)) return "raising rights is not allowed";
  return piped && PIPED_SHELLS.has(program) && !args.some((argument) => argument.kind === "parameter" && /^[a-z]*c/iu.test(argument.name ?? ""))
    ? "running text from a pipe is not allowed" : undefined;
}

/** The same answer from the text alone, for the place before any card. */
export function powerShellProgramRefusal(input: PowerShellCommandInput): string | undefined {
  const parsed = asPowerShellCommand(input);
  const pipelines = parsed.syntax.pipelines ?? parsed.syntax.permissionPipelines;
  if (parsed.analysisLimited || pipelines === undefined) return undefined;
  let reason: string | undefined;
  someTraversalStage({ ...parsed, syntax: { pipelines } }, ({ name, args }, place) => {
    reason = refusedPowerShellProgram(name ?? "", place > 0, args);
    return reason !== undefined;
  });
  return reason;
}

/** Definite: some command element certainly walks a tree (the host block's rule). Unparsed input is undecided, not definite. */
export function definitelyTraversesPowerShellRecursively(input: PowerShellCommandInput): boolean {
  const parsed = asPowerShellCommand(input);
  return someTraversalStage(parsed, stageDefinitelyTraverses);
}

/** May: true unless every PowerShell command element is known not to walk a tree; unparsed input counts as walking. */
export function mayTraversePowerShellRecursively(input: PowerShellCommandInput): boolean {
  const parsed = asPowerShellCommand(input);
  return allPipelines(parsed) === undefined || someTraversalStage(parsed, stageMayTraverse);
}

export const POWERSHELL_PROVIDER_VARIABLE_REASON = "PowerShell variable-path notation ($C:x, $alias:…, $function:…) isn't supported; use Set-Content, Get-Content or the matching cmdlet instead.";

// Scope modifiers and env; workflow parses as a drive outside a workflow, so it refuses.
const ORDINARY_VARIABLE_QUALIFIERS = new Set(["env", "variable", "global", "local", "script", "private", "using"]);
// Unparsed input names a drive mutation by text alone.
const POWERSHELL_DRIVE_MUTATION = /(?<![\w-])(?:new-psdrive|remove-psdrive|ndr|rdr|mount)(?![\w-])/iu;

function providerVariableAt(source: string, index: number, mutatesDrive: boolean): string | undefined {
  let qualifier: string | undefined;
  if (source[index] === "$" && source[index + 1] === "{") {
    // A backtick inside braces escapes the next character, so ${C`:x} names drive C.
    let name = "";
    for (let at = index + 2; at < source.length && source[at] !== "}"; at += 1) {
      if (source[at] === "`") at += 1;
      name += source.charAt(at);
    }
    qualifier = /^([^:]*):/su.exec(name)?.[1];
  } else {
    qualifier = /^([\p{L}\p{Nd}_?]+):(?!:)/u.exec(source.slice(index + 1))?.[1];
  }
  if (qualifier === undefined) return undefined;
  const lower = qualifier.toLowerCase();
  if (ORDINARY_VARIABLE_QUALIFIERS.has(lower) && !(mutatesDrive && lower === "env")) return undefined;
  return source.slice(index, index + 1 + qualifier.length + 1);
}

/**
 * The first `${X:…}`, `$X:…` or `@X:…` whose qualifier X names a drive or provider. Quotes and comments are not
 * tracked: every `$` and every token-leading `@` is checked, and only an escaped `$` is skipped, so the scan finds
 * every form the parser tags and may also refuse one inside a string or comment.
 */
export function powerShellProviderVariable(source: string, parsed?: PowerShellCommandInput): string | undefined {
  const mutation = powerShellDriveMutation(parsed ?? source);
  const command = asPowerShellCommand(parsed ?? source);
  const mutatesDrive = mutation !== undefined
    || (allPipelines(command) === undefined && POWERSHELL_DRIVE_MUTATION.test(normalizeDashes(normalizedEscapes(source))));
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    // A backtick escapes the next character, so only an odd run of backticks hides a `$`.
    if (char === "`") { index += 1; continue; }
    const tokenStart = char === "$" || (char === "@" && (index === 0 || !/[\p{L}\p{Nd}_.\-@]/u.test(source.charAt(index - 1))));
    if (!tokenStart) continue;
    const found = providerVariableAt(source, index, mutatesDrive);
    if (found !== undefined) return found;
  }
  return undefined;
}

// PowerShell drops a backtick before an ordinary character; before 0, a, b, e, f, n, r, t or v it is an escape sequence.
function normalizedEscapes(text: string): string {
  return text.replace(/`([^0abefnrtv])/gu, "$1");
}

export const POWERSHELL_DRIVE_MAPPING_REASON = "Dynamic drive mapping isn't supported; use the literal path with the matching cmdlet.";
export const POWERSHELL_DRIVE_REMOVAL_REASON = "Removing a PowerShell drive can unmap a persisted network drive outside this session.";
const DRIVE_MAPPING_NAMES = new Set(["new-psdrive", "ndr", "mount"]);
const DRIVE_REMOVAL_NAMES = new Set(["remove-psdrive", "rdr"]);
export const POWERSHELL_ALIAS_DEFINITION_REASON = "Defining a PowerShell alias isn't supported; call the command by its own name.";
// An alias can rename any command, including the drive cmdlets, past every name check.
const ALIAS_DEFINITION_NAMES = new Set(["set-alias", "new-alias", "import-alias", "sal", "nal", "ipal"]);

/**
 * A command element that defines an alias, maps a drive or removes one, in any case, module qualification, escaped
 * spelling or literal `&`/`.` call. Unparsed or analysis-limited input is left to the analysis-limit floor.
 */
export function powerShellDriveMutation(input: PowerShellCommandInput): "alias" | "map" | "remove" | undefined {
  const parsed = asPowerShellCommand(input);
  const rank = { alias: 3, map: 2, remove: 1 } as const;
  let found: "alias" | "map" | "remove" | undefined;
  const note = (kind: "alias" | "map" | "remove") => { if (found === undefined || rank[kind] > rank[found]) found = kind; };
  someTraversalStage(parsed, (stage) => {
    const name = stage.name;
    if (name === undefined) return false;
    if (ALIAS_DEFINITION_NAMES.has(name)) note("alias");
    else if (DRIVE_MAPPING_NAMES.has(name)) note("map");
    else if (DRIVE_REMOVAL_NAMES.has(name)) note("remove");
    return false;
  });
  return found;
}

/** The accepted options. wget has its own: its `-d` and `-H` take no value. */
const PLAIN_OPTIONS: Readonly<Record<"curl" | "wget", Readonly<Record<"flags" | "files" | "data" | "text" | "named" | "form", readonly string[]>>>> = {
  curl: {
    flags: ["--silent", "--show-error", "--fail", "--location", "--disable", "--head", "--include", "--verbose"], files: ["-T", "--upload-file"], data: ["-d", "--data", "--data-ascii", "--data-binary", "--json"],
    text: ["-X", "--request", "-H", "--header", "--data-raw", "--form-string"], named: ["--data-urlencode"], form: ["-F", "--form"],
  },
  wget: { flags: ["-q", "--quiet"], files: ["--post-file", "--body-file"], data: [], text: ["--method", "--header", "--post-data", "--body-data"], named: [], form: [] },
};

/** A plain send names its file plainly: no option, no folder, no data stream, and no name that Windows opens as another one. */
function isPlainFileName(path: string): boolean {
  return path !== "" && path !== "." && !path.startsWith("-") && !/[^\\/. ][. ]+(?:[\\/]|$)|[\\/]$|(?<!^[A-Za-z]):/u.test(path);
}

export interface PlainTransfer {
  /** "send": it sends a file that it names. "fetch": it only gets what an address holds. */
  readonly does: "send" | "fetch";
  readonly address: string;
  /** wget writes the answer to a file whose name the address chooses, unless its output is `-`. */
  readonly savesAnswer: boolean;
}

/** Without a backslash: curl and the check of the address read a different host from `https://a\@b`. */
const PLAIN_ADDRESS = /^https?:\/\/[^\\]*$/iu;
/** What curl prints about a request: its own values and plain text. `%output{FILE}` and `@FILE` are out. */
const PRINTED_FACTS = /^(?:%\{[a-z_]+\}|\\n|[\w .:,/=-])*$/u;
/** How long and how often curl tries. wget has other meanings for some of these. */
const CURL_NUMBERS: ReadonlySet<string> = new Set(["-m", "--max-time", "--connect-timeout", "--retry"]);

/** One curl or wget in the short form below. Every option that is not in these lists is out. */
function plainTransferIn(argv: readonly string[], piped: boolean): PlainTransfer | undefined {
  const name = argv[0]?.replace(/\.exe$/u, "");
  if (name !== "curl" && name !== "wget") return undefined;
  const options = PLAIN_OPTIONS[name];
  let sends = false, changes = false, address: string | undefined, savesAnswer = name === "wget";
  const file = (path: string): boolean => {
    sends = true;
    return path === "-" ? piped && name === "curl" : isPlainFileName(path);
  };
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (options.flags.includes(word) || name === "curl" && /^-[sSfLqIiv]+$/u.test(word)) continue;
    if (name === "wget" && word === "--spider") {
      savesAnswer = false;
      continue;
    }
    if (name === "curl" && CURL_NUMBERS.has(word)) {
      index += 1;
      if (!/^\d+(?:\.\d+)?$/u.test(argv[index] ?? "")) return undefined;
      continue;
    }
    const printed = name === "wget" ? /^(?:-q?O|--output-document=?)(-?)$/u.exec(word) : null;
    if (printed) {
      if (printed[1] === "") index += 1;
      if ((printed[1] || argv[index]) !== "-") return undefined;
      savesAnswer = false;
      continue;
    }
    // Only as a Bash word: to a Windows program in a PowerShell line this is an ordinary path.
    if (argv[0] === "curl" && /^(?:-[sSfLqIiv]*o|--output)$/u.test(word)) {
      index += 1;
      if (argv[index] !== "/dev/null") return undefined;
      continue;
    }
    if (name === "curl" && (word === "-w" || word === "--write-out")) {
      index += 1;
      if (!PRINTED_FACTS.test(argv[index] ?? "@")) return undefined;
      continue;
    }
    if (PLAIN_ADDRESS.test(word)) {
      if (address !== undefined) return undefined;
      address = word;
      continue;
    }
    const equals = name === "wget" && word.startsWith("--") ? word.indexOf("=") : -1;
    const option = equals < 0 ? word : word.slice(0, equals), value = equals < 0 ? argv[index + 1] : word.slice(equals + 1);
    if (equals < 0) index += 1;
    if (value === undefined) return undefined;
    changes ||= !["-H", "--header"].includes(option) && !(["-X", "--request", "--method"].includes(option) && /^(?:GET|HEAD)$/u.test(value));
    if (options.files.includes(option)) { if (!file(value)) return undefined; }
    else if (options.data.includes(option)) { if (value.startsWith("@") && !file(value.slice(1))) return undefined; }
    else if (options.named.includes(option)) {
      const named = /^[^=@]*@(.*)$/su.exec(value)?.[1];
      if (named !== undefined && !file(named)) return undefined;
    } else if (options.form.includes(option)) {
      const field = /^[\w.-]+=([@<]?)([^;,"]*)$/u.exec(value);
      if (!field || field[1] !== "" && !file(field[2] ?? "")) return undefined;
    } else if (!options.text.includes(option) || value.startsWith("@")) return undefined;
  }
  return address === undefined || !sends && changes ? undefined : { does: sends ? "send" : "fetch", address, savesAnswer };
}

/** The same for a web cmdlet, with its parameters written in full. */
function plainWebCmdlet(argv: readonly string[], piped: boolean): PlainTransfer | undefined {
  let sends = piped, changes = false, address: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index] ?? "", parameter = word.toLowerCase();
    if (parameter === "-usebasicparsing") continue;
    const value = word.startsWith("-") ? argv[index + 1] : word;
    if (word.startsWith("-")) index += 1;
    if (value === undefined || word.startsWith("-") && !["-uri", "-method", "-infile", "-contenttype"].includes(parameter)) return undefined;
    if (parameter === "-uri" || !word.startsWith("-")) {
      if (address !== undefined || !PLAIN_ADDRESS.test(value)) return undefined;
      address = value;
    } else if (parameter === "-method") changes ||= !/^(?:get|head)$/iu.test(value);
    else if (parameter === "-infile") {
      if (piped || !isPlainFileName(value)) return undefined;
      sends = true;
    }
  }
  return address === undefined || !sends && changes ? undefined : { does: sends ? "send" : "fetch", address, savesAnswer: false };
}

/** What a Bash line does that is one curl or wget, alone or behind `cat FILE |`, or with `< FILE`, or a fetch behind `cd FOLDER &&`.
 * It does not follow a line: with any other command, a variable, a substitution or a pattern there is no answer. */
export function onePlainTransfer(program: ShellStatement): PlainTransfer | undefined {
  const word = ({ parts, source }: ShellWord): string | undefined => parts.every((part) => part.kind === "literal") && !/[[\]{}~$`\\]|\.\./u.test(source.raw.replace(/%\{[a-z_]+\}|(?<!\\)\\n/gu, ""))
    ? parts.map((part) => part.kind === "literal" ? part.value : "").join("") : undefined;
  const line = program.kind === "sequence" && program.statements.length === 1 ? program.statements[0] : program;
  if (line?.kind === "and") {
    const { left } = line, [cd, folder] = left.kind === "command" ? left.words.map(word) : [];
    if (left.kind !== "command" || left.words.length !== 2 || left.assignments.length + left.redirects.length > 0 || cd !== "cd" || !isPlainFileName(folder ?? "")) return undefined;
    // A file to send would be looked up in the folder the line began in.
    const behind = onePlainTransfer(line.right);
    return behind?.does === "fetch" ? behind : undefined;
  }
  const stages = line?.kind === "pipeline" ? line.statements : [line];
  const commands = stages.flatMap((stage) => stage?.kind === "command" && stage.assignments.length === 0 && stage.testForm === undefined ? [stage] : []);
  const sender = commands.at(-1);
  if (sender === undefined || commands.length !== stages.length || commands.length > 2) return undefined;
  const argvs = commands.map(({ words }) => words.map(word));
  if (argvs.some((argv) => argv.includes(undefined))) return undefined;
  const redirects = sender.redirects.filter(({ effect, target, descriptorTarget }) => effect !== "write" || descriptorTarget !== "1" && descriptorTarget !== "2" && (target === undefined || word(target) !== "/dev/null"));
  const [input] = redirects, source = argvs.length === 2 ? argvs[0] : undefined;
  if (source && (source.length !== 2 || source[0] !== "cat" || !isPlainFileName(source[1] ?? "") || commands[0]?.redirects.length !== 0)) return undefined;
  if (input && (source || redirects.length > 1 || input.effect !== "read" || input.descriptor || input.data || input.fileDescriptor || input.target === undefined || !isPlainFileName(word(input.target) ?? ""))) return undefined;
  const sent = argvs.at(-1)?.flatMap((value) => value ?? []) ?? [];
  // A time limit or a priority changes nothing of what is sent; `env` can name a proxy.
  const behind = sent[0] === "env" ? undefined : behindPlainRunner(sent);
  return plainTransferIn(sent.slice(behind?.start ?? 0), source !== undefined || input !== undefined);
}

/** The same for a PowerShell line, with `Get-Content FILE |` as the one pipe. */
function onePlainPowerShellTransfer(text: string, stages: readonly { readonly argv: readonly (string | undefined)[] }[]): PlainTransfer | undefined {
  const shown = text.trim().replace(/(['"])https?:\/\/[^'"$`{}[\]\\]*\1/iu, "https://address");
  if (/[;&\r\n$`*?[\]{}()~,>]|\.\./u.test(shown) || shown.split("|").length !== stages.length || stages.length > 2) return undefined;
  const argvs = stages.map(({ argv }) => argv.flatMap((value) => value ?? []));
  if (argvs.some((argv, index) => argv.length !== stages[index]?.argv.length)) return undefined;
  const source = argvs.length === 2 ? argvs[0] : undefined, sender = argvs.at(-1) ?? [];
  if (source && (source.length !== 2 || source[0]?.toLowerCase() !== "get-content" || !isPlainFileName(source[1] ?? ""))) return undefined;
  const name = sender[0]?.toLowerCase() ?? "";
  return ["invoke-webrequest", "invoke-restmethod", "iwr", "irm"].includes(name) ? plainWebCmdlet(sender, source !== undefined)
    : name.endsWith(".exe") ? plainTransferIn([name, ...sender.slice(1)], source !== undefined) : undefined;
}
