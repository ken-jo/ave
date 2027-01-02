import { removeMarketplacePath } from "../marketplace/content/removal.js";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { PluginContributionDeclaration, PluginManifest } from "./types.js";
import { verifyInstallReceiptRaw, type LocalCaptureBinding } from "./plugin-install-receipt.js";
import { canonicalZipEntryPathIdentity } from "./zip-entry-path.js";
import { assertPayloadOnlyPluginTree } from "./plugin-storage-layout.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { parseAgentPluginRoutineTemplates, parsePackagePrompt } from "../marketplace/content/agent-plugin-components.js";

const log = createLogger("plugin-contributions");

/** Contributions may extend agent actions, never who may address the agent; channel-shaped additions change the security boundary. */
type PluginContributionKind = "skill" | "hook" | "mcpServer" | "prompt" | "routineTemplate";
type PluginArchiveMemberKind = "file" | "directory" | "symlink" | "hardlink" | "device" | "other";

export interface PluginArchiveMember {
  path: string;
  kind: PluginArchiveMemberKind;
}

interface PluginContributionIdentity {
  ownerPluginId: string;
  ownerVersion: string;
  kind: PluginContributionKind;
  localId: string;
}

export interface ResolvedPluginContribution extends PluginContributionIdentity {
  path: string;
}

interface MaterializedContributionFile {
  path: string;
  content: string;
  sha256: string;
}

export interface MaterializedPluginContribution extends ResolvedPluginContribution {
  fingerprint: string;
  files: readonly MaterializedContributionFile[];
}

const LOCAL_ID_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_DECLARATIONS_PER_KIND = 64;
const AMBIGUOUS_PERCENT_ENCODING_RE = /%(?:2e|2f|5c)/i;
const TEMPORARY_GENERATION_NAME = /^\.[a-f0-9]{64}\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/u;

export class PluginContributionError extends Error {
  constructor(
    readonly code: string,
    readonly pluginId: string,
    readonly contribution: string,
    readonly safePath?: string,
  ) {
    super(`[plugin:${pluginId}] contribution '${contribution}' failed ${code}${safePath ? `: ${safePath}` : ""}`);
    this.name = "PluginContributionError";
  }
}

function fail(code: string, pluginId: string, contribution: string, safePath?: string): never {
  throw new PluginContributionError(code, pluginId, contribution, safePath);
}

export function normalizePluginContributionPath(
  pluginId: string,
  contribution: string,
  input: string,
): string {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > 512 ||
    input !== input.normalize("NFC") ||
    input.includes("\0") ||
    /[\u0000-\u001f\u007f]/.test(input) ||
    input.includes("\\") ||
    input.startsWith("/") ||
    input.startsWith("//") ||
    /^[A-Za-z]:/.test(input) ||
    isAbsolute(input) ||
    AMBIGUOUS_PERCENT_ENCODING_RE.test(input)
  ) {
    // Do not echo an absolute host path (or control-bearing input) into logs.
    fail("invalid_path", pluginId, contribution);
  }
  const segments = input.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    fail("invalid_path_segment", pluginId, contribution, input);
  }
  const normalized = posix.normalize(input);
  if (normalized !== input || normalized === ".." || normalized.startsWith("../")) {
    fail("path_escape", pluginId, contribution, input);
  }
  return normalized;
}

function declarationsFor(manifest: Pick<PluginManifest, "skills" | "hooks" | "mcpServers" | "prompts" | "routineTemplates">): Array<[PluginContributionKind, PluginContributionDeclaration[]]> {
  return [
    ["skill", manifest.skills ?? []],
    ["hook", manifest.hooks ?? []],
    ["mcpServer", manifest.mcpServers ?? []],
    ["prompt", manifest.prompts ?? []],
    ["routineTemplate", manifest.routineTemplates ?? []],
  ];
}

type ContributionManifest = Pick<
  PluginManifest,
  "id" | "version" | "skills" | "hooks" | "mcpServers" | "prompts" | "routineTemplates"
>;

export function resolvePluginContributionDeclarations(
  manifest: ContributionManifest,
): readonly ResolvedPluginContribution[] {
  const resolved: ResolvedPluginContribution[] = [];
  const pathOwners = new Map<string, string>();
  const localIdsByKind = new Map<PluginContributionKind, Set<string>>();
  for (const [kind, declarations] of declarationsFor(manifest)) {
    if (declarations.length > MAX_DECLARATIONS_PER_KIND) {
      fail("too_many_declarations", manifest.id, kind);
    }
    for (const declaration of declarations) {
      const label = `${kind}:${String(declaration?.id)}`;
      if (!declaration || !LOCAL_ID_RE.test(declaration.id) || declaration.id.length > 128) {
        fail("invalid_local_id", manifest.id, label);
      }
      const localIds = localIdsByKind.get(kind) ?? new Set<string>();
      if (localIds.has(declaration.id)) fail("duplicate_local_id", manifest.id, label);
      localIds.add(declaration.id);
      localIdsByKind.set(kind, localIds);
      const path = normalizePluginContributionPath(manifest.id, label, declaration.path);
      const collisionKey = canonicalZipEntryPathIdentity(path);
      for (const [existingPath, existingOwner] of pathOwners) {
        if (
          collisionKey === existingPath ||
          collisionKey.startsWith(`${existingPath}/`) ||
          existingPath.startsWith(`${collisionKey}/`)
        ) {
          fail("path_collision", manifest.id, label, `${path} conflicts with ${existingOwner}`);
        }
      }
      pathOwners.set(collisionKey, label);
      resolved.push(Object.freeze({
        ownerPluginId: manifest.id,
        ownerVersion: manifest.version,
        kind,
        localId: declaration.id,
        path,
      }));
    }
  }
  return Object.freeze(resolved);
}

function canonicalMemberPath(pluginId: string, rawPath: string): string {
  return normalizePluginContributionPath(pluginId, "archive", rawPath.replace(/\/$/, ""));
}

export function validatePluginContributionInventory(
  manifest: ContributionManifest,
  members: readonly PluginArchiveMember[],
): readonly ResolvedPluginContribution[] {
  const declarations = resolvePluginContributionDeclarations(manifest);
  const inventory = new Map<string, PluginArchiveMemberKind>();
  for (const member of members) {
    const path = canonicalMemberPath(manifest.id, member.path);
    const key = canonicalZipEntryPathIdentity(path);
    if (inventory.has(key)) fail("member_collision", manifest.id, "archive", path);
    if (member.kind === "symlink" || member.kind === "hardlink" || member.kind === "device" || member.kind === "other") {
      fail("unsupported_member_kind", manifest.id, "archive", path);
    }
    inventory.set(key, member.kind);
  }
  for (const declaration of declarations) {
    const key = canonicalZipEntryPathIdentity(declaration.path);
    if (declaration.kind === "skill") {
      const skillFile = canonicalZipEntryPathIdentity(`${declaration.path}/SKILL.md`);
      if (inventory.get(key) === "file") {
        fail("declared_directory_wrong_kind", manifest.id, `${declaration.kind}:${declaration.localId}`, declaration.path);
      }
      const hasDirectory = inventory.get(key) === "directory" || [...inventory.keys()].some((entry) => entry.startsWith(`${key}/`));
      if (!hasDirectory) fail("declared_directory_missing", manifest.id, `${declaration.kind}:${declaration.localId}`, declaration.path);
      if (inventory.get(skillFile) !== "file") fail("skill_entry_missing", manifest.id, `${declaration.kind}:${declaration.localId}`, `${declaration.path}/SKILL.md`);
    } else {
      if (inventory.get(key) === "directory") {
        fail("declared_file_wrong_kind", manifest.id, `${declaration.kind}:${declaration.localId}`, declaration.path);
      }
      if (inventory.get(key) !== "file") {
        fail("declared_file_missing", manifest.id, `${declaration.kind}:${declaration.localId}`, declaration.path);
      }
      const undeclaredChild = [...inventory.keys()].find((entry) => entry.startsWith(`${key}/`));
      if (undeclaredChild) {
        fail("undeclared_contribution_file", manifest.id, `${declaration.kind}:${declaration.localId}`, undeclaredChild);
      }
    }
  }
  return declarations;
}

async function inventoryInstalledRoot(root: string, pluginId: string): Promise<PluginArchiveMember[]> {
  const rootReal = await realpath(root);
  const members: PluginArchiveMember[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const absolute = resolve(dir, entry.name);
      const stat = await lstat(absolute);
      const path = relative(root, absolute).split(sep).join("/");
      if (stat.isSymbolicLink()) {
        members.push({ path, kind: "symlink" });
        continue;
      }
      const targetReal = await realpath(absolute);
      const rel = relative(rootReal, targetReal);
      if (rel.startsWith("..") || isAbsolute(rel)) fail("realpath_escape", pluginId, "archive", path);
      if (stat.isDirectory()) {
        members.push({ path, kind: "directory" });
        await walk(absolute);
      } else if (stat.isFile()) {
        members.push({ path, kind: stat.nlink > 1 ? "hardlink" : "file" });
      } else {
        members.push({ path, kind: "other" });
      }
    }
  }
  await walk(root);
  return members;
}

export async function materializePluginContributions(
  pluginRoot: string,
  manifest: ContributionManifest,
): Promise<readonly MaterializedPluginContribution[]> {
  const inventory = await inventoryInstalledRoot(pluginRoot, manifest.id);
  const declarations = validatePluginContributionInventory(manifest, inventory);
  const filePaths = inventory.filter((member) => member.kind === "file").map((member) => member.path);
  return materializeContributions(manifest, declarations, filePaths, (path) => readFile(resolve(pluginRoot, path)));
}

export async function materializeCapturedPluginText(
  manifest: ContributionManifest,
  files: readonly { path: string; data: Buffer }[],
): Promise<readonly MaterializedPluginContribution[]> {
  const declarations = validatePluginContributionInventory(manifest, files.map(({ path }) => ({ path, kind: "file" })));
  const byPath = new Map(files.map(({ path, data }) => [path, data]));
  return materializeContributions(manifest, declarations.filter(({ kind }) => kind === "skill" || kind === "prompt"),
    [...byPath.keys()], (path) => {
      const bytes = byPath.get(path);
      if (!bytes) throw new Error(`Captured contribution file is missing: ${path}`);
      return bytes;
    });
}

async function materializeContributions(
  manifest: ContributionManifest,
  declarations: readonly ResolvedPluginContribution[],
  filePaths: readonly string[],
  readBytes: (path: string) => Buffer | Promise<Buffer>,
): Promise<readonly MaterializedPluginContribution[]> {
  const output: MaterializedPluginContribution[] = [];
  for (const declaration of declarations) {
    const selected = declaration.kind === "skill"
      ? filePaths.filter((path) => path === declaration.path || path.startsWith(`${declaration.path}/`))
      : [declaration.path];
    const files: MaterializedContributionFile[] = [];
    for (const path of selected.sort()) {
      const bytes = await readBytes(path);
      if (declaration.kind === "prompt") {
        const basename = path.split("/").at(-1)?.replace(/\.md$/u, "");
        if (!path.endsWith(".md") || !basename) fail("invalid_prompt_path", manifest.id, `prompt:${declaration.localId}`, path);
        parsePackagePrompt(bytes, path, basename);
      } else if (declaration.kind === "routineTemplate") {
        parseAgentPluginRoutineTemplates(bytes, path);
      }
      files.push(Object.freeze({
        path,
        content: bytes.toString("utf8"),
        sha256: sha256Hex(bytes),
      }));
    }
    const fingerprint = createHash("sha256")
      .update(files.map((file) => `${file.path}\0${file.sha256}`).join("\n"))
      .digest("hex");
    output.push(Object.freeze({ ...declaration, fingerprint, files: Object.freeze(files) }));
  }
  return Object.freeze(output);
}

/** Copy only receipt-covered payload into immutable generation caches, excluding mutable state before executable projection. */
export async function materializePluginGenerationRoot(
  pluginRoot: string,
  cacheRoot: string,
  pluginId: string,
  generationId: string,
  receiptRaw: string,
  receiptPluginId: string = pluginId,
  localCapture?: LocalCaptureBinding,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(generationId)) throw new Error("plugin generation id must be a SHA-256 digest");
  let parsed: unknown;
  try {
    parsed = JSON.parse(receiptRaw) as unknown;
  } catch (error) {
    throw new Error(`plugin '${pluginId}' install receipt is not valid JSON: ${(error as Error).message}`);
  }
  const files = (parsed as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`plugin '${pluginId}' install receipt has no payload files`);
  }

  const generationsRoot = resolve(cacheRoot, pluginId, "generations");
  const finalRoot = resolve(generationsRoot, generationId);
  const finalPayload = resolve(finalRoot, "payload");
  const verifyPayload = (root: string) => localCapture
    ? verifyInstallReceiptRaw(receiptRaw, receiptPluginId, root, localCapture)
    : verifyInstallReceiptRaw(receiptRaw, receiptPluginId, root);
  try {
    const existing = await verifyPayload(finalPayload);
    if (existing.ok) {
      await sealRetainedGeneration(finalPayload);
      const sealed = await verifyPayload(finalPayload);
      if (!sealed.ok) {
        throw new Error(`plugin '${pluginId}' retained generation changed while sealing: ${sealed.reason}`);
      }
      return finalPayload;
    }
    await lstat(finalRoot);
    throw new Error(`plugin '${pluginId}' retained generation failed verification: ${existing.reason}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await bindAveHomeFiles(generationsRoot).mkdir(generationsRoot, { recursive: true, mode: 0o700 });
  const temporaryRoot = resolve(generationsRoot, `.${generationId}.${randomUUID()}.tmp`);
  const temporaryPayload = resolve(temporaryRoot, "payload");
  let failure: { error: unknown } | undefined;
  try {
    await bindAveHomeFiles(temporaryPayload).mkdir(temporaryPayload, { recursive: true, mode: 0o700 });
    const pluginRootReal = await realpath(pluginRoot);
    for (const entry of files) {
      const path = (entry as { path?: unknown } | null)?.path;
      if (typeof path !== "string") throw new Error(`plugin '${pluginId}' install receipt contains an invalid path`);
      const relativePath = normalizePluginContributionPath(pluginId, `receipt:${path}`, path);
      const source = resolve(pluginRoot, relativePath);
      const sourceInfo = await lstat(source);
      if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.nlink > 1) {
        throw new Error(`plugin '${pluginId}' retained generation source is not a regular unlinked file: ${relativePath}`);
      }
      const sourceReal = await realpath(source);
      const sourceRelative = relative(pluginRootReal, sourceReal);
      if (sourceRelative.startsWith("..") || isAbsolute(sourceRelative)) {
        throw new Error(`plugin '${pluginId}' retained generation source escapes plugin root: ${relativePath}`);
      }
      const destination = resolve(temporaryPayload, relativePath);
      await bindAveHomeFiles(destination).mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await bindAveHomeFiles(destination).copyFile(source, destination);
    }
    const verified = await verifyPayload(temporaryPayload);
    if (!verified.ok) throw new Error(`plugin '${pluginId}' retained generation verification failed: ${verified.reason}`);
    await sealRetainedGeneration(temporaryPayload);
    const sealed = await verifyPayload(temporaryPayload);
    if (!sealed.ok) throw new Error(`plugin '${pluginId}' retained generation changed while sealing: ${sealed.reason}`);
    try {
      await bindAveHomeFiles(finalRoot).rename(temporaryRoot, finalRoot);
    } catch (error) {
      if (!(["EEXIST", "ENOTEMPTY"] as Array<string | undefined>).includes((error as NodeJS.ErrnoException).code)) {
        throw error;
      }
      const raced = await verifyPayload(finalPayload);
      if (!raced.ok) throw new Error(`plugin '${pluginId}' concurrent retained generation failed verification: ${raced.reason}`);
      await sealRetainedGeneration(finalPayload);
      const sealedRace = await verifyPayload(finalPayload);
      if (!sealedRace.ok) {
        throw new Error(`plugin '${pluginId}' concurrent retained generation changed while sealing: ${sealedRace.reason}`);
      }
    }
  } catch (error) {
    failure = { error };
  }
  // The temporary root never becomes a published generation.
  try {
    await makeRetainedGenerationRemovable(temporaryRoot);
    await removeMarketplacePath(temporaryRoot, () => true);
  } catch (cleanupError) {
    if (failure) {
      throw new AggregateError([failure.error, cleanupError], errorMessage(failure.error), { cause: failure.error });
    }
    log.warn({ pluginId, generationId, err: cleanupError }, "temporary plugin generation cleanup deferred");
  }
  if (failure) throw failure.error;
  return finalPayload;
}

/** Makes the folders of an installed package read-only, so that what runs from it can add nothing. Windows folder modes do not stop that. */
export async function sealInstalledFolders(directory: string): Promise<void> {
  if (process.platform !== "win32") await sealRetainedGeneration(directory, false);
}

async function sealRetainedGeneration(directory: string, sealFiles = true): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await sealRetainedGeneration(path, sealFiles);
    } else if (entry.isFile()) {
      if (!sealFiles) continue;
      // Directly executed bundled commands need owner read/execute while write access is removed.
      await bindAveHomeFiles(path).chmod(path, 0o500);
    } else {
      throw new Error(`retained plugin generation contains unsupported member: ${entry.name}`);
    }
  }
  if (sealFiles || ((await lstat(directory)).mode & 0o777) !== 0o500) await bindAveHomeFiles(directory).chmod(directory, 0o500);
}

async function makeRetainedGenerationRemovable(directory: string): Promise<void> {
  const info = await lstat(directory).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("retained plugin generation removal target is not a directory");
  }
  await bindAveHomeFiles(directory).chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await makeRetainedGenerationRemovable(path);
    else if (process.platform === "win32" && entry.isFile()) await bindAveHomeFiles(path).chmod(path, 0o700);
  }
}

export async function removeRetainedPluginGeneration(
  cacheRoot: string,
  pluginId: string,
  generationId: string,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(generationId)) throw new Error("plugin generation id must be a SHA-256 digest");
  const generationsRoot = resolve(cacheRoot, pluginId, "generations");
  const target = resolve(generationsRoot, generationId);
  if (dirname(target) !== generationsRoot) throw new Error("retained plugin generation path escaped cache root");
  await removePayloadOnlyGeneration(target);
}

/** Boot recovery runs before any new generation is materialized. */
export async function recoverTemporaryPluginGeneration(generationsRoot: string, name: string): Promise<void> {
  if (!TEMPORARY_GENERATION_NAME.test(name)) return;
  try {
    await removePayloadOnlyGeneration(resolve(generationsRoot, name));
  } catch (error) {
    log.warn({ name, err: error }, "temporary plugin generation recovery could not remove the directory");
  }
}

async function removePayloadOnlyGeneration(target: string): Promise<void> {
  // Retained roots are read-only; runtime directories violate the premise for immediate deletion.
  await assertPayloadOnlyPluginTree(target);
  await makeRetainedGenerationRemovable(target);
  await removeMarketplacePath(target, async () => {
    await assertPayloadOnlyPluginTree(target);
    return true;
  });
}
