/** Lets another computer hand work to this one, in chosen folders, and opens this computer for those that come over ngrok. */
import { useEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { Loader } from "../../../components/ui/loader.js";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group.js";
import { useTranslation } from "../../../i18n/react.js";
import type { OwnComputersApi, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { artifactShareApi } from "../artifact-share/share-store.js";
import { hostPlatform } from "../utils/host-platform.js";
import { NgrokOpening, useOpenProblem, type Ngrok, type OpenTime } from "./NgrokOpening.js";

/** The choice of a computer that is not connected yet and gets a key. */
const BY_KEY = "by-key";

export function GrantWorkDialog({ own, computers, projects, ngrok, hasConnected, purpose, folders: firstFolders, refresh, onAllow, onKey, onClose }: {
  own: OwnComputersApi;
  computers: readonly { readonly id: string; readonly name: string }[];
  projects: OwnComputersSnapshot["projects"];
  /** Null offers no key. */
  ngrok: Ngrok | null;
  /** A computer is connected over ngrok already, and could use the key too. */
  hasConnected: boolean;
  /** `new-key`: after one that is over. `reopen`: only opens this computer again, for those that have used a key. */
  purpose: "grant" | "new-key" | "reopen";
  /** Chosen from the start. */
  folders: readonly string[];
  refresh: () => Promise<void>;
  onAllow: (computerId: string, folderIds: readonly string[]) => Promise<boolean>;
  /** A key for these folders is ready. */
  onKey: (folderIds: readonly string[]) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const reopen = purpose === "reopen";
  const [who, setWho] = useState((purpose === "grant" ? computers[0]?.id : undefined) ?? BY_KEY);
  const [folders, setFolders] = useState(firstFolders);
  const [time, setTime] = useState<OpenTime>(8);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [isAsked, setIsAsked] = useState(false);
  const [checking, setChecking] = useState(false);
  const isGone = useRef(false);
  useEffect(() => {
    isGone.current = false;
    return () => { isGone.current = true; };
  }, []);
  const problem = useOpenProblem(ngrok);
  const isByKey = who === BY_KEY && ngrok !== null;
  const isOpen = ngrok?.state === "open";
  const isOpening = isByKey && !isOpen && (isAsked || ngrok.state === "opening");
  const offered: readonly { readonly id: string; readonly name: string; readonly path?: string }[] = isByKey ? ngrok.folders : projects;
  const chosen = folders.filter((id) => offered.some((folder) => folder.id === id));

  /** Whether everything asked for is done; what stands in the way of opening is said by the snapshot. */
  const makeKey = async (): Promise<boolean> => {
    if (!isOpen) {
      setIsAsked(true);
      const opened = await own.openNgrok(time).finally(() => setIsAsked(false));
      if (isGone.current || (!opened.ok && opened.error === "own-computers-rejected")) return true;
      if (!opened.ok) return false;
      if (reopen) {
        onClose();
        return true;
      }
    }
    const made = await own.newNgrokKey(chosen);
    if (isGone.current) return true;
    if (made.ok) onKey(chosen);
    // Opening can outlast the press that asked for both; the dialog then offers the key by itself.
    return made.ok || !isOpen;
  };
  const submit = async () => {
    if (!reopen && chosen.length === 0) {
      setMessage(t("connections.chooseFolder"));
      return;
    }
    setMessage(null);
    setBusy(true);
    const done = await (isByKey ? makeKey() : onAllow(who, chosen)).catch(() => false);
    setBusy(false);
    if (!done) setMessage(t("ownComputers.changeFailed"));
  };
  const end = async (run: () => Promise<unknown>) => {
    setBusy(true);
    await run().catch(() => undefined);
    await refresh();
    setBusy(false);
  };
  const close = () => {
    // Nothing opens unseen.
    if (isOpening) void own.closeNgrok().catch(() => undefined);
    onClose();
  };
  const checkAgain = async () => {
    setChecking(true);
    await refresh();
    setChecking(false);
  };
  const actionKey = !isByKey ? "ownComputers.allow"
    : isOpen ? "connections.makeKey"
    : problem === "not-signed-in" ? "subscriptionProvidersSection.checkAgain"
    : reopen ? "connections.open" : "connections.openAndMakeKey";
  const isWaiting = busy || (isByKey && (ngrok.state === "opening" || ngrok.state === "closing"));
  const action = isByKey && problem === "not-installed" ? null
    : isByKey && problem === "shared-artifact" ? <Button type="button" variant="danger" disabled={busy} onClick={() => { void end(async () => artifactShareApi()?.stop()); }}>{t("ngrokSetup.stop.artifact-share")}</Button>
    : isByKey && problem === "close-failed" ? <Button type="button" variant="danger" disabled={busy} onClick={() => { void end(own.closeNgrok); }}>{t("connections.closeAgain")}</Button>
    : reopen && isOpen ? null
    : (
      <Button type="button" className="gap-1.5" disabled={isWaiting} onClick={() => { void submit(); }} data-testid="grant-work-submit">
        {isWaiting ? <Loader size={14} /> : null}
        {t(actionKey)}
      </Button>
    );
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="sm:max-w-md" data-testid="grant-work-dialog" {...(reopen ? { "aria-describedby": undefined } : {})}>
        <DialogHeader>
          <DialogTitle>{t(reopen ? "connections.openThis" : "connections.grantTitle")}</DialogTitle>
          {reopen ? null : (
            <DialogDescription>
              {t("connections.grantEffect")}
              {hostPlatform() === "win32" ? ` ${t("connections.grantWindowsPrograms")}` : null}
            </DialogDescription>
          )}
        </DialogHeader>
        {reopen ? null : (
          <>
            <fieldset className="text-body-sm">
              <legend className="mb-2 font-medium">{t("connections.grantWho")}</legend>
              <RadioGroup value={who} onValueChange={setWho} disabled={busy} aria-label={t("connections.grantWho")}>
                {[
                  ...computers.map(({ id, name }) => ({ id, name, hint: t("connections.grantOwnComputer") })),
                  ...(ngrok ? [{ id: BY_KEY, name: t("connections.grantOther"), hint: t("connections.grantOtherHint") }] : []),
                ].map(({ id, name, hint }) => (
                  <label key={id} className="flex items-center gap-2" htmlFor={`grant-who-${id}`}>
                    <RadioGroupItem id={`grant-who-${id}`} value={id} />
                    <span className="min-w-0 break-words">{name} <span className="text-micro text-muted-foreground">· {hint}</span></span>
                  </label>
                ))}
              </RadioGroup>
            </fieldset>
            <fieldset className="text-body-sm">
              <legend className="mb-2 font-medium">{t("connections.grantFolders")}</legend>
              <div className="grid gap-2">
                {offered.length === 0 ? <p className="text-muted-foreground">{t("connections.noFolders")}</p> : offered.map(({ id, name, path }) => (
                  <label key={id} className="flex items-center gap-2" title={path} htmlFor={`grant-folder-${id}`}>
                    <Checkbox
                      id={`grant-folder-${id}`}
                      checked={folders.includes(id)}
                      disabled={busy}
                      onCheckedChange={(checked) => {
                        setMessage(null);
                        setFolders((before) => checked === true ? [...before, id] : before.filter((entry) => entry !== id));
                      }}
                    />
                    <span className="min-w-0 truncate font-mono text-micro">{name}</span>
                  </label>
                ))}
              </div>
              {isByKey && hasConnected ? <p className="mt-2 text-micro text-muted-foreground">{t("connections.keyReplacesFolders")}</p> : null}
            </fieldset>
          </>
        )}
        {isByKey ? (
          <NgrokOpening ngrok={ngrok} problem={problem} time={time} onTime={setTime} busy={isOpening} checking={checking} onCheckAgain={() => { void checkAgain(); }} onRun={onClose} />
        ) : <p className="text-micro text-muted-foreground">{t("connections.grantHow")}</p>}
        {message ? <p role="alert" className="text-body-sm ave-mark-destructive">{message}</p> : null}
        <DialogFooter className="sm:justify-start">
          {reopen || offered.length > 0 ? action : null}
          <Button type="button" variant="outline" onClick={close}>{t("ownComputers.cancel")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
