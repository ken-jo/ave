import { useMemo, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";
import type { AgentSetupFile, AgentSetupSource } from "../../../shared/agent-setup-file.js";
import { compactionModelSelection } from "../../../shared/compaction-model.js";
import { memoryManagerModelSelection } from "../../../shared/memory-manager-model.js";
import { formatIpcError } from "../format-ipc-error.js";
import { useModelCatalog } from "../hooks/use-model-catalog.js";
import type { Orchestrator } from "../hooks/use-orchestrator.js";
import { useSafetyFilter, type SafetyFilter } from "../hooks/use-safety-filter.js";
import type { AppSettings, AveApi } from "../types.js";
import { beforeOf, changeOf, currentPreset, lacksModel, planFile, planPreset, stillHolds, writeSetup, type PlanRow, type PresetId, type SetupChange } from "../utils/agent-setup-plan.js";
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
  const [applied, setApplied] = useState(lastApplied);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed?: boolean } | null>(null);
  const now = useMemo((): AgentSetupSource => ({
    orchestrator: orchestrator.settings,
    safetyFilter: filter.settings,
    compaction: compactionModelSelection(settings.llm, settings.marketplace?.installedProviderPresets).model,
    memoryManager: memoryManagerModelSelection(settings.llm),
    idlePreferenceRefresh: settings.features?.idlePreferenceRefresh ?? false,
    idleMemoryConsolidation: settings.features?.idleMemoryConsolidation ?? false,
  }), [filter.settings, orchestrator.settings, settings]);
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
  const apply = (rows: readonly PlanRow[]) => run(async () => {
    const change = await changeOf(api, rows);
    if (!change) return t("modelPicker.saveFailed");
    const before = beforeOf(now, change);
    let refused: string | null;
    try {
      refused = await writeSetup(api, change);
    } catch (error) {
      await writeSetup(api, before);
      throw error;
    }
    if (refused !== null) {
      await writeSetup(api, before);
      return refused;
    }
    remember({ change, before });
    setNote({ text: t("agentPresets.applied") });
    setReview(null);
    onSaved();
    return null;
  });
  const undo = async () => {
    if (!applied) return;
    const refused = await run(() => writeSetup(api, applied.before));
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
    const refused = await run(async () => {
      const result = await api.agentSetupImport();
      if (!result.ok) return formatIpcError(result.error, undefined);
      if (result.setup) { setNote(null); setReview({ setup: result.setup }); }
      return null;
    });
    if (refused !== null) setNote({ text: refused, failed: true });
  };

  const ready = { judge: orchestrator.judge !== undefined, filterJudge: filter.judge !== undefined };
  const mayUndo = applied !== null && stillHolds(now, applied.change) && !lacksModel(now, applied.before, ready);
  return (
    <SettingsSection data-settings-section="agent-presets" title={t("agentPresets.title")} description={t("agentPresets.description")}
      actions={(
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="agent-setup-export" onClick={() => { void exportSetup(); }}>{t("agentPresets.export")}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="agent-setup-import" onClick={() => { void importSetup(); }}>{t("agentPresets.import")}</Button>
        </div>
      )}>
      <div className="@container">
        <div className="grid gap-2 @lg:grid-cols-3">
          {PRESETS.map((preset) => {
            const { id, label, detail } = preset;
            return <button key={id} type="button" aria-pressed={current === id} disabled={busy} data-testid={`agent-preset-${id}`}
              onClick={() => { setNote(null); setReview({ preset }); }}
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
      {note?.failed ? <p role="alert" className="text-body-sm text-destructive">{note.text}</p> : null}
      {review === null ? null : "preset" in review ? (
        <PlanDialog
          title={t("agentPresets.reviewPreset", { name: t(review.preset.label) })}
          description={t("agentPresets.reviewPresetDetail")}
          rows={planPreset(t, review.preset.id, now, { ...ready, proposedEasy: orchestrator.proposedEasy })}
          busy={busy} onApply={apply} onClose={() => setReview(null)} />
      ) : <FileDialog settings={settings} setup={review.setup} now={now} busy={busy} onApply={apply} onClose={() => setReview(null)} />}
    </SettingsSection>
  );
}

type PlanActions = { busy: boolean; onApply: (rows: readonly PlanRow[]) => Promise<string | null>; onClose: () => void };

/** Asks the providers for their models only once a file is there to compare. */
function FileDialog({ settings, setup, now, ...actions }: { settings: AppSettings; setup: AgentSetupFile; now: AgentSetupSource } & PlanActions) {
  const { t } = useTranslation();
  const { options } = useModelCatalog(settings);
  return <PlanDialog title={t("agentPresets.reviewFile")} description={t("agentPresets.reviewFileDetail")} rows={planFile(t, setup, now, options)} {...actions} />;
}

function PlanDialog({ title, description, rows, busy, onApply, onClose }: { title: string; description: string; rows: readonly PlanRow[] } & PlanActions) {
  const { t } = useTranslation();
  const [refusal, setRefusal] = useState<string | null>(null);
  const needed = rows.filter(({ state }) => state === "needed");
  const changes = rows.filter(({ state }) => state === "change");
  const left = rows.filter(({ state }) => state !== "change" && state !== "needed");
  const show = ({ id }: PlanRow) => {
    onClose();
    requestSettingsSection({ tab: "agent-setup", section: id.startsWith("safetyFilter.") ? "agent-safety-filter" : "agent-orchestrator" });
  };
  const reason = ({ id, state, to }: PlanRow) => state === "needed" ? t(id === "orchestrator.easy" ? "agentPresets.neededEasy" : "agentPresets.neededJudge")
    : state === "by-hand" ? t("agentPresets.byHand", { value: to })
      : state === "missing" ? t("agentPresets.missing", { value: to }) : t("agentPresets.otherModel", { value: to.replace("%", "") });
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-lg" data-testid="agent-setup-review">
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
                      {row.weaker ? <p className="text-micro text-warning">{t("agentPresets.weaker")}</p> : null}
                    </div>
                    {row.state === "needed" || row.state === "by-hand"
                      ? <Button type="button" size="sm" variant="outline" className="shrink-0" aria-label={`${row.label}: ${t("agentPresets.open")}`} onClick={() => show(row)}>{t("agentPresets.open")}</Button>
                      : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {changes.length + needed.length === 0 ? <p className="text-body-sm">{t("agentPresets.nothing")}</p> : null}
        </div>
        {refusal === null ? null : <p role="alert" className="text-body-sm text-destructive">{refusal}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("agentSetup.cancel")}</Button>
          <Button type="button" disabled={busy || needed.length > 0 || changes.length === 0} data-testid="agent-setup-apply"
            onClick={() => { void onApply(changes).then(setRefusal); }}>{t("agentPresets.apply")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
