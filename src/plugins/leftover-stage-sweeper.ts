/** Clear the unpacked versions that an install or update left behind when the app quit before its commit. */

import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { discardMarketplaceScratch } from "../marketplace/content/removal.js";
import { UUID_SOURCE } from "../shared/uuid.js";
import { tombstoneAndDeferredRemove } from "./installed-entry-fs.js";
import { assertSafeArtifactSlug } from "./plugin-id.js";
import { assertPayloadOnlyPluginTree } from "./plugin-storage-layout.js";

const log = createLogger("plugins/leftover-stage-sweeper");

/** Named by PluginArtifactStore. Its `.old-` directories are not listed: one can be the only copy of a version. */
const STAGE_NAME = new RegExp(`^\\.(.+)\\.stage-${UUID_SOURCE}$`);

function isStageName(name: string): boolean {
  const slug = STAGE_NAME.exec(name)?.[1];
  if (slug === undefined) return false;
  try {
    return assertSafeArtifactSlug(slug) === slug;
  } catch {
    return false;
  }
}

/**
 * Boot only, before the first install or update: every stage found then is a leftover, and later stages have other names.
 * Returns the start of the removal, for when no boot step lists the install root any more. The removal never rejects
 * and need not be awaited; a leftover it cannot remove stays for the next boot.
 */
export async function sweepLeftoverStageDirs(
  installRoot: string,
  ownsHostInstance: () => boolean,
): Promise<() => Promise<void>> {
  const removable: string[] = [];
  let entries: Dirent[] = [];
  try {
    if (ownsHostInstance()) entries = readdirSync(installRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const keep = (name: string, error: unknown): void =>
    log.warn({ name, err: errorMessage(error) }, "leftover install stage could not be removed");
  for (const entry of entries) {
    if (!isStageName(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const path = join(installRoot, entry.name);
    if (entry.isDirectory() && !(await isPayloadOnly(path))) {
      // A confined child may have written here, so only the tombstone sweep may delete it.
      await tombstoneAndDeferredRemove(path, installRoot, { deferRemoval: false }).catch((error) => keep(entry.name, error));
    } else {
      removable.push(entry.name);
    }
  }
  return async () => {
    for (const name of removable) {
      await discardMarketplaceScratch(join(installRoot, name)).catch((error) => keep(name, error));
    }
  };
}

async function isPayloadOnly(path: string): Promise<boolean> {
  return assertPayloadOnlyPluginTree(path).then(() => true, () => false);
}
