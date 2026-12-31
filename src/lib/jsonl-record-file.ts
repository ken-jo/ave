/** Split LF lines and drop trailing CR, preserving all other bytes. */
export function parseJsonlLines(raw: string): string[] {
  const lines: string[] = [];
  for (let line of raw.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim().length === 0) continue;
    lines.push(line);
  }
  return lines;
}

export function parseJsonlRecords<T>(raw: string, options: {
  accept: (parsed: unknown) => parsed is T;
  onMalformedLine: (line: string) => void;
}): T[] {
  const records: T[] = [];
  for (const line of parseJsonlLines(raw)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      options.onMalformedLine(line);
      continue;
    }
    if (options.accept(parsed)) records.push(parsed);
  }
  return records;
}

export function serializeJsonlRecords(records: readonly unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
}
