import { existsSync, readFileSync } from "node:fs";
import { isCommittedAtomicWriteError, writeUtf8FileAtomicWithRetry } from "../lib/atomic-file.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
import { join, resolve } from "node:path";
import { createLogger } from "../lib/logger.js";
import { aveHome } from "../shared/ave-home.js";
const log = createLogger("starred-store");

export interface StarredMessage {
  id: string;
  sessionId: string;
  /** Message index is zero-based at star time. */
  messageIndex: number;
  role: string;
  /** Store a text snapshot independent of later session edits. */
  text: string;
  starredAt: string;
}

export interface StarredStoreOptions {
  filePath?: string;
}

const FEATURE_ID = "sessions";
const FILE_NAME = "starred.json";

/** Store stars beside sessions so clearing sessions also removes their indexes; session enumeration excludes starred.json. */
export class StarredStore {
  private readonly filePath: string;
  private cache: StarredMessage[] = [];
  private readonly enqueue = createSerialQueue();

  constructor(options?: StarredStoreOptions) {
    const defaultPath = resolve(join(aveHome(), FEATURE_ID, FILE_NAME));
    this.filePath = resolve(options?.filePath ?? defaultPath);

    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) {
        this.cache = [];
        return;
      }
      const raw = readFileSync(this.filePath, "utf-8").trim();
      if (!raw) {
        this.cache = [];
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const valid: StarredMessage[] = [];
        for (const item of parsed) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as StarredMessage).id === "string" &&
            typeof (item as StarredMessage).sessionId === "string" &&
            typeof (item as StarredMessage).messageIndex === "number" &&
            typeof (item as StarredMessage).role === "string" &&
            typeof (item as StarredMessage).text === "string" &&
            typeof (item as StarredMessage).starredAt === "string"
          ) {
            valid.push(item as StarredMessage);
          } else {
            log.warn({ item }, "skipping invalid entry");
          }
        }
        this.cache = valid;
      } else {
        this.cache = [];
      }
    } catch {
      this.cache = [];
    }
  }

  private async persist(next: StarredMessage[]): Promise<void> {
    try {
      await writeUtf8FileAtomicWithRetry(this.filePath, JSON.stringify(next, null, 2));
    } catch (error) {
      if (isCommittedAtomicWriteError(error)) this.cache = next;
      throw error;
    }
    this.cache = next;
  }

  list(): StarredMessage[] {
    return [...this.cache].sort((a, b) => b.starredAt.localeCompare(a.starredAt));
  }

  listBySession(sessionId: string): StarredMessage[] {
    return this.cache.filter((m) => m.sessionId === sessionId);
  }

  add(entry: Omit<StarredMessage, "id" | "starredAt"> & { id?: string; starredAt?: string }): Promise<StarredMessage> {
    const record: StarredMessage = {
      id: entry.id ?? crypto.randomUUID(),
      sessionId: entry.sessionId,
      messageIndex: entry.messageIndex,
      role: entry.role,
      text: entry.text,
      starredAt: entry.starredAt ?? new Date().toISOString(),
    };
    return this.enqueue(async () => {
      const existing = this.cache.find(
        (m) => m.sessionId === record.sessionId && m.messageIndex === record.messageIndex,
      );
      if (existing) return existing;
      await this.persist([...this.cache, record]);
      return record;
    });
  }

  private removeMatching(matches: (record: StarredMessage) => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      const next = this.cache.filter((record) => !matches(record));
      if (next.length === this.cache.length) return false;
      await this.persist(next);
      return true;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.removeMatching((m) => m.id === id);
  }

  removeBySessionAndIndex(sessionId: string, messageIndex: number): Promise<boolean> {
    return this.removeMatching((m) => m.sessionId === sessionId && m.messageIndex === messageIndex);
  }

  clear(): Promise<void> {
    return this.enqueue(() => this.persist([]));
  }
}
