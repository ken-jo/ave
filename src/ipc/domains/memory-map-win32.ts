import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { CHANNELS } from '../../contract/app-contract.js';
import { admitHostRendererSender, UNAUTHORIZED_FRAME } from '../gated.js';
import type { IpcDeps } from '../types.js';
import type { MemoryMapError } from '../../shared/memory-map.js';
import { MemoryMapScopeSchema, MemoryRetrievalSchema, WindowsMemoryEmbeddingSettingsSchema } from '../../shared/memory-map-validation.js';
import type { NoteEntry, ProjectScopedMemoryOptions } from '../../memory/memory-manager.js';
import type { MemoryMapRuntime } from './memory-map-runtime-win32.js';
import { commitUnderAdmission } from '../../shared/admission-commit.js';
import { MemoryMapHostError } from '../../shared/memory-map-errors.js';
import type { MemoryEmbeddingPurpose } from '../../memory/retrieval/embedding-provider.js';
import type { MemoryRetrievalEmbedder } from './memory-retrieval-embeddings.js';
import { lazyMemoryMapRuntime, parseMemoryMapRequest, type MemoryMapScopeResolver } from './memory-map-entry.js';

interface RequestAdmission { options?: ProjectScopedMemoryOptions; assert(): void }

const MemoryBuildIdSchema = z.uuidv4();
const MemoryBuildRequestSchema = z.strictObject({ scope: MemoryMapScopeSchema.optional(), buildId: MemoryBuildIdSchema });

// Registers the channels at startup; the host, model manager and provider load behind a dynamic import on the first request.
export function registerWindowsMemoryMapHandlers(deps: IpcDeps, resolveScope: MemoryMapScopeResolver) {
  const runtime = lazyMemoryMapRuntime(() => import('./memory-map-runtime-win32.js'), module => module.createMemoryMapRuntime(deps, resolveScope));
  function handle<T>(channel: string, schema: z.ZodType<T>, action: (current: MemoryMapRuntime, value: T, event: IpcMainInvokeEvent,
    onAdmission: (assertLive: () => void) => void, admission: RequestAdmission) => unknown, scopeOf?: (value: T) => unknown) {
    ipcMain.handle(channel, async (event, raw: unknown, ...extra: unknown[]) => {
      const request = parseMemoryMapRequest(event, channel, schema, raw, extra);
      if ('reply' in request) return request.reply;
      const scope = scopeOf?.(request.data);
      const original = scopeOf ? resolveScope(scope) : undefined;
      const projectDenied = { ok: false, error: 'project-not-allowed' } as const;
      if (original?.ok === false) return projectDenied;
      const assertSender = () => {
        if (!admitHostRendererSender(event, channel)) throw new MemoryMapHostError('unauthorized-frame');
      };
      const assertRequestAdmitted = () => {
        assertSender();
        if (original?.ok) {
          const latest = resolveScope(scope);
          if (!latest.ok || !isDeepStrictEqual(latest.options, original.options)) throw new MemoryMapHostError('project-not-allowed');
        }
      };
      let current: MemoryMapRuntime | undefined;
      try {
        current = await runtime.load();
        assertRequestAdmitted();
        let assertReply: (() => void) | undefined;
        const value = await action(current, request.data, event, assertLive => { assertReply = assertLive; },
          { options: original?.options, assert: assertRequestAdmitted });
        // A successful Build action has already committed under the captured scope.
        const assertDelivery = channel === CHANNELS.memoryMap.build ? assertSender : () => {
          assertRequestAdmitted();
          assertReply?.();
        };
        return commitUnderAdmission(assertDelivery, () => ({ ok: true, value }));
      } catch (error) {
        if (error instanceof MemoryMapHostError && error.code === 'unauthorized-frame') return UNAUTHORIZED_FRAME;
        try { assertRequestAdmitted(); } catch (denial) {
          if (denial instanceof MemoryMapHostError) return { ok: false, error: denial.code };
          throw denial;
        }
        return { ok: false, error: error instanceof MemoryMapHostError ? error.code : current?.errorCode(error) ?? ('graph-build-failed' satisfies MemoryMapError) };
      }
    });
  }
  handle(CHANNELS.memoryMap.get, MemoryMapScopeSchema.optional(), (current, scope) => current.get(scope), scope => scope);
  handle(CHANNELS.memoryMap.buildView, MemoryMapScopeSchema.optional(), (current, scope) => current.buildView(scope), scope => scope);
  handle(CHANNELS.memoryMap.build, MemoryBuildRequestSchema, (current, { scope, buildId }, event, _onAdmission, { options, assert }) => {
    if (!options) throw new MemoryMapHostError('project-not-allowed');
    return current.build(scope, buildId, event, options, assert);
  }, request => request.scope);
  handle(CHANNELS.memoryMap.cancel, MemoryBuildIdSchema, (current, buildId) => current.cancel(buildId));
  handle(CHANNELS.memoryMap.facets, MemoryMapScopeSchema.optional(), (current, scope) => current.facets(scope), scope => scope);
  handle(CHANNELS.memoryMap.retrieve, MemoryRetrievalSchema, (current, request, _event, onAdmission) => current.retrieve(request, onAdmission), request => request.scope);
  handle(CHANNELS.memoryMap.modelStatus, z.undefined(), (current, _value, _event, onAdmission) => current.modelStatus(onAdmission));
  handle(CHANNELS.memoryMap.modelDownload, z.undefined(), (current, _value, event, onAdmission) => current.modelDownload(event, onAdmission));
  handle(CHANNELS.memoryMap.modelCancel, z.undefined(), current => current.modelCancel());
  handle(CHANNELS.memoryMap.modelUseExisting, z.undefined(), (current, _value, event, onAdmission) => current.modelUseExisting(event, onAdmission));
  handle(CHANNELS.memoryMap.settingsGet, z.undefined(), current => current.settingsGet());
  handle(CHANNELS.memoryMap.settingsSet, WindowsMemoryEmbeddingSettingsSchema, (current, input) => current.settingsSet(input));
  let retrievalGeneration = 0;
  return {
    // Before the first request no catalog has been read, so there is no source to locate.
    readSource: (id: string, rawScope: unknown, contentRevision: string): NoteEntry | undefined =>
      runtime.current()?.readSource(id, rawScope, contentRevision),
    retrievalEmbedder: {
      embed: async (texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<number[][]> => {
        const generation = retrievalGeneration;
        const current = await runtime.load();
        if (generation !== retrievalGeneration) throw new MemoryMapHostError('request-stale');
        return current.embedForRetrieval(texts, signal, purpose);
      },
      release: () => { retrievalGeneration++; runtime.current()?.releaseRetrieval(); },
    } satisfies MemoryRetrievalEmbedder,
  };
}
