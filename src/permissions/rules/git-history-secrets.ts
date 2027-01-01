import { isAbsolute, resolve } from "node:path";
import { createPermissionPathEvidence } from "../sensitive-paths.js";
import { stripGlobalOptions } from "./shell-prefix-policy.js";

/** Whether a command prints a secret file of an earlier state of the repository, which it names as `HEAD:path`. */
export function readsSecretOfHistory(commands: readonly (readonly string[])[], cwd: string): boolean {
  const evidenceFor = createPermissionPathEvidence(cwd);
  return commands.some((argv) => {
    const [program, verb, ...rest] = stripGlobalOptions(argv) as readonly string[];
    return program === "git" && ["show", "cat-file", "diff"].includes(verb ?? "") && rest.some((word) => {
      const named = /^[^-:][^:]*:(?:\.\/)?(.+)$/su.exec(word)?.[1];
      if (named === undefined) return false;
      const path = isAbsolute(named) ? named : resolve(cwd, named);
      return evidenceFor({ lexical: path, canonical: path, effect: "read" }).secret !== null;
    });
  });
}
