/** Share the bootstrap wire union across main, preload, and renderer. */

/** Keep skip reasons closed so renderers can translate policy outcomes. */
export type BootstrapSkipReason = "e2e-isolated";

interface BootstrapSkip {
  reason: BootstrapSkipReason;
}

/** Computed keys need explicit locale-table checks; literal translation scans cannot see them. */
export const BOOTSTRAP_SKIP_MESSAGE_KEY: Record<BootstrapSkipReason, string> = {
  "e2e-isolated": "bootstrapStatusPill.skippedE2eIsolated",
};

/** A retry cannot clear a file Ave holds for review; the user approves it in Settings. */
type BootstrapErrorReason = "pending-review";

/** Why an extension would start without OS isolation, and the platform it would start on: the pill names the fix for both. */
export interface BootstrapConsentRequired {
  cause: "no-backend" | "readiness-deadline" | "home-privacy-unverified";
  platform: "win32" | "darwin" | "linux";
}

export type AppBootstrapStatus =
  | { phase: "start" }
  /** Installed and failed values are plugin ids; skipped describes an entirely skipped pass. */
  | {
      phase: "complete";
      installed: string[];
      /** consentRequired: the extension would start without OS isolation and no one approved it. */
      failed: Array<{ id: string; error: string; consentRequired?: BootstrapConsentRequired; reason?: "check-timeout" }>;
      skipped?: BootstrapSkip;
    }
  /** Bootstrap-level failure messages appear verbatim in the renderer banner; pending-review failures are fixed in Settings instead. */
  | { phase: "error"; message: string; reason?: BootstrapErrorReason };
