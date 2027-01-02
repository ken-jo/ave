// Transport observations only. A replacement is not yet a restored profile.
export type EpochEvent = "ready" | "reconnected" | "start-failed" | "restart-failed" | "start-cancelled"
  | "lost" | "timeout" | "shutdown" | "shutdown-failed";

// Opening the profile log before the instance lock would let a competing
// process write to the profile. Retain only the fixed transport records
// until the first sink opens. Never buffer arbitrary application logs.
const pending: string[] = [];
let write: ((line: string) => void) | undefined;
let booting = true;
let dropped = 0;

export function recordCoreTransport(event: EpochEvent, epoch: number, shared: boolean): void {
  const line = `${JSON.stringify({ level: 30, time: Date.now(), module: "core-lifecycle", event, epoch, shared, msg: "Core transport" })}\n`;
  if (write) write(line);
  else if (booting) {
    if (pending.length < 16) pending.push(line);
    else dropped++;
  }
}

export function attachCoreTransportLog(destination?: (line: string) => void): number {
  booting = false;
  write = destination;
  const missed = dropped;
  dropped = 0;
  const records = pending.splice(0);
  if (destination) for (const line of records) destination(line);
  return missed;
}
