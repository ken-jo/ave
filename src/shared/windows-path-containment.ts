import { win32 as winPath } from "node:path";

// A drive path without `/`, a second colon, an empty part, or a `.` or `..` part: normalizing returns it unchanged.
const NORMAL_DRIVE_PATH = /^[A-Za-z]:(?:\\(?!\.{1,2}(?:\\|$))[^\\/:]+)+$/u;

export function foldPath(path: string): string {
  if (NORMAL_DRIVE_PATH.test(path)) return path.toLowerCase();
  const normalized = winPath.normalize(path).replace(/[\\/]+$/, "");
  return (normalized.endsWith(":") ? `${normalized}\\` : normalized).toLowerCase();
}

// True when `child` is `parent` or lies beneath it (Windows, case-insensitive).
export function isWindowsPathAtOrUnder(child: string, parent: string): boolean {
  const c = foldPath(child);
  const p = foldPath(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith("\\") ? p : `${p}\\`);
}
