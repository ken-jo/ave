import { win32 as winPath } from "node:path";
import { indexMxcPaths } from "./mxc-path-index.js";
import { isWindowsPathAtOrUnder, type MxcFilesystemGrants } from "./mxc-windows.js";

function normalizePath(value: string): string {
  const normalized = winPath.normalize(value);
  if (!/^[a-z]:\\/i.test(normalized) || value.includes("\0")) {
    throw new Error("Container filesystem policy requires absolute drive paths");
  }
  return normalized;
}

/** Check the geometry of canonical, admitted directory roots. */
export function assertMxcFilesystemPolicy(
  grants: MxcFilesystemGrants,
  entryDirectories: readonly string[] = [],
  dataOnlyDirectory?: string,
): void {
  const roots = [...grants.readwrite, ...grants.readonly].map(normalizePath);
  const denies = grants.denied.map(normalizePath);
  if (roots.some((root) => root.toLowerCase() === winPath.parse(root).root.toLowerCase())) {
    throw new Error("Container filesystem policy refuses volume-root content grants");
  }
  const entries = entryDirectories.map(normalizePath);
  if (entries.some((entry) => !roots.some((root) => isWindowsPathAtOrUnder(entry, root)))) {
    throw new Error("Container entry directory must already be admitted");
  }
  const denied = indexMxcPaths(denies);
  if ([...roots, ...entries].some((entry) => denied(entry))) {
    throw new Error("Container admitted root or entry conflicts with a denied path");
  }
  const data = dataOnlyDirectory === undefined ? undefined : normalizePath(dataOnlyDirectory);
  const dataParent = data === undefined ? undefined : winPath.dirname(data);
  const sameData = (path: string): boolean => data !== undefined && path.toLowerCase() === data.toLowerCase();
  if (dataParent !== undefined) {
    const overlaps = (path: string): boolean => isWindowsPathAtOrUnder(path, dataParent) || isWindowsPathAtOrUnder(dataParent, path);
    if (!grants.readwrite.map(normalizePath).some(sameData)
      || grants.readonly.map(normalizePath).some(overlaps)
      || roots.some((path) => !sameData(path) && overlaps(path))
      || entries.some((path) => isWindowsPathAtOrUnder(path, dataParent))) {
      throw new Error("Container filesystem policy conflicts with marketplace data isolation");
    }
  }
}
