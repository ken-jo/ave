import { stripExtendedPathPrefix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { win32 } from "node:path";
import { routeLocality, withLocalityDecision } from "../shared/local-path-io.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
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

export function admitWindowsDataDirectory(path: string): string {
  return withLocalityDecision(() => {
    if (routeLocality(path) !== "local") throw new MxcProcessContractError("Marketplace data directory is not proven local");
    return windowsDataDirectoryIdentity(path, pinWindowsPaths([path])[0]);
  });
}
