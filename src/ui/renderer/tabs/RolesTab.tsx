import { useCallback, useEffect, useState } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Textarea } from "../../../components/ui/textarea.js";
import type { RolePreset } from "../../../data/role-presets.js";
import type { AveApi } from "../types.js";
import { AGENTS_MD_REFRESH_MESSAGES, type AgentsMdRefreshStatus } from "../../../shared/agents-md-contract.js";
import type { HomeDocsStatus } from "../../../ipc/domains/home-docs.js";
import { useNotifySaved } from "../context/SavedToastContext.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { useTranslation } from "../../../i18n/react.js";
import { errorMessage } from "../../../shared/error-message.js";
import { formatIpcError } from "../format-ipc-error.js";
import { useSettingsControls } from "../context/SettingsEditorContext.js";

const EMPTY_DRAFT: RolePreset = { id: "", name: "", systemPromptAdd: "" };

/** Stable anchor for the agent-context controls, so a link into Settings can name this section rather than a scroll offset
 * that moves with the page. */
const AGENTS_SECTION_ID = "settings-agents-md";

export function RolesTab({ api }: { api: AveApi }) {
  const { t } = useTranslation();
  const notifySaved = useNotifySaved();
  const [rolePresets, setRolePresets] = useState<RolePreset[]>([]);
  const [draft, setDraft] = useState<RolePreset>(EMPTY_DRAFT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [agentsDraft, setAgentsDraft] = useState("");
  const [agentsBase, setAgentsBase] = useState<string | null>(null);
  const [agentsRefreshStatus, setAgentsRefreshStatus] = useState<AgentsMdRefreshStatus | null>(null);
  const [agentsConflict, setAgentsConflict] = useState(false);
  const [previousAgentsDraft, setPreviousAgentsDraft] = useState<string | null>(null);
  const [homeDocs, setHomeDocs] = useState<HomeDocsStatus | null>(null);
  const [memoryIndex, setMemoryIndex] = useState("");
  const [memoryIndexBase, setMemoryIndexBase] = useState("");
  const [userPrefsDraft, setUserPrefsDraft] = useState("");
  const [quickMemory, setQuickMemory] = useState("");
  const [quickLinks, setQuickLinks] = useState("");
  const [loading, setLoading] = useState(true);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useSettingsControls([
    { id: "homeDocuments.agents", section: "roles-agents", label: t("rolesTab.sectionAgents"), disabledReason: t("rolesTab.documentResetUnavailable") },
    { id: "homeDocuments.memory", section: "roles-memory", label: t("rolesTab.sectionMemory"), disabledReason: t("rolesTab.documentResetUnavailable") },
    { id: "homeDocuments.preferences", section: "roles-preferences", label: t("rolesTab.sectionPreferences"), disabledReason: t("rolesTab.documentResetUnavailable") },
    ...rolePresets.map((preset) => ({ id: `personaPrompts.${preset.id}`, section: "roles-presets", label: preset.name,
      modified: !preset.isDefault && !preset.origin,
      disabledReason: t(preset.isDefault || preset.origin ? "rolesTab.suppliedPersonaResetUnavailable" : "rolesTab.personaResetUnavailable") })),
  ]);

  const loadSources = useCallback(async () => {
    setLoading(true);
    setError(null);
    const failures: string[] = [];

    try {
      const { prompts } = await api.listPersonaPrompts();
      setRolePresets(prompts);
      setRolesLoaded(true);
    } catch (err) {
      failures.push(`roles: ${errorMessage(err)}`);
      setRolesLoaded(false);
    }

    const [agents, memory, prefs, docs] = await Promise.allSettled([
      api.memoryGetAgentsMd(),
      api.memoryGetIndex(),
      api.memoryGetUserPrefs(),
      api.homeDocsStatus(),
    ]);
    if (agents.status === "fulfilled") {
      setAgentsRefreshStatus(agents.value.refreshStatus);
      if (agents.value.ok) {
        setAgentsDraft(agents.value.document.text);
        setAgentsBase(agents.value.document.baseline);
      } else failures.push(formatIpcError(agents.value.error, undefined));
    } else failures.push(t("formatIpcError.agentsDocBlocked"));
    if (docs.status === "fulfilled") setHomeDocs(docs.value);
    else failures.push(t("rolesTab.upgradeOffersUnavailable"));
    if (memory.status === "fulfilled") {
      setMemoryIndex(memory.value);
      setMemoryIndexBase(memory.value);
    } else failures.push(`MEMORY.md: ${errorMessage(memory.reason)}`);
    if (prefs.status === "fulfilled") setUserPrefsDraft(prefs.value);
    else
      failures.push(`user-preferences.md: ${errorMessage(prefs.reason)}`);

    if (failures.length > 0) {
      setError(failures.join("\n"));
    }
    setLoading(false);
  }, [api, t]);

  useEffect(() => {
    void loadSources();
    const unsubscribe = api.onPersonaPromptsUpdated?.(() => {
      void api
        .listPersonaPrompts()
        .then(({ prompts }) => {
          setRolePresets(prompts);
          setRolesLoaded(true);
        })
        .catch(() => {
          setRolesLoaded(false);
        });
    });
    return () => {
      unsubscribe?.();
    };
  }, [api, loadSources]);

  const reloadPersonaPrompts = useCallback(async () => {
    const { prompts } = await api.listPersonaPrompts();
    setRolePresets(prompts);
    setRolesLoaded(true);
  }, [api]);

  const startEdit = (preset: RolePreset) => {
    if (preset.isDefault) return;
    setEditingId(preset.id);
    setDraft({ ...preset });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft(EMPTY_DRAFT);
  };

  const saveDraft = async () => {
    const name = draft.name.trim();
    if (!name) return;
    setSaving("roles");
    setError(null);
    try {
      const id = editingId ?? makePersonaPromptId(name);
      const result = await api.savePersonaPrompt({
        id,
        name,
        systemPromptAdd: draft.systemPromptAdd,
      });
      if (!result.ok) throw new Error(result.error);
      await reloadPersonaPrompts();
      setStatus(t("rolesTab.statusRoleSaved"));
      notifySaved();
      cancelEdit();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const removePreset = async (id: string) => {
    const target = rolePresets.find((preset) => preset.id === id);
    if (!target || target.isDefault || target.origin) return;
    setSaving("roles");
    setError(null);
    try {
      const result = await api.deletePersonaPrompt(id);
      if (!result.ok) throw new Error(result.error);
      await reloadPersonaPrompts();
      setStatus(t("rolesTab.statusRoleDeleted"));
      notifySaved();
      if (editingId === id) cancelEdit();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const saveAgents = async () => {
    if (agentsBase === null || agentsConflict) return;
    setSaving("agents");
    setError(null);
    setStatus(null);
    try {
      const result = await api.memoryUpdateAgentsMd(agentsBase, agentsDraft);
      if (!result.ok) {
        setAgentsConflict(result.error === "agents-doc-changed");
        setError(formatIpcError(result.error, undefined));
        return;
      }
      setAgentsBase(result.document?.baseline ?? null);
      setAgentsConflict(result.document === null);
      if (result.document) setAgentsDraft(result.document.text);
      setPreviousAgentsDraft(null);
      setStatus(t(result.cleanupWarning ? "rolesTab.agentsCleanupWarning"
        : result.durabilityWarning ? "rolesTab.agentsWriteWarning" : "rolesTab.statusAgentsSaved"));
      notifySaved();
    } catch {
      setError(t("formatIpcError.agentsDocBlocked"));
    } finally {
      setSaving(null);
    }
  };

  const reloadAgents = async () => {
    setSaving("agents");
    try {
      const result = await api.memoryGetAgentsMd();
      if (!result.ok) {
        setError(formatIpcError(result.error, undefined));
        return;
      }
      setPreviousAgentsDraft(agentsDraft);
      setAgentsDraft(result.document.text);
      setAgentsBase(result.document.baseline);
      setAgentsConflict(false);
      setError(null);
    } catch {
      setError(t("formatIpcError.agentsDocBlocked"));
    } finally {
      setSaving(null);
    }
  };

  const saveUserPrefs = async () => {
    setSaving("preferences");
    setError(null);
    try {
      await api.memoryUpdateUserPrefs(userPrefsDraft);
      setStatus(t("rolesTab.statusUserPrefsSaved"));
      notifySaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const refreshUserPrefs = async () => {
    setSaving("refresh-preferences");
    setError(null);
    try {
      const result = await api.memoryRefreshUserPrefs();
      if (!result.ok) throw new Error(result.error);
      setUserPrefsDraft(result.content);
      setStatus(t("rolesTab.statusUserPrefsRefreshed"));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const refreshLongTermMemory = async () => {
    setSaving("refresh-long-term-memory");
    setError(null);
    try {
      const result = await api.memoryRefreshLongTerm();
      if (!result.ok) {
        throw new Error(
          result.error === "memory-consolidation-service-unavailable"
            ? t("rolesTab.errorLongTermMemoryConsolidationUnavailable")
            : t("rolesTab.errorLongTermMemoryConsolidationFailed"),
        );
      }
      if (result.global.status === "updated" || result.project?.status === "updated") {
        setStatus(t("rolesTab.statusLongTermMemoryConsolidated"));
        notifySaved();
      } else if (
        result.global.status === "empty" &&
        (!result.project || result.project.status === "empty")
      ) {
        setStatus(t("rolesTab.statusLongTermMemoryEmpty"));
      } else {
        setStatus(t("rolesTab.statusLongTermMemoryUpToDate"));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const refreshMemoryIndex = async () => {
    setSaving("memory-index");
    setError(null);
    try {
      const latest = await api.memoryGetIndex();
      setMemoryIndex(latest);
      setMemoryIndexBase(latest);
      setStatus(t("rolesTab.statusMemoryReloaded"));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const saveMemoryIndex = async () => {
    setSaving("memory-index-save");
    setError(null);
    try {
      const didUpdate = await api.memoryUpdateIndexIfUnchanged(
        memoryIndexBase,
        memoryIndex,
      );
      const latest = await api.memoryGetIndex();
      setMemoryIndex(latest);
      setMemoryIndexBase(latest);
      if (!didUpdate) {
        throw new Error(t("rolesTab.errorMemoryConflict"));
      }
      setStatus(t("rolesTab.statusMemorySaved"));
      notifySaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const saveQuickMemory = async () => {
    const content = quickMemory.trim();
    if (!content) return;
    setSaving("quick-memory");
    setError(null);
    try {
      const links = quickLinks.trim();
      const result = (await api.memoryUpdateIndexSections({
        urgentMemory: content,
        references: links,
      })) as { ok?: boolean; error?: string } | undefined;
      if (result && result.ok === false)
        throw new Error(
          result.error ?? t("rolesTab.errorMemorySectionSaveFailed"),
        );
      setQuickMemory("");
      setQuickLinks("");
      const latest = await api.memoryGetIndex();
      setMemoryIndex(latest);
      setMemoryIndexBase(latest);
      setStatus(t("rolesTab.statusQuickMemorySaved"));
      notifySaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(null);
    }
  };

  const memoryBusy =
    saving === "memory-index" ||
    saving === "memory-index-save" ||
    saving === "quick-memory" ||
    saving === "refresh-long-term-memory";

  const preferencesBusy =
    saving === "preferences" || saving === "refresh-preferences";

  const markers = homeDocs?.markers ?? [];

  return (
    <div className="min-w-0 space-y-6">
      <SettingsPageHeader
        title={t("rolesTab.pageTitle")}
        description={t("rolesTab.pageDescription")}
      />

      {/* Inline sections (converted from the former button-based sub-nav):
          Agents / Memory / Preferences / Roles / Preview are stacked and all
          visible, so the whole memory + persona surface scrolls as one page. */}
      <SettingsSection
        data-settings-section="roles-agents"
        id={AGENTS_SECTION_ID}
        title={t("rolesTab.sectionAgents")}
        badge={
          loading ? (
            <Badge variant="secondary">{t("rolesTab.loadingBadge")}</Badge>
          ) : undefined
        }
      >
        <div className="space-y-3" data-testid="roles-tab:agents-section">
          <span className="block min-w-0 truncate font-mono text-micro text-muted-foreground">~/.ave/AGENTS.md</span>
          <p className="text-micro text-muted-foreground">{t("rolesTab.agentsManagedHint")}</p>
          {agentsRefreshStatus ? (
            <p role="status" className="text-micro text-muted-foreground">
              {t(AGENTS_MD_REFRESH_MESSAGES[agentsRefreshStatus])}
            </p>
          ) : null}
          <Textarea
            data-setting-id="homeDocuments.agents"
            aria-label={t("rolesTab.sectionAgents")}
            value={agentsDraft}
            onChange={(event) => setAgentsDraft(event.target.value)}
            disabled={agentsBase === null || saving === "agents"}
            className="min-h-[320px] font-mono text-micro"
            data-testid="roles-tab:agents-editor"
          />
          <div className="flex flex-wrap justify-end gap-2">
            {agentsConflict ? (
              <Button size="sm" variant="outline" disabled={saving === "agents"} onClick={reloadAgents}>
                {t("rolesTab.reloadAgentsButton")}
              </Button>
            ) : null}
            {previousAgentsDraft !== null ? (
              <Button size="sm" variant="outline" disabled={saving === "agents"} onClick={() => {
                setAgentsDraft(previousAgentsDraft);
                setPreviousAgentsDraft(null);
              }}>
                {t("rolesTab.restoreAgentsDraftButton")}
              </Button>
            ) : null}
            <Button size="sm" onClick={saveAgents} disabled={agentsBase === null || saving === "agents" || agentsConflict}>
              {saving === "agents" ? t("rolesTab.savingLabel") : t("rolesTab.saveAgentsButton")}
            </Button>
          </div>

          {markers.length > 0 ? (
            <div className="space-y-2" data-testid="roles-tab:upgrade-markers">
              <div className="text-micro font-medium text-foreground">
                {t("rolesTab.upgradeMarkersTitle", { count: String(markers.length) })}
              </div>
              {markers.map((marker) => (
                <div key={marker.markerPath} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                  <span className="min-w-0 truncate font-mono text-micro">{marker.markerDisplayPath}</span>
                  <span className="shrink-0 text-micro text-muted-foreground">{t("rolesTab.markerReadOnlyNote")}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection data-settings-section="roles-memory" title={t("rolesTab.sectionMemory")}>
        <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_320px]">
          <Textarea
            data-setting-id="homeDocuments.memory"
            aria-label={t("rolesTab.sectionMemory")}
            value={memoryIndex}
            onChange={(event) => setMemoryIndex(event.target.value)}
            className="min-w-0 min-h-[420px] font-mono text-micro"
          />
          <div className="min-w-0 space-y-4">
            <div className="min-w-0 space-y-2">
              <Textarea
                data-setting-id="homeDocuments.memory"
            aria-label={t("rolesTab.quickMemoryPlaceholder")}
            value={quickMemory}
                maxLength={520}
                onChange={(event) => setQuickMemory(event.target.value)}
                placeholder={t("rolesTab.quickMemoryPlaceholder")}
                className="min-w-0 min-h-[120px] text-micro"
              />
              <div className="text-right text-dense text-muted-foreground">
                {quickMemory.length}/520
              </div>
              <Textarea
                data-setting-id="homeDocuments.memory"
            aria-label={t("rolesTab.referenceLinkPlaceholder")}
            value={quickLinks}
                onChange={(event) => setQuickLinks(event.target.value)}
                placeholder={t("rolesTab.referenceLinkPlaceholder")}
                className="min-w-0 min-h-[70px] text-micro"
              />
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={refreshMemoryIndex}
                  disabled={memoryBusy}
                >
                  {t("rolesTab.reloadButton")}
                </Button>
                <Button
                  data-testid="roles-tab:refresh-long-term-memory"
                  size="sm"
                  variant="outline"
                  onClick={refreshLongTermMemory}
                  disabled={memoryBusy}
                >
                  {saving === "refresh-long-term-memory"
                    ? t("rolesTab.consolidatingLongTermMemoryLabel")
                    : t("rolesTab.consolidateLongTermMemoryButton")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={saveMemoryIndex}
                  disabled={memoryBusy}
                >
                  {t("rolesTab.saveMemoryButton")}
                </Button>
                <Button
                  size="sm"
                  onClick={saveQuickMemory}
                  disabled={!quickMemory.trim() || memoryBusy}
                >
                  {t("rolesTab.saveToSectionButton")}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection data-settings-section="roles-preferences" title={t("rolesTab.sectionPreferences")}>
        <div className="space-y-3">
          <Textarea
            data-setting-id="homeDocuments.preferences"
            aria-label={t("rolesTab.sectionPreferences")}
            value={userPrefsDraft}
            onChange={(event) => setUserPrefsDraft(event.target.value)}
            className="min-h-[320px] font-mono text-micro"
          />
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={refreshUserPrefs}
              disabled={preferencesBusy}
            >
              {saving === "refresh-preferences"
                ? t("rolesTab.refreshingLabel")
                : t("rolesTab.refreshWithLlmButton")}
            </Button>
            <Button
              size="sm"
              onClick={saveUserPrefs}
              disabled={preferencesBusy}
            >
              {saving === "preferences"
                ? t("rolesTab.savingLabel")
                : t("rolesTab.saveUserPrefsButton")}
            </Button>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection data-settings-section="roles-presets" title={t("rolesTab.sectionRoles")}>
        <div className="space-y-3">
          <div className="space-y-2">
            {rolePresets.map((preset) => (
              <div
                key={preset.id}
                data-setting-id={`personaPrompts.${preset.id}`}
                className="rounded-md border border-border/(--opacity-stronger) p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-body-sm font-medium">
                      {preset.name}
                      {preset.isDefault ? (
                        <Badge variant="secondary" className="ml-2 text-tiny">
                          {t("rolesTab.defaultBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-1 line-clamp-2 text-micro text-muted-foreground">
                      {preset.systemPromptAdd || t("rolesTab.noRolePrompt")}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-dense"
                      onClick={() => startEdit(preset)}
                      disabled={!rolesLoaded || Boolean(preset.isDefault) || Boolean(preset.origin)}
                    >
                      {t("rolesTab.editButton")}
                    </Button>
                    {!preset.isDefault && !preset.origin ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-dense ave-mark-destructive"
                        onClick={() => void removePreset(preset.id)}
                        disabled={!rolesLoaded}
                      >
                        {t("rolesTab.deleteButton")}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="rounded-md border border-border/(--opacity-stronger) p-3">
            <div className="mb-2 text-body-sm font-medium">
              {editingId
                ? t("rolesTab.editPromptHeading")
                : t("rolesTab.newRolePromptHeading")}
            </div>
            <div className="space-y-2">
              <Input
                placeholder={t("rolesTab.namePlaceholder")}
                data-setting-id={editingId ? `personaPrompts.${editingId}` : undefined}
                data-settings-transient={editingId === null ? "true" : undefined}
                aria-label={t("rolesTab.namePlaceholder")}
            value={draft.name}
                onChange={(event) =>
                  setDraft({ ...draft, name: event.target.value })
                }
              />
              <Textarea
                placeholder={t("rolesTab.systemPromptPlaceholder")}
                data-setting-id={editingId ? `personaPrompts.${editingId}` : undefined}
                data-settings-transient={editingId === null ? "true" : undefined}
                aria-label={t("rolesTab.systemPromptPlaceholder")}
            value={draft.systemPromptAdd}
                onChange={(event) =>
                  setDraft({ ...draft, systemPromptAdd: event.target.value })
                }
                className="min-h-[90px]"
              />
              <div className="flex justify-end gap-2">
                {editingId ? (
                  <Button size="sm" variant="ghost" onClick={cancelEdit}>
                    {t("rolesTab.cancelButton")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  onClick={() => void saveDraft()}
                  disabled={
                    !rolesLoaded || !draft.name.trim() || saving === "roles"
                  }
                >
                  {editingId
                    ? t("rolesTab.updateButton")
                    : t("rolesTab.addButton")}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection data-settings-section="roles-preview" title={t("rolesTab.sectionPreview")}>
        <pre className="overflow-auto rounded-md bg-muted/(--opacity-half) p-3 text-micro leading-5">
          {t("rolesTab.contextFlow")}
        </pre>
      </SettingsSection>

      {status ? (
        <div className="text-micro text-muted-foreground">{status}</div>
      ) : null}
      {error ? (
        <div className="whitespace-pre-line text-micro ave-mark-destructive">
          {error}
        </div>
      ) : null}
    </div>
  );
}

function makePersonaPromptId(name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "persona";
  return `${slug}-${Math.random().toString(36).slice(2, 6)}`;
}
