import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { hostPlatform } from "../shared/platform.js";
import { BundledPathRefusalError } from "../plugins/plugin-bundled-command.js";
import { verifyLocalFilesystemChain } from "../shared/shell-filesystem-path.js";
import { inspectUnlinkedLocalPaths, withLocalityDecision } from "../shared/local-path-io.js";
import { admitWindowsReparse, pinWindowsBootPaths, pinWindowsPaths, windowsObjectKey, windowsPathKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { isPlainWindowsPathComponent } from "../shared/windows-paths/spelling.js";
import { expandPluginStdioValue, portableStdioCwd } from "./portable-stdio.js";

function isWithin(root: string, path: string): boolean {
  const paths = hostPlatform.paths;
  const rel = paths.relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

function directoryIdentity(path: string, facts?: WindowsPathFacts): string {
  if (process.platform === "win32") {
    if (!facts?.exists || !facts.directory || !facts.canonical || admitWindowsReparse(facts) !== true
      || windowsPathKey(facts.canonical) !== windowsPathKey(path)) {
      throw new BundledPathRefusalError("MCP directory has no stable local identity");
    }
    return windowsObjectKey(facts);
  }
  if (realpathSync.native(path) !== path) throw new BundledPathRefusalError("MCP directory was redirected");
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new BundledPathRefusalError("MCP directory has no stable local identity");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** An inspected root names a canonical local directory. No path decision survives an await. */
export async function portableDirectoryIdentity(path: string): Promise<string> {
  if (process.platform !== "win32") return directoryIdentity(path);
  const [local] = await inspectUnlinkedLocalPaths([path], () => true);
  if (!local) throw new BundledPathRefusalError("MCP directory has no stable local identity");
  return directoryIdentity(path, (await pinWindowsBootPaths([path]))[0]);
}

/** Walk before collapsing dot segments so a link followed by '..' cannot hide an escape. */
export function walkPortableStdioPath(root: string, base: string, suffix: string, noLinks: boolean, directory: boolean): string {
  const windows = process.platform === "win32";
  const paths = windows ? win32 : posix;
  const parts = suffix.split(windows ? /[\\/]/u : "/").filter(Boolean);
  let physical = base;
  let lexical = base;
  for (const [index, part] of parts.entries()) {
    if (windows && part !== "." && part !== ".." && !isPlainWindowsPathComponent(part)) {
      throw new BundledPathRefusalError("MCP launch path has an unsupported Windows component");
    }
    lexical = paths.resolve(lexical, part);
    const candidate = paths.resolve(physical, part);
    if (!isWithin(root, lexical) || !isWithin(root, candidate)) throw new BundledPathRefusalError("MCP launch path escapes its root");
    if (noLinks && lstatSync(candidate).isSymbolicLink()) throw new BundledPathRefusalError("MCP launch path uses a link");
    verifyLocalFilesystemChain(candidate);
    physical = realpathSync.native(candidate);
    if (!isWithin(root, physical)) throw new BundledPathRefusalError("MCP launch path resolves outside its root");
    if ((directory || index < parts.length - 1) && !statSync(physical).isDirectory()) {
      throw new BundledPathRefusalError("MCP launch path is not a directory");
    }
  }
  return physical;
}

export async function preparePortableStdioCwd(declaration: string, packageRoot: string, dataRoot: string, dataIdentity: string):
  Promise<{ cwd: string; assertCurrent: () => void }> {
  const selection = portableStdioCwd(declaration);
  const root = selection.root === "data" ? dataRoot : packageRoot;
  const suffix = expandPluginStdioValue(selection.suffix, packageRoot, dataRoot);
  const resolveCwd = () => walkPortableStdioPath(root, root, suffix, selection.root === "data", true);
  const roots = [packageRoot, dataRoot];
  const inspected = await inspectUnlinkedLocalPaths(roots, path => path === root ? resolveCwd() : path);
  const cwd = inspected[selection.root === "data" ? 1 : 0];
  if (!cwd || inspected.includes(undefined)) throw new BundledPathRefusalError("MCP launch root changed");
  const paths = cwd === root ? roots : [...roots, cwd];
  const observed = process.platform === "win32" ? await pinWindowsBootPaths(paths, { batch: true }) : [];
  const packageIdentity = directoryIdentity(packageRoot, observed[0]);
  if (directoryIdentity(dataRoot, observed[1]) !== dataIdentity) throw new BundledPathRefusalError("MCP launch root changed");
  const cwdIdentity = cwd === root ? undefined : directoryIdentity(cwd, observed[2]);

  // Keep root admission, the launch-time walk and its final recheck on the process owner.
  return { cwd, assertCurrent: () => withLocalityDecision(() => {
    for (const path of roots) verifyLocalFilesystemChain(path);
    const current = process.platform === "win32" ? pinWindowsPaths(roots, { batch: true }) : [];
    if (directoryIdentity(packageRoot, current[0]) !== packageIdentity || directoryIdentity(dataRoot, current[1]) !== dataIdentity) {
      throw new BundledPathRefusalError("MCP launch root changed");
    }
    if (resolveCwd() !== cwd) throw new BundledPathRefusalError("MCP working directory changed");
    if (cwdIdentity !== undefined) {
      verifyLocalFilesystemChain(cwd);
      const facts = process.platform === "win32" ? pinWindowsPaths([cwd])[0] : undefined;
      if (directoryIdentity(cwd, facts) !== cwdIdentity) throw new BundledPathRefusalError("MCP working directory changed");
    }
  }) };
}
