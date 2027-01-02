import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { t } from "../i18n/index.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { hookRunLine } from "../shared/git-marketplace.js";
import { homeAsTilde } from "../shared/home-tilde.js";
import { parseHookConfig, type HookConfigEntry } from "./hook-config.js";
import { hashHookCommandFiles, missingHookProgram } from "./hook-config-trust.js";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";
import type { MissingHookProgram } from "./script-hook-types.js";
import type { PluginHookOwner } from "./hook-registry.js";
import type { ActivePluginGeneration } from "../plugins/plugin-generation-coordinator.js";
import { resolveBundledArgv } from "../plugins/resolve-bundled-argv.js";
import {
  PluginContributionTrustStore,
  type LocalReceiptSelector,
  type PluginContributionTrustRecord,
  type ProjectionTrust,
} from "../plugins/plugin-contribution-trust.js";

export interface PreparedPluginHookProjection {
  owner: PluginHookOwner;
  entries: readonly HookConfigEntry[];
  confinement: { kind: "bundled"; pluginId: string; dataDir: string; generationRoot: string };
  // What an approval of this hook covers; null when it cannot be determined.
  approvalDigest: string | null;
  // The part of it that a review before the installation shows: the package alone, without the files outside it.
  packageDigest: string | null;
}

/** One call of a bundled hook as the extension's page shows it. */
export interface PluginHookRun {
  event: string;
  matcher?: string;
  runs: string;
  missing?: MissingHookProgram;
}

/** What the hook runs now. A file of the extension keeps its name inside the extension: the folder that Ave gives a version says nothing to a person. */
export function pluginHookRuns({ entries, confinement }: PreparedPluginHookProjection): PluginHookRun[] {
  const root = realpathSync(confinement.generationRoot);
  const shown = (text: string): string => isAbsolute(text) && isResolvedPathWithin(root, text)
    ? relative(root, text).split(sep).join("/") || "." : homeAsTilde(text);
  return entries.map((entry) => {
    const missing = missingHookProgram(entry, true);
    return {
      event: entry.event,
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      runs: hookRunLine({ ...entry, command: entry.command.map(shown),
        ...(entry.env ? { env: Object.fromEntries(Object.entries(entry.env).map(([name, value]) => [name, shown(value)])) } : {}) }),
      ...(missing ? { missing: { ...missing, program: shown(missing.program) } } : {}),
    };
  });
}

// Exact-generation trust records. A record names one generation; a new generation's hook is approved explicitly or carried forward by its approval digest.
export class PluginHookTrustStore implements ProjectionTrust<PreparedPluginHookProjection> {
  private readonly store: PluginContributionTrustStore;

  constructor(path?: string) {
    this.store = new PluginContributionTrustStore("hook", path);
  }

  approve(projection: PreparedPluginHookProjection, carriedFrom?: string, current?: () => boolean): Promise<void> {
    if (!this.definitionCurrent(projection)) throw new Error("Hook definition changed before approval");
    const local = projection.owner.localExecution;
    const valid = () => this.definitionCurrent(projection) && (current?.() ?? true)
      && (!local || (!local.signal.aborted && local.isCurrent(local.workspace)));
    if (local) return this.store.approveLocal(projection.owner, projection.approvalDigest, undefined, valid);
    return this.store.approve(projection.owner, projection.approvalDigest, carriedFrom, valid);
  }

  /** The version whose hook the person confirmed, when this one differs from it. */
  changedSince(projection: PreparedPluginHookProjection): string | undefined {
    return projection.owner.localExecution ? undefined : this.store.changedSince(projection.owner, projection.approvalDigest);
  }

  isApproved(projection: PreparedPluginHookProjection): boolean {
    return this.record(projection) !== undefined;
  }

  record(projection: PreparedPluginHookProjection): Readonly<PluginContributionTrustRecord> | undefined {
    if (!this.definitionCurrent(projection)) return undefined;
    return this.matchingRecord(projection);
  }

  // Give an approval of this exact generation the digest of its running bytes, when it has none (version-2 migration).
  async recordDigest(projection: PreparedPluginHookProjection): Promise<void> {
    if (projection.owner.localExecution) this.store.bindLocalGeneration(projection.owner, projection.approvalDigest);
    else await this.store.recordDigest(projection.owner, projection.approvalDigest);
  }

  private matchingRecord(projection: Parameters<typeof this.record>[0]): Readonly<PluginContributionTrustRecord> | undefined {
    return projection.owner.localExecution ? this.store.localRecord(projection.owner) : this.store.record(projection.owner);
  }

  forgetLocalGeneration(projection: Parameters<typeof this.record>[0]): void {
    this.store.forgetLocalGeneration(projection.owner);
  }

  reconcileLocalReceipts(keep: LocalReceiptSelector): Promise<void> {
    return this.store.reconcileLocalReceipts(keep);
  }

  async revoke(projection: PreparedPluginHookProjection, everyVersion = false): Promise<void> {
    if (projection.owner.localExecution) await this.store.revokeLocal(projection.owner);
    else await this.store.revoke(projection.owner, everyVersion);
  }

  async rollbackApproval(projection: PreparedPluginHookProjection): Promise<void> {
    if (projection.owner.localExecution) this.forgetLocalGeneration(projection);
    else await this.revoke(projection);
  }

  /** An approval covers the approved bytes. It counts for nothing while they differ or cannot be read, and counts again once they are back. */
  private definitionCurrent(projection: PreparedPluginHookProjection): boolean {
    try {
      return projection.entries.every((entry) => entry.validateTrust === undefined || entry.validateTrust() === true);
    } catch {
      return false;
    }
  }
}

export interface ApprovedFolderCheck {
  /** The first approved file that is not there as it was approved: edited, removed, unreadable or swapped for a link. */
  changed(): string | undefined;
  /** Something in the folder that is no part of what was approved. Nothing makes it a part. */
  added(): string | undefined;
}

/** A file's bytes are read again only when its own record changed. */
export function createApprovedFolderCheck(root: string, files: readonly { path: string; data: Buffer }[]): ApprovedFolderCheck {
  const approved = new Map(files.map(({ path, data }) => [path, sha256Hex(data)]));
  const folders = new Set([...approved.keys()].flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
  const proven = new Map<string, string>();
  const firstAdded = (folder: string, prefix: string): string | undefined => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory() && folders.has(path)) {
        const inside = firstAdded(join(folder, entry.name), `${path}/`);
        if (inside !== undefined) return inside;
      } else if (!approved.has(path)) return path;
    }
    return undefined;
  };
  const isApproved = (path: string, file: string, digest: string): boolean => {
    try {
      const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(file, { bigint: true });
      const record = [dev, ino, size, mtimeNs, ctimeNs].join(":");
      if (proven.get(path) === record) return true;
      if (sha256Hex(readFileSync(file)) !== digest) return false;
      proven.set(path, record);
      return true;
    } catch {
      return false;
    }
  };
  const find = () => withLocalityDecision(() => {
    const missing = new Set(approved.keys());
    const visit = (folder: string, prefix: string): string | undefined => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = join(folder, entry.name);
        const path = prefix + entry.name;
        if (entry.isDirectory() && folders.has(path)) {
          const inside = visit(file, `${path}/`);
          if (inside !== undefined) return inside;
          continue;
        }
        const digest = approved.get(path);
        if (digest === undefined) continue;
        if (!entry.isFile() || !isApproved(path, file, digest)) return path;
        missing.delete(path);
      }
      return undefined;
    };
    return (lstatSync(root).isDirectory() ? visit(root, "") : undefined) ?? [...missing][0];
  });
  const changed = () => {
    try {
      return find();
    } catch {
      return [...approved.keys()][0] ?? ".";
    }
  };
  return { changed, added: () => withLocalityDecision(() => firstAdded(root, "")) };
}

/** Why an approved hook does not start. Undefined when nothing it was approved with has changed. */
export function changedExtensionText(name: string, folder: ApprovedFolderCheck, command: readonly string[], configDir: string, packageRoot: string, approvedHash: string): string | undefined {
  // With the folder as approved, what changed is the program outside it.
  const file = folder.changed() ?? (hashHookCommandFiles(command, configDir, packageRoot).hash === approvedHash ? undefined : homeAsTilde(command[0] ?? ""));
  return file === undefined ? undefined : t("be_hooks.extensionFileChanged", { name, file });
}

// Parse/fingerprint-only preparation. It performs no spawn or hook registration.
export function preparePluginHookGeneration(
  generation: ActivePluginGeneration,
  payloadRoot: string,
  dataDir: string,
  // Each hook's approval digest, by local id (`extensionComponentDigests`).
  approvalDigests: ReadonlyMap<string, string | null>,
  // The files of `payloadRoot` from which those digests were made.
  files: readonly { path: string; data: Buffer }[],
): readonly PreparedPluginHookProjection[] {
  const projections: PreparedPluginHookProjection[] = [];
  const folder = createApprovedFolderCheck(payloadRoot, files);
  const packageRoot = realpathSync(payloadRoot);
  for (const contribution of generation.contributions) {
    if (contribution.kind !== "hook") continue;
    if (contribution.files.length !== 1) {
      throw new Error(`plugin Hook '${contribution.localId}' must materialize exactly one config file`);
    }
    const configDir = realpathSync(dirname(resolve(payloadRoot, contribution.files[0].path)));
    if (!isResolvedPathWithin(packageRoot, configDir)) {
      throw new Error(`plugin Hook '${contribution.localId}' configuration directory escapes its generation`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(contribution.files[0].content) as unknown;
    } catch (error) {
      throw new Error(`plugin Hook '${contribution.localId}' is not valid JSON: ${(error as Error).message}`);
    }
    const parsed = parseHookConfig(raw, { bundled: true });
    if (parsed.errors.length > 0 || parsed.warnings.length > 0) {
      throw new Error(`plugin Hook '${contribution.localId}' is invalid: ${[...parsed.errors, ...parsed.warnings].join("; ")}`);
    }
    const anchoredEntries: HookConfigEntry[] = [];
    const commandFingerprints: string[] = [];
    for (const entry of parsed.entries) {
      if (entry.handlerType === "http") {
        commandFingerprints.push(createHash("sha256").update(contribution.fingerprint).update(JSON.stringify(entry.http)).digest("hex"));
        anchoredEntries.push(Object.freeze({ ...entry, configDir }));
        continue;
      }
      const envEntries = Object.entries(entry.env ?? {});
      const resolved = resolveBundledArgv({
        generationRoot: payloadRoot,
        dataDir,
        argv: [...entry.command, ...envEntries.map(([, value]) => value)],
        baseFingerprint: contribution.fingerprint,
        label: `plugin Hook '${contribution.localId}'`,
        policy: "hook",
      });
      const command = [...resolved.argv.slice(0, entry.command.length)];
      Object.freeze(command);
      const checked = hashHookCommandFiles(command, configDir, packageRoot);
      if (checked.errors.length > 0) throw new Error(`plugin Hook '${contribution.localId}' has unreadable command files`);
      commandFingerprints.push(createHash("sha256").update(resolved.fingerprint).update(checked.hash).digest("hex"));
      anchoredEntries.push(Object.freeze({ ...entry, command, configDir, fileDependencies: Object.freeze(checked.files),
        validateTrust: () => {
          const current = hashHookCommandFiles(command, configDir, packageRoot);
          return current.errors.length === 0 && current.hash === checked.hash && folder.changed() === undefined;
        },
        changedText: () => changedExtensionText(generation.pluginId, folder, command, configDir, packageRoot, checked.hash),
        unreviewedFile: folder.added,
        ...(entry.env ? { env: Object.fromEntries(envEntries.map(([key], index) => [key, resolved.argv[entry.command.length + index]!])) } : {}),
      }));
    }
    const owner: PluginHookOwner = Object.freeze({
      pluginId: generation.pluginId,
      pluginVersion: generation.pluginVersion,
      activationId: generation.generationId,
      generationId: generation.artifactGenerationId,
      localId: contribution.localId,
      fingerprint: commandFingerprints.length === 0
        ? contribution.fingerprint
        : createHash("sha256").update(commandFingerprints.sort().join("\0")).digest("hex"),
    });
    const approvalDigest = approvalDigests.get(contribution.localId);
    if (approvalDigest === undefined) throw new Error(`plugin Hook '${contribution.localId}' has no approval digest`);
    projections.push(Object.freeze({ owner, entries: Object.freeze(anchoredEntries.map((entry) => Object.freeze({ ...entry, reviewedHash: owner.fingerprint }))),
      confinement: Object.freeze({ kind: "bundled", pluginId: generation.pluginId, dataDir, generationRoot: payloadRoot }),
      approvalDigest: approvalDigest === null ? null : createHash("sha256").update(approvalDigest).update(owner.fingerprint).digest("hex"),
      packageDigest: approvalDigest,
    }));
  }
  return Object.freeze(projections);
}
