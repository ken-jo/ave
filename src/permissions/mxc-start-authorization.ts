import { createHash, randomUUID } from "node:crypto";
import fs, { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, normalize } from "node:path";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import type { WindowsDirectoryHandleSource } from "../shared/windows-path-facts.js";

export interface MxcStartAuthorization { readonly path: string; readonly digest: string }

export interface MxcApprovedReadHandleSource extends WindowsDirectoryHandleSource {
  readonly canonicalPath: string;
}

const digest = (contents: string): string => createHash("sha256").update(contents).digest("hex");

// Archive mounts expose synthetic inode and timestamp values. The receipt pins the physical file named by the grant.
const { lstatSync, realpathSync } = isBuiltin("original-fs")
  ? createRequire(import.meta.url)("original-fs") as typeof fs
  : fs;

function filesystemIdentity(paths: readonly string[]): string {
  const measured = new Set<string>();
  const hash = createHash("sha256");
  for (const requested of paths) {
    for (let path = normalize(requested); !measured.has(path); path = dirname(path)) {
      measured.add(path);
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      const identity = entry === undefined ? null : [String(entry.dev), String(entry.ino), entry.isDirectory(), entry.isSymbolicLink(),
        realpathSync.native(path), ...(entry.isDirectory() ? [] : [String(entry.size), String(entry.ctimeNs), String(entry.mtimeNs)])];
      hash.update(JSON.stringify([path, identity]));
    }
  }
  return hash.digest("hex");
}

export function assertMxcStartPathsMeasurable(root: string, paths: readonly string[]): void {
  filesystemIdentity([root, ...paths]);
}

/** A one-use marker in the already-proved host-only runtime root. */
export function createMxcStartAuthorization(root: string, paths?: readonly string[], cwdHold?: WindowsDirectoryHandleSource,
  dataHold?: WindowsDirectoryHandleSource, approvedReadHolds?: readonly MxcApprovedReadHandleSource[]): MxcStartAuthorization & { revoke(): void } {
  const path = join(root, `release-${randomUUID()}`);
  const pinnedPaths = paths && [...new Set([root, ...paths])];
  const contents = pinnedPaths === undefined ? "" : JSON.stringify({ paths: pinnedPaths, identity: filesystemIdentity(pinnedPaths),
    deadline: Date.now() + TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs, cwdHold, dataHold, approvedReadHolds });
  writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
  return { path, digest: digest(contents), revoke() {
    try { unlinkSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  } };
}

/** Read again after measuring the filesystem so a concurrent authority withdrawal wins. */
export function assertMxcStartAuthorization(proof: MxcStartAuthorization): {
  cwdHold?: WindowsDirectoryHandleSource;
  dataHold?: WindowsDirectoryHandleSource;
  approvedReadHolds?: readonly MxcApprovedReadHandleSource[];
} {
  const refuse = (): never => { throw new MxcProcessContractError("Extension authorization expired before native creation"); };
  try {
    const contents = readFileSync(proof.path, "utf8");
    if (digest(contents) !== proof.digest) refuse();
    const receipt = JSON.parse(contents) as { paths: string[]; identity: string; deadline: number;
      cwdHold?: WindowsDirectoryHandleSource; dataHold?: WindowsDirectoryHandleSource;
      approvedReadHolds?: readonly MxcApprovedReadHandleSource[] };
    if (Date.now() >= receipt.deadline || filesystemIdentity(receipt.paths) !== receipt.identity
      || readFileSync(proof.path, "utf8") !== contents || Date.now() >= receipt.deadline) refuse();
    return receipt;
  } catch { return refuse(); }
}
