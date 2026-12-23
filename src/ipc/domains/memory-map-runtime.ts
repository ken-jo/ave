import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { wireObject } from '../../boot/desktop-loopback.js';
import type { MemoryProgressParams } from '../../core-protocol/messages.js';
import { askPath } from '../core-dialogs.js';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { permissionSettingsPath } from '../../permissions/permission-settings-store.js';
import type { IpcDeps } from '../types.js';
import type { MemoryMapScope, MemoryEmbeddingSettings } from '../../shared/memory-map.js';
import type { z } from 'zod';
import type { MemoryEmbeddingSettingsSchema, MemoryRetrievalSchema } from '../../shared/memory-map-validation.js';
import { assertLocalEmbeddingRuntime } from '../../main/memory-map/local-runtime.js';
import { LocalModelManager, MemoryModelError, registerModelBuild } from '../../main/memory-map/model-manager.js';
import { InferenceSession } from '../../main/memory-map/inference-session.js';
import { spawnInferenceSessionChild, writeRequest } from '../../main/memory-map/inference-child.js';
import type { MemoryEmbeddingPurpose } from '../../memory/retrieval/embedding-provider.js';

/** A warm retrieval child that has served nothing for this long is stopped. */
const RETRIEVAL_SESSION_IDLE_MS = 10 * 60_000;
/** Backfill texts per session request: a query queued behind backfill waits for at most this many embeddings. */
const RETRIEVAL_BACKFILL_CHUNK = 2;
/** A retrieval request (a cold start plus one backfill chunk) that runs longer than this stops the child. */
const RETRIEVAL_SESSION_REQUEST_TIMEOUT_MS = 120_000;
import { MemoryMapHost, MemoryMapHostError } from '../../main/memory-map/host.js';
import { readGraphCatalog, memoryFacets, graphMemoryRevision, isGraphMemory, matchesGraphRecord, memoryMapScopeId, type ReadMemoryMapCatalog } from '../../main/memory-map/catalog.js';
import { ProviderEmbeddings } from '../../main/memory-map/provider-embeddings.js';
import { modelFileUrl } from '../../main/memory-map/model-manifest.js';
import { createMemoryProviderEgress } from '../../main/memory-map/provider-egress.js';
import { getLlmVendorSettings, LLM_VENDORS } from '../../shared/llm-vendor-defaults.js';
import { defaultWorkspaceProject } from '../../main/project-root-authorization.js';
import type { NoteEntry } from '../../memory/memory-manager.js';
import type { MemoryMapScopeResolver } from './memory-map-entry.js';

// Loaded on the first memory-map request so the host, model manager and provider stay out of the main entry.
const MEMORY_EMBEDDING_ALLOWED_DOMAINS = [
  'api.openai.com',
  'generativelanguage.googleapis.com',
  ...LLM_VENDORS.flatMap(vendor => {
    const url = getLlmVendorSettings(undefined, vendor).baseUrl;
    return url?.startsWith('https:') ? [new URL(url).hostname] : [];
  }),
];

type MemoryRetrievalRequest = z.infer<typeof MemoryRetrievalSchema>;
type MemoryEmbeddingSettingsInput = z.infer<typeof MemoryEmbeddingSettingsSchema>;

export interface MemoryMapRuntime {
  get(scope: MemoryMapScope | undefined): unknown;
  build(scope: MemoryMapScope | undefined, request: number): unknown;
  cancel(): null;
  facets(scope: MemoryMapScope | undefined): unknown;
  retrieve(request: MemoryRetrievalRequest): unknown;
  modelStatus(): unknown;
  modelDownload(request: number): unknown;
  modelCancel(): null;
  modelUseExisting(request: number): unknown;
  settingsGet(): Promise<MemoryEmbeddingSettings>;
  settingsSet(input: MemoryEmbeddingSettingsInput): unknown;
  errorCode(error: unknown): string | undefined;
  readSource(id: string, rawScope: unknown, contentRevision: string): NoteEntry | undefined;
  /** Memory retrieval's local embeddings: the same verified model and confined inference child as the memory map. */
  embedForRetrieval(texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<number[][]>;
  /** Stop the warm retrieval child. */
  releaseRetrieval(): void;
}

/** `announce` tells the page behind a request how far its work is. */
export function createMemoryMapRuntime(deps: IpcDeps, resolveScope: MemoryMapScopeResolver, announce: (progress: MemoryProgressParams) => void): MemoryMapRuntime {
  const send = createMemoryProviderEgress(deps.providerFetch("vendor"), MEMORY_EMBEDDING_ALLOWED_DOMAINS, entry => {
    logPermissionEvent("memory_embeddings_network_decision", {
      sessionId: permissionLogId('memory-embeddings'),
      decision: entry.allowed ? 'allow' : 'deny',
      ...(!entry.allowed ? { reasonCode: entry.reason } : {}),
    }, entry.allowed ? 'info' : 'warn');
  });
  const provider = new ProviderEmbeddings(deps.settingsService, send);
  let settingsGeneration = 0;
  let settingsWrite: Promise<unknown> = Promise.resolve();
  let buildRequest: number | undefined; let modelRequest: number | undefined;
  const model = new LocalModelManager({
    // The host transport follows the configured proxy.
    downloadFile: (name, signal) => deps.providerFetch("vendor")(modelFileUrl(name), { signal, redirect: 'follow' }),
    readPath: () => deps.settingsService.get('memoryEmbedding')?.localModelPath,
    savePath: path => deps.settingsService.set('memoryEmbedding', { ...deps.settingsService.get('memoryEmbedding'), localModelPath: path }),
    onProgress: status => { if (modelRequest !== undefined) announce({ request: modelRequest, of: 'model', progress: wireObject(status) }); },
  });
  const watchAuthority = (cancel: () => void) => {
    const stopNotes = deps.memoryManager.watchMemoryNotes(cancel);
    const policyPath = permissionSettingsPath();
    try {
      const policyName = basename(policyPath);
      const policyWatcher = watch(dirname(policyPath), { persistent: false }, (_eventType, filename) => {
        if (filename === null || filename === policyName) cancel();
      });
      policyWatcher.on('error', cancel);
      return () => { stopNotes(); policyWatcher.close(); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return stopNotes;
      stopNotes();
      throw error;
    }
  };
  const validatedModelPath = (signal?: AbortSignal) => {
    assertLocalEmbeddingRuntime();
    if (!deps.settingsService.get('memoryEmbedding')?.localModelPath) throw new MemoryMapHostError('model-unconfigured');
    return model.validatedPath(signal);
  };
  // Memory retrieval embeds every turn, so it keeps one warm child instead of starting one per request.
  const retrievalSession = new InferenceSession({
    spawn: spawnInferenceSessionChild,
    writeFirstFrame: writeRequest,
    assertAdmitted: assertLocalEmbeddingRuntime,
    idleMs: RETRIEVAL_SESSION_IDLE_MS,
    requestTimeoutMs: RETRIEVAL_SESSION_REQUEST_TIMEOUT_MS,
  });
  const host = new MemoryMapHost({
    provider,
    watchAuthority,
    validatedModelPath,
    onProgress: progress => {
      if (buildRequest !== undefined) announce({ request: buildRequest, of: 'build', progress: wireObject(progress) });
    },
  });
  let sourceIndex: { scopeId: string; filenames: Map<string, string> } | undefined;
  const catalog = (scope?: MemoryMapScope): ReadMemoryMapCatalog => {
    const filenames = new Map<string, string>();
    const read: ReadMemoryMapCatalog = () => {
      const result = resolveScope(scope);
      if (!result.ok) { host.cancel(); throw new MemoryMapHostError('project-not-allowed'); }
      filenames.clear();
      const current = readGraphCatalog(deps.memoryManager, result.options, defaultWorkspaceProject().projectRoot, filenames);
      sourceIndex = { scopeId: current.authorizationScopeId, filenames };
      return current;
    };
    read.recordsAreCurrent = (scopeId, records) => {
      const result = resolveScope(scope);
      if (!result.ok || memoryMapScopeId(result.options) !== scopeId) return false;
      return records.every(record => {
        const filename = filenames.get(record.memoryId);
        return filename !== undefined && matchesGraphRecord(deps.memoryManager.readManagedMemoryAt(filename, record.memoryId, result.options), record);
      });
    };
    return read;
  };
  const settings = async (): Promise<MemoryEmbeddingSettings> => {
    const providers = await provider.providers();
    const namespace = provider.namespace();
    const consent = provider.currentConsent();
    return { source: namespace.source, namespace, providers, providerAvailable: providers.some(value => value.models.length > 0), ...(consent ? { consent } : {}) };
  };
  return {
    get: scope => host.get(catalog(scope)),
    build: (scope, request) => {
      if (deps.settingsService.get('memoryEmbedding')?.source !== 'provider') assertLocalEmbeddingRuntime();
      buildRequest = request;
      return host.build(catalog(scope));
    },
    cancel: () => { host.cancel(); return null; },
    facets: async scope => { await host.get(catalog(scope)); return memoryFacets(catalog(scope)().records); },
    retrieve: request => host.retrieve(catalog(request.scope), request),
    modelStatus: () => {
      assertLocalEmbeddingRuntime();
      return model.status();
    },
    modelDownload: request => {
      assertLocalEmbeddingRuntime();
      host.cancel(); modelRequest = request;
      return model.download();
    },
    modelCancel: () => { model.cancel(); return null; },
    modelUseExisting: async request => {
      assertLocalEmbeddingRuntime();
      const folder = await askPath({ properties: ['openDirectory'] });
      if (!folder) return null;
      host.cancel(); modelRequest = request; return model.adoptExistingFolder(folder);
    },
    settingsGet: settings,
    settingsSet: async input => {
      if (input.source === 'provider') {
        if (!input.consent) throw new MemoryMapHostError('provider-consent-required');
        provider.assertCurrentEndpoint(input.providerId, input.endpointId);
      }
      const generation = ++settingsGeneration;
      provider.suspend(); host.cancel();
      const pending = settingsWrite.catch(() => {}).then(async () => {
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        const consent = input.source === 'provider' ? await provider.issueConsent(input.providerId, input.modelId, input.endpointId) : undefined;
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        if (input.source === 'provider') provider.assertCurrentEndpoint(input.providerId, input.endpointId);
        const previous = deps.settingsService.get('memoryEmbedding');
        await deps.settingsService.set('memoryEmbedding', {
          ...(previous?.localModelPath ? { localModelPath: previous.localModelPath } : {}),
          ...input.source === 'local' ? { source: 'local' as const } : {
            source: 'provider' as const, providerId: input.providerId, modelId: input.modelId,
            consent,
          },
        });
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        await host.invalidate();
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        provider.resume(); return settings();
      });
      settingsWrite = pending;
      return pending;
    },
    errorCode: error => error instanceof MemoryModelError || error instanceof MemoryMapHostError ? error.code : undefined,
    embedForRetrieval: async (texts, signal, purpose) => {
      const folder = await validatedModelPath(signal);
      const releaseModel = registerModelBuild(folder);
      try {
        if (purpose === 'query') return await retrievalSession.run<number[][]>(folder, { kind: 'embed-batch', texts, jobId: randomUUID() }, signal, purpose);
        // Backfill goes in small requests, so a turn's query waits behind one of them at most, not a whole batch.
        const vectors: number[][] = [];
        for (let start = 0; start < texts.length; start += RETRIEVAL_BACKFILL_CHUNK) {
          const chunk = texts.slice(start, start + RETRIEVAL_BACKFILL_CHUNK);
          vectors.push(...await retrievalSession.run<number[][]>(folder, { kind: 'embed-batch', texts: chunk, jobId: randomUUID() }, signal, purpose));
        }
        return vectors;
      } finally { releaseModel(); }
    },
    releaseRetrieval: () => retrievalSession.stop(),
    readSource: (id, rawScope, contentRevision) => {
      const result = resolveScope(rawScope);
      if (!result.ok || sourceIndex?.scopeId !== memoryMapScopeId(result.options)) return undefined;
      const filename = sourceIndex.filenames.get(id);
      if (!filename) return undefined;
      const note = deps.memoryManager.readManagedMemoryAt(filename, id, result.options);
      return isGraphMemory(note) && graphMemoryRevision(note) === contentRevision ? note : undefined;
    },
  };
}
