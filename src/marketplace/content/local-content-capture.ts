import { basename, dirname, isAbsolute, posix, relative } from "node:path";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { queryDosDevice } from "../../main/windows-path-kind-launcher.js";
import { parsePortableSkill, selectAgentPluginSkillResources } from "../../main/skill-store.js";
import { aveHome } from "../../shared/ave-home.js";
import { openWindowsStudioFolder } from "../../studio/package.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import { validateDescriptorText } from "../catalog/validate.js";
import { normalizeFolderPath, resolveFolderRoot } from "../net/source-input.js";
import { createNodeFolderFs, type FolderIdentity } from "../sources/folder-fs.js";
import { FolderTree } from "../sources/folder-tree.js";
import { buildAgentPluginPackageRecord } from "../sources/agent-plugin-package-record.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { validatePluginManifestShape } from "../../plugins/agent-plugin-manifest.js";
import { flattenAgentPluginsManifest } from "../../plugins/public-contract.js";
import { materializeCapturedPluginText } from "../../plugins/plugin-contributions.js";
import { canonicalZipEntryPathIdentity } from "../../plugins/zip-entry-path.js";

const CAPTURE_LIMITS = { maxFiles: 257, maxBytes: 8 * 1024 * 1024 + 256 * 1024 };
const PLUGIN_ROOT_PREFIX = "$" + "{PLUGIN_ROOT}/";

interface RootLink extends FolderIdentity { path: string; text: string }
const folderObservations = new WeakMap<FolderTree, { links: RootLink[]; chain: FolderIdentity[]; studio: boolean }>();

function canonicalHome(): string {
  try { return realpathSync(aveHome()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return aveHome();
  }
}

function folderContains(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && !/^\.\.(?:[/\\]|$)/u.test(rel));
}

export async function openLocalFolder(path: string, options?: { networkConsented?: boolean; studio?: boolean }): Promise<FolderTree> {
  const platform = process.platform;
  const input = normalizeFolderPath(path, platform, aveHome());
  const studio = options?.studio === true;
  if (studio && platform === "win32") {
    const folder = await openWindowsStudioFolder(input);
    const { root } = folder;
    checkStudioDraftPath(input, root.path);
    rememberFolder(folder, [], true);
    return folder;
  }
  const folderFs = createNodeFolderFs({ platform, queryDosDevice });
  const networkConsented = options?.networkConsented === true;
  const links: RootLink[] = [];
  const root = await resolveFolderRoot(input, platform, folderFs, networkConsented, {
    rejectRootLink: studio,
    onLink: (path, stat, text) => links.push({ path, dev: stat.dev, ino: stat.ino, text }),
  });
  if (studio) {
    checkStudioDraftPath(input, root.path);
  } else if (folderContains(aveHome(), input) || folderContains(canonicalHome(), root.path)) {
    throw new Error("Use Home Trust for managed content");
  }
  const tree = new FolderTree({ fs: folderFs, platform, root: { ...root, selectedLink: undefined }, readAt: new Date().toISOString(),
    limits: CAPTURE_LIMITS, networkConsented, rejectLinks: studio, rejectHardLinks: true });
  rememberFolder(tree, links, studio);
  return tree;
}

function checkStudioDraftPath(input: string, path: string): void {
  const home = canonicalHome();
  if (relative(aveHome(), input) !== relative(home, path) || !folderContains(home, path)) {
    throw new Error("Studio package is outside its draft directory");
  }
}

function rememberFolder(tree: FolderTree, links: RootLink[], studio: boolean): void {
  const { root } = tree;
  if (root.dev === 0n || root.ino === 0n) throw new Error("Local folder identity is unavailable");
  folderObservations.set(tree, { links, chain: [...root.ancestors, root], studio });
}

export function localFolderRegistrationIdentity(tree: FolderTree): string {
  const identity = folderObservations.get(tree)?.chain.at(-1);
  if (!identity) throw new Error("Local folder identity is unavailable");
  return `${identity.dev}:${identity.ino}`;
}

export function localFolderIsCurrent(tree: FolderTree): boolean {
  const observation = folderObservations.get(tree);
  if (!observation) return false;
  const { links, chain } = observation;
  const { root } = tree;
  try {
    let path = root.path;
    const paths = [...chain].reverse().map((identity) => {
      const segment = path;
      path = dirname(path);
      return { segment, identity };
    });
    for (const { segment, identity } of paths.reverse()) {
      const stat = lstatSync(segment, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
    }
    return links.every(({ path, text, dev, ino }) => {
      const stat = lstatSync(path, { bigint: true });
      return stat.isSymbolicLink() && stat.dev === dev && stat.ino === ino && readlinkSync(path) === text;
    });
  } catch {
    return false;
  }
}

export type LocalFolderKind = "mixed" | "plugins" | "skills";

/** Recognize an ordinary extension build without reading its manifest a second time. */
export async function captureLocalExtensionBuild(folder: FolderTree) {
  if (folderObservations.get(folder)?.studio !== false) throw new Error("An extension build needs ordinary folder admission");
  const manifestBytes = await folder.readExtensionBuildManifest("");
  if (!manifestBytes) return null;
  const { executable, projected } = validatePluginManifestShape(manifestBytes);
  if (!executable) return null;
  if (!projected.version) throw new Error("An extension build needs a manifest version");
  const files = await folder.readExtensionBuildFiles("");
  const manifest = flattenAgentPluginsManifest(projected);
  const contributions = await materializeCapturedPluginText(manifest, files);
  if (!localFolderIsCurrent(folder)) throw new Error("Extension build identity changed during capture");
  const hostText = new Set(contributions.flatMap((contribution) => contribution.files
    .filter(({ path }) => /\.(?:md|markdown|txt)$/iu.test(path))
    .map(({ path }) => path)));
  const rootedInputs = manifest.process
    ? [...(manifest.process.args ?? []), ...Object.values(manifest.process.env ?? {})]
      .filter((value) => value.startsWith(PLUGIN_ROOT_PREFIX))
      .map((value) => canonicalZipEntryPathIdentity(value.slice(PLUGIN_ROOT_PREFIX.length)))
    : [];
  const executableInputs = new Set([manifest.process?.command ?? manifest.entry, manifest.python?.requirementsLock]
    .filter((value): value is string => value !== undefined)
    .map((value) => canonicalZipEntryPathIdentity(posix.normalize(value.replace(/^\$\{PLUGIN_ROOT\}\//u, "")))));
  // Stage dependencies and any contribution text exposed through a launch path.
  // Host-only text is published separately from the same guarded capture.
  const runtimeFiles = files.filter(({ path, executable }) => {
    if (!hostText.has(path) || executable) return true;
    const identity = canonicalZipEntryPathIdentity(path);
    return executableInputs.has(identity) || rootedInputs.some((input) => identity === input || identity.startsWith(`${input}/`));
  });
  return { kind: "extension" as const, name: projected.name, version: projected.version,
    manifest, files, runtimeFiles, contributions, digest: treeDigest(runtimeFiles) };
}

export type LocalExtensionBuild = NonNullable<Awaited<ReturnType<typeof captureLocalExtensionBuild>>>;

export async function captureLocalCandidate(folder: FolderTree, kind: LocalFolderKind) {
  if (kind !== "skills" && folderObservations.get(folder)?.studio === false) {
    const extension = await captureLocalExtensionBuild(folder);
    if (extension) return extension;
  }
  const studioWindows = folder.studioFolderEvidence !== undefined;
  const entries = studioWindows ? [] : await folder.localEntries();
  const has = (slot: string) => studioWindows ? folder.statStudioPath(slot)
    : entries.some(({ name }) => name.toLowerCase() === slot.toLowerCase());
  const hasManifest = kind !== "skills" && await has("plugin.json");
  if (kind !== "skills" && (hasManifest || await has(MARKETPLACE_DESCRIPTOR_FILE))) {
    const capture = await folder.readAgentPluginPackage("");
    let authored: PackageDescriptor | null = null;
    if (capture.descriptor) {
      const checked = validateDescriptorText(capture.descriptor.data.toString("utf8"), { direct: true });
      if (!checked.ok) throw new Error(checked.error);
      authored = checked.value;
    }
    const record = buildAgentPluginPackageRecord(capture, authored, studioWindows ? "studio-windows" : "studio");
    if (studioWindows) await folder.finishStudioCapture();
    return { kind: "plugin" as const, record };
  }
  if (kind === "plugins" || !await has("SKILL.md")) return null;
  const files = await folder.readStandaloneSkillFiles();
  const byPath = new Map(files.map(({ path, data }) => [path, data]));
  const entry = byPath.get("SKILL.md");
  if (!entry) throw new Error("Skill entry changed during capture");
  const name = basename(folder.root.path);
  const parsed = parsePortableSkill(entry, name);
  if (!parsed.ok) throw new Error(`Invalid portable skill (${parsed.reason})`);
  const resources = selectAgentPluginSkillResources(byPath, "");
  return { kind: "skill" as const, name, ...parsed, files, resources, digest: treeDigest(files) };
}
