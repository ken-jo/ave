/**
 * cli/commands.ts — the `ave <domain> <verb>` command line, derived from the app command table.
 *
 * The CLI holds no app command list of its own: every command, argument and help line comes from `APP_COMMANDS`, so the
 * CLI, the SDK, the skill docs and `ave mcp` cannot drift. `guide` and `skills` print those docs from Ave's resources
 * without a running app. The host decides everything; the CLI parses words into the row's declared arguments, sends the
 * request, and turns the answer into output and an exit code:
 *
 *   0  the command ran
 *   1  the host refused or failed it (unknown command, app-only, a card that was not approved, bad arguments)
 *   2  usage error on this side (no such domain/verb, missing or malformed argument)
 *   3  Ave is not reachable (server off, not running, or the secret was rejected)
 *   4  no answer: gave up waiting (`--timeout`), or the answer was not one Ave sends
 */
import type { AppCommandApi, AppCommandResult } from "../api/app-command-runner.js";
import { APP_COMMANDS, LOCAL_API_SETTING, type AppCommandArg, type AppCommandCaller, type AppCommandSpec } from "../contract/app-commands.js";
import { APP_API_DOC_NAMES, type AppApiDocRead, appApiDocsRoot, listAppApiDocs, readAppApiDoc } from "./app-api-docs.js";

export const CLI_EXIT_OK = 0;
export const CLI_EXIT_REFUSED = 1;
export const CLI_EXIT_USAGE = 2;
export const CLI_EXIT_UNREACHABLE = 3;
export const CLI_EXIT_NO_ANSWER = 4;

/** The longest wait a timer can hold (2^31-1 ms, about 24.8 days); a longer one would fire at once. */
const MAX_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);

/** Option names the CLI keeps for itself; no command argument may use one. */
export const CLI_GLOBAL_OPTIONS = ["json", "help", "caller-agent", "caller-title", "timeout"] as const;

/** How long the CLI waits when the row names no wait of its own. */
const DEFAULT_TIMEOUT_SECONDS = 60;

/** The table widened to its row type, so every row is read through the same shape. */
const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;

const TRANSPORT_UNREACHABLE = new Set(["server-unavailable", "unauthorized"]);
const NO_ANSWER = new Set(["client-timeout", "unexpected-response"]);

export type CliParse =
  | { kind: "help"; text: string }
  | { kind: "usage-error"; message: string; help: string }
  | {
      kind: "run";
      spec: AppCommandSpec;
      args: Record<string, unknown>;
      json: boolean;
      caller: AppCommandCaller;
      timeoutMs: number;
    };

export interface CliOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function cliWords(spec: AppCommandSpec): string {
  return `${spec.domain} ${spec.verb}`;
}

function argUsage(arg: AppCommandArg): string {
  const name = arg.rest ? `${arg.name}...` : arg.name;
  if (arg.positional) return arg.required ? `<${name}>` : `[${name}]`;
  if (arg.type === "boolean") return arg.required ? `--${arg.name}` : `[--${arg.name}]`;
  return arg.required ? `--${arg.name} <${arg.type}>` : `[--${arg.name} <${arg.type}>]`;
}

/** One command's usage line: `ave conversation rename <id> <title...>`. */
export function commandUsage(program: string, spec: AppCommandSpec): string {
  return [program, cliWords(spec), ...spec.args.map(argUsage)].join(" ");
}

const GLOBAL_OPTIONS = [
  "  --json             Print the whole answer as JSON on stdout (refusals too).",
  "  --caller-agent <name>  Who is asking, as your own claim, shown on approval cards (for example claude-code).",
  "  --caller-title <text>  What the request is for, as your own claim, shown on approval cards.",
  "  --timeout <sec>        Give up waiting after this many seconds, at most 2147483 (an approval card is retracted).",
];

/** The MCP server command: it serves the table's commands to an MCP client over stdio until the client disconnects. */
export const CLI_MCP_COMMAND = { words: "mcp [--read-only]", summary: "Serve these commands to an MCP client over stdio; --read-only serves the reads only." } as const;

/** Commands the CLI answers itself, from the docs shipped with Ave. */
export const CLI_DOC_COMMANDS = [
  { words: "guide [topic]", summary: "Print the app API guide, or one topic's doc." },
  { words: "skills list", summary: "List the topic docs by name and description." },
  { words: "skills show <name>", summary: "Print one topic's doc." },
] as const;

/** Help for everything, one domain, or one command. */
export function cliHelp(program: string, domain?: string, verb?: string): string {
  const spec = domain && verb ? ROWS.find((row) => row.domain === domain && row.verb === verb) : undefined;
  if (spec) {
    const lines = [`Usage: ${commandUsage(program, spec)}`, "", spec.summary];
    if (spec.class === "approval") lines.push("", "Asks for approval in Ave first; waits until the card is answered.");
    if (spec.class === "send") lines.push("", "Starts an agent turn in Ave; its tool calls ask for permission as usual. Leaving early does not stop the turn.");
    if (spec.class === "app-only") lines.push("", `Not available from outside Ave. ${spec.where ?? ""}`.trimEnd());
    if (spec.args.length > 0) {
      lines.push("", "Arguments:", ...spec.args.map((arg) => `  ${argUsage(arg).padEnd(26)} ${arg.summary}`));
    }
    lines.push("", `Prints: ${spec.output}`);
    return lines.join("\n");
  }
  const rows = ROWS.filter((row) => !domain || row.domain === domain);
  const listed = rows.length > 0 ? rows : ROWS;
  const width = Math.max(...listed.map((row) => cliWords(row).length));
  const commands = listed.map((row) => {
    const note = row.class === "approval" ? " (asks in Ave)" : row.class === "app-only" ? " (in Ave only)" : row.class === "send" ? " (starts a turn)" : "";
    return `  ${cliWords(row).padEnd(width)}  ${row.summary}${note}`;
  });
  return [
    "Control a running Ave from the command line.",
    "",
    `Usage: ${program} <domain> <verb> [arguments] [options]`,
    `       ${program} <domain> <verb> --help`,
    "",
    "Commands:",
    ...commands,
    "",
    "Docs (no running Ave needed):",
    ...CLI_DOC_COMMANDS.map((command) => `  ${program} ${command.words.padEnd(20)}  ${command.summary}`),
    "",
    "MCP server:",
    `  ${program} ${CLI_MCP_COMMAND.words.padEnd(20)}  ${CLI_MCP_COMMAND.summary}`,
    "",
    "Options:",
    ...GLOBAL_OPTIONS,
    "",
    "Exit codes: 0 ran · 1 refused by Ave · 2 usage error · 3 Ave not reachable · 4 no answer (timed out or not understood).",
    "",
    `Ave must be running with its local API on (${LOCAL_API_SETTING}).`,
  ].join("\n");
}

/** Options that are flags in some row: given without a value, they mean true. */
const FLAG_OPTIONS = new Set(ROWS.flatMap((row) => row.args.filter((arg) => arg.type === "boolean").map((arg) => arg.name)));

function coerce(arg: AppCommandArg, raw: string): { ok: true; value: unknown } | { ok: false; message: string } {
  if (arg.type === "string") return { ok: true, value: raw };
  if (arg.type === "strings") return { ok: true, value: [raw] };
  if (arg.type === "boolean") {
    if (raw === "true" || raw === "false") return { ok: true, value: raw === "true" };
    return { ok: false, message: `--${arg.name} takes no value, or true or false` };
  }
  if (arg.type === "number") {
    const value = Number(raw);
    return raw.trim() !== "" && Number.isFinite(value) ? { ok: true, value } : { ok: false, message: `${arg.name} must be a number` };
  }
  // Typing `dark` is easier than `'"dark"'`: a word that is not JSON is the string itself. The host still checks the value.
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: true, value: raw };
  }
}

/** Parse argv (without the program name) into a request for one table row. */
export function parseCliArgs(argv: readonly string[], program = "ave"): CliParse {
  const words: string[] = [];
  const named = new Map<string, string>();
  let json = false;
  let help = false;
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (afterDoubleDash || !token.startsWith("--")) {
      words.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help") {
      help = true;
      continue;
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    let value: string | undefined;
    if (eq !== -1) value = token.slice(eq + 1);
    else if (FLAG_OPTIONS.has(name)) value = "true";
    else if (i + 1 < argv.length) value = argv[++i];
    if (value === undefined) {
      return { kind: "usage-error", message: `--${name} needs a value`, help: cliHelp(program) };
    }
    named.set(name, value);
  }

  const [domain, verb, ...positionals] = words;
  if (!domain || domain === "help") return { kind: "help", text: cliHelp(program, words[1], words[2]) };
  const spec = ROWS.find((row) => row.domain === domain && row.verb === verb);
  if (help) return { kind: "help", text: cliHelp(program, domain, verb) };
  if (!spec) {
    const known = ROWS.some((row) => row.domain === domain);
    const message = !known ? `unknown command: ${domain}` : verb ? `unknown command: ${domain} ${verb}` : `${domain} needs a verb`;
    return { kind: "usage-error", message, help: cliHelp(program, known ? domain : undefined) };
  }
  const usageError = (message: string): CliParse => ({ kind: "usage-error", message, help: cliHelp(program, domain, verb) });

  const caller: AppCommandCaller = { via: "cli" };
  const agent = named.get("caller-agent");
  const title = named.get("caller-title");
  if (agent !== undefined) caller.claimedAgent = agent;
  if (title !== undefined) caller.claimedTitle = title;
  named.delete("caller-agent");
  named.delete("caller-title");

  let timeoutSeconds = spec.waitSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const timeoutRaw = named.get("timeout");
  if (timeoutRaw !== undefined) {
    const parsed = Number(timeoutRaw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_SECONDS) {
      return usageError(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_SECONDS}`);
    }
    timeoutSeconds = parsed;
    named.delete("timeout");
  }

  const args: Record<string, unknown> = {};
  const positionalArgs = spec.args.filter((arg) => arg.positional);
  let next = 0;
  for (const arg of positionalArgs) {
    if (arg.rest) {
      const rest = positionals.slice(next);
      next = positionals.length;
      if (rest.length > 0) args[arg.name] = arg.type === "strings" ? rest : rest.join(" ");
      continue;
    }
    if (next < positionals.length) {
      const coerced = coerce(arg, positionals[next++]);
      if (!coerced.ok) return usageError(coerced.message);
      args[arg.name] = coerced.value;
    }
  }
  if (next < positionals.length) return usageError(`unexpected argument: ${positionals[next]}`);

  for (const [name, raw] of named) {
    const arg = spec.args.find((candidate) => candidate.name === name);
    if (!arg) return usageError(`unknown option: --${name}`);
    if (name in args) return usageError(`${name} given twice`);
    const coerced = coerce(arg, raw);
    if (!coerced.ok) return usageError(coerced.message);
    args[name] = coerced.value;
  }
  // The host checks again; checking here gives exit 2 and the command's help instead of a round trip.
  const missing = spec.args.find((arg) => arg.required && !(arg.name in args));
  if (missing) return usageError(`missing argument: ${missing.name}`);

  return { kind: "run", spec, args, json, caller, timeoutMs: Math.round(timeoutSeconds * 1000) };
}

/** The line the CLI prints for a refusal; `ave mcp` returns the same text. */
export function cliRefusalText(spec: AppCommandSpec, result: Exclude<AppCommandResult<string>, { ok: true }>): string {
  return refusalText(cliWords(spec), result);
}

function refusalText(command: string, result: Exclude<AppCommandResult<string>, { ok: true }>): string {
  switch (result.error) {
    case "change-in-app":
      return `${command}: not available from outside Ave. ${result.where ?? ""}`.trimEnd();
    case "external-mutation-denied":
      // One answer for every way a card can end: which one it was stays in Ave's audit log.
      return `${command}: not approved in Ave`;
    case "invalid-args":
      return `${command}: ${result.message ?? "invalid arguments"}`;
    case "target-changed":
      return `${command}: it changed in Ave after the card was shown; nothing was done`;
    case "client-timeout":
      return `${command}: gave up waiting (--timeout); any pending approval card was withdrawn`;
    case "unexpected-response":
      return `${command}: Ave answered with something this CLI does not understand; are the CLI and Ave the same version?`;
    case "server-unavailable":
      return `Ave is not reachable. Is it running with ${LOCAL_API_SETTING} on?`;
    case "unauthorized":
      return "Ave refused the connection secret. Restart Ave and try again.";
    default:
      return `${command}: ${result.message ?? result.error}`;
  }
}

/** Turn the host's answer into output and an exit code. */
function renderCliResult(spec: AppCommandSpec, result: AppCommandResult<string>, json: boolean): CliOutput {
  const words = cliWords(spec);
  if (result.ok) {
    return { stdout: `${JSON.stringify(json ? result : result.data, null, 2)}\n`, stderr: "", exitCode: CLI_EXIT_OK };
  }
  const exitCode = TRANSPORT_UNREACHABLE.has(result.error) ? CLI_EXIT_UNREACHABLE
    : NO_ANSWER.has(result.error) ? CLI_EXIT_NO_ANSWER
    : CLI_EXIT_REFUSED;
  if (json) return { stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: "", exitCode };
  return { stdout: "", stderr: `${refusalText(words, result)}\n`, exitCode };
}

export interface CliDeps {
  /** The program name shown in help (`ave`, or the dev script). */
  program?: string;
  /** Where `guide` and `skills` read the docs; defaults to Ave's resources. */
  docsRoot?: string;
  /** Find the running Ave; null when its local API is off or Ave is not running. */
  connect(options: { timeoutMs: number }): Promise<AppCommandApi<string> | null>;
}

/** The whole CLI as a function of argv, so it is testable without a subprocess. */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<CliOutput> {
  const program = deps.program ?? "ave";
  if (argv[0] === "guide" || argv[0] === "skills") return runDocCommand(argv, program, deps.docsRoot ?? appApiDocsRoot());
  const parsed = parseCliArgs(argv, program);
  if (parsed.kind === "help") return { stdout: `${parsed.text}\n`, stderr: "", exitCode: CLI_EXIT_OK };
  if (parsed.kind === "usage-error") {
    return { stdout: "", stderr: `error: ${parsed.message}\n\n${parsed.help}\n`, exitCode: CLI_EXIT_USAGE };
  }
  const api = await deps.connect({ timeoutMs: parsed.timeoutMs });
  if (api === null) {
    return renderCliResult(parsed.spec, { ok: false, error: "server-unavailable" }, parsed.json);
  }
  const result = await api.run({ command: parsed.spec.id, args: parsed.args, origin: "cli", caller: parsed.caller });
  return renderCliResult(parsed.spec, result, parsed.json);
}

function docUsageError(program: string, message: string): CliOutput {
  const help = CLI_DOC_COMMANDS.map((command) => `  ${program} ${command.words}`).join("\n");
  return { stdout: "", stderr: `error: ${message}\n\nUsage:\n${help}\nTopics: ${APP_API_DOC_NAMES.join(", ")}\n`, exitCode: CLI_EXIT_USAGE };
}

function docOutput(program: string, read: AppApiDocRead, name: string | undefined, root: string): CliOutput {
  if (read.ok) return { stdout: read.text, stderr: "", exitCode: CLI_EXIT_OK };
  if (read.error === "unknown-name") return docUsageError(program, `unknown topic: ${name}`);
  return { stdout: "", stderr: `The app API docs are not installed at ${root}.\n`, exitCode: CLI_EXIT_REFUSED };
}

/** `guide [topic]`, `skills list` and `skills show <name>`: local files only, no connection to Ave. */
function runDocCommand(argv: readonly string[], program: string, root: string): CliOutput {
  if (argv.includes("--help")) {
    return { stdout: `${CLI_DOC_COMMANDS.map((command) => `${program} ${command.words}  ${command.summary}`).join("\n")}\n`, stderr: "", exitCode: CLI_EXIT_OK };
  }
  const option = argv.find((token) => token.startsWith("--"));
  if (option) return docUsageError(program, `unknown option: ${option}`);
  const [command, ...rest] = argv;
  if (command === "guide") {
    if (rest.length > 1) return docUsageError(program, `unexpected argument: ${rest[1]}`);
    return docOutput(program, readAppApiDoc(root, rest[0]), rest[0], root);
  }
  const [verb, ...names] = rest;
  if (verb === "list" && names.length === 0) {
    const listed = listAppApiDocs(root);
    if (!listed.ok) return docOutput(program, listed, undefined, root);
    const width = Math.max("NAME".length, ...listed.docs.map((doc) => doc.name.length));
    const lines = [`${"NAME".padEnd(width)}  DESCRIPTION`, ...listed.docs.map((doc) => `${doc.name.padEnd(width)}  ${doc.description}`)];
    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: CLI_EXIT_OK };
  }
  if (verb === "show" && names.length === 1) return docOutput(program, readAppApiDoc(root, names[0]), names[0], root);
  if (verb === "list" || verb === "show") return docUsageError(program, verb === "list" ? "skills list takes no arguments" : "skills show needs one name");
  return docUsageError(program, verb ? `unknown command: skills ${verb}` : "skills needs a verb: list or show");
}
