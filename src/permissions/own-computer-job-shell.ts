/** What the shell of a job from another of the owner's computers can read on this one: its folder, and what programs need to run. */
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { policyHomeAnchors } from "../shared/policy-home.js";
import { isGrantPathWithin } from "./sandbox-write-policy.js";
import { baseAllowedDirectories } from "./base-allowed-directories.js";
import { getUnattendedPathReadRoots } from "./os-sandbox.js";
import { holdJobShellProfile } from "./unattended-lane-registry.js";
import { registeredWorkspaceRoots } from "./workspace-authorized-roots.js";

/** Where a system mounts the disks a person adds. */
const MOUNTS: Partial<Record<NodeJS.Platform, readonly string[]>> = { darwin: ["/Volumes"], linux: ["/media", "/mnt"] };

/** Hold what the system itself runs from, so a folder below one of them does not close it. */
const SYSTEM_FOLDERS = new Set(["/opt", "/usr", "/var", "/private", "/private/var"]);

/** What lies around the folder, such as the repository it is part of. */
function foldersAround(folder: string): string[] {
  const above: string[] = [];
  for (let at = dirname(folder); dirname(at) !== at; at = dirname(at)) if (!SYSTEM_FOLDERS.has(at)) above.push(at);
  return above;
}

/** Programs a PATH folder of Node only links to, such as npm. No other link is followed: `~/.local/bin` would open all of `~/.local/share`. */
function nodePrograms(bin: string): string[] {
  const modules = join(dirname(bin), "lib", "node_modules");
  return basename(bin) === "bin" && existsSync(modules) ? [modules] : [];
}

export function holdJobShellToFolder(sessionId: string, folder: string, platform = process.platform): () => void {
  const homes = policyHomeAnchors();
  // The home folder is closed, so programs installed in it need their folder back. The ordinary shell reads them on macOS and Linux,
  // where its container starts from the whole disk. On Windows it starts from nothing: each command there is given the install folders of
  // Node, Bun and Python, in a job too, and a job gets no more than that.
  const toolchainReadRoots = platform === "win32" ? []
    : getUnattendedPathReadRoots(homes, process.env.PATH ?? "").flatMap((bin) => [bin, ...nodePrograms(bin)]);
  const elsewhere = [...foldersAround(folder), ...homes, ...homes.map((home) => dirname(home)), ...registeredWorkspaceRoots().map(({ path }) => path), ...baseAllowedDirectories(), ...(MOUNTS[process.platform] ?? [])];
  return holdJobShellProfile(sessionId, {
    readRoots: [folder, ...toolchainReadRoots], writeRoots: [folder], toolchainReadRoots,
    // A project inside the permitted folder is part of it.
    readDenyRoots: elsewhere.filter((root) => !isGrantPathWithin(folder, root)),
  });
}
