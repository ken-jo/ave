import { win32 as winPath } from "node:path";

export function foldPath(path: string): string {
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
