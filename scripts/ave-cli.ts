// The `ave` command line: parsing, output and exit codes live in src/cli/commands.ts; transport in http-client.ts;
// `ave mcp` in mcp-server.ts.
import { runCli } from "../src/cli/commands.js";
import { createHttpAppCommandApi, readLocalApiConnection } from "../src/cli/http-client.js";
import { parseMcpArgs, serveAppMcp } from "../src/cli/mcp-server.js";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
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

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
