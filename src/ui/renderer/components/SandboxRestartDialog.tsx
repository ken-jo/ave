import { useRef } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import { APP_RESTART_ERROR_KEYS } from "../../../shared/app-relaunch.js";
import { useRelaunchApp } from "../hooks/use-relaunch-app.js";

export function SandboxRestartDialog({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const laterButton = useRef<HTMLButtonElement>(null);
  const { busy, error, clearError, relaunch } = useRelaunchApp();

  return <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
    <DialogContent size="sm" onOpenAutoFocus={(event) => {
      event.preventDefault();
      clearError();
      laterButton.current?.focus();
    }}>
      <DialogHeader>
        <DialogTitle>{t("permissionsTab.sandboxRestartTitle")}</DialogTitle>
        <DialogDescription>{t("permissionsTab.sandboxRestartDescription")}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="text-body-sm ave-mark-destructive">{t(APP_RESTART_ERROR_KEYS[error])}</p>}
      <DialogFooter>
        <Button ref={laterButton} variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>{t("permissionsTab.sandboxRestartLater")}</Button>
        <Button disabled={busy} onClick={() => void relaunch()}>{t("permissionsTab.sandboxRestartNow")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
