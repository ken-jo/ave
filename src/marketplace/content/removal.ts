// Keep the effect and its single-use authorization together. A proof cannot be
// redirected to a different path, replacement document, or credential slot.
import { lstatSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { renameDirectoryOnce } from "../../lib/transient-fs-lock-retry.js";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { bindAveHomeFiles, replaceAveHomeAuthorityFileIf, replaceAveHomeAuthorityFileIfAsync, retryAveHomeRename } from "../../shared/ave-home-authority.js";
import { aveHome } from "../../shared/ave-home.js";
import { readAveHomeInputSync } from "../../shared/ave-home-trust.js";

type CheckAbsence = () => boolean | Promise<boolean>;
type ValidateWrite = NonNullable<Parameters<typeof writeAuthorityFileAtomicAtPath>[2]>;

type GuardedReplacement =
  | { kind: "replace-synchronous"; arguments: Parameters<typeof replaceAveHomeAuthorityFileIf> }
  | { kind: "replace-guarded"; arguments: Parameters<typeof replaceAveHomeAuthorityFileIfAsync> };

type Removal =
  | { kind: "tree" | "empty-directory" | "scratch"; path: string }
  | { kind: "move"; path: string; destination: string }
  | { kind: "replace"; path: string; previous: Buffer | null; body: string; options?: ValidateWrite }
  | { kind: "record"; key: string; read: (key: string) => unknown; erase: (key: string) => void | Promise<void> }
  | { kind: "credential"; key: string; read: (key: string) => Promise<string | null>; erase: (key: string) => Promise<void> };

const contentAbsence = Symbol("content absence");

interface ContentAbsenceProof {
  readonly [contentAbsence]: true;
}

const admitted = new WeakMap<ContentAbsenceProof, () => unknown>();

function mintProof(effect: () => unknown): ContentAbsenceProof {
  const proof: ContentAbsenceProof = { [contentAbsence]: true };
  admitted.set(proof, effect);
  return proof;
}

function consumeProof(proof: ContentAbsenceProof): unknown {
  const effect = admitted.get(proof);
  if (!effect) throw new Error("Missing or consumed content removal proof");
  admitted.delete(proof);
  return effect();
}

export async function replaceContentDocumentIf(...args: Parameters<typeof replaceAveHomeAuthorityFileIfAsync>): Promise<boolean> {
  const proof = proveRemoval({ kind: "replace-guarded", arguments: args });
  return proof !== undefined && await consumeProof(proof) === true;
}

/** Startup selection reads must seal recovery evidence before exposing their result. */
export function replaceContentDocumentSyncIf(...args: Parameters<typeof replaceAveHomeAuthorityFileIf>): boolean {
  const proof = proveRemoval({ kind: "replace-synchronous", arguments: args });
  return proof !== undefined && consumeProof(proof) === true;
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs];
}

function matchesDocument(path: string, previous: Buffer | null): boolean {
  const input = readAveHomeInputSync(path, { requireRegularFile: true });
  return input.status === "absent" ? previous === null
    : input.status === "trusted" && previous !== null && input.bytes.equals(previous);
}

async function removeTree(path: string): Promise<void> {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  const files = bindAveHomeFiles(path);
  if (entry.isDirectory()) {
    // An installed folder is read-only.
    if (process.platform !== "win32") await files.chmod(path, 0o700);
    for (const name of await readdir(path)) await removeTree(join(path, name));
    await files.rmdir(path);
  } else {
    try { await files.unlink(path); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!entry.isSymbolicLink() || code !== "EPERM" && code !== "EISDIR") throw error;
      await files.rmdir(path);
    }
  }
}

function isMarketplaceScratch(path: string): boolean {
  const [namespace, child] = relative(aveHome(), resolve(path)).split(sep);
  if (namespace === "packages") return child === "artifacts";
  if (namespace === "marketplaces") return child === ".work" || child === ".previews" || child === ".git-env";
  return namespace !== "" && namespace !== "agent-plugin-data";
}

/** The caller supplies the current reachability check for its owning authority. */
export function proveRemoval(target: Removal, check: CheckAbsence): Promise<ContentAbsenceProof | undefined>;
export function proveRemoval(target: GuardedReplacement): ContentAbsenceProof | undefined;
export function proveRemoval(target: Removal | GuardedReplacement, check?: CheckAbsence): ContentAbsenceProof | undefined | Promise<ContentAbsenceProof | undefined> {
  if (target.kind === "replace-synchronous" || target.kind === "replace-guarded") {
    const [path, , current] = target.arguments;
    const before = identity(path);
    const valid = () => isDeepStrictEqual(before, identity(path)) && current();
    if (target.kind === "replace-synchronous") {
      const args: typeof target.arguments = [...target.arguments];
      args[2] = valid;
      return mintProof(() => replaceAveHomeAuthorityFileIf(...args));
    }
    const args: typeof target.arguments = [...target.arguments];
    args[2] = valid;
    return mintProof(() => replaceAveHomeAuthorityFileIfAsync(...args));
  }
  if (!check) throw new Error("Content removal requires an absence check");
  return proveAsyncRemoval(target, check);
}

async function proveAsyncRemoval(target: Removal, check: CheckAbsence): Promise<ContentAbsenceProof | undefined> {
  if (target.kind === "scratch" && !isMarketplaceScratch(target.path)) throw new Error("Path is outside Marketplace scratch storage");
  const effect = target.kind === "replace" ? { ...target, previous: target.previous && Buffer.from(target.previous) } : { ...target };
  const observed = effect.kind === "credential" || effect.kind === "record" ? await effect.read(effect.key) : identity(effect.path);
  const validate = async () => {
    if (!await check()) return false;
    if (effect.kind === "credential" || effect.kind === "record") return isDeepStrictEqual(observed, await effect.read(effect.key)) && await check();
    return isDeepStrictEqual(observed, identity(effect.path)) && (effect.kind !== "move" || !identity(effect.destination));
  };
  if (!await validate()) return undefined;
  return mintProof(async () => {
    if (!await validate()) throw new Error("Content removal evidence changed");
    switch (effect.kind) {
      case "record":
      case "credential":
        await effect.erase(effect.key);
        break;
      case "replace": {
        const previous = effect.previous;
        await writeAuthorityFileAtomicAtPath(effect.path, effect.body, {
          writeThrough: effect.options?.writeThrough,
          publish: () => effect.options?.publish(),
          validate: () => {
            if (!matchesDocument(effect.path, previous)) throw new Error("Content document changed before publication");
            effect.options?.validate?.();
          },
        });
        break;
      }
      case "move":
        await retryAveHomeRename(effect.path, effect.destination, async () => {
          if (!await validate()) throw new Error("Content move evidence changed");
          await renameDirectoryOnce(effect.path, effect.destination);
        });
        break;
      case "tree":
        await removeTree(effect.path);
        break;
      case "empty-directory":
        try { await bindAveHomeFiles(effect.path).rmdir(effect.path); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!isMissingPathError(error) && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
        }
        break;
      case "scratch":
        await rm(effect.path, { recursive: true, force: true });
        break;
    }
  });
}

export async function removeContent(proof: ContentAbsenceProof): Promise<void> {
  await consumeProof(proof);
}

/** Operation-owned staging and caches cannot be selected as installed content. */
export async function discardMarketplaceScratch(path: string): Promise<void> {
  const proof = await proveRemoval({ kind: "scratch", path }, () => true);
  if (proof) await removeContent(proof);
}

/** Collect a path governed by a separate authority or by an operation-owned cache. */
export async function removeMarketplacePath(path: string, unreachable: CheckAbsence): Promise<void> {
  const proof = await proveRemoval({ kind: "tree", path }, unreachable);
  if (proof) await removeContent(proof);
}
