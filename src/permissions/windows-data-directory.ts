import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import { win32 } from "node:path";
import { inspectUnlinkedLocalPaths } from "../shared/local-path-io.js";
import { withWindowsPathInspection } from "../shared/windows-boot-path-facts.js";
import { admitWindowsReparse, pinWindowsBootPaths, windowsObjectKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";

export function windowsDataDirectoryIdentity(path: string, facts: WindowsPathFacts | undefined): string {
  const refuse = () => new MxcProcessContractError("Marketplace data directory identity is unproved");
  if (facts === undefined || admitWindowsReparse(facts) !== true || facts.canonical === null
    || stripExtendedPathPrefix(facts.canonical).toLowerCase() !== win32.normalize(path).toLowerCase()
    || win32.basename(win32.dirname(path)).toLowerCase() !== "mcp-data") throw refuse();
  return [...facts.ancestors, facts].map((component) => {
    if (component.exists !== true || !component.directory || component.volumeSerial === null || component.fileId === null) {
      throw refuse();
    }
    return windowsObjectKey(component);
  }).join("/");
}

/** Observe only. The launch owner compares its held directory and every ancestor against this identity. */
export function admitWindowsDataDirectory(path: string, signal?: AbortSignal): Promise<string> {
  return withWindowsPathInspection(async () => {
    const [local] = await inspectUnlinkedLocalPaths([path], () => true);
    signal?.throwIfAborted();
    if (!local) throw new MxcProcessContractError("Marketplace data directory is not proven local");
    const [facts] = await pinWindowsBootPaths([path]);
    return windowsDataDirectoryIdentity(path, facts);
  }, { signal });
}
