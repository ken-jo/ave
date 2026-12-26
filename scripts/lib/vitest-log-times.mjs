import { stripVTControlCharacters } from "node:util";

// Newer versions of gh print the escape character of a colour code as the two characters "^[".
export function* vitestLogResults(log) {
  const pattern = /(?:^|Z )[ \t]*([\u2713\u2193\u25a1\u00d7\u276f])[ \t]+(?:\S+[ \t]+)?((?:src|test)\/\S+\.(?:test|spec)\.tsx?)[ \t]+\((\d+) tests?((?: \| \d+ (?:failed|skipped|todo))*)\)([^\r\n]*)$/gm;
  for (const [, mark, file, tests, counts, suffix] of stripVTControlCharacters(log.replaceAll("^[[", "\u001b[")).matchAll(pattern)) {
    const duration = suffix.trim().match(/^(\d+)[ \t]*ms$/)?.[1];
    const skipped = Number(counts.match(/(\d+) skipped/)?.[1] ?? 0);
    const todo = Number(counts.match(/(\d+) todo/)?.[1] ?? 0);
    const didNotRun = (mark === "\u2193" || mark === "\u25a1") && Number(tests) === skipped + todo;
    const ms = didNotRun && suffix.trim() === "" ? null : Number(duration);
    yield { file, ms };
  }
}
