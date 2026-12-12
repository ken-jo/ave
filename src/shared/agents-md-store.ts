import { lstatSync, type BigIntStats } from "node:fs";
import type { AgentsMdEditorDocument, AgentsMdRefreshStatus } from "./agents-md-contract.js";
import { computeLineChanges, MAX_LINE_DIFF_LINES, splitLinesKeepingEnds } from "./line-diff.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isCommittedAtomicStageCleanupError, isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { FileLockReleaseError } from "../lib/with-file-lock.js";
import { createAveHomeAuthorityFileIf, replaceAveHomeAuthorityFileIf, withAveHomeAuthorityLock } from "./ave-home-authority.js";
import { AVE_HOME_INPUT_MAX_BYTES, AveHomeInputSizeLimitError, isPendingAgentsMdEdit, readAveHomeInputSync } from "./ave-home-trust.js";

type AgentsMdWriteResult = "written" | Extract<AgentsMdRefreshStatus, "changed" | "read-only" | "blocked" | "durability-warning" | "cleanup-warning" | "too-large">;

export interface AgentsMdSnapshot {
  entry: BigIntStats | undefined;
  bytes: Buffer;
  text: string;
}

function identity(entry: BigIntStats | undefined): string {
  return entry ? [entry.dev, entry.ino, entry.birthtimeNs].join(":") : "absent";
}

function isReadOnly(entry: BigIntStats | undefined): boolean {
  return entry !== undefined && (entry.mode & 0o222n) === 0n;
}

export function readAgentsMdSnapshot(path: string, approvedHash?: string): AgentsMdSnapshot | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1n)) return null;
  if (entry && entry.size > BigInt(AVE_HOME_INPUT_MAX_BYTES)) throw new AveHomeInputSizeLimitError("AGENTS.md exceeds the size limit");
  const read = readAveHomeInputSync(path, { requireRegularFile: true });
  if (read.status === "untrusted" && (approvedHash === undefined || !isPendingAgentsMdEdit(read))) return null;
  const bytes = read.status === "absent" ? Buffer.alloc(0) : read.bytes;
  if (approvedHash !== undefined && sha256Hex(bytes) !== approvedHash) return null;
  if ((entry?.size ?? 0n) !== BigInt(bytes.length)) return null;
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (after && (!after.isFile() || after.nlink !== 1n)) return null;
  if (identity(after) !== identity(entry) || after?.ctimeNs !== entry?.ctimeNs) return null;
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) return null;
  return { entry: after, bytes, text };
}

export function agentsMdEditorDocument(snapshot: AgentsMdSnapshot): AgentsMdEditorDocument {
  return {
    text: snapshot.text,
    baseline: sha256Hex(`${identity(snapshot.entry)}:${sha256Hex(snapshot.bytes)}`),
  };
}

export async function writeAgentsMdSnapshot(path: string, snapshot: AgentsMdSnapshot, next: string): Promise<AgentsMdWriteResult> {
  if (Buffer.byteLength(next, "utf8") > AVE_HOME_INPUT_MAX_BYTES) return "too-large";
  if (isReadOnly(snapshot.entry)) return "read-only";
  try {
    return await withAveHomeAuthorityLock(path, async () => publishAgentsMdSnapshot(path, snapshot, next), { createTarget: false });
  } catch (error) {
    if (error instanceof FileLockReleaseError) {
      return error.result === "written" ? "durability-warning" : error.result;
    }
    return "blocked";
  }
}

/** Caller holds the authority lock. Check the captured document again after staging. */
export function publishAgentsMdSnapshot(path: string, snapshot: AgentsMdSnapshot, next: string, approvedHash?: string): AgentsMdWriteResult {
  if (Buffer.byteLength(next, "utf8") > AVE_HOME_INPUT_MAX_BYTES) return "too-large";
  if (isReadOnly(snapshot.entry)) return "read-only";
  let refusal: "changed" | "read-only" = "changed";
  const precondition = () => {
    const current = readAgentsMdSnapshot(path, approvedHash);
    if (current === null || identity(current.entry) !== identity(snapshot.entry) || !current.bytes.equals(snapshot.bytes)) return false;
    if (!isReadOnly(current.entry)) return true;
    refusal = "read-only";
    return false;
  };
  try {
    if (!precondition()) return refusal;
    const publish = snapshot.entry ? replaceAveHomeAuthorityFileIf : createAveHomeAuthorityFileIf;
    return publish(path, next, precondition) ? "written" : refusal;
  } catch (error) {
    if (isCommittedAtomicStageCleanupError(error)) return "cleanup-warning";
    if (isCommittedAtomicWriteError(error)) return "durability-warning";
    return "blocked";
  }
}

function normalizeTextareaNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function restoreAgentsMdLineEndings(previous: string, draft: string): string | null {
  const bom = previous.startsWith("\ufeff") ? "\ufeff" : "";
  const oldText = previous.slice(bom.length);
  const normalized = normalizeTextareaNewlines(draft.replace(/^\ufeff/, ""));
  if (normalizeTextareaNewlines(oldText) === normalized) return previous;

  const newline = /\r\n|\n|\r/.exec(oldText)?.[0] ?? "\n";
  const originalLines = splitLinesKeepingEnds(oldText);
  const oldLines = originalLines.map(normalizeTextareaNewlines);
  const newLines = splitLinesKeepingEnds(normalized);
  if (originalLines.every((line, index) => line === oldLines[index]?.replace(/\n$/, newline))) {
    return bom + normalized.replaceAll("\n", newline);
  }
  if (oldLines.length > MAX_LINE_DIFF_LINES || newLines.length > MAX_LINE_DIFF_LINES) return null;

  const parts = [bom];
  let cursor = 0;
  for (const change of computeLineChanges(oldLines, newLines)) {
    parts.push(
      originalLines.slice(cursor, change.oldStart).join(""),
      newLines.slice(change.newStart, change.newStart + change.newCount).join("").replaceAll("\n", newline),
    );
    cursor = change.oldStart + change.oldCount;
  }
  parts.push(originalLines.slice(cursor).join(""));
  return parts.join("");
}
