/** Reject arrays and null but allow class instances so error metadata remains readable. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** For wire or persisted data, require Object.prototype or null rather than accepting class instances. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Require the exact own-key set; unknown fields may indicate an incompatible stored format. */
export function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

/** Reject unknown own keys; callers decide which optional fields must exist. */
export function hasOnlyKeys(value: object, allowed: ReadonlySet<string> | readonly string[]): boolean {
  const permitted = allowed instanceof Set ? allowed : new Set(allowed);
  return Object.keys(value).every((key) => permitted.has(key));
}

/** Read indexes directly to reject sparse arrays and custom iterators that conceal non-string elements. */
export function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

/** Frozen copy of exactly these enumerable own data properties; undefined for any other shape or a throwing reflection. */
export function exactDataRecord(
  value: unknown,
  expectedKeys: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== expectedKeys.length || !expectedKeys.every((key) => ownKeys.includes(key))) {
      return undefined;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const normalized: Record<string, unknown> = {};
    for (const key of expectedKeys) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
      normalized[key] = descriptor.value;
    }
    return Object.freeze(normalized);
  } catch {
    return undefined;
  }
}
