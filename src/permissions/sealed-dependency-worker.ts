import { win32 } from "node:path";
import { currentDependencyPlatform, selectDependencyArtifact } from "../plugins/dependencies/declaration.js";
import type { PluginRuntimeDependencyDeclaration } from "../plugins/public-contract.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { ordinaryManagedRuntimePathFacts } from "./managed-python-worker.js";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import { isMxcSealedDependencyPin, type MxcSealedDependencyPin } from "./mxc-extension-protocol.js";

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
