// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
import { createLogger } from "../lib/logger.js";

const log = createLogger("linux-read-deny-glob");

export enum GlobTokenKind {
  /** Characters that stand for themselves, none of them a separator. */
  Text = "text",
  /** `/` */
  Separator = "separator",
  /** `?`: one character of a name. */
  AnyChar = "anyChar",
  /** `*`: any number of characters of a name. */
  Star = "star",
  /** `**`: any number of characters, separators among them. */
  Globstar = "globstar",
  /** `**` with the `/` after it: any number of directories. */
  GlobstarSlash = "globstarSlash",
  /** `[abc]`, `[a-z]`: one character of a set. */
  Set = "set",
}
export type GlobToken =
  | {
      kind: GlobTokenKind.Text;
      text: string;
    }
  | {
      kind: GlobTokenKind.Set;
      /** What is written between the brackets. */
      members: string;
      /** `[+-9]` does: a `/` lies between the two. */
      matchesSeparator: boolean;
    }
  | {
      kind: GlobTokenKind.Separator | GlobTokenKind.AnyChar | WildcardKind;
    };
/** The kinds that match any number of characters. */
type WildcardKind = GlobTokenKind.Star | GlobTokenKind.Globstar | GlobTokenKind.GlobstarSlash;
/**
 * The ranges that `members` spells, a single character as a range of one, in
 * UTF-16 code units as a regular expression without the `u` flag reads them.
 * A `-` is a member where it is the first or the last. Undefined where they
 * spell no set: there are none, or a range runs backwards (`[user-id]`: `r-i`).
 */
function setRanges(members: string): [number, number][] | undefined {
  if (members === "") return undefined;
  const ranges: [number, number][] = [];
  for (let i = 0; i < members.length; i++) {
    const isRange = members[i + 1] === "-" && i + 2 < members.length;
    const from = members.charCodeAt(i);
    if (isRange) i += 2;
    const to = members.charCodeAt(i);
    if (to < from) return undefined;
    ranges.push([from, to]);
  }
  return ranges;
}
const SEPARATOR = "/".charCodeAt(0);
/**
 * `pattern` as its tokens, in time that grows with its length. Every string
 * is a pattern, and no character escapes another:
 *
 * - A set runs from a `[` to the first `]` after it, be that the next
 *   character. All between the two are members, a `*`, a `?`, a `/` or another
 *   `[` too, and `^` and `!` do not negate.
 * - Brackets that spell no set (see {@link setRanges}) are text, as POSIX
 *   reads a `[` that opens none, and what is between them keeps its meaning.
 *   So are a `[` that nothing closes and a `]` that nothing opens.
 * - Of a run of `*`, the last two go with a `/` that follows. Two or more of
 *   the rest are a `**`.
 */
export function parseGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let textStart = 0;
  const endText = (at: number) => {
    if (textStart < at) {
      const text = pattern.slice(textStart, at);
      tokens.push({ kind: GlobTokenKind.Text, text });
    }
  };
  /**
   * Adds a wildcard that stands right after the last token. Wildcards side by
   * side are kept to the fewest that match the same, two at most: a regular
   * expression tries every way to share a path out among them, which takes a
   * power of its length.
   */
  const addWildcard = (kind: WildcardKind) => {
    const { Star, Globstar, GlobstarSlash } = GlobTokenKind;
    const kindAt = (fromEnd: number) => tokens[tokens.length - fromEnd]?.kind;
    // A `**` matches whatever there is, with any of them after it. And
    // `**/**/` is `**/`.
    if (kindAt(1) === Globstar || kindAt(1) === kind) return;
    // So it does with any before it. `*` `**/` `*` and `**/` `*` `**/` are
    // one too: whatever there is, is directories and then a name.
    const isGlobstar = kind === Globstar || (kindAt(2) === kind && (kindAt(1) === Star || kindAt(1) === GlobstarSlash));
    if (!isGlobstar) {
      tokens.push({ kind });
      return;
    }
    while (kindAt(1) === Star || kindAt(1) === GlobstarSlash) tokens.pop();
    tokens.push({ kind: Globstar });
  };
  // Found to open no set once, for all of them: looking for a `]` from every
  // `[` anew takes the square of the length.
  let bracketsAreTextUntil = 0;
  const noSets = [];
  let i = 0;
  while (i < pattern.length) {
    switch (pattern[i]) {
      case "/":
        endText(i);
        tokens.push({ kind: GlobTokenKind.Separator });
        textStart = ++i;
        break;
      case "?":
        endText(i);
        tokens.push({ kind: GlobTokenKind.AnyChar });
        textStart = ++i;
        break;
      case "*": {
        endText(i);
        const start = i;
        while (pattern[i] === "*") i++;
        const withSeparator = i - start >= 2 && pattern[i] === "/";
        const rest = i - start - (withSeparator ? 2 : 0);
        if (rest >= 2) addWildcard(GlobTokenKind.Globstar);
        if (rest === 1) addWildcard(GlobTokenKind.Star);
        if (withSeparator) addWildcard(GlobTokenKind.GlobstarSlash);
        textStart = withSeparator ? ++i : i;
        break;
      }
      case "[": {
        if (i < bracketsAreTextUntil) {
          i++;
          break;
        }
        const close = pattern.indexOf("]", i + 1);
        if (close === -1) {
          noSets.push(pattern.slice(i));
          bracketsAreTextUntil = pattern.length;
          i++;
          break;
        }
        const members = pattern.slice(i + 1, close);
        const ranges = setRanges(members);
        if (ranges === undefined) {
          noSets.push(`[${members}]`);
          bracketsAreTextUntil = close + 1;
          i++;
          break;
        }
        endText(i);
        tokens.push({
          kind: GlobTokenKind.Set,
          members,
          matchesSeparator: ranges.some(([from, to]) => from <= SEPARATOR && SEPARATOR <= to),
        });
        textStart = i = close + 1;
        break;
      }
      default:
        i++;
    }
  }
  endText(i);
  if (noSets.length > 0) {
    log.debug(
      `[Sandbox] The brackets in ${noSets.join(", ")} spell no set of characters, so they are read as text: ${pattern}`,
    );
  }
  return tokens;
}
/** A regular expression that matches `text` and nothing else. */
function escapeRegexLiteral(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** The regular expression for what `token` matches. */
export function globTokenToRegex(token: GlobToken) {
  switch (token.kind) {
    case GlobTokenKind.Text:
      return escapeRegexLiteral(token.text);
    case GlobTokenKind.Separator:
      return "/";
    case GlobTokenKind.AnyChar:
      return "[^/]";
    case GlobTokenKind.Star:
      return "[^/]*";
    case GlobTokenKind.Globstar:
      return ".*";
    case GlobTokenKind.GlobstarSlash:
      return "(.*/)?";
    case GlobTokenKind.Set:
      // A `-` stays what it is to the set, and the rest are its members.
      return `[${token.members.replace(/[.^$+{}()|\\]/g, "\\$&")}]`;
  }
}
/**
 * Convert a glob pattern to a regular expression
 *
 * This implements gitignore-style pattern matching to match the behavior of the
 * `ignore` library used by the permission system.
 *
 * Supported patterns:
 * - * matches any characters except / (e.g., *.ts matches foo.ts but not foo/bar.ts)
 * - ** matches any characters including / (e.g., src/**\/*.ts matches all .ts files in src/)
 * - ? matches any single character except / (e.g., file?.txt matches file1.txt)
 * - [abc] matches any character in the set (e.g., file[0-9].txt matches file3.txt)
 *
 * Whatever a pattern spells, what is returned compiles, so that no entry keeps
 * a sandbox from starting (see {@link parseGlob}). Only its size can be more
 * than an engine takes.
 *
 * Shared between macOS sandbox profiles and Linux glob expansion.
 */
export function globToRegex(globPattern: string) {
  return `^${parseGlob(globPattern).map(globTokenToRegex).join("")}$`;
}

export function removeTrailingGlobSuffix(pathPattern: string) {
  const stripped = pathPattern.replace(/\/\*\*$/, "");
  return stripped || "/";
}

export function globPositions(normalizedPattern: string, flags: string) {
  const regex = new RegExp(globToRegex(normalizedPattern), flags);
  const directoryForm = removeTrailingGlobSuffix(normalizedPattern);
  const directoryRegex =
    directoryForm !== normalizedPattern ? new RegExp(globToRegex(directoryForm), flags) : undefined;
  const unsplit = {
    splits: false,
    start: [0],
    next: () => [0],
    matches: (_positions: number[], _name: string, spelled: string) => regex.test(spelled),
    matchesDirectoryForm: (_positions: number[], _name: string, spelled: string) =>
      directoryRegex?.test(spelled) === true,
  };
  type GlobState = { nextState: number | undefined } | { edges: { regex: RegExp; to: number | undefined }[] };
  const states: GlobState[] = [];
  const star = globTokenToRegex({ kind: GlobTokenKind.Star });
  /** The automaton of one pattern, as the position it starts at. */
  const build = (pieces: GlobToken[]) => {
    const sources = pieces.map(globTokenToRegex);
    const memo = new Map<string, number>();
    const globstar = (nextState: number | undefined) => states.push({ nextState }) - 1;
    /** The position of a component that starts at `pieces[i]`, after a
     *  `[^/]*` when `lead`. */
    const componentAt = (i: number, lead: boolean): number => {
      const key = `${i}${lead ? "*" : ""}`;
      const known = memo.get(key);
      if (known !== undefined) return known;
      if (!lead && pieces[i]?.kind === GlobTokenKind.GlobstarSlash) {
        const state: { nextState: number | undefined } = { nextState: undefined };
        const id = states.push(state) - 1;
        memo.set(key, id);
        state.nextState = componentAt(i + 1, false);
        return id;
      }
      if (!lead && pieces[i]?.kind === GlobTokenKind.Globstar && i === pieces.length - 1) {
        const id = globstar(undefined);
        memo.set(key, id);
        return id;
      }
      const component: { edges: { regex: RegExp; to: number | undefined }[] } = { edges: [] };
      const id = states.push(component) - 1;
      memo.set(key, id);
      const endsWith = (source: string, to: number | undefined) => {
        component.edges.push({ regex: new RegExp(`^${source}$`, flags), to });
      };
      let source = lead ? star : "";
      for (let j = i; ; j++) {
        const piece = pieces[j];
        if (piece === undefined) {
          endsWith(source, undefined);
          break;
        }
        if (piece.kind === GlobTokenKind.Separator) {
          endsWith(source, componentAt(j + 1, false));
          break;
        }
        if (piece.kind === GlobTokenKind.Globstar) {
          // Spanning separators: `X*` / `**` / `*Y`. Or not: `X*Y`.
          endsWith(source + star, globstar(componentAt(j + 1, true)));
          source += star;
        } else if (piece.kind === GlobTokenKind.GlobstarSlash) {
          // Spanning: `X*` / `**` / what follows. Or X run into it.
          endsWith(source + star, globstar(componentAt(j + 1, false)));
        } else if (piece.kind === GlobTokenKind.Set && piece.matchesSeparator) {
          endsWith(source, componentAt(j + 1, false));
          source += `(?!/)${sources[j]}`;
        } else {
          source += sources[j];
        }
      }
      return id;
    };
    return componentAt(0, false);
  };
  let starts: number[];
  let firstOfDirectoryForm: number;
  try {
    starts = [build(parseGlob(normalizedPattern))];
    firstOfDirectoryForm = states.length;
    if (directoryRegex) starts.push(build(parseGlob(directoryForm)));
  } catch {
    // More components than the build can nest.
    return unsplit;
  }
  const open = (into: Set<number>, position: number) => {
    for (let p: number | undefined = position; p !== undefined && !into.has(p); ) {
      into.add(p);
      const state: GlobState = states[p];
      p = "nextState" in state ? state.nextState : undefined;
    }
  };
  const sorted = (positions: Set<number>) => [...positions].sort((x, y) => x - y);
  const endsAt = (positions: number[], name: string, ofDirectoryForm: boolean) =>
    positions.some((p) => {
      if (p >= firstOfDirectoryForm !== ofDirectoryForm) return false;
      const state = states[p];
      return "nextState" in state
        ? state.nextState === undefined
        : state.edges.some((e) => e.to === undefined && e.regex.test(name));
    });
  const start = new Set<number>();
  for (const p of starts) open(start, p);
  return {
    splits: true,
    start: sorted(start),
    next: (positions: number[], name: string) => {
      const next = new Set<number>();
      for (const p of positions) {
        const state = states[p];
        if ("nextState" in state) open(next, p);
        else {
          for (const edge of state.edges) {
            if (edge.to !== undefined && edge.regex.test(name)) {
              open(next, edge.to);
            }
          }
        }
      }
      return sorted(next);
    },
    matches: (positions: number[], name: string, _spelled: string) => endsAt(positions, name, false),
    matchesDirectoryForm: (positions: number[], name: string, _spelled: string) => endsAt(positions, name, true),
  };
}
