/** Manifest `runtimeDependencies`: strict shape, the platform artifact, its seal key and its origin.
 * Kept free of filesystem and network imports: manifest validation loads it at startup. */
import { canonicalStringify } from "../../shared/canonical-json.js";
import { sha256Hex, SHA256_HEX } from "../../lib/hex-digest-equal.js";
import { isRecord } from "../../shared/is-record.js";
import { compareSemver, isSemver } from "../../shared/semver-compare.js";
import { canonicalZipEntryPathIdentity, sanitizeArchiveEntryPath } from "../zip-entry-path.js";
import type {
  PluginDependencyArtifact,
  PluginDependencyPlatform,
  PluginRuntimeDependencyDeclaration,
} from "../public-contract.js";
import { PluginDependencyError } from "./errors.js";

/** The first app release that installs runtime dependencies; older hosts reject the manifest key. */
const RUNTIME_DEPENDENCIES_FIRST_APP_VERSION = "0.17.0";

const PLUGIN_DEPENDENCY_PLATFORMS: readonly PluginDependencyPlatform[] = Object.freeze([
  "win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64",
]);

const MAX_DEPENDENCIES = 16;
const MAX_EXECUTABLES = 32;
const MAX_STRIP_COMPONENTS = 8;
const DEPENDENCY_ID = /^[a-z][a-z0-9_]{0,31}$/;
const EXECUTABLE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const ARCHIVES: ReadonlySet<string> = new Set(["zip", "tar.gz", "tar.xz", "file"]);
const DECLARATION_KEYS: ReadonlySet<string> = new Set(["id", "license", "sourceUrl", "artifacts", "optional"]);
const ARTIFACT_KEYS: ReadonlySet<string> = new Set(["url", "sha256", "size", "archive", "stripComponents", "executables"]);

function httpsUrlProblem(value: unknown, where: string): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return `${where} must be an https URL of at most 2048 characters`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${where} is not a URL`;
  }
  if (url.protocol !== "https:") return `${where} must use https`;
  if (url.username || url.password) return `${where} must not carry credentials`;
  return null;
}

function unknownKey(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(record).find((key) => !allowed.has(key));
}

function artifactProblem(value: unknown, where: string): string | null {
  if (!isRecord(value)) return `${where} must be an object`;
  const extra = unknownKey(value, ARTIFACT_KEYS);
  if (extra !== undefined) return `${where}.${extra} is not a known key`;
  const url = httpsUrlProblem(value.url, `${where}.url`);
  if (url) return url;
  if (typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256)) return `${where}.sha256 must be 64 lower-case hex digits`;
  if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size <= 0) return `${where}.size must be a positive integer`;
  if (typeof value.archive !== "string" || !ARCHIVES.has(value.archive)) return `${where}.archive must be zip, tar.gz, tar.xz or file`;
  if (value.stripComponents !== undefined) {
    if (value.archive === "file") return `${where}.stripComponents does not apply to a file artifact`;
    if (typeof value.stripComponents !== "number" || !Number.isInteger(value.stripComponents)
      || value.stripComponents < 0 || value.stripComponents > MAX_STRIP_COMPONENTS) {
      return `${where}.stripComponents must be an integer from 0 to ${MAX_STRIP_COMPONENTS}`;
    }
  }
  if (!isRecord(value.executables)) return `${where}.executables must be an object`;
  const executables = Object.entries(value.executables);
  if (executables.length === 0 || executables.length > MAX_EXECUTABLES) return `${where}.executables must name 1 to ${MAX_EXECUTABLES} executables`;
  if (value.archive === "file" && executables.length !== 1) return `${where}.executables of a file artifact must name exactly one executable`;
  const identities = new Set<string>();
  for (const [name, relPath] of executables) {
    if (!EXECUTABLE_NAME.test(name)) return `${where}.executables key "${name}" must match ${EXECUTABLE_NAME.source}`;
    if (typeof relPath !== "string") return `${where}.executables.${name} must be a relative path`;
    try {
      if (sanitizeArchiveEntryPath("runtimeDependencies", relPath) !== relPath || relPath.endsWith("/")) throw new Error("not a file path");
    } catch (error) {
      return `${where}.executables.${name} is not a portable relative file path (${(error as Error).message})`;
    }
    const identity = canonicalZipEntryPathIdentity(relPath);
    if (identities.has(identity)) return `${where}.executables.${name} repeats another executable's path`;
    identities.add(identity);
  }
  return null;
}

function declarationProblem(value: unknown, where: string): string | null {
  if (!isRecord(value)) return `${where} must be an object`;
  const extra = unknownKey(value, DECLARATION_KEYS);
  if (extra !== undefined) return `${where}.${extra} is not a known key`;
  if (typeof value.id !== "string" || !DEPENDENCY_ID.test(value.id)) return `${where}.id must match ${DEPENDENCY_ID.source}`;
  if (typeof value.license !== "string" || value.license.trim().length === 0 || value.license.length > 256) {
    return `${where}.license must be a non-empty SPDX expression of at most 256 characters`;
  }
  const source = httpsUrlProblem(value.sourceUrl, `${where}.sourceUrl`);
  if (source) return source;
  if (value.optional !== undefined && typeof value.optional !== "boolean") return `${where}.optional must be a boolean`;
  if (!isRecord(value.artifacts)) return `${where}.artifacts must be an object keyed by OS and architecture`;
  const keys = Object.keys(value.artifacts);
  if (keys.length === 0) return `${where}.artifacts must declare at least one platform`;
  for (const key of keys) {
    if (!(PLUGIN_DEPENDENCY_PLATFORMS as readonly string[]).includes(key)) {
      return `${where}.artifacts.${key} is not one of ${PLUGIN_DEPENDENCY_PLATFORMS.join(", ")}`;
    }
    const problem = artifactProblem(value.artifacts[key], `${where}.artifacts.${key}`);
    if (problem) return problem;
  }
  return null;
}

/** Null when the declaration is absent or valid; otherwise the first problem, naming its path. */
export function runtimeDependenciesProblem(value: unknown, minAppVersion: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DEPENDENCIES) {
    return `runtimeDependencies must be an array of 1 to ${MAX_DEPENDENCIES} declarations`;
  }
  const ids = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const problem = declarationProblem(value[index], `runtimeDependencies[${index}]`);
    if (problem) return problem;
    const id = (value[index] as { id: string }).id;
    if (ids.has(id)) return `runtimeDependencies[${index}].id "${id}" is declared twice`;
    ids.add(id);
  }
  if (typeof minAppVersion !== "string" || !isSemver(minAppVersion)
    || compareSemver(minAppVersion, RUNTIME_DEPENDENCIES_FIRST_APP_VERSION) < 0) {
    return `runtimeDependencies needs requires.minAppVersion "${RUNTIME_DEPENDENCIES_FIRST_APP_VERSION}" or newer, the first release that installs them`;
  }
  return null;
}

/** The validated declaration list; a manifest that passed validation never throws here. */
export function declaredRuntimeDependencies(manifest: { runtimeDependencies?: unknown; requires?: { minAppVersion?: unknown } }): readonly PluginRuntimeDependencyDeclaration[] {
  const problem = runtimeDependenciesProblem(manifest.runtimeDependencies, manifest.requires?.minAppVersion);
  if (problem) throw new PluginDependencyError("dependency-declaration-invalid", problem);
  return (manifest.runtimeDependencies as PluginRuntimeDependencyDeclaration[] | undefined) ?? [];
}

/** The artifact key of this process, or null on an OS or architecture no artifact can name. */
export function currentDependencyPlatform(platform: string = process.platform, arch: string = process.arch): PluginDependencyPlatform | null {
  const key = `${platform}-${arch}`;
  return (PLUGIN_DEPENDENCY_PLATFORMS as readonly string[]).includes(key) ? key as PluginDependencyPlatform : null;
}

export interface SelectedDependencyArtifact {
  declaration: PluginRuntimeDependencyDeclaration;
  platform: PluginDependencyPlatform;
  artifact: PluginDependencyArtifact;
  sealKey: string;
  origin: string;
}

export type DependencySelection =
  | { kind: "artifact"; selected: SelectedDependencyArtifact }
  | { kind: "unsupported"; declaration: PluginRuntimeDependencyDeclaration };

/** A missing platform key fails a required dependency; an optional one is only unavailable. */
export function selectDependencyArtifact(
  declaration: PluginRuntimeDependencyDeclaration,
  platform: PluginDependencyPlatform | null,
): DependencySelection {
  const artifact = platform === null ? undefined : declaration.artifacts[platform];
  if (artifact === undefined || platform === null) {
    if (declaration.optional === true) return { kind: "unsupported", declaration };
    throw new PluginDependencyError(
      "dependency-platform-unsupported",
      `dependency "${declaration.id}" declares no artifact for ${platform ?? `${process.platform}-${process.arch}`}`,
    );
  }
  return { kind: "artifact", selected: { declaration, platform, artifact, sealKey: dependencySealKey(artifact), origin: dependencyOrigin(artifact) } };
}

/** Hash of the whole artifact entry: equal archives that extract to different trees get different roots. */
export function dependencySealKey(artifact: PluginDependencyArtifact): string {
  return sha256Hex(canonicalStringify({
    url: artifact.url,
    sha256: artifact.sha256,
    size: artifact.size,
    archive: artifact.archive,
    stripComponents: artifact.stripComponents ?? 0,
    executables: artifact.executables,
  }));
}

/** The declared URL's host, lower case; redirect hops never count. */
function dependencyOrigin(artifact: Pick<PluginDependencyArtifact, "url">): string {
  return new URL(artifact.url).host.toLowerCase();
}

/** Dependency id to origin for the current platform; dependencies without an artifact there have none. */
export function dependencyOriginFingerprint(
  declarations: readonly PluginRuntimeDependencyDeclaration[],
  platform: PluginDependencyPlatform | null,
): Readonly<Record<string, string>> {
  const fingerprint: Record<string, string> = {};
  if (platform === null) return fingerprint;
  for (const declaration of declarations) {
    const artifact = declaration.artifacts[platform];
    if (artifact !== undefined) fingerprint[declaration.id] = dependencyOrigin(artifact);
  }
  return fingerprint;
}

/** An approval covers the previous download hosts and the complete staged declarations on this platform. */
export function dependencyReviewDigest(previous: Readonly<Record<string, string>>, declarations: readonly PluginRuntimeDependencyDeclaration[]): string {
  return sha256Hex(canonicalStringify({ previous, declarations, platform: currentDependencyPlatform() }));
}

export interface DependencyOriginChange {
  dependencyId: string;
  before: string | null;
  after: string;
}

/**
 * Origin changes between an installed fingerprint and a new one. A dependency whose host changed is a change; a new dependency is a
 * change unless its host is one the installed set already used; a removed dependency is not.
 */
export function dependencyOriginChanges(
  installed: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): DependencyOriginChange[] {
  const knownHosts = new Set(Object.values(installed));
  const changes: DependencyOriginChange[] = [];
  for (const [dependencyId, after] of Object.entries(next).sort(([a], [b]) => a.localeCompare(b))) {
    const before = Object.hasOwn(installed, dependencyId) ? installed[dependencyId] : null;
    if (before === after) continue;
    if (before === null && knownHosts.has(after)) continue;
    changes.push({ dependencyId, before, after });
  }
  return changes;
}
