import { hostExecutable } from "../main/host-resources.js";
import { join } from "node:path";
import { statSync } from "node:fs";
import { mainDir } from "../main/main-paths.js";
import { spawnManaged, forceKillManagedChildProcess } from "../main/managed-child-processes.js";
import { buildSafeChildEnv } from "./safe-env.js";
import {
  PREVIEW_DOCUMENT_LIMITS,
  isPreviewTableWindow,
  type PreviewTableWindow,
  previewDocumentFormatOf,
  type PreviewTableDocument,
} from "../shared/preview-document.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { isRecord } from "../shared/is-record.js";
import { TableDocumentError } from "./table-document-error.js";
import { DOCUMENT_PARSE_MESSAGES, DOCUMENT_PARSE_READY, isDocumentParseError, readDocumentResponse } from "./preview-document-protocol.js";
import { previewPageFormatOf, type PreviewAnyFormat, type PreviewDocumentFor, type PreviewPageDocument } from "../shared/preview-page-document.js";
import { readPageDocumentResponse } from "./preview-page-protocol.js";

let activeParses = 0;
/** Set while the only thing holding the slot is a child that has answered and is being stopped. */
let leaving: Promise<void> | undefined;
const requests = new Map<string, ParseRequest>();

interface ParseRequest {
  owner: string;
  controller: AbortController;
  finished: Promise<void>;
  finish: () => void;
  admitted: boolean;
  released: boolean;
  running: boolean;
  /** Settles once the last child is gone; absent while no child exists. */
  childGone?: Promise<void>;
}

interface ChildRun {
  document: Promise<PreviewTableDocument | PreviewPageDocument>;
  gone: Promise<void>;
}

export interface DocumentParseSlot {
  readonly signal: AbortSignal;
  parse<F extends PreviewAnyFormat>(bytes: Buffer, format: F, sheetIndex: number, window?: PreviewTableWindow): Promise<PreviewDocumentFor<F>>;
  release(): void;
}

function documentError(code: keyof typeof DOCUMENT_PARSE_MESSAGES): TableDocumentError {
  return new TableDocumentError(code, DOCUMENT_PARSE_MESSAGES[code]);
}

function finishRequest(request: ParseRequest): void {
  if (request.admitted) activeParses -= 1;
  if (leaving === request.finished) leaving = undefined;
  if (requests.get(request.owner) === request) requests.delete(request.owner);
  request.finish();
}

/** Admit before reading. A replacement waits for the old read and child to finish; any request waits for an answered child to leave. */
export async function acquireParseSlot(owner: string, controller = new AbortController()): Promise<DocumentParseSlot> {
  if (typeof owner !== "string" || owner.length === 0) throw documentError("read-failed");
  if (controller.signal.aborted) throw documentError("superseded");
  const previous = requests.get(owner);
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const request: ParseRequest = {
    owner, controller, finished, finish,
    admitted: false, released: false, running: false,
  };
  requests.set(owner, request);
  previous?.controller.abort(documentError("superseded"));
  const signal = request.controller.signal;
  try {
    if (previous) await raceWithAbort(previous.finished, signal);
    signal.throwIfAborted();
    while (activeParses >= PREVIEW_DOCUMENT_LIMITS.maxConcurrentParses) {
      if (!leaving) throw documentError("busy");
      await raceWithAbort(leaving, signal);
      signal.throwIfAborted();
    }
    request.admitted = true;
    activeParses += 1;
    return {
      signal,
      async parse<F extends PreviewAnyFormat>(bytes: Buffer, format: F, sheetIndex: number, window?: PreviewTableWindow) {
        if (request.released || request.running) throw documentError("read-failed");
        signal.throwIfAborted();
        if (!Buffer.isBuffer(bytes) || (previewDocumentFormatOf(`input.${format}`) ?? previewPageFormatOf(`input.${format}`)) !== format) throw documentError("read-failed");
        if (bytes.length > PREVIEW_DOCUMENT_LIMITS.maxFileBytes) throw documentError("too-large");
        if (!Number.isSafeInteger(sheetIndex) || sheetIndex < 0) throw documentError("invalid-index");
        if (window !== undefined && (!isPreviewTableWindow(window) || previewPageFormatOf(`input.${format}`))) throw documentError("invalid-index");
        request.running = true;
        try {
          if (request.childGone) await raceWithAbort(request.childGone, signal);
          signal.throwIfAborted();
          const run = runChild(bytes, format, sheetIndex, signal, window);
          request.childGone = run.gone.then(() => { request.childGone = undefined; });
          const document = await run.document;
          signal.throwIfAborted();
          return document as PreviewDocumentFor<F>;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof TableDocumentError) throw error;
          throw documentError("read-failed");
        } finally {
          request.running = false;
        }
      },
      release() {
        if (request.running || request.released) throw documentError("read-failed");
        request.released = true;
        if (!request.childGone) { finishRequest(request); return; }
        leaving = request.finished;
        void request.childGone.then(() => finishRequest(request));
      },
    };
  } catch (error) {
    request.released = true;
    // A stopped request leaves at once, but its successor still has to wait for the read before both.
    if (previous) void previous.finished.then(() => finishRequest(request));
    else finishRequest(request);
    throw error;
  }
}

/** Parse admitted bytes in a bounded and killable child; native memory is not capped. */
function runChild(bytes: Buffer, format: PreviewAnyFormat, sheetIndex: number, signal: AbortSignal, window?: PreviewTableWindow): ChildRun {
  // Resolve from the runtime asset root: this module may live in a split chunk.
  const entryPath = join(mainDir, "preview-document-child-main.js");
  if (!statSync(entryPath).isFile()) throw new TableDocumentError("read-failed", DOCUMENT_PARSE_MESSAGES["read-failed"]);
  const child = spawnManaged(hostExecutable(), [
    `--max-old-space-size=${PREVIEW_DOCUMENT_LIMITS.maxOldSpaceMb}`,
    "--disallow-code-generation-from-strings",
    entryPath,
    format, String(sheetIndex), String(bytes.length),
    ...(window ? [JSON.stringify(window)] : []),
  ], {
    env: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1", DISABLE_SYSTEM_FONTS_LOAD: "1" }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }, { label: "document-preview" });
  let left!: () => void;
  const gone = new Promise<void>((resolve) => { left = resolve; });
  const document = new Promise<PreviewTableDocument | PreviewPageDocument>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const readyMarker = Buffer.from(DOCUMENT_PARSE_READY);
    let readyBytes = 0;
    let ready = false;
    let parseTimer: ReturnType<typeof setTimeout> | undefined;
    let failure: TableDocumentError | undefined;
    let termination: void | Promise<void>;
    let answered = false;
    const stop = (code: "parse-limit" | "parse-timeout" | "read-failed" | "superseded"): void => {
      if (answered) return;
      failure ??= documentError(code);
      // The reason names the cause so an owner abort is distinguishable from a deadline.
      termination = forceKillManagedChildProcess(child, `document-preview-${code}`);
    };
    const handleAbort = (): void => stop("superseded");
    const startupTimer = setTimeout(() => stop("parse-timeout"), PREVIEW_DOCUMENT_LIMITS.startupTimeoutMs);
    signal.addEventListener("abort", handleAbort, { once: true });
    const settleTimers = (): void => {
      clearTimeout(startupTimer);
      clearTimeout(parseTimer);
      signal.removeEventListener("abort", handleAbort);
    };
    const deliver = (): void => {
      try {
        const response: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
        if (!isRecord(response)) throw new Error("Invalid document response.");
        if (response.ok === false && Object.keys(response).length === 2 && isDocumentParseError(response.error)) {
          reject(new TableDocumentError(response.error, DOCUMENT_PARSE_MESSAGES[response.error]));
          return;
        }
        if (response.ok !== true || Object.keys(response).length !== 2) throw new Error("Invalid document response.");
        const document = previewPageFormatOf(`input.${format}`)
          ? readPageDocumentResponse(response.document) : readDocumentResponse(response.document, window);
        if ("sheet" in document && !window && document.sheet.sourceRange !== undefined) throw new Error("Document window mismatch.");
        if (document.format !== format || ("sheet" in document ? document.sheet.index : document.page.index) !== sheetIndex) throw new Error("Document request mismatch.");
        resolve(document);
      } catch {
        reject(new TableDocumentError("read-failed", DOCUMENT_PARSE_MESSAGES["read-failed"]));
      }
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      if (failure || answered) return;
      if (!ready) {
        const count = Math.min(chunk.length, readyMarker.length - readyBytes);
        if (!chunk.subarray(0, count).equals(readyMarker.subarray(readyBytes, readyBytes + count))) {
          stop("read-failed");
          return;
        }
        readyBytes += count;
        chunk = chunk.subarray(count);
        if (readyBytes !== readyMarker.length) return;
        ready = true;
        clearTimeout(startupTimer);
        parseTimer = setTimeout(() => stop("parse-timeout"), PREVIEW_DOCUMENT_LIMITS.parseTimeoutMs);
        child.stdin!.end(bytes);
      }
      const end = chunk.indexOf(0x0a);
      if (end !== -1) chunk = chunk.subarray(0, end);
      total += chunk.length;
      if (total > PREVIEW_DOCUMENT_LIMITS.maxResponseBytes) { stop("parse-limit"); return; }
      if (chunk.length > 0) chunks.push(chunk);
      if (end === -1) return;
      // The answer is complete. The process can take seconds to exit on a busy computer, so nobody waits for that.
      answered = true;
      settleTimers();
      termination = forceKillManagedChildProcess(child, "document-preview-answered");
      deliver();
    });
    // Never retain fatal diagnostics: they can include source text or dump paths.
    child.stderr!.resume();
    child.once("error", () => {
      failure ??= new TableDocumentError("read-failed", DOCUMENT_PARSE_MESSAGES["read-failed"]);
      if (child.pid) stop("read-failed");
    });
    child.stdin!.on("error", () => stop("read-failed"));
    child.once("close", async (code, exitSignal) => {
      settleTimers();
      // The child is gone only once a Windows tree kill has finished with it.
      if (termination) await termination;
      left();
      if (answered) return;
      reject(failure ?? documentError(ready && (exitSignal || code !== 0) ? "parse-limit" : "read-failed"));
    });
    if (signal.aborted) handleAbort();
  });
  return { document, gone };
}
