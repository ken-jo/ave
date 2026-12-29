export function formatToolPayloadValue(value: unknown): string {
  if (typeof value === "string") return formatToolPayloadString(value);

  try {
    const formatted = JSON.stringify(expandJsonStrings(value), null, 2);
    if (typeof formatted === "string") return formatted;
  } catch {
    // Fall through to the raw string representation below.
  }

  return String(value);
}

export function formatToolPayloadString(value: string): string {
  const trimmed = value.trim();
  // Most command output is plain text. Let the JSON parser handle all possible scalar and compound values.
  if (!(trimmed.startsWith("{") && trimmed.endsWith("}"))
    && !(trimmed.startsWith("[") && trimmed.endsWith("]"))
    && !(trimmed.startsWith('"') && trimmed.endsWith('"'))
    && !/^(?:true|false|null|[-\d][\d.eE+-]*)$/.test(trimmed)) return value;

  try {
    return JSON.stringify(expandJsonStrings(JSON.parse(trimmed), 0, true), null, 2);
  } catch {
    return value;
  }
}

function expandJsonStrings(value: unknown, depth = 0, parsed = false): unknown {
  if (depth > 4) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
    try {
      return expandJsonStrings(JSON.parse(trimmed), depth + 1, true);
    } catch {
      return value;
    }
  }
  // Only the tree created by our own JSON.parse can be updated in place. Caller-owned data stays untouched.
  if (parsed && value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = expandJsonStrings(record[key], depth + 1, true);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandJsonStrings(item, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expandJsonStrings(item, depth + 1)]),
    );
  }
  return value;
}

/** Count newline-delimited lines without allocating a split array. */
export function countToolPayloadLines(value: string): number {
  let count = 1;
  let index = value.indexOf("\n");
  while (index !== -1) {
    count += 1;
    index = value.indexOf("\n", index + 1);
  }
  return count;
}

/** Five wrapped rows fit at most 480 characters and four newline separators. */
export function shouldConstrainToolPayload(value: string): boolean {
  if (value.length > 5 * 96 + 4) return true;
  let lines = 0;
  let start = 0;
  while (true) {
    const end = value.indexOf("\n", start);
    const length = (end < 0 ? value.length : end) - start;
    lines += Math.max(1, Math.ceil(length / 96));
    if (lines > 5 || end < 0) return lines > 5;
    start = end + 1;
  }
}
