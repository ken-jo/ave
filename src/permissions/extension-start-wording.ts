import type { ExtensionStartApprovalRow } from "../shared/permissions-events.js";

export const EXTENSION_START_KIND_KEYS: Readonly<Record<ExtensionStartApprovalRow["kind"], string>> = {
  "plugin-child": "extensionStartCard.kindPluginChild",
  "mcp-stdio": "extensionStartCard.kindMcpStdio",
  worker: "extensionStartCard.kindWorker",
  "plugin-hook": "extensionStartCard.kindPluginHook",
};

const CAUSE_KEYS: Readonly<Record<ExtensionStartApprovalRow["cause"], string>> = {
  "no-backend": "extensionStartCard.causeNoBackend",
  "readiness-deadline": "extensionStartCard.causeReadinessDeadline",
  "home-privacy-unverified": "extensionStartCard.causeHomePrivacy",
};

const WINDOWS_CAUSE_KEYS = {
  "writable-deny-ancestor": "extensionStartCard.windowsProtectedName",
  "mxc-base-container-unavailable": "extensionStartCard.windowsUnsupported",
  "image-path-unverified": "extensionStartCard.windowsExternalImage",
} as const;

export const extensionStartCauseKey = ({ cause, trustedWindows }: ExtensionStartApprovalRow): string =>
  trustedWindows === undefined ? CAUSE_KEYS[cause] : WINDOWS_CAUSE_KEYS[trustedWindows.reason];

/** A program whose image cannot be verified may run once; its definition is not offered for trust. */
export const mayTrustDefinition = ({ trustedWindows }: ExtensionStartApprovalRow): boolean =>
  trustedWindows !== undefined && trustedWindows.reason !== "image-path-unverified";
