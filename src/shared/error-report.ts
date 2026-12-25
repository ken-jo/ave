/**
 * The text of a problem report the person reads, edits and posts themselves on the public issue tracker.
 *
 * Errors from providers, tools and extensions can quote conversations, paths, addresses and keys. So nothing here copies error text:
 * a message becomes one of the fixed sentences below, and names, codes and stack frames pass only when they match a closed list or
 * Ave's own program files.
 */
import { TURN_FAILURE_CATEGORIES } from "./turn-failure-categories.js";

export type ErrorReportKind = "conversation" | "display" | "extension" | "crash" | "general";

/** What a surface knows about its problem. `code` is checked against a closed list for its kind; `error` never leaves the renderer. */
export interface ReportedProblem {
  readonly kind: ErrorReportKind;
  readonly code?: string;
  readonly error?: unknown;
  /** The views around a display error, innermost first, in the form of a stack. */
  readonly viewStack?: string;
  /** When it happened (epoch milliseconds); the log lines of the minute before belong to it. */
  readonly at?: number;
}

/** One log record, reduced by main to its time, level, module and a known fixed message. */
export interface ErrorReportLogLine {
  readonly time: number;
  readonly level: "warn" | "error" | "fatal";
  readonly module: string;
  readonly message?: string;
  /** Values from closed lists and numbers, such as `status 400`. */
  readonly facts?: readonly string[];
}

export interface ErrorReportContext {
  readonly version: string;
  readonly platform: string;
  readonly osVersion: string;
  readonly arch: string;
  readonly lines: readonly ErrorReportLogLine[];
}

/**
 * `previous` is the run before this one, and only when it ended in a crash. `crash-notice` is the same for the inbox
 * entry: one window at a time gets it, until `crash-notice-settled` says that the person opened or cleared the entry.
 */
export type ErrorReportScope = "current" | "previous" | "crash-notice" | "crash-notice-settled";
export type ErrorReportContextResult =
  /** Null when the previous run was asked for and did not crash. */
  | { readonly ok: true; readonly context: ErrorReportContext | null }
  | { readonly ok: false; readonly error: "unauthorized-frame" };

const KIND_TITLES: Readonly<Record<ErrorReportKind, string>> = {
  conversation: "Conversation stopped with an error",
  display: "Part of the window could not be shown",
  extension: "Extension problem",
  crash: "Ave closed unexpectedly",
  general: "Problem report",
};

/** Extension failures that come from Ave itself. The others name something the person, the extension or a policy decides. */
export const REPORTABLE_EXTENSION_CODES: ReadonlySet<string> = new Set([
  "unavailable", "invalid-request", "unauthorized-frame", "SOURCE_LOCAL_DATA_DAMAGED", "SOURCE_LIST_UNREADABLE",
  "PACKAGE_SIGN_IN_NOT_DELETED",
]);
const CONVERSATION_CODES: ReadonlySet<string> = new Set(TURN_FAILURE_CATEGORIES);

/** Conversation failures the person cannot settle with a key, a model, a wait or a shorter conversation. */
export function isReportableTurnFailure(category: string | undefined): boolean {
  return category === "provider" || category === "internal";
}

const ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError",
  "AbortError", "TimeoutError", "NotFoundError", "InvalidStateError", "DataCloneError", "QuotaExceededError", "NotAllowedError",
]);

/** Message shapes of the JavaScript engine and the view library, each with the fixed sentence the report shows instead. */
const MESSAGE_SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Cannot read propert(?:y|ies) of undefined\b/u, "Cannot read a property of undefined"],
  [/^Cannot read propert(?:y|ies) of null\b/u, "Cannot read a property of null"],
  [/^Cannot set propert(?:y|ies) of (?:undefined|null)\b/u, "Cannot set a property of undefined or null"],
  [/ is not a function$/u, "A value is not a function"],
  [/ is not iterable\b/u, "A value is not iterable"],
  [/ is not defined$/u, "A name is not defined"],
  [/^Cannot access .* before initialization$/u, "A name was used before it was set"],
  [/^Assignment to constant variable/u, "Assignment to a constant"],
  [/^Maximum call stack size exceeded/u, "Maximum call stack size exceeded"],
  [/^Invalid array length$/u, "Invalid array length"],
  [/^Invalid time value$/u, "Invalid time value"],
  [/^Converting circular structure to JSON/u, "Circular structure in JSON"],
  [/^Failed to fetch dynamically imported module/u, "A part of the app could not be loaded"],
  [/^Objects are not valid as a React child/u, "An object was used as view content"],
  [/^Too many re-renders/u, "Too many re-renders"],
  [/^Rendered (?:more|fewer) hooks than/u, "A view changed its hooks between renders"],
];
/** The production build of the view library reports only a number; its arguments are dropped. */
const VIEW_ERROR = /^Minified React error #(\d{1,4});/u;

export function describeErrorMessage(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  const view = VIEW_ERROR.exec(message);
  if (view) return `View error ${view[1]}`;
  return MESSAGE_SHAPES.find(([shape]) => shape.test(message))?.[1];
}

const MAX_FRAMES = 8;
/** Bundles of libraries, which the build puts next to Ave's own files. */
const LIBRARY_FILES: ReadonlySet<string> = new Set(["react.js", "vendor.js"]);
const FRAME = /^\s*at (?:.* \()?(\S+?):(\d{1,7}):(\d{1,7})\)?$/u;
const OWN_FILE = /^(?:[\w-]+\/){0,6}[\w.-]+\.(?:js|mjs|cjs)$/u;

/**
 * The frames of Ave's own files, relative to the folder `ownBase` the program was loaded from. Every other frame is left
 * out, and so are function names: a function stored under a computed key carries that key as its name.
 */
export function ownStackFrames(stack: unknown, ownBase: string): string[] {
  if (typeof stack !== "string" || !ownBase.endsWith("/")) return [];
  const frames: string[] = [];
  for (const line of stack.split("\n")) {
    const match = FRAME.exec(line);
    if (!match?.[1]?.startsWith(ownBase)) continue;
    const file = match[1].slice(ownBase.length);
    if (!OWN_FILE.test(file) || LIBRARY_FILES.has(file)) continue;
    frames.push(`${file}:${match[2]}:${match[3]}`);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

const OS_NAMES: Readonly<Record<string, string>> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const VERSION = /^\d[\w.+-]{0,39}$/u;
const ARCHES: ReadonlySet<string> = new Set(["x64", "arm64", "ia32"]);

function problemCode(problem: ReportedProblem): string | undefined {
  if (problem.code === undefined) return undefined;
  const known = problem.kind === "conversation" ? CONVERSATION_CODES : problem.kind === "extension" ? REPORTABLE_EXTENSION_CODES : undefined;
  return known?.has(problem.code) ? problem.code : undefined;
}

/** Only a display error carries Ave's own exception; elsewhere the exception can come from a provider, a tool or an extension. */
function errorFacts(problem: ReportedProblem, ownBase: string): { type?: string; message?: string; frames: string[] } {
  if (problem.kind !== "display" || !(problem.error instanceof Error)) return { frames: [] };
  const { name, message, stack } = problem.error;
  return {
    type: ERROR_NAMES.has(name) ? name : "Other error",
    message: describeErrorMessage(message),
    frames: [...ownStackFrames(stack, ownBase), ...ownStackFrames(problem.viewStack, ownBase)].slice(0, MAX_FRAMES),
  };
}

function clock(time: number): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? "--:--:--" : date.toISOString().slice(11, 19);
}

/** The two headings are in the person's language. The facts stay English for whoever reads the issue. */
export function composeErrorReport(problem: ReportedProblem, context: ErrorReportContext | null, words: { heading: string; facts: string }, ownBase: string): string {
  const facts: string[] = [];
  if (context) {
    if (VERSION.test(context.version)) facts.push(`Ave: ${context.version}`);
    const os = OS_NAMES[context.platform] ?? "Other";
    facts.push(`System: ${os}${VERSION.test(context.osVersion) ? ` ${context.osVersion}` : ""}${ARCHES.has(context.arch) ? ` (${context.arch})` : ""}`);
  }
  const code = problemCode(problem);
  if (problem.kind !== "general") facts.push(`Problem: ${KIND_TITLES[problem.kind]}${code ? ` [${code}]` : ""}`);
  const error = errorFacts(problem, ownBase);
  if (error.type) facts.push(`Error: ${error.type}${error.message ? `: ${error.message}` : ""}`);
  const blocks = [`### ${words.heading}\n\n\n`, `### ${words.facts}\n\n${facts.map((fact) => `- ${fact}`).join("\n")}`];
  if (error.frames.length) blocks.push(`Stack:\n${error.frames.map((frame) => `    ${frame}`).join("\n")}`);
  if (problem.kind !== "general" && context?.lines.length) {
    blocks.push(`Log (UTC):\n${context.lines.map((line) => `    ${clock(line.time)} ${line.level} ${line.module}${line.message ? `: ${line.message}` : ""}${line.facts?.length ? ` (${line.facts.join(", ")})` : ""}`).join("\n")}`);
  }
  return `${blocks.join("\n\n")}\n`;
}

const NEW_ISSUE = "https://github.com/ken-jo/ave/issues/new";
const ISSUE_FORM = "app-error-report.yml";
/** The system call that opens an address on Windows takes 2,083 characters with the final zero. */
const WINDOWS_ADDRESS_MAX = 2_081;
/** Someone who is not signed in is sent to the sign-in page with this address encoded once more. The site answers up to about 6,800 characters there. */
const SIGN_IN_ADDRESS_MAX = 6_000;

export interface IssueAddress {
  readonly url: string;
  /** False when the text is too long for an address: the form opens empty and the text has to be pasted. */
  readonly complete: boolean;
}

/** A space as one character instead of three. */
/** As `new URL` writes it, which encodes the apostrophe too: the measured address is the opened one. */
const queryValue = (value: string) => encodeURIComponent(value).replaceAll("%20", "+").replaceAll("'", "%27");

export function issueAddress(problem: ReportedProblem, text: string, platform: string): IssueAddress {
  const start = `${NEW_ISSUE}?template=${ISSUE_FORM}&title=${queryValue(`[App report] ${KIND_TITLES[problem.kind]}`)}`;
  const url = `${start}&report=${queryValue(text.replace(/\p{Surrogate}/gu, "\uFFFD"))}`;
  const fits = encodeURIComponent(url).length <= SIGN_IN_ADDRESS_MAX && (platform !== "win32" || url.length <= WINDOWS_ADDRESS_MAX);
  return fits ? { url, complete: true } : { url: start, complete: false };
}
