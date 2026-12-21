import { HostApiBoundaryError } from "../plugins/isolation/host-api-wire.js";
import { join, win32 } from "node:path";
import { currentDependencyPlatform, declaredRuntimeDependencies, selectDependencyArtifact, type SelectedDependencyArtifact } from "../plugins/dependencies/declaration.js";
import type { PluginManifestFields, PluginRuntimeDependencyDeclaration, PluginWorkerSpec } from "../plugins/public-contract.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { ordinaryManagedRuntimePathFacts } from "./managed-python-worker.js";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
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
  try {
    return await resolveSealedImage(pluginId, declaration, executable, selection.selected);
  } catch {
    throw new HostApiBoundaryError("host-internal", "Worker dependency is not sealed or could not be verified.");
  }
}

async function resolveSealedImage(pluginId: string, declaration: PluginRuntimeDependencyDeclaration, executable: string,
  { artifact, platform, sealKey }: SelectedDependencyArtifact) {
  if (process.platform === "win32") {
    const binding = await WindowsDependencyWorker.resolve(pluginId, declaration, executable);
    return { image: binding.pin.image, root: binding.pin.root, binding };
  }
  const { pluginDependencyStore } = await import("../plugins/dependencies/host.js");
  const dependency = declaration.id;
  const resolved = await pluginDependencyStore().resolveExecutable(pluginId, dependency, sealKey, executable);
  const root = join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY, "plugin-deps", pluginId, dependency, sealKey);
  const image = join(root, artifact.executables[executable]);
  const { record } = resolved;
  if (resolved.root !== root || resolved.path !== image || record.dependencyId !== dependency || record.sealKey !== sealKey
    || record.platform !== platform || record.archiveSha256 !== artifact.sha256) throw new Error("Worker dependency seal mismatch");
  return { root, image, binding: undefined, assertExecutable: resolved.assertExecutable };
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
      || record.platform !== platform || !isMxcSealedDependencyPin(pin, image)) throw new MxcImagePathUnverifiedError();
    return new WindowsDependencyWorker(pluginId, pin);
  }

  assertBound(pluginId: string | undefined, image: string): void {
    if (pluginId !== this.pluginId || image !== this.pin.image) throw new MxcImagePathUnverifiedError();
  }
}
