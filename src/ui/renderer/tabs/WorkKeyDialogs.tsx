/** The one-time key that connects two computers over ngrok: shown on the one that takes the work, entered on the one that sends it. */
import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { Loader } from "../../../components/ui/loader.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { useTranslation } from "../../../i18n/react.js";
import type { NgrokConnectResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";

/** Minutes and seconds until then; null once it is over. Nothing announces the end of a key, so the clock here decides. */
export function useKeyLeft(until: number | null): string | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (until === null) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1_000);
    return () => clearInterval(timer);
  }, [until]);
  const seconds = until === null ? 0 : Math.ceil((until - Date.now()) / 1_000);
  return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : null;
}

export function WorkKeyDialog({ keyLine, hasConnected, onNewKey, onDrop, onClose }: {
  keyLine: NonNullable<OwnComputersSnapshot["ngrok"]>["key"];
  /** A computer is connected over ngrok already, and could use this key too. */
  hasConnected: boolean;
  onNewKey: () => void;
  onDrop: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopyFlash();
  const left = useKeyLeft(keyLine?.until ?? null);
  const live = keyLine !== null && left !== null ? keyLine : null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-testid="work-key-dialog">
        <DialogHeader>
          <DialogTitle>{t(!live ? "connections.keyOverTitle" : live.isRenewal ? "connections.renewKeyTitle" : "connections.keyTitle")}</DialogTitle>
          <DialogDescription>{t(live ? "connections.keyWhere" : "connections.keyOver")}</DialogDescription>
        </DialogHeader>
        {live ? (
          <>
            <code className="block select-all break-all rounded-lg bg-muted px-3 py-3 font-mono text-body-sm" data-testid="work-key-line">{live.line}</code>
            <p className="text-body-sm">{t(live.isRenewal ? "connections.renewKeyNote" : "connections.keyWarning")}{hasConnected && !live.isRenewal ? ` ${t("connections.keyReplacesFolders")}` : null}</p>
            <p className="text-micro text-muted-foreground">{t("connections.waitingLeft", { left: left ?? "" })}</p>
          </>
        ) : null}
        <DialogFooter className="sm:justify-start">
          {live ? (
            <Button type="button" className="gap-1.5" onClick={() => copy(live.line)} data-testid="work-key-copy">
              {copied ? <Check className="size-3" aria-hidden={true} /> : <Copy className="size-3" aria-hidden={true} />}
              {t(copied ? "subscriptionProvidersSection.commandCopied" : "subscriptionProvidersSection.copyCommand")}
            </Button>
          ) : <Button type="button" onClick={onNewKey}>{t("connections.newKey")}</Button>}
          <Button type="button" variant="outline" onClick={onClose}>{t("connections.close")}</Button>
          {live ? <Button type="button" variant="outline" onClick={onDrop}>{t("connections.dropKey")}</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ConnectFailure = Extract<NgrokConnectResult, { ok: false }>["error"];
const CONNECT_FAILURE_KEYS: Record<ConnectFailure, string> = {
  "bad-key": "connections.connectBadKey",
  refused: "connections.connectRefused",
  offline: "connections.connectOffline",
  "not-saved": "connections.connectNotSaved",
  "own-computers-rejected": "connections.connectFailed",
};

export function ConnectByKeyDialog({ connect, onConnected, onClose }: {
  connect: (line: string) => Promise<NgrokConnectResult>;
  onConnected: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [line, setLine] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setProblem(null);
    const result = await connect(line).catch(() => null);
    setBusy(false);
    if (result?.ok) onConnected();
    // The check in front of the call can refuse with a word of its own.
    else setProblem(CONNECT_FAILURE_KEYS[result?.error ?? "own-computers-rejected"] ?? "ownComputers.changeFailed");
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-testid="connect-by-key-dialog">
        <DialogHeader>
          <DialogTitle>{t("connections.enterKey")}</DialogTitle>
          <DialogDescription>{t("connections.connectHint")}</DialogDescription>
        </DialogHeader>
        <label className="grid gap-1.5 text-body-sm" htmlFor="connection-key">
          <span className="font-medium">{t("connections.keyName")}</span>
          <Textarea
            id="connection-key"
            className="break-all font-mono"
            spellCheck={false}
            autoComplete="off"
            value={line}
            disabled={busy}
            aria-invalid={problem === "connections.connectBadKey"}
            onChange={(event) => {
              setLine(event.target.value);
              setProblem(null);
            }}
          />
        </label>
        {problem ? <p role="alert" className="text-body-sm ave-mark-destructive">{t(problem)}</p> : null}
        <DialogFooter className="sm:justify-start">
          <Button type="button" className="gap-1.5" disabled={busy || line.trim() === ""} onClick={() => { void submit(); }}>
            {busy ? <Loader size={14} /> : null}
            {t(busy ? "connections.connecting" : "connections.connect")}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>{t("ownComputers.cancel")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
