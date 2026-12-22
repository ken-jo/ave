import { readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { errorMessage } from "../shared/error-message.js";
import { createSandboxQuarantine } from "./sandbox-quarantine.js";
import { gitEntryIdentity, isGrantPathWithin, restrictSandboxGitControlSnapshot, sameGitEntry, SandboxGitWriteRootChangedError, type SandboxGitControlSnapshot } from "./sandbox-write-policy.js";

function pathsOverlap(left: string, right: string): boolean {
  return isGrantPathWithin(left, right) || isGrantPathWithin(right, left);
}

/** Assign sweeps by physical write scope and retain the dependencies from the joint admission snapshot. */
export async function prepareHolderGitCleanup(writeRoots: readonly string[], commandId: string, initial: SandboxGitControlSnapshot) {
  return Promise.all(writeRoots.map(async root => {
    const linkedStores = [...initial.markerStores].flatMap(([marker, stores]) => isGrantPathWithin(root, marker) ? stores : [])
      .filter(store => !initial.isPathExcluded?.(store));
    // An overlapping grant is checked with this one: a command could have replaced either.
    const overlapping = [...initial.roots.keys()].filter(path => pathsOverlap(root, path));
    const cleanup = await prepareGitControlSweep(restrictSandboxGitControlSnapshot(initial, [root]), commandId);
    return {
      root,
      requiredRoots: [...initial.roots.keys()].filter(path => path !== root && linkedStores.some(store => pathsOverlap(path, store))),
      sweep(): string | undefined {
        assertWriteRootsUnchanged(initial, overlapping);
        return cleanup();
      },
    };
  }));
}

function assertWriteRootsUnchanged(before: SandboxGitControlSnapshot, roots: Iterable<string>): void {
  for (const root of roots) {
    const identity = before.roots.get(root);
    if (identity !== undefined && !sameGitEntry(identity, gitEntryIdentity(root))) throw new SandboxGitWriteRootChangedError();
  }
}

// Linux cannot deny an absent name without creating a host mountpoint. The policy captured the names that were absent; those that appeared during the invocation are quarantined. Absence is not process provenance: external concurrent writers must coordinate these names. Pre-existing entries and replaced roots survive.
export async function prepareSandboxBareRepositoryCleanup(
  writeRoots: readonly string[], commandId: string, initial: SandboxGitControlSnapshot,
): Promise<() => string | undefined> {
  if (writeRoots.length === 0) return () => undefined;
  return prepareGitControlSweep(restrictSandboxGitControlSnapshot(initial, writeRoots), commandId);
}

async function prepareGitControlSweep(before: SandboxGitControlSnapshot, commandId: string): Promise<() => string | undefined> {
  const quarantine = await createSandboxQuarantine(commandId);
  let swept = false;
  return () => {
    if (swept) return quarantine.notice();
    swept = true;
    assertWriteRootsUnchanged(before, before.roots.keys());
    const replaced = [...before.markers].filter(([marker, identity]) => identity !== undefined && !sameGitEntry(identity, gitEntryIdentity(marker)))
      .map(([marker]) => marker);
    for (const [store, identity] of before.stores) {
      if (identity !== undefined && !sameGitEntry(identity, gitEntryIdentity(store)) && !replaced.some(marker => isGrantPathWithin(marker, store))) {
        throw new Error("Sandbox Git metadata store identity changed during invocation");
      }
    }
    const withoutHead = new Set([...before.bareRoots].filter(root => gitEntryIdentity(join(root, "HEAD")) === undefined).map(root => join(root, "hooks")));
    const added = [...before.containers].filter(([container]) => gitEntryIdentity(container)?.kind === "directory")
      .flatMap(([container, names]) => readdirSync(container).filter(name => !names.has(name)).map(name => join(container, name)));
    const appeared = [...replaced, ...before.absent, ...added].filter(path => !withoutHead.has(path) && gitEntryIdentity(path) !== undefined);
    const moved: string[] = [];
    try {
      for (const path of appeared.sort((left, right) => left.split(sep).length - right.split(sep).length)) {
        if (moved.some(parent => isGrantPathWithin(parent, path))) continue;
        const parent = dirname(path);
        const parentIdentity = before.stores.get(parent) ?? before.roots.get(parent) ?? gitEntryIdentity(parent);
        // A missing parent means the entry went with it (a concurrent writer in a shared root removed the repository); nothing remains to quarantine.
        if (!parentIdentity) continue;
        if (before.isPathExcluded?.(path, true)) throw new Error("Sandbox Git quarantine would include a protected path");
        quarantine.move(path, parentIdentity);
        moved.push(path);
      }
    } catch (error) {
      const notice = quarantine.notice();
      if (!notice || errorMessage(error).includes(notice)) throw error;
      throw new Error(`${errorMessage(error)}\n${notice}`, { cause: error });
    }
    return quarantine.notice();
  };
}
