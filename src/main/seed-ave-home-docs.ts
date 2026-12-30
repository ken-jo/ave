import {
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { basename, join, dirname, parse as parsePath } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { retryOnFileLock } from "../lib/transient-fs-lock-retry.js";
import { fileURLToPath } from "node:url";
import { AGENTS_DOC_NAME, aveHome } from "../shared/ave-home.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { publishAgentsMdSnapshot, readAgentsMdSnapshot, writeAgentsMdSnapshot, type AgentsMdSnapshot } from "../shared/agents-md-store.js";
import { isPendingAgentsMdEdit, type AgentsMdRefreshStatus } from "../shared/agents-md-contract.js";
import { formatManagedAgentsBlock, inspectAgentsMarkers } from "../shared/managed-agents-markers.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { getConfiguredHostResources } from "./host-resources.js";
import { AveHomeInputSizeLimitError, AveHomeTrustReviewError, batchAveHomeInputWritesSync, readAveHomeInputSync, writeAveHomeInputFileSync } from "../shared/ave-home-trust.js";
import { bindAveHomeFilesSync } from "../shared/ave-home-authority.js";
import { FileLockReleaseError } from "../lib/with-file-lock.js";

export interface AveHomeDocUpgradeMarker {
  sourcePath: string;
  markerPath: string;
}

const UPGRADE_MARKER_DOC_DIRS = ["skills", "prompts"] as const;

interface SeedOneOptions {
  upgradePolicy: "marker" | "seed-only";
}

interface SeededAveHomeDocs {
  seeded: string[];
  upgraded: string[];
  agentsRefreshStatus: AgentsMdRefreshStatus | null;
}

let agentsRefreshStatus: AgentsMdRefreshStatus | null = null;

export function getAgentsRefreshStatus(): AgentsMdRefreshStatus | null {
  return agentsRefreshStatus;
}

function prepareAgentsMdRefresh(
  target: string,
  approvedHash?: string,
): { snapshot: AgentsMdSnapshot; next: string } | AgentsMdRefreshStatus | null {
  const source = resolvePackagedResource(AGENTS_DOC_NAME);
  if (source === null) return "invalid-package";
  let packaged: Buffer;
  try {
    packaged = readFileSync(source);
  } catch {
    return "invalid-package";
  }
  const body = packaged.toString("utf8");
  if (!Buffer.from(body, "utf8").equals(packaged) || !body.trim() || body.includes("\0") || /\r(?!\n)/.test(body)
    || inspectAgentsMarkers(body).kind !== "unmarked") return "invalid-package";

  try {
    const snapshot = readAgentsMdSnapshot(target, approvedHash);
    if (snapshot === null) {
      return isPendingAgentsMdEdit(readAveHomeInputSync(target, { requireRegularFile: true })) ? "pending-review" : "blocked";
    }
    const { text } = snapshot;
    const block = inspectAgentsMarkers(text);
    if (block.kind === "invalid") return "invalid-markers";
    const build = getAveAppVersion();
    if (block.kind === "managed" && block.build === build) return null;

    const start = block.kind === "managed" ? block.start : Number(text.startsWith("\ufeff"));
    const end = block.kind === "managed" ? block.end : start;
    const newline = block.kind === "managed" ? block.newline : "\n";
    const endNewline = block.kind === "managed" && block.endNewline === "" ? "" : newline;
    const replacement = formatManagedAgentsBlock(build, body, newline, endNewline);
    if (inspectAgentsMarkers(replacement).kind !== "managed") return "invalid-package";
    return { snapshot, next: text.slice(0, start) + replacement + text.slice(end) };
  } catch (error) {
    return error instanceof AveHomeInputSizeLimitError ? "too-large" : "blocked";
  }
}

export async function approveHomeTrustAndRefreshAgents(
  approve: (refresh: (path: string, hash: string) => boolean) => Promise<number>,
): Promise<number> {
  try {
    return await approve((target, hash) => {
      const prepared = prepareAgentsMdRefresh(target, hash);
      if (prepared === null || typeof prepared === "string") {
        agentsRefreshStatus = prepared;
        return false;
      }
      const result = publishAgentsMdSnapshot(target, prepared.snapshot, prepared.next, hash);
      if (result === "changed") throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
      agentsRefreshStatus = result === "written" ? null : result;
      return result === "written" || result === "cleanup-warning" || result === "durability-warning";
    });
  } catch (error) {
    if (error instanceof FileLockReleaseError && typeof error.result === "number") {
      agentsRefreshStatus ??= "durability-warning";
      return error.result;
    }
    throw error;
  }
}

// Refresh the home instructions before consumers load them. Agent profiles are seed-only.
export async function seedAveHomeDocs(): Promise<SeededAveHomeDocs> {
  const result: SeededAveHomeDocs = { seeded: [], upgraded: [], agentsRefreshStatus: null };
  const home = aveHome();

  try {
    bindAveHomeFilesSync(home).mkdir(home, { recursive: true, mode: 0o700 });
  } catch {
    agentsRefreshStatus = result.agentsRefreshStatus = "blocked";
    return result;
  }

  const target = join(home, AGENTS_DOC_NAME);
  const prepared = prepareAgentsMdRefresh(target);
  const refresh = typeof prepared === "object" && prepared !== null
    ? await writeAgentsMdSnapshot(target, prepared.snapshot, prepared.next)
    : prepared;
  agentsRefreshStatus = result.agentsRefreshStatus = refresh === "written" ? null : refresh;
  // Finish each trust batch before giving the host a turn. Never suspend an atomic write.
  for (const subdir of ["agents", ...UPGRADE_MARKER_DOC_DIRS]) {
    const before = result.seeded.length + result.upgraded.length;
    await seedDir(home, subdir, result, { upgradePolicy: subdir === "agents" ? "seed-only" : "marker" });
    if (result.seeded.length + result.upgraded.length > before) await yieldToHost();
  }
  return result;
}

export function listAveHomeDocUpgradeMarkers(home = aveHome()): AveHomeDocUpgradeMarker[] {
  const markers: AveHomeDocUpgradeMarker[] = [];
  for (const subdir of UPGRADE_MARKER_DOC_DIRS) {
    const dir = join(home, subdir);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const entry of entries) {
      if (!isUpgradeMarkerName(entry)) continue;
      const markerPath = join(subdir, entry);
      markers.push({
        markerPath,
        sourcePath: sourcePathForUpgradeMarker(markerPath),
      });
    }
  }
  return markers.sort((a, b) => a.markerPath.localeCompare(b.markerPath));
}

function isUpgradeMarkerName(name: string): boolean {
  const markerIndex = name.indexOf(".md.new");
  if (markerIndex === -1) return false;
  const suffix = name.slice(markerIndex + ".md.new".length);
  return suffix === "" || suffix.startsWith(".");
}

function sourcePathForUpgradeMarker(markerPath: string): string {
  const markerIndex = markerPath.indexOf(".new");
  return markerIndex === -1 ? markerPath : markerPath.slice(0, markerIndex);
}

// Use the shared marker grammar for both undated and dated siblings so listing and duplicate detection agree.
function upgradeMarkerPathsFor(home: string, filename: string): string[] {
  const target = join(home, filename);
  const dir = dirname(target);
  const sourceName = basename(target);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if (isMissingPathError(err)) return [];
    throw err;
  }
  return entries
    .filter(
      (entry) =>
        isUpgradeMarkerName(entry) && sourcePathForUpgradeMarker(entry) === sourceName,
    )
    .map((entry) => join(dir, entry));
}

// A marker the user merged between the directory listing and this read is simply gone.
function readMarkerIfPresent(markerPath: string): Buffer | null {
  try {
    return readFileSync(markerPath);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

function seedOne(
  home: string,
  filename: string,
  packagedSource: string,
  result: { seeded: string[]; upgraded: string[] },
  options: SeedOneOptions,
): void {
  const target = join(home, filename);
  const present = existsSync(target);
  // Seed-only documents never offer upgrades. An installed copy needs no template read.
  if (present && options.upgradePolicy === "seed-only") return;

  // Read the packaged template once and compare against that snapshot, avoiding path check/read races.
  let packagedBuf: Buffer;
  try {
    packagedBuf = readFileSync(packagedSource);
  } catch (err) {
    console.warn(`[seed-ave-home-docs] failed to read packaged ${filename}:`, err);
    return;
  }

  if (!present) {
    try {
      // COPYFILE_EXCL closes the TOCTOU window between existsSync and the write: if another process (concurrent boot from a second app instance, background
      // sync agent) lands a file in the gap, this throws EEXIST and we honor their write rather than clobbering it.
      // The exclusive write of the packaged bytes read above is recorded in the home content trust manifest with their hash.
      writeAveHomeInputFileSync(target, packagedBuf, { flag: "wx", mode: 0o600 });
      enforceUserFileMode(target);
      result.seeded.push(filename);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
      throw err;
    }
    return;
  }

  const upgradeTarget = join(home, `${filename}.new`);

  // Offer only a packaged version that differs from the live file and previously offered versions.
  try {
    // Byte-identical content is an idempotent no-op even when this platform cannot safely perform an in-place path replacement. This read may follow a
    // user-owned symlink, but it never writes through it.
    let observedBuf: Buffer | null = null;
    try {
      observedBuf = readFileSync(target);
    } catch {
      // Non-regular or transiently unavailable targets continue to the fail-closed `.new` path below.
    }
    if (observedBuf?.equals(packagedBuf)) return;

    // Never overwrite pending offers; compare every sibling so each packaged version is offered only once.
    const markerPaths = upgradeMarkerPathsFor(home, filename);
    for (const markerPath of markerPaths) {
      const markerBuf = readMarkerIfPresent(markerPath);
      if (markerBuf?.equals(packagedBuf)) return;
    }

    // The undated name is the stable one this doc's pending upgrade is surfaced under; while an older offer still holds it, a newer version lands beside it
    // under a timestamp so neither offer is lost.
    const offerTarget = markerPaths.includes(upgradeTarget)
      ? join(home, `${filename}.new.${new Date().toISOString().replace(/[:.]/g, "-")}`)
      : upgradeTarget;
    writeAveHomeInputFileSync(offerTarget, packagedBuf, { flag: "wx", mode: 0o600 });
    enforceUserFileMode(offerTarget);
    result.upgraded.push(filename);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

// Storage-namespace rule: files under `~/.ave/` are 0o600 (user-only). On Windows chmod is effectively a no-op — wrap so the seed continues to succeed
// there instead of treating the platform mismatch as a fatal error.
function enforceUserFileMode(target: string): void {
  try {
    bindAveHomeFilesSync(target).chmod(target, 0o600);
  } catch {
    // Windows / non-POSIX filesystem — best effort only.
  }
}

// Seed every `*.md` file from a packaged resource subdirectory into the matching `~/.ave/<subdir>/` location. The caller chooses whether existing
// divergent user files get a non-clobbering `.new` marker or stay seed-only.
async function seedDir(
  home: string,
  subdir: string,
  result: { seeded: string[]; upgraded: string[] },
  options: SeedOneOptions,
): Promise<void> {
  const packagedDir = resolvePackagedResource(subdir);
  if (packagedDir === null) {
    // No packaged templates for this subdir — fine for early dev tree, just skip.
    return;
  }

  const targetDir = join(home, subdir);
  try {
    bindAveHomeFilesSync(targetDir).mkdir(targetDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.warn(`[seed-ave-home-docs] failed to ensure dir ${subdir}:`, err);
    return;
  }

  let entries: string[];
  try {
    entries = readdirSync(packagedDir);
  } catch (err) {
    console.warn(`[seed-ave-home-docs] failed to scan ${subdir}:`, err);
    return;
  }

  // Leave the synchronous batch before sleeping. Recheck only the interrupted file,
  // without replaying completed seeds or replacing a user's newly installed copy.
  let index = 0;
  while (index < entries.length) {
    try {
      await retryOnFileLock(async () => batchAveHomeInputWritesSync(() => {
        for (; index < entries.length; index++) {
          const entry = entries[index];
          if (!entry.toLowerCase().endsWith(".md")) continue;
          seedOne(home, join(subdir, entry), join(packagedDir, entry), result, options);
        }
      }));
    } catch (error) {
      console.warn(`[seed-ave-home-docs] failed to seed ${join(subdir, entries[index])}:`, error);
      index++;
    }
  }
}

function resolvePackagedResource(name: string): string | null {
  const resourceRoot = getConfiguredHostResources()?.resourcePath;
  if (resourceRoot !== undefined) {
    const packaged = join(resourceRoot, name);
    return existsSync(packaged) ? packaged : null;
  }

  // Resolve resources by walking ancestors of this module, never cwd or getAppPath, which desktop launchers can redirect.
  const root = packagedResourceRoot();
  if (root === null) return null;
  const dev = join(root, "resources", name);
  return existsSync(dev) ? dev : null;
}

// Resolve the resource-bearing ancestor once per process; genuine absence returns null and skips seeding.
let cachedResourceRoot: string | null | undefined;
function packagedResourceRoot(): string | null {
  // Explicit override anchor: lets the unit test (and any out-of-tree packaging layout) point the resolver at a known root WITHOUT mutating process.cwd()
  // or the module location. Not cached — the test sets a fresh fixtures root per case via `beforeEach`.
  const override = process.env.AVE_RESOURCE_ROOT?.trim();
  if (override) {
    return existsSync(join(override, "resources", "skills")) ? override : null;
  }

  if (cachedResourceRoot !== undefined) return cachedResourceRoot;
  let dir = dirname(fileURLToPath(import.meta.url));
  const fsRoot = parsePath(dir).root;
  for (;;) {
    if (existsSync(join(dir, "resources", "skills"))) {
      cachedResourceRoot = dir;
      return dir;
    }
    if (dir === fsRoot) break;
    dir = dirname(dir);
  }
  cachedResourceRoot = null;
  return null;
}
