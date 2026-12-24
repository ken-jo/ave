/** Lets another computer hand work to this one, in chosen folders. */
import { useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group.js";
import { useTranslation } from "../../../i18n/react.js";
import type { OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { hostPlatform } from "../utils/host-platform.js";

export function GrantWorkDialog({ computers, projects, onAllow, onClose }: {
  /** Never empty: without one there is nobody to permit. */
  computers: readonly { readonly id: string; readonly name: string }[];
  projects: OwnComputersSnapshot["projects"];
  onAllow: (computerId: string, folderIds: readonly string[]) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [who, setWho] = useState(computers[0]?.id ?? "");
  const [folders, setFolders] = useState<readonly string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const allow = async () => {
    if (folders.length === 0) {
      setProblem(t("connections.chooseFolder"));
      return;
    }
    setBusy(true);
    const done = await onAllow(who, folders);
    setBusy(false);
    if (!done) setProblem(t("ownComputers.changeFailed"));
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-testid="grant-work-dialog">
        <DialogHeader>
          <DialogTitle>{t("connections.grantTitle")}</DialogTitle>
          <DialogDescription>
            {t("connections.grantEffect")}
            {hostPlatform() === "win32" ? ` ${t("connections.grantWindowsPrograms")}` : null}
          </DialogDescription>
        </DialogHeader>
        <fieldset className="text-body-sm">
          <legend className="mb-2 font-medium">{t("connections.grantWho")}</legend>
          <RadioGroup value={who} onValueChange={setWho} aria-label={t("connections.grantWho")}>
            {computers.map(({ id, name }) => (
              <label key={id} className="flex items-center gap-2" htmlFor={`grant-who-${id}`}>
                <RadioGroupItem id={`grant-who-${id}`} value={id} />
                <span className="min-w-0 break-words">{name} <span className="text-micro text-muted-foreground">· {t("connections.grantOwnComputer")}</span></span>
              </label>
            ))}
          </RadioGroup>
        </fieldset>
        <fieldset className="text-body-sm">
          <legend className="mb-2 font-medium">{t("connections.grantFolders")}</legend>
          <div className="grid gap-2">
            {projects.length === 0 ? <p className="text-muted-foreground">{t("connections.noFolders")}</p> : projects.map(({ id, name, path }) => (
              <label key={id} className="flex items-center gap-2" title={path} htmlFor={`grant-folder-${id}`}>
                <Checkbox
                  id={`grant-folder-${id}`}
                  checked={folders.includes(id)}
                  onCheckedChange={(checked) => {
                    setProblem(null);
                    setFolders((chosen) => checked === true ? [...chosen, id] : chosen.filter((entry) => entry !== id));
                  }}
                />
                <span className="min-w-0 truncate font-mono text-micro">{name}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="text-micro text-muted-foreground">{t("connections.grantHow")}</p>
        {problem ? <p role="alert" className="text-body-sm text-destructive">{problem}</p> : null}
        <DialogFooter className="sm:justify-start">
          {projects.length > 0 ? <Button type="button" disabled={busy} onClick={() => { void allow(); }}>{t("ownComputers.allow")}</Button> : null}
          <Button type="button" variant="outline" onClick={onClose}>{t("ownComputers.cancel")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
