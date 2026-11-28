import { withBoundAtomicWrite, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { assertAveHomeAuthorityEffect, aveHome } from "./ave-home.js";

/** A host-issued effect bound to its logical authority destination. */
export function bindAveHomeAuthority(path?: string, home?: string): () => void {
  if (process.platform !== "win32") return () => {};
  const root = home ?? aveHome();
  return () => assertAveHomeAuthorityEffect(root, path ?? root);
}

export function writeAveHomeAuthorityFile(path: string, content: string): void {
  withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => writeUtf8FileAtomicSync(path, content));
}
import { mkdirSync } from "node:fs";

/** Preserve eager directory creation on POSIX. Windows prepares it at the admitted write. */
export function prepareAppSettingsDirectory(path: string): void {
  if (process.platform !== "win32") mkdirSync(path, { recursive: true });
}
