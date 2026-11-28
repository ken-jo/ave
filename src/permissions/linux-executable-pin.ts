import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";

const executableChecks = new Map<string, Promise<boolean>>();

export function verifyLinuxExecutable(path: string, expected: string): Promise<boolean> {
  let identity: string;
  try { identity = executableIdentity(path); } catch { return Promise.resolve(false); }
  const key = `${path}\0${expected}\0${identity}`;
  let verified = executableChecks.get(key);
  if (verified === undefined) {
    verified = readFile(path).then((bytes) => createHash("sha256").update(bytes).digest("hex") === expected
      && executableIdentity(path) === identity).catch(() => false);
    executableChecks.set(key, verified);
  }
  return verified;
}

export function executableIdentity(path: string): string {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}
