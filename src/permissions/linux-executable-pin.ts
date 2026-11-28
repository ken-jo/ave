import { createHash } from "node:crypto";
import { type BigIntStats, constants, statSync } from "node:fs";
import { open } from "node:fs/promises";

const executableChecks = new Map<string, Promise<boolean>>();

export function verifyLinuxExecutable(path: string, expected: string): Promise<boolean> {
  let identity: string;
  try { identity = executableIdentity(path); } catch { return Promise.resolve(false); }
  const key = `${path}\0${expected}\0${identity}`;
  let verified = executableChecks.get(key);
  if (verified === undefined) {
    verified = readPinnedLinuxExecutableIdentity(path, expected).then((verifiedIdentity) => verifiedIdentity === identity
      && executableIdentity(path) === identity).catch(() => false);
    executableChecks.set(key, verified);
  }
  return verified;
}

export function executableIdentity(path: string): string {
  return statIdentity(statSync(path, { bigint: true }));
}

export async function readPinnedLinuxExecutableIdentity(path: string, expected: string): Promise<string | undefined> {
  try {
    // The runtime sets O_CLOEXEC on Unix opens. Nonblocking open lets fstat reject a substituted FIFO.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) return undefined;
      const identity = statIdentity(before);
      const digest = createHash("sha256").update(await file.readFile()).digest("hex");
      if (digest === expected && statIdentity(await file.stat({ bigint: true })) === identity) return identity;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

function statIdentity({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}
