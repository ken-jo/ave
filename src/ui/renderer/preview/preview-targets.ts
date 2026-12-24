import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { RenderHtmlPayload } from "../types.js";
import type { Attachment } from "../types/attachments.js";
import { extractFileEditDiff, type FileEditDiffData } from "../utils/file-diff.js";
import { parseRenderHtmlResult } from "../utils/html-preview.js";
import { getToolDisplayName } from "../utils/tool-display.js";
// The web-artifact vocabulary is shared with the tool activity lists on purpose: the
// Browser tab and the Tool Activity list are two views of ONE set of fetched
// pages, so both sides must classify web tools and extract URLs with the same
// code. A second local collector here is what made the Browser tab read "no web
// artifacts" while the activity list showed dozens of sources.
import {
  collectFileChanges,
  collectUrls,
  isBrowserTool,
  resolveTranscriptUrls,
} from "../utils/tool-activity.js";
import {
  READ_TOOL_PATTERN,
  TOOL_PATH_KEYS,
  extractPatchPaths,
  classifyFileChange,
  isGlobPattern,
  type FileChangeOperation,
} from "../utils/tool-input-paths.js";
import { displaySafeLabel } from "../../../shared/display-safe-text.js";
import { MCP_RESOURCE_URI_MAX_CHARS } from "../../../shared/mcp-resource-bounds.js";
import { parseGlobFilesText } from "../../../shared/file-listing-text.js";
import { isRecord } from "../../../shared/is-record.js";
import { formatBytes } from "../../../lib/turn-summary-format.js";
import { fileMentionReferenceLabel, parseFileMentionReferences, type FileMentionReference } from "../../../shared/file-mention-reference.js";

type ToolItem = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

type ChatPreviewKind =
  | "file"
  | "image"
  | "paste"
  | "html"
  | "diff"
  | "json"
  | "tool-result"
  | "url"
  | "plugin";

interface ChatPreviewTargetBase {
  id: string;
  kind: ChatPreviewKind;
  title: string;
  subtitle?: string;
  sourceLabel: string;
  createdOrder: number;
  toolUseId?: string;
  toolName?: string;
  status?: ToolItem["status"];
}

interface FilePreviewTarget extends ChatPreviewTargetBase {
  kind: "file";
  path: string;
  canOpenExternal: boolean;
  startLine?: number;
  endLine?: number;
  sourceTurnId?: string;
  workspaceRoot?: string;
  /**
   * Inline document text carried with the target (e.g. a Local Indexer search
   * hit's snippet/rawText). When present the file preview renders this text
   * through the progressive renderer registry (markdown/mermaid by extension)
   * instead of showing only the path. Path-only targets omit it.
   */
  inlineText?: string;
}

export function fileMentionPreviewTarget(reference: FileMentionReference, createdOrder = 0): FilePreviewTarget {
  return {
    id: `file-reference:${JSON.stringify([reference.path, reference.startLine, reference.endLine, reference.turnId, reference.hunkId ?? null])}`,
    kind: "file",
    title: fileMentionReferenceLabel(reference),
    sourceLabel: "reference",
    createdOrder,
    path: reference.path,
    startLine: reference.startLine,
    endLine: reference.endLine,
    sourceTurnId: reference.turnId,
    canOpenExternal: false,
  };
}

interface ImagePreviewTarget extends ChatPreviewTargetBase {
  kind: "image";
  path: string;
  dataUrl: string;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  canOpenExternal: boolean;
}

interface PastePreviewTarget extends ChatPreviewTargetBase {
  kind: "paste";
  text: string;
  lines: number;
  chars: number;
}

function htmlTargetId(toolUseId: string): string {
  return `html:${toolUseId}`;
}

/** A page opened from its card, wherever the conversation it is in is drawn. */
export function htmlPageTarget(toolUseId: string, payload: RenderHtmlPayload): HtmlPreviewTarget {
  return { id: htmlTargetId(toolUseId), kind: "html", title: payload.title ?? getToolDisplayName("render_html"), sourceLabel: "render_html", createdOrder: 0, toolUseId, payload };
}

export interface HtmlPreviewTarget extends ChatPreviewTargetBase {
  kind: "html";
  payload: RenderHtmlPayload;
}

interface DiffPreviewTarget extends ChatPreviewTargetBase {
  kind: "diff";
  path: string;
  diff: FileEditDiffData;
}

interface JsonPreviewTarget extends ChatPreviewTargetBase {
  kind: "json";
  value: unknown;
  raw: string;
}

interface ToolResultPreviewTarget extends ChatPreviewTargetBase {
  kind: "tool-result";
  raw: string;
  isStub: boolean;
}

interface UrlPreviewTarget extends ChatPreviewTargetBase {
  kind: "url";
  url: string;
  /** Disclose whether a URL came from tool input or third-party results; both still pass the same navigation gate. */
  origin: UrlTargetOrigin;
}

/**
 * `address` is the viewer's own: a URL typed into the browser tab's address
 * bar, or a browser tab they opened. It exists so those synthetic targets do
 * not have to claim one of the two transcript-derived provenances — a page the
 * user asked for by hand is neither an argument the model wrote nor a link some
 * result offered.
 */
type UrlTargetOrigin = "argument" | "result" | "address";

interface PluginPreviewTarget extends ChatPreviewTargetBase {
  kind: "plugin";
  serverId: string;
  resourceUri: string;
  slot?: "chat" | "sidebar" | "tool-result";
  height?: number;
  payload: NonNullable<ToolItem["uiPayload"]>;
}

export type ChatPreviewTarget =
  | FilePreviewTarget
  | ImagePreviewTarget
  | PastePreviewTarget
  | HtmlPreviewTarget
  | DiffPreviewTarget
  | JsonPreviewTarget
  | ToolResultPreviewTarget
  | UrlPreviewTarget
  | PluginPreviewTarget;

export interface WorkspaceFileItem {
  id: string;
  path: string;
  label: string;
  detail: string;
  sourceLabel: string;
  /** How the session touched the file; a change says what kind. */
  operation: "attachment" | "read" | "tool" | FileChangeOperation;
  previewTargetId?: string;
  canOpenExternal: boolean;
  status?: ToolItem["status"];
}

export interface ChatPreviewModel {
  targets: ChatPreviewTarget[];
  files: WorkspaceFileItem[];
}

const MAX_TEXT_PREVIEW_CHARS = 12_000;

function basename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const last = normalized.split("/").filter(Boolean).pop();
  return last ?? path;
}

function compactDetail(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return path;
  return `${parts[0]}/.../${parts.slice(-2).join("/")}`;
}

function isLikelyPath(value: string): boolean {
  if (/^https?:\/\//i.test(value)) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../") || value.startsWith("~")) return true;
  return /[\\/]/.test(value) && /\.[A-Za-z0-9]{1,12}$/.test(value);
}

/** Accept separatorless filenames only under path keys; whitespace and globs disqualify them so source prose cannot become
 * file targets. */
function isBareFilename(value: string): boolean {
  if (/\s/.test(value)) return false;
  return !/[\\/]/.test(value) && /\.[A-Za-z0-9]{1,12}$/.test(value);
}

function isToolResultStub(value: string): boolean {
  return value.startsWith("[tool_result stripped:") || value.startsWith("[tool_result truncated by host");
}

function trimPreviewText(value: string): string {
  if (value.length <= MAX_TEXT_PREVIEW_CHARS) return value;
  return `${value.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n\n[preview truncated: ${value.length - MAX_TEXT_PREVIEW_CHARS} chars hidden]`;
}

function collectPathStrings(value: unknown): string[] {
  const paths = new Set<string>();
  visitUnknown(value, (key, item) => {
    if (typeof item !== "string") return;
    // An `apply_patch` body names the files it writes only inside the patch
    // text; the call's own arguments do not list them. Without this branch the
    // activity list emits those paths and this side does not, so the row's
    // lookup against `targets` misses and the open falls to the dead-end
    // file-browser branch.
    if (key != null && key.toLowerCase() === "patch") {
      for (const patched of extractPatchPaths(item)) paths.add(patched);
      return;
    }
    // Glob patterns are tool arguments, never files — never a file target.
    if (isGlobPattern(item)) return;
    if (key != null && TOOL_PATH_KEYS.has(key.toLowerCase())) {
      // A path-keyed value may be a bare working-dir filename (no separator); accept it here where the key vouches for its role
      // as a path.
      if (isLikelyPath(item) || isBareFilename(item)) paths.add(item);
      return;
    }
    if (isLikelyPath(item)) paths.add(item);
  });
  return [...paths];
}

/**
 * Promote a glob tool's concrete matches to openable file paths. Symmetric with
 * {@link extractSearchResultHits}: the pattern card disappears, and the files the
 * pattern actually found become openable. `glob_files` answers in the compact text
 * form (`shared/file-listing-text.ts`); a JSON result with `matches[]` (string
 * paths) is what earlier sessions stored and what other tools may return.
 */
function extractGlobMatches(toolName: string, result: unknown): string[] {
  if (typeof result !== "string") return [];
  const parsed = parseJson(result);
  const rawMatches: unknown = isRecord(parsed) ? parsed.matches
    : parsed === null && toolName === "glob_files" ? parseGlobFilesText(result)
    : undefined;
  if (!Array.isArray(rawMatches)) return [];
  const paths = new Set<string>();
  for (const item of rawMatches) {
    if (typeof item !== "string") continue;
    if (isGlobPattern(item) || !isLikelyPath(item)) continue;
    paths.add(item);
  }
  return [...paths];
}

function visitUnknown(value: unknown, visit: (key: string | null, item: unknown) => void, key: string | null = null): void {
  visit(key, value);
  if (Array.isArray(value)) {
    for (const item of value) visitUnknown(item, visit, key);
    return;
  }
  if (!isRecord(value)) return;
  for (const [childKey, childValue] of Object.entries(value)) {
    visitUnknown(childValue, visit, childKey);
  }
}

/**
 * A search-result hit that carries an on-disk `path` to the source document
 * plus (optionally) an inline snippet. Shape-driven so the host stays plugin-
 * agnostic (§ "NO plugin-specific code in host"): any tool whose result JSON
 * has a `hits`/`results` array of `{ path, ... }` objects surfaces its hits as
 * openable file-preview targets (e.g. the Local Indexer's hybrid/vector search).
 */
interface SearchResultHit {
  path: string;
  docName?: string;
  page?: number;
  text?: string;
}

function extractSearchResultHits(result: unknown): SearchResultHit[] {
  if (typeof result !== "string") return [];
  const parsed = parseJson(result);
  if (!isRecord(parsed)) return [];
  const rawHits = parsed.hits ?? parsed.results;
  if (!Array.isArray(rawHits)) return [];
  const hits: SearchResultHit[] = [];
  for (const item of rawHits) {
    if (!isRecord(item)) continue;
    const path = item.path;
    if (typeof path !== "string" || !isLikelyPath(path)) continue;
    const hit: SearchResultHit = { path };
    if (typeof item.docName === "string") hit.docName = item.docName;
    if (typeof item.page === "number") hit.page = item.page;
    const text = typeof item.rawText === "string"
      ? item.rawText
      : typeof item.snippet === "string"
        ? item.snippet
        : undefined;
    if (text) hit.text = trimPreviewText(text);
    hits.push(hit);
  }
  return hits;
}

function parseJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function toolSourceLabel(tool: ToolItem): string {
  if (tool.source === "plugin") return `plugin:${tool.pluginId ?? "unknown"}`;
  if (tool.source === "mcp") return `mcp:${tool.mcpServerId ?? "unknown"}`;
  if (tool.source === "builtin") return "builtin";
  return "tool";
}

function toolOperation(tool: ToolItem): WorkspaceFileItem["operation"] {
  const change = classifyFileChange(tool);
  if (change) return change;
  if (tool.category === "read" || READ_TOOL_PATTERN.test(tool.name)) return "read";
  return "tool";
}

const CHANGE_OPERATIONS: ReadonlySet<WorkspaceFileItem["operation"]> = new Set<WorkspaceFileItem["operation"]>([
  "write", "create", "modify", "delete", "move",
]);

/** Did the session change this file (as opposed to read or attach it)? */
export function isFileChangeOperation(operation: WorkspaceFileItem["operation"]): operation is FileChangeOperation {
  return CHANGE_OPERATIONS.has(operation);
}

function addUnique<T extends { id: string }>(items: T[], item: T, seen: Set<string>): void {
  if (seen.has(item.id)) return;
  seen.add(item.id);
  items.push(item);
}

const FILE_OPERATION_RANK: Record<WorkspaceFileItem["operation"], number> = {
  tool: 0,
  read: 1,
  attachment: 2,
  write: 3,
  modify: 3,
  create: 3,
  move: 3,
  delete: 3,
};

/**
 * Two changes to one file: the LATER one says what the file is now (edited
 * then deleted → deleted), except that a file this session created stays
 * "created" through its later edits — that is still what the session did to
 * it. Any change outranks a read or an attachment.
 */
function mergedOperation(
  existing: WorkspaceFileItem["operation"],
  incoming: WorkspaceFileItem["operation"],
): WorkspaceFileItem["operation"] {
  if (CHANGE_OPERATIONS.has(existing) && CHANGE_OPERATIONS.has(incoming)) {
    return existing === "create" && (incoming === "modify" || incoming === "write") ? existing : incoming;
  }
  return FILE_OPERATION_RANK[incoming] >= FILE_OPERATION_RANK[existing] ? incoming : existing;
}

function addOrMergeFile(items: Map<string, WorkspaceFileItem>, item: WorkspaceFileItem): void {
  const existing = items.get(item.id);
  if (!existing) {
    items.set(item.id, item);
    return;
  }
  const operation = mergedOperation(existing.operation, item.operation);
  const stronger = operation === item.operation ? item : existing;
  const merged: WorkspaceFileItem = {
    ...existing,
    ...item,
    sourceLabel: stronger.sourceLabel,
    operation,
    previewTargetId: item.previewTargetId ?? existing.previewTargetId,
    canOpenExternal: existing.canOpenExternal || item.canOpenExternal,
  };
  // A change is what the list is ordered by: a file changed again moves to the end, so "most recent first" reads the list
  // backwards and is right.
  if (CHANGE_OPERATIONS.has(item.operation)) items.delete(item.id);
  items.set(item.id, merged);
}

export function collectChatPreviewModel({
  entries,
  attachments,
}: {
  entries: ChatEntry[];
  attachments: Attachment[];
}): ChatPreviewModel {
  const targets: ChatPreviewTarget[] = [];
  const files = new Map<string, WorkspaceFileItem>();
  const targetIds = new Set<string>();
  // A fetched page is ONE artifact no matter how many calls surfaced it: a
  // search that returns a link and the fetch that follows it are the same
  // document. Decided up front — the winning call is the only one that emits
  // it below, and pages past the shared cap are absent from the map entirely.
  const urlAttributions = new Map(resolveTranscriptUrls(entries).map((page) => [page.url, page]));
  let order = 0;

  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      const targetId = `attachment:image:${attachment.id}`;
      addUnique(targets, {
        id: targetId,
        kind: "image",
        title: attachment.path ? basename(attachment.path) : `Image #${attachment.n}`,
        subtitle: `${attachment.width}x${attachment.height} · ${formatBytes(attachment.bytes)}`,
        sourceLabel: "attachment",
        createdOrder: order++,
        path: attachment.path,
        dataUrl: attachment.dataUrl,
        mimeType: attachment.mimeType,
        bytes: attachment.bytes,
        width: attachment.width,
        height: attachment.height,
        canOpenExternal: true,
      }, targetIds);
      addOrMergeFile(files, {
        id: `attachment:${attachment.path}`,
        path: attachment.path,
        label: basename(attachment.path),
        detail: compactDetail(attachment.path),
        sourceLabel: "attachment",
        operation: "attachment",
        previewTargetId: targetId,
        canOpenExternal: true,
      });
    } else if (attachment.kind === "file") {
      const targetId = `attachment:file:${attachment.id}`;
      addUnique(targets, {
        id: targetId,
        kind: "file",
        title: attachment.name,
        subtitle: `${attachment.ext.toUpperCase()} · ${formatBytes(attachment.bytes)}`,
        sourceLabel: "attachment",
        createdOrder: order++,
        path: attachment.path,
        canOpenExternal: true,
      }, targetIds);
      addOrMergeFile(files, {
        id: `attachment:${attachment.path}`,
        path: attachment.path,
        label: attachment.name,
        detail: compactDetail(attachment.path),
        sourceLabel: "attachment",
        operation: "attachment",
        previewTargetId: targetId,
        canOpenExternal: true,
      });
    } else if (attachment.kind === "resource") {
      // Preview shows the renderer-held fence VERBATIM, framing included. Main may redact the provider-bound copy when the
      // privacy setting is enabled, but stripping framing here would preview a message the host never sends.
      addUnique(targets, {
        id: `attachment:resource:${attachment.id}`,
        // `kind` selects the preview renderer (plain text), it is NOT a provenance label — this content is a server's, not the
        // user's clipboard. The subtitle carries the real provenance.
        kind: "paste",
        title: `Resource #${attachment.n}`,
        subtitle: `${attachment.serverId} · ${displaySafeLabel(attachment.uri, MCP_RESOURCE_URI_MAX_CHARS)}`,
        sourceLabel: "attachment",
        createdOrder: order++,
        text: trimPreviewText(attachment.text),
        lines: attachment.text.split("\n").length,
        chars: attachment.text.length,
      }, targetIds);
    } else {
      addUnique(targets, {
        id: `attachment:paste:${attachment.id}`,
        kind: "paste",
        title: `Paste #${attachment.n}`,
        subtitle: `${attachment.lines} lines · ${attachment.chars} chars`,
        sourceLabel: "attachment",
        createdOrder: order++,
        text: trimPreviewText(attachment.text),
        lines: attachment.lines,
        chars: attachment.chars,
      }, targetIds);
    }
  }

  for (const entry of entries) {
    if (entry.kind === "user" && entry.injectHint !== "sub-agent") {
      try {
        for (const { reference } of parseFileMentionReferences(entry.text)) {
          const target = fileMentionPreviewTarget(reference, order++);
          addUnique(targets, target, targetIds);
          addOrMergeFile(files, {
            id: `reference:${reference.path}`,
            path: reference.path,
            label: fileMentionReferenceLabel(reference),
            detail: reference.path,
            sourceLabel: "reference",
            operation: "attachment",
            previewTargetId: target.id,
            canOpenExternal: false,
          });
        }
      } catch {
        // Invalid persisted markers remain ordinary transcript text.
      }
    }
    if (entry.kind !== "tool_group") continue;
    for (const tool of [...entry.tools].sort((a, b) => a.displayOrder - b.displayOrder)) {
      const displayName = getToolDisplayName(tool.name);
      const sourceLabel = toolSourceLabel(tool);
      const operation = toolOperation(tool);
      const htmlPayload =
        tool.name === "render_html" && tool.status === "done"
          ? parseRenderHtmlResult(tool.result)
          : null;
      if (htmlPayload) {
        addUnique(targets, {
          id: htmlTargetId(tool.toolUseId),
          kind: "html",
          title: htmlPayload.title ?? displayName,
          subtitle: sourceLabel,
          sourceLabel,
          createdOrder: order++,
          toolUseId: tool.toolUseId,
          toolName: tool.name,
          status: tool.status,
          payload: htmlPayload,
        }, targetIds);
      }

      const diff = extractFileEditDiff(tool);
      if (diff) {
        const targetId = `diff:${tool.toolUseId}:${diff.path}`;
        addUnique(targets, {
          id: targetId,
          kind: "diff",
          title: basename(diff.path),
          subtitle: `${displayName} · ${sourceLabel}`,
          sourceLabel,
          createdOrder: order++,
          toolUseId: tool.toolUseId,
          toolName: tool.name,
          status: tool.status,
          path: diff.path,
          diff,
        }, targetIds);
        addOrMergeFile(files, {
          id: `tool:${diff.path}`,
          path: diff.path,
          label: basename(diff.path),
          detail: compactDetail(diff.path),
          sourceLabel: displayName,
          operation,
          previewTargetId: targetId,
          canOpenExternal: false,
          status: tool.status,
        });
      }

      // A file change names its paths through the shared classifier so the file tab and the activity lists agree on which paths
      // changed and how (a move lists both ends; a patch body says create / update / delete per file).
      const pathOperations: Array<[string, WorkspaceFileItem["operation"]]> = CHANGE_OPERATIONS.has(operation)
        ? collectFileChanges(tool).map((change) => [change.path, change.operation])
        : collectPathStrings(tool.input).map((path) => [path, operation]);
      for (const [path, pathOperation] of pathOperations) {
        // Link the file-tree entry to the preview target it opens: a diff target
        // when this tool edited the path, else the plain `file:` target created
        // just below. Without this link a written/read file lists in the session
        // segment but clicking it opens nothing (no `previewTargetId` to resolve).
        const previewTargetId =
          diff?.path === path ? `diff:${tool.toolUseId}:${path}` : `file:${tool.toolUseId}:${path}`;
        addOrMergeFile(files, {
          id: `tool:${path}`,
          path,
          label: basename(path),
          detail: compactDetail(path),
          sourceLabel: displayName,
          operation: pathOperation,
          previewTargetId,
          canOpenExternal: false,
          status: tool.status,
        });
        if (!diff || diff.path !== path) {
          addUnique(targets, {
            id: `file:${tool.toolUseId}:${path}`,
            kind: "file",
            title: basename(path),
            subtitle: `${displayName} · ${sourceLabel}`,
            sourceLabel,
            createdOrder: order++,
            toolUseId: tool.toolUseId,
            toolName: tool.name,
            status: tool.status,
            path,
            canOpenExternal: false,
          }, targetIds);
        }
      }

      // Read result URLs only for web tools; a URL quoted by a file read is not evidence that the turn visited that page.
      if (isBrowserTool(tool)) {
        for (const url of new Set([...collectUrls(tool.input), ...collectUrls(tool.result)])) {
          const attribution = urlAttributions.get(url);
          if (attribution?.toolUseId !== tool.toolUseId) continue;
          addUnique(targets, {
            id: `url:${tool.toolUseId}:${url}`,
            kind: "url",
            title: url.replace(/^https?:\/\//i, ""),
            subtitle: displayName,
            sourceLabel,
            createdOrder: order++,
            toolUseId: tool.toolUseId,
            toolName: tool.name,
            status: tool.status,
            url,
            origin: attribution.origin,
          }, targetIds);
        }
      }

      if (tool.status === "done" && tool.uiPayload) {
        addUnique(targets, {
          id: `plugin:${tool.toolUseId}:${tool.uiPayload.resourceUri}`,
          kind: "plugin",
          title: tool.uiPayload.title ?? displayName,
          subtitle: tool.uiPayload.resourceUri,
          sourceLabel: `mcp:${tool.uiPayload.serverId}`,
          createdOrder: order++,
          toolUseId: tool.toolUseId,
          toolName: tool.name,
          status: tool.status,
          serverId: tool.uiPayload.serverId,
          resourceUri: tool.uiPayload.resourceUri,
          slot: tool.uiPayload.slot,
          height: tool.uiPayload.height,
          payload: tool.uiPayload,
        }, targetIds);
      }

      // Search-result hits (§6.10.8 부가-B): promote path-bearing hits to file-preview targets carrying their inline snippet, so a
      // hit opens the source document in-preview instead of collapsing into one JSON card.
      const searchHits = extractSearchResultHits(tool.result);
      for (const hit of searchHits) {
        const targetId = `search-hit:${tool.toolUseId}:${hit.path}:${hit.page ?? ""}`;
        const subtitleParts = [hit.docName, hit.page != null ? `page ${hit.page}` : null]
          .filter((part): part is string => Boolean(part));
        addUnique(targets, {
          id: targetId,
          kind: "file",
          title: basename(hit.path),
          subtitle: subtitleParts.length > 0 ? subtitleParts.join(" · ") : `${displayName} · ${sourceLabel}`,
          sourceLabel,
          createdOrder: order++,
          toolUseId: tool.toolUseId,
          toolName: tool.name,
          status: tool.status,
          path: hit.path,
          canOpenExternal: false,
          ...(hit.text ? { inlineText: hit.text } : {}),
        }, targetIds);
        addOrMergeFile(files, {
          id: `tool:${hit.path}`,
          path: hit.path,
          label: basename(hit.path),
          detail: compactDetail(hit.path),
          sourceLabel: displayName,
          operation: "read",
          previewTargetId: targetId,
          canOpenExternal: false,
          status: tool.status,
        });
      }

      // Glob/list result matches (diagnosis ③): the pattern itself is not a
      // file, but each concrete match IS — surface them as openable file
      // targets so a `glob_files`/`list_files` call yields a real file list
      // instead of a dead pattern placeholder.
      const globMatches = extractGlobMatches(tool.name, tool.result);
      for (const matchPath of globMatches) {
        const targetId = `glob-match:${tool.toolUseId}:${matchPath}`;
        addUnique(targets, {
          id: targetId,
          kind: "file",
          title: basename(matchPath),
          subtitle: `${displayName} · ${sourceLabel}`,
          sourceLabel,
          createdOrder: order++,
          toolUseId: tool.toolUseId,
          toolName: tool.name,
          status: tool.status,
          path: matchPath,
          canOpenExternal: false,
        }, targetIds);
        addOrMergeFile(files, {
          id: `tool:${matchPath}`,
          path: matchPath,
          label: basename(matchPath),
          detail: compactDetail(matchPath),
          sourceLabel: displayName,
          operation: "read",
          previewTargetId: targetId,
          canOpenExternal: false,
          status: tool.status,
        });
      }

      if (typeof tool.result === "string" && tool.result.length > 0) {
        const parsedJson = parseJson(tool.result);
        const hasRicherPreview =
          htmlPayload != null || diff != null || tool.uiPayload != null || searchHits.length > 0 || globMatches.length > 0;
        if (parsedJson !== null && !hasRicherPreview) {
          addUnique(targets, {
            id: `json:${tool.toolUseId}`,
            kind: "json",
            title: displayName,
            subtitle: sourceLabel,
            sourceLabel,
            createdOrder: order++,
            toolUseId: tool.toolUseId,
            toolName: tool.name,
            status: tool.status,
            value: parsedJson,
            raw: trimPreviewText(tool.result),
          }, targetIds);
        } else if (!hasRicherPreview) {
          addUnique(targets, {
            id: `result:${tool.toolUseId}`,
            kind: "tool-result",
            title: displayName,
            subtitle: sourceLabel,
            sourceLabel,
            createdOrder: order++,
            toolUseId: tool.toolUseId,
            toolName: tool.name,
            status: tool.status,
            raw: trimPreviewText(tool.result),
            isStub: isToolResultStub(tool.result),
          }, targetIds);
        }
      }
    }
  }

  return { targets, files: [...files.values()] };
}
