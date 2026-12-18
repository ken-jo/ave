import { stripVTControlCharacters } from "node:util";

export function vitestLogTimes(log) {
  const files = new Map();
  for (const match of stripVTControlCharacters(log).matchAll(/\u2713\s+(?:\S+\s+)?((?:src|test)\/\S+\.(?:test|spec)\.tsx?)\s+\(\d+ tests?[^)\r\n]*\)\s+(\d+)\s?ms/g)) {
    const [, file, ms] = match;
    files.set(file, Math.max(files.get(file) ?? 0, Number(ms)));
  }
  return files;
}
