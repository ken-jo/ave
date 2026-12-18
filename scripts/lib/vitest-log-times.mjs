import { stripVTControlCharacters } from "node:util";

export function* vitestLogResults(log) {
  const pattern = /(?:^|Z )[ \t]*([\u2713\u2193])[ \t]+(?:\S+[ \t]+)?((?:src|test)\/\S+\.(?:test|spec)\.tsx?)[ \t]+\((\d+) tests?(?: \| (\d+) skipped)?\)([^\r\n]*)$/gm;
  for (const [, mark, file, tests, skipped, suffix] of stripVTControlCharacters(log).matchAll(pattern)) {
    const duration = suffix.trim().match(/^(\d+)[ \t]*ms$/)?.[1];
    const ms = mark === "\u2193" && tests === skipped && suffix.trim() === "" ? null : Number(duration);
    yield { file, ms };
  }
}
