/** Use the private feature namespace and atomic writer for both JSON and text; domain modules never hand-roll filesystem access. */
import { promises as fs } from "node:fs";
import { isUtf8 } from "node:buffer";
import { join, dirname } from "node:path";
import {
  fileStamp,
  writeJsonAtomic,
  openFeatureNamespace,
  preserveDamagedFile,
  writeFileAtomicAtPath,
  writeFileAtomicAtPathIf,
} from "../main/storage/feature-namespace.js";
import { PROPOSALS_FILE, type ProposalsFile } from "./board-file.js";

const workBoardNamespace = openFeatureNamespace("work-board", undefined, { role: "ordinary" });

export function workBoardStorageRoot(): string {
  return workBoardNamespace.dir;
}

export function workBoardProposalsPath(boardFile: string): string {
  return join(dirname(boardFile), PROPOSALS_FILE);
}

export async function writeWorkBoardProposals(boardFile: string, proposals: ProposalsFile, validate: (raw: unknown) => boolean): Promise<void> {
  await writeJsonAtomic(dirname(boardFile), PROPOSALS_FILE, proposals, { validate });
}

/** Text reads follow a successful existence check. Any failure at that point aborts the update. */
export interface WorkBoardStorage {
  readJson<T = unknown>(relPath: string): Promise<T | null>;
  writeJson<T>(relPath: string, value: T, indent?: number): Promise<void>;
  readText(relPath: string): Promise<string>;
  write(relPath: string, data: string): Promise<void>;
  exists(relPath: string): Promise<boolean>;
  readLog?(relPath: string): Promise<BoardLog>;
  mkdir(relPath: string): Promise<void>;
}

interface BoardLog {
  text: string;
  append(line: string): Promise<void>;
}

export type BoardLogStorage = Pick<WorkBoardStorage, "exists" | "readText" | "readLog" | "write">;

/** File storage retains the exact bytes for recovery. String-only stores have no backing file. */
export async function openBoardLog(storage: BoardLogStorage, path: string): Promise<BoardLog> {
  if (storage.readLog) return storage.readLog(path);
  const text = await storage.exists(path) ? await storage.readText(path) : "";
  return { text, append: line => storage.write(path, text + line) };
}

// Preserve every complete record, including unknown fields and the original line endings.
// A torn tail must not swallow the next record or require a different backup on every append.
function intactRecords(bytes: Buffer): string {
  const records: string[] = [];
  for (let from = 0; from < bytes.length;) {
    const newline = bytes.indexOf(10, from);
    const end = newline < 0 ? bytes.length : newline + 1;
    const row = bytes.subarray(from, end);
    from = end;
    if (!isUtf8(row)) continue;
    const text = row.toString();
    if (text.trim()) {
      try { JSON.parse(text); } catch { continue; }
    }
    records.push(text);
  }
  return records.join("");
}

/** Injected test roots must still use the same private atomic writer. */
export function createDirStorage(rootDir: string): WorkBoardStorage {
  const at = (relPath: string): string => join(rootDir, relPath);
  return {
    async readJson<T = unknown>(relPath: string): Promise<T | null> {
      try {
        return JSON.parse(await fs.readFile(at(relPath), "utf-8")) as T;
      } catch {
        return null;
      }
    },
    async writeJson<T>(relPath: string, value: T, indent = 2): Promise<void> {
      await writeFileAtomicAtPath(at(relPath), `${JSON.stringify(value, null, indent)}\n`);
    },
    async readText(relPath: string): Promise<string> {
      return fs.readFile(at(relPath), "utf-8");
    },
    async readLog(relPath) {
      const path = at(relPath);
      const version = fileStamp(path);
      const current = () => fileStamp(path) === version;
      const present = await this.exists(relPath);
      if (present !== (version !== undefined)) throw new Error("Work Board history changed before reading");
      const original = present ? await fs.readFile(path) : Buffer.alloc(0);
      if (!current()) throw new Error("Work Board history changed during read");
      const text = original.toString();
      return {
        text,
        async append(line) {
          const intact = intactRecords(original);
          if (intact !== text) await preserveDamagedFile(path, original, false, intact ? "boardPartial" : "boardEmpty");
          const separator = intact && !intact.endsWith("\n") ? "\n" : "";
          if (!await writeFileAtomicAtPathIf(path, intact + separator + line, current)) {
            throw new Error("Work Board history changed during append");
          }
        },
      };
    },
    async write(relPath: string, data: string): Promise<void> {
      await fs.mkdir(dirname(at(relPath)), { recursive: true, mode: 0o700 });
      await writeFileAtomicAtPath(at(relPath), data);
    },
    async exists(relPath: string): Promise<boolean> {
      try {
        await fs.access(at(relPath));
        return true;
      } catch (error) {
        // A dangling link is not permission to replace an existing directory entry.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && fileStamp(at(relPath)) === undefined) return false;
        throw error;
      }
    },
    async mkdir(relPath: string): Promise<void> {
      await fs.mkdir(at(relPath), { recursive: true, mode: 0o700 });
    },
  };
}
