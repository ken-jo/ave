/** Untrusted toast fields need length limits and C0/DEL removal to protect single-line layout and logs; C1 is retained
 * because inputs are UTF-16 strings, not decoded bytes. */
const TOAST_FIELD_MAX = 120;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
/** Cut on a code point so no lone surrogate is left, and end a cut field with "…" so it does not read as finished words. */
export function sanitizeToastField(input: unknown, max: number = TOAST_FIELD_MAX): string {
  const points = [...String(input ?? "unknown").replace(CONTROL_CHARS, "")];
  return points.length <= max ? points.join("") : `${points.slice(0, max).join("")}…`;
}
