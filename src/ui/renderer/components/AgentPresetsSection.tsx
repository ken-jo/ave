import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";
import type { AgentSetupFile } from "../../../shared/agent-setup-file.js";
import { compactionModelSelection } from "../../../shared/compaction-model.js";
import { memoryManagerModelSelection } from "../../../shared/memory-manager-model.js";
import { formatIpcError } from "../format-ipc-error.js";
import { useModelCatalog } from "../hooks/use-model-catalog.js";
import type { Orchestrator } from "../hooks/use-orchestrator.js";
import { useSafetyFilter, type SafetyFilter } from "../hooks/use-safety-filter.js";
import type { AppSettings, AveApi } from "../types.js";
import { beforeOf, changeOf, currentPreset, lacksModel, planFile, planPreset, stillHolds, writeOrPutBack, type PlanRow, type PresetId, type SetupChange, type SetupNow } from "../utils/agent-setup-plan.js";
import { requestSettingsSection } from "../utils/app-shell-requests.js";
import { SettingsSection } from "./PageShell.js";
import { SETUP_ROWS_CLASS } from "./SetupRow.js";

const PRESETS = [
  { id: "base", label: "agentPresets.base", detail: "agentPresets.baseDetail" },
  { id: "save", label: "agentPresets.save", detail: "agentPresets.saveDetail" },
  { id: "care", label: "agentPresets.care", detail: "agentPresets.careDetail" },
] as const satisfies readonly { id: PresetId; label: string; detail: string }[];

/** The last thing applied here and what it replaced. Kept while the window lives: leaving the page does not take the undo away. */
let lastApplied: { change: SetupChange; before: SetupChange } | null = null;

interface AgentPresetsProps {
  api: AveApi;
  settings: AppSettings | null | undefined;
  orchestrator: Orchestrator | null;
  onSaved: () => void;
}

/** Presets, and the whole setup as a file. Both list what would change before they change it. */
export function AgentPresetsSection({ api, settings, orchestrator, onSaved }: AgentPresetsProps) {
  const { t } = useTranslation();
  const filter = useSafetyFilter(api);
  return filter && settings && orchestrator
    ? <AgentPresets api={api} settings={settings} orchestrator={orchestrator} onSaved={onSaved} filter={filter} />
    : <SettingsSection data-settings-section="agent-presets" title={t("agentPresets.title")} description={t("agentPresets.description")}>{null}</SettingsSection>;
}

function AgentPresets({ api, settings, orchestrator, onSaved, filter }: {
  api: AveApi; settings: AppSettings; orchestrator: Orchestrator; onSaved: () => void; filter: SafetyFilter;
}) {
  const { t } = useTranslation();
  const [review, setReview] = useState<{ preset: typeof PRESETS[number] } | { setup: AgentSetupFile } | null>(null);
  // The button is disabled while its file dialog is open, so the caret has to be brought back to it by name.
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const [applied, setApplied] = useState(lastApplied);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed?: boolean } | null>(null);
  const now = useMemo((): SetupNow => {
    const { llm, marketplace, features } = settings;
    const summary = compactionModelSelection(llm, marketplace?.installedProviderPresets);
    return {
      orchestrator: orchestrator.settings,
      safetyFilter: filter.settings,
      compaction: summary.model,
      ...(summary.unavailableLabel === undefined ? {}
        : { oldCompaction: { compactionModel: llm.compactionModel ?? "", compactionModelRoute: llm.compactionModelRoute ?? "" } }),
      memoryManager: memoryManagerModelSelection(llm),
      idlePreferenceRefresh: features?.idlePreferenceRefresh ?? false,
      idleMemoryConsolidation: features?.idleMemoryConsolidation ?? false,
    };
  }, [filter.settings, orchestrator.settings, settings]);
  const current = currentPreset(now);

  const remember = (next: typeof lastApplied) => { lastApplied = next; setApplied(next); };
  /** One change at a time; null once it is done, else the reason. */
  const run = async (change: () => Promise<string | null>): Promise<string | null> => {
    setBusy(true);
    try {
      return await change();
    } catch {
      return t("useSettingsOrchestration.saveFailed");
    } finally {
      setBusy(false);
    }
  };
  const apply = async (rows: readonly PlanRow[]) => {
    const refused = await run(() => write(rows));
    if (refused === null) setReview(null);
    return refused;
  };
  const write = async (rows: readonly PlanRow[]): Promise<string | null> => {
    const change = await changeOf(api, rows);
    if (!change) return t("modelPicker.saveFailed");
    const before = beforeOf(now, change);
    const refused = await writeOrPutBack(api, change, before);
    if (refused !== null) return refused;
    remember({ change, before });
    setNote({ text: t("agentPresets.applied") });
    onSaved();
    return null;
  };
  const undo = async () => {
    if (!applied) return;
    const refused = await run(() => writeOrPutBack(api, applied.before, applied.change));
    if (refused !== null) { setNote({ text: refused, failed: true }); return; }
    remember(null);
    setNote({ text: t("agentPresets.undone") });
    onSaved();
  };
  const exportSetup = async () => {
    const refused = await run(async () => {
      const result = await api.agentSetupExport();
      if (!result.ok) return formatIpcError(result.error, undefined);
      if (result.saved) setNote({ text: result.leftOut > 0 ? t("agentPresets.exportedPart", { count: result.leftOut }) : t("agentPresets.exported") });
      return null;
    });
    if (refused !== null) setNote({ text: refused, failed: true });
  };
  const importSetup = async () => {
    let setup: AgentSetupFile | null = null;
    const refused = await run(async () => {
      const result = await api.agentSetupImport();
      if (!result.ok) return formatIpcError(result.error, undefined);
      ({ setup } = result);
      return null;
    });
    if (refused !== null) setNote({ text: refused, failed: true });
    else if (setup) { setNote(null); setReview({ setup }); }
  };

  const ready = { judge: orchestrator.judge !== undefined, filterJudge: filter.judge !== undefined };
  const mayUndo = applied !== null && stillHolds(now, applied.change) && !lacksModel(now, applied.before, ready);
  return (
    <SettingsSection data-settings-section="agent-presets" title={t("agentPresets.title")} description={t("agentPresets.description")}
      actions={(
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="agent-setup-export" onClick={() => { void exportSetup(); }}>{t("agentPresets.export")}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="agent-setup-import" onClick={({ currentTarget }) => { openerRef.current = currentTarget; void importSetup(); }}>{t("agentPresets.import")}</Button>
        </div>
      )}>
      <div className="@container">
        <div className="grid gap-2 @lg:grid-cols-3">
          {PRESETS.map((preset) => {
            const { id, label, detail } = preset;
            return <button key={id} type="button" aria-pressed={current === id} disabled={busy} data-testid={`agent-preset-${id}`}
              onClick={({ currentTarget }) => { openerRef.current = currentTarget; setNote(null); setReview({ preset }); }}
              className={cn("rounded-lg border bg-card px-4 py-3 text-left hover:bg-accent/(--opacity-half) focus-visible:outline-2 focus-visible:outline-ring",
                current === id && "border-primary")}>
              <span className="flex items-center justify-between gap-2 text-body-sm font-medium">{t(label)}{current === id ? <span aria-hidden="true">✓</span> : null}</span>
              <span className="block text-micro text-muted-foreground">{t(detail)}</span>
            </button>;
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 text-micro text-muted-foreground">
        {current === null ? <span className="mt-2" data-testid="agent-preset-custom">{t("agentPresets.custom")}</span> : null}
        <span role="status" className="not-empty:mt-2">{note && !note.failed ? note.text : ""}</span>
        {mayUndo ? <Button type="button" size="sm" variant="outline" className="mt-2" disabled={busy} data-testid="agent-setup-undo" onClick={() => { void undo(); }}>{t("agentPresets.undo")}</Button> : null}
      </div>
      {note?.failed ? <p role="alert" className="text-body-sm ave-mark-destructive">{note.text}</p> : null}
      {review === null ? null : "preset" in review ? (
        <PlanDialog
          title={t("agentPresets.reviewPreset", { name: t(review.preset.label) })}
          description={t("agentPresets.reviewPresetDetail")}
          rows={planPreset(t, review.preset.id, now, { ...ready, proposedEasy: orchestrator.proposedEasy })}
          busy={busy} openerRef={openerRef} onApply={apply} onClose={() => setReview(null)} />
      ) : <FileDialog settings={settings} setup={review.setup} now={now} busy={busy} openerRef={openerRef} onApply={apply} onClose={() => setReview(null)} />}
    </SettingsSection>
  );
}

type PlanActions = { busy: boolean; openerRef: RefObject<HTMLButtonElement | null>; onApply: (rows: readonly PlanRow[]) => Promise<string | null>; onClose: () => void };

/** A provider that has not listed its models by then is treated as one that failed to. */
const LIST_WAIT_MS = 10_000;

/** Asks the providers for their models only once a file is there to compare. The changes are listed when every model the file names is
 * settled, and stay as listed: nothing moves under the pointer. */
function FileDialog({ settings, setup, now, ...actions }: { settings: AppSettings; setup: AgentSetupFile; now: SetupNow } & PlanActions) {
  const { t } = useTranslation();
  const { options, listOf } = useModelCatalog(settings);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), LIST_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const [settled, setSettled] = useState<readonly PlanRow[] | null>(null);
  if (!settled) {
    const rows = planFile(t, setup, now, options, (provider) => {
      const list = listOf(provider);
      return late && list === "waiting" ? "failed" : list;
    });
    if (!rows.some(({ state }) => state === "waiting")) setSettled(rows);
  }
  return <PlanDialog title={t("agentPresets.reviewFile")} description={t("agentPresets.reviewFileDetail")} rows={settled} {...actions} />;
}

function PlanDialog({ title, description, rows: listed, busy, openerRef, onApply, onClose }: {
  title: string; description: string; /** Null while they are worked out. */ rows: readonly PlanRow[] | null;
} & PlanActions) {
  const rows = listed ?? [];
  const leaving = useRef(false);
  const { t } = useTranslation();
  const [refusal, setRefusal] = useState<string | null>(null);
  const needed = rows.filter(({ state }) => state === "needed");
  const changes = rows.filter(({ state }) => state === "change");
  const left = rows.filter(({ state }) => state !== "change" && state !== "needed");
  const show = ({ id }: PlanRow) => {
    leaving.current = true;
    onClose();
    requestSettingsSection({ tab: "agent-setup", section: id.startsWith("safetyFilter.") ? "agent-safety-filter" : "agent-orchestrator" });
  };
  const reason = ({ id, state, to }: PlanRow) => state === "needed" ? t(id === "orchestrator.easy" ? "agentPresets.neededEasy" : "agentPresets.neededJudge")
    : state === "by-hand" ? t("agentPresets.byHand", { value: to })
      : state === "missing" ? t("agentPresets.missing", { value: to })
        : state === "unlisted" ? t("agentPresets.unlisted", { value: to }) : t("agentPresets.otherModel", { value: to.replace("%", "") });
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-lg" data-testid="agent-setup-review" onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (!leaving.current) openerRef.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] space-y-4 overflow-y-auto">
          {[
            { heading: t("agentPresets.needed"), group: needed },
            { heading: t("agentPresets.changes"), group: changes },
            { heading: t("agentPresets.left"), group: left },
          ].map(({ heading, group }) => group.length === 0 ? null : (
            <section key={heading} aria-label={heading} className="space-y-1.5">
              <h3 className="text-micro font-medium text-muted-foreground">{heading}</h3>
              <ul className={SETUP_ROWS_CLASS}>
                {group.map((row) => (
                  <li key={row.id} data-testid={`agent-setup-row:${row.id}`} data-state={row.state} className="flex items-center justify-between gap-4 px-4 py-2.5">
                    <div className="min-w-0 space-y-0.5 text-body-sm wrap-anywhere">
                      <p className="font-medium">{row.label}</p>
                      {row.state === "change"
                        ? <p><span className="sr-only">{t("agentPresets.to", { from: row.from, to: row.to })}</span><span aria-hidden="true"><span className="text-muted-foreground">{row.from} →</span> {row.to}</span></p>
                        : <p className="text-micro text-muted-foreground">{reason(row)}</p>}
                      {row.weaker ? <p className="text-micro ave-mark-warning">{t("agentPresets.weaker")}</p> : null}
                    </div>
                    {row.state === "needed" || row.state === "by-hand"
                      ? <Button type="button" size="sm" variant="outline" className="shrink-0" aria-label={`${row.label}: ${t("agentPresets.open")}`} onClick={() => show(row)}>{t("agentPresets.open")}</Button>
                      : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {changes.length + needed.length === 0
            ? <p role="status" className="text-body-sm">{t(listed === null ? "agentPresets.waiting" : "agentPresets.nothing")}</p> : null}
        </div>
        {refusal === null ? null : <p role="alert" className="text-body-sm ave-mark-destructive">{refusal}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("agentSetup.cancel")}</Button>
          <Button type="button" disabled={busy || needed.length > 0 || changes.length === 0} data-testid="agent-setup-apply"
            onClick={() => { void onApply(changes).then(setRefusal); }}>{t("agentPresets.apply")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
