import { promises as fs, type Dirent } from "node:fs";
import { join } from "node:path";
import { aveHome, isInRefusedAveHome } from "../shared/ave-home.js";
import {
  sessionStorePath,
  SIDE_CHAT_SESSION_NAMESPACE,
  SUBAGENT_SESSION_NAMESPACE,
} from "../shared/session-store-path.js";
import { RUN_TRANSCRIPTS_DIRECTORY } from "../work-board/run-transcript.js";
import { workBoardStorageRoot } from "../work-board/storage.js";
import { openFeatureNamespace } from "./storage/feature-namespace.js";

const sideChat = openFeatureNamespace(SIDE_CHAT_SESSION_NAMESPACE, undefined, { role: "ordinary" });
const subagent = openFeatureNamespace(SUBAGENT_SESSION_NAMESPACE, undefined, { role: "ordinary" });

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    if ((await fs.lstat(path)).isDirectory()) return true;
    throw new Error("Expected a conversation directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function hasMatchingEntry(path: string, matches: (entry: Dirent) => boolean | Promise<boolean>): Promise<boolean> {
  if (!(await isPlainDirectory(path))) return false;
  for await (const entry of await fs.opendir(path)) {
    if (await matches(entry)) return true;
  }
  return false;
}

function isTranscript(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith(".jsonl");
}

/** The primary repository holds main and routine chats. The subagent repository also holds work-board conversations. */
export async function hasPriorUsage(): Promise<boolean> {
  const home = aveHome();
  if (isInRefusedAveHome(home)) throw new Error("Conversation storage unavailable");
  if (await hasMatchingEntry(sessionStorePath(home), isTranscript)) return true;
  for (const namespace of [sideChat.dir, subagent.dir]) {
    if (await isPlainDirectory(namespace) && await hasMatchingEntry(sessionStorePath(namespace), isTranscript)) return true;
  }

  // Work Board also keeps a separate run transcript under each item's directory.
  const board = workBoardStorageRoot();
  if (!(await isPlainDirectory(board))) return false;
  const runs = join(board, RUN_TRANSCRIPTS_DIRECTORY);
  return hasMatchingEntry(runs, (entry) => entry.isDirectory() && hasMatchingEntry(join(runs, entry.name), isTranscript));
}
