import type { ExtensionStartUnconfinedCause } from "./extension-start-consent.js";
import type { ProtectedNameScope } from "./mxc-extension-errors.js";
import type { WindowsPlatformIncompatibilityCode } from "./mxc-windows.js";

export type TrustedHostCause =
  | { readonly kind: "verified-mxc-limitation"; readonly code: "writable-deny-ancestor"; readonly scope: ProtectedNameScope }
  | { readonly kind: "unsupported-isolation-backend"; readonly code: WindowsPlatformIncompatibilityCode };

type WindowsExtensionRefusal = "live-deny" | "isolation-required" | "ineligible-host-start" | "backend-unverified";

export type WindowsExtensionAdmission<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> =
  | { readonly route: "mxc"; readonly plan: PreparedMxcStart }
  | { readonly route: "srt-win"; readonly plan: PreparedAccountStart }
  | { readonly route: "ordinary-windows"; readonly cause: TrustedHostCause; readonly definition: ExactLaunchDefinition }
  | { readonly route: "legacy-u2"; readonly cause: ExtensionStartUnconfinedCause }
  | { readonly route: "deny"; readonly cause: WindowsExtensionRefusal };

type BackendAdmission<PreparedMxcStart, PreparedAccountStart> =
  | { readonly kind: "mxc"; readonly plan: PreparedMxcStart }
  | { readonly kind: "srt-win"; readonly plan: PreparedAccountStart }
  | { readonly kind: "unsupported"; readonly cause: Extract<TrustedHostCause, { kind: "unsupported-isolation-backend" }>; readonly current: boolean; readonly helperHealthy: boolean }
  | { readonly kind: "mxc-limitation"; readonly cause: Extract<TrustedHostCause, { kind: "verified-mxc-limitation" }>; readonly current: boolean; readonly helperHealthy: boolean }
  | { readonly kind: "legacy-u2"; readonly cause: ExtensionStartUnconfinedCause }
  | { readonly kind: "refused" };

export interface WindowsExtensionAdmissionInput<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> {
  readonly definition: ExactLaunchDefinition;
  readonly ownerPresent: boolean;
  readonly origin: "local-desktop" | "headless" | "scheduled" | "remote" | "unattended";
  readonly isolation: "required" | "optional";
  readonly component: "plugin-child" | "mcp-stdio" | "plugin-hook" | "worker" | "process-kind";
  readonly confinedAncestor: boolean;
  readonly liveDeny: boolean;
  readonly backend: BackendAdmission<PreparedMxcStart, PreparedAccountStart>;
}

/** H → F in docs/architecture/permission-decision-tree.md. A typed F limitation has no legacy U2 exit. */
export function admitWindowsExtensionStart<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition>(
  input: WindowsExtensionAdmissionInput<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition>,
): WindowsExtensionAdmission<PreparedMxcStart, PreparedAccountStart, ExactLaunchDefinition> {
  const { backend } = input;
  if (input.liveDeny) return { route: "deny", cause: "live-deny" };
  if (backend.kind === "mxc") return { route: "mxc", plan: backend.plan };
  if (backend.kind === "srt-win") return { route: "srt-win", plan: backend.plan };
  if (input.isolation === "required" || input.confinedAncestor) return { route: "deny", cause: "isolation-required" };
  if (backend.kind === "legacy-u2") return { route: "legacy-u2", cause: backend.cause };
  if (backend.kind === "refused" || !backend.current || !backend.helperHealthy) return { route: "deny", cause: "backend-unverified" };
  // Eligibility and the reason code are part of the exact trust decision.
  // See docs/design/windows-extension-policy-contract.md#trusted-windows-host-launch and docs/design/windows-extensions-mxc.md.
  if (!input.ownerPresent || input.origin !== "local-desktop" || input.component === "worker" || input.component === "process-kind") {
    return { route: "deny", cause: "ineligible-host-start" };
  }
  return { route: "ordinary-windows", cause: backend.cause, definition: input.definition };
}
