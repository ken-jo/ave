// The desktop executable's entry. An `ave` command typed at the executable runs before any desktop module is evaluated: no lock, no
// ready, no window. The installed command shim runs dist/src/main/ave-cli.js as Node instead and never reaches this file.
import "./main/bare-program-lookup.js";
import { cliEntryRequested } from "./main/cli-entry.js";
import { shortenOwnChunkLookup } from "./main/own-chunk-lookup.js";
import { markPreBoot } from "./main/pre-boot-timing.js";

function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.write("", () => resolve()));
}

const cliArgs = cliEntryRequested(process.argv, { defaultApp: process.defaultApp === true });
if (cliArgs === null) {
  markPreBoot("desktop-entry");
  shortenOwnChunkLookup(new URL("./", import.meta.url).href);
  await import("./main.js");
} else {
  const { runCliProcess } = await import("./cli/run-cli-entry.js");
  await runCliProcess(cliArgs);
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  // The Electron browser process keeps running without windows; end it with the command's code.
  process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
}
