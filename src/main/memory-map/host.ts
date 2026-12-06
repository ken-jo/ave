import { retrieveMatches } from './retrieval.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { GraphSnapshot, MemoryMapProgress, MemoryMapFilters, RetrievalAnswer, EmbeddingNamespace, MemoryMapRecord } from '../../shared/memory-map.js';
import { openFeatureNamespace, writeFileAtomicAtPathIf, type FeatureNamespaceHandle } from '../storage/feature-namespace.js';
import { catalogRevision, describeProjection, LOCAL_NAMESPACE, vectorKey, type VectorCache } from './graph.js';
import { runMemoryWorker, type MemoryWorkerRunner } from './worker-client.js';
import type { MemoryMapCatalog, ReadMemoryMapCatalog } from './catalog.js';
import { MemoryMapHostError } from './errors.js';
import { MAX_INFERENCE_TASK_BYTES, planLocalEmbeddingBatch } from './inference-request.js';
import { readStoredGraph, readStoredVectorCache, validateStoredGraph } from './stored-graph.js';
import { registerModelBuild } from './model-manager.js';
export { MemoryMapHostError } from './errors.js';
import type { ProviderEmbeddings } from './provider-embeddings.js';
const sameNamespace = (a: EmbeddingNamespace, b: EmbeddingNamespace) => a.source === b.source && a.providerId === b.providerId && a.modelId === b.modelId && a.modelRevision === b.modelRevision && a.preprocessingRevision === b.preprocessingRevision && (!b.dimensions || a.dimensions === b.dimensions);
interface HostOptions {
  provider?: ProviderEmbeddings;
  validatedModelPath: () => Promise<string>;
  namespace?: FeatureNamespaceHandle;
  runWorker?: MemoryWorkerRunner;
  watchAuthority?: (cancel: () => void) => () => void;
  onProgress?: (progress: MemoryMapProgress) => void;
}
interface GraphBuildResult { snapshot: GraphSnapshot; cache: VectorCache }
export class MemoryMapHost {
  private readonly namespace: FeatureNamespaceHandle;
  protected readonly runWorker: MemoryWorkerRunner;
  private controller?: AbortController;
  protected generation = 0;
  protected snapshot: GraphSnapshot | null = null;
  private pending: GraphSnapshot | null = null;
  protected cache: VectorCache = {};
  private scopeId?: string;
  private hydrated = false;
  private queryGeneration = 0;
  private queryController?: AbortController;
  constructor(protected readonly options: HostOptions) {
    this.namespace = options.namespace ?? openFeatureNamespace('memory-map', undefined, { role: "ordinary" });
    this.runWorker = options.runWorker ?? runMemoryWorker;
  }
  cancel(): void { this.generation++; this.controller?.abort(); this.queryGeneration++; this.queryController?.abort(); this.pending = null; }
  async invalidate(): Promise<void> {
    this.cancel(); this.snapshot = null; this.cache = {}; this.hydrated = true;
    const generation = this.generation;
    await this.namespace.childDir('');
    await writeFileAtomicAtPathIf(join(this.namespace.dir, 'snapshot.json'), JSON.stringify({ cache: {}, snapshot: null }), () => generation === this.generation);
  }
  private selectedNamespace(): EmbeddingNamespace { return this.options.provider?.namespace() ?? LOCAL_NAMESPACE; }
  protected activate(catalog: MemoryMapCatalog): void {
    if (this.scopeId !== catalog.authorizationScopeId) { this.cancel(); this.snapshot = null; this.cache = {}; this.scopeId = catalog.authorizationScopeId; this.hydrated = false; }
  }
  async get(readCatalog: ReadMemoryMapCatalog): Promise<GraphSnapshot | null> {
    const catalog = readCatalog(); this.activate(catalog);
    if (!this.hydrated) {
      const generation = this.generation;
      const saved = await readStoredGraph(this.namespace);
      if (generation !== this.generation) throw new MemoryMapHostError('request-stale');
      this.hydrated = true;
      if (saved.snapshot) { this.snapshot = saved.snapshot; this.cache = saved.cache; }
    }
    if ((this.snapshot && (this.snapshot.catalogRevision !== catalogRevision(catalog.records) || this.snapshot.authorizationScopeId !== catalog.authorizationScopeId || !sameNamespace(this.snapshot.model.namespace, this.selectedNamespace()))) || (this.pending && (this.pending.catalogRevision !== catalogRevision(catalog.records) || !sameNamespace(this.pending.model.namespace, this.selectedNamespace())))) {
      this.cancel(); this.snapshot = null; this.cache = {};
      await this.namespace.childDir('');
      await writeFileAtomicAtPathIf(join(this.namespace.dir, 'snapshot.json'), JSON.stringify({ cache: {}, snapshot: null }), () => this.snapshot === null);
    }
    if (this.snapshot) validateStoredGraph(this.snapshot, catalog);
    return this.pending ?? this.snapshot;
  }
  private async buildLocal(catalog: MemoryMapCatalog, folder: string, savedCache: VectorCache, signal: AbortSignal, report: (progress: MemoryMapProgress) => void, assertCurrent: () => void): Promise<GraphBuildResult> {
    const jobId = randomUUID();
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
    if (cached) report({ jobId, phase: 'embedding', completed: cached, total });
    for (let offset = 0; offset < missing.length;) {
      const start = offset;
      const task = planLocalEmbeddingBatch(missing, start, jobId, MAX_INFERENCE_TASK_BYTES);
      const { texts } = task;

      assertCurrent();
      const vectors = await this.runWorker<number[][]>(folder, task, signal, progress => {
        const completed = progress.completed;
        if (progress.phase === 'embedding' && texts[completed - 1] !== undefined) {
          const { record } = missing[start + completed - 1];
          report({ jobId, phase: 'embedding', completed: cached + start + completed, total, memoryId: record.memoryId });
        }
      });
      if (vectors.length !== texts.length) throw new Error('Memory and vector counts differ');
      vectors.forEach((vector, index) => { cache[missing[start + index].key] = vector; });
      offset += texts.length;
    }
    assertCurrent();
    return this.runWorker<GraphBuildResult>('', { kind: 'project', input: { ...catalog, cache, namespace: LOCAL_NAMESPACE, jobId } }, signal, progress => {
      if (progress.phase !== 'embedding') report(progress);
    });
  }
  async build(readCatalog: ReadMemoryMapCatalog): Promise<GraphSnapshot> {
    const catalog = readCatalog(); this.activate(catalog); this.cancel(); this.hydrated = true;
    const selected = this.selectedNamespace();
    const generation = this.generation; const controller = new AbortController(); this.controller = controller;
    const revision = catalogRevision(catalog.records);
    const active = () => sameNamespace(selected, this.selectedNamespace()) && !controller.signal.aborted && generation === this.generation;
    const current = () => {
      if (!active()) return false;
      const latest = readCatalog();
      return catalog.authorizationScopeId === latest.authorizationScopeId && revision === catalogRevision(latest.records);
    };
    const assertAuthority = (batch: readonly MemoryMapRecord[]) => {
      if (!active() || !(readCatalog.recordsAreCurrent
        ? readCatalog.recordsAreCurrent(catalog.authorizationScopeId, batch)
        : current())) {
        controller.abort();
        if (generation === this.generation) this.pending = null;
        throw new MemoryMapHostError('request-stale');
      }
    };
    let stopWatching: (() => void) | undefined;
    let releaseModel: (() => void) | undefined;
    this.pending = {
      snapshotId: randomUUID(), catalogRevision: revision, authorizationScopeId: catalog.authorizationScopeId,
      model: { id: selected.modelId, revision: selected.modelRevision, dimensions: selected.dimensions, preprocessingRevision: selected.preprocessingRevision, namespace: selected },
      projection: describeProjection(catalog.records.length),
      status: 'building', coverage: { eligible: catalog.records.length, embedded: 0, pending: catalog.records.length, excluded: catalog.excluded }, points: [], edges: [],
    };
    try {
    let folder = '';
    if (selected.source === 'local') {
      folder = await this.options.validatedModelPath();
      releaseModel = registerModelBuild(folder);
    }
    if (!current()) throw new MemoryMapHostError('request-stale');
    const saved = await readStoredGraph(this.namespace);
    const cache = readStoredVectorCache(saved);
    const report = (progress: MemoryMapProgress) => { if (generation === this.generation) { if (this.pending && progress.phase === 'embedding') this.pending.coverage = { ...this.pending.coverage, embedded: progress.completed, pending: progress.total - progress.completed }; this.options.onProgress?.(progress); } };
    if (selected.source === 'provider') stopWatching = this.options.watchAuthority?.(() => { if (active()) this.cancel(); });
    const result = selected.source === 'provider'
      ? await (this.options.provider as ProviderEmbeddings).build(catalog, selected, saved, controller.signal, report, assertAuthority)
      : await this.buildLocal(catalog, folder, cache, controller.signal, report, () => {
        if (!current()) throw new MemoryMapHostError('request-stale');
      });
    if (!current()) throw new MemoryMapHostError('request-stale');
    validateStoredGraph(result.snapshot, catalog);
    await this.namespace.childDir('');
    const committed = await writeFileAtomicAtPathIf(join(this.namespace.dir, 'snapshot.json'), JSON.stringify(result), current);
    if (!committed || !current()) throw new MemoryMapHostError('request-stale');
    this.cache = result.cache; this.snapshot = result.snapshot; this.pending = null;
    return result.snapshot;
    } catch (error) {
      if (generation !== this.generation || controller.signal.aborted) throw new MemoryMapHostError('request-stale');
      if (this.pending) this.pending = { ...this.pending, status: error instanceof MemoryMapHostError && error.code === 'model-unconfigured' ? 'unconfigured' : 'failed' };
      throw error;
    } finally {
      releaseModel?.();
      stopWatching?.();
    }
  }
  async retrieve(readCatalog: ReadMemoryMapCatalog, request: { question: string; filters: MemoryMapFilters; snapshotId: string; queryId: string }): Promise<RetrievalAnswer> {
    const catalog = readCatalog(); this.activate(catalog);
    this.queryController?.abort();
    const queryGeneration = ++this.queryGeneration;
    const controller = new AbortController(); this.queryController = controller;
    const snapshot = await this.get(readCatalog);
    if (snapshot?.status !== 'ready' || snapshot.snapshotId !== request.snapshotId) throw new MemoryMapHostError('graph-stale');
    const selected = snapshot.model.namespace;
    const folder = selected.source === 'local' ? await this.options.validatedModelPath() : '';
    if (queryGeneration !== this.queryGeneration) throw new MemoryMapHostError('request-stale');
    const assertAuthority = () => {
      if (controller.signal.aborted || queryGeneration !== this.queryGeneration || !(readCatalog.recordsAreCurrent
        ? readCatalog.recordsAreCurrent(catalog.authorizationScopeId, [])
        : catalog.authorizationScopeId === readCatalog().authorizationScopeId)) throw new MemoryMapHostError('request-stale');
    };
    const stopWatching = selected.source === 'provider' ? this.options.watchAuthority?.(() => controller.abort()) : undefined;
    let vector: number[];
    try { vector = selected.source === 'provider' ? (await (this.options.provider as ProviderEmbeddings).embed(selected, [request.question], controller.signal, assertAuthority))[0] : await this.runWorker<number[]>(folder, { kind: 'embed', text: request.question }, controller.signal); }
    catch (error) { if (controller.signal.aborted || queryGeneration !== this.queryGeneration) throw new MemoryMapHostError('request-stale'); throw error; }
    finally { stopWatching?.(); }
    if (controller.signal.aborted || queryGeneration !== this.queryGeneration || snapshot !== this.snapshot || catalogRevision(catalog.records) !== catalogRevision(readCatalog().records) || catalog.authorizationScopeId !== readCatalog().authorizationScopeId) throw new MemoryMapHostError('request-stale');
    return retrieveMatches(catalog.records, this.cache, vector, request.filters, { snapshotId: snapshot.snapshotId, catalogRevision: snapshot.catalogRevision, queryId: request.queryId }, selected);
  }

}
