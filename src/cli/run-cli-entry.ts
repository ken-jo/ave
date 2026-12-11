// The `ave` command line: parsing, output and exit codes live in commands.ts; transport in http-client.ts; `ave mcp` in mcp-server.ts.
import { errorMessage } from "../shared/error-message.js";
import { runCli } from "./commands.js";
import { createHttpAppCommandApi, readLocalApiConnection } from "./http-client.js";
import { parseMcpArgs, serveAppMcp } from "./mcp-server.js";

/** Runs one `ave` invocation; `argv` excludes the executable and script. */
async function runCliEntry(argv: readonly string[]): Promise<number> {
  if (argv[0] === "mcp") {
    const parsed = parseMcpArgs(argv.slice(1));
    if (parsed.kind === "serve") {
      await serveAppMcp({ readOnly: parsed.readOnly });
      return 0;
    }
    if (parsed.output.stdout) process.stdout.write(parsed.output.stdout);
    if (parsed.output.stderr) process.stderr.write(parsed.output.stderr);
    return parsed.output.exitCode;
  }
  const output = await runCli(argv, {
    connect: async ({ timeoutMs }) => {
      const conn = await readLocalApiConnection();
      return conn === null ? null : createHttpAppCommandApi(conn, { timeoutMs });
    },
  });
  if (output.stdout) process.stdout.write(output.stdout);
  if (output.stderr) process.stderr.write(output.stderr);
  return output.exitCode;
}

/** Runs the invocation and leaves its result in `process.exitCode`. */
export async function runCliProcess(argv: readonly string[]): Promise<void> {
  try {
    process.exitCode = await runCliEntry(argv);
  } catch (err) {
    process.stderr.write(`error: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  }
}
