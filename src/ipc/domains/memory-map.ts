import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CHANNELS } from '../../contract/app-contract.js';
import type { IpcDeps } from '../types.js';
import type { MemoryMapError } from '../../shared/memory-map.js';
import { MemoryMapScopeSchema, MemoryRetrievalSchema, MemoryEmbeddingSettingsSchema } from '../../shared/memory-map-validation.js';
import type { NoteEntry } from '../../memory/memory-manager.js';
import type { MemoryMapRuntime } from './memory-map-runtime.js';
import type { MemoryEmbeddingPurpose } from '../../memory/retrieval/embedding-provider.js';
import type { MemoryRetrievalEmbedder } from './memory-retrieval-embeddings.js';
import { lazyMemoryMapRuntime, parseMemoryMapRequest, type MemoryMapScopeResolver } from './memory-map-entry.js';

// Registers the channels at startup; the host, model manager and provider load behind a dynamic import on the first request.
export function registerMemoryMapHandlers(deps: IpcDeps, resolveScope: MemoryMapScopeResolver) {
  const runtime = lazyMemoryMapRuntime(() => import('./memory-map-runtime.js'), module => module.createMemoryMapRuntime(deps, resolveScope));
  function handle<T>(channel: string, schema: z.ZodType<T>, action: (current: MemoryMapRuntime, value: T, event: IpcMainInvokeEvent) => unknown, scopeOf?: (value: T) => unknown) {
    ipcMain.handle(channel, async (event, raw: unknown, ...extra: unknown[]) => {
      const request = parseMemoryMapRequest(event, channel, schema, raw, extra);
      if ('reply' in request) return request.reply;
      if (scopeOf && !resolveScope(scopeOf(request.data)).ok) return { ok: false, error: 'project-not-allowed' };
      let current: MemoryMapRuntime | undefined;
      try {
        current = await runtime.load();
        return { ok: true, value: await action(current, request.data, event) };
      } catch (error) {
        return { ok: false, error: current?.errorCode(error) ?? ('graph-build-failed' satisfies MemoryMapError) };
      }
    });
  }
  handle(CHANNELS.memoryMap.get, MemoryMapScopeSchema.optional(), (current, scope) => current.get(scope), scope => scope);
  handle(CHANNELS.memoryMap.build, MemoryMapScopeSchema.optional(), (current, scope, event) => current.build(scope, event), scope => scope);
  handle(CHANNELS.memoryMap.cancel, z.undefined(), current => current.cancel());
  handle(CHANNELS.memoryMap.facets, MemoryMapScopeSchema.optional(), (current, scope) => current.facets(scope), scope => scope);
  handle(CHANNELS.memoryMap.retrieve, MemoryRetrievalSchema, (current, request) => current.retrieve(request), request => request.scope);
  handle(CHANNELS.memoryMap.modelStatus, z.undefined(), current => current.modelStatus());
  handle(CHANNELS.memoryMap.modelDownload, z.undefined(), (current, _value, event) => current.modelDownload(event));
  handle(CHANNELS.memoryMap.modelCancel, z.undefined(), current => current.modelCancel());
  handle(CHANNELS.memoryMap.modelUseExisting, z.undefined(), (current, _value, event) => current.modelUseExisting(event));
  handle(CHANNELS.memoryMap.settingsGet, z.undefined(), current => current.settingsGet());
  handle(CHANNELS.memoryMap.settingsSet, MemoryEmbeddingSettingsSchema, (current, input) => current.settingsSet(input));
  return {
    // Before the first request no catalog has been read, so there is no source to locate.
    readSource: (id: string, rawScope: unknown, contentRevision: string): NoteEntry | undefined =>
      runtime.current()?.readSource(id, rawScope, contentRevision),
    retrievalEmbedder: {
      embed: async (texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<number[][]> =>
        (await runtime.load()).embedForRetrieval(texts, signal, purpose),
      // Before the first request there is no runtime and nothing to release.
      release: () => { runtime.current()?.releaseRetrieval(); },
    } satisfies MemoryRetrievalEmbedder,
  };
}
