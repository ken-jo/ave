import { vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:fs", { spy: true });
const ipc = vi.hoisted(() => new Map<string, (event: unknown) => unknown>());
const rendererEvents = vi.hoisted(() => new Map<string, Set<(event: unknown, payload: unknown) => void>>());
vi.mock("electron", async (importOriginal) => ({
  ...await importOriginal<typeof import("electron")>(),
  ipcMain: { handle: (channel: string, handler: (event: unknown) => unknown) => ipc.set(channel, handler) },
  ipcRenderer: {
    invoke: async (channel: string) => ipc.get(channel)?.({ senderFrame: { url: "file:///fixture.html" } }),
    on(channel: string, listener: (event: unknown, payload: unknown) => void) {
      let listeners = rendererEvents.get(channel);
      if (!listeners) {
        listeners = new Set();
        rendererEvents.set(channel, listeners);
      }
      listeners.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      rendererEvents.get(channel)?.delete(listener),
  },
  protocol: { handle: vi.fn() },
}));
export { ipc, rendererEvents };
