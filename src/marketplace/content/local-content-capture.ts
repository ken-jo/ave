import { basename, dirname, isAbsolute, relative } from "node:path";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { queryDosDevice } from "../../main/windows-path-kind-launcher.js";
import { parsePortableSkill, selectAgentPluginSkillResources } from "../../main/skill-store.js";
import { aveHome } from "../../shared/ave-home.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import { validateDescriptorText } from "../catalog/validate.js";
import { normalizeFolderPath, resolveFolderRoot } from "../net/source-input.js";
import { createNodeFolderFs, type FolderFs, type FolderIdentity } from "../sources/folder-fs.js";
import { windowsFolderStatIdentities } from "../sources/folder-stat-identity.js";
import { FolderTree } from "../sources/folder-tree.js";
import { buildAgentPluginPackageRecord } from "../sources/agent-plugin-package-record.js";
import { treeDigest } from "../resolve/tree-digest.js";

const CAPTURE_LIMITS = { maxFiles: 257, maxBytes: 8 * 1024 * 1024 + 256 * 1024 };

interface RootLink extends FolderIdentity { path: string; text: string }
const folderObservations = new WeakMap<FolderTree, { links: RootLink[]; chain: FolderIdentity[] }>();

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

function observeCapturePaths(fs: FolderFs, observe: (path: string) => void): FolderFs {
  const { readPinnedFile } = fs;
  return {
    ...fs,
    readdir(path, expected) {
      observe(path);
      return fs.readdir(path, expected);
    },
    open(path) {
      observe(path);
      return fs.open(path);
    },
    ...(readPinnedFile && {
      readPinnedFile(path, expected, maxBytes) {
        observe(path);
        return readPinnedFile(path, expected, maxBytes);
      },
    }),
  };
}

export async function openLocalFolder(path: string, options?: { networkConsented?: boolean; studio?: boolean; observeCapturePath?: (path: string) => void }): Promise<FolderTree> {
  const platform = process.platform;
  const folderFs = createNodeFolderFs({ platform, queryDosDevice, proveWindowsKind: options?.studio === true });
  const input = normalizeFolderPath(path, platform, aveHome());
  const networkConsented = options?.networkConsented === true;
  const links: RootLink[] = [];
  const root = await resolveFolderRoot(input, platform, folderFs, networkConsented, {
    rejectRootLink: options?.studio === true,
    onLink: (path, stat, text) => links.push({ path, dev: stat.dev, ino: stat.ino, text }),
  });
  if (root.dev === 0n || root.ino === 0n) throw new Error("Local folder identity is unavailable");
  if (options?.studio) {
    if (relative(aveHome(), input) !== relative(canonicalHome(), root.path) || !folderContains(canonicalHome(), root.path)) {
      throw new Error("Studio package is outside its draft directory");
    }
  } else if (folderContains(aveHome(), input) || folderContains(canonicalHome(), root.path)) {
    throw new Error("Use Home Trust for managed content");
  }
  const fs = options?.observeCapturePath ? observeCapturePaths(folderFs, options.observeCapturePath) : folderFs;
  const tree = new FolderTree({ fs, platform, root: { ...root, selectedLink: undefined }, readAt: new Date().toISOString(),
    limits: CAPTURE_LIMITS, networkConsented, rejectLinks: options?.studio === true, rejectHardLinks: true });
  const chain = folderFs.proveWindowsVolume ? windowsFolderStatIdentities(root) : [...root.ancestors, root];
  folderObservations.set(tree, { links, chain });
  return tree;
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

export async function captureLocalCandidate(folder: FolderTree, kind: LocalFolderKind) {
  const entries = await folder.localEntries();
  const has = (slot: string) => entries.some(({ name }) => name.toLowerCase() === slot.toLowerCase());
  if (kind !== "skills" && (has("plugin.json") || has(MARKETPLACE_DESCRIPTOR_FILE))) {
    const capture = await folder.readAgentPluginPackage("");
    let authored: PackageDescriptor | null = null;
    if (capture.descriptor) {
      const checked = validateDescriptorText(capture.descriptor.data.toString("utf8"), { direct: true });
      if (!checked.ok) throw new Error(checked.error);
      authored = checked.value;
    }
    const record = buildAgentPluginPackageRecord(capture, authored, "studio");
    return { kind: "plugin" as const, record };
  }
  if (kind === "plugins" || !has("SKILL.md")) return null;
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
