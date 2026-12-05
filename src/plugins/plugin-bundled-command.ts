import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isResolvedPathWithin } from "./plugin-storage-containment.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";

export function isBundledPathLikeToken(token: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false;
  return token.startsWith(".") || token.startsWith("~") || token.includes("/") || token.includes("\\");
}

export class BundledPathRefusalError extends Error {}

/** Anchor commands only to sealed receipt-verified generations; the artifact identity already pins their covered bytes. */
export function anchorBundledCommand(
  payloadRoot: string,
  descriptorPath: string,
  argv: readonly string[],
  baseFingerprint: string,
  label: string,
  anchorIndexes?: readonly number[],
  assertFileCurrent?: (relativePath: string, sha256: string) => void,
): { command: readonly string[]; fingerprint: string } {
  const rootReal = realpathSync(payloadRoot);
  const descriptorDirectory = dirname(resolve(rootReal, descriptorPath));
  const anchored = [...argv];
  const identities: string[] = [];
  const indexes = anchorIndexes ?? argv.map((_, index) => index);
  const uniqueIndexes = new Set(indexes);
  if (uniqueIndexes.size !== indexes.length || [...uniqueIndexes].some((index) => !Number.isInteger(index) || index < 0 || index >= argv.length)) {
    throw new Error(`${label} anchor indexes are invalid`);
  }
  for (const index of [...uniqueIndexes].sort((left, right) => left - right)) {
    const token = anchored[index];
    if (!isBundledPathLikeToken(token)) {
      if (anchorIndexes !== undefined) throw new Error(`${label} anchor token ${index} is not a package path`);
      continue;
    }
    if (token.startsWith("~") || isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token)) {
      throw new BundledPathRefusalError(`${label} command path must be relative to its bundled descriptor`);
    }
    const candidate = resolve(descriptorDirectory, token);
    if (!isResolvedPathWithin(rootReal, candidate)) throw new BundledPathRefusalError(`${label} command path escapes the retained plugin generation`);
    let candidateReal: string | undefined;
    try { candidateReal = realpathSync(candidate); } catch { candidateReal = undefined; }
    if (!candidateReal || !isResolvedPathWithin(rootReal, candidateReal)) {
      throw new BundledPathRefusalError(`${label} command path is not a retained package file`);
    }
    const rel = relative(rootReal, candidateReal).split("\\").join("/");
    let descriptor: number | undefined;
    try {
      descriptor = openSync(candidateReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      if (!fstatSync(descriptor).isFile()) {
        throw new BundledPathRefusalError(`${label} command path is not a regular file`);
      }
      const sha256 = sha256Hex(readFileSync(descriptor));
      assertFileCurrent?.(rel, sha256);
      identities.push(`${index}\0${rel}\0${sha256}`);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
    anchored[index] = candidateReal;
  }
  const fingerprint = createHash("sha256")
    .update(baseFingerprint)
    .update("\0")
    .update(identities.join("\n"))
    .digest("hex");
  return { command: Object.freeze(anchored), fingerprint };
}
