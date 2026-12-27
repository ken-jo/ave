/** Text that is only one piece over and over: this many times, and this many characters in all. */
const MIN_REPEATS = 20;
const MIN_TAIL_CHARS = 200;
const MAX_PIECE_CHARS = 200;

/**
 * An answer without the part at its end where the model only repeated itself. The repeats must be exact, so the rows of a table or a data
 * block, which differ in at least one character, stay.
 */
export function withoutRepeatedTail(text: string): string {
  const longest = Math.min(MAX_PIECE_CHARS, Math.floor(text.length / MIN_REPEATS));
  for (let piece = 1; piece <= longest; piece++) {
    let start = text.length - piece;
    while (start > 0 && text[start - 1] === text[start - 1 + piece]) start -= 1;
    const tail = text.length - start;
    if (tail >= MIN_TAIL_CHARS && tail >= piece * MIN_REPEATS) return text.slice(0, start);
  }
  return text;
}
