/** `path` within `bytes` of UTF-8: its start and its leaf end, joined by `…`. */
export function boundedPathDisplay(path: string, bytes: number): string {
  if (Buffer.byteLength(path) <= bytes) return path;
  const chars = Array.from(path);
  const take = (from: readonly string[], budget: number): string[] => {
    const kept: string[] = [];
    for (const char of from) {
      budget -= Buffer.byteLength(char);
      if (budget < 0) break;
      kept.push(char);
    }
    return kept;
  };
  const budget = bytes - Buffer.byteLength("…");
  const head = take(chars, Math.floor(budget / 3));
  const tail = take([...chars].reverse(), budget - Buffer.byteLength(head.join(""))).reverse();
  return `${head.join("")}…${tail.join("")}`;
}
