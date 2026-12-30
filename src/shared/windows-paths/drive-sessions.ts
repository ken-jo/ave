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
  interface Slot {
    session?: DriveSession;
    retirement?: Promise<void>;
    idle?: NodeJS.Timeout;
  }
  const admission: Slot = {};
  const inspection: Slot = {};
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
  function windowsDriveSessionEntry(forInspection = false): string | undefined {
    const slot = forInspection ? inspection : admission;
    if (!driveScope && runtime.bootActive()) return undefined;
    if ((driveScope?.faults ?? 0) >= 2 || driveFaults >= WINDOWS_DRIVE_FAULT_LIMIT || driveClosed || slot.retirement
      || (!slot.session && driveScope?.replaced === true)) return undefined;
    return runtime.entry();
  }

  function retire(slot: Slot, signal?: AbortSignal): void {
    clearTimeout(slot.idle);
    const session = slot.session;
    if (!session) return;
    slot.session = undefined;
    slot.retirement = session.transport.close(signal);
    // Shutdown can observe a failed retirement even after background cleanup has finished.
    void slot.retirement.then(() => {
      slot.retirement = undefined;
    }, () => {
      driveClosed = true;
      console.warn("Windows drive classifier teardown could not be confirmed");
    });
  }

  function retireWindowsDriveSession(signal?: AbortSignal): void {
    retire(admission, signal);
  }

  async function stopWindowsDriveSession(signal: AbortSignal): Promise<void> {
    driveClosed = true;
    retire(admission, signal);
    retire(inspection, signal);
    await raceWithAbort(Promise.all([admission.retirement, inspection.retirement]), signal);
  }

  // Never assign a pending inspection to a synchronous admission. An idle inspection
  // worker can be handed over once, but an admission worker stays available to its owner.
  function takeInspectionDrive(entry: string, executable: string, image: string): DriveSession {
    const idle = inspection.session;
    if (!inspecting && idle?.entry === entry && idle.image === image && idle.executable === executable && idle.transport.idleDrive) {
      clearTimeout(inspection.idle);
      inspection.session = undefined;
      return idle;
    }
    return { entry, image, executable, transport: runtime.open(entry) };
  }

  function returnInspectionDrive(session: DriveSession): boolean {
    if (inspection.session || driveClosed || inspection.retirement || !session.transport.idleDrive) return false;
    inspection.session = session;
    armDriveRetirement(inspection);
    return true;
  }

  function armDriveRetirement(slot: Slot): void {
    clearTimeout(slot.idle);
    slot.idle = runtime.onIdle(() => retire(slot));
  }

  function driveTransport(slot: Slot, entry: string, executable: string, image: string) {
    const current = slot.session;
    if (current && (current.entry !== entry || current.image !== image || current.executable !== executable)) {
      return { kind: "identity-changed" } as const;
    }
    if (current?.transport.exhaustedDriveIds) return { kind: "retired" } as const;
    if (current) return current.transport;
    if (driveScope?.faults) driveScope.replaced = true;
    slot.session = takeInspectionDrive(entry, executable, image);
    return slot.session.transport;
  }

  function driveFault(error: unknown): WindowsBootPathFactsFailure {
    return { kind: (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "timeout" : "framing" };
  }

  function completeDriveRequest(slot: Slot, result: DriveReply, operation = driveScope) {
    if (result.kind === "facts" || result.kind === "native-refusal" || result.kind === "not-ready") {
      if (slot === admission || !inspecting) armDriveRetirement(slot);
    } else {
      driveFaults++;
      if (operation) operation.faults++;
    }
    return result;
  }

  function readWindowsDriveSession(entry: string, executable: string, image: string, drive: string, waitMs: number) {
    const transport = driveTransport(admission, entry, executable, image);
    if ("kind" in transport) return transport;
    try { return completeDriveRequest(admission, transport.readDrive(executable, drive, waitMs)); }
    catch (error) { return completeDriveRequest(admission, driveFault(error)); }
  }

  async function inspectWindowsDriveSession(entry: string, executable: string, image: string, drive: string,
    waitMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const transport = driveTransport(inspection, entry, executable, image);
    if ("kind" in transport) {
      retire(inspection);
      return transport;
    }
    clearTimeout(inspection.idle);
    // Keep only the fault counter across the await. A different search may own the next turn.
    const operation = driveScope;
    inspecting++;
    let result: WindowsBootPathFactsResult;
    try { result = await transport.inspectDrive(executable, drive, waitMs, signal); }
    catch (error) { result = driveFault(error); }
    finally { inspecting--; }
    if (inspection.session?.transport !== transport) return { kind: "retired" } as const;
    if (signal.aborted || (result.kind !== "facts" && result.kind !== "native-refusal")) retire(inspection);
    signal.throwIfAborted();
    return completeDriveRequest(inspection, result, operation);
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
    return !driveClosed && driveFaults < WINDOWS_DRIVE_FAULT_LIMIT && !inspection.retirement;
  }

  return {
    createWindowsDriveOperation, windowsDriveSessionEntry, retireWindowsDriveSession, stopWindowsDriveSession,
    readWindowsDriveSession, inspectWindowsDriveSession, canInspect, DriveInspection,
  };
}
