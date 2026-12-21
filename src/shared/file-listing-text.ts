/**
 * The model-facing text form of list_files and glob_files results.
 *
 * A result is one header line, then one line per entry. Fields are tab-separated. Entry paths are
 * relative to the header's root, with `/` separators.
 *
 * - list_files header: `root[\ttruncated][\tskippedUnreadable=<json>]`. Entry: `relativePath\tsize` for a
 *   file, `relativePath/` for a directory, `relativePath\tsymlink` or `relativePath\tother`. With mtime
 *   requested, every entry gains a final mtime field (ISO-8601 UTC) and a directory shows `-` for size.
 * - glob_files header: `root\tpattern[\ttruncated][\tscan notice][\tlaterUnreadableDirectories=<json>][\tskippedUnreadable=<json>]`.
 *   Entry: `relativePath`.
 *   A partial local walk reports its scope even when the unreadable count is zero.
 *
 * A path or pattern that contains a tab, a line break or another control character (C0, DEL, C1, U+2028,
 * U+2029), that starts with a double quote, or that starts or ends with whitespace, is written as a JSON
 * string with those characters escaped, so a file name can never forge another entry or field.
 */

type ListedEntryType = "file" | "directory" | "symlink" | "other";

interface ListingEntry {
  readonly relativePath: string;
  readonly type: ListedEntryType;
  readonly size?: number;
  readonly mtimeMs?: number;
}

interface SkippedUnreadableSummary {
  readonly count: number;
  readonly paths: readonly string[];
  readonly scope?: "scanned portion only";
}

/** Characters that would split or forge a line or field, or hide at an edge: C0, DEL, C1 and the two Unicode line separators. */
function isUnsafeCharacter(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function needsQuoting(value: string): boolean {
  if (value.startsWith('"') || value !== value.trim()) return true;
  for (let index = 0; index < value.length; index += 1) {
    if (isUnsafeCharacter(value.charCodeAt(index))) return true;
  }
  return false;
}

/** JSON.stringify leaves C1 and U+2028/U+2029 raw, so escape them in names and path summaries too. */
function listingJson(value: string | SkippedUnreadableSummary): string {
  let quoted = "";
  for (const character of JSON.stringify(value)) {
    const code = character.charCodeAt(0);
    quoted += code >= 0x7f && isUnsafeCharacter(code) ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }
  return quoted;
}

function listingField(value: string): string {
  return needsQuoting(value) ? listingJson(value) : value;
}

function readField(field: string): string {
  if (!field.startsWith('"')) return field;
  const parsed: unknown = JSON.parse(field);
  if (typeof parsed !== "string") throw new Error("Listing field is not a string");
  return parsed;
}

export interface LaterUnreadableDirectories {
  count: number;
  paths: string[];
  /** Present only if the entry budget prevented the directory walk from finishing. */
  entryCap?: number;
}

function headerFlags(truncated: boolean, skipped: SkippedUnreadableSummary | undefined, later?: LaterUnreadableDirectories): string {
  const report = skipped && (skipped.count > 0 || skipped.scope !== undefined);
  let flags = truncated ? "\ttruncated" : "";
  if (later) {
    flags += "\tPage stopped early.";
    if (later.entryCap) flags += ` Directory scan stopped at the ${later.entryCap}-entry cap.`;
    flags += `\tlaterUnreadableDirectories=${listingJson({ count: later.count, paths: later.paths })}`;
  } else if (truncated && skipped?.scope) {
    flags += "\tFile scan stopped early at the scan cap.";
  }
  return report ? `${flags}\tskippedUnreadable=${JSON.stringify(skipped)}` : flags;
}

function mtimeField(mtimeMs: number | undefined): string {
  return mtimeMs === undefined ? "-" : new Date(Math.trunc(mtimeMs / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

export function renderListFilesText(input: {
  root: string;
  entries: readonly ListingEntry[];
  truncated: boolean;
  skippedUnreadable?: SkippedUnreadableSummary;
  includeMtime: boolean;
}): string {
  const lines = [`${listingField(input.root)}${headerFlags(input.truncated, input.skippedUnreadable)}`];
  for (const entry of input.entries) {
    const path = listingField(entry.type === "directory" ? `${entry.relativePath}/` : entry.relativePath);
    const second = entry.type === "file" ? String(entry.size ?? "-")
      : entry.type === "directory" ? (input.includeMtime ? "-" : undefined)
      : entry.type;
    const fields = [path, ...(second === undefined ? [] : [second]), ...(input.includeMtime ? [mtimeField(entry.mtimeMs)] : [])];
    lines.push(fields.join("\t"));
  }
  return lines.join("\n");
}

export function renderGlobFilesText(input: {
  root: string;
  pattern: string;
  relativePaths: readonly string[];
  truncated: boolean;
  skippedUnreadable?: SkippedUnreadableSummary;
  laterUnreadableDirectories?: LaterUnreadableDirectories;
}): string {
  return [
    `${listingField(input.root)}\t${listingField(input.pattern)}${headerFlags(input.truncated, input.skippedUnreadable, input.laterUnreadableDirectories)}`,
    ...input.relativePaths.map(listingField),
  ].join("\n");
}

/** Join a header root and an entry's relative path in the root's own separator style. */
function joinListingPath(root: string, relativePath: string): string {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/u.test(root) && !root.startsWith("/");
  const separator = windows ? "\\" : "/";
  const relative = windows ? relativePath.replace(/\//gu, "\\") : relativePath;
  return root.endsWith("/") || root.endsWith("\\") ? `${root}${relative}` : `${root}${separator}${relative}`;
}

function tryReadField(field: string): string | undefined {
  try {
    return readField(field);
  } catch {
    // A display surface may hold a result cut mid-line; that line names no path.
    return undefined;
  }
}

/** The absolute file paths a glob_files text result names, for display; undefined when the header is not that form. */
export function parseGlobFilesText(text: string): string[] | undefined {
  const [header, ...lines] = text.split("\n");
  const fields = header.split("\t");
  if (fields.length < 2) return undefined;
  const root = tryReadField(fields[0]);
  if (root === undefined) return undefined;
  return lines.flatMap((line) => {
    const relativePath = line.length > 0 ? tryReadField(line) : undefined;
    return relativePath === undefined ? [] : [joinListingPath(root, relativePath)];
  });
}
