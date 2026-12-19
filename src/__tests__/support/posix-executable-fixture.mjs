import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// Windows cannot store POSIX execute bits on the files in cross-platform package fixtures.
export function representPosixExecutables(files, lookup) {
  if (process.platform !== "win32") return () => {};
  const stat = fs[lookup];
  fs[lookup] = (file, options) => {
    const entry = stat(file, options);
    if (files.includes(String(file)) && entry?.isFile() && typeof entry.mode === "number") entry.mode |= 0o111;
    return entry;
  };
  syncBuiltinESMExports();
  return () => {
    fs[lookup] = stat;
    syncBuiltinESMExports();
  };
}
