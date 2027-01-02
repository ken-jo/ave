import { useCallback, useEffect, useState } from "react";
import { Button } from "../../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, HoldWhileClosing } from "../../../../components/ui/dialog.js";
import { useTranslation } from "../../../../i18n/react.js";
import type { AveHomeTrustReason, AveHomeTrustReviewView, AveHomeTrustRow } from "../../../../shared/ave-home-trust.js";
import { isIpcErrorResult } from "../../types.js";
import { SandboxRestartDialog } from "../SandboxRestartDialog.js";

const REASON_KEYS: Record<AveHomeTrustReason, string> = {
  new: "permissionsTab.homeTrustReasonNew",
  changed: "permissionsTab.homeTrustReasonChanged",
  link: "permissionsTab.homeTrustReasonLink",
  unreadable: "permissionsTab.homeTrustReasonUnreadable",
  "foreign-owner": "permissionsTab.homeTrustReasonForeignOwner",
  "foreign-access": "permissionsTab.homeTrustReasonForeignAccess",
  "foreign-read": "permissionsTab.homeTrustReasonForeignRead",
  "home-refused": "permissionsTab.homeTrustReasonHomeRefused",
  "home-recovery": "permissionsTab.homeTrustReasonHomeRecovery",
  "inheritance-unchecked": "permissionsTab.homeTrustReasonInheritanceUnchecked",
};

const isProjectRules = (key: string) => key.startsWith("permissions/project-rules");
/** The name of a project's rules file is a long hash. */
const shownKey = (key: string) => isProjectRules(key) ? key.replace(/([a-f0-9]{8})[a-f0-9]{56}(?=\.json$)/u, "$1…") : key;
/** While a rules file is damaged, its deny rules are unknown and Ave refuses calls. */
const damagedKey = (key: string) => key === "permissions.json" ? "permissionsTab.homeTrustReasonRulesDamaged"
  : isProjectRules(key) ? "permissionsTab.homeTrustReasonProjectRulesDamaged" : "permissionsTab.homeTrustReasonDamaged";

/** Another account's access is the only problem: the file is the user's own, so the row offers a permission repair. */
const isAccessReason = (reason: AveHomeTrustReason) => reason === "foreign-access" || reason === "foreign-read";

/**
 * The home content review (slice 3): items in the Ave folder that Ave did not write or the user has not approved stay unloaded,
 * and extensions run confined when a confinement backend is available, until each is approved or removed here. Approval records the hash this card showed; the item
 * loads after a restart. "Approve all" appears only when the host offers it (a clean folder from an earlier Ave version).
 */
export function HomeContentReview() {
  const { t } = useTranslation();
  const [review, setReview] = useState<AveHomeTrustReviewView | null>(null);
  const [busy, setBusy] = useState(false);
  // The host's own refusal message, or "" for the generic failure text.
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AveHomeTrustRow | null>(null);
  const [approvedThisSession, setApprovedThisSession] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await window.ave.permission.homeTrustReview();
      if (isIpcErrorResult(result)) { setError(result.message ?? ""); return; }
      setReview(result);
    } catch {
      setError("");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  // A whole-home scan that finishes after boot can add a row while the review is open.
  useEffect(() => window.ave.permission.onHomeTrustReviewChanged(() => { void load(); }), [load]);

  const act = async (run: () => Promise<{ ok: true } | { ok: false; error: string; message?: string }>, approved: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await run();
      if (!result.ok) setError(result.error === "helper-unavailable" ? t("permissionsTab.homePrivacyFixHelperUnavailable") : result.message ?? "");
      else if (approved) setApprovedThisSession(true);
    } catch {
      setError("");
    } finally {
      setBusy(false);
      await load();
    }
  };

  if (review === null || (review.rows.length === 0 && review.unavailable === undefined && !approvedThisSession)) {
    return error !== null ? <p role="alert" data-testid="home-trust-error" className="text-body-sm text-destructive">{error || t("permissionsTab.homeTrustActionFailed")}</p> : null;
  }
  const snapshotId = review.snapshotId;
  return (
    <section data-testid="home-trust-review" className="space-y-2 rounded-lg border border-warning/(--opacity-medium) bg-warning/(--opacity-soft) p-3 text-body-sm">
      <h3 className="font-semibold">{t("permissionsTab.homeTrustTitle")}</h3>
      {review.unavailable !== undefined ? (
        <p data-testid="home-trust-unavailable" className="break-all">{review.unavailable === "recovery"
          ? t("permissionsTab.homeTrustUnavailableRecovery", { path: review.configurationFolder ?? "" })
          : t("permissionsTab.homeTrustUnavailablePermissions")}</p>
      ) : review.rows.length === 0 ? (
        <p data-testid="home-trust-done">{t("permissionsTab.homeTrustDone")}</p>
      ) : (
        <>
          <p>{t(review.extensionsConfined ? "permissionsTab.homeTrustDescription" : "permissionsTab.homeTrustDescriptionUnconfined")}</p>
          {review.approveAllOffered && (
            <div className="space-y-1">
              <p>{t("permissionsTab.homeTrustApproveAllHint")}</p>
              <Button size="sm" data-testid="home-trust-approve-all" disabled={busy}
                onClick={() => void act(() => window.ave.permission.homeTrustApprove(snapshotId), true)}>
                {t("permissionsTab.homeTrustApproveAll", { count: review.rows.length })}
              </Button>
            </div>
          )}
          <ul className="space-y-2">
            {review.rows.map((row) => (
              <li key={row.key} data-testid="home-trust-row" data-key={row.key} className="space-y-1 rounded border border-border p-2">
                <p className="break-all font-mono text-micro">{row.scope === "home" ? t("permissionsTab.homeTrustWholeFolder") : shownKey(row.key)}</p>
                <p className="text-micro text-muted-foreground">{t(row.damaged ? damagedKey(row.key) : REASON_KEYS[row.reason])}</p>
                {row.summary !== undefined && <p data-testid="home-trust-summary" className="break-all text-micro">{row.summary}</p>}
                {row.hash !== undefined && <p className="font-mono text-dense text-muted-foreground">sha256 {row.hash.slice(0, 16)}</p>}
                <div className="flex gap-2">
                  {row.approvable && (
                    <Button size="sm" variant="outline" data-testid="home-trust-approve" disabled={busy}
                      onClick={() => void act(() => window.ave.permission.homeTrustApprove(snapshotId, [row.key]), true)}>
                      {t("permissionsTab.homeTrustApprove")}
                    </Button>
                  )}
                  {/* An ACL-only row is the user's own file with another account's access on it: repair, never delete. */}
                  {isAccessReason(row.reason) || row.scope === "home" ? (row.accessRepaired ? (
                    <p data-testid="home-trust-access-repaired" className="text-micro">{t("permissionsTab.homeTrustAccessRepaired")}</p>
                  ) : (
                    <Button size="sm" variant="outline" data-testid="home-trust-repair-access" disabled={busy}
                      onClick={() => void act(() => window.ave.permission.homeTrustRepairAccess(snapshotId, row.key), false)}>
                      {t("permissionsTab.homeTrustRepairAccess")}
                    </Button>
                  )) : (
                    <Button size="sm" variant="outline" data-testid="home-trust-remove" disabled={busy} onClick={() => setRemoving(row)}>
                      {t("permissionsTab.homeTrustRemove")}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {approvedThisSession && review.pendingAtBoot && (
        <div className="space-y-1">
          <p data-testid="home-trust-restart-hint">{t("permissionsTab.homeTrustRestartHint")}</p>
          <Button size="sm" variant="outline" onClick={() => setRestartOpen(true)}>{t("permissionsTab.sandboxRestartNow")}</Button>
        </div>
      )}
      {error !== null && <p role="alert" data-testid="home-trust-error" className="text-body-sm text-destructive">{error || t("permissionsTab.homeTrustActionFailed")}</p>}
      <HoldWhileClosing>{removing !== null && (
<Dialog open onOpenChange={(next) => { if (!next && !busy) setRemoving(null); }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t("permissionsTab.homeTrustRemoveTitle")}</DialogTitle>
            <DialogDescription className="break-all">{t(removing?.damaged ? "permissionsTab.homeTrustRemoveDamagedDescription" : "permissionsTab.homeTrustRemoveDescription", { path: removing === null ? "" : removing.damaged ? shownKey(removing.key) : removing.path })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setRemoving(null)}>{t("permissionsTab.homeTrustRemoveCancel")}</Button>
            <Button variant="destructive" data-testid="home-trust-remove-confirm" disabled={busy} onClick={() => {
              const row = removing;
              setRemoving(null);
              if (row) void act(() => window.ave.permission.homeTrustRemove(snapshotId, row.key), false);
            }}>{t("permissionsTab.homeTrustRemoveConfirm")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}</HoldWhileClosing>
      <SandboxRestartDialog open={restartOpen} onOpenChange={setRestartOpen} />
    </section>
  );
}
