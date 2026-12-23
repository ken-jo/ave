import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { desktopNotice } from '../../boot/desktop-loopback.js';
import { z } from 'zod';
import { CHANNELS } from '../../contract/app-contract.js';
import { createCoreCommands } from '../core-command.js';
import { validateHostRendererSender } from '../gated.js';
import { sendToWebContents } from '../safe-send.js';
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
  const runtime = lazyMemoryMapRuntime(() => import('./memory-map-runtime.js'), module => module.createMemoryMapRuntime(deps, resolveScope, announce));
  // Main keeps the page behind each running request: progress goes to that page only, and only while it is still there.
  const asking = new Map<number, IpcMainInvokeEvent>();
  let asked = 0;
  const announce = desktopNotice('core', 'memory/progress', ({ request, of, progress }) => {
    const event = asking.get(request);
    if (event && validateHostRendererSender(event)) sendToWebContents(event.sender, CHANNELS.memoryMap[of === 'model' ? 'modelProgress' : 'progress'], progress);
  });
  const { command } = createCoreCommands();
  function handle<T>(channel: string, schema: z.ZodType<T>, action: (current: MemoryMapRuntime, value: T, request: number) => unknown, scopeOf?: (value: T) => unknown) {
    const run = command(channel, async ({ data, request }: { data: T; request: number }) => {
      if (scopeOf && !resolveScope(scopeOf(data)).ok) return { ok: false, error: 'project-not-allowed' };
      let current: MemoryMapRuntime | undefined;
      try {
        current = await runtime.load();
        return { ok: true, value: await action(current, data, request) };
      } catch (error) {
        return { ok: false, error: current?.errorCode(error) ?? ('graph-build-failed' satisfies MemoryMapError) };
      }
    });
    ipcMain.handle(channel, async (event, raw: unknown, ...extra: unknown[]) => {
      const parsed = parseMemoryMapRequest(event, channel, schema, raw, extra);
      if ('reply' in parsed) return parsed.reply;
      const request = ++asked;
      asking.set(request, event);
      try { return await run({ data: parsed.data, request }); } finally { asking.delete(request); }
    });
  }
  handle(CHANNELS.memoryMap.get, MemoryMapScopeSchema.optional(), (current, scope) => current.get(scope), scope => scope);
  handle(CHANNELS.memoryMap.build, MemoryMapScopeSchema.optional(), (current, scope, request) => current.build(scope, request), scope => scope);
  handle(CHANNELS.memoryMap.cancel, z.undefined(), current => current.cancel());
  handle(CHANNELS.memoryMap.facets, MemoryMapScopeSchema.optional(), (current, scope) => current.facets(scope), scope => scope);
  handle(CHANNELS.memoryMap.retrieve, MemoryRetrievalSchema, (current, request) => current.retrieve(request), request => request.scope);
  handle(CHANNELS.memoryMap.modelStatus, z.undefined(), current => current.modelStatus());
  handle(CHANNELS.memoryMap.modelDownload, z.undefined(), (current, _value, request) => current.modelDownload(request));
  handle(CHANNELS.memoryMap.modelCancel, z.undefined(), current => current.modelCancel());
  handle(CHANNELS.memoryMap.modelUseExisting, z.undefined(), (current, _value, request) => current.modelUseExisting(request));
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
