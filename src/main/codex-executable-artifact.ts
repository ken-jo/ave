import { createHash } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertCodexExecutableLocation, type CodexLocationTrustInputs } from "./codex-executable-location.js";
import { sameFileIdentity } from "../lib/file-identity.js";

const HASH_BUFFER_BYTES = 1024 * 1024;

class CodexExecutableArtifactError extends Error {
  constructor(message = "Invalid native executable artifact") {
    super(message);
    this.name = "CodexExecutableArtifactError";
  }
}

function noFollow(): number {
  // Exclusive creation prevents following an existing destination on every platform. Source handles are pinned and checked again after open; the
  // additional no-follow flag is enforced on platforms that provide it.
  if (process.platform === "win32") return 0;
  if (typeof constants.O_NOFOLLOW !== "number") throw new CodexExecutableArtifactError("No-follow open is unavailable");
  return constants.O_NOFOLLOW;
}

function unchanged(before: BigIntStats, after: BigIntStats): boolean {
  return sameFileIdentity(before, after) && before.size === after.size
    && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

export async function openExecutableFile(path: string): Promise<FileHandle> {
  const before = await fs.lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new CodexExecutableArtifactError();
  const handle = await fs.open(path, constants.O_RDONLY | noFollow());
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !unchanged(before, opened)) throw new CodexExecutableArtifactError("Executable changed while opening");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function hashExecutableFile(handle: FileHandle): Promise<string> {
  const before = await handle.stat({ bigint: true });
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(HASH_BUFFER_BYTES);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (BigInt(position) !== before.size || !unchanged(before, await handle.stat({ bigint: true }))) {
    throw new CodexExecutableArtifactError("Executable changed while hashing");
  }
  return hash.digest("hex");
}

// Admit the location of the native companion the CLI starts from its own folder, if it has one.
export async function assertCodexCompanionLocation(source: string, platform: NodeJS.Platform, trust: CodexLocationTrustInputs = {}): Promise<void> {
  const name = platform === "win32" ? "codex-code-mode-host.exe" : "codex-code-mode-host";
  const directory = dirname(source);
  const packageDirectory = basename(directory) === "bin" ? dirname(directory)
    : basename(directory) === "MacOS" && basename(dirname(directory)) === "Contents"
      && basename(dirname(dirname(directory))) === "CodexCLI.app"
      ? dirname(dirname(dirname(directory))) : directory;
  const candidates = [join(packageDirectory, "codex-resources", name)];
  if (packageDirectory !== directory) candidates.push(join(packageDirectory, "bin", name));
  candidates.push(join(directory, name));
  for (const candidate of new Set(candidates)) {
    try {
      await fs.lstat(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    await assertCodexExecutableLocation(candidate, "native", trust);
    return;
  }
}
