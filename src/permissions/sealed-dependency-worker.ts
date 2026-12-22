import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { isNativeExecutableFile } from "../main/native-executable-format.js";
import { treeDigest } from "../marketplace/resolve/tree-digest.js";
import { type SelectedDependencyArtifact, currentDependencyPlatform, declaredRuntimeDependencies, selectDependencyArtifact } from "../plugins/dependencies/declaration.js";
import type { DependencySealRecord } from "../plugins/dependencies/store.js";
import { PluginDependencyError } from "../plugins/dependencies/errors.js";
import { HostApiBoundaryError } from "../plugins/isolation/host-api-wire.js";
import type { PluginManifestFields, PluginRuntimeDependencyDeclaration, PluginWorkerSpec } from "../plugins/public-contract.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { openReadOnlyFile } from "../shared/ave-home-authority.js";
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
  if (process.platform === "darwin" || process.platform === "linux") {
    return resolvePosixDependency(pluginId, selection.selected, executable);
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

/** The declaration, receipt and reviewed path must name the same installed generation. */
function checkedTreeDigest(selected: SelectedDependencyArtifact, executable: string, root: string, image: string,
  resolved: { root: string; path: string; record: DependencySealRecord }): string {
  const { artifact, platform, declaration, sealKey } = selected;
  const { record } = resolved;
  if (resolved.root !== root || resolved.path !== image || record.dependencyId !== declaration.id || record.sealKey !== sealKey
    || record.archiveSha256 !== artifact.sha256 || record.platform !== platform
    || Object.keys(record.executables).length !== Object.keys(artifact.executables).length
    || Object.entries(artifact.executables).some(([key, path]) => record.executables[key] !== path)) {
    throw new DependencySealMismatchError();
  }
  // POSIX review pins standalone artifacts before the launch gate reads the image.
  if (process.platform !== "win32" && artifact.archive === "file" && record.treeDigest !== treeDigest([
    { path: artifact.executables[executable], executable: true, sha256: artifact.sha256 },
  ])) throw new DependencySealMismatchError();
  return record.treeDigest;
}

export interface PosixDependencyWorker {
  readonly pin: { readonly root: string; readonly image: string };
  assertBound(pluginId: string | undefined, image: string): void;
  measureIdentity(expected?: string): string;
  verifyBeforeLaunch(): Promise<void>;
}

/** Capture the reviewed generation. The gate reopens its receipt and hashes the installed tree after all async preparation. */
async function resolvePosixDependency(pluginId: string, selected: SelectedDependencyArtifact, executable: string): Promise<PosixDependencyWorker> {
  const { pluginDependencyStore } = await import("../plugins/dependencies/host.js");
  const { measurePosixExecutableIdentity } = await import("./holder-admission-darwin.js");
  const store = pluginDependencyStore();
  const { declaration: { id }, sealKey, artifact } = selected;
  const root = store.rootOf(pluginId, id, sealKey);
  const relative = artifact.executables[executable];
  const image = posix.join(root, relative);
  let canonicalRoot: string;
  let reviewedDigest: string;
  try {
    canonicalRoot = posix.join(realpathSync.native(aveHome()), AVE_HOME_RUNTIME_DIRECTORY, "plugin-deps", pluginId, id, sealKey);
    if (realpathSync.native(root) !== canonicalRoot) throw new DependencySealMismatchError();
    const reviewed = await store.reviewExecutable(pluginId, id, sealKey, executable);
    reviewedDigest = checkedTreeDigest(selected, executable, root, image, reviewed);
  } catch {
    throw new DependencySealMismatchError();
  }
  const checkPath = () => {
    if (realpathSync.native(root) !== canonicalRoot || realpathSync.native(image) !== posix.join(canonicalRoot, relative)) throw new DependencySealMismatchError();
  };
  return Object.freeze({
    pin: Object.freeze({ root, image }),
    assertBound(owner: string | undefined, command: string) {
      if (owner !== pluginId || command !== image) throw new DependencySealMismatchError();
    },
    measureIdentity(expected?: string) {
      try {
        checkPath();
        const identity = measurePosixExecutableIdentity(image);
        if (expected !== undefined && identity !== expected) throw new DependencySealMismatchError();
        return identity;
      } catch {
        throw new DependencySealMismatchError();
      }
    },
    async verifyBeforeLaunch() {
      try {
        checkPath();
        const resolved = await store.resolveExecutable(pluginId, id, sealKey, executable);
        if (checkedTreeDigest(selected, executable, root, image, resolved) !== reviewedDigest) throw new DependencySealMismatchError();
        const file = await openReadOnlyFile(image);
        try {
          if (((await file.stat()).mode & 0o100) === 0 || !await isNativeExecutableFile(file)) throw new DependencySealMismatchError();
        } finally {
          await file.close();
        }
      } catch {
        throw new DependencySealMismatchError();
      }
    },
  });
}

/** Host-only selection from the active manifest. A plugin-supplied command string never creates this binding. */
export class WindowsDependencyWorker {
  private constructor(private readonly pluginId: string, readonly pin: MxcSealedDependencyPin) {
    Object.freeze(this);
  }

  static async resolve(pluginId: string, declaration: PluginRuntimeDependencyDeclaration, executable: string): Promise<WindowsDependencyWorker> {
    const selection = selectDependencyArtifact(declaration, currentDependencyPlatform());
    if (process.platform !== "win32" || selection.kind !== "artifact") throw new MxcImagePathUnverifiedError();
    const { artifact, sealKey } = selection.selected;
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
    const digest = checkedTreeDigest(selection.selected, executable, root, image, resolved);
    const pin = Object.freeze({ root, image, executables, treeDigest: digest });
    if (!isMxcSealedDependencyPin(pin, image)) throw new DependencySealMismatchError();
    return new WindowsDependencyWorker(pluginId, pin);
  }

  assertBound(pluginId: string | undefined, image: string): void {
    if (pluginId !== this.pluginId || image !== this.pin.image) throw new MxcImagePathUnverifiedError();
  }
}
