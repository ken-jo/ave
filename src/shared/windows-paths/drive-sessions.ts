import { raceWithAbort } from "../abortable-deadline.js";
import type { WindowsBootPathFactsFailure, WindowsBootPathFactsResult } from "./protocol.js";

interface DriveTransport {
  readonly idleDrive: boolean;
  readonly exhaustedDriveIds: boolean;
  inspectDrive(executable: string, drive: string, waitMs: number, signal: AbortSignal,
    assertCurrent?: () => void): Promise<WindowsBootPathFactsResult>;
  close(signal?: AbortSignal): Promise<void>;
}

interface DriveRuntime {
  open(entry: string): DriveTransport;
  entry(): string | undefined;
  bootActive(): boolean;
  onIdle(expire: () => void): NodeJS.Timeout;
}

export const windowsDriveSessionStats = { requests: 0, discardedFaults: 0, starts: 0 };

export function recordDiscardedWindowsDriveFault(kind: WindowsBootPathFactsFailure["kind"]): void {
  windowsDriveSessionStats.discardedFaults++;
  console.warn("Windows drive classifier recovered via a fresh one-shot query", kind);
}

const WINDOWS_DRIVE_FAULT_LIMIT = 3;
interface DriveSession {
  readonly entry: string;
  readonly transport: DriveTransport;
  readonly image: string;
  readonly executable: string;
}

/** The only value a completed operation may return to this pool is an idle
 * transport. Drive mappings, permission decisions and request lifetimes stay local. */
export function createDriveSessions(runtime: DriveRuntime) {
  let driveScope: { faults: number; replaced: boolean } | undefined;
  let session: DriveSession | undefined;
  let retirement: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let inspecting = 0;
  let driveClosed = false;
  let driveFaults = 0;

  function createWindowsDriveOperation() {
    const operation = { faults: 0, replaced: false };
    return <T>(check: () => T): T => {
      if (process.platform !== "win32") return check();
      const previous = driveScope;
      driveScope = operation;
      try {
        return check();
      } finally {
        driveScope = previous;
      }
    };
  }

  // Every drive query asks the helper afresh; after boot, a query outside an operation is an operation of its own.
  function windowsDriveSessionEntry(): string | undefined {
    if (!driveScope && runtime.bootActive()) return undefined;
    if ((driveScope?.faults ?? 0) >= 2 || driveFaults >= WINDOWS_DRIVE_FAULT_LIMIT || driveClosed || retirement
      || (!session && driveScope?.replaced === true)) return undefined;
    return runtime.entry();
  }

  function retire(signal?: AbortSignal): void {
    clearTimeout(idleTimer);
    const current = session;
    if (!current) return;
    session = undefined;
    retirement = current.transport.close(signal);
    // Shutdown can observe a failed retirement even after background cleanup has finished.
    void retirement.then(() => {
      retirement = undefined;
    }, () => {
      driveClosed = true;
      console.warn("Windows drive classifier teardown could not be confirmed");
    });
  }

  async function stopWindowsDriveSession(signal: AbortSignal): Promise<void> {
    driveClosed = true;
    retire(signal);
    if (retirement) await raceWithAbort(retirement, signal);
  }

  function takeInspectionDrive(entry: string, executable: string, image: string): DriveSession {
    const idle = session;
    if (!inspecting && idle?.entry === entry && idle.image === image && idle.executable === executable && idle.transport.idleDrive) {
      clearTimeout(idleTimer);
      session = undefined;
      return idle;
    }
    return { entry, image, executable, transport: runtime.open(entry) };
  }

  function returnInspectionDrive(current: DriveSession): boolean {
    if (session || driveClosed || retirement || !current.transport.idleDrive) return false;
    session = current;
    armDriveRetirement();
    return true;
  }

  function armDriveRetirement(): void {
    clearTimeout(idleTimer);
    idleTimer = runtime.onIdle(retire);
  }

  function driveFault(error: unknown): WindowsBootPathFactsFailure {
    return { kind: (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "timeout" : "framing" };
  }

  async function inspectWindowsDriveSession(entry: string, executable: string, image: string, drive: string,
    waitMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (session && (session.entry !== entry || session.image !== image || session.executable !== executable)) {
      retire();
      return { kind: "identity-changed" } as const;
    }
    if (session?.transport.exhaustedDriveIds) {
      retire();
      return { kind: "retired" } as const;
    }
    if (!session) {
      if (driveScope?.faults) driveScope.replaced = true;
      session = { entry, image, executable, transport: runtime.open(entry) };
    }
    const { transport } = session;
    clearTimeout(idleTimer);
    // Keep only the fault counter across the await. A different search may own the next turn.
    const operation = driveScope;
    inspecting++;
    let result: WindowsBootPathFactsResult;
    try { result = await transport.inspectDrive(executable, drive, waitMs, signal); }
    catch (error) { result = driveFault(error); }
    finally { inspecting--; }
    if (session?.transport !== transport) return { kind: "retired" } as const;
    if (signal.aborted || (result.kind !== "facts" && result.kind !== "native-refusal")) retire();
    signal.throwIfAborted();
    if (result.kind === "facts" || result.kind === "native-refusal") {
      if (!inspecting) armDriveRetirement();
    } else {
      driveFaults++;
      if (operation) operation.faults++;
    }
    return result;
  }

  class DriveInspection {
    private drive?: DriveSession;
    private driveFailed = false;

    constructor(private readonly entry: string | undefined, private readonly assertCurrent: () => void) {}

    async inspectDrive(executable: string, image: string, drive: string, waitMs: number, signal: AbortSignal) {
      this.assertCurrent();
      if (!this.entry || this.driveFailed) return { kind: "retired" } as const;
      this.drive ??= takeInspectionDrive(this.entry, executable, image);
      const current = this.drive;
      if (current.image !== image || current.executable !== executable) {
        this.driveFailed = true;
        return { kind: "identity-changed" } as const;
      }
      let result: WindowsBootPathFactsResult;
      try { result = await current.transport.inspectDrive(executable, drive, waitMs, signal, this.assertCurrent); }
      catch (error) { result = driveFault(error); }
      this.assertCurrent();
      signal.throwIfAborted();
      if (result.kind !== "facts" && result.kind !== "native-refusal" && !this.driveFailed) {
        this.driveFailed = true;
        driveFaults++;
      }
      return result;
    }

    release(reuse: boolean, deadline: AbortSignal): Promise<void> | undefined {
      if (!this.drive || (reuse && !this.driveFailed && returnInspectionDrive(this.drive))) return;
      return this.drive.transport.close(deadline);
    }
  }

  function canInspect() {
    return !driveClosed && driveFaults < WINDOWS_DRIVE_FAULT_LIMIT && !retirement;
  }

  return {
    createWindowsDriveOperation, windowsDriveSessionEntry, stopWindowsDriveSession,
    inspectWindowsDriveSession, canInspect, DriveInspection,
  };
}
