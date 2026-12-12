const BEGIN_MARKER = /^<!-- AVE:BEGIN MANAGED build=([A-Za-z0-9][A-Za-z0-9.+-]*) -->$/;
const END_MARKER = "<!-- AVE:END MANAGED -->";
const RESERVED_MARKER = /^\s*<!--\s*AVE:(?:BEGIN|END)\b/;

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

export function inspectAgentsMarkers(text: string): ManagedAgentsBlock | { kind: "unmarked" | "invalid" } {
  const bomEnd = text.startsWith("\ufeff") ? 1 : 0;
  const lines = text.slice(bomEnd).matchAll(/([^\n]*?)(\r?\n|$)/g);
  let opening: Pick<ManagedAgentsBlock, "build" | "start" | "bodyStart" | "newline"> | undefined;
  let block: ManagedAgentsBlock | undefined;
  for (const match of lines) {
    const [full = "", line = "", newline = ""] = match;
    if (!RESERVED_MARKER.test(line)) continue;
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
