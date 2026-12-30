import { closeSync, fstatSync, lstatSync, readFileSync } from "node:fs";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { bindAveHomeFilesSync, openReadOnlyFileSync, replaceAveHomeAuthorityFileIfAsync } from "../shared/ave-home-authority.js";

export type HookDisableCause = "system-quarantine" | "user";

// Until publication, even a user record planted during contention must keep the guard.
const pending = new Map<string, symbol>();

// Sidecars follow the stored filename, including collision suffixes.
export function hookDisableCausePath(path: string): string {
  return `${path}.disable-cause`;
}

// Missing, unreadable or non-regular records fail closed, including older disabled files. A link is never followed: the opened file must be the one lstat saw.
export function readHookDisableCause(path: string): HookDisableCause | "legacy" {
  if (pending.has(path)) return "legacy";
  const sidecar = hookDisableCausePath(path);
  try {
    const seen = lstatSync(sidecar);
    if (!seen.isFile()) return "legacy";
    const fd = openReadOnlyFileSync(sidecar, { noFollow: true });
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) return "legacy";
      const cause = readFileSync(fd, "utf8").trim();
      if (cause === "system-quarantine" || cause === "user") return cause;
    } finally {
      closeSync(fd);
    }
  } catch { /* An unproven user disable must retain its guard. */ }
  return "legacy";
}

function hookVersion(path: string): string {
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile()) throw new Error("Disabled hook is not a regular file");
  const fd = openReadOnlyFileSync(path, { noFollow: true });
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (entry.dev !== opened.dev || entry.ino !== opened.ino) throw new Error("Disabled hook changed");
    return `${entry.dev}:${entry.ino}:${sha256Hex(readFileSync(fd))}`;
  } finally {
    closeSync(fd);
  }
}

export async function writeHookDisableCause(path: string, cause: HookDisableCause): Promise<void> {
  const token = Symbol();
  pending.set(path, token);
  const current = () => pending.get(path) === token;
  const release = () => { if (current()) pending.delete(path); };
  try {
    const version = hookVersion(path);
    const written = await replaceAveHomeAuthorityFileIfAsync(hookDisableCausePath(path), `${cause}\n`,
      () => current() && hookVersion(path) === version, 0o600, undefined, release);
    if (!written) throw new Error("Disabled hook changed before cause publication");
  } catch (error) {
    if (current()) {
      try { clearHookDisableCause(path); } catch { /* Retain the guard until a later successful clear or write. */ }
    }
    throw error;
  }
}

export function clearHookDisableCause(path: string): void {
  const sidecar = hookDisableCausePath(path);
  bindAveHomeFilesSync(sidecar).remove(sidecar, { force: true });
  pending.delete(path);
}

// Review stored copies by their original name, regardless of the rename suffix.
export function disabledHookOriginalName(fileName: string): string | undefined {
  if (/\.disable-cause(?:\.[0-9a-f]{12}\.tmp)?$/u.test(fileName) || /[/\\]/u.test(fileName)) return undefined;
  return /^((?:pre|post|perm)-[A-Za-z0-9._-]+\.sh|hooks\.json)(?:\..+)?$/u.exec(fileName)?.[1];
}

export const LEGACY_HOOK_DISABLE_NOTICE = "Disable cause is missing or invalid; treated as system-quarantined to retain matcher guards";
