import { execFile } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

/** Throws when `root` or anything under it is a symbolic link or junction (lstat reports both as links). */
export function assertNoSeededLinks(root: string): void {
  const pending = [root];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) throw new Error(`The seeded home contains a link or junction: ${path}`);
    if (entry.isDirectory()) for (const name of readdirSync(path)) pending.push(join(path, name));
  }
}

/**
 * An elevated Windows token (hosted runners) makes BUILTIN\Administrators the owner of what the seeded fixture creates,
 * and Ave repairs only a home its own account owns, as a home Ave creates is. An elevated run hands the seeded tree to the
 * current account; an unelevated run already owns it. A link in the tree is refused rather than followed.
 */
export async function ownSeededHomeOnWindows(home: string): Promise<void> {
  if (process.platform !== "win32") return;
  // System32 by absolute path: a Git for Windows PATH carries its own whoami.
  const system32 = resolve(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const run = (file: string, args: string[]) => new Promise<string>((done, fail) => {
    execFile(resolve(system32, file), args, { windowsHide: true }, (error, stdout) => error ? fail(error) : done(stdout));
  });
  // High (or System) mandatory level: the token that creates objects owned by Administrators.
  if (!/"S-1-16-(?:12288|16384)"/u.test(await run("whoami.exe", ["/groups", "/fo", "csv", "/nh"]))) return;
  const sid = (await run("whoami.exe", ["/user", "/fo", "csv", "/nh"])).trim().split(",")
    .map(field => field.trim().replace(/^"|"$/g, "")).find(field => /^S-1-5-21-\d+-\d+-\d+-\d+$/.test(field));
  if (!sid) throw new Error("The seeded home needs the current account SID");
  assertNoSeededLinks(home);
  // `/L` acts on a link itself, never its target, should one appear after the scan.
  await run("icacls.exe", [home, "/setowner", `*${sid}`, "/T", "/L", "/Q"]);
}
