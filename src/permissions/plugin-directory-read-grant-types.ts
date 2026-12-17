export type PluginDirectoryReadGrantRefusal =
  | "plugin-read-root-unapproved"
  | "plugin-read-root-not-fixed"
  | "plugin-read-root-reparse"
  | "plugin-read-root-changed"
  | "plugin-read-root-protected"
  | "plugin-read-root-unverified"
  | "plugin-read-root-revocation-pending";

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
}
