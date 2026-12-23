/** The person's own computers: which ones this one may hand work to, which ones may hand work here, and pairing two of them. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { Label } from "../../../components/ui/label.js";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";
import type { OwnComputerPairingFailure, OwnComputersMutationResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { PendingAnswerDot } from "../components/PendingAnswerDot.js";
import { SettingsSection } from "../components/PageShell.js";
import type { AveApi } from "../types.js";
import { relativeTime } from "./git-marketplace/labels.js";

const FAILURE_KEYS: Record<OwnComputerPairingFailure, string> = {
  offline: "ownComputers.failureOffline",
  "no-answer": "ownComputers.failureNoAnswer",
  "not-ready": "ownComputers.failureNotReady",
  busy: "ownComputers.failureBusy",
  declined: "ownComputers.failureDeclined",
  expired: "ownComputers.failureExpired",
  "not-saved": "ownComputers.failureNotSaved",
};

const STATE_KEYS = { connected: "ownComputers.stateConnected", offline: "ownComputers.stateOffline", ended: "ownComputers.stateEnded" } as const;

/** `unavailable`: Tailscale is not set up on this computer, or gives no list. */
type Reading = OwnComputersSnapshot | "unavailable" | null;

export function OwnComputersSection({ api, onSetUpTailscale }: { api: AveApi; onSetUpTailscale: () => void }) {
  const { t, locale } = useTranslation();
  const [reading, setReading] = useState<Reading>(null);
  const [adding, setAdding] = useState(false);
  const [cutting, setCutting] = useState<{ readonly id: string; readonly name: string; readonly note?: string } | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    const result = await api.ownComputers.snapshot().catch(() => null);
    setReading(result?.ok ? result.snapshot : "unavailable");
  }, [api]);
  useEffect(() => {
    void refresh();
    return api.ownComputers.onChanged(() => { void refresh(); });
  }, [api, refresh]);

  // From here the request keeps the dialog open, so it closes by itself once the other computer allowed it.
  const isAsking = reading !== null && reading !== "unavailable" && reading.asking !== null;
  useEffect(() => { if (isAsking) setAdding(false); }, [isAsking]);

  const change = async (run: () => Promise<OwnComputersMutationResult>): Promise<boolean> => {
    const result = await run().catch(() => null);
    setFailed(result?.ok !== true);
    return result?.ok === true;
  };
  if (reading === null) return null;
  const snapshot = reading === "unavailable" ? null : reading;
  const { asking = null, request = null, incoming = [], outgoing = [] } = snapshot ?? {};

  return (
    <div data-testid="own-computers">
      {request ? (
        <PairingRequestCard
          key={request.id}
          request={request}
          onAllow={(folderIds) => change(() => api.ownComputers.allow(request.id, folderIds))}
          onDecline={() => change(() => api.ownComputers.decline(request.id))}
        />
      ) : null}
      {failed ? <p role="alert" className="pb-3 text-body-sm text-destructive">{t("ownComputers.changeFailed")}</p> : null}
      <SettingsSection
        data-settings-section="remote-own-computers"
        title={t("ownComputers.title")}
        actions={snapshot?.available ? (
          <Button type="button" size="sm" variant="outline" onClick={() => { setAdding(true); void refresh(); }} data-testid="own-computers-add">{t("ownComputers.add")}</Button>
        ) : null}
      >
        <Rows>
          {!snapshot?.available ? (
            <Row name={t("ownComputers.needsTailscale")}>
              <Button type="button" size="sm" variant="outline" onClick={onSetUpTailscale}>{t("ownComputers.setUpTailscale")}</Button>
            </Row>
          ) : outgoing.length === 0 ? <Row name={t("ownComputers.none")} /> : outgoing.map(({ id, name, state, origin }) => (
            <Row key={id} name={name} detail={t(STATE_KEYS[state])} live={state === "connected"}>
              <Button type="button" size="sm" variant="outline" disabled={origin === null} onClick={() => { if (origin) void api.openExternalUrl(origin); }}>
                {t("ownComputers.openConversation")}
              </Button>
              <Button type="button" size="sm" variant="outline" aria-label={t("ownComputers.cutNamed", { name })} onClick={() => setCutting({ id, name, note: state === "offline" ? t("ownComputers.cutStaysThere", { name }) : undefined })}>
                {t("ownComputers.cut")}
              </Button>
            </Row>
          ))}
        </Rows>
      </SettingsSection>
      {incoming.length > 0 ? (
        <SettingsSection title={t("ownComputers.incomingTitle")}>
          <Rows>
            {incoming.map(({ id, name, folders, lastUsedAt }) => (
              <Row
                key={id}
                name={name}
                live={false}
                detail={[folders.join(", ") || t("ownComputers.noFoldersLeft"), t("ownComputers.lastUsed", { when: relativeTime(new Date(lastUsedAt).toISOString(), locale) })].join(" · ")}
              >
                <Button type="button" size="sm" variant="outline" aria-label={t("ownComputers.cutNamed", { name })} onClick={() => setCutting({ id, name, note: t("ownComputers.cutKeepsBrowser") })}>
                  {t("ownComputers.cut")}
                </Button>
              </Row>
            ))}
          </Rows>
        </SettingsSection>
      ) : null}

      <Dialog
        open={adding || asking !== null}
        onOpenChange={(open) => {
          if (open) return;
          setAdding(false);
          if (asking) void change(() => api.ownComputers.cancel());
        }}
      >
        <DialogContent className="sm:max-w-md" data-testid="own-computers-dialog" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{asking?.digits ? t("ownComputers.allowThere", { name: asking.name }) : t("ownComputers.add")}</DialogTitle>
          </DialogHeader>
          {asking?.digits ? (
            <>
              <Digits value={asking.digits} label={t("ownComputers.digitsLabel", { digits: asking.digits })} />
              <DialogDescription>{t("ownComputers.whereToAllow", { name: asking.name })}</DialogDescription>
              <p role="status" className="text-body-sm text-muted-foreground">{t("ownComputers.waiting")}</p>
            </>
          ) : asking ? (
            <p role={asking.failure ? "alert" : "status"} className="text-body-sm">
              {asking.failure ? t(FAILURE_KEYS[asking.failure], { name: asking.name }) : t("ownComputers.connecting")}
            </p>
          ) : (
            <Rows>
              {!snapshot?.available?.length ? <Row name={t("ownComputers.noOthers")} /> : snapshot.available.map(({ nodeId, name, online, paired }) => (
                <button
                  key={nodeId}
                  type="button"
                  disabled={!online || paired}
                  onClick={() => { void change(() => api.ownComputers.ask(nodeId)); }}
                  className="flex w-full min-w-0 items-center justify-between gap-3 px-3 py-2.5 text-left text-body-sm outline-none hover:bg-accent/(--opacity-half) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:text-muted-foreground"
                >
                  <span className="min-w-0 truncate">{name}</span>
                  <span className="shrink-0 text-micro text-muted-foreground">{paired ? t("ownComputers.added") : online ? "" : t("ownComputers.stateOffline")}</span>
                </button>
              ))}
            </Rows>
          )}
          <DialogFooter className="sm:justify-start">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // After a failure this goes back to the list; otherwise it withdraws the request.
                setAdding(asking?.failure != null);
                if (asking) void change(() => api.ownComputers.cancel());
              }}
            >
              {asking?.failure ? t("ownComputers.back") : t("ownComputers.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={cutting !== null} onOpenChange={(open) => { if (!open) setCutting(null); }}>
        <DialogContent className="sm:max-w-md" data-testid="own-computers-cut-dialog">
          <DialogHeader>
            <DialogTitle>{t("ownComputers.cutQuestion", { name: cutting?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("ownComputers.cutEffect")}{cutting?.note ? ` ${cutting.note}` : ""}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:justify-start">
            <Button
              type="button"
              onClick={() => {
                const id = cutting?.id;
                setCutting(null);
                if (id) void change(() => api.ownComputers.cut(id));
              }}
            >
              {t("ownComputers.cut")}
            </Button>
            <Button type="button" variant="outline" onClick={() => setCutting(null)}>{t("ownComputers.cancel")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function PairingRequestCard({ request, onAllow, onDecline }: {
  request: NonNullable<OwnComputersSnapshot["request"]>;
  onAllow: (folderIds: readonly string[]) => Promise<boolean>;
  onDecline: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [needsFolder, setNeedsFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const answer = async (send: () => Promise<boolean>) => {
    setBusy(true);
    await send();
    setBusy(false);
  };
  return (
    <section
      aria-labelledby="own-computer-request-title"
      className="mb-5 overflow-hidden rounded-lg bg-card shadow-(--depth-plane)"
      data-testid="own-computer-request"
      data-settings-transient
    >
      <h3 id="own-computer-request-title" className="flex items-center gap-2 border-b border-border px-3.5 py-2.5 text-body-sm font-semibold">
        <PendingAnswerDot testId="own-computer-request-dot" inline />
        {t("ownComputers.requestTitle", { name: request.name })}
      </h3>
      <div className="grid gap-3 px-3.5 py-3 text-body-sm">
        <Digits value={request.digits} label={t("ownComputers.digitsLabel", { digits: request.digits })} />
        <p>{t("ownComputers.compare", { name: request.name })}</p>
        <fieldset className="grid gap-2">
          <legend className="pb-2 font-medium">{t("ownComputers.folders")}</legend>
          {request.folders.length === 0 ? <p className="text-muted-foreground">{t("ownComputers.noProjects")}</p> : request.folders.map(({ id, name, path }) => (
            <Label key={id} className="flex min-w-0 items-center gap-2 font-normal" title={path}>
              <Checkbox
                checked={chosen.includes(id)}
                onCheckedChange={(checked) => {
                  setChosen(checked === true ? [...chosen, id] : chosen.filter((entry) => entry !== id));
                  setNeedsFolder(false);
                }}
              />
              <span className="min-w-0 truncate">{name}</span>
            </Label>
          ))}
        </fieldset>
        {needsFolder ? <p role="alert" className="text-destructive">{t("ownComputers.chooseFolder")}</p> : null}
        <div className="flex gap-2">
          <Button type="button" size="sm" disabled={busy || request.folders.length === 0} onClick={() => { if (chosen.length === 0) setNeedsFolder(true); else void answer(() => onAllow(chosen)); }}>
            {t("ownComputers.allow")}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { void answer(onDecline); }}>{t("ownComputers.decline")}</Button>
        </div>
      </div>
    </section>
  );
}

function Digits({ value, label }: { value: string; label: string }) {
  return (
    <div role="img" aria-label={label} data-testid="own-computer-digits" className="rounded-lg bg-muted px-3 py-3 text-center font-mono text-2xl font-semibold tracking-wider">
      {value.slice(0, 3)} {value.slice(3)}
    </div>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-border overflow-hidden rounded-lg bg-card shadow-(--depth-plane)">{children}</div>;
}

function Row({ name, detail, live, children }: { name: string; detail?: string; live?: boolean; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-3">
      <div className="min-w-0 flex-[1_1_10rem] text-body-sm">
        <div className={cn("truncate", detail && "font-medium")}>{name}</div>
        {detail ? (
          <div className="flex items-center gap-2 text-micro text-muted-foreground">
            <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", live ? "bg-success" : "bg-muted-foreground/(--opacity-half)")} />
            <span className="min-w-0">{detail}</span>
          </div>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 gap-2">{children}</div> : null}
    </div>
  );
}
