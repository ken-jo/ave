/** What the actions of one `find` reach, read from its tests: a path passes ("yes"), passes as one of its kind (`-type`), could pass (an age, a size), or does not. */
const ANSWERS = ["no", "maybe", "kind", "yes"] as const;
type Answer = (typeof ANSWERS)[number];
type Reached = Map<number, Answer>;
/** `so`: the answer of the tests in front of this one. */
type Test = (path: string, so: Answer, reached: Reached) => Answer;

const both = (left: Answer, right: Answer): Answer => ANSWERS[Math.min(ANSWERS.indexOf(left), ANSWERS.indexOf(right))] ?? "no";
const either = (left: Answer, right: Answer): Answer => ANSWERS[Math.max(ANSWERS.indexOf(left), ANSWERS.indexOf(right))] ?? "no";
const not = (answer: Answer): Answer => answer === "yes" ? "no" : answer === "no" ? "yes" : answer;

const PATH_TESTS = new Set(["-path", "-ipath", "-wholename", "-iwholename"]);
const NAME_TESTS = new Set(["-name", "-iname", ...PATH_TESTS]);
const ALWAYS_TRUE = new Set(["-true", "-prune", "-ls", "-depth", "-xdev", "-mount", "-noleaf", "-maxdepth", "-mindepth"]);

export interface FindReach {
  readonly roots: readonly string[];
  /** The text of every test of a name or a path. */
  readonly names: readonly string[];
  /** Whether the tests let this action run for the path, as `find` prints it, with a `/` behind a folder. Actions count from 0, each `-delete` and `-exec` one. */
  answer(action: number, path: string): Answer;
  /** The actions that are a `-delete`, those that start a command, and those that print; a `find` without an action prints at its end. */
  readonly deletions: readonly number[];
  readonly starts: readonly number[];
  readonly prints: readonly number[];
}

/** `find` matches the pattern against the whole name; its `*` also finds a leading dot and, in a path, the separators. */
function patternTest(pattern: string, ignoresCase: boolean): (text: string) => Answer {
  // What the shell fills in can be any pattern.
  if (/[$`]/u.test(pattern)) return () => "maybe";
  let source = "", roughly = false;
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at] ?? "";
    const group = char === "[" ? /^\[[!^]?\]?[^\]]*\]/u.exec(pattern.slice(at))?.[0] : undefined;
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else if (group !== undefined) { source += "."; roughly = true; at += group.length - 1; }
    else source += (char === "\\" && at + 1 < pattern.length ? pattern[++at] ?? "" : char).replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  }
  const exact = new RegExp(`^${source}$`, ignoresCase ? "siu" : "su"), loose = new RegExp(`^${source}$`, "siu");
  // A file system can ignore the case where the test does not.
  return (text) => !loose.test(text) ? "no" : exact.test(text) && !roughly ? "yes" : "maybe";
}

/** Reads the words behind `find`. Undefined when a word is not understood, or links are followed: nothing is known then. */
export function readFindReach(args: readonly string[], operands: (primary: string) => number | undefined): FindReach | undefined {
  let at = 0;
  while (/^(?:-[HP]|-O[0-3]|--)$/u.test(args[at] ?? "")) at += 1;
  const roots: string[] = [];
  while (at < args.length && !/^(?:-.*|!|\\?[()]|,)$/su.test(args[at] ?? "")) roots.push(args[at++] ?? "");
  const names: string[] = [], deletions: number[] = [], starts: number[] = [], prints: number[] = [];
  let actions = 0, failed = false;
  const word = (): string | undefined => args[at]?.replace(/^\\(?=[()!]$)/u, "");

  const primary = (): Test => {
    const name = word();
    at += 1;
    if (name === undefined) return failing();
    if (name === "!" || name === "-not") {
      const inner = primary();
      return (path, so, reached) => not(inner(path, so, reached));
    }
    if (name === "(") {
      const inner = list();
      if (word() !== ")") return failing();
      at += 1;
      return inner;
    }
    if (name === "-delete" || /^-(?:exec|ok)(?:dir)?$/u.test(name)) {
      const action = actions++;
      if (name === "-delete") deletions.push(action);
      else {
        starts.push(action);
        const end = args.findIndex((arg, index) => index > at && (/^\\?;$/u.test(arg) || arg === "+" && args[index - 1] === "{}"));
        if (end < 0) return failing();
        at = end + 1;
      }
      return (_path, so, reached) => { reached.set(action, either(reached.get(action) ?? "no", so)); return "maybe"; };
    }
    if (name === "-print" || name === "-print0") {
      const action = actions++;
      prints.push(action);
      return (_path, so, reached) => { reached.set(action, either(reached.get(action) ?? "no", so)); return "yes"; };
    }
    if (name === "-follow" || name === "-files0-from") return failing();
    const count = /^-newer[acmB][acmBt]$/u.test(name) ? 1 : operands(name);
    if (count === undefined || at + count > args.length || /^(?:-a|-and|-o|-or|,|\))$/u.test(name)) return failing();
    const value = args[at] ?? "";
    at += count;
    if (name === "-false") return () => "no";
    if (name === "-type" || name === "-xtype") return (path) => value === "f" && path.endsWith("/") ? "no" : "kind";
    if (!NAME_TESTS.has(name)) return ALWAYS_TRUE.has(name) ? () => "yes" : () => "maybe";
    names.push(value);
    const matches = patternTest(value, name.startsWith("-i"));
    return (path) => matches(PATH_TESTS.has(name) ? path.replace(/\/$/u, "") : path.replace(/\/$/u, "").replace(/^.*\//su, ""));
  };
  const failing = (): Test => { failed = true; at = args.length; return () => "maybe"; };
  const conjunction = (): Test => {
    let left = primary();
    while (at < args.length && !["-o", "-or", ",", ")"].includes(word() ?? "")) {
      if (["-a", "-and"].includes(word() ?? "")) at += 1;
      const first = left, next = primary();
      left = (path, so, reached) => {
        const answer = first(path, so, reached);
        return answer === "no" ? "no" : both(answer, next(path, both(so, answer), reached));
      };
    }
    return left;
  };
  const alternatives = (): Test => {
    let left = conjunction();
    while (["-o", "-or"].includes(word() ?? "")) {
      at += 1;
      const first = left, next = conjunction();
      left = (path, so, reached) => {
        const answer = first(path, so, reached);
        return answer === "yes" ? "yes" : either(answer, next(path, both(so, not(answer)), reached));
      };
    }
    return left;
  };
  const list = (): Test => {
    let left = alternatives();
    while (word() === ",") {
      at += 1;
      const first = left, next = alternatives();
      left = (path, so, reached) => { first(path, so, reached); return next(path, so, reached); };
    }
    return left;
  };

  // `-path P -prune -o` in front: `find` does not enter P. Any other use of `-prune` is read as a word that changes nothing.
  const pruned: ((path: string) => Answer)[] = [];
  for (let from = at; /^-(?:name|path)$/u.test(args[from] ?? "") && args[from + 2] === "-prune" && /^-or?$/u.test(args[from + 3] ?? ""); from += 4) {
    const matches = patternTest(args[from + 1] ?? "", false), ofName = args[from] === "-name";
    pruned.push((path) => matches(ofName ? path.replace(/^.*\//su, "") : path));
  }
  const expression = at < args.length ? list() : (): Answer => "yes";
  if (failed || at < args.length) return undefined;
  const atEnd = actions === 0 ? actions++ : undefined;
  if (atEnd !== undefined) prints.push(atEnd);
  const reachedBy = new Map<string, Reached>();
  return {
    roots: roots.length > 0 ? roots : ["."], names, deletions, starts, prints,
    answer(action, path) {
      const known = reachedBy.get(path), reached: Reached = known ?? new Map();
      if (known === undefined) {
        // With `-delete` or `-depth` the folders come last, so there nothing is left out.
        const folders = deletions.length > 0 || args.includes("-depth") ? [] : path.replace(/\/$/u, "").split("/").map((_, index, parts) => parts.slice(0, index).join("/")).slice(1);
        const passes = folders.some((folder) => pruned.some((matches) => matches(folder) === "yes")) ? "no" : expression(path, "yes", reached);
        if (atEnd !== undefined) reached.set(atEnd, passes);
        reachedBy.set(path, reached);
      }
      return reached.get(action) ?? "no";
    },
  };
}
