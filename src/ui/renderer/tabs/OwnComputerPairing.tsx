/** Pairing two of the person's computers: asking from here, and being asked. */
import { useState, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import type { OwnComputerPairingFailure, OwnComputersMutationResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { PendingAnswerDot } from "../components/PendingAnswerDot.js";
import type { AveApi } from "../types.js";
import { Row, Rows } from "./connection-rows.js";

const FAILURE_KEYS: Record<OwnComputerPairingFailure, string> = {
  offline: "ownComputers.failureOffline",
  "no-answer": "ownComputers.failureNoAnswer",
  "not-ready": "ownComputers.failureNotReady",
  busy: "ownComputers.failureBusy",
  declined: "ownComputers.failureDeclined",
  expired: "ownComputers.failureExpired",
  "not-saved": "ownComputers.failureNotSaved",
};

/** Picks a computer, shows the digits, and stays open until the other computer answered. */
export function AddComputerDialog({ api, available, asking, open, onOpenChange, change }: {
  api: AveApi;
  available: OwnComputersSnapshot["available"];
  asking: OwnComputersSnapshot["asking"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  change: (run: () => Promise<OwnComputersMutationResult>) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open || asking !== null}
      onOpenChange={(next) => {
        if (next) return;
        onOpenChange(false);
        if (asking) void change(() => api.ownComputers.cancel());
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid="own-computers-dialog" {...(asking && !asking.digits ? { "aria-describedby": undefined } : {})}>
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
          <>
            <DialogDescription>{t("ownComputers.addHint")}</DialogDescription>
            <Rows>
              {!available?.length ? <Row name={t("ownComputers.noOthers")} /> : available.map(({ nodeId, name, online, paired }) => (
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
          </>
        )}
        <DialogFooter className="sm:justify-start">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              // After a failure this goes back to the list; otherwise it withdraws the request.
              onOpenChange(asking?.failure != null);
              if (asking) void change(() => api.ownComputers.cancel());
            }}
          >
            {asking?.failure ? t("ownComputers.back") : t("ownComputers.cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PairingRequestCard({ request, onAllow, onDecline }: {
  request: NonNullable<OwnComputersSnapshot["request"]>;
  onAllow: () => Promise<unknown>;
  onDecline: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  return (
    <AnswerCard testId="own-computer-request" title={t("ownComputers.requestTitle", { name: request.name })} onAllow={onAllow} onDecline={onDecline}>
      <Digits value={request.digits} label={t("ownComputers.digitsLabel", { digits: request.digits })} />
      <p>
        {t("ownComputers.compare", { name: request.name })}{" "}
        {t(request.environment ? "ownComputers.allowsEnvironment" : "ownComputers.allowsShared", { name: request.name })}{" "}
        {t("ownComputers.workIsApart")}
      </p>
    </AnswerCard>
  );
}

/** A computer that is already paired asks to open this one as a whole. */
export function EnvironmentRequestCard({ name, onAllow, onDecline }: { name: string; onAllow: () => Promise<unknown>; onDecline: () => Promise<unknown> }) {
  const { t } = useTranslation();
  return (
    <AnswerCard testId="own-computer-environment-request" title={t("ownComputers.requestTitle", { name })} onAllow={onAllow} onDecline={onDecline}>
      <p>{t("ownComputers.allowsEnvironment", { name })}</p>
    </AnswerCard>
  );
}

/** Another computer used a key of this one. It stays until the person has seen it: somebody else may have had the key. */
export function PairedByKeyCard({ computer: { name, folders }, onSeen, onCut }: {
  computer: OwnComputersSnapshot["incoming"][number];
  onSeen: () => Promise<unknown>;
  onCut: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  return (
    <AnswerCard testId="own-computer-paired" title={t("connections.pairedTitle", { name })} labels={["connections.pairedSeen", "ownComputers.cut"]} onAllow={onSeen} onDecline={onCut}>
      <p>
        {folders.length > 0 ? `${t("connections.pairedFolders", { folders: folders.join(", ") })} ` : null}
        {t("connections.pairedCheck")}
      </p>
    </AnswerCard>
  );
}

function AnswerCard({ testId, title, labels: [allowKey, declineKey] = ["ownComputers.allow", "ownComputers.decline"], onAllow, onDecline, children }: {
  testId: string;
  title: string;
  labels?: readonly [string, string];
  onAllow: () => Promise<unknown>;
  onDecline: () => Promise<unknown>;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const answer = async (send: () => Promise<unknown>) => {
    setBusy(true);
    await send();
    setBusy(false);
  };
  return (
    <section
      aria-labelledby={`${testId}-title`}
      className="mb-5 overflow-hidden rounded-lg bg-card shadow-(--depth-plane)"
      data-testid={testId}
      data-settings-transient
    >
      <h3 id={`${testId}-title`} className="flex items-center gap-2 border-b border-border px-3.5 py-2.5 text-body-sm font-semibold">
        <PendingAnswerDot testId={`${testId}-dot`} inline />
        <span className="min-w-0 break-words">{title}</span>
      </h3>
      <div className="grid gap-3 px-3.5 py-3 text-body-sm">
        {children}
        <div className="flex gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => { void answer(onAllow); }}>
            {t(allowKey)}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { void answer(onDecline); }}>{t(declineKey)}</Button>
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
