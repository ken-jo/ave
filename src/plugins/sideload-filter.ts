import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isPluginRuntimeDirName } from "./plugin-storage-layout.js";

/** Exclude bundled runtime archives and bin shims so recursive copy neither parses archives nor leaves dangling launchers. */
export function buildSideloadCopyFilter(sourceRoot: string): (src: string) => boolean {
  return (src: string) => {
    const rel = relative(sourceRoot, src);
    return !rel || includesExtensionBuildPath(rel.split(/[\\/]/));
  };
}

export function includesExtensionBuildPath(parts: readonly string[]): boolean {
  // A source must never supply anything in the host's runtime state namespace.
  if (parts[0] && isPluginRuntimeDirName(parts[0])) {
    throw new Error(`Plugin source may not contain a top-level runtime directory: ${parts[0]}`);
  }
  if (parts[0] === ".git") return false;
  const modules = parts.indexOf("node_modules");
  if (modules < 0) return true;
  const dependency = parts[modules + 1];
  return dependency !== "electron" && dependency !== "@electron" && dependency !== ".bin";
}

/** Reject all staged symlinks before promotion so invalid copies never replace live bytes. */
export async function rejectSideloadSymlinks(dir: string): Promise<void> {
  if (!isAbsolute(dir)) throw new Error(`rejectSideloadSymlinks: dir must be absolute, got: ${dir}`);
  await walkForSideloadSymlinks(dir, dir);
}

async function walkForSideloadSymlinks(current: string, root: string): Promise<void> {
  // Propagate every walk error; skipped unreadable directories would leave link validation incomplete.
  const entries = await readdir(current, { withFileTypes: true, encoding: "utf8" });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(
        `[installLocal] symbolic link is not allowed in install dir: ${relative(root, full)}`,
      );
    } else if (entry.isDirectory()) {
      await walkForSideloadSymlinks(full, root);
    }
  }
}
