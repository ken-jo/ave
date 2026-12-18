// Hide incomplete markdown-link URLs while streaming to prevent bare-URL autolink flashes; final rendering uses the
// original complete text.

const DANGLING_LINK = /(\[[^\]\n]*\])\(([^)\n]*)$/;

export function clampDanglingMarkdownLink(text: string): string {
  return text.replace(DANGLING_LINK, "$1(…)");
}

/** Only detach blocks whose interpretation cannot depend on later lines or definitions. */
export function splitStreamingMarkdown(text: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  // A completed simple paragraph or an unindented fence can precede a complex tail.
  const block = /(?:[\p{L}][^\r\n[<]*(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r(?!\n)|\n)|(\x60{3,}|~{3,})[^\r\n]*(?:\r\n|\r|\n))/uy;
  while (start < text.length) {
    block.lastIndex = start;
    const match = block.exec(text);
    if (!match) break;
    const fence = match[1];
    if (fence) {
      if (fence[0] === "`" && match[0].slice(fence.length).includes("`")) break;
      const close = new RegExp(`(?<=[\\r\\n]) {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\r\\n|\\r|\\n|$)`, "g");
      close.lastIndex = block.lastIndex;
      const end = close.exec(text);
      if (!end) break;
      block.lastIndex = close.lastIndex;
    }
    blocks.push(text.slice(start, block.lastIndex));
    start = block.lastIndex;
  }
  const tail = text.slice(start);
  if (tail.trim() || blocks.length === 0) blocks.push(tail);
  return blocks;
}
