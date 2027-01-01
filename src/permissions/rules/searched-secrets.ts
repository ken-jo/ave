import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createPermissionPathEvidence, type PermissionPathEvidence } from "../sensitive-paths.js";
import type { CommandLineText } from "./project-work.js";
import { stripGlobalOptions } from "./shell-prefix-policy.js";

/** A larger tree counts as holding a secret file: nobody looked at all of it. */
const MAX_SEARCHED_ENTRIES = 20_000;
/** Installed packages and git's own store hold no secret file of the person. */
const SKIPPED_FOLDERS = new Set([".git", "node_modules"]);

interface Search {
  /** The words that name what is searched. */
  operands: readonly string[];
  /** Reads a pipe where nothing is named, as ripgrep does; grep searches the folder. */
  readsPipe: boolean;
  /** The search leaves out hidden names and what the ignore files name, as ripgrep does by itself. */
  skipsHidden: boolean;
  skipsIgnored: boolean;
  /** Only files with such a name are read. */
  only: readonly RegExp[];
  except: readonly RegExp[];
}

/** A glob on a file name; undefined where it names more than that. */
function nameGlob(glob: string): RegExp | undefined {
  if (!/^[\w.*?{},@+ -]+$/u.test(glob) || (glob.match(/\{/gu)?.length ?? 0) > 1) return undefined;
  const body = glob.replace(/[.+]/gu, "\\$&").replace(/\*+/gu, ".*").replace(/\?/gu, ".").replace(/\{([^{}]*)\}/u, (_, names: string) => `(?:${names.replaceAll(",", "|")})`);
  return /[{}]/u.test(body) ? undefined : new RegExp(`^${body}$`, "iu");
}

/** The values of the long or short option, written `--x=v`, `--x v`, `-gv` or `-g v`. */
function valuesOf(args: readonly string[], names: readonly string[]): string[] {
  return args.flatMap((word, at) => names.flatMap((name) => {
    if (word === name) return args[at + 1] === undefined ? [] : [args[at + 1] ?? ""];
    const own = name.startsWith("--") ? `${name}=` : name;
    return word.startsWith(own) ? [word.slice(own.length)] : [];
  }));
}

/** The letters of bundled short options up to the first that takes a value. */
function letters(args: readonly string[], withValue: string): string {
  return args.filter((word) => /^-[^-]/u.test(word)).map((word) => {
    const own = [...word.slice(1)], end = own.findIndex((letter) => withValue.includes(letter));
    return (end < 0 ? own : own.slice(0, end + 1)).join("");
  }).join("");
}

const LONG_WITH_VALUE = /^--(?:file|regexp|exclude-from|ignore-file|i?glob|include|exclude|exclude-dir|type|type-not|max-count|max-depth|threads|(?:after-|before-)?context|directories|sort)$/u;

/** The words that are neither an option, the value of one, nor the pattern. */
function operandsOf(args: readonly string[], withValue: string): string[] {
  const end = args.indexOf("--"), options = end < 0 ? args : args.slice(0, end);
  const takesNext = (word = ""): boolean => LONG_WITH_VALUE.test(word) || /^-[^-]/u.test(word) && [...word].findIndex((letter, at) => at > 0 && withValue.includes(letter)) === word.length - 1;
  const plain = [...options.filter((word, at) => !/^-./u.test(word) && !takesNext(options[at - 1])), ...end < 0 ? [] : args.slice(end + 1)];
  const patternGiven = /[ef]/u.test(letters(options, withValue)) || options.some((word) => /^--(?:regexp|file|files)(?:=|$)/u.test(word));
  return patternGiven ? plain : plain.slice(1);
}

/** A command that reads every file of a folder it is given, or undefined. */
function searchOf([name = "", ...args]: readonly string[]): Search | undefined {
  const end = args.indexOf("--"), options = end < 0 ? args : args.slice(0, end);
  const globs = (names: readonly string[]) => valuesOf(options, names).map(nameGlob);
  const known = (found: readonly (RegExp | undefined)[]) => found.every((glob) => glob !== undefined) ? found as RegExp[] : [];
  const some = (found: readonly (RegExp | undefined)[]) => found.filter((glob): glob is RegExp => glob !== undefined);
  const program = basename(name).replace(/\.exe$/iu, "");
  if (["grep", "egrep", "fgrep", "ggrep", "rgrep", "zgrep"].includes(program)) {
    const recursive = program === "rgrep" || /[rR]/u.test(letters(options, "efmABCDd")) || valuesOf(options, ["--directories", "-d"]).includes("recurse")
      || options.some((word) => /^--(?:recursive|dereference-recursive)$/u.test(word));
    return recursive ? { operands: operandsOf(args, "efmABCDd"), readsPipe: false, skipsHidden: false, skipsIgnored: false, only: known(globs(["--include"])), except: some(globs(["--exclude"])) } : undefined;
  }
  const [, verb, ...rest] = program === "git" ? stripGlobalOptions([name, ...args]) as readonly string[] : [];
  if (verb === "grep") return { operands: operandsOf(rest, "efmABC"), readsPipe: false, skipsHidden: false, skipsIgnored: !options.includes("--no-index"), only: [], except: [] };
  if (!["rg", "ag", "ack"].includes(program)) return undefined;
  if (options.some((word) => ["--version", "--help", "-V"].includes(word))) return undefined;
  const short = letters(options, "ABCEMTdefgjmrt"), unrestricted = (short.match(/u/gu)?.length ?? 0) + options.filter((word) => word === "--unrestricted").length;
  const given = valuesOf(options, ["--glob", "--iglob", "-g"]);
  return {
    operands: operandsOf(args, "ABCEMTdefgjmrt"),
    readsPipe: true,
    skipsHidden: !(short.includes(".") || unrestricted > 1 || options.includes("--hidden")),
    skipsIgnored: !(unrestricted > 0 || options.some((word) => word.startsWith("--no-ignore"))),
    only: known(given.filter((glob) => !glob.startsWith("!")).map(nameGlob)),
    except: some(given.filter((glob) => glob.startsWith("!")).map((glob) => nameGlob(glob.slice(1)))),
  };
}

interface Ignored { here: readonly RegExp[]; below: readonly RegExp[] }

/** Plain names of the ignore files of one folder; a negated line makes them say nothing, so those files count as read. */
function ignoredNames(folder: string, files: readonly string[]): Ignored {
  const here: RegExp[] = [], below: RegExp[] = [];
  for (const file of files) {
    let lines: string[];
    try { lines = readFileSync(join(folder, file), "utf8").split(/\r?\n/u).map((line) => line.trim()); } catch { continue; }
    if (lines.some((line) => line.startsWith("!"))) return { here: [], below: [] };
    for (const line of lines) {
      const name = line === "" || line.startsWith("#") ? undefined : nameGlob(line.replace(/^\//u, "").replace(/\/$/u, ""));
      if (name) (line.startsWith("/") ? here : below).push(name);
    }
  }
  return { here, below };
}

function holdsSecret(root: string, search: Search, secret: (path: string) => boolean, budget: { left: number }): boolean {
  const folders: { path: string; ignored: readonly RegExp[] }[] = [{ path: root, ignored: [] }];
  for (const folder of folders) {
    let entries: Dirent[];
    try { entries = readdirSync(folder.path, { withFileTypes: true }); } catch { continue; }
    const own = search.skipsIgnored ? ignoredNames(folder.path, entries.map((entry) => entry.name).filter((name) => [".gitignore", ".ignore", ".rgignore"].includes(name))) : { here: [], below: [] };
    const ignored = [...folder.ignored, ...own.below];
    for (const entry of entries) {
      budget.left -= 1;
      if (budget.left < 0) return true;
      // A positive glob names a file that is read, hidden or not; no such folder is entered.
      const named = search.only.length > 0;
      if (!(named && !entry.isDirectory()) && (search.skipsHidden && entry.name.startsWith(".") || [...ignored, ...own.here].some((name) => name.test(entry.name)))) continue;
      const path = join(folder.path, entry.name);
      if (entry.isDirectory()) { if (!SKIPPED_FOLDERS.has(entry.name)) folders.push({ path, ignored }); }
      else if ((!named || search.only.some((name) => name.test(entry.name))) && !search.except.some((name) => name.test(entry.name)) && secret(path)) return true;
    }
  }
  return false;
}

function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * Whether a command of the line reads a secret file that it does not name: one below a folder it searches, or one of an earlier state of the repository.
 * `read` holds the paths that the line is known to read, each resolved in the folder its command runs in.
 */
export function readsUnnamedSecret({ commands, piped }: Pick<CommandLineText, "commands" | "piped">, cwd: string, read: readonly Pick<PermissionPathEvidence, "lexical" | "runtimePath">[]): { named: boolean; searched: boolean } {
  const evidenceFor = createPermissionPathEvidence(cwd);
  const secret = (path: string): boolean => evidenceFor({ lexical: path, canonical: path, effect: "read" }).secret !== null;
  const budget = { left: MAX_SEARCHED_ENTRIES };
  let named = false, searched = false;
  for (const argv of commands) {
    const [program, verb, ...rest] = stripGlobalOptions(argv) as readonly string[];
    if (program === "git" && ["show", "cat-file", "diff"].includes(verb ?? "")) {
      named ||= rest.some((word) => { const path = /^[^-:][^:]*:(?:\.\/)?(.+)$/su.exec(word)?.[1]; return path !== undefined && secret(isAbsolute(path) ? path : resolve(cwd, path)); });
    }
    const search = searched ? undefined : searchOf(argv);
    if (!search) continue;
    if (search.operands.length === 0 && search.readsPipe && piped.has(argv)) continue;
    const paths = read.map((path) => path.runtimePath ?? path.lexical), folders = paths.filter(isFolder);
    const places = search.operands.map((word) => {
      const text = word.replace(/[\\/]+$/u, "");
      return text === "." || text === ".." ? folders : text === "" ? [] : paths.filter((path) => path === text || basename(path) === basename(text));
    });
    // Where a word is not known, any folder of the line may be meant.
    const roots = places.length > 0 && places.every((found) => found.length > 0) ? places.flat().filter(isFolder) : folders.length > 0 ? folders : [cwd];
    for (const root of new Set(roots)) searched ||= holdsSecret(root, search, secret, budget);
  }
  return { named, searched };
}
