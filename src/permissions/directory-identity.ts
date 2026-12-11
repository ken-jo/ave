import { realpathSync, statSync } from "node:fs";
import { rethrowLocalityFailure } from "../shared/local-path-io.js";

// Plain file-system identity of a directory, kept off the shell-analysis graph so CJS consumers (host lock, Ave home) can import it.
export interface ShellWorkingDirectoryIdentity {
  readonly realpath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

// The POSIX capture: the physical directory, refusing missing paths and inconsistent observations.
export function capturePosixDirectoryIdentity(cwd: string): ShellWorkingDirectoryIdentity | undefined {
  try {
    const realpath = realpathSync.native(cwd);
    const physical = statSync(realpath, { bigint: true });
    const requested = statSync(cwd, { bigint: true });
    if (
      !physical.isDirectory() ||
      !requested.isDirectory() ||
      physical.dev !== requested.dev ||
      physical.ino !== requested.ino ||
      realpathSync.native(cwd) !== realpath
    ) return undefined;
    return Object.freeze({ realpath, dev: physical.dev, ino: physical.ino });
  } catch (error) {
    rethrowLocalityFailure(error);
    return undefined;
  }
}

export function sameShellWorkingDirectoryIdentity(actual: ShellWorkingDirectoryIdentity, expected: ShellWorkingDirectoryIdentity): boolean {
  return actual.realpath === expected.realpath &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino;
}
