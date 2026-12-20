import { CoreProtocolError, type CoreProtocolErrorCode } from "../errors.js";

/** Let queued microtasks and the loopback's deliveries run. */
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The CoreProtocolError `run` throws; anything else, or no throw, fails the test. */
export function thrownCoreError(run: () => unknown): CoreProtocolError {
  try {
    run();
  } catch (error) {
    if (error instanceof CoreProtocolError) return error;
    throw error;
  }
  throw new Error("expected a CoreProtocolError");
}

/** The code of the CoreProtocolError `run` throws. */
export const thrownCoreCode = (run: () => unknown): CoreProtocolErrorCode => thrownCoreError(run).code;
