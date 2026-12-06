import { posix, win32 } from "node:path";
import { foldPath } from "./windows-path-containment.js";

// Pure (renderer-safe) per-OS facts. Choose by value with platformFor(); hostPlatform resolves process.platform on every access.
export interface PlatformFacts {
  readonly os: NodeJS.Platform;
  readonly paths: typeof win32 | typeof posix;
  /** win32: windows-path-containment.foldPath; POSIX: identity. Not for security decisions. */
  pathKey(path: string): string;
  /** win32: upper-case (environment names are case-insensitive); POSIX: identity. */
  envKey(name: string): string;
  executableName(base: string): string;
  readonly nullDevice: "NUL" | "/dev/null";
  readonly searchPathSeparator: ";" | ":";
  /** Open flags that exist only on POSIX (O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY): 0 on win32, else `flags` unchanged. */
  posixOpenFlags(flags: number): number;
  readonly spawn: { readonly detached: boolean; readonly killGroup: boolean };
  /** POSIX permission-bit predicates; win32 has no mode bits (its DACL checks live elsewhere). */
  readonly mode: {
    /** win32: true; POSIX: no bit of `forbidden` is set. */
    lacks(mode: number | bigint, forbidden: number): boolean;
    /** win32: true; POSIX: `mode & mask` equals `expected` exactly. */
    is(mode: number | bigint, mask: number, expected: number | bigint): boolean;
    /** win32: false; POSIX: any execute bit is set. */
    executable(mode: number | bigint): boolean;
  };
}

const masked = (mode: number | bigint, mask: number): bigint => BigInt(mode) & BigInt(mask);

const WIN32_FACTS: PlatformFacts = {
  os: "win32",
  paths: win32,
  pathKey: foldPath,
  envKey: (name) => name.toUpperCase(),
  executableName: (base) => `${base}.exe`,
  nullDevice: "NUL",
  searchPathSeparator: ";",
  posixOpenFlags: () => 0,
  spawn: { detached: false, killGroup: false },
  mode: { lacks: () => true, is: () => true, executable: () => false },
};

function posixFacts(os: NodeJS.Platform): PlatformFacts {
  return {
    os,
    paths: posix,
    pathKey: (path) => path,
    envKey: (name) => name,
    executableName: (base) => base,
    nullDevice: "/dev/null",
    searchPathSeparator: ":",
    posixOpenFlags: (flags) => flags,
    spawn: { detached: true, killGroup: true },
    mode: {
      lacks: (mode, forbidden) => masked(mode, forbidden) === 0n,
      is: (mode, mask, expected) => masked(mode, mask) === BigInt(expected),
      executable: (mode) => masked(mode, 0o111) !== 0n,
    },
  };
}

const byOs = new Map<NodeJS.Platform, PlatformFacts>([["win32", WIN32_FACTS]]);

export function platformFor(os: NodeJS.Platform): PlatformFacts {
  const cached = byOs.get(os);
  if (cached) return cached;
  const facts = posixFacts(os);
  byOs.set(os, facts);
  return facts;
}

/** The only reader of process.platform; resolved per access so a runtime platform override is honoured exactly like the inline reads it replaces. */
export const hostPlatform: PlatformFacts = new Proxy({} as PlatformFacts, {
  get: (_target, key) => Reflect.get(platformFor(process.platform), key),
});
