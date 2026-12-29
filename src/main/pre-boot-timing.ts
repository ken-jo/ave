export type StartStep = "browser download policy" | "main window" | "splash page" | "native modules" | "instance lock" | "system language" | "first drive query" | "host boot";

type PreBootPhase = StartStep | "desktop-entry" | "main-module-evaluated" | "when-ready-resolved" | "native-modules-ready" | "certificates-ready" | "boot-starting";

let entryClock: { monotonic: bigint; epoch: number } | undefined;
const marks: { phase: PreBootPhase; monotonic: bigint }[] = [];

export function markPreBoot(phase: PreBootPhase): void {
  if (process.platform !== "win32") return;
  const monotonic = process.hrtime.bigint();
  if (phase === "desktop-entry") entryClock = { monotonic, epoch: Date.now() };
  if (entryClock) marks.push({ phase, monotonic });
}

export function finishPreBootTiming(): { phase: string; elapsedMs: number }[] {
  if (!entryClock) return [];
  const { monotonic: entryTime, epoch } = entryClock;
  // Add the native time before the entry point once. All JS intervals use the monotonic clock.
  const creationTime = process.getCreationTime?.();
  const hasCreationTime = creationTime != null && creationTime <= epoch;
  const entryElapsed = hasCreationTime ? epoch - creationTime : 0;
  const timings = hasCreationTime ? [{ phase: "process-start", elapsedMs: 0 }] : [];
  for (const { phase, monotonic } of marks) {
    timings.push({ phase, elapsedMs: Math.round(entryElapsed + Number(monotonic - entryTime) / 1e6) });
  }
  marks.length = 0;
  entryClock = undefined;
  return timings;
}
