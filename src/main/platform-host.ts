import { chmodSync } from "node:fs";
import { retryOnTransientFsLock } from "../lib/transient-fs-lock-retry.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { hostPlatform } from "../shared/platform.js";

// Process and filesystem half of the platform adapter; each member delegates to the existing owner.
export interface PlatformHost {
  /** win32: local-path-io.withLocalityDecision(fn); POSIX: a bare fn() (no locality decision is opened). */
  withLocality<T>(fn: () => T): T;
  /** win32: retryOnTransientFsLock(op, { attempts }); POSIX: op() once. */
  retryTransientLock<T>(op: () => Promise<T>, attempts: number): Promise<T>;
  /** POSIX chmod; win32 no-op (its DACLs are owned elsewhere). */
  chmodPrivate(path: string, mode: number): void;
}

const WIN32_HOST: PlatformHost = {
  withLocality: (fn) => withLocalityDecision(fn),
  retryTransientLock: (op, attempts) => retryOnTransientFsLock(op, { attempts }),
  chmodPrivate: () => {},
};

const POSIX_HOST: PlatformHost = {
  withLocality: (fn) => fn(),
  retryTransientLock: (op) => op(),
  chmodPrivate: (path, mode) => chmodSync(path, mode),
};

export function platformHostFor(os: NodeJS.Platform): PlatformHost {
  return os === "win32" ? WIN32_HOST : POSIX_HOST;
}

/** platformHostFor(hostPlatform.os), resolved per access. */
export const platformHost: PlatformHost = new Proxy({} as PlatformHost, {
  get: (_target, key) => Reflect.get(platformHostFor(hostPlatform.os), key),
});
