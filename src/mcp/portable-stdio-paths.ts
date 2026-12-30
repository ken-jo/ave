import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { hostPlatform } from "../shared/platform.js";
import { BundledPathRefusalError } from "../plugins/plugin-bundled-command.js";
import { verifyLocalFilesystemChain } from "../shared/shell-filesystem-path.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
import { isPlainWindowsPathComponent } from "../shared/windows-paths/spelling.js";
import { expandPluginStdioValue, portableStdioCwd } from "./portable-stdio.js";

function isWithin(root: string, path: string): boolean {
  const paths = hostPlatform.paths;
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
    verifyLocalFilesystemChain(candidate);
    physical = realpathSync.native(candidate);
    if (!isWithin(root, physical)) throw new BundledPathRefusalError("MCP launch path resolves outside its root");
    if ((directory || index < parts.length - 1) && !statSync(physical).isDirectory()) {
      throw new BundledPathRefusalError("MCP launch path is not a directory");
    }
  }
  return physical;
}

export function preparePortableStdioCwd(declaration: string, packageRoot: string, dataRoot: string, dataIdentity: string):
  { cwd: string; assertCurrent: () => void } {
  const selection = portableStdioCwd(declaration);
  const root = selection.root === "data" ? dataRoot : packageRoot;
  const packageIdentity = portableDirectoryIdentity(packageRoot);
  const suffix = expandPluginStdioValue(selection.suffix, packageRoot, dataRoot);
  const resolveCwd = () => walkPortableStdioPath(root, root, suffix, selection.root === "data", true);
  const cwd = resolveCwd();
  const cwdIdentity = cwd === root
    ? (selection.root === "data" ? dataIdentity : packageIdentity)
    : portableDirectoryIdentity(cwd);
  return { cwd, assertCurrent: () => {
    // Both roots are also delivered in the launch environment.
    if (portableDirectoryIdentity(packageRoot) !== packageIdentity || portableDirectoryIdentity(dataRoot) !== dataIdentity) {
      throw new BundledPathRefusalError("MCP launch root changed");
    }
    if (resolveCwd() !== cwd || (cwd !== root && portableDirectoryIdentity(cwd) !== cwdIdentity)) {
      throw new BundledPathRefusalError("MCP working directory changed");
    }
  } };
}
