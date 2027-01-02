import { formatIpcError, resolveIpcErrorKey } from "../../format-ipc-error.js";

export * from "../../../../permissions/approval-decision-model.js";

/** The card's message for a refused rule save: the mapped reason for the host's error code, plus the host's detail for a rejected rule or a storage failure so an invalid rule reads differently from an unwritable file. */
export function ruleSaveErrorText(result: { error?: string; message?: string } | undefined, fallback: string): string {
  const code = result?.error;
  const reason = resolveIpcErrorKey(code) ? formatIpcError(code, undefined) : fallback;
  const detail = (code === "invalid-rule" || code === "rule-does-not-match" || code === "rule-save-failed") && result?.message ? result.message : null;
  return detail ? `${reason} (${detail})` : reason;
}
