import { stagePosixText } from "./posix-staged-write.js";
import { onDemandBuiltins } from "./on-demand-builtins.js";
import { createWindowsDriveOperation } from "../shared/windows-boot-path-facts.js";
import { markHostRefusal } from "./host-refusal.js";
import { dispatchFileListing, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { noteOwnedWrite, terminalFileEvidence, writtenFileIdentity, type WrittenFileIdentity } from "../main/terminal/changed-file-evidence.js";
import { heldFileOperations, HeldDirectoryRefusedError, HeldFileHelperUnavailableError, type HeldDirectory } from "../main/browser/browser-download-files.js";
import { getHostResources } from "../main/host-resources.js";
import { prepareBirthTimeProbe, reportedBirthTimeNs } from "../lib/file-identity.js";
import { checkpointFileMutation, markCodeCheckpointUnavailable, type RecordCheckpointEffect } from "../memory/code-checkpoints.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants, type Dirent, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve as pathResolve,
  sep,
} from "node:path";
import { z } from "zod";
import { t } from "../i18n/index.js";

import type { PathEffect } from "../permissions/allowed-directories.js";
import { isPathAllowed } from "../permissions/allowed-directories.js";
import { canonicalizePathForMatch, caseFoldForMatch, judgedPathNamesOpenedFile } from "../permissions/sensitive-paths.js";
import { fileTargetSealFailureKey, openSealedReadTarget, TargetIdentityChangedError, type TargetSeal } from "../permissions/target-seal.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { registeredUnattendedStageOf } from "../permissions/unattended-lane-registry.js";
import { resolvePhysicalFilesystemPath } from "../shared/shell-filesystem-path.js";
import { displayHostPath } from "../shared/display-safe-text.js";
import type { ApprovalMemoryScope } from "../shared/permissions-events.js";
import { consumeExecutionGrantForBuiltinToolInvocation } from "../permissions/execution-router.js";
import {
  MAX_TEXT_FILE_BYTES,
  isBinaryFile,
  isGlobPattern,
} from "./file-read-core.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { PATCH_ENVELOPE_PATH_FIELD_SUFFIX } from "../shared/dotted-field-value.js";
import { globToRegExp } from "../lib/glob-matcher.js";
import { writeDiffSidecar } from "./write-diff-cache.js";
import { createLogger } from "../lib/logger.js";
import {
  admissionDeniedFilePattern,
  createFilePathPolicy,
  createStageWorkspacesSkip,
  ensureFileAccess,
  sensitiveFilePattern,
} from "./file-access-policy.js";
import {
  GREP_FILES_DESCRIPTION,
  GrepFilesInputSchema,
  grepOptionsUnsupportedByBroker,
  searchWithRipgrep,
} from "./grep-search.js";
import { copyPath, runOwnedTransfer } from "./guarded-file-transfer.js";
import { consumeTarArchive } from "./archive-entry-reader.js";
import type { ArchiveFormat, TransferResult } from "./file-transfer-types.js";
import {
  ZodTool,
  type Tool,
  type ToolCategory,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "./base.js";
import { sleep } from "../shared/abortable-deadline.js";
import {
  TOOL_TIMEOUT_POLICY,
  resolveWorkloadBrokerExecutorCeilingMs,
} from "../shared/tool-timeout-policy.js";
import { prepareImageBytes, prepareImageFile } from "./image-preparation.js";
import {
  IMAGE_PREPARATION_POLICY,
  ImagePreparationOptionsSchema,
} from "../shared/image-preparation-policy.js";
import { errorMessage } from "../shared/error-message.js";
import { CODE_CHECKPOINT_POLICY } from "../shared/code-rewind.js";
import { ReadDocumentInputSchema, OpenDocumentInputSchema, SHEET_CELL_LIMIT_MESSAGE, type ReadDocumentInput } from "./document-tool-input.js";
import { requestDocumentPanel } from "./document-panel-access.js";
import { readImageInput } from "./image-preparation-input.js";
import { sniffComposerImageFormat } from "../shared/composer-image-input.js";
import { imageInputRecoveryMessage } from "../shared/model-capability-settings.js";
import { translate } from "../i18n/translate.js";
import { documentToolFailure, formatDocumentToolOutput } from "./document-tool-output.js";
import { PREVIEW_DOCUMENT_LIMITS, previewDocumentFormatOf } from "../shared/preview-document.js";
import { previewPageFormatOf } from "../shared/preview-page-document.js";
import { acquireParseSlot } from "./preview-document-process.js";
import { readJudgedDocumentInput } from "./preview-document-input.js";
import { TableDocumentError } from "./table-document-error.js";
import { DOCUMENT_PARSE_MESSAGES } from "./preview-document-protocol.js";
import { RENAME_FILE_LOCK_CODES } from "../lib/file-lock-codes.js";
import { transientFsLockDelayMs } from "../lib/transient-fs-lock-retry.js";
import { openWindowsStagedWrite } from "./windows-staged-write.js";
import { computeLineChanges, splitLinesKeepingEnds } from "../shared/line-diff.js";
import { maskSensitiveData } from "../audit/dlp-filter.js";
import { MIN_TOOL_RESULT_TOKENS, toolOutputTokenBudget } from "../shared/tool-result-trim.js";
import { budgetTokens } from "../shared/token-estimate.js";
import {
  applyPatchChunks,
  parsePatchEnvelope,
  patchOperationPaths,
  type PatchFileOperation,
} from "../shared/patch-envelope.js";
import {
  fileReadKey,
  forgetFileRead,
  hashAndCountLines,
  readAndHashFileWindow,
  lookupFileRead,
  lookupShownRead,
  recordFileRead,
  recordReadPointer,
  recordShownRead,
  sha256Hex,
  unchangedReadPointer,
  workloadFileReadKey,
  type ShownReadRecord,
} from "./file-read-state.js";
import { toolResultReaderFrom, type ToolResultChunkReader } from "./tool-result-chunk.js";
import { toolResultContentReachesWire } from "../engine/wire-serialize.js";
import type {
  BrokeredWorkloadCapability,
  WorkloadToolCorrelationAuthority,
} from "../workload/runtime.js";
import { WorkloadFileGlobOutputSchema, WorkloadFileListOutputSchema } from "../workload/protocol.js";
import { renderGlobFilesText, renderListFilesText } from "../shared/file-listing-text.js";

type ToolErrorResult = ToolExecutionResult & { isError: true };
type Result<T> = { ok: true; value: T } | { ok: false; error: ToolErrorResult };
type WorkloadRuntime = typeof import("../workload/runtime.js");

type FileExecutionTransport =
  | { readonly kind: "local" }
  | {
      readonly kind: "broker";
      readonly runtime: WorkloadRuntime;
      readonly capability: BrokeredWorkloadCapability;
      readonly correlationAuthority: WorkloadToolCorrelationAuthority;
    }
  | { readonly kind: "failure"; readonly result: ToolErrorResult };

const DEFAULT_LINE_LIMIT = 2_000;
const MAX_LINE_LIMIT = 5_000;
const DEFAULT_RESULT_LIMIT = 200;
const MAX_RESULT_LIMIT = 1_000;
const MAX_SCAN_FILES = 50_000;
const MAX_SCAN_ENTRIES = 75_000;
/** Directory entries judged under one locality decision while walking. */
const WALK_JUDGE_CHUNK = 256;
/** What the brace groups of one search pattern may stand for: every file is compared with all of it. */
const MAX_GLOB_ALTERNATIVES = 128;
const MAX_GLOB_ALTERNATIVE_CHARS = 16_384;
/** How many skipped paths a listing names; the count covers the rest. */
const MAX_SKIPPED_PATHS_SHOWN = 5;
const DEFAULT_LIST_DEPTH = 1;
const MAX_LIST_DEPTH = 8;
const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
]);

// Match builtin file tools by object identity; copied names and schemas cannot enter this set.
const canonicalFileTools = new WeakSet<object>();

const projectWriteRoots = new AsyncLocalStorage<readonly string[]>();

/** Retain the decision's canonical roots while checking live paths at execution. */
export function withProjectWriteRoots<T>(roots: readonly string[], run: () => Promise<T>): Promise<T> {
  return projectWriteRoots.run(Object.freeze([...roots]), run);
}

/** Tree transfers need directory ownership recovery, which file checkpoints do not represent. */
export async function isFileCopyCheckpointSupported(sourcePath: string, cwd: string): Promise<boolean> {
  const source = pathResolve(cwd, expandLeadingTilde(sourcePath));
  try {
    const info = await lstat(source);
    return info.isFile() && info.nlink === 1 && info.size <= CODE_CHECKPOINT_POLICY.maxFileBytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function projectWriteFailure(path: string): ToolErrorResult | null {
  const roots = projectWriteRoots.getStore();
  if (roots === undefined || isPathAllowed(caseFoldForMatch(canonicalizePathForMatch(path)), { directories: roots })) return null;
  return markHostRefusal(toolError(`Automatic file write escaped project roots: ${path}`));
}

function assertProjectWritePath(path: string): void {
  const blocked = projectWriteFailure(path);
  if (blocked) throw markHostRefusal(new Error(blocked.output));
}

// Pass the invocation's host-owned deadline to every broker request so transport defaults cannot shorten it.
function brokerFilePayload<T extends object>(payload: T): T & { readonly timeoutMs: number } {
  return { ...payload, timeoutMs: TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs };
}

function brokerFailureResult(reason: string): ToolErrorResult {
  return {
    output: `Workload broker refused file execution (${reason}).`,
    isError: true,
    metadata: {
      source: "workload-broker",
      executionTransport: "workload-broker",
      sandboxed: true,
      isolation: "disposable-container",
    },
  };
}

async function resolveFileExecutionTransport(
  tool: Pick<Tool, "name">,
  normalizedInput: unknown,
  ctx: ToolExecutionContext,
): Promise<FileExecutionTransport> {
  const runtime = await import("../workload/runtime.js");
  const requestedGrant = ctx.executionRouteGrant;
  const authority = consumeExecutionGrantForBuiltinToolInvocation({
    grant: requestedGrant,
    toolName: tool.name,
    normalizedInput,
    cwd: ctx.cwd,
  });
  if (requestedGrant !== undefined && authority === null) {
    return { kind: "failure", result: brokerFailureResult("broker-bound execution grant unavailable") };
  }
  if (!runtime.isWorkloadBrokerActive()) {
    if (authority !== null) {
      return { kind: "failure", result: brokerFailureResult("broker became inactive") };
    }
    return { kind: "local" };
  }
  if (
    authority?.route !== "disposable-container" ||
    authority.disposableAuthority !== "workload-broker" ||
    authority.brokeredWorkloadCapability === undefined ||
    authority.workloadCorrelationAuthority === undefined
  ) {
    return { kind: "failure", result: brokerFailureResult("broker-bound execution grant required") };
  }
  if (!runtime.isActiveWorkloadBrokerCwd(ctx.cwd)) {
    return { kind: "failure", result: brokerFailureResult("cwd binding mismatch") };
  }
  return {
    kind: "broker",
    runtime,
    capability: authority.brokeredWorkloadCapability,
    correlationAuthority: authority.workloadCorrelationAuthority!,
  };
}

const FilePathSchema = z.object({
  path: z.string().min(1).describe("Absolute path or path relative to the session cwd."),
});

export const ReadFileInputSchema = FilePathSchema.extend({
  offset: z.number().int().min(0).default(0).describe("Zero-based line offset."),
  limit: z.number().int().min(1).max(MAX_LINE_LIMIT).default(DEFAULT_LINE_LIMIT),
});

export const ListFilesInputSchema = FilePathSchema.extend({
  depth: z.number().int().min(1).max(MAX_LIST_DEPTH).default(DEFAULT_LIST_DEPTH)
    .describe(`Directory levels below path to list. Default ${DEFAULT_LIST_DEPTH}, at most ${MAX_LIST_DEPTH}.`),
  limit: z.number().int().min(1).max(MAX_RESULT_LIMIT).default(DEFAULT_RESULT_LIMIT)
    .describe(`Maximum entries to return. Default ${DEFAULT_RESULT_LIMIT}, at most ${MAX_RESULT_LIMIT}.`),
  includeMtime: z.boolean().default(false)
    .describe("Add each entry's modification time (ISO-8601 UTC) as a last field. Default false."),
});

export const GlobFilesInputSchema = z.object({
  pattern: z.string().min(1).describe(
    "Glob pattern relative to path/cwd, e.g. src/**/*.{ts,tsx}. `**` spans folders, `*` and `?` stay within a name, `{a,b}` is either.",
  ),
  path: z.string().min(1).optional().describe("Search root. Defaults to session cwd."),
  limit: z.number().int().min(1).max(MAX_RESULT_LIMIT).default(DEFAULT_RESULT_LIMIT),
});

export const WriteFileInputSchema = FilePathSchema.extend({
  content: z.string().describe("Full file content to write."),
});

export const EditFileInputSchema = FilePathSchema.extend({
  oldText: z.string().min(1).describe("Exact text to replace."),
  newText: z.string().describe("Replacement text."),
  replaceAll: z.boolean().default(false),
});

export const MultiEditInputSchema = FilePathSchema.extend({
  replacements: z.array(z.object({
    oldText: z.string().min(1).describe("Exact text to replace."),
    newText: z.string().describe("Replacement text."),
    replaceAll: z.boolean().default(false),
  })).min(1).max(50),
});

export const ApplyPatchInputSchema = z.object({
  patch: z.string().min(1).superRefine((text, refinement) => {
    const parsed = parsePatchEnvelope(text);
    if (!parsed.ok) refinement.addIssue({ code: "custom", message: `invalid patch: ${parsed.error}` });
  }).describe(
    "Patch text from '*** Begin Patch' to '*** End Patch'. Each file section starts with " +
    "'*** Add File: <path>' (every line prefixed '+'), '*** Delete File: <path>', or " +
    "'*** Update File: <path>' (optionally followed by '*** Move to: <path>') with chunks of " +
    "' ' context, '-' removed and '+' added lines, each chunk optionally introduced by '@@ <anchor line>'.",
  ),
});

export const MoveFileInputSchema = z.object({
  sourcePath: z.string().min(1).describe("Source file path, absolute or relative to session cwd."),
  destinationPath: z.string().min(1).describe("Destination file path, absolute or relative to session cwd."),
  overwrite: z.boolean().default(false),
});

const TransferDestinationSchema = z.string().min(1).describe(
  "Exact new destination path, absolute or relative to session cwd. Its parent must already exist; existing destinations are rejected.",
);

export const CopyPathInputSchema = z.object({
  sourcePath: z.string().min(1).describe("Regular file or directory tree to copy, absolute or relative to session cwd."),
  destinationPath: TransferDestinationSchema,
}).strict();

export const ExtractArchiveInputSchema = z.object({
  archivePath: z.string().min(1).describe("Tar or gzip-compressed tar file, detected by content. Absolute or relative to session cwd."),
  destinationPath: TransferDestinationSchema,
}).strict();

export const DeleteFileInputSchema = FilePathSchema.extend({});

abstract class FileTool<TSchema extends z.ZodTypeAny> extends ZodTool<TSchema> {
  constructor() {
    super();
    if (canonicalFileToolConstructors.has(new.target)) canonicalFileTools.add(this);
  }

  override readonly source = "builtin" as const;
  readonly resolveHostCeilingMs = () =>
    resolveWorkloadBrokerExecutorCeilingMs(
      TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
    );
  readonly pathFields: readonly string[] = ["path"];

  protected executionTransport(
    input: z.infer<TSchema>,
    ctx: ToolExecutionContext,
  ): Promise<FileExecutionTransport> {
    return resolveFileExecutionTransport(this, input, ctx);
  }

  protected resolvePath(inputPath: string, ctx: ToolExecutionContext): string {
    const expanded = expandLeadingTilde(inputPath);
    return isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(ctx.cwd, expanded);
  }

  protected resolveOpenedPath(path: string, ctx: ToolExecutionContext): string | Promise<string> {
    const seal = ctx.fileTargetSeal;
    if (!seal) return realpath(path);
    return withLocalityDecision(() => {
      seal.verify();
      if (seal.pathFor !== undefined) {
        const judged = seal.pathFor(path);
        if (judged === undefined) throw new TargetIdentityChangedError();
        return judged;
      }
      return resolvePhysicalFilesystemPath(path, ctx.cwd, 64);
    });
  }

  protected resolveExecutionPath(
    inputPath: string,
    ctx: ToolExecutionContext,
    transport: Exclude<FileExecutionTransport, { readonly kind: "failure" }>,
  ): Result<string> {
    try {
      ctx.fileTargetSeal?.verify();
      const value = transport.kind === "broker"
        ? transport.runtime.resolveBrokeredWorkloadPath(transport.capability, inputPath)
        : this.resolvePath(inputPath, ctx);
      const blocked = projectWriteFailure(value);
      if (blocked) return { ok: false, error: blocked };
      return {
        ok: true,
        value,
      };
    } catch (error) {
      return {
        ok: false,
        error: transport.kind === "local" && ctx.fileTargetSeal !== undefined
          ? { output: t(fileTargetSealFailureKey(error)), isError: true }
          : brokerFailureResult(errorMessage(error)),
      };
    }
  }

  // Recheck sensitive paths and directory scope at execution; require explicit effect so new writes cannot inherit read access.
  // Both effects retain protected-path denial; only directory confinement differs.
  protected ensureAllowed(
    path: string,
    ctx: ToolExecutionContext,
    effect: PathEffect,
  ): ToolExecutionResult | null {
    if (effect === "write") {
      const blocked = projectWriteFailure(path);
      if (blocked) return blocked;
    }
    return ensureFileAccess(path, ctx, effect);
  }

  protected resolveApprovalPath(inputPath: string, ctx: Pick<ToolExecutionContext, "cwd"> | undefined): string {
    if (!ctx?.cwd) {
      throw new Error(`${this.name} approvalCacheKey requires explicit cwd`);
    }
    const expanded = expandLeadingTilde(inputPath);
    return isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(ctx.cwd, expanded);
  }

  protected requireStringField(input: unknown, field: string): string {
    if (!input || typeof input !== "object") {
      throw new Error(`${this.name} approvalCacheKey requires object input`);
    }
    const value = (input as Record<string, unknown>)[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`${this.name} approvalCacheKey requires '${field}' string`);
    }
    return value;
  }
}

export class ReadFileTool extends FileTool<typeof ReadFileInputSchema> {
  readonly name = "read_file";
  // No writes, no card of its own: adjacent reads may run concurrently. Its only session state is the read-staleness
  // record (recordFileRead), which no permission decision reads; edit tools compare it with the file's current hash in
  // their handlers, so the worst race between two reads of one file is a refusal that asks for a re-read.
  override readonly parallelSafe = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "Read a UTF-8 text file from the workspace. Returns a header line (path, line range, total lines) " +
    "followed by the lines, each prefixed with its 1-based line number and a tab; the prefix is not part " +
    "of the file. Use the zero-based offset and limit to page through large files; a result that would " +
    "exceed the size limit stops early and names the offset to continue from, and a very long line is cut " +
    "with a note on reading the rest. A file must be read in this session before edit_file, multi_edit, " +
    "apply_patch or write_file may change it, and must be unchanged since. In the disposable workload the " +
    "read is still required, but a change made there after the read is not detected.";
  readonly inputSchema = ReadFileInputSchema;
  override readonly category: ToolCategory = "read";

  override isReadOnly(): boolean {
    return true;
  }

  protected async executeTyped(
    input: z.infer<typeof ReadFileInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return resolved.error;
    const target = resolved.value;
    if (transport.kind === "broker") {
      const read = await transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.read",
        brokerFilePayload({ path: target, offset: input.offset, limit: input.limit }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
      const sessionId = sessionIdOf(ctx);
      if (!read.isError && sessionId !== undefined) {
        recordFileRead(sessionId, workloadFileReadKey(target), { mtimeMs: 0, size: 0, sha256: null });
      }
      return read;
    }
    const blocked = this.ensureAllowed(target, ctx, "read");
    if (blocked) return blocked;

    const fileStat = await statFile(target);
    if (!fileStat.ok) return fileStat.error;
    if (!fileStat.value.isFile()) {
      return toolError(`read_file requires a regular file: ${target}`);
    }
    // The text reaches the model. It is read through one handle on the real path judged here, opened without following a
    // link in its last name where the platform can, and counts only if that path still names the file read once the read
    // is done (`judgedPathNamesOpenedFile`): a folder that led elsewhere only during the open is caught that way.
    let judged: string;
    let handle: FileHandle;
    try {
      // With a seal, resolveOpenedPath checks it before anything else.
      judged = await this.resolveOpenedPath(target, ctx);
      const judgedBlocked = withLocalityDecision(() => {
        ctx.fileTargetSeal?.verify();
        return this.ensureAllowed(judged, ctx, "read");
      });
      if (judgedBlocked) return judgedBlocked;
      handle = await openSealedReadTarget(judged, ctx.fileTargetSeal);
    } catch (error) {
      return toolError(`read_file could not open ${target}: ${errorMessage(error)}`);
    }
    let read: Awaited<ReturnType<typeof readAndHashFileWindow>>;
    try {
      ctx.fileTargetSeal?.verify();
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) {
        return toolError(`read_file requires a regular file: ${target}`);
      }
      ctx.fileTargetSeal?.verify();
      if (await isBinaryFile(handle)) {
        return toolError(`read_file refused binary file: ${target}${await imageRefusalGuidance(handle)}`);
      }
      ctx.fileTargetSeal?.verify();
      read = await readAndHashFileWindow(handle, input.offset, input.limit, () => ctx.fileTargetSeal?.verify());
      const completed = await handle.stat({ bigint: true });
      ctx.fileTargetSeal?.verify();
      if (opened.size !== completed.size || opened.mtimeNs !== completed.mtimeNs || opened.ctimeNs !== completed.ctimeNs
        || !judgedPathNamesOpenedFile(judged, opened)) {
        return toolError(`read_file: ${target} changed while it was read; read it again`);
      }
    } finally {
      await handle.close();
    }
    ctx.fileTargetSeal?.verify();
    const { window, whole } = read;
    const shown = fitReadWindow(
      displayHostPath(target), input.offset, window.lines, whole.lineCount,
      toolOutputTokenBudget(ctx.toolResultTokenCap ?? MIN_TOOL_RESULT_TOKENS),
    );
    const sessionId = sessionIdOf(ctx);
    let unchangedSince: ShownReadRecord | undefined;
    const toolUseId = ctx.metadata?.toolUseId;
    if (sessionId !== undefined) {
      // The sealed path needs no lookup, so the check after the close still stands for the receipt.
      const sealedKey = ctx.fileTargetSeal?.pathFor !== undefined;
      const key = sealedKey ? judged : await fileReadKey(target);
      if (!sealedKey) ctx.fileTargetSeal?.verify();
      recordFileRead(sessionId, key, {
        mtimeMs: fileStat.value.mtimeMs,
        size: whole.size,
        sha256: whole.sha256,
      });
      const shownRead: ShownReadRecord | undefined = typeof toolUseId === "string" ? {
        sha256: whole.sha256,
        offset: input.offset ?? 0,
        limit: input.limit,
        toolUseId,
        outputSha256: sha256Hex(shown.output),
        outputLength: shown.output.length,
      } : undefined;
      unchangedSince = shownRead && stillShown(lookupShownRead(sessionId, key), shownRead, toolResultReaderFrom(ctx.metadata));
      if (shownRead && !unchangedSince) recordShownRead(sessionId, key, shownRead);
      // The loop marks the row it appends for this result as a pointer to that earlier result.
      if (unchangedSince && typeof toolUseId === "string") recordReadPointer(sessionId, toolUseId, unchangedSince.toolUseId);
    }
    if (unchangedSince) {
      const first = (input.offset ?? 0) + 1;
      return {
        output: unchangedReadPointer(displayHostPath(target), unchangedSince.toolUseId, first, first + shown.lineCount - 1, whole.lineCount),
        isError: false,
        metadata: {
          path: target,
          truncated: window.truncated || shown.lineCount < window.lines.length,
          lineCount: shown.lineCount,
          totalLines: whole.lineCount,
          unchangedSince: unchangedSince.toolUseId,
        },
      };
    }
    return {
      output: shown.output,
      isError: false,
      metadata: {
        path: target,
        truncated: window.truncated || shown.lineCount < window.lines.length,
        lineCount: shown.lineCount,
        totalLines: whole.lineCount,
        ...(shown.linesCut > 0 ? { linesCut: shown.linesCut } : {}),
      },
    };
  }
}

/** The earlier result names the same bytes and window, and the loop still holds it, sending exactly what it showed: then the
 * model already has this text. Any gap in that proof (no lookup, the row gone, rewritten or stubbed on the wire) means it may
 * not, and the caller sends the text again. */
function stillShown(
  earlier: ShownReadRecord | undefined,
  now: ShownReadRecord,
  reader: ToolResultChunkReader | null,
): ShownReadRecord | undefined {
  if (!earlier || !reader || earlier.toolUseId === now.toolUseId) return undefined;
  if (earlier.sha256 !== now.sha256 || earlier.offset !== now.offset || earlier.limit !== now.limit) return undefined;
  if (earlier.outputSha256 !== now.outputSha256 || earlier.outputLength !== now.outputLength) return undefined;
  const row = reader(earlier.toolUseId);
  if (row?.toolName !== "read_file" || row.isError === true || !toolResultContentReachesWire(row.meta)) return undefined;
  // The loop may append a directory-instruction block after the tool's own text.
  const tail = row.content.slice(earlier.outputLength);
  if (tail !== "" && !tail.startsWith("\n\n")) return undefined;
  return sha256Hex(row.content.slice(0, earlier.outputLength)) === earlier.outputSha256 ? earlier : undefined;
}

const LINE_NUMBER_WIDTH = 6;
const MAX_READ_LINE_CHARS = 2_000;

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function cutLine(path: string, line: string, lineNo: number, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars)} [line ${lineNo} cut: showing ${maxChars} of ${line.length} characters; ` +
    `read the rest with: sed -n '${lineNo}p' ${shellQuote(path)} | cut -c${maxChars + 1}-]`;
}

function renderNumberedRead(
  path: string,
  offset: number,
  lines: readonly string[],
  totalLines: number,
  continuation: string | null,
  maxLineChars: number = MAX_READ_LINE_CHARS,
): string {
  if (lines.length === 0) {
    return totalLines === 0
      ? `${path} (empty file)`
      : `${path} (no lines at offset ${offset}; the file has ${totalLines} lines)`;
  }
  const first = offset + 1;
  const last = offset + lines.length;
  const numbered = lines.map((line, index) =>
    `${String(first + index).padStart(LINE_NUMBER_WIDTH)}\t${cutLine(path, line, first + index, maxLineChars)}`,
  );
  const body = `${path} (lines ${first}-${last} of ${totalLines})\n${numbered.join("\n")}`;
  return continuation === null ? body : `${body}\n${continuation}`;
}

// Fit the longest rendered line prefix into the result budget and report continuation offsets.
// Clip long lines further when even the first preview cannot fit.
function fitReadWindow(
  path: string,
  offset: number,
  lines: readonly string[],
  totalLines: number,
  // The cap less the room kept for host notes appended after the tool returns.
  outputTokens: number,
): { output: string; lineCount: number; linesCut: number } {
  const over = (text: string): boolean => budgetTokens(text) > outputTokens;
  const linesCutIn = (count: number, maxChars: number): number =>
    lines.slice(0, count).filter((line) => line.length > maxChars).length;
  const full = renderNumberedRead(path, offset, lines, totalLines, null);
  if (!over(full)) {
    return { output: full, lineCount: lines.length, linesCut: linesCutIn(lines.length, MAX_READ_LINE_CHARS) };
  }
  const continuation = (count: number): string | null =>
    count === lines.length
      ? null
      : `[Stopped at the result size limit after line ${offset + count}; continue with offset=${offset + count}.]`;
  const render = (count: number, maxChars = MAX_READ_LINE_CHARS): string =>
    renderNumberedRead(path, offset, lines.slice(0, count), totalLines, continuation(count), maxChars);
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (over(render(mid))) high = mid - 1;
    else low = mid;
  }
  if (low > 0) return { output: render(low), lineCount: low, linesCut: linesCutIn(low, MAX_READ_LINE_CHARS) };
  let fewest = 0;
  let most = MAX_READ_LINE_CHARS;
  while (fewest < most) {
    const mid = Math.ceil((fewest + most) / 2);
    if (over(render(1, mid))) most = mid - 1;
    else fewest = mid;
  }
  return { output: render(1, Math.max(fewest, 1)), lineCount: 1, linesCut: 1 };
}

// Workload edits require a prior session read, but returned windows cannot prove the file stayed unchanged.
function requireWorkloadRead(
  toolName: string,
  guestPath: string,
  ctx: ToolExecutionContext,
): ToolErrorResult | null {
  const sessionId = sessionIdOf(ctx);
  if (sessionId !== undefined && lookupFileRead(sessionId, workloadFileReadKey(guestPath)) !== undefined) {
    return null;
  }
  return toolError(`${toolName} refused to change ${guestPath}: read it with read_file in this session first.`);
}

function sessionIdOf(ctx: ToolExecutionContext): string | undefined {
  const sessionId = ctx.metadata?.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
}

// Existing-file edits require a session read whose byte hash still matches.
async function requireFreshRead(
  toolName: string,
  target: string,
  ctx: ToolExecutionContext,
  current: { readonly sha256: string; readonly mtimeMs: number },
): Promise<Result<{ sessionId: string; key: string }>> {
  const sessionId = sessionIdOf(ctx);
  if (sessionId === undefined) {
    return {
      ok: false,
      error: toolError(
        `${toolName} refused to change ${target}: changing an existing file requires a session that records read_file calls.`,
      ),
    };
  }
  const key = await fileReadKey(target);
  const record = lookupFileRead(sessionId, key);
  if (record === undefined) {
    return {
      ok: false,
      error: toolError(
        `${toolName} refused to change ${target}: read it with read_file in this session first.`,
      ),
    };
  }
  if (record.sha256 === null || record.sha256 !== current.sha256) {
    return {
      ok: false,
      error: toolError(
        `${toolName} refused to change ${target}: the file changed after it was read ` +
        `(read at modification time ${new Date(record.mtimeMs).toISOString()}, now ` +
        `${new Date(current.mtimeMs).toISOString()}). Read it again with read_file before changing it.`,
      ),
    };
  }
  return { ok: true, value: { sessionId, key } };
}

/** After an edit tool's own write, the model has seen the new content; `identity` is what the write's descriptor saw. */
async function recordOwnWrite(sessionId: string, target: string, content: string, before: string | null | undefined, identity: WrittenFileIdentity | undefined): Promise<void> {
  await terminalFileEvidence.recordWrite(sessionId, target, before, identity);
  const written = await stat(target);
  recordFileRead(sessionId, await fileReadKey(target), {
    mtimeMs: written.mtimeMs,
    size: written.size,
    sha256: sha256Hex(Buffer.from(content, "utf8")),
  });
}

const READ_LINE_NUMBER_PREFIX = /^ *\d+\t/;

// Strip copied line-number prefixes only when every line has one, preserving ordinary digit-prefixed text.
function stripReadLineNumbers(text: string): string | null {
  const lines = text.split("\n");
  const trailingEmpty = lines.length > 1 && lines[lines.length - 1] === "";
  const body = trailingEmpty ? lines.slice(0, -1) : lines;
  if (body.length === 0 || !body.every((line) => READ_LINE_NUMBER_PREFIX.test(line))) return null;
  const stripped = body.map((line) => line.replace(READ_LINE_NUMBER_PREFIX, ""));
  return (trailingEmpty ? [...stripped, ""] : stripped).join("\n");
}

// Detect uniform non-LF separators so text copied from read_file can preserve the file's line endings.
function uniformNonLfSeparator(content: string): "\r\n" | "\r" | null {
  const crlf = content.includes("\r\n");
  const loneCr = /\r(?!\n)/.test(content);
  const loneLf = /(?<!\r)\n/.test(content);
  if (crlf && !loneCr && !loneLf) return "\r\n";
  if (loneCr && !crlf && !loneLf) return "\r";
  return null;
}

// Prefer exact text, then stripped line numbers, then uniform source separators; leave unmatched pairs unchanged.
function resolveReplacementText(
  content: string,
  oldText: string,
  newText: string,
): { oldText: string; newText: string } {
  const candidates = [{ oldText, newText }];
  const strippedOld = stripReadLineNumbers(oldText);
  if (strippedOld !== null && strippedOld.length > 0) {
    candidates.push({ oldText: strippedOld, newText: stripReadLineNumbers(newText) ?? newText });
  }
  const separator = uniformNonLfSeparator(content);
  if (separator !== null) {
    for (const candidate of [...candidates]) {
      if (!candidate.oldText.includes("\n") || candidate.oldText.includes("\r")) continue;
      candidates.push({
        oldText: candidate.oldText.replaceAll("\n", separator),
        newText: candidate.newText.includes("\r")
          ? candidate.newText
          : candidate.newText.replaceAll("\n", separator),
      });
    }
  }
  return candidates.find((candidate) => countOccurrences(content, candidate.oldText) > 0)
    ?? { oldText, newText };
}

export const ViewImageInputSchema = FilePathSchema.extend({
  maxBytes: ImagePreparationOptionsSchema.shape.maxBytes.describe("Maximum derived image bytes. Lower this when the active transport reports a smaller image budget; it does not raise the source file read limit."),
  maxDimension: ImagePreparationOptionsSchema.shape.maxDimension.describe("Maximum output width and height in pixels, preserving aspect ratio. Lower this to request a smaller image."),
});

/** Why read_file cannot show an image and where image input is enabled; empty for other binary files.
 * The tool cannot see the route, so it names both outcomes: view_image is offered only to a model that accepts image input. */
const VIEW_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
async function imageRefusalGuidance(handle: FileHandle): Promise<string> {
  const head = new Uint8Array(12);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  const format = sniffComposerImageFormat(head.subarray(0, bytesRead));
  if (!format || !VIEW_IMAGE_MIME_TYPES.has(format.mimeType)) return "";
  return `. It is a ${format.mimeType} image, and read_file reads text only. Use view_image to look at it.` +
    " If view_image is not among your tools, the selected model does not accept image input. Tell the user: " +
    // Model-facing text stays English; the settings path comes from the same labels the composer and error use.
    imageInputRecoveryMessage((key, vars) => translate("en", key, vars));
}

// Local images share read_file path gates and travel through ToolExecutionResult.image in the native visual channel.
export class ViewImageTool extends FileTool<typeof ViewImageInputSchema> {
  readonly name = "view_image";
  readonly unattendedEffect = "safe";
  override readonly awaitCancellationSettlement = true as const;
  override readonly requiresImageInput = true as const;
  readonly description =
    "Read and validate a local PNG, JPEG, GIF or WebP image and return a resized visual copy. " +
    "The source is unchanged. The first frame is shown with orientation corrected. " +
    "Optional maxBytes and maxDimension request a smaller result after a transport size error. " +
    "Other formats must first be converted with an available image conversion tool.";
  readonly inputSchema = ViewImageInputSchema;
  override readonly resolveHostCeilingMs = () =>
    resolveWorkloadBrokerExecutorCeilingMs(
      TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
      TOOL_TIMEOUT_POLICY.imagePreparationMs,
    );
  override readonly category: ToolCategory = "read";

  override isReadOnly(): boolean {
    return true;
  }

  protected async executeTyped(
    input: z.infer<typeof ViewImageInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return resolved.error;
    const target = resolved.value;
    if (transport.kind === "broker") {
      const binary = await transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.read_binary",
        brokerFilePayload({ path: target, maxBytes: IMAGE_PREPARATION_POLICY.maxInputBytes }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
      if (binary.isError) return binary;
      if (!("data" in binary)) {
        return brokerFailureResult("binary response was missing validated image bytes");
      }
      try {
        const prepared = await prepareImageBytes(
          Buffer.from(binary.data, "base64"),
          { maxBytes: input.maxBytes, maxDimension: input.maxDimension },
          ctx.abortSignal,
        );
        const { data, ...details } = prepared;
        return {
          output: JSON.stringify({ path: target, ...details, loaded: true }),
          isError: false,
          image: {
            data,
            mimeType: prepared.mimeType,
            bytes: prepared.bytes,
            width: prepared.width,
            height: prepared.height,
          },
        };
      } catch (error) {
        return toolError(`view_image: ${errorMessage(error)}`);
      }
    }
    const blocked = this.ensureAllowed(target, ctx, "read");
    if (blocked) return blocked;

    try {
      const scope = {
        cwd: ctx.cwd, extraAllowedDirectories: [...ctx.extraAllowedDirectories],
        blockReadsOutsideWorkingDirectories: ctx.blockReadsOutsideWorkingDirectories === true,
      };
      const options = { maxBytes: input.maxBytes, maxDimension: input.maxDimension };
      const seal = ctx.fileTargetSeal;
      let prepared: Awaited<ReturnType<typeof prepareImageFile>>;
      if (seal?.assertOpenedRead) {
        const judged = await this.resolveOpenedPath(target, ctx);
        const denied = this.ensureAllowed(judged, ctx, "read");
        if (denied) return denied;
        const bytes = await readImageInput(judged, ctx.abortSignal ?? new AbortController().signal, seal);
        prepared = await prepareImageBytes(bytes, options, ctx.abortSignal);
      } else {
        prepared = process.platform === "win32"
          ? await prepareImageFile(target, scope, options, ctx.abortSignal, seal)
          : await prepareImageFile(target, scope, options, ctx.abortSignal);
      }
      seal?.verify();
      const { data, ...details } = prepared;
      return {
        output: JSON.stringify({ path: target, ...details, loaded: true }),
        isError: false,
        image: { data, mimeType: prepared.mimeType, bytes: prepared.bytes, width: prepared.width, height: prepared.height },
      };
    } catch (error) {
      return toolError(`view_image: ${errorMessage(error)}`);
    }
  }
}

function documentPolicyFailure(denial: ToolExecutionResult): ToolExecutionResult {
  const error = denial.output.startsWith("Sensitive path:") ? "sensitive-path" : "path-not-allowed";
  return markHostRefusal(documentToolFailure(error, "Document read denied by file policy"));
}

function documentRouteFailure(failure: ToolExecutionResult): ToolExecutionResult {
  return { ...documentToolFailure("unsupported-route", "Document execution route is unavailable"), metadata: failure.metadata };
}

export class ReadDocumentTool extends FileTool<typeof ReadDocumentInputSchema> {
  readonly name = "read_document";
  readonly unattendedEffect = "safe";
  readonly description =
    "Read CSV, TSV, XLSX, XLS, ODS, PDF, PPTX, DOCX or ODT using bounded document extraction. " +
    "Select sheet (zero-based sheet and absolute row/column offsets; default 20 rows by 10 columns, " +
    "maximum 100 rows, 50 columns and 500 cells), page (one-based page, zero-based textOffset), " +
    "or info (ten sheet labels per call). Text results fit 6000 characters, 16 KiB and 1800 estimated tokens; " +
    "follow remainingWindows or nextTextOffset for more. Formulas are cached display values. " +
    "Page includeImage defaults false; true adds the existing rendered PNG as visual model context, " +
    "at most 2 MiB per call in a separate image budget. Image input consumes additional model context " +
    "and provider-dependent image tokens; omit it for text-only reading. PPTX, DOCX and ODT use text outlines without rendered images. " +
    "PDF text also requires the page renderer; no OCR or document editing. Does not open the side panel.";
  readonly inputSchema = ReadDocumentInputSchema;
  override readonly category: ToolCategory = "read";
  override readonly awaitCancellationSettlement = true as const;

  override isReadOnly(): boolean { return true; }

  override async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    const parsed = this.inputSchema.safeParse(rawInput);
    if (parsed.success) return this.executeTyped(parsed.data, ctx);
    // Only return the known window guidance. Other diagnostics may contain caller-supplied values.
    const overBudget = parsed.error.issues.some(issue => issue.code === "custom" && issue.message === SHEET_CELL_LIMIT_MESSAGE);
    return documentToolFailure("invalid-arguments", overBudget ? SHEET_CELL_LIMIT_MESSAGE : "Invalid document selection or window");
  }

  protected async executeTyped(input: ReadDocumentInput, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    if (isGlobPattern(input.path) || /^[a-z][a-z0-9+.-]*:\/\//i.test(input.path)) {
      return documentToolFailure("not-a-file", "A concrete local file path is required");
    }
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return documentRouteFailure(transport.result);
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return documentRouteFailure(resolved.error);
    let target = resolved.value;
    if (transport.kind === "local") {
      const denied = this.ensureAllowed(target, ctx, "read");
      if (denied) return documentPolicyFailure(denied);
      try { target = await this.resolveOpenedPath(target, ctx); ctx.fileTargetSeal?.verify(); }
      catch { return documentToolFailure("read-failed", "Document could not be read"); }
      const canonicalDenied = this.ensureAllowed(target, ctx, "read");
      if (canonicalDenied) return documentPolicyFailure(canonicalDenied);
    }
    const format = previewDocumentFormatOf(target) ?? previewPageFormatOf(target);
    if (!format) return documentToolFailure("unsupported-format", "Unsupported document format");
    const table = previewDocumentFormatOf(target) !== null;
    if (input.selection && input.selection.kind !== "info" && (table !== (input.selection.kind === "sheet"))) {
      return documentToolFailure("invalid-arguments", "Selection does not match the document format");
    }
    const selection = input.selection ?? ReadDocumentInputSchema.parse({ path: target,
      selection: { kind: table ? "sheet" : "page" } }).selection!;
    const controller = new AbortController();
    const handleAbort = (): void => controller.abort(ctx.abortSignal?.reason);
    ctx.abortSignal?.addEventListener("abort", handleAbort, { once: true });
    if (ctx.abortSignal?.aborted) handleAbort();
    try {
      const slot = await acquireParseSlot(`agent-document:${randomUUID()}`, controller);
      try {
        let bytes: Buffer;
        if (transport.kind === "broker") {
          const result = await transport.runtime.executeBrokeredWorkloadRequest(transport.capability,
            "file.read_binary", brokerFilePayload({ path: target, maxBytes: PREVIEW_DOCUMENT_LIMITS.maxFileBytes }),
            transport.correlationAuthority, slot.signal);
          if (result.isError) return documentRouteFailure(result);
          if (!("data" in result)) return documentRouteFailure(brokerFailureResult("binary response was missing document bytes"));
          bytes = Buffer.from(result.data, "base64");
          if (bytes.length > PREVIEW_DOCUMENT_LIMITS.maxFileBytes || bytes.toString("base64") !== result.data) {
            return documentRouteFailure(brokerFailureResult("invalid binary document response"));
          }
        } else {
          // The document reaches the model: its bytes count only if `target`, judged above, still names the file read.
          ctx.fileTargetSeal?.verify();
          bytes = await readJudgedDocumentInput(target, slot.signal, undefined, ctx.fileTargetSeal);
        }
        ctx.fileTargetSeal?.verify();
        slot.signal.throwIfAborted();
        const index = selection.kind === "sheet" ? selection.sheet : selection.kind === "page" ? selection.page - 1 : 0;
        const window = selection.kind === "sheet" ? {
          rowOffset: selection.rowOffset, columnOffset: selection.columnOffset,
          rowCount: selection.rowCount, columnCount: selection.columnCount,
        } : table ? { rowCount: 1, columnCount: 1 } : undefined;
        const document = await slot.parse(bytes, format, index, window);
        slot.signal.throwIfAborted();
        ctx.fileTargetSeal?.verify();
        return formatDocumentToolOutput(target, document, selection);
      } finally { slot.release(); }
    } catch (error) {
      if (controller.signal.aborted) return documentToolFailure("superseded", "Document read was canceled");
      if (error instanceof TableDocumentError) {
        const message = error.code in DOCUMENT_PARSE_MESSAGES
          ? DOCUMENT_PARSE_MESSAGES[error.code as keyof typeof DOCUMENT_PARSE_MESSAGES] : "Document could not be read";
        return documentToolFailure(error.code, message);
      }
      return documentToolFailure("read-failed", "Document could not be read");
    } finally { ctx.abortSignal?.removeEventListener("abort", handleAbort); }
  }
}

export class OpenDocumentTool extends FileTool<typeof OpenDocumentInputSchema> {
  readonly name = "open_document";
  readonly onDemand = {
    when: t("be_onDemand.open_document"),
    searchWords: "open show view preview pdf excel xlsx xls csv word docx powerpoint pptx hwp spreadsheet document file slides 열어 열기 미리보기 엑셀 워드 파워포인트 한글 문서 파일 스프레드시트 발표자료 슬라이드 comparison report editable side panel 보고서 비교표 정리 표로 문서로",
  };
  readonly resultReadAsJson = true;
  readonly unattendedEffect = "safe";
  readonly requiresAttendedStage = true;
  /** A headless turn has no window to open it in, and its call is refused. */
  readonly offeredInSession = (): boolean => turnExtensionPolicyContext.getStore()?.headless !== true;
  readonly description =
    "Present a local CSV, TSV, XLSX, XLS, ODS, PDF, PPTX, DOCX, ODT, HWP or HWPX to the user. " +
    "HWP and HWPX require the optional document engine and compatible import runtime, and are not supported on macOS yet. " +
    "The user's document setting chooses direct side-panel opening or a clickable file link. " +
    "Uses ordinary read permissions without an additional prompt. Does not feed document contents to the model. " +
    "Requires the originating foreground session; unavailable headless or for isolated guest paths.";
  readonly inputSchema = OpenDocumentInputSchema;
  override readonly category: ToolCategory = "read";
  override isReadOnly(): boolean { return true; }

  override async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    const parsed = this.inputSchema.safeParse(rawInput);
    return parsed.success ? this.executeTyped(parsed.data, ctx) : markHostRefusal(documentToolFailure("invalid-arguments", "A document path is required"));
  }

  protected async executeTyped(input: z.infer<typeof OpenDocumentInputSchema>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    if (isGlobPattern(input.path) || /^[a-z][a-z0-9+.-]*:\/\//i.test(input.path)) {
      return documentToolFailure("not-a-file", "A concrete local file path is required");
    }
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return documentRouteFailure(transport.result);
    if (transport.kind === "broker") return documentToolFailure("unsupported-route", "Guest documents cannot be opened in the host panel");
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return documentRouteFailure(resolved.error);
    let target = resolved.value;
    const denied = this.ensureAllowed(target, ctx, "read");
    if (denied) return documentPolicyFailure(denied);
    try { target = await this.resolveOpenedPath(target, ctx); ctx.fileTargetSeal?.verify(); }
    catch { return documentToolFailure("read-failed", "Document could not be read"); }
    const canonicalDenied = this.ensureAllowed(target, ctx, "read");
    if (canonicalDenied) return documentPolicyFailure(canonicalDenied);
    if (!(previewDocumentFormatOf(target) ?? previewPageFormatOf(target))) {
      return documentToolFailure("unsupported-format", "Unsupported document format");
    }
    const file = await statFile(target);
    if (!file.ok || !file.value.isFile()) return documentToolFailure("not-a-file", "Document must be a regular file");
    ctx.fileTargetSeal?.verify();
    return requestDocumentPanel(target, ctx);
  }
}

export class ListFilesTool extends FileTool<typeof ListFilesInputSchema> {
  readonly name = "list_files";
  // No writes, no session state, no card of its own: adjacent reads may run concurrently.
  override readonly parallelSafe = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "List files and directories under a workspace path. Line 1 is the absolute root; each other line is " +
    "one entry relative to it: `path<TAB>size` (file), `path/` (directory), `path<TAB>symlink|other`, plus " +
    "a modification time with includeMtime. A path with a tab, line break or leading quote is a JSON string. " +
    "Line 1 ends with `<TAB>truncated` when limit or the scan cap was hit (narrow path or raise limit), and " +
    "with `<TAB>skippedUnreadable=` when entries could not be read. The walk stops at its depth and skips " +
    ".git, node_modules, dist, build and similar folders without marking truncation; sensitive and " +
    "policy-denied paths are left out. Use glob_files for name patterns and grep_files for contents.";
  readonly inputSchema = ListFilesInputSchema;
  override readonly category: ToolCategory = "read";

  override isReadOnly(): boolean {
    return true;
  }

  constructor(private readonly now?: () => number) {
    super();
  }

  protected async executeTyped(
    input: z.infer<typeof ListFilesInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return resolved.error;
    const root = resolved.value;
    if (transport.kind === "broker") {
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.list",
        brokerFilePayload({ path: root, depth: input.depth, limit: input.limit }),
        transport.correlationAuthority,
        ctx.abortSignal,
      ).then((result) => renderBrokeredList(result, input.includeMtime));
    }
    const blocked = this.ensureAllowed(root, ctx, "read");
    if (blocked) return blocked;

    const listed = await listEntries(root, input.depth, input.limit, ctx.fileTargetSeal, { signal: ctx.abortSignal, now: this.now });
    if (!listed.ok) return listed.error;
    return {
      output: renderListFilesText({
        root,
        entries: listed.value.entries,
        truncated: listed.value.truncated,
        stoppedAt: listed.value.stoppedAt,
        skippedUnreadable: listed.value.skippedUnreadable,
        includeMtime: input.includeMtime,
      }),
      isError: false,
      metadata: { path: root, truncated: listed.value.truncated, entryCount: listed.value.entries.length },
    };
  }
}

export class GlobFilesTool extends FileTool<typeof GlobFilesInputSchema> {
  readonly name = "glob_files";
  // No writes, no session state, no card of its own: adjacent reads may run concurrently.
  override readonly parallelSafe = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "Find files by glob pattern under the workspace (paths, not contents). Line 1 is the absolute root " +
    "and the pattern; each other line is a match relative to the root (JSON string if it holds a tab, line " +
    "break or leading quote). Line 1 includes `<TAB>truncated` for more matches or a scan cap. " +
    "The skippedUnreadable count covers only the scanned portion.";
  readonly inputSchema = GlobFilesInputSchema;
  override readonly category: ToolCategory = "read";
  readonly pathFieldDefaults = { path: "." };

  override isReadOnly(): boolean {
    return true;
  }

  constructor(private readonly now?: () => number) {
    super();
  }

  protected async executeTyped(
    input: z.infer<typeof GlobFilesInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path ?? ".", ctx, transport);
    if (!resolved.ok) return resolved.error;
    const root = resolved.value;
    if (transport.kind === "broker") {
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.glob",
        brokerFilePayload({ path: root, pattern: input.pattern, limit: input.limit }),
        transport.correlationAuthority,
        ctx.abortSignal,
      ).then(renderBrokeredGlob);
    }
    const blocked = this.ensureAllowed(root, ctx, "read");
    if (blocked) return blocked;

    const listed = await collectFiles(root, { pattern: input.pattern, limit: input.limit + 1 }, ctx.fileTargetSeal, { signal: ctx.abortSignal, now: this.now });
    if (!listed.ok) return listed.error;
    const matches = listed.value.files.slice(0, input.limit);
    return {
      output: renderGlobFilesText({
        root: listed.value.base,
        pattern: input.pattern,
        relativePaths: matches.map((entry) => entry.relativePath),
        truncated: listed.value.truncated,
        stoppedAt: listed.value.stoppedAt,
        skippedUnreadable: listed.value.truncated
          ? { ...listed.value.skippedUnreadable, scope: "scanned portion only" }
          : listed.value.skippedUnreadable,
      }),
      isError: false,
      metadata: { path: root, pattern: input.pattern, matchCount: matches.length },
    };
  }
}

export class GrepFilesTool extends FileTool<typeof GrepFilesInputSchema> {
  readonly name = "grep_files";
  // No writes, no session state, no card of its own: adjacent reads may run concurrently.
  override readonly parallelSafe = true;
  readonly unattendedEffect = "safe";
  readonly description = GREP_FILES_DESCRIPTION;
  readonly inputSchema = GrepFilesInputSchema;
  override readonly category: ToolCategory = "read";
  readonly pathFieldDefaults = { path: "." };

  override isReadOnly(): boolean {
    return true;
  }

  protected async executeTyped(
    input: z.infer<typeof GrepFilesInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const authorizeCandidate = ctx.authorizeGrepCandidate;
    const scheduled = registeredUnattendedStageOf(sessionIdOf(ctx)) !== undefined || authorizeCandidate !== undefined;
    if (scheduled && authorizeCandidate === undefined) return toolError("Scheduled grep requires candidate authorization.");
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path ?? ".", ctx, transport);
    if (!resolved.ok) return resolved.error;
    const root = resolved.value;
    if (transport.kind === "broker") {
      if (scheduled) return toolError("Scheduled grep requires a local sealed read.");
      const unsupported = grepOptionsUnsupportedByBroker(input);
      if (unsupported.length > 0) {
        return toolError(
          `grep_files options not available under the workload broker: ${unsupported.join(", ")}. `
            + "Retry with pattern, path, include, caseSensitive and limit only.",
        );
      }
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.grep",
        brokerFilePayload({
          path: root,
          pattern: input.pattern,
          ...(input.include === undefined ? {} : { include: input.include }),
          caseSensitive: input.caseSensitive,
          limit: input.limit,
        }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    const blocked = this.ensureAllowed(root, ctx, "read");
    if (blocked) return blocked;
    return searchWithRipgrep(root, input, ctx.abortSignal, undefined, ctx.fileTargetSeal,
      authorizeCandidate === undefined ? undefined : async (lexical, runtimePath, signal) => {
        const current = () => this.ensureAllowed(lexical, ctx, "read") === null && this.ensureAllowed(runtimePath, ctx, "read") === null;
        return current() && await authorizeCandidate(lexical, runtimePath, signal) === true && current();
      });
  }
}

const log = createLogger("file-tools");

/**
 * Keep the line diff of a completed write for its chat card. Calls without a session and tool-use id
 * (tests, internal callers) have no card to serve and store nothing.
 */
const MAX_LEFT_ENTRIES_SHOWN = 3;
const MAX_CHANGED_LINES_SHOWN = 8;
const MAX_CHANGED_CHARACTERS_SHOWN = 400;

/** Whether `target` holds `content`, read from disk after the write; undefined when it could not be read. */
async function standsAsWritten(target: string, content: string): Promise<boolean | undefined> {
  try { return (await readFile(target)).equals(Buffer.from(content, "utf8")); }
  catch { return undefined; }
}

/** What a later read of a just written file would tell, for a model that wrote `content` itself. */
async function writeReadBack(target: string, content: string): Promise<{ readBack?: string }> {
  const same = await standsAsWritten(target, content);
  if (same === undefined) return {};
  const lines = splitLinesKeepingEnds(content).length;
  return { readBack: same ? `same as content, ${lines} ${lines === 1 ? "line" : "lines"}` : "differs from content" };
}

/** What a later read of a just edited file would tell: the lines that changed, as they stand, when they are few and hold nothing masked. */
async function editReadBack(target: string, before: string, after: string): Promise<{ now?: string[]; readBack?: string }> {
  const same = await standsAsWritten(target, after);
  if (same === undefined) return {};
  if (!same) return { readBack: "differs from the edit" };
  const lines = splitLinesKeepingEnds(after);
  const changed = computeLineChanges(splitLinesKeepingEnds(before), lines)
    .flatMap(({ newStart, newCount }) => lines.slice(newStart, newStart + newCount).map((line, at) => `${newStart + at + 1}\t${line.trimEnd()}`));
  const text = changed.join("\n");
  const shown = changed.length > 0 && changed.length <= MAX_CHANGED_LINES_SHOWN && text.length <= MAX_CHANGED_CHARACTERS_SHOWN
    && sensitiveFilePattern(target) === null && maskSensitiveData(text).masked === text;
  return { ...(shown && { now: changed }), readBack: `as edited, all other lines unchanged, ${lines.length} in all` };
}

async function storeWriteDiff(ctx: ToolExecutionContext, before: string | null, after: string): Promise<boolean> {
  const sessionId = typeof ctx.metadata?.sessionId === "string" ? ctx.metadata.sessionId : "";
  const toolUseId = typeof ctx.metadata?.toolUseId === "string" ? ctx.metadata.toolUseId : "";
  if (!sessionId || !toolUseId) return false;
  return writeDiffSidecar(sessionId, toolUseId, before, after, message => log.warn(message));
}

export class WriteFileTool extends FileTool<typeof WriteFileInputSchema> {
  readonly name = "write_file";
  readonly resultReadAsJson = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "Create or overwrite a UTF-8 text file. Parent directories are created automatically. " +
    "Overwriting an existing file requires reading it with read_file in this session first. In the " +
    "disposable workload write_file cannot tell whether the file exists, so it does not require a read there.";
  readonly inputSchema = WriteFileInputSchema;
  override readonly category: ToolCategory = "write";

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    return `path:${this.resolveApprovalPath(this.requireStringField(input, "path"), ctx)}`;
  }

  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return { kind: "path", path: this.resolveApprovalPath(this.requireStringField(input, "path"), ctx) };
  }

  protected async executeTyped(
    input: z.infer<typeof WriteFileInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return resolved.error;
    const target = resolved.value;
    if (transport.kind === "broker") {
      await markCodeCheckpointUnavailable();
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.write",
        brokerFilePayload({ path: target, content: input.content }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    const blocked = this.ensureAllowed(target, ctx, "write");
    if (blocked) return blocked;

    const existing = await statExistingPath(target);
    if (!existing.ok) return existing.error;
    let readSession: string | undefined;
    if (existing.value !== null) {
      if (!existing.value.isFile()) {
        return toolError(`write_file requires a regular file target: ${target}`);
      }
      ctx.fileTargetSeal?.verify();
      const { sha256 } = await hashAndCountLines(target);
      ctx.fileTargetSeal?.verify();
      const fresh = await requireFreshRead(this.name, target, ctx, {
        sha256,
        mtimeMs: existing.value.mtimeMs,
      });
      if (!fresh.ok) return fresh.error;
      readSession = fresh.value.sessionId;
    } else {
      readSession = sessionIdOf(ctx);
    }

    // Diff pre-images are best-effort; skip oversized or binary files to avoid excessive allocation and invalid text.
    let before = "";
    let skipSidecar = false;
    // Bind stat and read to one handle so pathname replacement cannot switch the inode between checks.
    ctx.fileTargetSeal?.verify();
    const fh = await open(target, "r").catch(() => null);
    if (fh !== null) {
      try {
        ctx.fileTargetSeal?.verify();
        const fhStat = await fh.stat();
        if (fhStat.size > MAX_TEXT_FILE_BYTES) {
          skipSidecar = true;
        } else {
          // The size check binds to this inode; concurrent truncation may shrink the read.
          ctx.fileTargetSeal?.verify();
          before = await fh.readFile("utf8");
        }
      } finally {
        await fh.close();
      }
      // Binary sniffing reopens the path but retains its own bound after the size check.
      ctx.fileTargetSeal?.verify();
      if (!skipSidecar && (await isBinaryFile(target))) {
        skipSidecar = true;
        before = "";
      }
    }
    const after = input.content;

    ctx.fileTargetSeal?.verify();
    assertProjectWritePath(target);
    await mkdir(dirname(target), { recursive: true });
    const written = await atomicTextWrite(target, after, ctx.fileTargetSeal);
    if (readSession !== undefined) await recordOwnWrite(readSession, target, after, skipSidecar ? undefined : existing.value === null ? null : before, written);

    const afterBytes = Buffer.byteLength(after, "utf8");
    const isNewFile = existing.value === null;
    // A skipped pre-image (oversized or binary) has no honest diff; the card then shows the path and size only.
    const hasSidecar = skipSidecar ? false : await storeWriteDiff(ctx, isNewFile ? null : before, after);
    const details = { path: target, bytes: afterBytes, ...(isNewFile ? { isNewFile: true } : {}), ...(hasSidecar ? { hasSidecar: true } : {}) };
    return { output: JSON.stringify({ ...details, ...await writeReadBack(target, after) }), isError: false, metadata: details };
  }
}

type BrokerFileTransport = Extract<FileExecutionTransport, { readonly kind: "broker" }>;

function replacementError(operation: string, target: string, occurrences: number): ToolExecutionResult {
  return occurrences === 0
    ? toolError(`${operation} oldText not found in ${target}. Re-read the target range and copy exact text including indentation.`)
    : toolError(`${operation} oldText matched ${occurrences} times in ${target}. Include surrounding lines to target one match. Use replaceAll=true only to change every match.`);
}

// One exact replacement on already read text; `next` is set only when the match is unambiguous.
function replaceExact(
  content: string,
  replacement: { readonly oldText: string; readonly newText: string; readonly replaceAll: boolean },
): { readonly occurrences: number; readonly next?: string } {
  const { oldText, newText } = resolveReplacementText(content, replacement.oldText, replacement.newText);
  const occurrences = countOccurrences(content, oldText);
  if (occurrences === 0 || (occurrences > 1 && !replacement.replaceAll)) return { occurrences };
  return {
    occurrences,
    next: replacement.replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, () => newText),
  };
}

abstract class TextEditTool<TSchema extends z.ZodTypeAny> extends FileTool<TSchema> {
  override readonly category: ToolCategory = "write";

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    return `path:${this.resolveApprovalPath(this.requireStringField(input, "path"), ctx)}`;
  }

  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return { kind: "path", path: this.resolveApprovalPath(this.requireStringField(input, "path"), ctx) };
  }

  // The broker route ends in `brokered`; the local route returns the admitted file's text under a fresh-read proof.
  protected async prepareTextEdit(
    input: z.infer<TSchema>,
    path: string,
    ctx: ToolExecutionContext,
    brokered: (transport: BrokerFileTransport, target: string) => Promise<ToolExecutionResult>,
  ): Promise<{ readonly result: ToolExecutionResult } | { readonly target: string; readonly current: string; readonly sessionId: string }> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return { result: transport.result };
    const resolved = this.resolveExecutionPath(path, ctx, transport);
    if (!resolved.ok) return { result: resolved.error };
    const target = resolved.value;
    if (transport.kind === "broker") {
      const read = requireWorkloadRead(this.name, target, ctx);
      if (read) return { result: read };
      await markCodeCheckpointUnavailable();
      return { result: await brokered(transport, target) };
    }
    const blocked = this.ensureAllowed(target, ctx, "write");
    if (blocked) return { result: blocked };

    const fileStat = await statFile(target);
    if (!fileStat.ok) return { result: fileStat.error };
    if (!fileStat.value.isFile()) {
      return { result: toolError(`${this.name} requires a regular file: ${target}`) };
    }
    if (fileStat.value.size > MAX_TEXT_FILE_BYTES) {
      return { result: toolError(`${this.name} refused large file > ${MAX_TEXT_FILE_BYTES} bytes: ${target}`) };
    }
    ctx.fileTargetSeal?.verify();
    if (await isBinaryFile(target)) {
      return { result: toolError(`${this.name} refused binary file: ${target}`) };
    }

    ctx.fileTargetSeal?.verify();
    const bytes = await readFile(target);
    const fresh = await requireFreshRead(this.name, target, ctx, {
      sha256: sha256Hex(bytes),
      mtimeMs: fileStat.value.mtimeMs,
    });
    if (!fresh.ok) return { result: fresh.error };
    return { target, current: bytes.toString("utf8"), sessionId: fresh.value.sessionId };
  }
}

export class EditFileTool extends TextEditTool<typeof EditFileInputSchema> {
  readonly name = "edit_file";
  readonly resultReadAsJson = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "Replace exact text in an existing UTF-8 file. Fails when the match is missing or ambiguous. " +
    "The file must have been read with read_file in this session and be unchanged since (in the " +
    "disposable workload only the read is checked); do not include read_file's line-number prefixes " +
    "in oldText or newText.";
  readonly inputSchema = EditFileInputSchema;

  protected async executeTyped(
    input: z.infer<typeof EditFileInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const prepared = await this.prepareTextEdit(input, input.path, ctx, (transport, target) =>
      transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.edit",
        brokerFilePayload({
          path: target,
          oldText: input.oldText,
          newText: input.newText,
          replaceAll: input.replaceAll,
        }),
        transport.correlationAuthority,
        ctx.abortSignal,
      ));
    if ("result" in prepared) return prepared.result;
    const { target, current } = prepared;
    const { occurrences, next } = replaceExact(current, input);
    if (next === undefined) return replacementError(this.name, target, occurrences);

    const written = await atomicTextWrite(target, next, ctx.fileTargetSeal);
    await recordOwnWrite(prepared.sessionId, target, next, current, written);
    const details = {
      path: target,
      replacements: input.replaceAll ? occurrences : 1,
      ...(await storeWriteDiff(ctx, current, next) ? { hasSidecar: true } : {}),
    };
    return { output: JSON.stringify({ ...details, ...await editReadBack(target, current, next) }), isError: false, metadata: details };
  }
}

export class MultiEditTool extends TextEditTool<typeof MultiEditInputSchema> {
  readonly name = "multi_edit";
  readonly onDemand = onDemandBuiltins.multi_edit();
  readonly resultReadAsJson = true;
  readonly unattendedEffect = "safe";
  readonly description =
    "Apply one or more exact text replacements to an existing UTF-8 file, in order. Fails before writing " +
    "when any replacement is missing or ambiguous. The file must have been read with read_file in this " +
    "session and be unchanged since (in the disposable workload only the read is checked); do not " +
    "include read_file's line-number prefixes in the text.";
  readonly inputSchema = MultiEditInputSchema;

  protected async executeTyped(
    input: z.infer<typeof MultiEditInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const prepared = await this.prepareTextEdit(input, input.path, ctx, (transport, target) =>
      transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.patch",
        brokerFilePayload({ path: target, replacements: input.replacements }),
        transport.correlationAuthority,
        ctx.abortSignal,
      ));
    if ("result" in prepared) return prepared.result;
    const { target, current } = prepared;
    let next = current;
    let totalReplacements = 0;
    for (const [index, replacement] of input.replacements.entries()) {
      const replaced = replaceExact(next, replacement);
      if (replaced.next === undefined) {
        return replacementError(`multi_edit replacement ${index + 1}`, target, replaced.occurrences);
      }
      totalReplacements += replacement.replaceAll ? replaced.occurrences : 1;
      next = replaced.next;
    }

    const written = await atomicTextWrite(target, next, ctx.fileTargetSeal);
    await recordOwnWrite(prepared.sessionId, target, next, undefined, written);
    const details = {
      path: target,
      replacements: totalReplacements,
      ...(await storeWriteDiff(ctx, current, next) ? { hasSidecar: true } : {}),
    };
    return { output: JSON.stringify({ ...details, ...await editReadBack(target, current, next) }), isError: false, metadata: details };
  }
}

type PlannedPatchChange =
  | { readonly kind: "add"; readonly path: string; readonly content: string }
  | { readonly kind: "delete"; readonly path: string }
  | {
      readonly kind: "update";
      readonly path: string;
      readonly destination: string;
      readonly content: string;
    };

const PATCH_CHANGE_LETTER = { add: "A", delete: "D", update: "M" } as const;

export class ApplyPatchTool extends FileTool<typeof ApplyPatchInputSchema> {
  readonly name = "apply_patch";
  readonly unattendedEffect = "safe";
  readonly description =
    "Add, update, move or delete one or more UTF-8 text files with a single patch. Every section is " +
    "validated before any file is written. Files being updated or deleted must have been read with " +
    "read_file in this session and be unchanged since. Paths are absolute or relative to the session cwd. " +
    "Not available in the disposable workload.";
  readonly inputSchema = ApplyPatchInputSchema;
  override readonly category: ToolCategory = "write";
  override readonly pathFields: readonly string[] = [`patch${PATCH_ENVELOPE_PATH_FIELD_SUFFIX}`];

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    const operations = this.parseOrThrow(this.requireStringField(input, "patch"));
    const paths = patchOperationPaths(operations)
      .map((path) => this.resolveApprovalPath(path, ctx))
      .sort();
    return JSON.stringify({ operation: this.name, paths });
  }

  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    const operations = this.parseOrThrow(this.requireStringField(input, "patch"));
    const paths = [...new Set(patchOperationPaths(operations)
      .map((path) => this.resolveApprovalPath(path, ctx)))].sort();
    if (paths.length === 1 && operations.every((operation) => operation.kind !== "delete")) {
      return { kind: "path", path: paths[0]! };
    }
    return { kind: "paths", paths };
  }

  private parseOrThrow(patch: string): readonly PatchFileOperation[] {
    const parsed = parsePatchEnvelope(patch);
    if (!parsed.ok) throw new Error(`apply_patch: invalid patch: ${parsed.error}`);
    return parsed.operations;
  }

  protected async executeTyped(
    input: z.infer<typeof ApplyPatchInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    if (transport.kind === "broker") {
      return brokerFailureResult(
        "apply_patch is not available in the disposable workload; use multi_edit, edit_file or write_file",
      );
    }
    const parsed = parsePatchEnvelope(input.patch);
    if (!parsed.ok) return toolError(`apply_patch: invalid patch: ${parsed.error}`);

    const planned: PlannedPatchChange[] = [];
    const touched = new Set<string>();
    // Resolve file identity so symlink and case aliases cannot bypass duplicate-section checks.
    const claim = async (path: string): Promise<ToolErrorResult | null> => {
      const key = await fileReadKey(path);
      if (touched.has(key)) {
        return toolError(`apply_patch: ${path} appears in more than one section; combine them into one`);
      }
      touched.add(key);
      return null;
    };
    for (const operation of parsed.operations) {
      const target = this.resolvePath(operation.path, ctx);
      const blocked = this.ensureAllowed(target, ctx, "write");
      if (blocked) return blocked;
      const duplicate = await claim(target);
      if (duplicate) return duplicate;
      const existing = await statExistingPath(target);
      if (!existing.ok) return existing.error;

      if (operation.kind === "add") {
        if (existing.value !== null) {
          return toolError(`apply_patch: cannot add ${target}: it already exists; use '*** Update File:'`);
        }
        planned.push({ kind: "add", path: target, content: operation.content });
        continue;
      }
      if (existing.value === null || !existing.value.isFile()) {
        return toolError(`apply_patch: ${target} is not an existing regular file`);
      }
      if (operation.kind === "delete") {
        const { sha256 } = await hashAndCountLines(target);
        const fresh = await requireFreshRead(this.name, target, ctx, {
          sha256,
          mtimeMs: existing.value.mtimeMs,
        });
        if (!fresh.ok) return fresh.error;
        planned.push({ kind: "delete", path: target });
        continue;
      }

      let destination = target;
      if (operation.moveTo !== null) {
        destination = this.resolvePath(operation.moveTo, ctx);
        const destinationBlocked = this.ensureAllowed(destination, ctx, "write");
        if (destinationBlocked) return destinationBlocked;
        if (destination !== target) {
          const destinationDuplicate = await claim(destination);
          if (destinationDuplicate) return destinationDuplicate;
          const destinationStat = await statExistingPath(destination);
          if (!destinationStat.ok) return destinationStat.error;
          if (destinationStat.value !== null) {
            return toolError(`apply_patch: cannot move ${target} to ${destination}: the destination exists`);
          }
        }
      }
      if (existing.value.size > MAX_TEXT_FILE_BYTES) {
        return toolError(`apply_patch refused large file > ${MAX_TEXT_FILE_BYTES} bytes: ${target}`);
      }
      if (await isBinaryFile(target)) {
        return toolError(`apply_patch refused binary file: ${target}`);
      }
      const bytes = await readFile(target);
      const fresh = await requireFreshRead(this.name, target, ctx, {
        sha256: sha256Hex(bytes),
        mtimeMs: existing.value.mtimeMs,
      });
      if (!fresh.ok) return fresh.error;
      const applied = applyPatchChunks(bytes.toString("utf8"), operation.chunks);
      if (!applied.ok) return toolError(`apply_patch: ${target}: ${applied.error}`);
      planned.push({ kind: "update", path: target, destination, content: applied.content });
    }

    const sessionId = sessionIdOf(ctx);
    const summary: string[] = [];
    let seal = ctx.fileTargetSeal;
    for (const change of planned) {
      if (change.kind === "delete") {
        if (sessionId !== undefined) forgetFileRead(sessionId, await fileReadKey(change.path));
        await unlinkProjectFile(change.path, seal);
        seal = seal?.afterMutation?.(change.path) ?? seal;
        summary.push(`${PATCH_CHANGE_LETTER.delete} ${change.path}`);
        continue;
      }
      const written = change.kind === "add" ? change.path : change.destination;
      seal?.verify();
      assertProjectWritePath(written);
      await mkdir(dirname(written), { recursive: true });
      const identity = await atomicTextWrite(written, change.content, seal);
      seal = seal?.afterMutation?.(written) ?? seal;
      if (change.kind === "update" && change.destination !== change.path) {
        if (sessionId !== undefined) forgetFileRead(sessionId, await fileReadKey(change.path));
        await unlinkProjectFile(change.path, seal);
        seal = seal?.afterMutation?.(change.path) ?? seal;
      }
      if (sessionId !== undefined) await recordOwnWrite(sessionId, written, change.content, undefined, identity);
      summary.push(
        change.kind === "update" && change.destination !== change.path
          ? `${PATCH_CHANGE_LETTER.update} ${change.path} -> ${change.destination}`
          : `${PATCH_CHANGE_LETTER[change.kind]} ${written}`,
      );
    }
    return {
      output: `Applied patch:\n${summary.join("\n")}`,
      isError: false,
      metadata: {
        paths: planned.map((change) => change.kind === "update" ? change.destination : change.path),
      },
    };
  }
}

export class MoveFileTool extends FileTool<typeof MoveFileInputSchema> {
  readonly name = "move_file";
  readonly unattendedEffect = "safe";
  readonly description =
    "Move or rename a regular file within the workspace. Parent directories are created automatically.";
  readonly inputSchema = MoveFileInputSchema;
  override readonly category: ToolCategory = "write";
  override readonly pathFields = ["sourcePath", "destinationPath"] as const;

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    const source = this.resolveApprovalPath(this.requireStringField(input, "sourcePath"), ctx);
    const destination = this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx);
    return `source:${source}:destination:${destination}`;
  }

  // An approved plain move must never authorize overwriting an existing destination.
  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return {
      kind: "transfer",
      sourcePath: this.resolveApprovalPath(this.requireStringField(input, "sourcePath"), ctx),
      destinationPath: this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx),
      overwrite: (input as Record<string, unknown>).overwrite === true,
    };
  }

  protected async executeTyped(
    input: z.infer<typeof MoveFileInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolvedSource = this.resolveExecutionPath(input.sourcePath, ctx, transport);
    if (!resolvedSource.ok) return resolvedSource.error;
    const resolvedDestination = this.resolveExecutionPath(input.destinationPath, ctx, transport);
    if (!resolvedDestination.ok) return resolvedDestination.error;
    const source = resolvedSource.value;
    const destination = resolvedDestination.value;
    if (transport.kind === "broker") {
      await markCodeCheckpointUnavailable();
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.move",
        brokerFilePayload({
          sourcePath: source,
          destinationPath: destination,
          overwrite: input.overwrite,
        }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    const sourceBlocked = this.ensureAllowed(source, ctx, "write");
    if (sourceBlocked) return sourceBlocked;
    const destinationBlocked = this.ensureAllowed(destination, ctx, "write");
    if (destinationBlocked) return destinationBlocked;

    const sourceStat = await statFile(source);
    if (!sourceStat.ok) return sourceStat.error;
    if (!sourceStat.value.isFile()) {
      return toolError(`move_file requires a regular source file: ${source}`);
    }
    let moved: WrittenFileIdentity | undefined;
    const effects = [
      { path: source, content: null },
      { path: destination, copyFrom: source },
    ];
    // Bind the original file before checkpoint capture. The exclusive rename must move this inode.
    let original: FileHandle | undefined;
    const move = async (recordEffect?: (path: string) => void): Promise<ToolExecutionResult> => {
      ctx.fileTargetSeal?.verify();
      assertProjectWritePath(source);
      assertProjectWritePath(destination);
      await mkdir(dirname(destination), { recursive: true });
      ctx.fileTargetSeal?.verify();
      if (input.overwrite) {
        const destinationStat = await statExistingPath(destination);
        if (!destinationStat.ok) return destinationStat.error;
        if (destinationStat.value && !destinationStat.value.isFile()) {
          return toolError(`move_file destination is not a regular file: ${destination}`);
        }
        // The rename moves the inode this descriptor holds; a source replaced before the rename moves another file,
        // which the evidence then refuses.
        ctx.fileTargetSeal?.verify();
        const held = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          moved = writtenFileIdentity(await held.stat({ bigint: true }));
          noteOwnedWrite(destination, moved);
          ctx.fileTargetSeal?.verify();
          await rename(source, destination);
          recordEffect?.(source);
          recordEffect?.(destination);
        } finally { await held.close(); }
      } else if (process.platform === "win32") {
        // copyFile creates the destination without a descriptor Ave holds, so the evidence records no identity.
        const copied = await noClobberWindowsMove(source, destination, recordEffect, ctx.fileTargetSeal);
        if (!copied.ok) return copied.error;
        noteOwnedWrite(destination, undefined);
      } else {
        if (!original) return toolError("move_file has no bound source.");
        const info = await original.stat({ bigint: true });
        const identity = writtenFileIdentity(info);
        if (!identity || identity.birthtimeNs <= 0n || (process.platform === "linux" && reportedBirthTimeNs(info) === undefined)) {
          return toolError("move_file could not verify the source identity.");
        }
        const failure = await this.movePosixFileExclusively(source, destination, identity, ctx);
        if (failure) return failure;
        moved = identity;
        noteOwnedWrite(destination, moved);
      }
      return {
        output: JSON.stringify({ sourcePath: source, destinationPath: destination, ...await this.leftBeside(source, ctx) }),
        isError: false,
        metadata: { sourcePath: source, destinationPath: destination },
      };
    };
    if (!input.overwrite && process.platform !== "win32") {
      if (process.platform !== "darwin" && process.platform !== "linux") return toolError("Exclusive file moves are not supported on this host.");
      if (process.platform === "linux") await prepareBirthTimeProbe();
      ctx.fileTargetSeal?.verify();
      try {
        original = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch {
        return toolError("move_file could not open the regular source file without following links.");
      }
    }
    let result: ToolExecutionResult;
    try {
      result = await (process.platform === "win32"
        ? checkpointFileMutation(effects, { run: move }, ctx.fileTargetSeal)
        : checkpointFileMutation(effects, move));
    } finally { await original?.close(); }
    const sessionId = sessionIdOf(ctx);
    if (sessionId !== undefined && !result.isError) await terminalFileEvidence.recordWrite(sessionId, destination, undefined, moved);
    return result;
  }

  /** The last few entries of the folder a file was moved out of. Left out when a listing of the folder would hold one of them back. */
  private async leftBeside(source: string, ctx: ToolExecutionContext): Promise<{ leftInSourceFolder?: string[] }> {
    const folder = dirname(source);
    try {
      const count = (await readdir(folder)).length;
      if (count > MAX_LEFT_ENTRIES_SHOWN || this.ensureAllowed(folder, ctx, "read")) return {};
      const listed = await listEntries(folder, 1, count + 1);
      if (!listed.ok || listed.value.truncated || listed.value.entries.length !== count) return {};
      return { leftInSourceFolder: listed.value.entries.map(entry => entry.relativePath) };
    } catch { return {}; }
  }

  private async movePosixFileExclusively(
    source: string, destination: string, identity: WrittenFileIdentity, ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult | null> {
    const [from, to] = await Promise.all([moveParentDirectory(source), moveParentDirectory(destination)]);
    const conflict = () => toolError(`move_file destination exists or changed: ${destination}`);
    const crossVolume = () => toolError("move_file cannot move between volumes without copying.");
    if (identity.dev !== to.dev) return crossVolume();
    const signal = ctx.abortSignal ?? new AbortController().signal;
    let blocked: ToolExecutionResult | null = null;
    const proceed = () => {
      ctx.fileTargetSeal?.verify();
      for (const path of [join(from.path, basename(source)), join(to.path, basename(destination))]) {
        blocked = this.ensureAllowed(path, ctx, "write");
        if (blocked) return false;
      }
      return !signal.aborted;
    };
    try {
      const files = heldFileOperations(process.platform === "darwin" ? getHostResources().resourcePath : "");
      const outcome = await files.move(from, basename(source), to, basename(destination), proceed, signal, {
        dev: identity.dev, ino: identity.ino, evidence: { class: "birth", value: String(identity.birthtimeNs) },
      });
      if (outcome === "committed") return null;
      if (outcome === "replace") return conflict();
      if (outcome === "cross-volume") return crossVolume();
      return blocked ?? toolError("move_file cancelled.");
    } catch (error) {
      if (error instanceof HeldDirectoryRefusedError) {
        return error.refusal === "target" ? conflict() : toolError("move_file source or directory identity changed.");
      }
      if (error instanceof HeldFileHelperUnavailableError && error.passed) {
        return toolError("move_file outcome unknown. Check both paths before retrying.");
      }
      if (error instanceof TargetIdentityChangedError) throw error;
      return toolError("move_file could not perform an exclusive rename on this host.");
    }
  }
}

export class CopyPathTool extends FileTool<typeof CopyPathInputSchema> {
  readonly name = "copy_path";
  readonly unattendedEffect = "safe";
  readonly description =
    "Copy a regular binary/text file or a complete directory tree to a new destination within admitted workspace roots. The destination parent must exist; existing destinations, links and special entries are rejected. Uses owner-only POSIX mode bits where supported and preserves the source owner's executable bit; does not copy ACLs. The destination may be visible during work; success means the complete copy finished.";
  readonly inputSchema = CopyPathInputSchema;
  override readonly category: ToolCategory = "write";
  override readonly pathFields = ["sourcePath", "destinationPath"] as const;
  override readonly awaitCancellationSettlement = true as const;

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    return JSON.stringify({
      operation: this.name,
      sourcePath: this.resolveApprovalPath(this.requireStringField(input, "sourcePath"), ctx),
      destinationPath: this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx),
    });
  }

  // Strict schema forbids overwrite of existing destinations.
  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return {
      kind: "transfer",
      sourcePath: this.resolveApprovalPath(this.requireStringField(input, "sourcePath"), ctx),
      destinationPath: this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx),
      overwrite: false,
    };
  }

  protected async executeTyped(
    input: z.infer<typeof CopyPathInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolvedSource = this.resolveExecutionPath(input.sourcePath, ctx, transport);
    if (!resolvedSource.ok) return resolvedSource.error;
    const resolvedDestination = this.resolveExecutionPath(input.destinationPath, ctx, transport);
    if (!resolvedDestination.ok) return resolvedDestination.error;
    const sourcePath = resolvedSource.value;
    const destinationPath = resolvedDestination.value;
    if (transport.kind === "broker") {
      await markCodeCheckpointUnavailable();
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.copy",
        brokerFilePayload({ sourcePath, destinationPath }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    const checkpointSupported = await isFileCopyCheckpointSupported(sourcePath, ctx.cwd);
    ctx.fileTargetSeal?.verify();
    const expectedSource = checkpointSupported ? await lstat(sourcePath, { bigint: true }) : undefined;
    const transfer = async (recordEffect?: RecordCheckpointEffect) => {
      ctx.fileTargetSeal?.verify();
      assertProjectWritePath(sourcePath);
      assertProjectWritePath(destinationPath);
      const result = await copyPath({ sourcePath, destinationPath }, ctx, {
        requireRegularSource: checkpointSupported,
        expectedSource,
        assertPath: assertProjectWritePath,
      });
      if (result.ok || result.cleanup === "incomplete") {
        recordEffect?.(destinationPath, { localityFailed: !result.ok && result.localityFailed });
      }
      return fileTransferExecutionResult(result);
    };
    if (checkpointSupported) {
      const effects = [{ path: destinationPath, copyFrom: sourcePath }];
      return process.platform === "win32"
        ? checkpointFileMutation(effects, { run: transfer }, ctx.fileTargetSeal)
        : checkpointFileMutation(effects, transfer);
    }
    await markCodeCheckpointUnavailable();
    return transfer();
  }
}

export class ExtractArchiveTool extends FileTool<typeof ExtractArchiveInputSchema> {
  readonly name = "extract_archive";
  readonly onDemand = {
    when: t("be_onDemand.extract_archive"),
    searchWords: "unpack extract decompress uncompress tar tgz gz archive compressed 압축 압축파일 풀어 풀기 해제 unzip unpacking download 압축해제 풀어서 내려받은 다운로드",
  };
  readonly unattendedEffect = "safe";
  readonly description =
    "Extract a tar or gzip-compressed tar archive to a new directory within admitted workspace roots. The destination parent must exist. Rejects existing destinations, unsafe paths, links, unsupported entries and malformed archives. ZIP and archive creation are unsupported. Uses owner-only POSIX mode bits where supported and preserves only each file member's owner executable bit; does not copy ACLs. Success means the complete archive was processed without skipped members.";
  readonly inputSchema = ExtractArchiveInputSchema;
  override readonly category: ToolCategory = "write";
  override readonly pathFields = ["archivePath", "destinationPath"] as const;
  override readonly awaitCancellationSettlement = true as const;

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    return JSON.stringify({
      operation: this.name,
      archivePath: this.resolveApprovalPath(this.requireStringField(input, "archivePath"), ctx),
      destinationPath: this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx),
      formats: ["tar", "tar.gz"],
    });
  }

  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return {
      kind: "transfer",
      sourcePath: this.resolveApprovalPath(this.requireStringField(input, "archivePath"), ctx),
      destinationPath: this.resolveApprovalPath(this.requireStringField(input, "destinationPath"), ctx),
      overwrite: false,
    };
  }

  protected async executeTyped(
    input: z.infer<typeof ExtractArchiveInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolvedArchive = this.resolveExecutionPath(input.archivePath, ctx, transport);
    if (!resolvedArchive.ok) return resolvedArchive.error;
    const resolvedDestination = this.resolveExecutionPath(input.destinationPath, ctx, transport);
    if (!resolvedDestination.ok) return resolvedDestination.error;
    const archivePath = resolvedArchive.value;
    const destinationPath = resolvedDestination.value;
    if (transport.kind === "broker") {
      await markCodeCheckpointUnavailable();
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.extract",
        brokerFilePayload({ archivePath, destinationPath }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    await markCodeCheckpointUnavailable();
    ctx.fileTargetSeal?.verify();
    let archiveFormat: ArchiveFormat | undefined;
    const result = await runOwnedTransfer({
      sourcePath: archivePath,
      destinationPath,
      destinationKind: "directory",
    }, ctx, async (session) => {
      const source = await session.openSourceFile(session.sourcePath);
      archiveFormat = (await consumeTarArchive(source, session.sink, {
        signal: session.signal,
        limits: session.limits,
      })).format;
    });
    if (result.ok) {
      if (archiveFormat === undefined) {
        throw new Error("extract_archive completed without a recognized archive format");
      }
      result.summary.archiveFormat = archiveFormat;
    }
    return fileTransferExecutionResult(result);
  }
}

function fileTransferExecutionResult(result: TransferResult): ToolExecutionResult {
  const output = result.ok ? result : {
    ok: false,
    cleanup: result.cleanup,
    code: result.code,
    ...(result.residualPaths ? { residualPaths: result.residualPaths } : {}),
    message: result.message,
    ...(result.cleanupErrors ? { cleanupErrors: result.cleanupErrors } : {}),
  };
  return { output: JSON.stringify(output), isError: !result.ok };
}

export class DeleteFileTool extends FileTool<typeof DeleteFileInputSchema> {
  readonly name = "delete_file";
  readonly unattendedEffect = "safe";
  readonly description = "Delete a regular file from the workspace.";
  readonly inputSchema = DeleteFileInputSchema;
  override readonly category: ToolCategory = "write";

  approvalCacheKey(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): string {
    return `path:${this.resolveApprovalPath(this.requireStringField(input, "path"), ctx)}`;
  }

  approvalMemoryScope(input: unknown, ctx?: Pick<ToolExecutionContext, "cwd">): ApprovalMemoryScope {
    return { kind: "path", path: this.resolveApprovalPath(this.requireStringField(input, "path"), ctx) };
  }

  protected async executeTyped(
    input: z.infer<typeof DeleteFileInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const transport = await this.executionTransport(input, ctx);
    if (transport.kind === "failure") return transport.result;
    const resolved = this.resolveExecutionPath(input.path, ctx, transport);
    if (!resolved.ok) return resolved.error;
    const target = resolved.value;
    if (transport.kind === "broker") {
      await markCodeCheckpointUnavailable();
      return transport.runtime.executeBrokeredWorkloadRequest(
        transport.capability,
        "file.delete",
        brokerFilePayload({ path: target }),
        transport.correlationAuthority,
        ctx.abortSignal,
      );
    }
    const blocked = this.ensureAllowed(target, ctx, "write");
    if (blocked) return blocked;

    const fileStat = await statFile(target);
    if (!fileStat.ok) return fileStat.error;
    if (!fileStat.value.isFile()) {
      return toolError(`delete_file requires a regular file: ${target}`);
    }
    ctx.fileTargetSeal?.verify();
    await unlinkProjectFile(target, ctx.fileTargetSeal);
    return {
      output: JSON.stringify({ path: target, deleted: true }),
      isError: false,
      metadata: { path: target, deleted: true },
    };
  }
}

const canonicalFileToolConstructors = new Set<Function>([
  ReadFileTool,
  ViewImageTool,
  ReadDocumentTool,
  OpenDocumentTool,
  ListFilesTool,
  GlobFilesTool,
  GrepFilesTool,
  WriteFileTool,
  EditFileTool,
  MultiEditTool,
  ApplyPatchTool,
  CopyPathTool,
  ExtractArchiveTool,
  MoveFileTool,
  DeleteFileTool,
]);

export function createFileTools(): Tool[] {
  return [
    new ReadFileTool(),
    new ViewImageTool(),
    new ReadDocumentTool(),
    new OpenDocumentTool(),
    new ListFilesTool(),
    new GlobFilesTool(),
    new GrepFilesTool(),
    new WriteFileTool(),
    new EditFileTool(),
    new MultiEditTool(),
    new ApplyPatchTool(),
    new CopyPathTool(),
    new ExtractArchiveTool(),
    new MoveFileTool(),
    new DeleteFileTool(),
  ];
}

export type CanonicalFileTool =
  | ReadFileTool
  | ViewImageTool
  | ReadDocumentTool
  | OpenDocumentTool
  | ListFilesTool
  | GlobFilesTool
  | GrepFilesTool
  | WriteFileTool
  | EditFileTool
  | MultiEditTool
  | ApplyPatchTool
  | CopyPathTool
  | ExtractArchiveTool
  | MoveFileTool
  | DeleteFileTool;

// Host-created object identity is authoritative, never the tool name.
export function isCanonicalFileTool(tool: unknown): tool is CanonicalFileTool {
  return typeof tool === "object" && tool !== null && canonicalFileTools.has(tool);
}

// Hash and mint grants from canonical-schema output so defaults and unknown-key handling match execution.
export function normalizeCanonicalFileToolInput(tool: unknown, rawInput: unknown): unknown {
  if (!isCanonicalFileTool(tool)) {
    throw new Error("Canonical file tool input requires a host-created file tool");
  }
  return tool.inputSchema.parse(rawInput);
}

async function statFile(path: string): Promise<Result<Stats>> {
  try {
    return { ok: true, value: await stat(path) };
  } catch (err) {
    return { ok: false, error: toolError(`File stat failed: ${(err as Error).message}`) };
  }
}

async function statExistingPath(path: string): Promise<Result<Stats | null>> {
  try {
    return { ok: true, value: await stat(path) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, value: null };
    }
    return { ok: false, error: toolError(`File stat failed: ${(err as Error).message}`) };
  }
}

interface ListedEntry {
  path: string;
  relativePath: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
}

async function listEntries(
  root: string,
  depth: number,
  limit: number,
  seal?: TargetSeal,
  stop?: WalkStop,
): Promise<Result<{ entries: ListedEntry[]; truncated: boolean; stoppedAt?: string; skippedUnreadable: SkippedUnreadable }>> {
  try {
    seal?.verify();
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) {
      return { ok: false, error: toolError(`list_files requires a directory: ${root}`) };
    }
    const entries: ListedEntry[] = [];
    const state = newWalkState(undefined, stop);
    const secretRoot = process.platform === "win32" ? undefined : sensitiveFilePattern(root) !== null;
    await walk(root, root, depth, limit, entries, { filesOnly: false, secretRoot, skip: createStageWorkspacesSkip(root), seal }, state);
    seal?.verify();
    const truncated = entries.length >= limit || state.truncated;
    return { ok: true, value: { entries, truncated, stoppedAt: state.stoppedAt, skippedUnreadable: state.skipped } };
  } catch (err) {
    return { ok: false, error: toolError(`list_files failed: ${(err as Error).message}`) };
  }
}

/**
 * The patterns the `{a,b}` groups of `pattern` stand for, or undefined when they are too many. Braces that do not pair up or hold no
 * comma are text, and so is an escaped brace or comma. On Windows a backslash separates folders and escapes nothing.
 */
export function globAlternatives(pattern: string): string[] | undefined {
  const tokens = pattern.match(process.platform === "win32" ? /[{},]|[^{},]+/g : /\\[{},]|[{},]|[^\\{},]+|\\/g) ?? [];
  const syntax = new Set<number>();
  const open: { at: number; commas: number[] }[] = [];
  for (const [at, token] of tokens.entries()) {
    if (token === "{") open.push({ at, commas: [] });
    else if (token === ",") open.at(-1)?.commas.push(at);
    else if (token === "}") {
      const group = open.pop();
      if (group?.commas.length) for (const mark of [group.at, ...group.commas, at]) syntax.add(mark);
    }
  }

  // Each open group holds the alternatives it has completed; `current` is the one being read. Nothing grows past the limit first.
  const groups: { before: string[]; done: string[] }[] = [];
  let current = [""];
  for (const [at, token] of tokens.entries()) {
    if (!syntax.has(at)) {
      const text = token.replace(/^\\(?=[{},]$)/, "");
      current = current.map(prefix => prefix + text);
    } else if (token === "{") {
      groups.push({ before: current, done: [] });
      current = [""];
    } else {
      const group = groups.at(-1);
      if (group === undefined) continue;
      group.done = [...group.done, ...current];
      current = [""];
      if (group.before.length * group.done.length > MAX_GLOB_ALTERNATIVES) return undefined;
      if (token === "}") {
        groups.pop();
        current = group.before.flatMap(prefix => group.done.map(alternative => prefix + alternative));
      }
    }
  }
  const unique = [...new Set(current)];
  const chars = unique.reduce((sum, each) => sum + each.length, 0);
  return unique.length > 1 && chars > MAX_GLOB_ALTERNATIVE_CHARS ? undefined : unique;
}

export async function collectFiles(
  root: string,
  request: { pattern: string; limit: number },
  seal?: TargetSeal,
  stop?: WalkStop,
): Promise<Result<{ base: string; files: ListedEntry[]; truncated: boolean; stoppedAt?: string; skippedUnreadable: SkippedUnreadable }>> {
  const { limit } = request;
  const patterns = globAlternatives(request.pattern);
  if (patterns === undefined) {
    return { ok: false, error: toolError(
      `file search pattern has too many brace alternatives (at most ${MAX_GLOB_ALTERNATIVES}, ${MAX_GLOB_ALTERNATIVE_CHARS} characters together): use * or search in several calls`,
    ) };
  }
  // One expression for one walk: a file that several alternatives match is still found once, in folder order.
  const glob = new RegExp(patterns.map(pattern => globToRegExp(pattern).source).join("|"));
  try {
    seal?.verify();
    const rootStat = await stat(root);
    seal?.verify();
    const files: ListedEntry[] = [];
    const state = newWalkState(undefined, stop);
    if (state.withDrive(() => admissionDeniedFilePattern(root))) {
      return { ok: true, value: { base: root, files, truncated: false, skippedUnreadable: state.skipped } };
    }
    if (rootStat.isFile()) {
      const relativePath = root.split(sep).pop() ?? root;
      if (glob.test(relativePath)) files.push({
        path: root,
        relativePath,
        type: "file",
        size: rootStat.size,
        mtimeMs: rootStat.mtimeMs,
      });
    } else if (rootStat.isDirectory()) {
      const secretRoot = process.platform === "win32" ? undefined : sensitiveFilePattern(root) !== null;
      await walk(root, root, MAX_LIST_DEPTH, limit, files, { filesOnly: true, glob, secretRoot, skip: createStageWorkspacesSkip(root), seal }, state);
    } else {
      return { ok: false, error: toolError(`file search requires a file or directory: ${root}`) };
    }
    seal?.verify();
    // A file root is relative to its parent even when the pattern excludes the file.
    const base = rootStat.isFile() ? dirname(root) : root;
    return { ok: true, value: { base, files, truncated: files.length >= limit || state.truncated, stoppedAt: state.stoppedAt, skippedUnreadable: state.skipped } };
  } catch (err) {
    return { ok: false, error: toolError(`file search failed: ${(err as Error).message}`) };
  }
}

/** Paths below the root that a listing passed over because the OS refused them or they vanished mid-walk. */
interface SkippedUnreadable {
  count: number;
  /** Root-relative, at most `MAX_SKIPPED_PATHS_SHOWN`. */
  paths: string[];
}

interface WalkStop {
  signal?: AbortSignal;
  now?: () => number;
}

interface WalkState {
  withDrive: ReturnType<typeof createWindowsDriveOperation>;
  visited: number;
  scannedFiles: number;
  truncated: boolean;
  skipped: SkippedUnreadable;
  signal?: AbortSignal;
  outOfTime: () => boolean;
  /** The folder the walk was in when its time was up, root-relative. */
  stoppedAt?: string;
}

function newWalkState(withDrive = createWindowsDriveOperation(), { signal, now = () => performance.now() }: WalkStop = {}): WalkState {
  const start = now();
  return {
    withDrive, visited: 0, scannedFiles: 0, truncated: false, skipped: { count: 0, paths: [] }, signal,
    outOfTime: () => now() - start >= TOOL_TIMEOUT_POLICY.fileWalkMs,
  };
}

/** Asked before each folder read and each chunk: throws once the call was stopped, and ends the walk with what it has when its time is up. */
function walkEnds(root: string, current: string, state: WalkState): boolean {
  state.signal?.throwIfAborted();
  if (state.truncated) return true;
  if (!state.outOfTime()) return false;
  state.truncated = true;
  state.stoppedAt = normalizeRelativePath(relative(root, current)) || ".";
  return true;
}

/**
 * Like ripgrep, a path below the root that the OS refuses (EACCES/EPERM) or that disappears mid-walk (ENOENT) is skipped and
 * counted: one locked or deleted folder must not empty the whole listing. Anything else, and any failure at the root itself,
 * still throws, so the caller learns it read nothing.
 */
function skipUnreadable(err: unknown, root: string, path: string, state: WalkState): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  if (path === root || (code !== "EACCES" && code !== "EPERM" && code !== "ENOENT")) return false;
  state.skipped.count += 1;
  if (state.skipped.paths.length < MAX_SKIPPED_PATHS_SHOWN) state.skipped.paths.push(normalizeRelativePath(relative(root, path)));
  return true;
}

type BrokeredResult = ToolExecutionResult;

function malformedBrokerListing(operation: "file.list" | "file.glob", detail: string): ToolErrorResult {
  return {
    output: `Workload broker returned a malformed ${operation} result: ${detail}`,
    isError: true,
    metadata: { brokerContractViolation: operation },
  };
}

/** The broker answers `file.list` in JSON; the model gets the same text the local route returns. */
function renderBrokeredList(result: BrokeredResult, includeMtime: boolean): ToolExecutionResult {
  if (result.isError) return result;
  let raw: unknown;
  try {
    raw = JSON.parse(result.output);
  } catch (err) {
    return malformedBrokerListing("file.list", errorMessage(err));
  }
  const parsed = WorkloadFileListOutputSchema.safeParse(raw);
  if (!parsed.success) return malformedBrokerListing("file.list", parsed.error.issues[0]?.message ?? "invalid shape");
  const { path, entries, truncated, skippedUnreadable } = parsed.data;
  return {
    output: renderListFilesText({ root: path, entries, truncated, ...(skippedUnreadable ? { skippedUnreadable } : {}), includeMtime }),
    isError: false,
    metadata: { ...result.metadata, path, truncated, entryCount: entries.length },
  };
}

/** The broker answers `file.glob` with absolute guest paths; the model gets paths relative to the root. */
function renderBrokeredGlob(result: BrokeredResult): ToolExecutionResult {
  if (result.isError) return result;
  let raw: unknown;
  try {
    raw = JSON.parse(result.output);
  } catch (err) {
    return malformedBrokerListing("file.glob", errorMessage(err));
  }
  const parsed = WorkloadFileGlobOutputSchema.safeParse(raw);
  if (!parsed.success) return malformedBrokerListing("file.glob", parsed.error.issues[0]?.message ?? "invalid shape");
  const { path, pattern, matches, truncated, skippedUnreadable } = parsed.data;
  // A file root matches only itself, so its parent folder is the root the name is relative to.
  const base = matches.length === 1 && matches[0] === path ? posix.dirname(path) : path;
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const outside = matches.find((match) => !match.startsWith(prefix));
  if (outside !== undefined) return malformedBrokerListing("file.glob", "a match lies outside the search root");
  return {
    output: renderGlobFilesText({
      root: base,
      pattern,
      relativePaths: matches.map((match) => match.slice(prefix.length)),
      truncated,
      ...(skippedUnreadable ? { skippedUnreadable } : {}),
    }),
    isError: false,
    metadata: { ...result.metadata, path, pattern, matchCount: matches.length },
  };
}

async function walk(
  root: string,
  current: string,
  remainingDepth: number,
  limit: number,
  output: ListedEntry[],
  opts: { filesOnly: boolean; glob?: RegExp; secretRoot: boolean | undefined; skip: (path: string) => boolean; seal?: TargetSeal },
  state: WalkState,
): Promise<void> {
  if (output.length >= limit || remainingDepth < 1 || walkEnds(root, current, state)) return;
  let dirents: Dirent[];
  try {
    opts.seal?.verify();
    dirents = await readdir(current, { withFileTypes: true });
  } catch (err) {
    if (skipUnreadable(err, root, current, state)) return;
    throw err;
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const policy = createFilePathPolicy("read");
  // One locality decision per chunk shares the resolved policy anchors; a decision per entry re-resolved them every time.
  const judge = (paths: readonly string[]) => withLocalityDecision(() => {
    const secretRoot = opts.secretRoot ?? policy.sensitive(root) !== null;
    return paths.map(path => policy.admissionDenied(path) !== null || (!secretRoot && policy.sensitive(path) !== null) || opts.skip(path));
  });
  const enters = (dirent: Dirent) => dirent.isDirectory() && remainingDepth > 1 && !DEFAULT_SKIP_DIRS.has(dirent.name);
  let start = 0;
  while (start < dirents.length) {
    if (opts.glob && output.length >= limit) return;
    if (walkEnds(root, current, state)) return;
    // A chunk ends at the first folder the walk enters, so a verdict is never used after that walk's awaits.
    const limitEnd = Math.min(dirents.length, start + WALK_JUDGE_CHUNK);
    // Bound the batch by possible matches. Only readable files passing both judgments count below.
    let remaining = limit - output.length;
    const boundary = dirents.slice(start, limitEnd).findIndex(dirent => {
      if (enters(dirent)) return true;
      if (!opts.glob || remaining >= limitEnd - start || !dirent.isFile()) return false;
      if (opts.glob.test(normalizeRelativePath(relative(root, join(current, dirent.name))))) remaining--;
      return remaining === 0;
    });
    const end = boundary < 0 ? limitEnd : start + boundary + 1;
    const chunk = dirents.slice(start, end);
    const paths = chunk.map(dirent => join(current, dirent.name));
    // A pending drive lookup can outlive the folder's seal or the walk budget.
    // Start every stat from the turn that judged its spelling.
    const batch = await dispatchFileListing(current, state.signal, state.withDrive, () => {
      if (process.platform === "win32") {
        if (walkEnds(root, current, state)) return;
        opts.seal?.verify();
      }
      return judge(paths);
    }, async statted => {
      if (!statted) return;
      // A folder readable without search permission lists names the OS then refuses to stat.
      const stats = await Promise.all(paths.map((path, offset) => statted[offset] || chunk[offset]?.isFile() !== true
        ? undefined
        : stat(path).then(value => ({ value }), (error: unknown) => ({ error }))));
      return { statted, stats };
    });
    if (!batch) return;
    // Recheck after IO, then emit entries and start the last folder in this chunk
    // without yielding between the fresh decision and its use.
    await dispatchFileListing(current, state.signal, state.withDrive, () => {
      opts.seal?.verify();
      return judge(paths);
    }, passedOver => {
      for (const [offset, full] of paths.entries()) {
        const dirent = chunk[offset];
        if (dirent === undefined) break;
        if (output.length >= limit || state.truncated) return;
        state.visited += 1;
        if (state.visited > MAX_SCAN_ENTRIES) {
          state.truncated = true;
          return;
        }
        if (batch.statted[offset] || passedOver[offset]) continue;
        const type = dirent.isDirectory()
          ? "directory"
          : dirent.isFile()
            ? "file"
            : dirent.isSymbolicLink()
              ? "symlink"
              : "other";
        if (!opts.filesOnly || type === "file") {
          const entryStat = batch.stats[offset];
          if (entryStat !== undefined && "error" in entryStat) {
            if (skipUnreadable(entryStat.error, root, full, state)) continue;
            throw entryStat.error;
          }
          const relativePath = normalizeRelativePath(relative(root, full));
          if (opts.glob) {
            // The scan cap counts readable files, including nonmatches.
            state.scannedFiles++;
            if (state.scannedFiles >= MAX_SCAN_FILES) state.truncated = true;
            if (!opts.glob.test(relativePath)) continue;
          }
          output.push({
            path: full,
            relativePath,
            type,
            ...(entryStat ? { size: entryStat.value.size, mtimeMs: entryStat.value.mtimeMs } : {}),
          });
        }
        if (enters(dirent)) return walk(root, full, remainingDepth - 1, limit, output, opts, state);
      }
    });
    if (output.length >= limit || state.truncated) return;
    start = end;
  }
}

/** What a listing below `root` leaves out. Create and use it inside one locality decision: it answers for that decision only. */
export function createWalkJudge(root: string): (path: string) => boolean {
  const policy = createFilePathPolicy("read");
  const secretRoot = policy.sensitive(root) !== null;
  const skip = createStageWorkspacesSkip(root);
  return path => withLocalityDecision(() =>
    policy.admissionDenied(path) !== null || (!secretRoot && policy.sensitive(path) !== null) || skip(path));
}

/** Folders judged in one locality decision and opened in the same turn. */
const NAME_WALK_FOLDERS = 64;

interface NamedEntry {
  path: string;
  file: boolean;
  /** Folder levels left to list from here; 0 for a file and for a folder the walk does not enter. */
  depth: number;
  /** Set once the folder was read. */
  entries?: NamedEntry[];
}

/**
 * File names below `root` in the order, and with the limits, of `walk`. Every folder is judged right before it is opened, the
 * next ones in listing order together. Files are NOT judged, so a refused one counts towards the limit: whoever shows a file
 * judges it with `createWalkJudge`.
 */
export async function listFileNames(
  root: string,
  limit: number,
  { withDrive = createWindowsDriveOperation(), signal }: { withDrive?: ReturnType<typeof createWindowsDriveOperation>; signal?: AbortSignal } = {},
): Promise<{ files: Array<{ path: string; relativePath: string }>; truncated: boolean }> {
  const state = newWalkState(withDrive);
  const readFolders = (folders: readonly NamedEntry[]) => dispatchFileListing(root, signal, withDrive,
    () => {
      const judge = createWalkJudge(root);
      return folders.map(folder => judge(folder.path));
    },
    leftOut => Promise.all(folders.map(async (folder, index) => {
      folder.entries = [];
      if (leftOut[index]) return;
      try {
        const dirents = await readdir(folder.path, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        folder.entries = dirents.map(dirent => ({
          path: join(folder.path, dirent.name),
          file: dirent.isFile(),
          depth: dirent.isDirectory() && !DEFAULT_SKIP_DIRS.has(dirent.name) ? folder.depth - 1 : 0,
        }));
      } catch (err) {
        if (!skipUnreadable(err, root, folder.path, state)) throw err;
      }
    })));
  const files: string[] = [];
  // Entries still to list, the next one last. A folder is replaced by its entries, so the order is that of `walk`.
  const pending: NamedEntry[] = [{ path: root, file: false, depth: MAX_LIST_DEPTH }];
  const nextFolders = () => {
    const found: NamedEntry[] = [];
    const visit = (entry: NamedEntry): void => {
      if (found.length >= NAME_WALK_FOLDERS || entry.depth < 1) return;
      if (entry.entries === undefined) found.push(entry);
      else for (const below of entry.entries) visit(below);
    };
    for (let index = pending.length - 1; index >= 0 && found.length < NAME_WALK_FOLDERS; index--) {
      const entry = pending[index];
      if (entry) visit(entry);
    }
    return found;
  };
  try {
    for (let entry = pending.at(-1); entry !== undefined; entry = pending.at(-1)) {
      if (entry.depth > 0 && entry.entries === undefined) await readFolders(nextFolders());
      pending.pop();
      // The root is not an entry of the walk.
      if (entry.path !== root && ++state.visited > MAX_SCAN_ENTRIES) {
        state.truncated = true;
        break;
      }
      if (entry.file) {
        files.push(entry.path);
        if (files.length >= limit) {
          state.truncated = true;
          break;
        }
      }
      for (const below of entry.entries?.toReversed() ?? []) pending.push(below);
    }
  } catch {
    // An unreadable root or a cancelled search lists nothing.
    return { files: [], truncated: false };
  }
  return { files: files.map(path => ({ path, relativePath: normalizeRelativePath(relative(root, path)) })), truncated: state.truncated };
}

async function moveParentDirectory(entry: string): Promise<HeldDirectory> {
  const path = await realpath(dirname(entry));
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory()) throw new TargetIdentityChangedError();
  return { path, dev: info.dev, ino: info.ino };
}

async function noClobberWindowsMove(
  source: string,
  destination: string,
  recordEffect?: (path: string) => void,
  seal?: TargetSeal,
): Promise<Result<null>> {
  try {
    seal?.verify();
    recordEffect?.(destination);
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    (seal?.afterMutation?.(destination) ?? seal)?.verify();
    await unlink(source);
    recordEffect?.(source);
    return { ok: true, value: null };
  } catch (err) {
    if (process.platform === "win32") rethrowLocalityFailure(err);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return { ok: false, error: toolError(`move_file destination exists; set overwrite=true to replace: ${destination}`) };
    }
    return { ok: false, error: toolError(`move_file failed: ${(err as Error).message}`) };
  }
}

function normalizeRelativePath(path: string): string {
  return path.split(sep).join("/");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

function temporaryWritePath(target: string): string {
  return `${target}.ave-tmp-${process.pid}-${randomUUID()}`;
}

/** Writes `content` to `target` through a temporary file, returning the identity its own descriptor saw. */
async function atomicTextWrite(target: string, content: string, seal?: TargetSeal): Promise<WrittenFileIdentity | undefined> {
  if (process.platform !== "win32") {
    return checkpointFileMutation([{ path: target, content }], () => {
      assertProjectWritePath(target);
      return writePosixTextAtomically(target, content, seal);
    });
  }
  seal?.verify();
  return checkpointFileMutation([{ path: target, content }], {
    async run(recordEffect) {
      seal?.verify();
      assertProjectWritePath(target);
      return writeTextAtomically(target, content, recordEffect, seal);
    },
  }, seal);
}

function unlinkProjectFile(target: string, seal?: TargetSeal): Promise<void> {
  if (process.platform !== "win32") {
    return checkpointFileMutation([{ path: target, content: null }], () => {
      assertProjectWritePath(target);
      return unlink(target);
    });
  }
  return checkpointFileMutation([{ path: target, content: null }], {
    async run(recordEffect) {
      seal?.verify();
      assertProjectWritePath(target);
      await unlink(target);
      recordEffect(target);
    },
  }, seal);
}

async function writePosixTextAtomically(target: string, content: string, seal?: TargetSeal): Promise<WrittenFileIdentity | undefined> {
  const temp = temporaryWritePath(target);
  const beforeEffect = () => {
    seal?.verify();
    assertProjectWritePath(target);
  };
  return stagePosixText(target, temp, content, beforeEffect, async (staged, verify) => {
    const identity = writtenFileIdentity(staged);
    noteOwnedWrite(target, identity);
    await renameWithTransientRetry(temp, target, { verify });
    return identity;
  });
}

async function writeTextAtomically(
  target: string,
  content: string,
  recordEffect: (path: string) => void,
  seal?: TargetSeal,
): Promise<WrittenFileIdentity | undefined> {
  const windows = process.platform === "win32";
  const prepareEntry = () => {
    seal?.verify();
    if (seal === undefined) return target;
    if (windows && seal.entryFor !== undefined) {
      const entry = seal.entryFor(target);
      if (entry === undefined) throw new TargetIdentityChangedError();
      return entry;
    }
    return join(resolvePhysicalFilesystemPath(dirname(target), process.cwd(), 64), basename(target));
  };
  const entry = windows ? withLocalityDecision(prepareEntry) : prepareEntry();
  const temp = temporaryWritePath(entry);
  const windowsStage = windows && seal !== undefined ? openWindowsStagedWrite(temp) : undefined;
  const handle = windowsStage ? undefined : await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o666);
  let identity: WrittenFileIdentity | undefined;
  try {
    try {
      seal?.verify();
      if (windowsStage) {
        await windowsStage.write(content);
        identity = writtenFileIdentity(await windowsStage.stat());
      } else if (handle) {
        await handle.writeFile(content, "utf8");
        identity = writtenFileIdentity(await handle.stat({ bigint: true }));
      }
    } finally { await handle?.close(); }
    if (!windows) noteOwnedWrite(target, identity);
    await renameWithTransientRetry(temp, windows && seal?.entryFor !== undefined ? entry : target, seal);
    recordEffect(target);
  } catch (error) {
    if (!windows) {
      // Best effort cleanup: preserve the original write/rename failure.
      await unlink(temp).catch(() => {});
    } else {
      try {
        if (windowsStage) windowsStage.discard();
        else {
          rethrowLocalityFailure(error);
          await unlink(temp);
        }
      } catch (cleanupError) {
        if (cleanupError !== error) log.warn("Staged file cleanup failed: %s", errorMessage(cleanupError));
      }
    }
    throw error;
  } finally {
    if (windowsStage) await windowsStage.close().catch((error: unknown) => log.warn("Staged file close failed: %s", errorMessage(error)));
  }
  if (windows) noteOwnedWrite(target, identity);
  return identity;
}

// Tool writes use the shared asynchronous retry policy, distinct from synchronous and unattended budgets.
const TOOL_WRITE_RENAME_ATTEMPTS = 6;

async function renameWithTransientRetry(source: string, target: string, seal?: TargetSeal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    seal?.verify();
    try {
      await rename(source, target);
      return;
    } catch (err) {
      rethrowLocalityFailure(err);
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const retryable = code !== undefined
        && RENAME_FILE_LOCK_CODES.has(code)
        && attempt < TOOL_WRITE_RENAME_ATTEMPTS;
      if (!retryable) throw err;
      await sleep(transientFsLockDelayMs(attempt));
    }
  }
}

function toolError(output: string): ToolErrorResult {
  return { output, isError: true };
}
