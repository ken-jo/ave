import type { IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import { admitHostRendererSender, UNAUTHORIZED_FRAME } from '../gated.js';
import type { ProjectScopedMemoryOptions } from '../../memory/memory-manager.js';

export type MemoryMapScopeResolver = (raw: unknown) => { ok: true; options: ProjectScopedMemoryOptions } | { ok: false; error: string };

// Single-flight runtime load. A failed import retries on the next request; a throwing factory stays memoized.
export function lazyMemoryMapRuntime<M, R>(importModule: () => Promise<M>, create: (module: M) => R) {
  let runtime: R | undefined;
  let loading: Promise<R> | undefined;
  return {
    current: () => runtime,
    load: (): Promise<R> => {
      if (runtime) return Promise.resolve(runtime);
      loading ??= importModule().then(
        module => { runtime = create(module); return runtime; },
        error => { loading = undefined; throw error; },
      );
      return loading;
    },
  };
}

// Sender and payload admission before any runtime work.
export function parseMemoryMapRequest<T>(event: IpcMainInvokeEvent, channel: string, schema: z.ZodType<T>, raw: unknown, extra: readonly unknown[]) {
  if (!admitHostRendererSender(event, channel)) return { reply: UNAUTHORIZED_FRAME };
  const parsed = schema.safeParse(raw);
  if (!parsed.success || extra.length) return { reply: { ok: false, error: 'invalid-input' } as const };
  return { data: parsed.data };
}
