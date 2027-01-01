import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { isSecuritySettingsPatch } from "../../../shared/security-settings.js";
import { SECTION_SETTING_CONTROLS, effectiveSettingValue, settingPatch, settingValuesEqual } from "../settings-modified.js";
import { isIpcErrorResult, type AppSettings, type AveApi, type DeepPartial } from "../types.js";

/** A control names its canonical setting; separate stores provide presence/default/reset adapters. */
export interface SettingsControlDescriptor {
  id: string;
  section: string;
  label: string;
  modified?: boolean;
  reset?: () => Promise<void>;
  disabledReason?: string;
  loading?: boolean;
  loadError?: string;
}
/**
 * Reads a section makes from stores other than the settings document, kept for as long as the settings view they answer for:
 * the same loaded settings and the same reload. A section that mounts again because a search shows every panel takes
 * the answer it already had. Independent stores must invalidate their answers
 * on changes or revalidate when their tab becomes active.
 */
export interface SettingsEditorCache {
  /** The settled answer for `key` over the current settings view, if there is one. */
  peek: <T>(key: string) => T | undefined;
  /** The answer for `key` over the current settings view; `fresh` asks again even when one is held. */
  load: <T>(key: string, read: () => Promise<T>, options?: { fresh?: boolean }) => Promise<T>;
  invalidate: (key: string) => void;
}
/** Cache keys shared by more than one section; each names the read it holds. */
export const PERMISSION_JUDGE_CACHE_KEY = "permission.judge";
interface SettingsEditorCacheEntry {
  settings: AppSettings | null;
  epoch: number;
  promise: Promise<unknown>;
  settled?: { value: unknown };
}
interface SettingsEditorState {
  settings: AppSettings | null;
  /** Whether `settings` was read for the current reload; after a reload the copy is the previous one until the read returns. */
  settingsCurrent: boolean;
  defaults: AppSettings | null;
  modifiedOnly: boolean;
  reloadEpoch: number;
  register: (owner: object, controls: readonly SettingsControlDescriptor[]) => void;
  unregister: (owner: object) => void;
  reset: (path: string) => Promise<void>;
  cache: SettingsEditorCache;
  refreshSettings: () => Promise<AppSettings>;
}
/**
 * The registered controls change whenever any section registers or finishes loading. They live in their own context so a
 * registration re-renders only the editor's own actions and lock, not every section that registers controls.
 */
interface SettingsEditorControlsState {
  controls: ReadonlyMap<string, SettingsControlDescriptor>;
  sections: ReadonlyMap<string, readonly SettingsControlDescriptor[]>;
  /** Controls stay disabled until settings, defaults and every registered control have loaded. */
  locked: boolean;
}
const SettingsEditorContext = createContext<SettingsEditorState | null>(null);
const SettingsEditorControlsContext = createContext<SettingsEditorControlsState | null>(null);

export function SettingsEditorProvider({ api, modifiedOnly, reloadEpoch = 0, onRetryLoad, children }: {
  api: AveApi; modifiedOnly: boolean; reloadEpoch?: number; onRetryLoad?: () => void; children: ReactNode;
}) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [defaults, setDefaults] = useState<AppSettings | null>(null);
  const [owners, setOwners] = useState<ReadonlyMap<object, readonly SettingsControlDescriptor[]>>(new Map());
  const [failed, setFailed] = useState(false);
  const [localReload, setLocalReload] = useState(0);
  const [loadedEpoch, setLoadedEpoch] = useState<number | null>(null);
  const settingsRevisionRef = useRef(0);
  const settingsRef = useRef(settings);
  const applySettings = useCallback((next: AppSettings) => {
    settingsRevisionRef.current++;
    settingsRef.current = next;
    setSettings(next);
  }, []);
  const refreshSettings = useCallback(async () => {
    const revision = settingsRevisionRef.current;
    const next = await api.getSettings();
    if (revision === settingsRevisionRef.current) applySettings(next);
    return settingsRef.current ?? next;
  }, [api, applySettings]);
  const { t } = useTranslation();
  const loadRequest = useMemo(() => ({ api, reloadEpoch, localReload }), [api, reloadEpoch, localReload]);
  useEffect(() => {
    const { api, reloadEpoch, localReload } = loadRequest;
    const revision = settingsRevisionRef.current;
    let active = true;
    let receivedUpdate = false;
    const unsubscribe = api.onSettingsUpdated((next) => { receivedUpdate = true; if (active) applySettings(next); });
    void Promise.all([api.getSettings(), api.getSettingsDefaults()]).then(([current, baseline]) => {
      if (!active) return;
      if (!receivedUpdate && revision === settingsRevisionRef.current) applySettings(current);
      setDefaults(baseline); setFailed(false); setLoadedEpoch(reloadEpoch + localReload);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; unsubscribe(); };
  }, [loadRequest, applySettings]);
  const register = useCallback((owner: object, controls: readonly SettingsControlDescriptor[]) => {
    setOwners((current) => { const next = new Map(current); next.set(owner, controls); return next; });
  }, []);
  const unregister = useCallback((owner: object) => {
    setOwners((current) => { if (!current.has(owner)) return current; const next = new Map(current); next.delete(owner); return next; });
  }, []);
  const { controls, sections, pending, controlLoadError } = useMemo(() => {
    const merged = new Map<string, SettingsControlDescriptor>();
    for (const group of owners.values()) for (const control of group) merged.set(control.id, control);
    // Group after resolving duplicate ids so the latest owner wins everywhere.
    const sections = new Map<string, SettingsControlDescriptor[]>();
    let pending = false;
    let controlLoadError: string | undefined;
    for (const control of merged.values()) {
      const section = sections.get(control.section);
      if (section) section.push(control);
      else sections.set(control.section, [control]);
      if (control.loading) pending = true;
      if (control.loadError) controlLoadError ??= control.loadError;
    }
    return { controls: merged, sections, pending, controlLoadError };
  }, [owners]);
  const controlsRef = useRef(controls); controlsRef.current = controls;
  const reset = useCallback(async (path: string) => {
    const registered = controlsRef.current.get(path);
    if (!registered) throw new Error("Setting is not registered");
    if (registered.disabledReason || registered.loading || registered.loadError) throw new Error("Setting reset is unavailable");
    if (registered.reset) { await registered.reset(); return; }
    if (!defaults) throw new Error("Settings defaults unavailable");
    const value = effectiveSettingValue(defaults, path);
    if (value === undefined) throw new Error("Setting has no default");
    const patch = settingPatch(path, value);
    const result = isSecuritySettingsPatch(patch)
      ? await window.ave.permission.updateSecuritySettings(patch)
      : await api.updateSettings(patch as DeepPartial<AppSettings>);
    if (isIpcErrorResult(result)) throw new Error("Setting reset failed");
    applySettings(result);
  }, [api, defaults, applySettings]);
  const epoch = reloadEpoch + localReload;
  const viewRef = useRef({ settings, epoch }); viewRef.current = { settings, epoch };
  const [cache] = useState<SettingsEditorCache>(() => {
    const entries = new Map<string, SettingsEditorCacheEntry>();
    const current = (entry: SettingsEditorCacheEntry | undefined): entry is SettingsEditorCacheEntry =>
      entry !== undefined && entry.settings === viewRef.current.settings && entry.epoch === viewRef.current.epoch;
    return {
      invalidate: (key) => { entries.delete(key); },
      peek: <T,>(key: string) => { const entry = entries.get(key); return current(entry) && entry.settled ? entry.settled.value as T : undefined; },
      load: <T,>(key: string, read: () => Promise<T>, options?: { fresh?: boolean }) => {
        const held = entries.get(key);
        if (!options?.fresh && current(held)) return held.promise as Promise<T>;
        const entry: SettingsEditorCacheEntry = { ...viewRef.current, promise: Promise.resolve() };
        entry.promise = read().then((value) => { entry.settled = { value }; return value; }, (error: unknown) => {
          if (entries.get(key) === entry) entries.delete(key);
          throw error;
        });
        entries.set(key, entry);
        return entry.promise as Promise<T>;
      },
    };
  });
  // The separate evaluator store can change while every consumer is unmounted.
  useEffect(() => window.ave?.permission?.onConfigChanged?.(() => cache.invalidate(PERMISSION_JUDGE_CACHE_KEY)), [cache]);
  const locked = settings === null || defaults === null || failed || pending || !!controlLoadError;
  const settingsCurrent = settings !== null && loadedEpoch === epoch;
  const value = useMemo(() => ({ settings, settingsCurrent, defaults, modifiedOnly, reloadEpoch: epoch, register, unregister, reset, cache, refreshSettings }), [settings, settingsCurrent, defaults, modifiedOnly, epoch, register, unregister, reset, cache, refreshSettings]);
  const controlsValue = useMemo(() => ({ controls, sections, locked }), [controls, sections, locked]);
  return <SettingsEditorContext.Provider value={value}><SettingsEditorControlsContext.Provider value={controlsValue}>
    {(failed || controlLoadError) && <div role="alert" className="p-3 text-body-sm ave-mark-destructive">{controlLoadError ?? t("settingsEditor.defaultsFailed")} <Button size="sm" variant="outline" onClick={() => { if (onRetryLoad) onRetryLoad(); else setLocalReload((epoch) => epoch + 1); }}>{t("settingsEditor.retry")}</Button></div>}
    {children}
  </SettingsEditorControlsContext.Provider></SettingsEditorContext.Provider>;
}

/**
 * Disables the setting controls it wraps while the editor is locked. Search, navigation and the editor's own retry and
 * toolbar actions sit outside it, so they work while a section is still loading.
 */
export function SettingsEditorFieldset({ children }: { children: ReactNode }) {
  const editor = useSettingsEditorControls();
  if (!editor) throw new Error("SettingsEditorFieldset requires a SettingsEditorProvider");
  return <fieldset disabled={editor.locked} className="contents">{children}</fieldset>;
}

export function useSettingsEditor() { return useContext(SettingsEditorContext); }

/**
 * A section's read of the settings document. Inside the settings view the editor already read it for the current reload and
 * follows every broadcast, so the read answers from that copy; outside the view, or before the editor's read returns, it
 * reads the document. A fresh read updates the editor's copy without overwriting a newer broadcast.
 * The returned function keeps its identity.
 */
export function useSettingsDocumentRead(read: () => Promise<AppSettings>): (options?: { fresh?: boolean }) => Promise<AppSettings> {
  const editor = useSettingsEditor();
  const latest = useRef({ editor, read });
  latest.current = { editor, read };
  return useCallback((options?: { fresh?: boolean }) => {
    const { editor, read } = latest.current;
    if (options?.fresh) return editor ? editor.refreshSettings() : read();
    return editor?.settingsCurrent && editor.settings ? Promise.resolve(editor.settings) : read();
  }, []);
}

/** The registered controls and the editor lock; only the editor's own actions and tests read them. */
export function useSettingsEditorControls() { return useContext(SettingsEditorControlsContext); }

/** Registration metadata is stable; handlers always use the control's latest render. */
export function useSettingsControls(descriptors: readonly SettingsControlDescriptor[]): void {
  const editor = useSettingsEditor();
  const latest = useRef(descriptors); latest.current = descriptors;
  const owner = useRef<object>({});
  const signature = JSON.stringify(descriptors.map(({ id, section, label, modified, disabledReason, loading, loadError, reset }) => ({ id, section, label, modified, disabledReason, loading, loadError, resetAvailable: reset !== undefined })));
  const register = editor?.register; const unregister = editor?.unregister;
  useEffect(() => {
    if (!register || !unregister) return;
    const metadata = JSON.parse(signature) as Array<Omit<SettingsControlDescriptor, "reset"> & { resetAvailable: boolean }>;
    const controls = metadata.map(({ resetAvailable, ...descriptor }) => ({ ...descriptor,
      ...(resetAvailable ? { reset: async () => { const current = latest.current.find((control) => control.id === descriptor.id); if (!current?.reset) throw new Error("Setting reset adapter unavailable"); await current.reset(); } } : {}),
    }));
    const token = owner.current;
    register(token, controls);
    return () => unregister(token);
  }, [register, unregister, signature]);
}

export function useSettingsControl(descriptor: SettingsControlDescriptor): { "data-setting-id": string } {
  useSettingsControls([descriptor]);
  return { "data-setting-id": descriptor.id };
}

/** Fixed AppSettings controls share their canonical paths and label keys. */
export function useAppSettingsControls(sections: readonly string[]): void {
  const { t } = useTranslation();
  useSettingsControls(sections.flatMap((section) => (SECTION_SETTING_CONTROLS[section] ?? []).map((control) => ({ id: control.path, section, label: t(control.label) }))));
}

/** A new editable control must opt into its owning descriptor or declare a transient draft/query. */
export function _unregisteredSettingsControlsForTest(root: HTMLElement): readonly string[] {
  const ids = new Set([...root.querySelectorAll<HTMLElement>('[data-setting-registered="true"]')].map((node) => node.dataset.settingControlId ?? node.dataset.settingId));
  const blanketExclusions = [...root.querySelectorAll<HTMLElement>("[data-settings-section][data-settings-transient], [data-settings-panel][data-settings-transient]")].map((node) => `blanket-transient:${node.dataset.settingsSection ?? node.dataset.settingsPanel}`);
  const missing = [...root.querySelectorAll<HTMLElement>('input:not([type="hidden"]), textarea, select, [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [contenteditable="true"]')].filter((control) => {
    if (control.getAttribute("aria-hidden") === "true" || control.closest("[data-settings-transient]")) return false;
    const id = control.closest<HTMLElement>("[data-setting-id]")?.dataset.settingId;
    return !id || !ids.has(id);
  }).map((control) => [control.tagName.toLowerCase(), control.id, control.getAttribute("aria-label"), control.getAttribute("data-testid")].filter(Boolean).join(":"));
  return [...blanketExclusions, ...missing];
}

function isSettingModified(editor: Pick<SettingsEditorState, "settings" | "defaults">, path: string): boolean {
  return editor.settings !== null && editor.defaults !== null && !settingValuesEqual(effectiveSettingValue(editor.settings, path), effectiveSettingValue(editor.defaults, path));
}
function descriptorModified(editor: SettingsEditorState, control: SettingsControlDescriptor): boolean {
  return control.modified === undefined ? isSettingModified(editor, control.id) : control.modified;
}

/** Every owning control participates, including write-only secrets and separate stores. */
export function SettingsControlActions({ section }: { section: string }) {
  const editor = useSettingsEditor();
  const registry = useSettingsEditorControls();
  const { t } = useTranslation();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (!editor?.settings || !editor.defaults || !registry) return null;
  const resetControl = editor.reset;
  const controls = registry.sections.get(section);
  if (!controls) return null;
  const modified = new Set(controls.filter((control) => descriptorModified(editor, control)));
  async function reset(path: string) {
    setBusy(path); setFailed(false);
    try { await resetControl(path); } catch { setFailed(true); } finally { setBusy(null); }
  }
  async function copyId(path: string) {
    setFailed(false); try { await navigator.clipboard.writeText(path); } catch { setFailed(true); }
  }
  return <><div hidden data-settings-control-registry={section}>{controls.map((control) => <span key={control.id} data-setting-control-id={control.id} data-setting-registered="true" data-setting-modified={modified.has(control) ? "true" : "false"} />)}</div><details open={editor.modifiedOnly || undefined} className="mt-3 border-t border-border pt-2 text-micro" data-settings-actions={section}>
    <summary className="cursor-pointer text-muted-foreground">{t("settingsEditor.actions")}{modified.size > 0 && <span className="ml-2 rounded bg-accent px-1.5 py-0.5 text-accent-foreground">{t("settingsEditor.modifiedCount", { count: modified.size })}</span>}</summary>
    <div className="mt-2 space-y-2">
      {(editor.modifiedOnly ? [...modified] : controls).map((control) => {
        const changed = modified.has(control);
        const disabledReason = control.disabledReason ?? control.loadError ?? (control.loading ? t("settingsEditor.loadingPresence") : undefined) ?? (!control.reset && effectiveSettingValue(editor.defaults, control.id) === undefined ? t("settingsEditor.noDefault") : undefined);
        return <div key={control.id} data-setting-id={control.id} data-setting-registered="true" data-setting-modified={changed ? "true" : "false"} className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{control.label}{changed && <span className="ml-2 text-primary">{t("settingsEditor.modified")}</span>}</span>
          <Button size="sm" variant="ghost" className="h-7 text-micro" disabled={busy !== null || !changed || !!disabledReason} aria-label={t("settingsEditor.resetLabel", { label: control.label })} onClick={() => void reset(control.id)}>{t("settingsEditor.reset")}</Button>
          <Button size="sm" variant="ghost" className="h-7 text-micro" aria-label={t("settingsEditor.copyLabel", { label: control.label })} onClick={() => void copyId(control.id)}>{t("settingsEditor.copyId")}</Button>
          {disabledReason && <p className="w-full text-micro text-muted-foreground">{disabledReason}</p>}
        </div>;
      })}
      {failed && <p role="alert" className="ave-mark-destructive">{t("settingsEditor.actionFailed")}</p>}
    </div>
  </details></>;
}
