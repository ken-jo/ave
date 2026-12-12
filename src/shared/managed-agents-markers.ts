const BEGIN_MARKER = /^<!-- AVE:BEGIN MANAGED build=([A-Za-z0-9][A-Za-z0-9.+-]*) -->$/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^( {0,3}(?:[-+*]|[0-9]{1,9}[.)]))( +|$)/;
const END_MARKER = "<!-- AVE:END MANAGED -->";
const RESERVED_MARKER = /^<!--\s*AVE:(?:BEGIN|END)\b/;

interface ManagedAgentsBlock {
  kind: "managed";
  build: string;
  start: number;
  bodyStart: number;
  endStart: number;
  end: number;
  newline: string;
  endNewline: string;
}

function expandTabs(line: string): string {
  let added = 0;
  return line.replace(/\t/g, (_, index: number) => {
    const width = 4 - (index + added) % 4;
    added += width - 1;
    return " ".repeat(width);
  });
}

export function inspectAgentsMarkers(text: string): ManagedAgentsBlock | { kind: "unmarked" | "invalid" } {
  const bomEnd = text.startsWith("\ufeff") ? 1 : 0;
  const lines = text.slice(bomEnd).matchAll(/([^\n]*?)(\r?\n|$)/g);
  let opening: Pick<ManagedAgentsBlock, "build" | "start" | "bodyStart" | "newline"> | undefined;
  let block: ManagedAgentsBlock | undefined;
  const listIndents: number[] = [];
  let fence: string | undefined;
  for (const match of lines) {
    const [full = "", line = "", newline = ""] = match;
    const expanded = expandTabs(line);
    const indent = expanded.length - expanded.trimStart().length;
    if (!line.trim()) continue;
    while (indent < (listIndents.at(-1) ?? 0)) {
      listIndents.pop();
      fence = undefined;
    }
    let content = expanded.slice(listIndents.at(-1) ?? 0);
    if (!fence) {
      for (let item = LIST_ITEM.exec(content); item; item = LIST_ITEM.exec(content)) {
        const markerWidth = item[1]!.length;
        const padding = item[2]!.length;
        const width = markerWidth + (padding >= 1 && padding <= 4 ? padding : 1);
        listIndents.push((listIndents.at(-1) ?? 0) + width);
        content = content.slice(width);
      }
    }
    const fenceMatch = FENCE_LINE.exec(content);
    if (fence) {
      const run = fenceMatch?.[1];
      if (run && run[0] === fence[0] && run.length >= fence.length && /^[ \t]*$/.test(fenceMatch[2] ?? "")) {
        fence = undefined;
      }
      continue;
    }
    if (fenceMatch) {
      const [, run, info] = fenceMatch;
      if (run && (run[0] === "~" || !info?.includes("`"))) fence = run;
    }
    // Marker-like lines outside literal content must not extend a replacement span.
    if (content.startsWith("    ") || !RESERVED_MARKER.test(line.trimStart())) continue;
    const offset = match.index + bomEnd;
    const build = BEGIN_MARKER.exec(line)?.[1];
    if (build && !opening && !block && newline) {
      opening = { build, start: offset, bodyStart: offset + full.length, newline };
    } else if (line === END_MARKER && opening && !block) {
      block = { kind: "managed", ...opening, endStart: offset, end: offset + full.length, endNewline: newline };
    } else {
      return { kind: "invalid" };
    }
  }

  return block ?? { kind: opening ? "invalid" : "unmarked" };
}

export function stripAgentsMarkers(text: string): string {
  const block = inspectAgentsMarkers(text);
  if (block.kind !== "managed") return text;
  return text.slice(0, block.start) + text.slice(block.bodyStart, block.endStart) + text.slice(block.end);
}

export function formatManagedAgentsBlock(build: string, body: string, newline: string, endNewline: string): string {
  const start = `<!-- AVE:BEGIN MANAGED build=${build} -->`;
  const normalizedBody = body.replace(/^\ufeff/, "").replace(/\r?\n$/, "").replace(/\r?\n/g, newline);
  return [start, normalizedBody, END_MARKER].join(newline) + endNewline;
}
