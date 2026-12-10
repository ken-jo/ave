// Development entry for `bun run cli`; the packaged command runs src/cli/ave-cli-main.ts.
import { runCliProcess } from "../src/cli/run-cli-entry.js";

void runCliProcess(process.argv.slice(2));
