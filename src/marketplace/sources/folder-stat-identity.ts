import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import type { FolderRoot } from "../net/source-input.js";
import type { FolderIdentity } from "./folder-fs.js";

/** Bind the full identities from guarded capture to the identities reported by filesystem stats. */
export function windowsFolderStatIdentities(root: FolderRoot): FolderIdentity[] {
  const [facts] = pinWindowsPaths([root.path]);
  const expected = [...root.ancestors, root];
  if (!facts || admitWindowsReparse(facts) !== true || facts.ancestors.length + 1 !== expected.length) {
    throw new Error("Captured folder ancestry could not be verified");
  }
  return [...facts.ancestors, facts].map((row, index) => {
    const identity = expected[index];
    if (!identity || row.exists !== true || !row.directory || row.volumeSerial === null || row.fileId === null
      || BigInt(row.volumeSerial) !== identity.dev || BigInt(row.fileId) !== identity.ino
      || row.volumeSerialNumber === null || row.fileIndex === null) {
      throw new Error("Captured folder identity changed");
    }
    const dev = BigInt(row.volumeSerialNumber);
    const ino = BigInt(row.fileIndex);
    if (dev === 0n || ino === 0n) throw new Error("Captured folder has no filesystem stat identity");
    return { dev, ino };
  });
}
