import { AsyncLocalStorage } from "node:async_hooks";

const panelRequest = new AsyncLocalStorage<true>();

/** Preserve host-admitted panel provenance through asynchronous turn and tool dispatch. */
export function runRoutinePanelRequest<T>(send: () => T): T {
  return panelRequest.run(true, send);
}

export function isRoutinePanelRequest(): boolean {
  return panelRequest.getStore() === true;
}
