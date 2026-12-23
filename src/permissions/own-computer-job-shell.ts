/** What the shell of a job from another of the owner's computers can read on this one: its folder, and what programs need to run. */
import { dirname } from "node:path";
import { policyHomeAnchors } from "../shared/policy-home.js";
import { isGrantPathWithin } from "./sandbox-write-policy.js";
import { baseAllowedDirectories } from "./base-allowed-directories.js";
import { getUnattendedPathReadRoots } from "./os-sandbox.js";
import { holdJobShellProfile } from "./unattended-lane-registry.js";
import { registeredWorkspaceRoots } from "./workspace-authorized-roots.js";

/** Where a system mounts the disks a person adds. */
const MOUNTS: Partial<Record<NodeJS.Platform, readonly string[]>> = { darwin: ["/Volumes"], linux: ["/media", "/mnt"] };

export function holdJobShellToFolder(sessionId: string, folder: string): () => void {
  const homes = policyHomeAnchors();
  const toolchainReadRoots = getUnattendedPathReadRoots(homes, process.env.PATH ?? "");
  const elsewhere = [...homes, ...homes.map((home) => dirname(home)), ...registeredWorkspaceRoots().map(({ path }) => path), ...baseAllowedDirectories(), ...(MOUNTS[process.platform] ?? [])];
  return holdJobShellProfile(sessionId, {
    readRoots: [folder, ...toolchainReadRoots], writeRoots: [folder], toolchainReadRoots,
    // A project inside the permitted folder is part of it.
    readDenyRoots: elsewhere.filter((root) => !isGrantPathWithin(root, folder)),
  });
}
