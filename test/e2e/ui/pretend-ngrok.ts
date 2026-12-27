import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A stand-in: no real ngrok may start in a test. It says that a made-up address leads to the port it was given. Not for Windows, which starts no scripts. */
export async function writePretendNgrok(bin: string, log: string): Promise<{ readonly started: () => Promise<number> }> {
  await writeFile(log, "");
  await writeFile(join(bin, "ngrok"), `#!/bin/sh
echo "$2" >> '${log}'
echo "{\\"url\\":\\"https://made-up.example\\",\\"addr\\":{\\"Host\\":\\"$2\\"}}"
exec /bin/sleep 600
`, { mode: 0o700 });
  return { started: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).length };
}
