// The app API guide and skill docs, generated from the app command table so they cannot drift from what the API does.
import {
  CLI_EXIT_NO_ANSWER,
  CLI_EXIT_OK,
  CLI_EXIT_REFUSED,
  CLI_EXIT_UNREACHABLE,
  CLI_EXIT_USAGE,
  commandUsage,
} from "../../src/cli/commands.js";
import {
  APP_API_DOC_TOPICS,
  APP_COMMAND_CHANGE_IN_APP,
  APP_COMMAND_INVALID_ARGS,
  APP_COMMAND_UNKNOWN,
  APP_COMMANDS,
  APP_SETTING_KEYS,
  LOCAL_API_SETTING,
  type AppApiDocTopic,
  type AppCommandArg,
  type AppCommandSpec,
} from "../../src/contract/app-commands.js";

export const APP_API_DOCS_LABEL = "[app-api-docs]";
export const APP_API_DOCS_DIR = "resources/app-api";

export interface GeneratedDoc {
  /** Repo-relative, with forward slashes. */
  readonly path: string;
  readonly text: string;
}

const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;

export const CLASS_LABELS: Readonly<Record<AppCommandSpec["class"], string>> = {
  read: "read-only",
  write: "writes",
  send: "sends a message",
  approval: "asks the user in Ave (card)",
  "app-only": "not available",
};

export const PREFER_READS =
  "Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.";

const NOT_AVAILABLE_HEADING = "## Not available through the API — ask the user to do it in Ave";

function topicRows(topic: AppApiDocTopic): readonly AppCommandSpec[] {
  return ROWS.filter((spec) => topic.domains.includes(spec.domain));
}

function argLine(arg: AppCommandArg): string {
  const name = arg.positional ? `<${arg.name}${arg.rest ? "..." : ""}>` : arg.type === "boolean" ? `--${arg.name}` : `--${arg.name} <${arg.type}>`;
  return `- \`${name}\`${arg.required ? "" : " (optional)"}: ${arg.summary}`;
}

function commandSection(spec: AppCommandSpec): string[] {
  const lines = [`## \`${commandUsage("ave", spec)}\``, "", `**${CLASS_LABELS[spec.class]}** · \`${spec.id}\``, "", spec.summary];
  if (spec.doc) lines.push("", spec.doc);
  lines.push("", spec.args.length > 0 ? "Arguments:" : "Arguments: none.");
  if (spec.args.length > 0) lines.push("", ...spec.args.map(argLine));
  lines.push("", `\`data\`: ${spec.output}`);
  if (spec.example) lines.push("", "Example `data`:", "", "```json", JSON.stringify(JSON.parse(spec.example), null, 2), "```");
  return lines;
}

function settingsKeysSection(): string[] {
  const rows = APP_SETTING_KEYS.map((entry) => {
    const change = !entry.valid ? "no" : entry.condition ? "only when allowed" : "yes";
    const note = [entry.summary, entry.condition?.summary, !entry.valid || entry.condition ? entry.where : undefined]
      .filter((part) => part !== undefined).join(" ");
    return `| \`${entry.key}\` | ${change} | ${entry.values} | ${note} |`;
  });
  return [
    "## Settings keys",
    "",
    "Only these keys can be read. Every other setting stays in Ave's Settings.",
    "",
    "| Key | Can change | Values | Notes |",
    "|---|---|---|---|",
    ...rows,
  ];
}

function callerLines(): string[] {
  return [
    "## Say who is asking",
    "",
    "Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.",
  ];
}

function skillDoc(topic: AppApiDocTopic): GeneratedDoc {
  const rows = topicRows(topic);
  const runnable = rows.filter((spec) => spec.class !== "app-only");
  const appOnly = rows.filter((spec) => spec.class === "app-only");
  const lines = [
    "---",
    `name: ${topic.name}`,
    `description: ${topic.description}`,
    "---",
    "",
    `# Ave app API: ${topic.title}`,
    "",
    PREFER_READS,
    "",
    "## Quick reference",
    "",
  ];
  if (runnable.length > 0) {
    lines.push("```", ...runnable.map((spec) => commandUsage("ave", spec)), "```");
  } else {
    lines.push("Nothing here runs through the API in this version; the section below says where each change is made in Ave.");
  }
  for (const spec of runnable) lines.push("", ...commandSection(spec));
  if (topic.name === "settings") lines.push("", ...settingsKeysSection());
  if (appOnly.length > 0) {
    lines.push("", NOT_AVAILABLE_HEADING, "", ...appOnly.map((spec) => `- \`${spec.id}\`: ${spec.where ?? "Do it in Ave."}`));
  }
  if (runnable.some((spec) => spec.class !== "read")) lines.push("", ...callerLines());
  return { path: `${APP_API_DOCS_DIR}/skills/${topic.name}.md`, text: `${lines.join("\n")}\n` };
}

function guideDoc(): GeneratedDoc {
  const classes = (["read", "write", "send", "approval", "app-only"] as const).map((kind) => {
    const meaning = {
      read: "Changes nothing; runs at once.",
      write: "A small change the user can undo in Ave (a title, a pin, a label); runs at once.",
      send: "Sends a message that starts an agent turn in Ave; that turn's tool calls ask for permission as usual.",
      approval: "A risky change. Ave shows the user a card and the command waits for their answer; a denied or expired card does nothing.",
      "app-only": "Refused with `change-in-app` and the place in Ave where the user does it.",
    }[kind];
    return `| ${CLASS_LABELS[kind]} | ${meaning} |`;
  });
  const lines = [
    "# Ave app API",
    "",
    "The app API lets an agent or script on this computer read and change Ave's own state: conversations, projects, a few settings, the permission mode, extensions and usage. Every command is a row of one table; anything not in it is refused.",
    "",
    PREFER_READS,
    "",
    "## Connect",
    "",
    `- Ave must be running with ${LOCAL_API_SETTING} turned on. The API is off until the user turns it on.`,
    `- The \`ave\` command finds the running Ave by itself. If Ave is not reachable it exits with ${CLI_EXIT_UNREACHABLE}: ask the user to start Ave and turn the server on.`,
    "- `ave <domain> <verb> --help` shows one command; `ave guide <topic>` prints a topic's doc; `ave skills list` lists the topics.",
    "",
    "## What a command does",
    "",
    "| Label | Meaning |",
    "|---|---|",
    ...classes,
    "",
    ...callerLines(),
    "",
    "## Output",
    "",
    "- Success prints `data` as JSON. With `--json` the whole answer is printed: `{\"ok\":true,\"data\":...}` or `{\"ok\":false,\"error\":\"<code>\"}`.",
    "- Without `--json`, a refusal prints one line on stderr.",
    "- `--timeout <seconds>` stops waiting; an approval card still open is withdrawn.",
    "",
    "## Exit codes",
    "",
    "| Code | Meaning |",
    "|---|---|",
    `| ${CLI_EXIT_OK} | The command ran. |`,
    `| ${CLI_EXIT_REFUSED} | Ave refused or failed it. |`,
    `| ${CLI_EXIT_USAGE} | Usage error: no such command, or a missing or malformed argument. |`,
    `| ${CLI_EXIT_UNREACHABLE} | Ave is not reachable. |`,
    `| ${CLI_EXIT_NO_ANSWER} | No answer: gave up waiting, or the answer was not one Ave sends. |`,
    "",
    "## Error codes",
    "",
    "| Code | Meaning |",
    "|---|---|",
    `| \`${APP_COMMAND_CHANGE_IN_APP}\` | Not available through the API; the answer says where in Ave the user does it. |`,
    "| `external-mutation-denied` | The user did not approve the card, or it expired. Nothing was changed. |",
    "| `target-changed` | What the card named changed in Ave before the answer; nothing was changed. |",
    `| \`${APP_COMMAND_INVALID_ARGS}\` | The arguments do not match the command. |`,
    `| \`${APP_COMMAND_UNKNOWN}\` | Not a command of this API. |`,
    "| `not-found` | No conversation, project or extension with that id. |",
    "| `unavailable` | This Ave cannot run the command now, for example a settings change while Ave runs without its window. |",
    "",
    "## MCP server",
    "",
    "- `ave mcp` serves the same commands to an MCP client over stdio: add a stdio server whose command is `ave` with the argument `mcp`. `ave mcp --read-only` serves the reads only.",
    "- Each command is a tool named `<domain>_<verb>`, for example `conversation_list`, with the command's arguments plus `claimedAgent` and `claimedTitle`. Commands Ave keeps in the app have no tool.",
    "- A refusal is a tool error with the line the CLI prints and the answer with its error code.",
    "- This guide and each topic are resources: `ave://guide` and `ave://skills/<topic>`.",
    "- A call that waits on an approval card can outlast a client's usual 60-second request timeout. Give `ave mcp` a longer timeout, or send a progress token and reset the timeout on progress: the server reports progress every 10 seconds while it waits. Cancelling the call, or closing the client, withdraws the card.",
    "",
    "## Topics",
    "",
    "| Topic | When to read it |",
    "|---|---|",
    ...APP_API_DOC_TOPICS.map((topic) => `| \`${topic.name}\` | ${topic.description} |`),
    "",
    "Run `ave guide <topic>` or `ave skills show <topic>` for one of them.",
  ];
  return { path: `${APP_API_DOCS_DIR}/guide.md`, text: `${lines.join("\n")}\n` };
}

/** Every generated file, in a stable order. */
export function generateAppApiDocs(): readonly GeneratedDoc[] {
  return [guideDoc(), ...APP_API_DOC_TOPICS.map(skillDoc)];
}
