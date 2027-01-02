/** How long what was prepared on a parser's answer may wait for that parser's end before it is too old to be used. */
export const PARSER_END_WAIT_MS = 2_000;

/** The parser whose answer a launch was prepared on did not end cleanly, or not in time. Nothing was started. */
export class ParserEndUnprovenError extends Error {
  constructor() {
    super("The parser of this command has not ended cleanly");
    this.name = "ParserEndUnprovenError";
  }
}

/** Resolves when `clean` says so within the wait, and rejects with ParserEndUnprovenError otherwise. Every caller gets the same outcome. */
export function parserCleanEnd(clean: Promise<boolean>): () => Promise<void> {
  const proof = new Promise<void>((resolve, reject) => {
    const unproven = (): void => { reject(new ParserEndUnprovenError()); };
    const timer = setTimeout(unproven, PARSER_END_WAIT_MS);
    void clean.then((isClean) => { if (isClean) resolve(); else unproven(); }, unproven).finally(() => { clearTimeout(timer); });
  });
  // The launch may still be preparing when this is decided.
  proof.catch(() => undefined);
  return () => proof;
}
