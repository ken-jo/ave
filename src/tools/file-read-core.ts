// Text previews and native agent reads share line windows; each caller retains its existing read policy.
import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, resolve as pathResolve } from "node:path";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

import { expandLeadingTilde } from "../shared/home-tilde.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { isLexicallyWithinSandbox, physicalReadTarget, pinSandboxLookups, validateSandboxPath } from "../sandbox/path-validator.js";
import { windowsObligationsApply } from "../permissions/admitted-obligation.js";
import {
  createAveRuntimeAreaMatcher,
  canonicalizePathForMatch,
  createSensitivePathMatcher,
  foldCanonicalPathSeparators,
  isSensitivePath,
  isConfiguredSessionReadPath,
  type KeyMaterialAudience,
} from "../permissions/sensitive-paths.js";

// Text preview and read_file share this size cap; it is defined in shared/ so the renderer reads the same number.
export { MAX_TEXT_FILE_BYTES } from "../shared/text-file-limits.js";
const BINARY_SAMPLE_BYTES = 8_192;
const HANDLE_CHUNK_BYTES = 64 * 1024;

/**
 * An open handle's bytes from `start`, up to and including offset `end`. They are read by position, because a stream
 * over a handle closes it when the stream ends, and the caller keeps the handle open past this read.
 */
export async function* handleChunks(handle: FileHandle, end = Number.POSITIVE_INFINITY, start = 0): AsyncGenerator<Buffer> {
  for (let position = start; position <= end;) {
    const buffer = Buffer.allocUnsafe(Math.min(HANDLE_CHUNK_BYTES, end - position + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function* handleText(handle: FileHandle, onChunk?: (chunk: Buffer) => void): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  for await (const chunk of handleChunks(handle)) {
    onChunk?.(chunk);
    const text = decoder.write(chunk);
    if (text.length > 0) yield text;
  }
  const rest = decoder.end();
  if (rest.length > 0) yield rest;
}

// Reject glob patterns before filesystem access; they are tool arguments, not concrete file paths.
export function isGlobPattern(value: string): boolean {
  return /[*?[\]{}]/.test(value) || value.includes("**");
}

type AssertReadableFailure = "not-a-file" | "sensitive-path" | "path-not-allowed";

export type AssertReadableResult =
  | { ok: true; resolved: string }
  | { ok: false; error: AssertReadableFailure };

// Direct preview and document reads have no agent approval receipt.
// Keep their sensitive-path denial separate from pipeline-authorized native tool reads.
// Check globs, then sensitive paths, then symlink-safe directory scope.
// Sensitive denial must precede allowed-root checks so grants cannot expose private descendants.
export function assertReadableFilePath(
  inputPath: string,
  cwd: string,
  extraAllowed: readonly string[],
  audience: KeyMaterialAudience = "agent",
): AssertReadableResult {
  if (isGlobPattern(inputPath)) return { ok: false, error: "not-a-file" };
  return withLocalityDecision(() => assertReadableInDecision(inputPath, cwd, extraAllowed, audience));
}

/** `assertReadableFilePath` for each of `paths` in one decision, with one resolution of the policy anchors and one lookup launch. */
export function assertReadableFilePaths(paths: readonly string[], cwd: string, extraAllowed: readonly string[]): AssertReadableResult[] {
  return withLocalityDecision(() => {
    const sensitiveOf = createSensitivePathMatcher("read", undefined, canonicalizePathForMatch);
    const files = paths.filter(path => !isGlobPattern(path));
    if (files.length > 0) pinSandboxLookups([...files, cwd, ...extraAllowed]);
    return paths.map(path => isGlobPattern(path) ? { ok: false, error: "not-a-file" }
      : assertReadableInDecision(path, cwd, extraAllowed, "agent", sensitiveOf));
  });
}

/** The runtime floor covering either spelling of one read, with the floor resolved once for both. */
function runtimeAreaOf(lexical: string, resolved: string): string | null {
  const runtimeArea = createAveRuntimeAreaMatcher();
  return runtimeArea(lexical) ?? runtimeArea(resolved);
}

function assertReadableInDecision(
  inputPath: string,
  cwd: string,
  extraAllowed: readonly string[],
  audience: KeyMaterialAudience,
  sensitiveOf = (path: string): string | null => isSensitivePath(path, "read", audience),
): AssertReadableResult {
  const expanded = expandLeadingTilde(inputPath);
  const lexical = isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(cwd, expanded);
  if (windowsObligationsApply()) {
    const lexicalSensitivity = createSensitivePathMatcher("read", undefined, foldCanonicalPathSeparators, { includeKeyMaterial: false });
    // The name-only matcher has no session read exception; a session path's nested rows are judged by the full check below.
    const sessionRead = isConfiguredSessionReadPath(foldCanonicalPathSeparators(lexical));
    if (!sessionRead && lexicalSensitivity(lexical)) return { ok: false, error: "sensitive-path" };
    if (!isLexicallyWithinSandbox(lexical, cwd, extraAllowed) && !sessionRead) {
      return { ok: false, error: "path-not-allowed" };
    }
    pinSandboxLookups([lexical, cwd, ...extraAllowed]);
  }
  // Guard and read the same canonical target so symlink swaps cannot redirect access to sensitive or outside files.
  // Preserve lexical missing paths for clean downstream stat errors. Only a route proven local, or one inside an
  // authorized share root, is resolved; any other spelling is judged as written.
  const resolved = physicalReadTarget(lexical, cwd, extraAllowed);
  if (resolved === undefined) return { ok: false, error: "path-not-allowed" };
  const canonical = canonicalizePathForMatch(resolved);
  // Every Ave process's runtime root is Ave's own state: a preview, workspace or document read opens nothing there.
  const sensitive = sensitiveOf(lexical) ?? sensitiveOf(resolved) ?? runtimeAreaOf(lexical, resolved);
  if (sensitive) return { ok: false, error: "sensitive-path" };
  if (isConfiguredSessionReadPath(canonical)) return { ok: true, resolved };
  const check = validateSandboxPath(resolved, cwd, [...extraAllowed]);
  if (!check.allowed) return { ok: false, error: "path-not-allowed" };
  return { ok: true, resolved };
}

/** A path is opened for the sample; an open handle is read from its start and left open for the caller. */
export async function isBinaryFile(source: string | FileHandle): Promise<boolean> {
  const chunks: Buffer[] = [];
  if (typeof source !== "string") {
    for await (const chunk of handleChunks(source, BINARY_SAMPLE_BYTES - 1)) chunks.push(chunk);
    return Buffer.concat(chunks).includes(0);
  }
  const stream = createReadStream(source, { start: 0, end: BINARY_SAMPLE_BYTES - 1 });
  try {
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  } finally {
    stream.destroy();
    await finished(stream, { cleanup: true }).catch(() => undefined);
  }
  return Buffer.concat(chunks).includes(0);
}

// Window content preserves source separators except the last; lines omit separators and truncated reports a remaining tail.
// An open handle is read from its start and left open for the caller. Its observer sees complete byte chunks,
// including any read-ahead past the window and partial UTF-8 sequences buffered by the decoder.
export async function readTextFileWindow(
  source: string | FileHandle,
  offset: number,
  limit: number,
  onHandleChunk?: (chunk: Buffer) => void,
): Promise<{ lines: string[]; content: string; truncated: boolean }> {
  const stream = typeof source === "string" ? createReadStream(source, { encoding: "utf8" }) : undefined;
  const input: AsyncIterable<string> = stream ?? handleText(source as FileHandle, onHandleChunk);
  const lines: string[] = [];
  const contentParts: string[] = [];
  let lineParts: string[] = [];
  let lineNo = 0;
  let previousSeparator = "";
  let pendingCR = false;
  let lineOpen = false;
  let truncated = false;

  const append = (fragment: string): void => {
    if (fragment.length === 0) return;
    lineOpen = true;
    if (lineNo >= offset && lines.length < limit) lineParts.push(fragment);
  };

  const finishLine = (separator: string): boolean => {
    if (lineNo >= offset) {
      if (lines.length >= limit) {
        truncated = true;
        return false;
      }
      const line = lineParts.join("");
      if (lines.length > 0) contentParts.push(previousSeparator);
      lines.push(line);
      contentParts.push(line);
    }
    lineParts = [];
    lineOpen = false;
    lineNo += 1;
    previousSeparator = separator;
    return true;
  };

  try {
    read: for await (const chunk of input) {
      if (chunk.length === 0) continue;
      let start = 0;
      // A CR at a chunk boundary may be the first half of a CRLF separator.
      if (pendingCR) {
        pendingCR = false;
        const hasLF = chunk.startsWith("\n");
        if (!finishLine(hasLF ? "\r\n" : "\r")) break;
        if (hasLF) start = 1;
      }

      const separators = /\r\n|\r|\n/g;
      separators.lastIndex = start;
      let match: RegExpExecArray | null;
      while ((match = separators.exec(chunk)) !== null) {
        append(chunk.slice(start, match.index));
        start = separators.lastIndex;
        if (match[0] === "\r" && start === chunk.length) {
          pendingCR = true;
          break;
        }
        if (!finishLine(match[0])) break read;
      }
      append(chunk.slice(start));
    }
    if (!truncated) {
      if (pendingCR) finishLine("\r");
      else if (lineOpen) finishLine("");
    }
  } finally {
    if (stream) {
      stream.destroy();
      await finished(stream, { cleanup: true }).catch(() => undefined);
    }
  }
  return { lines, content: contentParts.join(""), truncated };
}
