import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";

/** What a backup, a virus scan or a settings change does to a file without changing it. */
export const movedStamps: ReadonlyArray<readonly [string, (path: string) => void]> = [
  // On Windows this sets and clears the read-only attribute.
  ["its mode changed and back", (path) => {
    const { mode } = statSync(path);
    chmodSync(path, 0o400);
    chmodSync(path, mode);
  }],
  ["only its modification time changed", (path) => utimesSync(path, new Date(1_000), new Date(1_000))],
  ...(process.platform === "darwin" ? [["an attribute added", (path: string) => {
    execFileSync("/usr/bin/xattr", ["-w", "test.ave.scanned", "1", path]);
  }] as const] : []),
];

/** What makes it another file, or a file with another content. */
export const otherFiles: ReadonlyArray<readonly [string, (path: string) => void]> = [
  ["another file with the same bytes in its place", (path) => {
    writeFileSync(`${path}.other`, readFileSync(path), { mode: 0o600 });
    renameSync(`${path}.other`, path);
  }],
  ["other bytes of the same length", (path) => {
    const bytes = readFileSync(path);
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 2) ^ 1, bytes.length - 2);
    const later = new Date(statSync(path).mtimeMs + 1_000);
    writeFileSync(path, bytes);
    // A write right after a read can fall into the same tick of the clock and leave every stamp as it was.
    utimesSync(path, later, later);
  }],
];
