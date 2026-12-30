import { foldPath, isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";

type ParentFilter = (parent: string, index: number) => boolean;

/** Index one fixed list of path spellings for this ranking or verification only. */
export function indexMxcPaths(paths: readonly string[]): (child: string, include?: ParentFilter) => boolean {
  const matches = (child: string, parent: string, index: number, include?: ParentFilter): boolean =>
    isWindowsPathAtOrUnder(child, parent) && (include === undefined || include(parent, index));
  // For short lists a linear scan costs less than building the index.
  if (paths.length <= 8) {
    return (child, include) => paths.some((parent, index) => matches(child, parent, index, include));
  }
  const byPath = new Map<string, number[]>();
  paths.forEach((path, index) => {
    const key = foldPath(path);
    const positions = byPath.get(key);
    if (positions === undefined) byPath.set(key, [index]);
    else positions.push(index);
  });
  return (child, include) => {
    const key = foldPath(child);
    const candidates: number[] = [];
    const collect = (prefix: string): void => {
      const positions = byPath.get(prefix);
      if (positions !== undefined) for (const index of positions) candidates.push(index);
    };
    collect(key);
    // A covering spelling is equal or ends at a separator, including the separator for a drive root.
    for (let i = key.indexOf("\\"); i >= 0; i = key.indexOf("\\", i + 1)) {
      collect(key.slice(0, i));
      if (i + 1 < key.length) collect(key.slice(0, i + 1));
    }
    if (candidates.length > 1) candidates.sort((a, b) => a - b);
    return candidates.some(index => matches(child, paths[index] as string, index, include));
  };
}
