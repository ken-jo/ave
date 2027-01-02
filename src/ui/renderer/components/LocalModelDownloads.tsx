import { useEffect, useId, useRef } from "react";
import { Button } from "../../../components/ui/button.js";
import { Progress } from "../../../components/ui/progress.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatBytes } from "../../../lib/turn-summary-format.js";
import { memoryVerdict, OFFERED_MODEL_LIMIT, type LocalModelError, type OfferedModel } from "../../../shared/local-models.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import { SafeguardsRemoved } from "./SafeguardsRemoved.js";
import { useOfferedModels, type LocalModelsAccess, type LocalModelsView } from "../hooks/use-local-models.js";
import { hostPlatform } from "../utils/host-platform.js";

const note = "text-micro text-muted-foreground wrap-anywhere";
const GUIDE_BY_PLATFORM = { mac: "https://docs.ollama.com/macos", windows: "https://docs.ollama.com/windows", linux: "https://docs.ollama.com/linux" };

/** Names, publishers and licences are not translated; some licences forbid paid use, which their short name hides. */
function useLicenceText() {
  const { t } = useTranslation();
  return (licence: string | null) => licence === null ? t("localModels.noLicence")
    : licence === "other" ? t("localModels.ownLicence")
      : /(^|-)nc(-|$)/iu.test(licence) ? t("localModels.nonCommercial", { licence }) : licence;
}

function useSizeText() {
  const { t } = useTranslation();
  return ({ gated, bytes }: OfferedModel) => gated ? t("localModels.gated") : bytes === null ? t("localModels.noSize") : formatBytes(bytes);
}

const ERROR_KEYS = {
  "not-running": "localModels.error.notRunning",
  "not-local": "localModels.error.notLocal",
  unreachable: "localModels.error.unreachable",
  "rate-limited": "localModels.error.rateLimited",
  "invalid-args": "localModels.error.listAgain",
  busy: "localModels.error.busy",
  "too-large": "localModels.error.tooLarge",
  failed: "localModels.error.failed",
} as const satisfies Record<LocalModelError, string>;

/** Why nothing can be downloaded now, with the way out. */
export function LocalServerNotice({ api, models }: { api: LocalModelsAccess; models: LocalModelsView }) {
  const { t } = useTranslation();
  const { status, check } = models;
  if (!status || status.server === "running") return null;
  const platform = hostPlatform();
  const guide = GUIDE_BY_PLATFORM[platform === "win32" ? "windows" : platform === "darwin" ? "mac" : "linux"];
  return (
    <div className="space-y-2" data-testid="local-models-server">
      <p className="text-body-sm wrap-anywhere">{t(ERROR_KEYS[status.server])}</p>
      {status.server === "not-running" ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => { void api.openExternalUrl(guide); }}>{t("localModels.installGuide")}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => { void check(); }}>{t("localModels.checkAgain")}</Button>
        </div>
      ) : null}
    </div>
  );
}

/** The models of one job that can be downloaded, each with its size, and where the list comes from. */
export function OfferedModels({ api, job, models, open = false, onOpen, className }: {
  api: LocalModelsAccess;
  job: ModelKind;
  models: LocalModelsView;
  /** The person already asked for the list; otherwise a button does. */
  open?: boolean;
  onOpen: (model: OfferedModel) => void;
  className?: string;
}) {
  const { t, locale } = useTranslation();
  const licenceText = useLicenceText();
  const sizeText = useSizeText();
  const headingId = useId();
  const { offers, load } = useOfferedModels(api, job, open);
  const { status } = models;
  const usable = status?.server === "running";
  const running = status?.download?.state === "running" ? status.download : null;
  const shown = offers.state === "ready" ? offers.models.filter(({ name }) => !status?.installed.includes(name)) : [];
  return (
    <section aria-labelledby={headingId} className={cn("space-y-2", className)} data-testid="offered-models">
      <h4 id={headingId} className="text-caption font-medium text-muted-foreground">{t("localModels.offered")}</h4>
      <LocalServerNotice api={api} models={models} />
      {usable && offers.state === "idle" ? (
        <>
          <p className={note}>{t("localModels.asksHub")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => load()} data-testid="offered-models-load">{t("localModels.load")}</Button>
        </>
      ) : null}
      {usable && offers.state !== "idle" ? (
        <>
          <div role="status">
            {offers.state === "loading" ? <p className={note}>{t("localModels.loading")}</p> : null}
            {offers.state === "failed" ? <p className="text-body-sm ave-mark-destructive">{t(ERROR_KEYS[offers.error])}</p> : null}
            {offers.state === "ready" && shown.length === 0 ? <p className={note}>{t("localModels.nothing")}</p> : null}
          </div>
          {shown.length > 0 ? (
            <ul className="space-y-1">
              {shown.map((model) => (
                <li key={model.repo} className="flex min-w-0 items-center justify-between gap-3" data-offered-model={model.repo}>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <p className="min-w-0 text-body-sm wrap-anywhere">{model.repo}</p>
                      {model.safeguardsRemoved ? <SafeguardsRemoved /> : null}
                    </div>
                    <p className={note}>{sizeText(model)} · {licenceText(model.licence)}</p>
                  </div>
                  <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => onOpen(model)}
                    aria-label={t("localModels.lookAt", { model: model.repo })}>
                    {running?.repo === model.repo ? `${percent(running)}%` : t("localModels.get")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {offers.state === "ready" ? (
            <p className={note}>
              {t(job === "guard" ? "localModels.sourceGuard" : "localModels.source", {
                count: OFFERED_MODEL_LIMIT,
                time: new Date(offers.fetchedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
              })}
            </p>
          ) : null}
          {offers.state === "loading" ? null : (
            <Button type="button" size="sm" variant="outline" onClick={() => load(true)}>{t("localModels.refresh")}</Button>
          )}
        </>
      ) : null}
    </section>
  );
}

const percent = ({ doneBytes, bytes }: { doneBytes: number; bytes: number }) => Math.floor(doneBytes / bytes * 100);

/** Everything to know before a download, then its progress. It goes on when this closes. */
export function LocalModelPanel({ api, model, job, models, onBack, onReady, className }: {
  api: LocalModelsAccess;
  model: OfferedModel;
  job: ModelKind;
  models: LocalModelsView;
  onBack: () => void;
  /** Called once the model is there and can do the job. */
  onReady?: (() => void) | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  const licenceText = useLicenceText();
  const sizeText = useSizeText();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);
  const { status, error } = models;
  const download = status?.download?.repo === model.repo ? status.download : null;
  const isHere = status?.installed.includes(model.name) === true;
  const busy = status?.download?.state === "running";
  const [publisher] = model.repo.split("/");
  const memory = status && model.bytes !== null ? memoryVerdict(model.bytes, status.memoryBytes) : null;
  const memoryText = status && memory
    ? t(({ fits: "localModels.memoryFits", slow: "localModels.memorySlow", "too-large": "localModels.memoryTooLarge" } as const)[memory],
      { memory: formatBytes(status.memoryBytes) }) : "";
  const shortOfSpace = status?.disk && model.bytes !== null && status.disk.freeBytes < model.bytes;
  const facts = [
    { term: t("localModels.publisher"), text: publisher },
    { term: t("localModels.size"), text: sizeText(model) },
    { term: t("localModels.licence"), text: licenceText(model.licence) },
    { term: t("localModels.memory"), text: memoryText, warn: memory !== null && memory !== "fits" },
    { term: t("localModels.folder"), warn: shortOfSpace === true, text: status?.disk
      ? t(shortOfSpace ? "localModels.spaceShort" : "localModels.space", { path: status.disk.path, free: formatBytes(status.disk.freeBytes) })
      : t("localModels.spaceUnknown") },
    ...(model.safeguardsRemoved ? [{ term: t("localModels.unguarded"), text: t("localModels.unguardedDetail") }] : []),
    { term: t("localModels.from"), text: `huggingface.co/${model.repo}` },
  ];
  const done = download?.state === "done" && isHere;
  const cannot = done && download.fits === false;
  const ready = done && download.fits === true;
  const told = useRef(false);
  useEffect(() => {
    if (!ready || !onReady || told.current) return;
    told.current = true;
    onReady();
  }, [ready, onReady]);
  return (
    <section aria-labelledby={headingId} className={cn("space-y-4", className)} data-testid="local-model-panel">
      <h3 ref={headingRef} id={headingId} tabIndex={-1} className="text-body font-semibold wrap-anywhere outline-none">{model.repo}</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-body-sm">
        {facts.map(({ term, text, warn }) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className={cn("wrap-anywhere", warn && "ave-mark-warning")}>{text}</dd>
          </div>
        ))}
      </dl>
      <LocalServerNotice api={api} models={models} />
      {/* In a short list the facts scroll under this, so the button and the progress stay in sight. */}
      <div className="sticky -bottom-1.5 space-y-2 bg-inherit py-2">
        {download?.state === "running" ? (
          <div className="space-y-1">
            <Progress value={download.doneBytes} max={download.bytes} aria-label={t("localModels.progress", { model: model.repo })} />
            <p className={note}>{t("localModels.progressText", { percent: percent(download), done: formatBytes(download.doneBytes), all: formatBytes(download.bytes) })}</p>
            <p className={note}>{t("localModels.goesOn")}</p>
          </div>
        ) : null}
        <p role="status" className={cn("text-body-sm empty:hidden wrap-anywhere", (cannot || download?.state === "failed" || error) && "ave-mark-destructive")}>
          {error ? t(ERROR_KEYS[error])
            : cannot ? t("localModels.cannot")
              : done ? t(ready ? "localModels.done" : "localModels.doneUnchecked")
                : download?.state === "failed" ? t("localModels.stopped", { detail: download.detail ?? "" })
                  : download?.state === "cancelled" ? t("localModels.cancelled") : null}
        </p>
        <div className="flex flex-wrap gap-2">
          {download?.state === "running" ? (
            <Button type="button" size="sm" variant="outline" onClick={() => { void models.cancel(); }}>{t("localModels.cancel")}</Button>
          ) : cannot ? (
            <Button type="button" size="sm" variant="outline" onClick={() => { void models.remove(model.name).then(onBack); }}>{t("common.delete")}</Button>
          ) : done ? null : model.bytes === null ? (
            <Button type="button" size="sm" variant="outline" onClick={() => { void api.openExternalUrl(`https://huggingface.co/${model.repo}`); }}>{t("localModels.openPage")}</Button>
          ) : (
            <Button type="button" size="sm" disabled={busy || status?.server !== "running" || memory === "too-large"}
              onClick={() => { void models.download(model.repo, job); }} data-testid="local-model-download">
              {t("localModels.getSize", { size: formatBytes(model.bytes) })}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={onBack}>{t("localModels.back")}</Button>
        </div>
        {busy && !download ? <p className={note}>{t("localModels.error.busy")}</p> : null}
      </div>
    </section>
  );
}
