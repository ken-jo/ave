import type { PluginConfigRetention } from "../../plugins/retired-config.js";
import type { ComponentConsent, ExtensionComponentConsent, McpInstallReviewView, ReviewedComponentConsent } from "../../shared/git-marketplace.js";
import type { PayloadFile } from "../../plugins/contribution-approval-digest.js";
import type { PluginBackgroundWork } from "../../shared/plugin-background-work.js";
import type { StagedBackgroundScope } from "../../plugins/plugin-background-effects.js";
import type { ConsentFingerprint } from "../updates/consent-record.js";
import type { AgentPluginComponents, PackageKind, PluginAuthority } from "../catalog/types.js";
import type { ContentStore, StagedContent } from "../content/store.js";
import { isSettingsOwnedContent, type LedgerEntry } from "../content/ledger.js";
import type { McpRuntimeSpec } from "../../plugins/types.js";
import type { InstallAction, InstalledPackage } from "../resolve/identity.js";
import type { ResolvedMcpServer } from "../resolve/mcp.js";
import type { PluginInstallPlan, StagedPluginArtifact } from "../resolve/plugin-ladder.js";

export interface InstalledRecord extends InstalledPackage {
  originCommit: string | null;
  /** Management evidence from an unresolved replacement journal. */
  held?: true;
  repairAllowed?: true;
  removeAllowed?: true;
  /** Held by a pause of every content install, not by this package alone. */
  installsPaused?: true;
  installId?: string;
  /** Installed byte digest; null for MCP or missing receipts.
     * A folder digest change at the same version is a refresh. */
  digest?: string | null;
}

export function contentInstallRecord(entry: LedgerEntry): InstalledRecord {
  const { kind, name, version, origin } = entry;
  return {
    kind, name,
    version: origin.sourceId === null && isSettingsOwnedContent(kind) ? null : version,
    sourceId: origin.sourceId, originCommit: origin.commit, authoredVersion: origin.authoredVersion, digest: origin.contentSha256, installId: origin.installId,
  };
}

export function contentInstallRecords(store: ContentStore): InstalledRecord[] {
  const paused = store.hasRecoveryHold();
  return store.lifecycle().flatMap((state): InstalledRecord[] => {
    if (state.state === "settled") return state.generation ? [contentInstallRecord(state.generation)] : [];
    if (state.state === "removed") return [];
    const { kind, name, canRepair, canRemove } = state.target;
    return [{ kind, name, version: null, sourceId: null, originCommit: null, held: true,
      ...(canRepair ? { repairAllowed: true } : paused ? { installsPaused: true } : {}), ...(canRemove ? { removeAllowed: true } : {}) }];
  });
}

/** Component approval is bound to its digest; legacy approvals without a digest cannot carry. */
export interface ComponentApprovalState {
  field: string;
  approvalDigest: string | null;
  approved: boolean;
  recordDigest: string | null;
}

/** Automatic and required installs carry checkpoint-two consent and the reviewed app version. */
interface InstallConsentOptions {
  /** Sees the staged consent fingerprint before anything activates; a throw installs nothing. */
  assertConsent?: (consent: ConsentFingerprint) => void;
  /** Applied by the update scheduler without the user; plugin runtime dependencies on a new download host wait for review. */
  unattended?: true;
}

export interface PluginInstallerPort {
  list(): Promise<InstalledRecord[]>;
  /** The authority of the installed plugin.json, for the update review when the index no longer lists that version. */
  installedAuthority(name: string): Promise<PluginAuthority | null>;
  install(
    plan: PluginInstallPlan,
    options: InstallConsentOptions & {
      switchSource: boolean;
      stage: (plan: PluginInstallPlan) => Promise<StagedPluginArtifact>;
      signal?: AbortSignal;
      reviewedAppVersion?: string;
      reviewedDependencies?: string;
      componentConsents?: readonly ExtensionComponentConsent[];
      /** The background work review the person was shown and installed; recorded only if the installed scope is that one. */
      backgroundConsent?: string;
      /** Policy requires this extension, so the install switches it on. */
      requiredByPolicy?: true;
    },
  ): Promise<{ action: InstallAction; staged: StagedPluginArtifact }>;
  /** What the running version declares it does by itself, and whether everything `staged` declares is already allowed; null when it is not running. */
  backgroundWork(name: string, staged: StagedBackgroundScope): Promise<{ work: PluginBackgroundWork; allowed: boolean } | null>;
  /** Consent baseline and receipt-covered files; null when not installed. */
  baseline(name: string): Promise<{ consent: ConsentFingerprint; reviewedAppVersion: string | null; enabled: boolean; files: PayloadFile[] | null } | null>;
  stagedFiles(staged: StagedPluginArtifact): PayloadFile[];
  componentApprovals(name: string): ComponentApprovalState[];
  running(name: string): boolean;
  switchedOff(name: string): boolean;
  /** The start still in progress, settled when it ends, whatever its result; null when there is none. */
  pendingStart(name: string): Promise<void> | null;
  retire(name: string, retain: PluginConfigRetention): Promise<void>;
  uninstall(name: string, retain?: PluginConfigRetention): Promise<void>;
}

export interface ContentInstallerPort {
  /** Includes recovery identities with no selected generation. */
  list(): Promise<InstalledRecord[]>;
  selected(): Promise<LedgerEntry[]>;
  installedComponents(name: string): Promise<AgentPluginComponents>;
  /** Adoption records activation already present in settings during migration. */
  install(staged: StagedContent, options: InstallConsentOptions & { switchSource: boolean; adopt: boolean; repair?: boolean; validateCandidate?: () => Promise<() => void>; componentConsents?: readonly ComponentConsent[] }): Promise<{ action: InstallAction }>;
  /** Reconstructs missing consent from the originating catalog; null when not installed. */
  baseline(kind: PackageKind, name: string, descriptor: (origin: { sourceId: string | null; commit: string | null; packagePath: string; version: string }) => Promise<{ minAppVersion: string | null; hostProtocol: string | null } | null>): Promise<ConsentFingerprint | null>;
  /** The installed package's files; null when they no longer verify. */
  installedFiles(kind: PackageKind, name: string): Promise<PayloadFile[] | null>;
  /** Null for legacy installs without their own directory. */
  installId(kind: PackageKind, name: string): Promise<string | null>;
  componentApprovals(name: string): Promise<ComponentApprovalState[]>;
  callsInFlight(name: string): Promise<boolean>;
  approveComponents(name: string, installId: string, consents: readonly ReviewedComponentConsent[]): Promise<void>;
  uninstall(kind: PackageKind, name: string, options?: { removeData: boolean; expectedSelection?: LedgerEntry; validateRemoval?: () => void }): Promise<void>;
}

export interface McpServerReview extends Pick<McpInstallReviewView, "isolation" | "approves" | "needsReview"> {
  /** The installed definition: null when there is none, undefined when it is not the recorded one. */
  shownBefore: McpRuntimeSpec | null | undefined;
  /** The installed definition may start already. */
  inUse: boolean;
}

/** A person's press on Install or Update, spent when the execution started. It belongs to that execution, however long it takes. */
export interface McpInstallPress {
  /** What the pressed plan installs; nothing else is approved. */
  definition: McpRuntimeSpec;
  /** What the window showed as the server's earlier definition. */
  /** Null: no earlier server. Undefined: the window could not show it, so nothing is approved. */
  shownBefore: McpRuntimeSpec | null | undefined;
  /** The window said that the server runs without isolation here, so its later starts need no card. */
  hostStartShown: boolean;
}

export interface McpInstallerPort {
  list(): Promise<InstalledRecord[]>;
  /** Null when this installer does not own the server. */
  baseline(name: string): Promise<ConsentFingerprint | null>;
  /** PACKAGE_POLICY_BLOCKED when the server may not be installed: checked when a plan is made and again at install. */
  admit(name: string, runtime: McpRuntimeSpec, pressed?: boolean): void;
  /** What the window must say beside the definition. `sourceId` is null for a pasted one. */
  review(name: string, runtime: McpRuntimeSpec, sourceId: string | null): Promise<McpServerReview>;
  /** `connectionWarning`: the server was added but its first connection failed. */
  install(resolved: ResolvedMcpServer, options: { switchSource: boolean; press?: McpInstallPress }): Promise<{ action: InstallAction; connectionWarning: string | null }>;
  /** Pasted server specs are bound to no source. */
  installUnbound(name: string, runtime: McpRuntimeSpec, press?: McpInstallPress): Promise<{ connectionWarning: string | null }>;
  /** Remove data only on request; otherwise return the kept directory. */
  uninstall(name: string, options: { removeData: boolean }): Promise<{ keptDataDir: string | null }>;
}

export interface InstallerPorts {
  plugin: PluginInstallerPort;
  content: ContentInstallerPort;
  mcp: McpInstallerPort;
}

export interface TokenStore {
  get(host: string): Promise<string | null>;
  has(host: string): Promise<boolean>;
  set(host: string, token: string): Promise<void>;
  delete(host: string): Promise<void>;
}
