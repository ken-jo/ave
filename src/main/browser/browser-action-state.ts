import { BrowserDocumentChangedError } from "./browser-tab-registry.js";

// Startup callers and lazy page actions share session ownership and error identity.
// Only debugger sessions opened by the agent's page actions count as owned.
const ownedPageSessions = new WeakSet<object>();

export function ownPageSession(guest: object): void { ownedPageSessions.add(guest); }
export function releasePageSession(guest: object): void { ownedPageSessions.delete(guest); }
export function ownsPageSession(guest: object): boolean { return ownedPageSessions.has(guest); }

export class BrowserActionError extends Error {
  constructor(readonly code: string, message: string, readonly effectCommitted = false) {
    super(message);
    this.name = "BrowserActionError";
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason.message.slice(0, 200) : "cancelled";
    throw new BrowserActionError(signal.reason instanceof BrowserDocumentChangedError ? "document-changed" : "cancelled", `nothing more was done: ${reason}`);
  }
}
