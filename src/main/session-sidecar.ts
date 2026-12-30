import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";

const log = createLogger("ave");

type Listener<T> = (sessionId: string, value: T) => void;

export interface SessionSidecarPersistence<T> {
  load(sessionId: string): T;
  save(sessionId: string, value: T): Promise<void>;
}

/** Cache the last persisted session value. Each listener receives its own snapshot. */
export class SessionSidecar<T> {
  private readonly sessions = new Map<string, T>();
  private readonly listeners = new Set<Listener<T>>();

  constructor(
    private readonly name: string,
    private readonly persistence: SessionSidecarPersistence<T>,
    private readonly copy: (value: T) => T,
  ) {}

  current(sessionId: string): T {
    const held = this.sessions.get(sessionId);
    if (held !== undefined) return held;
    const loaded = this.persistence.load(sessionId);
    this.sessions.set(sessionId, loaded);
    return loaded;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  onChange(listener: Listener<T>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called only after the session write succeeds. */
  publish(sessionId: string, next: T): void {
    this.sessions.set(sessionId, next);
    for (const listener of this.listeners) {
      try {
        listener(sessionId, this.copy(next));
      } catch (err) {
        log.warn("%s listener threw: %s", this.name, errorMessage(err));
      }
    }
  }
}
