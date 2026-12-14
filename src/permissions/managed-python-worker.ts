import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-path-containment.js";
import { admitWindowsReparse, pinWindowsPaths, windowsPathKey } from "../shared/windows-path-facts.js";
import { ManagedPythonUnverifiedError } from "./mxc-extension-errors.js";
import type { PluginWorkerSpec } from "../plugins/public-contract.js";

const PYTHON_WORKER_BOOTSTRAP = [
  "import runpy, sys",
  "site_packages, script_dir, script = sys.argv[1:4]",
  "sys.path.extend([site_packages, script_dir])",
  "sys.argv = [script, *sys.argv[4:]]",
  "runpy.run_path(script, run_name='__main__')",
].join("; ");

export interface ManagedPythonBinding {
  readonly image: string;
  readonly launcher: string;
  readonly sitePackages: string;
  assertCurrent(): void;
}

export function selectManagedPythonWorker(spec: PluginWorkerSpec, binding?: ManagedPythonBinding): PluginWorkerSpec {
  if (!binding) {
    const command = windowsPathKey(spec.command);
    if (isManagedPythonRuntimePath(command) && /\\python(?:w)?\.exe$/iu.test(command)) {
      throw new ManagedPythonUnverifiedError();
    }
    return spec;
  }
  const [script, ...args] = spec.args ?? [];
  if (spec.command !== binding.launcher || !script || !/^[a-z]:\\/iu.test(script) || win32.normalize(script) !== script) {
    throw new ManagedPythonUnverifiedError();
  }
  const scriptDir = win32.dirname(script);
  if (!spec.allowReadPaths?.some(root => isWindowsPathAtOrUnder(scriptDir, root))) throw new ManagedPythonUnverifiedError();
  binding.assertCurrent();
  return { ...spec, command: binding.image,
    args: ["-I", "-S", "-B", "-c", PYTHON_WORKER_BOOTSTRAP, binding.sitePackages, scriptDir, script, ...args] };
}

function isManagedPythonRuntimePath(path: string): boolean {
  return /^[a-z]:\\/iu.test(path)
    && isWindowsPathAtOrUnder(path, win32.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY));
}

export function assertOrdinaryManagedPythonPath(path: string, directory: boolean): void {
  try {
    const [facts] = pinWindowsPaths([path]);
    if (isManagedPythonRuntimePath(path) && win32.normalize(path) === path && facts?.exists === true
      && facts.directory === directory && facts.canonical !== null
      && windowsPathKey(facts.canonical) === windowsPathKey(path)
      && facts.ancestors.every(ancestor => ancestor.exists === true && ancestor.directory)
      && admitWindowsReparse(facts, "evidence") === true) return;
  } catch {
    // Native details and filesystem locations are private.
  }
  throw new ManagedPythonUnverifiedError();
}

export function managedPythonMarkerMatches(path: string, expected: Readonly<Record<string, string>>): boolean {
  try {
    assertOrdinaryManagedPythonPath(path, false);
    const marker: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (marker === null || typeof marker !== "object" || Array.isArray(marker)) return false;
    const fields = marker as Record<string, unknown>;
    return Object.entries(expected).every(([field, value]) => Object.hasOwn(fields, field) && fields[field] === value);
  } catch {
    return false;
  }
}
