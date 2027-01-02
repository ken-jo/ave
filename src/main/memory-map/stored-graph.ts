import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { GraphSnapshot } from '../../shared/memory-map.js';
import { StoredMemoryGraphSchema } from '../../shared/memory-map-validation.js';
import type { FeatureNamespaceHandle } from '../storage/feature-namespace.js';
import type { MemoryMapCatalog } from './catalog.js';
import type { VectorCache } from './graph.js';

export const emptyStoredGraph = () => ({ cache: {}, snapshot: null });

export async function readStoredGraph(namespace: FeatureNamespaceHandle) {
  const absent = emptyStoredGraph();
  const raw = await namespace.readJson<unknown>('snapshot.json', absent, { policy: 'cache' });
  if (raw === absent) {
    try { await lstat(join(namespace.dir, 'snapshot.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absent; throw error; }
    throw new Error('Stored memory graph is unreadable');
  }
  const parsed = StoredMemoryGraphSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid stored memory graph');
  return parsed.data;
}

export function validateStoredGraph(snapshot: GraphSnapshot, catalog: MemoryMapCatalog): void {
  const records = new Map(catalog.records.map(record => [record.memoryId, record]));
  const ids = new Set<string>();
  if (snapshot.points.length !== records.size) throw new Error('Stored graph coverage differs from the catalog');
  for (const point of snapshot.points) {
    const record = records.get(point.memoryId);
    if (!record || ids.has(point.memoryId) || record.contentRevision !== point.contentRevision) throw new Error('Stored graph memory identity is invalid');
    ids.add(point.memoryId);
    point.title = record.title; point.sourceKind = record.sourceKind; point.projectId = record.projectId; point.projectName = record.projectName;
  }
  const pairs = new Set<string>(); const degrees = new Map<string, number>();
  for (const edge of snapshot.edges) {
    const pair = JSON.stringify([edge.a, edge.b]);
    if (!ids.has(edge.a) || !ids.has(edge.b) || edge.a >= edge.b || pairs.has(pair)) throw new Error('Stored graph edge identity is invalid');
    pairs.add(pair);
    for (const id of [edge.a, edge.b]) { const degree = (degrees.get(id) ?? 0) + 1; if (degree > 6) throw new Error('Stored graph degree exceeds its limit'); degrees.set(id, degree); }
  }
}

export function readStoredVectorCache(saved: Awaited<ReturnType<typeof readStoredGraph>>): VectorCache {
  const cache: VectorCache = {};
  for (const [key, vector] of Object.entries(saved.cache)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(vector) || vector.length !== saved.snapshot?.model.namespace.dimensions || vector.some(n => typeof n !== 'number' || !Number.isFinite(n))) throw new Error('Invalid stored vector cache');
    cache[key] = vector;
  }
  return cache;
}
