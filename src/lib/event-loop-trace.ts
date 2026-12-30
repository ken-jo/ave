/**
 * Event-loop delay per turn (core-split metrics M1 for main, M5 for the core process later).
 *
 * The desktop main process installs this only when the developer flag `AVE_PERF_TRACE=1` is set. With the flag off,
 * {@link installTurnEventLoopTrace} returns null before creating a histogram or subscribing to anything, so the
 * product path pays nothing. With the flag on, each turn resets a `monitorEventLoopDelay` histogram when the turn is
 * acquired and appends one JSON line with p50/p99/max when the turn settles.
 *
 * `scripts/perf/bench-main-blocking.ts` uses the same trace and summary, so the bench and the in-app dump agree on
 * how a sample becomes a number. Numbers from different runtimes are not comparable: Node and Bun fill the histogram
 * differently at idle.
 */
import { createSerialQueue } from "./serial-queue.js";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { monitorEventLoopDelay, type ELDHistogram } from "node:perf_hooks";

/** Sampling interval in milliseconds, fixed by design §7.1. */
export const EVENT_LOOP_TRACE_RESOLUTION_MS = 10;

/** The process the histogram ran in. */
export type EventLoopTraceProcess = "main" | "core";

export interface EventLoopDelaySummary {
  readonly process: EventLoopTraceProcess;
  readonly label: string;
  readonly runtime: string;
  readonly resolutionMs: number;
  readonly durationMs: number;
  readonly samples: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

type HistogramReading = Pick<ELDHistogram, "count" | "max" | "percentile">;

const NANOS_PER_MS = 1e6;

function roundMs(nanoseconds: number): number {
  return Math.round((nanoseconds / NANOS_PER_MS) * 1000) / 1000;
}

function runtimeName(): string {
  const versions = process.versions as NodeJS.ProcessVersions & { bun?: string; electron?: string };
  if (versions.bun) return `bun ${versions.bun}`;
  if (versions.electron) return `electron ${versions.electron} (node ${versions.node})`;
  return `node ${versions.node}`;
}

/** Convert a histogram reading to milliseconds. An empty histogram reports zeros and `samples: 0`, never a made-up delay. */
export function summarizeEventLoopDelay(
  histogram: HistogramReading,
  context: { process: EventLoopTraceProcess; label: string; durationMs: number },
): EventLoopDelaySummary {
  const samples = histogram.count;
  return {
    process: context.process,
    label: context.label,
    runtime: runtimeName(),
    resolutionMs: EVENT_LOOP_TRACE_RESOLUTION_MS,
    durationMs: Math.round(context.durationMs * 1000) / 1000,
    samples,
    p50Ms: samples === 0 ? 0 : roundMs(histogram.percentile(50)),
    p99Ms: samples === 0 ? 0 : roundMs(histogram.percentile(99)),
    maxMs: samples === 0 ? 0 : roundMs(histogram.max),
  };
}

export interface EventLoopTrace {
  /** Reset and start sampling. */
  start(): void;
  /** Stop sampling and summarize everything since {@link start}. Throws when the trace was not started. */
  finish(label: string): EventLoopDelaySummary;
}

export type EventLoopMonitorFactory = (options: { resolution: number }) => ELDHistogram;

export function createEventLoopTrace(
  traceProcess: EventLoopTraceProcess,
  monitor: EventLoopMonitorFactory = monitorEventLoopDelay,
  now: () => number = () => performance.now(),
): EventLoopTrace {
  const histogram = monitor({ resolution: EVENT_LOOP_TRACE_RESOLUTION_MS });
  let startedAt: number | null = null;
  return {
    start() {
      histogram.disable();
      histogram.reset();
      startedAt = now();
      histogram.enable();
    },
    finish(label) {
      if (startedAt === null) throw new Error("event-loop-trace: finish called before start");
      histogram.disable();
      const summary = summarizeEventLoopDelay(histogram, { process: traceProcess, label, durationMs: now() - startedAt });
      startedAt = null;
      return summary;
    },
  };
}

/** The two lifecycle hooks the trace needs from the conversation activity coordinator. */
export interface TurnLifecycleSource {
  onTurnAcquired(listener: () => void): () => void;
  onTurnSettled(listener: () => void): () => void;
}

export interface TurnEventLoopTraceOptions {
  /** True only when the developer flag is set; false returns null with no histogram and no subscription. */
  readonly enabled: boolean;
  readonly process: EventLoopTraceProcess;
  /** JSON Lines file; one summary per settled turn. */
  readonly outputFile: string;
  readonly activity: TurnLifecycleSource;
  readonly monitor?: EventLoopMonitorFactory;
  readonly write?: (file: string, line: string) => Promise<void>;
  readonly onWriteError?: (error: unknown) => void;
}

async function appendLine(file: string, line: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, line, "utf8");
}

/** Install per-turn tracing; returns the uninstall function, or null when disabled. */
export function installTurnEventLoopTrace(options: TurnEventLoopTraceOptions): (() => void) | null {
  if (!options.enabled) return null;
  const trace = createEventLoopTrace(options.process, options.monitor);
  const write = options.write ?? appendLine;
  let turn = 0;
  let active = false;
  const writes = createSerialQueue();
  const offAcquired = options.activity.onTurnAcquired(() => {
    active = true;
    trace.start();
  });
  const offSettled = options.activity.onTurnSettled(() => {
    if (!active) return;
    active = false;
    turn += 1;
    const summary = trace.finish(`turn-${turn}`);
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...summary })}\n`;
    // Asynchronous so the dump does not block the loop it measures; chained so lines land in turn order.
    void writes(async () => {
      try {
        await write(options.outputFile, line);
      } catch (error) {
        options.onWriteError?.(error);
      }
    });
  });
  return () => {
    offAcquired();
    offSettled();
  };
}
