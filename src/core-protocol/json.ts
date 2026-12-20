// JSON values as the core protocol carries them.
// Frames are JSON text: nothing relies on structured clone, transferables or
// class identity, so the same frames can later cross a stdio pipe unchanged.

/** A value JSON text can carry without loss. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

/** A JSON object. Keys whose value would be `undefined` must be omitted, not sent. */
export interface JsonObject {
  [key: string]: JsonValue;
}

/**
 * Why a value cannot cross the boundary, with the path to the offending member.
 *
 * `JSON.stringify` alone would not refuse these: it drops functions and
 * `undefined`, turns `NaN` into `null`, flattens class instances to their own
 * enumerable fields and spells a `Uint8Array` as an index-keyed object. Each of
 * those changes the value silently, so the walk refuses them by name instead.
 */
export function nonJsonValueReason(value: unknown, path = "$"): string | undefined {
  const seen = new Set<object>();
  const visit = (current: unknown, at: string): string | undefined => {
    if (current === null) return undefined;
    switch (typeof current) {
      case "boolean":
      case "string":
        return undefined;
      case "number":
        return Number.isFinite(current) ? undefined : `${at} is ${String(current)}, which JSON cannot carry`;
      case "undefined":
        return `${at} is undefined; omit the key instead`;
      case "function":
        return `${at} is a function`;
      case "symbol":
        return `${at} is a symbol`;
      case "bigint":
        return `${at} is a bigint`;
    }
    const object = current as object;
    if (seen.has(object)) return `${at} is a cycle back to an enclosing value`;
    if (Array.isArray(object)) {
      if (Object.getPrototypeOf(object) !== Array.prototype) return `${at} is an array subclass`;
      seen.add(object);
      for (let index = 0; index < object.length; index += 1) {
        if (!(index in object)) return `${at}[${index}] is a hole in a sparse array`;
        const reason = visit(object[index], `${at}[${index}]`);
        if (reason) return reason;
      }
      seen.delete(object);
      return undefined;
    }
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) {
      const name = (prototype as { constructor?: { name?: unknown } }).constructor?.name;
      return `${at} is an instance of ${typeof name === "string" && name ? name : "a class"}, not a plain object`;
    }
    if (Object.getOwnPropertySymbols(object).length > 0) return `${at} has symbol keys`;
    seen.add(object);
    for (const [key, member] of Object.entries(object)) {
      const reason = visit(member, `${at}.${key}`);
      if (reason) return reason;
    }
    seen.delete(object);
    return undefined;
  };
  return visit(value, path);
}

/** True for a plain JSON object (not an array, not null). */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
