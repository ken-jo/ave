// Dependency-free: the desktop entry decides here, before any desktop module loads, whether this launch is an `ave` command.
import { APP_COMMAND_DOMAINS } from "../contract/app-command-domains.js";
import { execModeRequested } from "./exec-mode-request.js";

const CLI_WORDS: ReadonlySet<string> = new Set([...APP_COMMAND_DOMAINS, "guide", "skills", "mcp", "help"]);

/** The command arguments when this launch is an `ave` command, else null for the desktop app. `defaultApp` is true when a script path follows the executable. */
export function cliEntryRequested(argv: readonly string[], { defaultApp }: { defaultApp: boolean }): string[] | null {
  if (execModeRequested(argv)) return null;
  const args = argv.slice(defaultApp ? 2 : 1);
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) {
    if (args[index] === "--") {
      index += 1;
      break;
    }
    index += 1;
  }
  const word = args[index];
  return word !== undefined && CLI_WORDS.has(word) ? args.slice(index) : null;
}
