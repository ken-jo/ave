import { Button } from "../../../../components/ui/button.js";
import { t } from "../../../../i18n/runtime.js";
import type { SandboxWindowsDiagnostics } from "../../../../shared/sandbox-capability-info.js";
import { useCopyFlash } from "../../hooks/use-copy-flash.js";

type HomePrivacyError = NonNullable<SandboxWindowsDiagnostics["homePrivacyError"]>;

/** The localized cause of an AVE_HOME privacy failure, shared by Permissions and Doctor. */
export function homePrivacyReasonText(error: HomePrivacyError): string {
  switch (error.category) {
    case "directory-failed": return t("permissionsTab.homePrivacyDirectoryFailed");
    case "system-root-missing": return t("permissionsTab.homePrivacySystemRootMissing");
    case "identity-failed": return t("permissionsTab.homePrivacyIdentityFailed");
    case "icacls-failed": return t("permissionsTab.homePrivacyIcaclsFailed");
    case "read-back-failed": return t("permissionsTab.homePrivacyReadBackFailed");
    case "helper-unavailable": return t("permissionsTab.homePrivacyHelperUnavailable");
    case "not-protected": return t("permissionsTab.homePrivacyNotProtected");
    case "invalid-owner-grant": return t("permissionsTab.homePrivacyInvalidOwnerGrant");
    case "owner-claim-failed": return t("permissionsTab.homePrivacyOwnerClaimFailed");
    case "reparse-point": return t("permissionsTab.homePrivacyReparsePoint");
    case "posix-root-unsafe": return t("permissionsTab.homePrivacyPosixRootUnsafe");
    case "boundary-link": return t("permissionsTab.homePrivacyBoundaryLink");
    case "boundary-unlisted": return t("permissionsTab.homePrivacyBoundaryUnlisted");
    case "extra-principals": return t("permissionsTab.homePrivacyExtraPrincipals", {
      principals: (error.extraPrincipals ?? []).map(({ sid, account }) => account ? `${sid} (${account})` : sid).join(", "),
    });
    case "workspace-extra-principals": return t("permissionsTab.homePrivacyWorkspaceExtraPrincipals", {
      principals: (error.extraPrincipals ?? []).map(({ sid, account }) => account ? `${sid} (${account})` : sid).join(", "),
    });
  }
}

/**
 * The exact repair for a home Ave would not repair itself: drop inheritance and keep one owner-only entry, then remove each explicit
 * foreign principal's grants and denies (`/remove` without `:g`; inheritance removal does not touch explicit entries). Command Prompt syntax, so `%USERNAME%` stays a literal here.
 */
function homePrivacyFixCommand(error: HomePrivacyError): string | null {
  const target = `"${error.path}"`;
  const removals = (error.extraPrincipals ?? []).filter((principal) => principal.explicit === true).map(({ sid }) => `icacls ${target} /remove *${sid}`);
  // The workspace keeps inheriting from the protected home: only its own foreign entries are removed.
  if (error.category === "workspace-extra-principals") return removals.length > 0 ? removals.join("\r\n") : null;
  if (error.category !== "extra-principals" && error.category !== "not-protected") return null;
  return [
    `icacls ${target} /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
    ...removals,
  ].join("\r\n");
}

export function HomePrivacyFixCommand({ error }: { error: HomePrivacyError }) {
  const { copied, copy } = useCopyFlash();
  const command = homePrivacyFixCommand(error);
  if (command === null) return null;
  return (
    <div data-testid="os-sandbox-windows-home-privacy-command" className="mt-2 space-y-1">
      <p>{t("permissionsTab.homePrivacyCommandIntro")}</p>
      <pre className="whitespace-pre-wrap break-all rounded bg-background/(--opacity-stronger) px-2 py-1 font-mono text-dense text-foreground">{command}</pre>
      <Button type="button" size="sm" variant="outline" data-testid="os-sandbox-windows-home-privacy-command-copy" onClick={() => copy(command)}>
        {copied ? t("permissionsTab.homePrivacyCommandCopied") : t("permissionsTab.homePrivacyCommandCopy")}
      </Button>
    </div>
  );
}
