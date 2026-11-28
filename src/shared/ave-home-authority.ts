import { mkdirSync } from "node:fs";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { withBoundAtomicWrite, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { retryOnTransientFsLock } from "../lib/transient-fs-lock-retry.js";
import { assertAveHomeAuthorityEffect, aveHome } from "./ave-home.js";

/** A host-issued effect bound to its logical authority destination. */
const EFFECT_ROOT = Symbol("Ave home authority root");
export type AveHomeAuthorityEffect = (() => void) & { readonly [EFFECT_ROOT]?: string };

export function bindAveHomeAuthority(path?: string, home?: string): AveHomeAuthorityEffect {
  if (process.platform !== "win32") return () => {};
  const root = home ?? aveHome();
  return Object.assign(() => assertAveHomeAuthorityEffect(root, path ?? root), { [EFFECT_ROOT]: resolve(root).toLowerCase() });
}

let publicationRoot: string | undefined;

/** Share admission across the assignments of one synchronous publication. */
export function publishAveHomeAuthority<T>(admit: AveHomeAuthorityEffect, publish: () => T): T {
  if (process.platform !== "win32") return publish();
  const previous = publicationRoot;
  if (previous === undefined || previous !== admit[EFFECT_ROOT]) admit();
  publicationRoot = admit[EFFECT_ROOT];
  try {
    return publish();
  } finally {
    publicationRoot = previous;
  }
}

export function writeAveHomeAuthorityFile(path: string, content: string, mode?: number): void {
  withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => writeUtf8FileAtomicSync(path, content, mode));
}

export function bindAveHomeFiles(destination: string) {
  const admit = bindAveHomeAuthority(destination);
  return {
    mkdir: (path: string, options: Parameters<typeof mkdir>[1]) => {
      admit();
      return mkdir(path, options);
    },
    remove: (path: string, options: Parameters<typeof rm>[1]) => {
      admit();
      return rm(path, options);
    },
    chmod: (path: string, mode: number) => {
      admit();
      return chmod(path, mode);
    },
    rename: (from: string, to: string, move: typeof rename = rename) => {
      admit();
      return move(from, to);
    },
  };
}

export function retryAveHomeRename(from: string, to: string, move?: typeof rename, retry?: Parameters<typeof retryOnTransientFsLock>[1]): Promise<void> {
  const files = bindAveHomeFiles(to);
  return retryOnTransientFsLock(() => files.rename(from, to, move), retry);
}

/** Preserve eager directory creation on POSIX. Windows prepares it at the admitted write. */
export function prepareAppSettingsDirectory(path: string): void {
  if (process.platform !== "win32") mkdirSync(path, { recursive: true });
}
