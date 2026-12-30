import { fstatSync, lstatSync, read, readSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import { sameFileIdentity } from "../../lib/file-identity.js";
import { check, runChecksAsync, type Checks } from "../sync-async-checks.js";
import type { WindowsPathFacts } from "./decode.js";

export type ConfigurationFileIdentity = Pick<WindowsPathFacts, "volumeSerialNumber" | "fileIndex" | "changeTime">;
export interface OpenConfigurationRead {
  readonly handle: FileHandle;
  readonly bytes: Uint8Array;
}
const readAsync = promisify(read);
const MAX_BYTES = 4n * 1024n * 1024n;

function* readExact(fd: number, size: number): Checks<Buffer> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const count = yield* check(() => readSync(fd, bytes, filled, size - filled, filled),
      async () => (await readAsync(fd, bytes, filled, size - filled, filled)).bytesRead);
    if (count === 0) throw new Error("Configuration identity changed during read");
    filled += count;
  }
  return bytes;
}

export function assertConfigurationIdentity(opened: BigIntStats, expected: ConfigurationFileIdentity | BigIntStats): void {
  if (!opened.isFile() || ("dev" in expected ? !sameFileIdentity(expected, opened)
    : expected.volumeSerialNumber === null || expected.fileIndex === null
      || opened.dev !== BigInt(expected.volumeSerialNumber) || opened.ino !== BigInt(expected.fileIndex)
      || expected.changeTime === null || opened.ctimeNs !== (BigInt(expected.changeTime) - 116444736000000000n) * 100n)) {
    throw new Error("Configuration identity changed before open");
  }
  if (opened.size < 0n || opened.size > MAX_BYTES) throw new Error("Configuration file exceeds the size limit");
}

/** The named Windows boundary is verified separately. Keep the same file open until that verification ends. */
export function* readConfigurationDescriptor(path: string, descriptor: number, expected: ConfigurationFileIdentity | BigIntStats): Checks<Buffer> {
  const opened = fstatSync(descriptor, { bigint: true });
  assertConfigurationIdentity(opened, expected);
  const bytes = yield* readExact(descriptor, Number(opened.size));
  const verified = yield* readExact(descriptor, Number(opened.size));
  const after = fstatSync(descriptor, { bigint: true });
  if (!sameFileIdentity(opened, after) || ("dev" in expected && !sameFileIdentity(opened, lstatSync(path, { bigint: true })))
    || opened.size !== after.size || opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs
    || !bytes.equals(verified)) throw new Error("Configuration identity changed during read");
  return bytes;
}

export async function openConfigurationRead(path: string, expected: ConfigurationFileIdentity, deadline: number): Promise<OpenConfigurationRead> {
  const handle = await open(path, "r");
  try {
    const bytes = await runChecksAsync(readConfigurationDescriptor(path, handle.fd, expected), deadline);
    return { handle, bytes };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
