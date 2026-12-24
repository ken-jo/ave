import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { PluginUpdateHeldError } from "../plugin-update-held-error.js";

interface StoppableWorker {
  stop(): void;
  onExit(listener: () => void): void;
}

/** The workers of one extension incarnation, so that an update can end them before the installed folder moves. */
export class PluginWorkerStarts {
  private readonly running = new Map<StoppableWorker, Promise<void>>();
  private readonly starting = new Set<Promise<unknown>>();
  /** The ends of the workers that an update stopped. */
  private readonly stopped = new Set<Promise<void>>();
  private held: Promise<void> | undefined;

  get idle(): boolean {
    return this.running.size === 0 && this.starting.size === 0;
  }

  get stoppedAny(): boolean {
    return this.stopped.size > 0;
  }

  /** Settles once every stopped worker has ended and every start under way is through. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.stopped, ...this.starting]);
  }

  async run<T extends StoppableWorker>(start: () => Promise<T>): Promise<T> {
    while (this.held) await this.held;
    const started = start().then((worker) => {
      let confirmEnd!: () => void;
      this.running.set(worker, new Promise<void>((resolve) => { confirmEnd = resolve; }));
      worker.onExit(() => {
        this.running.delete(worker);
        confirmEnd();
      });
      return worker;
    });
    this.starting.add(started);
    try {
      return await started;
    } finally {
      this.starting.delete(started);
    }
  }

  /** New starts wait until release, which lets them go on or, with a refusal, ends them. */
  hold(): (refusal?: Error) => void {
    let release!: (refusal?: Error) => void;
    const held = new Promise<void>((resolve, reject) => {
      release = (refusal) => {
        this.held = undefined;
        if (refusal) reject(refusal);
        else resolve();
      };
    });
    held.catch(() => undefined);
    this.held = held;
    return release;
  }

  /** Stop every worker, also one whose start is not finished, and wait once for their confirmed end. After the limit nothing more is stopped. */
  async end(timeoutMs: number): Promise<void> {
    let over = false;
    const stopRunning = () => {
      for (const [worker, ended] of this.running) {
        this.stopped.add(ended);
        worker.stop();
      }
    };
    stopRunning();
    try {
      await raceWithTimeout((async () => {
        await Promise.allSettled(this.starting);
        if (over) return;
        stopRunning();
        await Promise.all(this.running.values());
      })(), timeoutMs, () => new PluginUpdateHeldError("worker", undefined, this.stoppedAny));
    } finally {
      over = true;
    }
  }
}
