import type { PluginDirectoryReadGrantRefusal } from "../permissions/plugin-directory-read-grant-types.js";

export type PluginDirectoryReadSettingsRequest = { readonly pluginId: string } & (
  | { readonly action: "list" | "approve" }
  | { readonly action: "revoke"; readonly grantId: string }
);

interface PluginDirectoryReadSettingsRow {
  readonly grantId: string;
  readonly canonicalPath: string;
  readonly workerId: string;
  readonly revocationPending: boolean;
  readonly active: boolean;
}

export type PluginDirectoryReadSettingsResult =
  | { readonly ok: true; readonly workerId: string | null; readonly rows: readonly PluginDirectoryReadSettingsRow[];
      readonly approvalUnavailable?: PluginDirectoryReadGrantRefusal;
      readonly restart?: "deferred" | "failed" }
  | { readonly ok: false; readonly error: PluginDirectoryReadGrantRefusal | "unauthorized-frame" };
