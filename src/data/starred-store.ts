import { isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
import { join, resolve } from "node:path";
import { prepareJsonWrite, writeAuthorityFileAtomicAtPathIf } from "../main/storage/feature-namespace.js";
import { aveHome } from "../shared/ave-home.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { isRecord } from "../shared/is-record.js";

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

function isStar(item: unknown): item is StarredMessage {
  return isRecord(item)
    && typeof item.id === "string"
    && typeof item.sessionId === "string"
    && typeof item.messageIndex === "number"
    && typeof item.role === "string"
    && typeof item.text === "string"
    && typeof item.starredAt === "string";
}

/** Store stars beside sessions so clearing sessions also removes their indexes; session enumeration excludes starred.json. */
export class StarredStore {
  private readonly filePath: string;
  private cache?: StarredMessage[];
  private readonly enqueue = createSerialQueue();

  constructor(options?: StarredStoreOptions) {
    const defaultPath = resolve(join(aveHome(), FEATURE_ID, FILE_NAME));
    this.filePath = resolve(options?.filePath ?? defaultPath);
  }

  // Keep boot independent of the file. A failed first read must be retryable on this instance.
  private load(): StarredMessage[] {
    if (this.cache) return this.cache;
    const input = readAveHomeInputSync(this.filePath, { requireRegularFile: true });
    if (input.status === "untrusted") throw new Error("Stored data is not trusted");
    if (input.status === "absent") return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input.bytes));
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      return [];
    }
    this.cache = Array.isArray(parsed) ? parsed.filter(isStar) : [];
    return this.cache;
  }

  // Derive each mutation from the same bytes checked for damage and guarded at rename.
  private async prepare() {
    let entries: StarredMessage[] = [];
    const current = await prepareJsonWrite(this.filePath, {
      savedNotice: "stars",
      validate: (raw) => {
        if (!Array.isArray(raw)) return false;
        entries = raw.filter(isStar);
        return entries.length === raw.length;
      },
    });
    this.cache = entries;
    return { entries, current };
  }

  private async persist(next: StarredMessage[], current: () => boolean): Promise<void> {
    try {
      if (!await writeAuthorityFileAtomicAtPathIf(this.filePath, JSON.stringify(next, null, 2), current)) {
        throw new Error("Starred messages changed before commit");
      }
    } catch (error) {
      if (isCommittedAtomicWriteError(error)) this.cache = next;
      throw error;
    }
    this.cache = next;
  }

  list(): StarredMessage[] {
    return [...this.load()].sort((a, b) => b.starredAt.localeCompare(a.starredAt));
  }

  listBySession(sessionId: string): StarredMessage[] {
    return this.load().filter((m) => m.sessionId === sessionId);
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
      const { entries, current } = await this.prepare();
      const existing = entries.find(
        (m) => m.sessionId === record.sessionId && m.messageIndex === record.messageIndex,
      );
      if (existing) return existing;
      await this.persist([...entries, record], current);
      return record;
    });
  }

  private removeMatching(matches: (record: StarredMessage) => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      const { entries, current } = await this.prepare();
      const next = entries.filter((record) => !matches(record));
      if (next.length === entries.length) return false;
      await this.persist(next, current);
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
    return this.enqueue(async () => this.persist([], (await this.prepare()).current));
  }
}
