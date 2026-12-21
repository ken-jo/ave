/** SHA-256 of mode, file hash and path lines sorted by path bytes names every installed tree.
 * A symbolic link (sealed runtime dependencies only) hashes its target text under git's link mode 120000. */
import { createHash } from "node:crypto";
import { sha256Hex } from "../../lib/hex-digest-equal.js";

export function treeDigest(files: ReadonlyArray<{ path: string; executable: boolean; symlink?: boolean } & ({ data: Buffer } | { sha256: string })>): string {
  const lines = files
    .map((file) => ({
      key: Buffer.from(file.path, "utf8"),
      line: `${file.symlink === true ? "120000" : file.executable ? "100755" : "100644"} ${"data" in file ? sha256Hex(file.data) : file.sha256} ${file.path}\n`,
    }))
    .sort((a, b) => Buffer.compare(a.key, b.key));
  const hash = createHash("sha256");
  for (const { line } of lines) hash.update(line, "utf8");
  return hash.digest("hex");
}
