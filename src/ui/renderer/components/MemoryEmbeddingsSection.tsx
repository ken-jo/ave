import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Label } from "../../../components/ui/label.js";
import { useTranslation } from "../../../i18n/react.js";
import { isLLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetIdFromSecretId } from "../../../shared/marketplace-package-assets.js";
import { isSubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import type { MemoryMapApi, MemoryMapError, MemoryEmbeddingProvider, MemoryEmbeddingSettings, MemoryEmbeddingSelection } from "../../../shared/memory-map.js";
import { DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX, MEMORY_EMBEDDING_CONSENT_VERSION } from '../../../shared/memory-embedding-config.js';
import { isLocalInferenceRefusal, type LocalInferenceRefusal, MEMORY_MAP_ERROR_KEYS } from "../../../shared/memory-map-errors.js";
import type { MemoryModelStatus } from "../../../shared/memory-model.js";
import { SettingsControlActions, useSettingsControl, useSettingsControls, useSettingsEditor } from "../context/SettingsEditorContext.js";
import { useSavedModelListsChange } from "../hooks/use-model-catalog.js";
import { API_PROVIDER_PREFIX, apiModelOption, type UnifiedModelOption } from "../utils/model-options.js";
import { UnifiedModelSelect } from "./UnifiedModelSelect.js";
import { Progress } from "../../../components/ui/progress.js";

const LOCAL_MODEL_VALUE = "local::";
const LOCAL_INFERENCE_SETTING = 'memoryEmbedding.localInferenceWithoutSandbox';

/** What this provider can be saved with: the models known to embed, then those whose kind nobody states. */
function embeddingOptions(provider: MemoryEmbeddingProvider): UnifiedModelOption[] {
  const vendor = isLLMVendor(provider.id) ? provider.id : 'openai-compatible';
  const presetId = vendor === provider.id ? undefined : provider.id;
  return [
    ...provider.models.map((model): UnifiedModelOption => ({ ...apiModelOption({ vendor, presetId, model }), kinds: ['embedding'] })),
    ...(provider.otherModels ?? []).map((model) => apiModelOption({ vendor, presetId, model })),
  ];
}

/** The provider id the memory settings use for a row of the model list. */
function embeddingProviderId(option: Pick<UnifiedModelOption, 'providerId'>): string {
  const rowId = option.providerId.slice(API_PROVIDER_PREFIX.length);
  return marketplaceProviderPresetIdFromSecretId(rowId) ?? rowId;
}

export function MemoryEmbeddingsSection({ api, onOpenProviders }: { api: MemoryMapApi; onOpenProviders?: () => void }) {
  const { t } = useTranslation();
  const appSettings = useSettingsEditor()?.settings;
  const [status, setStatus] = useState<MemoryModelStatus | null>(null);
  const [modelRuntimeRefusal, setModelRuntimeRefusal] = useState<LocalInferenceRefusal | null>(null);
  const [revision, setRevision] = useState("");
  const [error, setError] = useState<MemoryMapError | null>(null);
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<MemoryEmbeddingSettings | null>(null);
  const [source, setSource] = useState<'local' | 'provider'>('local');
  const [providerId, setProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [acknowledgedEndpointId, setAcknowledgedEndpointId] = useState<string>();
  const generation = useRef(0);
  const inferenceDescriptionId = useId();
  const localInferenceWithoutSandbox = settings?.localInferenceWithoutSandbox;
  const localRuntimeRefusal = localInferenceWithoutSandbox === false ? 'local-inference-disabled' : modelRuntimeRefusal;
  const applyModelStatus = useCallback((result: Awaited<ReturnType<MemoryMapApi['modelStatus']>>, hasInferencePreference: boolean) => {
    const refusal = !result.ok && isLocalInferenceRefusal(result.error) ? result.error : null;
    setModelRuntimeRefusal(refusal);
    if (refusal !== null) {
      if (hasInferencePreference) { setStatus(null); setError(null); }
      return;
    }
    if (result.ok) { setStatus(result.value); setError(result.value.error ?? null); } else setError(result.error);
  }, []);
  useEffect(() => {
    let active = true;
    let initialHasInferencePreference = false;
    let initialRefusal = false;
    const stop = api.onModelProgress(value => { if (active) { generation.current++; setStatus(value); setError(value.error ?? null); } });
    const current = generation.current;
    void api.modelStatus().then(result => {
      if (!active || current !== generation.current) return;
      initialRefusal = !result.ok && isLocalInferenceRefusal(result.error);
      applyModelStatus(result, initialHasInferencePreference);
    }).catch(() => { if (active) setError("model-download-failed"); });
    void api.settingsGet().then(result => { if (active && result.ok) {
      initialHasInferencePreference = result.value.localInferenceWithoutSandbox !== undefined;
      if (initialHasInferencePreference && initialRefusal && current === generation.current) {
        setStatus(null); setError(null);
      }
      setSettings(result.value); setRevision(result.value.namespace.modelRevision); setSource(result.value.source);
      setProviderId(result.value.namespace.providerId ?? ''); setModelId(result.value.source === 'provider' ? result.value.namespace.modelId : '');
      const route = result.value.providers.find(provider => provider.id === result.value.namespace.providerId)?.route;
      const savedConsent = result.value.consent;
      setAcknowledgedEndpointId(savedConsent?.version === MEMORY_EMBEDDING_CONSENT_VERSION
        && savedConsent.providerId === result.value.namespace.providerId
        && savedConsent.modelId === result.value.namespace.modelId
        && savedConsent.endpointId === route?.endpointId ? savedConsent.endpointId : undefined);
    } }).catch(() => {});
    return () => { active = false; generation.current++; stop(); };
  }, [api, applyModelStatus]);
  useSavedModelListsChange(appSettings, () => {
    void api.settingsGet().then(result => {
      if (result.ok) setSettings(current => current && { ...current, providers: result.value.providers });
    }).catch(() => {});
  });
  const handleAction = async (action: "download" | "existing" | "cancel") => {
    if (localRuntimeRefusal) return;
    setBusy(true); setError(null);
    try {
      const initial = await (action === "download" ? api.modelDownload() : action === "existing" ? api.modelUseExisting() : api.modelCancel());
      const result = initial.ok && action === "cancel" ? await api.modelStatus() : initial;
      if (!result.ok) applyModelStatus(result, localInferenceWithoutSandbox !== undefined);
      else if (result.value) applyModelStatus({ ok: true, value: result.value }, localInferenceWithoutSandbox !== undefined);
    } catch { setError(action === "existing" ? "model-folder-invalid" : "model-download-failed"); }
    finally { setBusy(false); }
  };
  const saveLocalInferencePreference = async (enabled: boolean) => {
    setBusy(true); setError(null);
    try {
      const result = await api.settingsSet({ localInferenceWithoutSandbox: enabled });
      if (!result.ok) { setError(result.error); return false; }
      setSettings(result.value);
      const current = ++generation.current;
      const modelStatus = await api.modelStatus();
      if (current === generation.current) applyModelStatus(modelStatus, result.value.localInferenceWithoutSandbox !== undefined);
      return true;
    } catch { setError('local-runtime-unavailable'); return false; }
    finally { setBusy(false); }
  };
  const selectedProvider = settings?.providers.find(value => value.id === providerId);
  const route = selectedProvider?.route;
  const consent = route !== undefined && route.endpointId === acknowledgedEndpointId;
  const choices = useMemo(() => (settings?.providers ?? []).flatMap((provider) =>
    embeddingOptions(provider).map((option) => ({ providerId: provider.id, option }))), [settings]);
  const selectedChoice = choices.find((choice) => choice.providerId === providerId && choice.option.modelId === modelId);
  // A saved model its provider no longer lists stays named, and cannot be agreed to again.
  const unlistedOption = useMemo<UnifiedModelOption | undefined>(() => source === 'provider' && providerId && modelId && !selectedChoice
    ? { ...apiModelOption({ vendor: isLLMVendor(providerId) ? providerId : 'openai-compatible', presetId: isLLMVendor(providerId) ? undefined : providerId, model: modelId }), kinds: ['embedding'] }
    : undefined, [modelId, providerId, selectedChoice, source]);
  const selectedOption = selectedChoice?.option ?? unlistedOption;
  const options = useMemo(() => [...(unlistedOption ? [unlistedOption] : []), ...choices.map((choice) => choice.option)], [choices, unlistedOption]);
  const tabs = useMemo(() => [...new Map(options.map((option) => [option.providerId, { id: option.providerId, label: option.providerLabel }])).values()], [options]);
  const blocked = useCallback((option: UnifiedModelOption) => {
    const reason = settings?.providers.find((provider) => provider.id === embeddingProviderId(option))?.reason;
    return reason === 'provider-route-ineligible' ? t(`memoryMap.error.${reason}`)
      : t(isSubscriptionRuntimeId(option.providerId) ? 'modelPicker.noSubscription' : 'modelPicker.notForThisJob');
  }, [settings, t]);
  const forwardedTo = selectedProvider?.forwardedTo?.[modelId];
  const consentKey = !route?.onThisDevice ? 'memoryEmbeddings.consent' : forwardedTo ? 'memoryEmbeddings.consentForwarded' : 'memoryEmbeddings.consentOnThisDevice';
  const canAcknowledge = Boolean(route && selectedChoice);
  const handleSave = async (nextSource = source) => {
    let selection: MemoryEmbeddingSelection = { source: 'local' };
    if (nextSource === 'provider') {
      if (!route || !canAcknowledge || !consent) return;
      selection = { source: 'provider', providerId, modelId, endpointId: route.endpointId, consent };
    }
    setBusy(true); setError(null);
    try {
      const result = await api.settingsSet(selection);
      if (!result.ok) {
        setError(result.error);
        if (result.error === 'request-stale' && nextSource === 'provider') {
          setAcknowledgedEndpointId(undefined);
          const refreshed = await api.settingsGet();
          if (refreshed.ok) {
            setSettings(refreshed.value);
            const candidate = refreshed.value.providers.find(provider => provider.id === providerId);
            if (!candidate?.models.includes(modelId) && !candidate?.otherModels?.includes(modelId)) setModelId('');
          } else {
            setSettings(null);
          }
        }
      } else {
        setSettings(result.value);
        setSource(result.value.source);
        if (result.value.source === 'local') setAcknowledgedEndpointId(undefined);
      }
      return result;
    } catch { setError('provider-embedding-failed'); }
    finally { setBusy(false); }
  };
  const handlePick = (value: string) => {
    if (value === LOCAL_MODEL_VALUE) { void handleSave('local'); return; }
    const choice = choices.find((candidate) => candidate.option.value === value);
    if (!choice) return;
    setError(null); setSource('provider'); setProviderId(choice.providerId); setModelId(choice.option.modelId); setAcknowledgedEndpointId(undefined);
  };
  const handleConsentChange = (checked: boolean) => {
    if (!checked && settings?.source === 'provider' && settings.consent) {
      void handleSave('local');
      return;
    }
    setAcknowledgedEndpointId(checked ? route?.endpointId : undefined);
  };
  const sourceControl = useSettingsControl({
    id: "memoryEmbedding.source",
    section: "memory-embeddings",
    label: t("memoryEmbeddings.source"),
    modified: settings?.source === "provider",
    disabledReason: busy ? t("settingsContent.saving") : undefined,
    reset: async () => {
      const result = await handleSave("local");
      if (!result?.ok) throw new Error("Memory embedding source reset failed");
    },
  });
  const inferenceLabel = t("memoryEmbeddings.localInferenceWithoutSandbox");
  useSettingsControls(localInferenceWithoutSandbox === undefined ? [] : [{
    id: LOCAL_INFERENCE_SETTING,
    section: "memory-embeddings",
    label: inferenceLabel,
    modified: localInferenceWithoutSandbox !== DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX,
    disabledReason: busy ? t("settingsContent.saving") : undefined,
    reset: async () => {
      if (!await saveLocalInferencePreference(DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX)) throw new Error("Local inference preference reset failed");
    },
  }]);
  const downloading = !localRuntimeRefusal && status?.status === "downloading";
  return <section data-settings-section="memory-embeddings" tabIndex={-1} aria-labelledby="memory-embeddings-heading" className="space-y-3 rounded-lg border p-4">
    <h2 id="memory-embeddings-heading" className="text-body-sm font-semibold">{t("memoryEmbeddings.title")}</h2>
    <p className="text-micro text-muted-foreground">{t("memoryEmbeddings.localDefault")}</p>
    <fieldset {...sourceControl} className="space-y-3 text-micro">
      <legend className="sr-only">{t('memoryEmbeddings.source')}</legend>
      <div className="space-y-1.5">
        <Label htmlFor="memory-embedding-model">{t('memoryEmbeddings.model')}</Label>
        <UnifiedModelSelect
          job="embedding"
          triggerId="memory-embedding-model"
          testId="memory-embedding-model"
          tabs={tabs}
          options={options}
          catalog={appSettings ? { settings: appSettings, blocked } : undefined}
          value={source === 'local' ? LOCAL_MODEL_VALUE : selectedOption?.value ?? ''}
          leadingOption={{ value: LOCAL_MODEL_VALUE, label: t('memoryEmbeddings.local') }}
          placeholder={t('memoryEmbeddings.chooseModel')}
          disabled={busy || !settings}
          onOpenProvider={onOpenProviders}
          onValueChange={handlePick}
        />
      </div>
      {source === 'provider' && <>
        {route && <p className="break-all">{t('memoryEmbeddings.destination', { origin: route.origin })}</p>}
        <label className="flex items-start gap-2"><input type="checkbox" checked={consent} disabled={busy || (!consent && !canAcknowledge)} onChange={event => handleConsentChange(event.target.checked)}/><span>{t(consentKey, { provider: selectedOption?.providerLabel ?? providerId, host: forwardedTo ?? '' })}</span></label>
        <Button size="sm" disabled={busy || !consent || !canAcknowledge} onClick={() => void handleSave()}>{t('memoryEmbeddings.save')}</Button>
        <p>{t('memoryEmbeddings.rebuildNotice')}</p>
      </>}
    </fieldset>
    {localInferenceWithoutSandbox !== undefined && <div data-setting-id={LOCAL_INFERENCE_SETTING} className="space-y-1 text-micro">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={localInferenceWithoutSandbox} disabled={busy}
          aria-describedby={inferenceDescriptionId} onChange={event => void saveLocalInferencePreference(event.target.checked)} />
        {inferenceLabel}
      </label>
      <p id={inferenceDescriptionId} className="text-muted-foreground">{t("memoryEmbeddings.localInferenceWithoutSandboxDescription")}</p>
    </div>}
    <p role="status" className="text-micro">{localRuntimeRefusal
      ? t(MEMORY_MAP_ERROR_KEYS[localRuntimeRefusal])
      : <>{t(status ? `memoryEmbeddings.${status.status}` : "memoryEmbeddings.loading")}{status?.status === "ready" && revision ? ` · ${revision}` : ""}</>}</p>
    {downloading && <div className="space-y-1 text-micro"><Progress aria-label={t("memoryEmbeddings.downloading")} value={status.receivedBytes} max={Math.max(1, status.totalBytes)} /><p>{t("memoryEmbeddings.bytes", { received: status.receivedBytes.toLocaleString(), total: status.totalBytes.toLocaleString() })}</p></div>}
    {error && <p role="alert" className="text-micro ave-mark-destructive">{t(`memoryMap.error.${error}`)}</p>}
    {!localRuntimeRefusal && <p className="text-micro text-muted-foreground">{t("memoryEmbeddings.downloadNotice")}</p>}
    <div className="flex flex-wrap gap-2">
      {downloading ? <Button variant="outline" size="sm" onClick={() => void handleAction("cancel")}>{t("memoryEmbeddings.cancel")}</Button> : <>
        <Button size="sm" disabled={busy || Boolean(localRuntimeRefusal) || !status} onClick={() => void handleAction("download")}>{t(status?.status === "failed" ? "memoryEmbeddings.retry" : "memoryEmbeddings.download")}</Button>
        <Button variant="outline" size="sm" disabled={busy || Boolean(localRuntimeRefusal) || !status} onClick={() => void handleAction("existing")}>{t("memoryEmbeddings.existing")}</Button>
      </>}
    </div>
    <SettingsControlActions section="memory-embeddings" />
  </section>;
}
