import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { t } from "../i18n/index.js";
import { isNativeExecutableFile } from "../main/native-executable-format.js";
import { treeDigest } from "../marketplace/resolve/tree-digest.js";
import { type SelectedDependencyArtifact, currentDependencyPlatform, declaredRuntimeDependencies, selectDependencyArtifact } from "../plugins/dependencies/declaration.js";
import type { DependencySealRecord } from "../plugins/dependencies/store.js";
import { HostApiBoundaryError } from "../plugins/isolation/host-api-wire.js";
import type { PluginManifestFields, PluginRuntimeDependencyDeclaration, PluginWorkerSpec } from "../plugins/public-contract.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { openReadOnlyFile } from "../shared/ave-home-authority.js";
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
  if (process.platform === "darwin" || process.platform === "linux") {
    return resolvePosixDependency(pluginId, selection.selected, executable);
  }
  try {
    return await WindowsDependencyWorker.resolve(pluginId, declaration, executable);
  } catch {
    throw new HostApiBoundaryError("host-internal", "Worker dependency is not sealed or could not be verified.");
  }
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
  const { declaration: { id }, sealKey, platform, artifact } = selected;
  const root = store.rootOf(pluginId, id, sealKey);
  const { sha256 } = artifact;
  const relative = artifact.executables[executable];
  const image = posix.join(root, relative);
  // For a standalone image the manifest also pins the entire extracted tree directly.
  const manifestDigest = artifact.archive === "file" ? treeDigest([{ path: relative, executable: true, sha256 }]) : undefined;
  const mismatch = () => new HostApiBoundaryError("dependency-seal-mismatch", t("be_mxcExtensionErrors.dependencySealMismatch"));
  const checkRecord = (record: DependencySealRecord) => {
    if (record.platform !== platform || record.archiveSha256 !== sha256 || record.executables[executable] !== relative
      || (manifestDigest !== undefined && record.treeDigest !== manifestDigest)) throw mismatch();
    return record.treeDigest;
  };
  let canonicalRoot: string;
  let reviewedDigest: string;
  try {
    canonicalRoot = posix.join(realpathSync.native(aveHome()), AVE_HOME_RUNTIME_DIRECTORY, "plugin-deps", pluginId, id, sealKey);
    if (realpathSync.native(root) !== canonicalRoot) throw mismatch();
    reviewedDigest = checkRecord(await store.reviewSeal(pluginId, id, sealKey));
  } catch {
    throw mismatch();
  }
  const checkPath = () => {
    if (realpathSync.native(root) !== canonicalRoot || realpathSync.native(image) !== posix.join(canonicalRoot, relative)) throw mismatch();
  };
  return Object.freeze({
    pin: Object.freeze({ root, image }),
    assertBound(owner: string | undefined, command: string) {
      if (owner !== pluginId || command !== image) throw mismatch();
    },
    measureIdentity(expected?: string) {
      try {
        checkPath();
        const identity = measurePosixExecutableIdentity(image);
        if (expected !== undefined && identity !== expected) throw mismatch();
        return identity;
      } catch {
        throw mismatch();
      }
    },
    async verifyBeforeLaunch() {
      try {
        checkPath();
        const resolved = await store.resolveExecutable(pluginId, id, sealKey, executable);
        if (resolved.root !== root || resolved.path !== image || checkRecord(resolved.record) !== reviewedDigest) throw mismatch();
        const file = await openReadOnlyFile(image);
        try {
          if (((await file.stat()).mode & 0o100) === 0 || !await isNativeExecutableFile(file)) throw mismatch();
        } finally {
          await file.close();
        }
      } catch {
        throw mismatch();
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
