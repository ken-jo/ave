import { lstatSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createWindowsSessionChild, getWindowsSessionCreationSeal, WindowsSessionDirectoryError } from "../shared/ave-home.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey } from "../shared/windows-path-facts.js";

/** Only override a known non-user default owner. Existing directories follow
 * the original repository checks and are never re-owned or re-ACL'd here. */
export function ensureSessionDirectory(path: string, options: { recursive?: boolean; mode?: number }): void {
  const seal = process.platform === "win32" ? getWindowsSessionCreationSeal() : undefined;
  const target = resolve(path);
  const inside = seal && relative(seal.home, target);
  if (!seal || !inside || isAbsolute(inside) || inside.split(sep)[0] === "..") {
    mkdirSync(path, options);
    return;
  }
  try {
    if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) return;
    let parent = seal.home;
    for (const part of inside.split(sep)) {
      const directory = join(parent, part);
      const existing = lstatSync(directory, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink() && statSync(directory).isDirectory()) {
          // A pre-existing directory link can leave the sealed tree. Keep the
          // legacy mkdir behavior and never apply the home descriptor through it.
          mkdirSync(path, options);
          return;
        }
        if (!existing.isDirectory()) throw new Error("Invalid session directory");
        parent = directory;
        continue;
      }
      if (!options.recursive && relative(directory, target)) throw new Error("Session directory parent missing");
      let identity = seal.rootIdentity;
      if (parent !== seal.home) {
        const [facts] = pinWindowsPaths([parent]);
        if (!facts?.exists || !facts.directory || admitWindowsReparse(facts, "evidence") !== true
          || !facts.ancestors.some(entry => entry.exists && windowsObjectKey(entry) === seal.rootIdentity)) {
          throw new Error("Session directory parent changed");
        }
        identity = windowsObjectKey(facts);
      }
      if (createWindowsSessionChild(directory, identity) === "already-exists") {
        const raced = lstatSync(directory);
        if (!raced.isDirectory() || raced.isSymbolicLink()) throw new Error("Invalid concurrent session directory");
      }
      parent = directory;
    }
  } catch (cause) {
    throw new WindowsSessionDirectoryError("Private folder preparation failed", { cause });
  }
}
