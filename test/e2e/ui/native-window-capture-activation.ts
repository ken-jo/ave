import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

/** Keep the foreground hook live across both focusability transitions, even if setup or capture fails. */
export async function captureWithInactiveOwner<T>(
  observer: ChildProcessWithoutNullStreams,
  setFocusable: (focusable: boolean) => Promise<void>,
  capture: () => Promise<T>,
): Promise<T> {
  const closed = once(observer, "close").then(([code]) => code, (error: Error) => error.message);
  const lines = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  const ready = await lines.next().catch((error: unknown) => {
    observer.stdin.end();
    throw error;
  });
  if (ready.value !== "ready") {
    observer.stdin.end();
    const exit = await closed;
    throw new Error(`Native capture observer unavailable: ${ready.value ?? exit}`);
  }
  const captureFrame = async () => {
    try {
      await setFocusable(true);
      return await capture();
    } finally {
      await setFocusable(false);
    }
  };
  const result = await captureFrame().then(value => ({ value }), (error: unknown) => ({ error }));
  // EOF asks the observer to read the actual HWND style. The widget flag alone can report a failed write as restored.
  observer.stdin.end();
  const restored = await lines.next();
  const exit = await closed;
  if (exit !== 0 || restored.value !== "restored") {
    throw new Error(`Native capture owner verification failed: ${restored.value ?? "no response"} (exit ${exit})`,
      { cause: "error" in result ? result.error : undefined });
  }
  if ("error" in result) throw result.error;
  return result.value;
}
