/** Ends the open calls of an extension that the person switched off. */
export class ExtensionSwitchedOffAbortError extends Error {
  constructor() {
    super("extension switched off");
    this.name = "ExtensionSwitchedOffAbortError";
  }
}

export function isExtensionSwitchedOffAbort(reason: unknown): boolean {
  return reason instanceof ExtensionSwitchedOffAbortError;
}
