import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { BundledPathRefusalError } from "../plugins/plugin-bundled-command.js";
import { pluginDataRoot } from "../plugins/resolve-bundled-argv.js";
import { verifyLocalFilesystemChain } from "../shared/shell-filesystem-path.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
import { isPlainWindowsPathComponent } from "../shared/windows-path-spelling.js";
import { expandPluginStdioValue, portableStdioCwd } from "./portable-stdio.js";

function isWithin(root: string, path: string): boolean {
  const paths = process.platform === "win32" ? win32 : posix;
  const rel = paths.relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

/** Pin a canonical local directory without admitting a redirected spelling. */
export function portableDirectoryIdentity(path: string): string {
  if (process.platform === "win32") {
    verifyLocalFilesystemChain(path);
    const [facts] = pinWindowsPaths([path]);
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
    physical = realpathSync.native(candidate);
    if (!isWithin(root, physical)) throw new BundledPathRefusalError("MCP launch path resolves outside its root");
    if ((directory || index < parts.length - 1) && !statSync(physical).isDirectory()) {
      throw new BundledPathRefusalError("MCP launch path is not a directory");
    }
  }
  return physical;
}

export function resolvePortableStdioCwd(cwd: string, packageRoot: string, dataRoot: string): string {
  const selection = portableStdioCwd(cwd);
  const root = selection.root === "data" ? dataRoot : packageRoot;
  if (!statSync(root).isDirectory()) throw new BundledPathRefusalError("MCP working directory root is not a directory");
  const suffix = expandPluginStdioValue(selection.suffix, packageRoot, dataRoot);
  return walkPortableStdioPath(root, root, suffix, selection.root === "data", true);
}

/** Mutable cwd names are rechecked at launch against the root prepared by the host. */
export function assertPortableStdioCwdCurrent(cwd: string, dataRoot: string): void {
  if (!isWithin(dataRoot, cwd)) return;
  if (pluginDataRoot(dataRoot, "MCP launch") !== dataRoot) throw new BundledPathRefusalError("MCP data root changed");
  const paths = process.platform === "win32" ? win32 : posix;
  const suffix = paths.relative(dataRoot, cwd);
  if (walkPortableStdioPath(dataRoot, dataRoot, suffix, true, true) !== cwd) {
    throw new BundledPathRefusalError("MCP working directory changed");
  }
}
