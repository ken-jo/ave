import { runWithCeiling } from '../../tools/executor-ceiling.js';
import { TOOL_TIMEOUT_POLICY } from '../../shared/tool-timeout-policy.js';
import { embedMany } from 'ai';
import type { SettingsService } from '../../data/settings-store.js';
import { createEmbeddingModel, secretKeyFor } from '../../engine/llm/provider-factory.js';
import { selectProviderRuntimeFetch } from '../../engine/llm/marketplace-provider-fetch.js';
import { reportBackgroundCall } from '../../engine/background-usage.js';
import { MODEL_CALL_FUNCTION_IDS } from '../../engine/telemetry/model-call-ids.js';
import { noRetirementEvidence } from '../../engine/llm/model-wire-gate.js';
import { LLM_VENDORS, getLlmVendorSettings, canUseLlmVendorWithoutApiKey, isOpenAICompatibleVendor, type LLMVendor } from '../../shared/llm-vendor-defaults.js';
import { marketplaceProviderPresetSecretKey } from '../../shared/marketplace-package-assets.js';
import { isDefaultModelListEndpoint } from '../../engine/llm/model-list.js';
import { modelKinds, SDK_EMBEDDING_MODELS } from '../../shared/model-kind.js';
import { MEMORY_EMBEDDING_CONSENT_VERSION, type MemoryEmbeddingConsent } from '../../shared/memory-embedding-config.js';
import type { EmbeddingNamespace, MemoryEmbeddingProvider, MemoryMapProgress, GraphSnapshot, MemoryMapRecord } from '../../shared/memory-map.js';
import type { MemoryMapCatalog } from './catalog.js';
import { runMemoryWorker, type MemoryWorkerRunner } from './worker-client.js';
import { digest, LOCAL_NAMESPACE, vectorKey, type VectorCache } from './graph.js';
import { MemoryMapHostError } from './errors.js';
import { isLoopbackHost } from '../host-allow-list.js';
import type { ProviderEgress } from './provider-egress.js';

export const EMBEDDING_BATCH_SIZE = 16;
// What a model is tried with; never the person's own text.
export const TRIAL_TEXT = 'Ave';

export function selectProviderEmbeddingCache(catalog: MemoryMapCatalog, namespace: EmbeddingNamespace, saved: { snapshot: { model: { namespace: EmbeddingNamespace } } | null; cache: VectorCache }) {
  const records = [...catalog.records].sort((a, b) => a.memoryId.localeCompare(b.memoryId));
  let selected = { ...namespace };
  const stored = saved.snapshot?.model.namespace;
  if (stored?.source === 'provider' && stored.providerId === selected.providerId && stored.modelId === selected.modelId && stored.modelRevision === selected.modelRevision && stored.preprocessingRevision === selected.preprocessingRevision) selected = stored;
  const cache: VectorCache = {}; let completed = 0;
  const missing = records.filter(record => {
    const key = vectorKey(record, selected); const vector = saved.cache[key];
    if (selected.dimensions && vector?.length === selected.dimensions) { cache[key] = vector; completed++; return false; }
    return true;
  });
  return { records, selected, cache, completed, missing };
}

const DEFAULT_ENDPOINTS: Record<string, string> = { openai: 'https://api.openai.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta' };
export class ProviderEmbeddings {
  private suspended = false;
  private trial?: AbortController;
  suspend(): void { this.suspended = true; this.trial?.abort(); }
  resume(): void { this.suspended = false; }
  constructor(private readonly settings: SettingsService, private readonly egress: ProviderEgress, private readonly runWorker: MemoryWorkerRunner = runMemoryWorker) {}
  namespace(): EmbeddingNamespace {
    const config = this.settings.get('memoryEmbedding');
    if (config?.source !== 'provider') return LOCAL_NAMESPACE;
    const providerId = config.providerId ?? '';
    return {
      source: 'provider', providerId, modelId: config.modelId ?? '',
      modelRevision: this.endpointId(providerId) ?? 'unavailable', preprocessingRevision: 'text-l2-v1', dimensions: 0,
    };
  }
  currentConsent(): MemoryEmbeddingConsent | undefined {
    const config = this.settings.get('memoryEmbedding');
    const consent = config?.consent;
    if (this.suspended || config?.source !== 'provider' || !consent
      || consent.version !== MEMORY_EMBEDDING_CONSENT_VERSION || consent.providerId !== config.providerId
      || consent.modelId !== config.modelId || consent.endpointId !== this.endpointId(consent.providerId)
      || !Number.isFinite(Date.parse(consent.timestamp))) return undefined;
    return consent;
  }
  assertCurrentEndpoint(providerId: string, endpointId: string): void {
    if (endpointId !== this.endpointId(providerId)) throw new MemoryMapHostError('request-stale');
  }
  async issueConsent(providerId: string, modelId: string, endpointId: string): Promise<MemoryEmbeddingConsent> {
    this.assertCurrentEndpoint(providerId, endpointId);
    try {
      if (!(await this.validate(providerId, modelId)).models.includes(modelId)) await this.tryModel(providerId, modelId, endpointId);
    } finally {
      this.assertCurrentEndpoint(providerId, endpointId);
    }
    return { version: MEMORY_EMBEDDING_CONSENT_VERSION, providerId, modelId, endpointId, timestamp: new Date().toISOString() };
  }
  /** An unstated model shows that it can embed before the choice is saved, so a failure costs neither the setting nor the map. */
  private async tryModel(providerId: string, modelId: string, endpointId: string): Promise<void> {
    const trial = new AbortController(); this.trial = trial;
    try {
      await this.request(providerId, modelId, 0, [TRIAL_TEXT], trial.signal, () => {
        if (trial.signal.aborted) throw new MemoryMapHostError('request-stale');
        this.assertCurrentEndpoint(providerId, endpointId);
      });
    } catch (error) {
      throw error instanceof MemoryMapHostError && error.code !== 'provider-embedding-failed' ? error : new MemoryMapHostError('provider-model-trial-failed');
    } finally {
      if (this.trial === trial) this.trial = undefined;
    }
  }
  private assertConsent(namespace: EmbeddingNamespace, signal: AbortSignal): void {
    if (signal.aborted) throw new MemoryMapHostError('request-stale');
    const consent = this.currentConsent();
    if (!consent || consent.providerId !== namespace.providerId || consent.modelId !== namespace.modelId
      || consent.endpointId !== namespace.modelRevision) throw new MemoryMapHostError('provider-consent-required');
  }
  private endpointId(providerId: string): string | undefined {
    try {
      return this.describeRoute(this.route(providerId))?.endpointId;
    } catch {
      return undefined;
    }
  }
  private describeRoute({ baseUrl, vendor, block, preset }: ReturnType<ProviderEmbeddings['route']>): MemoryEmbeddingProvider['route'] {
    const url = URL.parse(baseUrl ?? '');
    if (!url || url.origin === 'null') return undefined;
    return {
      endpointId: digest(JSON.stringify([url.href, vendor, block.wire, preset?.trust?.networkAccess])),
      origin: url.origin,
      ...(isLoopbackHost(url.hostname) ? { onThisDevice: true } : {}),
    };
  }
  private route(providerId: string) {
    const preset = (this.settings.get('marketplace')?.installedProviderPresets ?? []).find(value => value.providerId === providerId);
    const vendor = preset ? 'openai-compatible' : LLM_VENDORS.find(value => value === providerId);
    if (!vendor) throw new MemoryMapHostError('provider-unavailable');
    const block = getLlmVendorSettings(this.settings.get('llm')?.vendors, vendor);
    const baseUrl = preset?.baseUrl ?? block.baseUrl ?? DEFAULT_ENDPOINTS[vendor];
    const secret = preset ? marketplaceProviderPresetSecretKey(preset.providerId) : secretKeyFor(vendor);
    return { vendor, block, baseUrl, preset, secret };
  }
  /** A server that answered with a list is set up, also when it has no chat model. */
  private hasList(vendor: LLMVendor): boolean {
    const llm = this.settings.get('llm');
    return Object.values(llm?.modelListCache ?? {}).some(cached => cached.vendor === vendor && !cached.credentialScope
      && isDefaultModelListEndpoint(llm.vendors, vendor, cached.endpoint));
  }
  async providers(): Promise<MemoryEmbeddingProvider[]> {
    const candidates = [...LLM_VENDORS, ...(this.settings.get('marketplace')?.installedProviderPresets ?? []).map(value => value.providerId)];
    const result: MemoryEmbeddingProvider[] = [];
    for (const id of candidates) {
      const route = this.route(id);
      const { vendor, block, baseUrl, preset } = route;
      const keyless = preset ? preset.requiresApiKey === false && Boolean(baseUrl) : Boolean((this.settings.get('llm')?.vendors?.[vendor]?.baseUrl && block.model) || this.hasList(vendor)) && canUseLlmVendorWithoutApiKey(vendor, block);
      if (!keyless && !await this.settings.hasStoredSecret(route.secret)) continue;
      const destination = this.describeRoute(route);
      const entry = { id, ...(destination ? { route: destination } : {}) };
      // A server on this computer is the person's own entry; an installed preset does not get to point there.
      if (!this.egress.isRouteEligible(baseUrl) || (preset && destination?.onThisDevice)) {
        result.push({ ...entry, models: [], reason: 'provider-route-ineligible' });
        continue;
      }
      const models: string[] = []; const unstated: string[] = []; const forwardedTo: Record<string, string> = {};
      const compatible = isOpenAICompatibleVendor(vendor) && (vendor !== 'openai-compatible' || !block.wire || block.wire === 'openai-chat' || block.wire === 'openai-responses' || Boolean(preset));
      const builtInModels = SDK_EMBEDDING_MODELS[vendor];
      if (builtInModels && (!block.baseUrl || block.baseUrl === DEFAULT_ENDPOINTS[vendor])) models.push(...builtInModels);
      for (const cached of Object.values(this.settings.get('llm')?.modelListCache ?? {})) {
        if (cached.vendor !== vendor || (preset ? cached.credentialScope !== preset.providerId || cached.baseUrl !== baseUrl : cached.credentialScope || !isDefaultModelListEndpoint(this.settings.get('llm').vendors, vendor, cached.endpoint))) continue;
        if (compatible || vendor === 'azure-foundry' || vendor === 'openai' || vendor === 'gemini' || (vendor === 'openai-compatible' && block.wire === 'google-gemini')) {
          const entries = new Map((cached.modelEntries ?? []).map(entry => [entry.id, entry]));
          for (const model of new Set([...cached.models, ...entries.keys()])) {
            const entry = entries.get(model);
            const kinds = modelKinds({ vendor, model, baseUrl, ...(entry ? { entry } : {}) });
            if (!kinds) unstated.push(model);
            else if (kinds.includes('embedding')) models.push(model);
            if (entry?.remoteHost) forwardedTo[model] = entry.remoteHost;
          }
        }
      }
      const otherModels = [...new Set(unstated)].filter(model => !models.includes(model));
      result.push({ ...entry, models: [...new Set(models)], ...(otherModels.length ? { otherModels } : {}), ...(Object.keys(forwardedTo).length ? { forwardedTo } : {}), ...(!models.length ? { reason: 'provider-no-embedding-model' as const } : {}) });
    }
    return result;
  }
  async validate(providerId: string, modelId: string): Promise<MemoryEmbeddingProvider> {
    const provider = (await this.providers()).find(value => value.id === providerId);
    if (!provider) throw new MemoryMapHostError('provider-unavailable');
    if (!provider.models.includes(modelId) && !provider.otherModels?.includes(modelId)) throw new MemoryMapHostError(provider.reason ?? 'provider-no-embedding-model');
    return provider;
  }
  async embed(namespace: EmbeddingNamespace, values: string[], signal: AbortSignal, assertAuthority?: () => void): Promise<number[][]> {
    const providerId = namespace.providerId ?? ''; const modelId = namespace.modelId;
    this.assertConsent(namespace, signal);
    if (!values.length || values.length > EMBEDDING_BATCH_SIZE) throw new MemoryMapHostError('invalid-input');
    await this.validate(providerId, modelId);
    return this.request(providerId, modelId, namespace.dimensions, values, signal, () => {
      this.assertConsent(namespace, signal);
      assertAuthority?.();
    });
  }
  private async request(providerId: string, modelId: string, savedDimensions: number, values: string[], signal: AbortSignal, assertCurrent: () => void): Promise<number[][]> {
    const route = this.route(providerId);
    const { baseUrl } = route;
    if (!baseUrl) throw new MemoryMapHostError('provider-unavailable');
    let egressError: MemoryMapHostError | undefined;
    let sent = false;
    const report = (tokens: number) => reportBackgroundCall(() => ({
      kind: MODEL_CALL_FUNCTION_IDS.memoryReview, vendor: route.vendor, model: modelId,
      // The SDK gives NaN when the provider reported no count.
      ...(tokens > 0 ? { usage: { inputTokens: tokens, outputTokens: 0 } } : {}),
      llm: { ...this.settings.get('llm'), marketplaceProviderPresetId: route.preset?.providerId },
    }));
    const egress: typeof fetch = async (input, init) => {
      assertCurrent();
      const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
      if (url.origin !== new URL(baseUrl).origin) throw new MemoryMapHostError('provider-unavailable');
      try {
        return await this.egress.send(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }, assertCurrent, () => { sent = true; });
      } catch (error) {
        if (error instanceof MemoryMapHostError) egressError = error;
        throw error;
      }
    };
    const fetchImpl = selectProviderRuntimeFetch({ vendor: route.vendor, baseUrl: route.baseUrl, providerMetadata: route.preset, providerFetch: () => egress });
    try {
      const apiKey = await this.settings.getSecret(route.secret) ?? '';
      if (!apiKey && (route.preset ? route.preset.requiresApiKey !== false : !canUseLlmVendorWithoutApiKey(route.vendor, route.block))) throw new MemoryMapHostError('provider-unavailable');
      assertCurrent();
      const model = await createEmbeddingModel({ vendor: route.vendor, apiKey, baseUrl: route.baseUrl, wire: route.block.wire, fetch: fetchImpl, providerMetadata: route.preset, getRetiredModelId: noRetirementEvidence }, modelId);
      const outcome = await runWithCeiling(abortSignal => embedMany({ model, values, abortSignal, maxParallelCalls: 1, maxRetries: 0, telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false } }), TOOL_TIMEOUT_POLICY.modelStreamIdleCeilingMs, signal, 'memory embeddings');
      if (!outcome.ok) {
        // The provider may bill a request that was cancelled after it was sent.
        if (sent && (signal.aborted || outcome.reason === 'ceiling')) report(0);
        throw outcome.error;
      }
      const { embeddings, usage } = outcome.value;
      report(usage.tokens);
      assertCurrent();
      if (embeddings.length !== values.length) throw new MemoryMapHostError('provider-embedding-failed');
      const dimensions = savedDimensions || embeddings[0]?.length;
      return embeddings.map(vector => {
        if (!dimensions || dimensions > 65536 || vector.length !== dimensions) throw new MemoryMapHostError('provider-dimension-mismatch');
        const norm = Math.hypot(...vector);
        if (!Number.isFinite(norm) || !norm || vector.some(value => !Number.isFinite(value))) throw new MemoryMapHostError('provider-embedding-failed');
        return vector.map(value => value / norm);
      });
    } catch (error) {
      if (egressError) throw egressError;
      if (error instanceof MemoryMapHostError) throw error;
      throw new MemoryMapHostError(signal.aborted ? 'request-stale' : 'provider-embedding-failed');
    }
  }
  async build(catalog: MemoryMapCatalog, namespace: EmbeddingNamespace, saved: { snapshot: { model: { namespace: EmbeddingNamespace } } | null; cache: VectorCache }, signal: AbortSignal, onProgress: (progress: MemoryMapProgress) => void, assertAuthority: (batch: readonly MemoryMapRecord[]) => void) {
    this.assertConsent(namespace, signal);
    const { records, cache, missing, selected: cachedNamespace, completed: cachedCount } = selectProviderEmbeddingCache(catalog, namespace, saved);
    let selected = cachedNamespace;
    let completed = cachedCount;
    const jobId = 'provider-build';
    for (let offset = 0; offset < missing.length; offset += EMBEDDING_BATCH_SIZE) {
      const batch = missing.slice(offset, offset + EMBEDDING_BATCH_SIZE);
      assertAuthority(batch);
      const vectors = await this.embed(selected, batch.map(record => `${record.title}\n${record.text}`), signal, () => assertAuthority(batch));
      selected = { ...selected, dimensions: selected.dimensions || vectors[0].length };
      batch.forEach((record, index) => { cache[vectorKey(record, selected)] = vectors[index]; });
      completed += batch.length; onProgress({ jobId, phase: 'embedding', completed, total: records.length });
    }
    // No memory was sent, so the trial text tells how long this model's vectors are.
    if (!selected.dimensions) selected = { ...selected, dimensions: (await this.embed(selected, [TRIAL_TEXT], signal, () => assertAuthority([])))[0].length };
    this.assertConsent(selected, signal);
    return this.runWorker<{ snapshot: GraphSnapshot; cache: VectorCache }>('', { kind: 'project', input: { ...catalog, namespace: selected, cache, jobId } }, signal, progress => { if (progress.phase !== 'embedding') onProgress(progress); });
  }
}
