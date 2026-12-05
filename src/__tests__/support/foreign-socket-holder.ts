import { spawn } from "node:child_process";
import { once } from "node:events";

// Runs in its own process with the filesystem and a socket alone. No Ave module is loaded there, and nothing in the
// test process learns of the directory from it, so a test that launches afterwards measures what its own process does
// about a socket it never placed.
const HOLDER = `
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
const directory = process.argv[1];
try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
const run = fs.mkdtempSync(path.join(directory, "h-"));
const server = net.createServer(connection => connection.end("foreign-socket"));
server.listen(path.join(run, "proxy.sock"), () => {
  fs.writeFileSync(path.join(run, "sibling"), "foreign-sibling");
  process.stdout.write(run + "\\n");
});
process.stdin.on("end", () => server.close(() => { fs.rmSync(run, { recursive: true, force: true }); process.exit(0); }));
process.stdin.resume();
`;

export interface ForeignSocketHolder {
  /** A bound, listening socket; a connection reads `foreign-socket`. */
  readonly socketPath: string;
  /** A regular file beside it, holding `foreign-sibling`. */
  readonly siblingPath: string;
  /** Closes the socket and removes the holder's own folder. The directory it was placed in stays. */
  stop(): Promise<void>;
}

/** A separate process of this account that places a listening socket and a file in `directory`, creating it 0700 when absent. */
export async function startForeignSocketHolder(directory: string): Promise<ForeignSocketHolder> {
  const child = spawn(process.execPath, ["-e", HOLDER, directory], { stdio: ["pipe", "pipe", "pipe"] });
  const stderr: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const run = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) resolve(out.trimEnd());
    });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`foreign socket holder exited ${code}: ${Buffer.concat(stderr).toString()}`)));
  });
  return {
    socketPath: `${run}/proxy.sock`,
    siblingPath: `${run}/sibling`,
    async stop() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await once(child, "exit");
    },
  };
}
