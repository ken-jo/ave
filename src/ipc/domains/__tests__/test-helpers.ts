import { expect, vi } from "vitest";
import { HOST_FRAME_URL, foreignFrameEvent, hostFrameEvent, isolatedAppFrameEvent } from "../../../__tests__/test-helpers.js";
import { LoopbackTransport } from "../../../core-protocol/loopback-transport.js";

export function invokeAppIpcHandler(
  handlers: Map<string, (...args: unknown[]) => unknown>,
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for: ${channel}`);
  return Promise.resolve(
    fn(
      { ...hostFrameEvent(), frameId: 0, processId: 0, frame: { url: HOST_FRAME_URL } } as never,
      ...args,
    ),
  );
}

export function makeAppIpcInvoker(
  handlers: Map<string, (...args: unknown[]) => unknown>,
) {
  return (channel: string, ...args: unknown[]): Promise<unknown> =>
    invokeAppIpcHandler(handlers, channel, ...args);
}

// Vary sender URLs while preserving the shared invoker's event shape.
export function invokeAppIpcHandlerFromFrame(
  handlers: Map<string, (...args: unknown[]) => unknown>,
  channel: string,
  url: string,
  ...args: unknown[]
): Promise<unknown> {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for: ${channel}`);
  return Promise.resolve(fn({ senderFrame: { url } } as never, ...args));
}

export function makeAppIpcFrameInvoker(
  handlers: Map<string, (...args: unknown[]) => unknown>,
) {
  return (channel: string, url: string, ...args: unknown[]): Promise<unknown> =>
    invokeAppIpcHandlerFromFrame(handlers, channel, url, ...args);
}

export function invokeFileIpcHandler(
  handlers: Map<string, (...args: unknown[]) => unknown>,
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for: ${channel}`);
  return Promise.resolve(
    fn({ ...hostFrameEvent(), frameId: 0, processId: 0 } as never, ...args),
  );
}

/** Looks up a registered IPC handler by channel; a missing one fails the test. */
export function registeredIpcHandlers(
  handlers: Map<string, (...args: unknown[]) => unknown>,
): (channel: string) => (...args: unknown[]) => Promise<unknown> {
  return (channel) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`missing handler for ${channel}`);
    return fn as (...args: unknown[]) => Promise<unknown>;
  };
}

/**
 * Every registered channel refuses a page that is not the app's, by reply or by throwing, and sends the core nothing.
 * `emptyRefusals` names the ones that refuse with null.
 */
export async function expectForeignFramesRefused(
  handlers: ReadonlyMap<string, (...args: never[]) => unknown>,
  atLeast: number,
  emptyRefusals: readonly string[] = [],
): Promise<void> {
  const answers: Record<string, unknown> = {};
  const frames = vi.spyOn(LoopbackTransport.prototype, "send");
  try {
    expect(handlers.size).toBeGreaterThanOrEqual(atLeast);
    for (const [channel, handler] of handlers) {
      for (const event of [isolatedAppFrameEvent(), foreignFrameEvent("https://evil.example.com/")]) {
        const refusal = await Promise.resolve().then(() => handler(event as never, "notes" as never, {} as never)).then(
          (value) => {
            const reply = value as { ok?: unknown; error?: unknown; code?: unknown } | null | undefined;
            return reply === null ? null : reply?.error ?? reply?.code ?? "answered";
          },
          (error: unknown) => (error as Error).message.split(":")[0],
        );
        if (refusal !== "unauthorized-frame") answers[channel] = refusal;
      }
    }
    expect(answers).toEqual(Object.fromEntries(emptyRefusals.map(channel => [channel, null])));
    expect(frames).not.toHaveBeenCalled();
  } finally { frames.mockRestore(); }
}

/** A page's call to one registered channel. */
export function pageInvoker(handlers: ReadonlyMap<string, (...args: never[]) => unknown>) {
  return (channel: string, event: unknown, ...args: unknown[]): unknown => {
    const handler = handlers.get(channel) as ((...args: unknown[]) => unknown) | undefined;
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler(event, ...args);
  };
}
