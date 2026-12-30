import { win32 } from "node:path";
import { admitLocalPath, localFs, withLiveLookups } from "../shared/local-path-io.js";
import { holdWindowsPin, type HeldWindowsMetadata, type WindowsHandleMetadata } from "../shared/verified-file-identity.js";
import { admitWindowsReparse, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";

type Component = WindowsPathFacts["ancestors"][number];

function matches(live: WindowsHandleMetadata | undefined, part: Component): boolean {
  return !!live && live.attributes === part.attributes && live.volumeSerial === part.volumeSerial
    && live.fileId === part.fileId && live.changeTime === part.changeTime;
}

/** An asynchronous inventory is only a set of expectations. Hold all verified names
 * together through the last comparison, including the parents of absent leaves. */
export function verifyBootPins(paths: readonly string[], observed: ReadonlyMap<string, WindowsPathFacts>): Map<string, WindowsPathFacts> {
  const verified = new Map<string, WindowsPathFacts>();
  const held = new Map<string, { handle: HeldWindowsMetadata; expected: Component; admitted: boolean }>();
  const missing = new Set<string>();
  const absent = (path: string) => withLiveLookups(() => localFs.lstat(admitLocalPath(path)) === undefined);
  try {
    for (const path of new Set(paths)) {
      const row = observed.get(path);
      if (!row || admitWindowsReparse(row) !== true) continue;
      const root = win32.parse(path).root;
      const names = path.slice(root.length).split(/[\\/]+/).filter(Boolean);
      if (!/^[a-z]:\\$/iu.test(root) || names.length !== row.ancestors.length) continue;
      let current = root;
      const valid = [...row.ancestors, row].every((part, index) => {
        if (index) {
          const name = names[index - 1];
          if (!name || name === "." || name === "..") return false;
          current = win32.join(current, name);
        }
        if (part.exists === false) {
          if (index === 0 || !absent(current)) return false;
          missing.add(current);
          return true;
        }
        if (!part.exists || part.fileSystemName !== "NTFS" || !part.canonical
          || stripExtendedPathPrefix(part.canonical) !== current || !part.changeTime || BigInt(part.changeTime) === 0n) return false;
        const previous = held.get(current);
        if (previous) {
          const { expected } = previous;
          return previous.admitted && expected.attributes === part.attributes && expected.volumeSerial === part.volumeSerial
            && expected.fileId === part.fileId && expected.changeTime === part.changeTime;
        }
        const handle = holdWindowsPin(current, part.directory);
        if (!handle) return false;
        const entry = { handle, expected: part, admitted: false };
        held.set(current, entry);
        entry.admitted = matches(handle.read(true), part);
        return entry.admitted;
      });
      if (valid) verified.set(path, row);
    }
    for (const path of missing) if (!absent(path)) verified.clear();
    for (const { handle, expected, admitted } of held.values()) if (admitted && !matches(handle.read(true), expected)) verified.clear();
  } finally {
    for (const { handle } of [...held.values()].reverse()) {
      try { if (!handle.close()) verified.clear(); }
      catch { verified.clear(); }
    }
  }
  return verified;
}
