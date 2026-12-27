import { pickNativeFiles } from "../../main/desktop-approval-presentation.js";
import type { IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { permissionSettingsPath } from '../../permissions/permission-settings-store.js';
import { CHANNELS } from '../../contract/app-contract.js';
import { validateHostRendererSender } from '../gated.js';
import type { IpcDeps } from '../types.js';
import type { GraphSnapshot, MemoryMapScope, MemoryEmbeddingSettings } from '../../shared/memory-map.js';
import type { MemoryModelStatus } from '../../shared/memory-model.js';
import type { z } from 'zod';
import type { WindowsMemoryEmbeddingSettingsSchema, MemoryRetrievalSchema } from '../../shared/memory-map-validation.js';
import { assertLocalEmbeddingRuntime, bindLocalEmbeddingRuntime, refreshLocalInferenceAdmission } from '../../main/memory-map/local-runtime-win32.js';
import type { WindowsBackgroundAdmission } from '../../permissions/windows-background-features.js';
import type { MemoryEmbeddingPurpose } from '../../memory/retrieval/embedding-provider.js';
import { runMemoryWorker, type OnInferenceAdmission } from '../../main/memory-map/worker-client-win32.js';
import { createMxcRetrievalSession } from '../../main/memory-map/inference-child-win32.js';
import { BuildRegistry } from '../../main/memory-map/build-registry-win32.js';
import { LocalModelManager, MemoryModelError, registerModelBuild } from '../../main/memory-map/model-manager-win32.js';
import { createModelDownload } from '../../main/memory-map/model-download-win32.js';
import { ManagedExitUnconfirmedError } from '../../main/managed-child-processes.js';
import { MxcProcessCleanupError } from '../../permissions/mxc-extension-errors.js';
import { MemoryMapHost, MemoryMapHostError } from '../../main/memory-map/host-win32.js';
import { readGraphCatalog, memoryFacets, graphMemoryRevision, isGraphMemory, matchesGraphRecord, memoryMapScopeId, type ReadMemoryMapCatalog } from '../../main/memory-map/catalog.js';
import { ProviderEmbeddings } from '../../main/memory-map/provider-embeddings-win32.js';
import { createMemoryProviderEgress, MEMORY_EMBEDDING_ALLOWED_DOMAINS } from '../../main/memory-map/provider-egress.js';
import { logPermissionEvent, permissionLogId } from '../../lib/permission-log.js';
import { DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX } from '../../shared/memory-embedding-config.js';
import { SettingsWriteRefusedError } from '../../data/settings-store.js';
import { defaultWorkspaceProject } from '../../main/project-root-authorization.js';
import { sendToWebContents } from '../safe-send.js';
import type { NoteEntry, ProjectScopedMemoryOptions } from '../../memory/memory-manager.js';
import type { MemoryMapScopeResolver } from './memory-map-entry.js';

// Loaded on the first memory-map request so the host, model manager and provider stay out of the main entry.
type MemoryRetrievalRequest = z.infer<typeof MemoryRetrievalSchema>;
type MemoryEmbeddingSettingsInput = z.infer<typeof WindowsMemoryEmbeddingSettingsSchema>;
type OnReplyAdmission = (assertLive: () => void) => void;

export interface MemoryMapRuntime {
  get(scope: MemoryMapScope | undefined): unknown;
  buildView(scope: MemoryMapScope | undefined): unknown;
  build(scope: MemoryMapScope | undefined, buildId: string, event: IpcMainInvokeEvent,
    options: ProjectScopedMemoryOptions, assertRequestAdmitted: () => void): Promise<GraphSnapshot>;
  cancel(buildId: string): Promise<null>;
  facets(scope: MemoryMapScope | undefined): unknown;
  retrieve(request: MemoryRetrievalRequest, onAdmission: OnReplyAdmission): unknown;
  modelStatus(onAdmission: OnReplyAdmission): unknown;
  modelDownload(event: IpcMainInvokeEvent, onAdmission: OnReplyAdmission): unknown;
  modelCancel(): null;
  modelUseExisting(event: IpcMainInvokeEvent, onAdmission: OnReplyAdmission): unknown;
  settingsGet(): Promise<MemoryEmbeddingSettings>;
  settingsSet(input: MemoryEmbeddingSettingsInput): unknown;
  errorCode(error: unknown): string | undefined;
  readSource(id: string, rawScope: unknown, contentRevision: string): NoteEntry | undefined;
  /** Memory retrieval's local embeddings: the same verified model, admission and inference route as the memory map. */
  embedForRetrieval(texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<number[][]>;
  /** Refuse pending retrieval and stop the offline child on disable or shutdown. */
  releaseRetrieval(): void;
}

export function createMemoryMapRuntime(deps: IpcDeps, resolveScope: MemoryMapScopeResolver): MemoryMapRuntime {
  const send = createMemoryProviderEgress(deps.providerFetch("vendor"), MEMORY_EMBEDDING_ALLOWED_DOMAINS, entry => {
    logPermissionEvent('memory_provider_egress', entry.allowed
      ? { decision: 'allow', origin: entry.origin, method: permissionLogId(entry.method) }
      : { decision: 'deny', reasonCode: entry.reason }, entry.allowed ? 'info' : 'warn');
  });
  const provider = new ProviderEmbeddings(deps.settingsService, send);
  const storedLocalInferencePreference = () => deps.settingsService.get('memoryEmbedding')?.localInferenceWithoutSandbox
    ?? DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX;
  let pendingInferenceDisables = 0;
  const localInferencePreference = () => pendingInferenceDisables === 0 && storedLocalInferencePreference();
  const localRuntime = (admission: WindowsBackgroundAdmission) => assertLocalEmbeddingRuntime(localInferencePreference(), admission);
  const refreshLocalAdmission = async () => {
    const admission = await refreshLocalInferenceAdmission();
    return bindLocalEmbeddingRuntime(() => localRuntime(admission)).assertStillValid;
  };
  const registry = new BuildRegistry();
  let retrievalGeneration = 0;
  let retrievalSession: ReturnType<typeof createMxcRetrievalSession> | undefined;
  const releaseRetrieval = () => {
    retrievalGeneration++;
    retrievalSession?.stop();
  };
  const assertRetrievalEnabled = () => {
    if (deps.settingsService.get('features')?.memoryRetrievalEmbeddings !== true) throw new MemoryMapHostError('request-stale');
  };
  let modelGeneration = 0;
  let settingsGeneration = 0;
  let settingsWrite: Promise<unknown> = Promise.resolve();
  const model = new LocalModelManager({
    refreshAdmission: refreshLocalAdmission,
    downloadFile: createModelDownload(deps.providerFetch("vendor")),
    readPath: () => deps.settingsService.get('memoryEmbedding')?.localModelPath,
    savePath: async (path, assertStillValid) => {
      try {
        await deps.settingsService.set('memoryEmbedding', { ...deps.settingsService.get('memoryEmbedding'), localModelPath: path },
          { field: ['memoryEmbedding', 'localModelPath'], canCommit: () => { assertStillValid(); return true; } });
        releaseRetrieval();
      } catch (error) {
        if (!(error instanceof SettingsWriteRefusedError)) throw error;
        assertStillValid();
        throw new MemoryMapHostError('local-runtime-unavailable');
      }
    },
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
  const validatedModel = async (signal: AbortSignal) => {
    const admission = await refreshLocalInferenceAdmission();
    signal.throwIfAborted();
    const { route, assertStillValid } = bindLocalEmbeddingRuntime(() => localRuntime(admission));
    if (!deps.settingsService.get('memoryEmbedding')?.localModelPath) throw new MemoryMapHostError('model-unconfigured');
    const folder = await model.validatedPath(signal);
    signal.throwIfAborted();
    assertStillValid();
    return { folder, route, assertStillValid };
  };
  const validatedModelPath = async (signal: AbortSignal, onAdmission?: OnInferenceAdmission) => {
    const { folder, assertStillValid } = await validatedModel(signal);
    onAdmission?.(assertStillValid);
    return folder;
  };
  const host = new MemoryMapHost({
    registry,
    provider,
    watchAuthority,
    refreshLocalAdmission,
    runWorker: (folder, task, signal, onProgress, onAdmission, exit) =>
      runMemoryWorker(folder, task, signal, onProgress, onAdmission, exit, localInferencePreference),
    validatedModelPath,
  });
  const cancelModel = () => { modelGeneration += 1; model.cancel(); };
  const assertCurrentModelRequest = (generation: number) => {
    if (generation !== modelGeneration) throw new MemoryModelError('model-cancelled');
  };
  const startModelOperation = async (
    generation: number,
    event: IpcMainInvokeEvent,
    start: (onProgress: (status: MemoryModelStatus) => void) => Promise<MemoryModelStatus>,
  ) => {
    const admission = await refreshLocalInferenceAdmission();
    assertCurrentModelRequest(generation);
    localRuntime(admission);
    registry.stopAll('model');
    releaseRetrieval();
    return start(status => {
      if (validateHostRendererSender(event)) sendToWebContents(event.sender, CHANNELS.memoryMap.modelProgress, status);
    });
  };
  const catalog = (scope?: MemoryMapScope, onDenied?: () => void): ReadMemoryMapCatalog => {
    const filenames = new Map<string, string>();
    const read: ReadMemoryMapCatalog = () => {
      const result = resolveScope(scope);
      if (!result.ok) { onDenied?.(); throw new MemoryMapHostError('project-not-allowed'); }
      filenames.clear();
      return readGraphCatalog(deps.memoryManager, result.options, defaultWorkspaceProject().projectRoot, filenames);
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
    return {
      source: namespace.source, namespace, providers, providerAvailable: providers.some(value => value.models.length > 0 || value.otherModels !== undefined),
      ...(consent ? { consent } : {}),
      ...((await refreshLocalInferenceAdmission("switches")).areSwitchesAvailable() ? { localInferenceWithoutSandbox: storedLocalInferencePreference() } : {}),
    };
  };
  return {
    get: scope => host.get(catalog(scope)),
    buildView: scope => host.buildView(catalog(scope)),
    build: async (scope, buildId, event, options, assertRequestAdmitted) => {
      const owner = registry.register(buildId, {
        scopeId: memoryMapScopeId(options),
        assertAdmitted: assertRequestAdmitted,
        onProgress: progress => {
          if (registry.current?.id === progress.jobId && validateHostRendererSender(event)) {
            sendToWebContents(event.sender, CHANNELS.memoryMap.progress, progress);
          }
        },
      });
      try {
        let assertLocal = () => {};
        if (deps.settingsService.get('memoryEmbedding')?.source !== 'provider') {
          assertLocal = await refreshLocalAdmission();
        }
        owner.assertAdmitting();
        return await host.build(catalog(scope, () => owner.stop('scope-denied')), owner, assertLocal);
      } catch (error) {
        owner.fail(error instanceof MemoryMapHostError ? error.code : 'graph-build-failed');
        throw error;
      }
    },
    cancel: buildId => registry.cancel(buildId),
    facets: scope => memoryFacets(catalog(scope)().records),
    retrieve: (request, onAdmission) => host.retrieve(catalog(request.scope), request, onAdmission),
    modelStatus: async onAdmission => {
      const assertStillValid = await refreshLocalAdmission();
      return model.status(assertStillValid, onAdmission);
    },
    modelDownload: (event, onAdmission) => startModelOperation(++modelGeneration, event, onProgress => model.download(onProgress, onAdmission)),
    modelCancel: () => { cancelModel(); return null; },
    modelUseExisting: async (event, onAdmission) => {
      const generation = ++modelGeneration;
      const admission = await refreshLocalInferenceAdmission();
      assertCurrentModelRequest(generation);
      localRuntime(admission);
      const selection = await pickNativeFiles({ properties: ['openDirectory'] });
      const folder = selection.filePaths[0];
      if (selection.canceled || !folder) return null;
      return startModelOperation(generation, event, onProgress => model.adoptExistingFolder(folder, onProgress, onAdmission));
    },
    settingsGet: settings,
    settingsSet: async input => {
      if ('localInferenceWithoutSandbox' in input) {
        const enabled = input.localInferenceWithoutSandbox;
        // Host work can share the very probe this settings write is waiting for.
        if (!enabled) pendingInferenceDisables += 1;
        const pending = settingsWrite.catch(() => {}).then(async () => {
          const admission = await refreshLocalInferenceAdmission();
          if (!admission.areSwitchesAvailable()) throw new MemoryMapHostError('local-runtime-unavailable');
          const previous = deps.settingsService.get('memoryEmbedding');
          if (!enabled && previous?.localInferenceWithoutSandbox !== false) {
            let usingHostChild = false;
            try { usingHostChild = assertLocalEmbeddingRuntime(storedLocalInferencePreference(), admission) === 'unconfined'; } catch (error) {
              if (!(error instanceof MemoryMapHostError)) throw error;
            }
            if (usingHostChild) {
              if (previous?.source !== 'provider') registry.stopAll('settings');
              cancelModel();
            }
          }
          try {
            await deps.settingsService.set('memoryEmbedding', { ...previous, localInferenceWithoutSandbox: enabled },
              { field: ['memoryEmbedding', 'localInferenceWithoutSandbox'], canCommit: () => admission.areSwitchesAvailable() });
          } catch (error) {
            if (error instanceof SettingsWriteRefusedError) throw new MemoryMapHostError('local-runtime-unavailable');
            throw error;
          }
          return settings();
        }).finally(() => {
          if (!enabled) pendingInferenceDisables -= 1;
        });
        settingsWrite = pending;
        return pending;
      }
      if (input.source === 'provider') {
        if (!input.consent) throw new MemoryMapHostError('provider-consent-required');
        provider.assertCurrentEndpoint(input.providerId, input.endpointId);
      }
      const generation = ++settingsGeneration;
      provider.suspend(); registry.stopAll('settings');
      const pending = settingsWrite.catch(() => {}).then(async () => {
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        const consent = input.source === 'provider' ? await provider.issueConsent(input.providerId, input.modelId, input.endpointId) : undefined;
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        if (input.source === 'provider') provider.assertCurrentEndpoint(input.providerId, input.endpointId);
        const previous = deps.settingsService.get('memoryEmbedding');
        try {
          await deps.settingsService.set('memoryEmbedding', {
            localModelPath: previous?.localModelPath,
            localInferenceWithoutSandbox: previous?.localInferenceWithoutSandbox,
            ...(input.source === 'local' ? { source: 'local' as const } : { source: 'provider' as const, providerId: input.providerId, modelId: input.modelId, consent }),
          }, { field: ['memoryEmbedding', 'source', 'providerId', 'modelId', 'consent'], canCommit: () => {
            if (generation !== settingsGeneration) return false;
            if (input.source === 'provider') provider.assertCurrentEndpoint(input.providerId, input.endpointId);
            return true;
          } });
        } catch (error) {
          if (error instanceof SettingsWriteRefusedError) throw new MemoryMapHostError('request-stale');
          throw error;
        }
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        await host.invalidate();
        if (generation !== settingsGeneration) throw new MemoryMapHostError('request-stale');
        provider.resume(); return settings();
      }).finally(() => { if (generation === settingsGeneration) provider.resume(); });
      settingsWrite = pending;
      return pending;
    },
    errorCode: error => {
      if (error instanceof ManagedExitUnconfirmedError || error instanceof MxcProcessCleanupError) return 'local-runtime-unavailable';
      return error instanceof MemoryModelError || error instanceof MemoryMapHostError ? error.code : undefined;
    },
    releaseRetrieval,
    embedForRetrieval: async (texts, signal, purpose) => {
      const generation = retrievalGeneration;
      const { folder, route, assertStillValid } = await validatedModel(signal);
      if (generation !== retrievalGeneration) throw new MemoryMapHostError('request-stale');
      signal.throwIfAborted();
      assertStillValid();
      const releaseModel = registerModelBuild(folder);
      try {
        if (route === 'mxc') {
          retrievalSession ??= createMxcRetrievalSession(assertRetrievalEnabled);
          const vectors = await retrievalSession.run<number[][]>(folder, { kind: 'embed-batch', texts, jobId: randomUUID() }, signal, purpose);
          if (generation !== retrievalGeneration) throw new MemoryMapHostError('request-stale');
          assertStillValid();
          return vectors;
        }
        // An explicitly enabled host process remains single-use.
        retrievalSession?.stop();
        let assertInference: (() => void) | undefined;
        const vectors = await runMemoryWorker<number[][]>(folder, { kind: 'embed-batch', texts, jobId: randomUUID() }, signal, undefined,
          (assertStillValid) => { assertInference = assertStillValid; }, undefined, localInferencePreference);
        // Vectors computed on a route that is no longer admitted are not kept, as for memory-map retrieval.
        if (!assertInference) throw new MemoryMapHostError('local-runtime-unavailable');
        if (generation !== retrievalGeneration) throw new MemoryMapHostError('request-stale');
        assertInference();
        return vectors;
      } finally { releaseModel(); }
    },
    readSource: (id, rawScope, contentRevision) => {
      const result = resolveScope(rawScope);
      if (!result.ok) return undefined;
      const { notes } = deps.memoryManager.readMemoryPanelCatalog(result.options, defaultWorkspaceProject().projectRoot);
      const filename = notes.find(note => isGraphMemory(note) && note.id === id)?.filename;
      if (!filename) return undefined;
      const note = deps.memoryManager.readManagedMemoryAt(filename, id, result.options);
      return isGraphMemory(note) && graphMemoryRevision(note) === contentRevision ? note : undefined;
    },
  };
}
