import { isCommittedAtomicWriteError } from '../../lib/atomic-file.js';
import { retrieveMatches } from './retrieval.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { GraphSnapshot, MemoryBuildOutcome, MemoryBuildView, MemoryMapProgress, MemoryMapFilters, RetrievalAnswer, EmbeddingNamespace, MemoryMapRecord } from '../../shared/memory-map.js';
import { openFeatureNamespace, writeFileAtomicAtPathAdmitted, type FeatureNamespaceHandle } from '../storage/feature-namespace.js';
import { catalogRevision, describeProjection, LOCAL_NAMESPACE, vectorKey, type VectorCache } from './graph.js';
import { runMemoryWorker, type MemoryWorkerRunner, type OnInferenceAdmission } from './worker-client-win32.js';
import type { MemoryWorkerTask } from './worker-client.js';
import type { MemoryMapCatalog, ReadMemoryMapCatalog } from './catalog.js';
import { commitUnderAdmission } from '../../shared/admission-commit.js';
import { MemoryMapHostError } from './errors.js';
import { MAX_INFERENCE_TASK_BYTES, planLocalEmbeddingBatch } from './inference-request.js';
import { emptyStoredGraph, readStoredGraph, readStoredVectorCache, validateStoredGraph } from './stored-graph.js';
import { registerModelBuild } from './model-manager-win32.js';
import { ManagedExitUnconfirmedError } from '../managed-child-processes.js';
import { MxcProcessCleanupError } from '../../permissions/mxc-extension-errors.js';
import { BuildRegistry, type BuildOwner } from './build-registry-win32.js';
export { MemoryMapHostError } from './errors.js';
import type { ProviderEmbeddings } from './provider-embeddings-win32.js';
const sameNamespace = (a: EmbeddingNamespace, b: EmbeddingNamespace) => a.source === b.source && a.providerId === b.providerId && a.modelId === b.modelId && a.modelRevision === b.modelRevision && a.preprocessingRevision === b.preprocessingRevision && (!b.dimensions || a.dimensions === b.dimensions);
interface HostOptions {
  provider?: ProviderEmbeddings;
  validatedModelPath: (signal: AbortSignal, onAdmission?: (assertStillValid: () => void) => void) => Promise<string>;
  refreshLocalAdmission: () => Promise<() => void>;
  namespace?: FeatureNamespaceHandle;
  runWorker?: MemoryWorkerRunner;
  watchAuthority?: (cancel: () => void) => () => void;
  onProgress?: (progress: MemoryMapProgress) => void;
  registry?: BuildRegistry;
}
interface GraphBuildResult { snapshot: GraphSnapshot; cache: VectorCache }
export class MemoryMapHost {
  private readonly namespace: FeatureNamespaceHandle;
  protected readonly runWorker: MemoryWorkerRunner;
  private readonly registry: BuildRegistry;
  protected snapshot: GraphSnapshot | null = null;
  protected cache: VectorCache = {};
  private graphScope: { id?: string; hydrated: boolean } = { hydrated: false };
  private graphClearGeneration = 0;
  private pendingInvalidation?: symbol;
  private queryGeneration = 0;
  private queryController?: AbortController;
  constructor(protected readonly options: HostOptions) {
    this.namespace = options.namespace ?? openFeatureNamespace('memory-map', undefined, { role: "ordinary" });
    this.runWorker = options.runWorker ?? runMemoryWorker;
    this.registry = options.registry ?? new BuildRegistry();
  }
  cancel(): void { this.queryGeneration++; this.queryController?.abort(); }
  async invalidate(): Promise<void> {
    this.registry.stopAll('invalidate');
    this.cancel();
    const invalidation = Symbol();
    this.pendingInvalidation = invalidation;
    this.clearGraph(this.graphScope.id, true);
    await this.clearInvalidation(invalidation);
  }
  private clearInvalidation(invalidation: symbol): Promise<void> {
    return this.clearSaved(() => {
      if (this.pendingInvalidation !== invalidation) throw new MemoryMapHostError('request-stale');
    }, () => {
      if (this.pendingInvalidation === invalidation) this.pendingInvalidation = undefined;
    });
  }
  private clearGraph(id: string | undefined, hydrated: boolean): void {
    this.snapshot = null;
    this.cache = {};
    this.graphScope = { id, hydrated };
    this.registry.changed();
  }
  private async clearSaved(assertCurrent: () => void, onCommitted?: () => void): Promise<void> {
    const generation = this.graphClearGeneration;
    const assertCanClear = () => {
      if (generation !== this.graphClearGeneration) throw new MemoryMapHostError('request-stale');
      assertCurrent();
    };
    await this.namespace.childDir('', { assertStillValid: assertCanClear });
    const cleared = await writeFileAtomicAtPathAdmitted(join(this.namespace.dir, 'snapshot.json'), JSON.stringify({ cache: {}, snapshot: null }), () => {
      assertCanClear();
      return true;
    }, onCommitted);
    if (!cleared) throw new MemoryMapHostError('request-stale');
    if (!onCommitted) assertCanClear();
  }
  private selectedNamespace(): EmbeddingNamespace { return this.options.provider?.namespace() ?? LOCAL_NAMESPACE; }
  protected activate(catalog: MemoryMapCatalog): void {
    if (this.graphScope.id !== catalog.authorizationScopeId) {
      this.cancel();
      this.clearGraph(catalog.authorizationScopeId, false);
    }
  }
  async get(readCatalog: ReadMemoryMapCatalog): Promise<GraphSnapshot | null> {
    const catalog = readCatalog();
    if (this.graphScope.id !== undefined && this.graphScope.id !== catalog.authorizationScopeId) {
      return this.readStatus(catalog, readCatalog, snapshot => snapshot);
    }
    return this.refreshSnapshot(catalog, readCatalog);
  }
  async buildView(readCatalog: ReadMemoryMapCatalog): Promise<MemoryBuildView> {
    const catalog = readCatalog();
    return this.readStatus(catalog, readCatalog, snapshot => this.registry.view(catalog.authorizationScopeId, snapshot));
  }

  private async readStatus<T>(catalog: MemoryMapCatalog, readCatalog: ReadMemoryMapCatalog, read: (snapshot: GraphSnapshot | null) => T): Promise<T> {
    const building = this.buildingSnapshot(catalog);
    if (building) return read(building);

    const scope = this.graphScope;
    if (scope.id === catalog.authorizationScopeId && scope.hydrated) {
      return read(this.statusSnapshot(this.snapshot, catalog));
    }

    const revision = catalogRevision(catalog.records);
    const saved = await this.readSaved();
    const latest = readCatalog();
    if (latest.authorizationScopeId !== catalog.authorizationScopeId || catalogRevision(latest.records) !== revision) {
      throw new MemoryMapHostError('request-stale');
    }
    const snapshot = scope === this.graphScope ? saved.snapshot : this.snapshot;
    return read(this.buildingSnapshot(latest) ?? this.statusSnapshot(snapshot, latest));
  }

  private buildingSnapshot(catalog: MemoryMapCatalog): GraphSnapshot | null {
    const building = this.registry.current?.snapshot;
    return building && this.matchesCatalog(building, catalog) ? building : null;
  }

  private readSaved() {
    return this.pendingInvalidation !== undefined ? emptyStoredGraph() : readStoredGraph(this.namespace);
  }
  private statusSnapshot(snapshot: GraphSnapshot | null, catalog: MemoryMapCatalog): GraphSnapshot | null {
    if (!snapshot || !this.matchesCatalog(snapshot, catalog)) return null;
    const view = { ...snapshot, points: snapshot.points.map(point => ({ ...point })) };
    validateStoredGraph(view, catalog);
    return view;
  }
  private matchesCatalog(snapshot: GraphSnapshot, catalog: MemoryMapCatalog): boolean {
    return snapshot.authorizationScopeId === catalog.authorizationScopeId
      && snapshot.catalogRevision === catalogRevision(catalog.records) && sameNamespace(snapshot.model.namespace, this.selectedNamespace());
  }
  private readySnapshot(catalog: MemoryMapCatalog): GraphSnapshot | null {
    if (!this.snapshot || !this.matchesCatalog(this.snapshot, catalog)) return null;
    validateStoredGraph(this.snapshot, catalog);
    return this.snapshot;
  }
  private async refreshSnapshot(catalog: MemoryMapCatalog, readCatalog: ReadMemoryMapCatalog): Promise<GraphSnapshot | null> {
    this.activate(catalog);
    const revision = catalogRevision(catalog.records);
    const selected = this.selectedNamespace();
    const assertCurrent = (scope: typeof this.graphScope) => {
      if (scope !== this.graphScope || !sameNamespace(selected, this.selectedNamespace())) throw new MemoryMapHostError('request-stale');
      const latest = readCatalog();
      if (latest.authorizationScopeId !== catalog.authorizationScopeId || catalogRevision(latest.records) !== revision) throw new MemoryMapHostError('request-stale');
    };
    if (!this.graphScope.hydrated) {
      const scope = this.graphScope;
      const saved = await this.readSaved();
      commitUnderAdmission(() => assertCurrent(scope), () => {
        scope.hydrated = true;
        if (saved.snapshot && saved.snapshot.authorizationScopeId === scope.id) { this.snapshot = saved.snapshot; this.cache = saved.cache; }
        this.registry.changed();
      });
    }
    const building = this.buildingSnapshot(catalog);
    if (building) return building;
    if (!this.registry.current && this.snapshot && !this.matchesCatalog(this.snapshot, catalog)) {
      this.cancel();
      this.clearGraph(catalog.authorizationScopeId, true);
      const scope = this.graphScope;
      await this.clearSaved(() => assertCurrent(scope));
      assertCurrent(scope);
    }
    return this.readySnapshot(catalog);
  }
  private async embedLocal(catalog: MemoryMapCatalog, folder: string, savedCache: VectorCache, signal: AbortSignal, jobId: string, report: (progress: MemoryMapProgress) => void, assertCurrent: () => void, assertModelAdmission: () => void, runWorker: MemoryWorkerRunner): Promise<VectorCache> {
    const total = catalog.records.length;
    const cache: VectorCache = {};
    const missing: { record: MemoryMapRecord; key: string }[] = [];
    for (const record of catalog.records) {
      const key = vectorKey(record, LOCAL_NAMESPACE);
      const vector = savedCache[key];
      if (vector) cache[key] = vector;
      else missing.push({ record, key });
    }
    const cached = total - missing.length;
    const progressStride = Math.max(1, Math.ceil(total / 64));
    if (cached) {
      const progress: MemoryMapProgress = { jobId, phase: 'embedding', completed: cached, total };
      assertCurrent();
      commitUnderAdmission(assertModelAdmission, () => report(progress));
    }
    for (let offset = 0; offset < missing.length;) {
      const start = offset;
      const task = planLocalEmbeddingBatch(missing, start, jobId, MAX_INFERENCE_TASK_BYTES);
      const { texts } = task;

      assertCurrent();
      const vectors = await runWorker<number[][]>(folder, task, signal, progress => {
        const completed = progress.completed;
        const overall = cached + start + completed;
        if (progress.phase === 'embedding' && texts[completed - 1] !== undefined
          && (overall === cached + 1 || overall === total || overall % progressStride === 0)) {
          const { record } = missing[start + completed - 1];
          const update: MemoryMapProgress = { jobId, phase: 'embedding', completed: overall, total, memoryId: record.memoryId };
          try { report(update); } catch { /* Refused. */ }
        }
      });
      if (vectors.length !== texts.length) throw new Error('Memory and vector counts differ');
      vectors.forEach((vector, index) => { cache[missing[start + index].key] = vector; });
      offset += texts.length;
    }
    return cache;
  }
  async build(readCatalog: ReadMemoryMapCatalog, owner?: BuildOwner, assertLocal = () => {}): Promise<GraphSnapshot> {
    const catalog = readCatalog();
    owner ??= this.registry.register(randomUUID(), { scopeId: catalog.authorizationScopeId, assertAdmitted: () => {} });
    return this.buildOwned(owner, catalog, readCatalog, assertLocal);
  }

  private async buildOwned(owner: BuildOwner, catalog: MemoryMapCatalog, readCatalog: ReadMemoryMapCatalog,
    assertLocal: () => void): Promise<GraphSnapshot> {
    const runWorker: MemoryWorkerRunner = <T>(folder: string, task: MemoryWorkerTask, signal: AbortSignal,
      onProgress?: (progress: MemoryMapProgress) => void, onAdmission?: OnInferenceAdmission) =>
      this.runWorker<T>(folder, task, signal, onProgress, onAdmission, owner.beginWorker);
    const selected = this.selectedNamespace();
    const revision = catalogRevision(catalog.records);
    try { owner.takeover(assertLocal); }
    catch (error) { owner.fail(this.buildErrorCode(error)); throw error; }
    this.graphClearGeneration++;
    if (this.graphScope.id !== catalog.authorizationScopeId) this.cancel();
    const signal = owner.signal;
    const active = () => owner.isRunning() && sameNamespace(selected, this.selectedNamespace());
    const current = () => {
      if (!active()) return false;
      const latest = readCatalog();
      return catalog.authorizationScopeId === latest.authorizationScopeId && revision === catalogRevision(latest.records);
    };
    const assertAuthority = (batch: readonly MemoryMapRecord[]) => {
      if (!active() || !(readCatalog.recordsAreCurrent
        ? readCatalog.recordsAreCurrent(catalog.authorizationScopeId, batch)
        : current())) {
        owner.stop('stale');
        throw new MemoryMapHostError('request-stale');
      }
    };
    const assertCurrent = () => {
      if (!current()) throw new MemoryMapHostError('request-stale');
    };
    let stopWatching: (() => void) | undefined;
    let releaseModel: (() => void) | undefined;
    owner.snapshot = {
      snapshotId: owner.id, catalogRevision: revision, authorizationScopeId: catalog.authorizationScopeId,
      model: { id: selected.modelId, revision: selected.modelRevision, dimensions: selected.dimensions, preprocessingRevision: selected.preprocessingRevision, namespace: selected },
      projection: describeProjection(catalog.records.length),
      status: 'building', coverage: { eligible: catalog.records.length, embedded: 0, pending: catalog.records.length, excluded: catalog.excluded }, points: [], edges: [],
    };
    let outcome: MemoryBuildOutcome = { kind: 'cancelled' };
    try {
      // Takeover fences the old write, so finish any explicit invalidation under the new generation.
      if (this.pendingInvalidation !== undefined) {
        await this.clearInvalidation(this.pendingInvalidation);
        assertCurrent();
      }
      let folder = '';
      let assertModelAdmission: (() => void) | undefined;
      if (selected.source === 'local') {
        folder = await this.options.validatedModelPath(signal, (assertStillValid) => { assertModelAdmission = assertStillValid; });
        releaseModel = registerModelBuild(folder);
      }
      assertCurrent();
      const saved = await this.readSaved();
      const cache = readStoredVectorCache(saved);
      const publishProgress = (progress: MemoryMapProgress) => {
        const snapshot = owner.snapshot;
        if (snapshot && progress.phase === 'embedding') {
          owner.snapshot = { ...snapshot, coverage: { ...snapshot.coverage, embedded: progress.completed, pending: progress.total - progress.completed } };
          this.registry.changed();
        }
        owner.report(progress);
        this.options.onProgress?.(progress);
      };
      const report = (progress: MemoryMapProgress) => {
        commitUnderAdmission(assertCurrent, () => publishProgress(progress));
      };
      let assertBuildAdmission: (() => void) | undefined;
      let result: GraphBuildResult;
      if (selected.source === 'provider') {
        stopWatching = this.options.watchAuthority?.(() => owner.stop('authority'));
        const provider = this.options.provider as ProviderEmbeddings;
        assertBuildAdmission = provider.bindConsent(selected, signal);
        result = await provider.build(catalog, selected, saved, signal, report, assertAuthority, assertCurrent, owner.beginWorker);
      } else {
        if (assertModelAdmission === undefined) throw new MemoryMapHostError('local-runtime-unavailable');
        const jobId = owner.id;
        const vectors = await this.embedLocal(catalog, folder, cache, signal, jobId, report, assertCurrent, assertModelAdmission, runWorker);
        assertCurrent();
        assertBuildAdmission = await this.options.refreshLocalAdmission();
        assertCurrent();
        const assertProjection = assertBuildAdmission;
        let projecting!: Promise<GraphBuildResult>;
        commitUnderAdmission(assertProjection, () => { projecting = runWorker<GraphBuildResult>('', {
          kind: 'project', input: { ...catalog, cache: vectors, namespace: LOCAL_NAMESPACE, jobId },
        }, signal, progress => {
          if (progress.phase === 'embedding') return;
          try { commitUnderAdmission(assertProjection, () => report(progress)); } catch { /* Refused. */ }
        }); });
        result = await projecting;
        assertCurrent();
        assertBuildAdmission();
        assertBuildAdmission = await this.options.refreshLocalAdmission();
      }
      const assertCanPublish = () => {
        try { owner.assertAdmitted(); }
        catch (error) { owner.stop('scope-denied'); throw error; }
        assertCurrent();
        assertBuildAdmission?.();
      };
      assertCanPublish();
      validateStoredGraph(result.snapshot, catalog);
      await this.namespace.childDir('', { assertStillValid: assertCanPublish });
      const canPublish = () => { assertCanPublish(); return true; };
      // The admitted rename commits the graph and its build outcome together.
      const committed = await writeFileAtomicAtPathAdmitted(join(this.namespace.dir, 'snapshot.json'), JSON.stringify(result), canPublish, () => {
        if (this.graphScope.id !== catalog.authorizationScopeId) this.cancel();
        this.graphScope = { id: catalog.authorizationScopeId, hydrated: true };
        this.cache = result.cache; this.snapshot = result.snapshot; owner.snapshot = null;
        owner.settle({ kind: 'ready' });
      }).catch(error => {
        if (isCommittedAtomicWriteError(error)) return true;
        throw error;
      });
      if (!committed) throw new MemoryMapHostError('request-stale');
      return result.snapshot;
    } catch (error) {
      if (signal.aborted) {
        if (error instanceof ManagedExitUnconfirmedError || error instanceof MxcProcessCleanupError) throw error;
        throw new MemoryMapHostError('request-stale');
      }
      outcome = { kind: 'failed', code: this.buildErrorCode(error) };
      if (owner.exit === 'pending') owner.stop('stale');
      throw error;
    } finally {
      owner.snapshot = null;
      owner.settle(outcome);
      releaseModel?.();
      stopWatching?.();
    }
  }
  private buildErrorCode(error: unknown): Extract<MemoryBuildOutcome, { kind: 'failed' }>['code'] {
    if (error instanceof ManagedExitUnconfirmedError || error instanceof MxcProcessCleanupError) return 'local-runtime-unavailable';
    return error instanceof MemoryMapHostError ? error.code : 'graph-build-failed';
  }
  async retrieve(readCatalog: ReadMemoryMapCatalog, request: { question: string; filters: MemoryMapFilters; snapshotId: string; queryId: string }, onAdmission?: (assertLive: () => void) => void): Promise<RetrievalAnswer> {
    const catalog = readCatalog(); this.activate(catalog);
    this.queryController?.abort();
    const queryGeneration = ++this.queryGeneration;
    const controller = new AbortController(); this.queryController = controller;
    const snapshot = await this.get(readCatalog);
    if (snapshot?.status !== 'ready' || snapshot.snapshotId !== request.snapshotId) throw new MemoryMapHostError('graph-stale');
    const selected = snapshot.model.namespace;
    const folder = selected.source === 'local' ? await this.options.validatedModelPath(controller.signal) : '';
    if (queryGeneration !== this.queryGeneration) throw new MemoryMapHostError('request-stale');
    const assertAuthority = () => {
      if (controller.signal.aborted || queryGeneration !== this.queryGeneration || !(readCatalog.recordsAreCurrent
        ? readCatalog.recordsAreCurrent(catalog.authorizationScopeId, [])
        : catalog.authorizationScopeId === readCatalog().authorizationScopeId)) throw new MemoryMapHostError('request-stale');
    };
    const provider = selected.source === 'provider' ? this.options.provider : undefined;
    const assertConsent = provider?.bindConsent(selected, controller.signal);
    const stopWatching = selected.source === 'provider' ? this.options.watchAuthority?.(() => controller.abort()) : undefined;
    let vector: number[];
    let assertInference: (() => void) | undefined;
    try {
      vector = provider
        ? (await provider.embed(selected, [request.question], controller.signal, () => { assertAuthority(); assertConsent?.(); }))[0]
        : await this.runWorker<number[]>(folder, { kind: 'embed', text: request.question }, controller.signal, undefined,
          (assertStillValid) => { assertInference = assertStillValid; });
    }
    catch (error) { if (controller.signal.aborted || queryGeneration !== this.queryGeneration) throw new MemoryMapHostError('request-stale'); throw error; }
    finally { stopWatching?.(); }
    const assertAdmission = assertConsent ?? assertInference;
    if (!assertAdmission) throw new MemoryMapHostError('local-runtime-unavailable');
    const assertReply = () => {
      assertAuthority();
      const latest = readCatalog();
      if (snapshot !== this.snapshot || catalogRevision(catalog.records) !== catalogRevision(latest.records) || catalog.authorizationScopeId !== latest.authorizationScopeId) throw new MemoryMapHostError('request-stale');
      assertAdmission();
    };
    return commitUnderAdmission(assertReply, () => {
      onAdmission?.(assertReply);
      return retrieveMatches(catalog.records, this.cache, vector, request.filters, { snapshotId: snapshot.snapshotId, catalogRevision: snapshot.catalogRevision, queryId: request.queryId }, selected);
    });
  }

}
