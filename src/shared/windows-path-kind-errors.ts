// What to do when the helper gave no answer (helper-unavailable): the same restart wording as the home privacy notice.
export const RESTART = "Restart Ave; if it persists, reinstall Ave.";

const HELPER_UNAVAILABLE = Symbol.for("ave.windows-path-kind-helper-unavailable");

export class WindowsHelperReplyOverflowError extends Error {
  readonly code = "ENOBUFS";
}

// A failed spawn can also report ENOBUFS. Only captured stdout proves the reply crossed the limit.
export function isWindowsHelperReplyOverflow(error: unknown, maxBytes: number): boolean {
  if (error instanceof WindowsHelperReplyOverflowError) return true;
  if (typeof error !== "object" || error === null) return false;
  const { code, stdout } = error as { code?: unknown; stdout?: unknown };
  return code === "ENOBUFS" && Buffer.isBuffer(stdout) && stdout.length > maxBytes;
}

export class WindowsPathKindHelperMissingError extends Error {
  readonly [HELPER_UNAVAILABLE] = true;

  constructor() {
    super("Windows folder classifier is missing. Ave cannot tell whether a drive is on another computer, "
      + `so it reads no folder on a drive. ${RESTART}`);
  }
}

/** The helper is missing, could not start, or did not answer in time: no answer, as opposed to a wrong one. No message names the
 * helper's install path: it reaches the privacy failure reason, the boot gate and the audit log. */
export function windowsPathKindHelperUnavailable(message: string, code?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { ...(code === undefined ? {} : { code }), [HELPER_UNAVAILABLE]: true });
}

/** True when `error` or any error in its cause chain carries the marker, so a wrapper never hides a helper failure. */
export function isWindowsPathKindHelperUnavailable(error: unknown): boolean {
  return helperFailureIn(error) !== undefined;
}

/** The helper failure in `error`'s cause chain when the helper did not answer in time; one that is missing or could not start is not. */
export function windowsPathKindHelperTimeoutIn(error: unknown): Error | undefined {
  const failure = helperFailureIn(error);
  return failure?.code === "ETIMEDOUT" ? failure : undefined;
}

function helperFailureIn(error: unknown): NodeJS.ErrnoException | undefined {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    if ((current as Record<symbol, unknown>)[HELPER_UNAVAILABLE] === true) return current as NodeJS.ErrnoException;
    seen.add(current);
  }
  return undefined;
}
