export type PluginDirectoryReadGrantRefusal =
  | "plugin-read-root-unapproved"
  | "plugin-read-root-not-fixed"
  | "plugin-read-root-reparse"
  | "plugin-read-root-empty"
  | "plugin-read-root-changed"
  | "plugin-read-root-protected"
  | "plugin-read-root-worker-ineligible"
  | "plugin-read-root-holder-unavailable"
  | "plugin-read-root-unverified"
  | "plugin-read-root-revocation-pending";

export type MxcApprovedReadHoldRefusal = Extract<PluginDirectoryReadGrantRefusal,
  "plugin-read-root-empty" | "plugin-read-root-reparse" | "plugin-read-root-unverified">;

export function isMxcApprovedReadHoldRefusal(code: unknown): code is MxcApprovedReadHoldRefusal {
  return code === "plugin-read-root-empty" || code === "plugin-read-root-reparse" || code === "plugin-read-root-unverified";
}

export class PluginDirectoryReadGrantError extends Error {
  constructor(readonly code: PluginDirectoryReadGrantRefusal, options?: ErrorOptions) {
    super(code, options);
    this.name = "PluginDirectoryReadGrantError";
  }
}

export interface PluginDirectoryReadGrantPrincipal {
  readonly pluginId: string;
  readonly installSourceIdentity: string;
  readonly approvedScopeHash: string;
  readonly workerId: string;
}

export interface PluginDirectoryReadGrantDirectory {
  readonly canonicalPath: string;
  readonly volumeIdentity: string;
  readonly directoryIdentity: string;
  readonly ancestorIdentities: readonly string[];
}

export interface PluginDirectoryReadGrant extends PluginDirectoryReadGrantPrincipal, PluginDirectoryReadGrantDirectory {
  readonly grantId: string;
  readonly approvedAt: string;
  readonly revocationPending?: true;
  readonly supervisors?: readonly DirectoryReadSupervisorIdentity[];
  readonly holderBootIdentifier?: string;
}

export interface DirectoryReadSupervisorIdentity {
  readonly pid: number;
  readonly creationTime: string;
}
