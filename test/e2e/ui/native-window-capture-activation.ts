import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ElectronApplication } from "playwright";

async function observe(observer: ChildProcessWithoutNullStreams) {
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
  return async () => {
    // EOF requests the actual HWND style. The widget flag alone can report a failed write as restored.
    observer.stdin.end();
    const restored = await lines.next();
    const exit = await closed;
    if (exit !== 0 || restored.value !== "restored") {
      throw new Error(`Native capture owner verification failed: ${restored.value ?? "no response"} (exit ${exit})`);
    }
  };
}

/** Keep the foreground hook live across both focusability transitions, even if setup or capture fails. */
export async function captureWithInactiveOwner<T>(
  startObserver: () => ChildProcessWithoutNullStreams,
  setFocusable: (focusable: boolean) => Promise<void>,
  capture: () => Promise<T>,
  destroyOwner: () => Promise<void>,
): Promise<T> {
  const finish = await observe(startObserver());
  const captureFrame = async () => {
    await setFocusable(true);
    return capture();
  };
  const result = await captureFrame().then(value => ({ value }), (error: unknown) => ({ error }));
  const restore = async () => {
    try {
      await setFocusable(false);
    } finally {
      await finish();
    }
  };
  try {
    await restore();
  } catch (failure) {
    // Recovery can make the window safe, but cannot certify the failed capture interval.
    const cause = "error" in result ? result.error : failure;
    try {
      await setFocusable(false);
      const verify = await observe(startObserver());
      await verify();
    } catch (retry) {
      const message = `${failure}. Restoration retry failed: ${retry}`;
      try {
        await destroyOwner();
      } catch (teardown) {
        throw new Error(`${message}. Capture owner teardown failed: ${teardown}`, { cause });
      }
      throw new Error(`${message}. Capture owner torn down`, { cause });
    }
    throw new Error(`${failure}. Capture owner restored on retry`, { cause });
  }
  if ("error" in result) throw result.error;
  return result.value;
}

function ownerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

/** The launcher can exit independently. Use the window owner's PID recorded before capture. */
export async function destroyCaptureOwner(app: ElectronApplication, windowId: number, ownerPid: number, run = promisify(execFile)) {
  try {
    await app.evaluate(({ BaseWindow }, id) => {
      const owner = BaseWindow.fromId(id);
      if (!owner || owner.isDestroyed()) return;
      owner.destroy();
      if (!owner.isDestroyed()) throw new Error("Native capture owner survived destruction");
    }, windowId);
  } catch {
    if (ownerExited(ownerPid)) return;
    const failure = await run("taskkill", ["/pid", String(ownerPid), "/T", "/F"], { windowsHide: true })
      .then(() => undefined, (error: unknown) => error);
    if (!ownerExited(ownerPid)) throw new Error(`Native capture owner ${ownerPid} survived termination`, { cause: failure });
  }
}
