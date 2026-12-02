/** Bound nesting and reject duplicate keys. Manifest readers can preserve prototype keys as inert data. */
import { parseStrictJsonText } from "../../shared/strict-json.js";

export class StrictJsonError extends Error {
  constructor(message: string, readonly offset: number) {
    super(`${message} at offset ${offset}`);
    this.name = "StrictJsonError";
  }
}

const MARKETPLACE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__"]);

const NO_FORBIDDEN_KEYS: ReadonlySet<string> = new Set();

const throwLocated = (reason: string, offset: number): never => {
  throw new StrictJsonError(reason, offset);
};

export function parseStrictJson(text: string, options?: { inertPrototypeKeys: boolean }): unknown {
  return parseStrictJsonText(text, {
    maxDepth: 64,
    forbiddenKeys: options?.inertPrototypeKeys ? NO_FORBIDDEN_KEYS : MARKETPLACE_FORBIDDEN_KEYS,
    nullPrototypeObjects: options?.inertPrototypeKeys ?? false,
    rejectNonFiniteNumbers: false,
    fail: throwLocated,
  });
}
