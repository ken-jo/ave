/**
 * A `generateStructured` failure the provider marks transient (429, 5xx, a dropped connection), so the
 * caller may retry it once. Every other failure is either an `undefined` result or a different error.
 * Kept free of SDK imports so callers on the startup path can test for it without loading the SDK.
 */
export class TransientStructuredOutputError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Transient structured output failure", { cause });
    this.name = "TransientStructuredOutputError";
  }
}
