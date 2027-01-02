import { resolve } from "node:path";
import { type FolderListings, isProjectGitRead, protectedFilesFound, wildcardFilePattern } from "../../tools/shell-path-policy.js";
import { gitPathWords, isReadOnlyGitLeaf } from "../reviewer/host-risk-inspector.js";
import { createPermissionPathEvidence } from "../sensitive-paths.js";
import { stripGlobalOptions } from "./shell-prefix-policy.js";

/** The files a word of a git read may name: `HEAD:path`, `:path`, `:0:path`, a path behind magic such as `:(top)path` or `:/path`, and `-L1,5:path`. */
function filesNamedForGit(word: string): string[] {
  if (word.startsWith("-") && !word.startsWith("-L")) return [];
  const [, magic] = /^:\(([^)]*)\)/u.exec(word) ?? [];
  // A file that is left out is not read.
  if (/^:[/!^]*[!^]/u.test(word) || magic?.split(",").includes("exclude")) return [];
  const path = magic === undefined ? word : `:${word.slice(magic.length + 3)}`;
  // A revision may hold a colon itself: `HEAD^{/fix: x}:path`.
  const files = [...path.matchAll(/:/gu)].map(({ index }) => path.slice(index + 1).replace(/^\/+/u, "")).filter((file) => file !== "");
  return magic?.split(",").includes("icase") ? files.flatMap((file) => [file, file.toLowerCase()]) : files;
}

/** They show names and states, never what a file holds. */
const SHOWS_NAMES = new Set(["status", "ls-files", "ls-tree", "for-each-ref", "rev-parse", "describe"]);

/** Whether a command prints a secret file that it names in git's own way, also one of an earlier state of the repository. */
export function readsSecretOfHistory(commands: readonly (readonly string[])[], cwd: string): boolean {
  const evidenceFor = createPermissionPathEvidence(cwd);
  const listings: FolderListings = new Map();
  return commands.some((argv) => {
    const [program = "", verb = "", ...rest] = stripGlobalOptions(argv) as readonly string[];
    // With an operand the commands that only list (`branch`, `config`) are no reads.
    if (!/^(?:.*[\\/])?git(?:\.exe)?$/iu.test(program) || ![["x"], ["list", "x"]].some((operands) => isReadOnlyGitLeaf(["git", verb, ...operands]))) return false;
    const files = rest.flatMap(filesNamedForGit);
    // git expands a pattern itself, also a quoted one.
    const patterns = !SHOWS_NAMES.has(verb) || isProjectGitRead(["git", ...argv.slice(1)])
      ? [...files, ...gitPathWords(verb, rest).filter((word) => !word.startsWith(":"))].flatMap((word) => wildcardFilePattern(word) ?? []) : [];
    if (files.length + patterns.length === 0) return false;
    const folders = new Set([cwd]);
    let entered = cwd;
    for (const [index, word] of argv.slice(0, argv.length - rest.length - 1).entries()) {
      const option = argv[index - 1] ?? "";
      if (option === "-C") {
        entered = resolve(entered, word);
        folders.add(entered);
      }
      const [, tree = ["--work-tree", "--git-dir"].includes(option) ? word : undefined] = /^--(?:work-tree|git-dir)=(.+)$/su.exec(word) ?? [];
      if (tree !== undefined) folders.add(resolve(entered, tree.replace(/[\\/]?\.git[\\/]*$/u, "") || "."));
    }
    return [...folders].some((folder) => [...files, ...patterns.flatMap((pattern) => protectedFilesFound(pattern, folder, listings, false))].some((file) => {
      const path = resolve(folder, file);
      return evidenceFor({ lexical: path, canonical: path, effect: "read" }).secret !== null;
    }));
  });
}
