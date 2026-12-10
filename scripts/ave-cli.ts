// The `ave` command line: parsing, output and exit codes live in src/cli/commands.ts; transport in http-client.ts.
import { runCli } from "../src/cli/commands.js";
import { createHttpAppCommandApi, readLocalApiConnection } from "../src/cli/http-client.js";

async function main(): Promise<number> {
  const output = await runCli(process.argv.slice(2), {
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
