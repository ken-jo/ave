import { raceWithAbort } from "../abortable-deadline.js";
import type { WindowsBootPathFactsFailure, WindowsBootPathFactsResult } from "./protocol.js";

type DriveReply = WindowsBootPathFactsResult | { kind: "not-ready" };

interface DriveTransport {
  readonly idleDrive: boolean;
  readonly exhaustedDriveIds: boolean;
  readDrive(executable: string, drive: string, waitMs: number): DriveReply;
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
  let driveSession: DriveSession | undefined;
  let driveRetirement: Promise<void> | undefined;
  let driveIdle: NodeJS.Timeout | undefined;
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
    if ((driveScope?.faults ?? 0) >= 2 || driveFaults >= WINDOWS_DRIVE_FAULT_LIMIT || driveClosed || driveRetirement
      || (!driveSession && driveScope?.replaced === true)) return undefined;
    return runtime.entry();
  }

  function retireWindowsDriveSession(signal?: AbortSignal): void {
    clearTimeout(driveIdle);
    const session = driveSession;
    if (!session) return;
    driveSession = undefined;
    driveRetirement = session.transport.close(signal);
    // Shutdown can observe a failed retirement even after background cleanup has finished.
    void driveRetirement.then(() => {
      driveRetirement = undefined;
    }, () => {
      driveClosed = true;
      console.warn("Windows drive classifier teardown could not be confirmed");
    });
  }

  async function stopWindowsDriveSession(signal: AbortSignal): Promise<void> {
    driveClosed = true;
    retireWindowsDriveSession(signal);
    if (driveRetirement) await raceWithAbort(driveRetirement, signal);
  }

  // Only the verified, idle process may cross a request boundary. Remove it from the
  // global slot for the entire inspection. Neither evidence nor the request owner is retained.
  function takeInspectionDrive(entry: string, executable: string, image: string): DriveSession {
    const idle = driveSession;
    if (idle?.entry === entry && idle.image === image && idle.executable === executable && idle.transport.idleDrive) {
      clearTimeout(driveIdle);
      driveSession = undefined;
      return idle;
    }
    return { entry, image, executable, transport: runtime.open(entry) };
  }

  function returnInspectionDrive(session: DriveSession): boolean {
    if (driveSession || driveClosed || driveRetirement || !session.transport.idleDrive) return false;
    driveSession = session;
    armDriveRetirement();
    return true;
  }

  function armDriveRetirement(): void {
    clearTimeout(driveIdle);
    driveIdle = runtime.onIdle(retireWindowsDriveSession);
  }

  function driveTransport(entry: string, executable: string, image: string) {
    if (driveSession && (driveSession.entry !== entry || driveSession.image !== image || driveSession.executable !== executable)) {
      return { kind: "identity-changed" } as const;
    }
    if (driveSession?.transport.exhaustedDriveIds) return { kind: "retired" } as const;
    if (!driveSession) {
      if (driveScope?.faults) driveScope.replaced = true;
      driveSession = { entry, image, executable, transport: runtime.open(entry) };
    }
    return driveSession.transport;
  }

  function driveFault(error: unknown): WindowsBootPathFactsFailure {
    return { kind: (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "timeout" : "framing" };
  }

  function completeDriveRequest(result: DriveReply) {
    if (result.kind === "facts" || result.kind === "native-refusal" || result.kind === "not-ready") {
      armDriveRetirement();
    } else {
      driveFaults++;
      if (driveScope) driveScope.faults++;
    }
    return result;
  }

  function readWindowsDriveSession(entry: string, executable: string, image: string, drive: string, waitMs: number) {
    const transport = driveTransport(entry, executable, image);
    if ("kind" in transport) return transport;
    try { return completeDriveRequest(transport.readDrive(executable, drive, waitMs)); }
    catch (error) { return completeDriveRequest(driveFault(error)); }
  }

  async function inspectWindowsDriveSession(entry: string, executable: string, image: string, drive: string,
    waitMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const transport = driveTransport(entry, executable, image);
    if ("kind" in transport) {
      retireWindowsDriveSession();
      return transport;
    }
    clearTimeout(driveIdle);
    let result: WindowsBootPathFactsResult;
    try { result = await transport.inspectDrive(executable, drive, waitMs, signal); }
    catch (error) { result = driveFault(error); }
    if (driveSession?.transport !== transport) return { kind: "retired" } as const;
    if (result.kind !== "facts" && result.kind !== "native-refusal") retireWindowsDriveSession();
    signal.throwIfAborted();
    return completeDriveRequest(result);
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
    return !driveClosed && driveFaults < WINDOWS_DRIVE_FAULT_LIMIT && !driveRetirement;
  }

  return {
    createWindowsDriveOperation, windowsDriveSessionEntry, retireWindowsDriveSession, stopWindowsDriveSession,
    readWindowsDriveSession, inspectWindowsDriveSession, canInspect, DriveInspection,
  };
}
