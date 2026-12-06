import { chmodSync } from "node:fs";
import { join, win32 } from "node:path";
import { retryOnTransientFsLock } from "../lib/transient-fs-lock-retry.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { hostPlatform } from "../shared/platform.js";
import { win32SystemBinary, windowsSystemRoot } from "../shared/windows-system-path.js";

/** Profile and system variables for a CLI child that must see only its isolated home. Callers keep their own allowlist and temp variables.
 * win32 leaves HOME to the caller; POSIX always sets it. */
interface IsolatedCliEnvSpec {
  /** Already normalized for the target platform. */
  readonly home: string;
  /** "nested": APPDATA, LOCALAPPDATA and XDG_* are named subdirectories of `home`; "flat": each is `home`. */
  readonly layout: "nested" | "flat";
  /** win32 also sets HOMEDRIVE and HOMEPATH split from `home`. */
  readonly homeDrive?: boolean;
  /** Pin system lookups: win32 SYSTEMROOT, WINDIR, COMSPEC and a System32-only PATH resolved from `env`; POSIX a fixed PATH. */
  readonly system?: {
    readonly env: NodeJS.ProcessEnv;
    readonly pathExt: string;
    readonly posixPath: string;
    readonly systemDrive?: boolean;
  };
}

function windowsIsolatedCliEnv(spec: IsolatedCliEnvSpec): NodeJS.ProcessEnv {
  const { home, system } = spec;
  const env: NodeJS.ProcessEnv = {};
  if (system) {
    const systemRoot = windowsSystemRoot(system.env);
    env.SYSTEMROOT = systemRoot;
    env.WINDIR = systemRoot;
    if (system.systemDrive) env.SYSTEMDRIVE = win32.parse(systemRoot).root.slice(0, -1);
    env.COMSPEC = win32SystemBinary("cmd", system.env);
    env.PATH = `${win32SystemBinary("", system.env)};${systemRoot}`;
    env.PATHEXT = system.pathExt;
  }
  env.USERPROFILE = home;
  if (spec.homeDrive) {
    const root = win32.parse(home).root;
    const drive = root.endsWith("\\") ? root.slice(0, -1) : root;
    env.HOMEDRIVE = drive;
    env.HOMEPATH = home.startsWith(drive) ? home.slice(drive.length) : "\\";
  }
  env.APPDATA = spec.layout === "nested" ? win32.join(home, "appdata") : home;
  env.LOCALAPPDATA = spec.layout === "nested" ? win32.join(home, "localappdata") : home;
  return env;
}

function posixIsolatedCliEnv(spec: IsolatedCliEnvSpec): NodeJS.ProcessEnv {
  const { home } = spec;
  const nested = (name: string): string => spec.layout === "nested" ? join(home, name) : home;
  const env: NodeJS.ProcessEnv = {};
  if (spec.system) env.PATH = spec.system.posixPath;
  env.HOME = home;
  env.XDG_CONFIG_HOME = nested("config");
  env.XDG_DATA_HOME = nested("data");
  env.XDG_CACHE_HOME = nested("cache");
  return env;
}

// Process and filesystem half of the platform adapter; each member delegates to the existing owner.
export interface PlatformHost {
  /** win32: local-path-io.withLocalityDecision(fn); POSIX: a bare fn() (no locality decision is opened). */
  withLocality<T>(fn: () => T): T;
  /** win32: retryOnTransientFsLock(op, { attempts }); POSIX: op() once. */
  retryTransientLock<T>(op: () => Promise<T>, attempts: number): Promise<T>;
  /** POSIX chmod; win32 no-op (its DACLs are owned elsewhere). */
  chmodPrivate(path: string, mode: number): void;
  /** The one isolated-CLI profile/system builder for the subscription clients. */
  isolatedCliEnv(spec: IsolatedCliEnvSpec): NodeJS.ProcessEnv;
}

const WIN32_HOST: PlatformHost = {
  withLocality: (fn) => withLocalityDecision(fn),
  retryTransientLock: (op, attempts) => retryOnTransientFsLock(op, { attempts }),
  chmodPrivate: () => {},
  isolatedCliEnv: windowsIsolatedCliEnv,
};

const POSIX_HOST: PlatformHost = {
  withLocality: (fn) => fn(),
  retryTransientLock: (op) => op(),
  chmodPrivate: (path, mode) => chmodSync(path, mode),
  isolatedCliEnv: posixIsolatedCliEnv,
};

export function platformHostFor(os: NodeJS.Platform): PlatformHost {
  return os === "win32" ? WIN32_HOST : POSIX_HOST;
}

/** platformHostFor(hostPlatform.os), resolved per access. Traps `get` only: spread, Object.keys and vi.spyOn do not see its members. */
export const platformHost: PlatformHost = new Proxy({} as PlatformHost, {
  get: (_target, key) => Reflect.get(platformHostFor(hostPlatform.os), key),
});
