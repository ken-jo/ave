import { win32 } from "node:path";
import { currentDependencyPlatform, declaredRuntimeDependencies, selectDependencyArtifact } from "../plugins/dependencies/declaration.js";
import { PluginDependencyError } from "../plugins/dependencies/errors.js";
import { HostApiBoundaryError } from "../plugins/isolation/host-api-wire.js";
import type { PluginManifestFields, PluginRuntimeDependencyDeclaration, PluginWorkerSpec } from "../plugins/public-contract.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { ordinaryManagedRuntimePathFacts } from "./managed-python-worker.js";
import { DependencyLaunchUnsupportedError, DependencySealMismatchError, MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import { isMxcSealedDependencyPin, type MxcSealedDependencyPin } from "./mxc-extension-protocol.js";

/** Resolve only a declared logical name. The effect gate must review the same absolute image the holder starts. */
export async function resolveDependencyCommand(pluginId: string, manifest: Pick<PluginManifestFields, "runtimeDependencies" | "requires">,
  command: Exclude<PluginWorkerSpec["command"], string>) {
  const { dependency, executable } = command;
  const declaration = declaredRuntimeDependencies(manifest).find(row => row.id === dependency);
  if (!declaration) throw new HostApiBoundaryError("argument-marshalling-rejected", "Undeclared worker dependency");
  const selection = selectDependencyArtifact(declaration, currentDependencyPlatform());
  if (selection.kind !== "artifact") throw new HostApiBoundaryError("argument-marshalling-rejected", "Worker dependency unavailable on this platform");
  const { artifact } = selection.selected;
  if (typeof executable !== "string" || !Object.hasOwn(artifact.executables, executable)) {
    throw new HostApiBoundaryError("argument-marshalling-rejected", "Expected a declared worker executable name");
  }
  if (process.platform !== "win32") throw new DependencyLaunchUnsupportedError();
  try {
    return await WindowsDependencyWorker.resolve(pluginId, declaration, executable);
  } catch (error) {
    if (error instanceof DependencySealMismatchError) throw error;
    if (error instanceof PluginDependencyError && (error.code === "dependency-seal-mismatch" || error.code === "dependency-executable-unknown")) {
      throw new DependencySealMismatchError();
    }
    throw new HostApiBoundaryError("host-internal", "Worker dependency is not sealed or could not be verified.");
  }
}

/** Host-only selection from the active manifest. A plugin-supplied command string never creates this binding. */
export class WindowsDependencyWorker {
  private constructor(private readonly pluginId: string, readonly pin: MxcSealedDependencyPin) {
    Object.freeze(this);
  }

  static async resolve(pluginId: string, declaration: PluginRuntimeDependencyDeclaration, executable: string): Promise<WindowsDependencyWorker> {
    const selection = selectDependencyArtifact(declaration, currentDependencyPlatform());
    if (process.platform !== "win32" || selection.kind !== "artifact") throw new MxcImagePathUnverifiedError();
    const { artifact, sealKey, platform } = selection.selected;
    const { id } = declaration;
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(pluginId) || !/^[a-z][a-z0-9_]{0,31}$/u.test(id)
      || !Object.hasOwn(artifact.executables, executable)) throw new MxcImagePathUnverifiedError();
    const root = win32.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY, "plugin-deps", pluginId, id, sealKey);
    const image = win32.join(root, artifact.executables[executable]);
    const executables = Object.freeze(Object.values(artifact.executables));
    // Refuse a redirected chain before asking the store to walk and hash the root.
    if (!ordinaryManagedRuntimePathFacts(image, false)) throw new MxcImagePathUnverifiedError();
    const { pluginDependencyStore } = await import("../plugins/dependencies/host.js");
    const resolved = await pluginDependencyStore().resolveExecutable(pluginId, id, sealKey, executable);
    const { record } = resolved;
    const pin = Object.freeze({ root, image, executables, treeDigest: record.treeDigest });
    if (resolved.root !== root || resolved.path !== image || record.dependencyId !== id || record.sealKey !== sealKey
      || record.archiveSha256 !== artifact.sha256
      || record.platform !== platform || !isMxcSealedDependencyPin(pin, image)
      || Object.keys(record.executables).length !== executables.length
      || Object.entries(artifact.executables).some(([key, path]) => record.executables[key] !== path)) {
      throw new DependencySealMismatchError();
    }
    return new WindowsDependencyWorker(pluginId, pin);
  }

  assertBound(pluginId: string | undefined, image: string): void {
    if (pluginId !== this.pluginId || image !== this.pin.image) throw new MxcImagePathUnverifiedError();
  }
}
