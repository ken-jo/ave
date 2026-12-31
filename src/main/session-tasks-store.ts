// Public task positions are one-based; persist every mutation in the session sidecar. Completed items remain until explicit clear so reopened sessions retain their plan.
import { randomUUID } from "node:crypto";
import { SessionSidecar, type SessionSidecarPersistence } from "./session-sidecar.js";
import type { SessionTaskItem } from "../shared/session-tasks.js";

export type SessionTasksListener = (
  sessionId: string,
  items: SessionTaskItem[],
) => void;

// Where a session's task list lives when this process is not holding it.
export type SessionTasksPersistence = SessionSidecarPersistence<SessionTaskItem[]>;

// A 1-based position that names no task in the current list.
export class SessionTaskIndexError extends Error {
  constructor(index: number, count: number) {
    super(
      count === 0
        ? `task ${index} does not exist: the list is empty`
        : `task ${index} does not exist: the list has tasks 1..${count}`,
    );
    this.name = "SessionTaskIndexError";
  }
}

export interface SessionTaskEdit {
  text?: string;
  status?: "pending" | "in_progress";
}

export class SessionTasksStore {
  private readonly sidecar: SessionSidecar<SessionTaskItem[]>;

  constructor(private readonly persistence: SessionTasksPersistence) {
    this.sidecar = new SessionSidecar("session-tasks", persistence, copyTasks);
  }

  list(sessionId: string): SessionTaskItem[] {
    return copyTasks(this.sidecar.current(sessionId));
  }

  // Replace the whole list with these steps, all pending.
  create(sessionId: string, steps: string[]): Promise<SessionTaskItem[]> {
    return this.commit(sessionId, steps.map(newItem));
  }

  // Insert steps after task `after` (1-based). `0` inserts at the front; omitted appends at the end.
  add(sessionId: string, steps: string[], after?: number): Promise<SessionTaskItem[]> {
    const items = this.sidecar.current(sessionId);
    const at = after ?? items.length;
    if (!Number.isInteger(at) || at < 0 || at > items.length) {
      throw new SessionTaskIndexError(at, items.length);
    }
    const next = [...items];
    next.splice(at, 0, ...steps.map(newItem));
    return this.commit(sessionId, next);
  }

  edit(sessionId: string, index: number, patch: SessionTaskEdit): Promise<SessionTaskItem[]> {
    const items = this.sidecar.current(sessionId);
    const target = items[this.position(index, items)];
    const next = items.map((item) =>
      item === target
        ? {
            ...item,
            content: patch.text ?? item.content,
            status: patch.status ?? item.status,
          }
        : item,
    );
    return this.commit(sessionId, next);
  }

  delete(sessionId: string, index: number): Promise<SessionTaskItem[]> {
    const items = this.sidecar.current(sessionId);
    const at = this.position(index, items);
    return this.commit(sessionId, items.filter((_, i) => i !== at));
  }

  complete(sessionId: string, index: number): Promise<SessionTaskItem[]> {
    const items = this.sidecar.current(sessionId);
    const at = this.position(index, items);
    return this.commit(
      sessionId,
      items.map((item, i) => (i === at ? { ...item, status: "completed" as const } : item)),
    );
  }

  // Manual dismiss: drop the list (memory + sidecar) and emit an empty list.
  clear(sessionId: string): Promise<SessionTaskItem[]> {
    return this.commit(sessionId, []);
  }

  onChange(listener: SessionTasksListener): () => void {
    return this.sidecar.onChange(listener);
  }

  private position(index: number, items: SessionTaskItem[]): number {
    if (!Number.isInteger(index) || index < 1 || index > items.length) {
      throw new SessionTaskIndexError(index, items.length);
    }
    return index - 1;
  }

  private async commit(sessionId: string, next: SessionTaskItem[]): Promise<SessionTaskItem[]> {
    await this.persistence.save(sessionId, next);
    this.sidecar.publish(sessionId, next);
    return copyTasks(next);
  }
}

function copyTasks(items: SessionTaskItem[]): SessionTaskItem[] {
  return items.map((item) => ({ ...item }));
}

function newItem(content: string): SessionTaskItem {
  return { id: randomUUID(), content, status: "pending" };
}
