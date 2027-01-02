import { transcriptRow } from "../hooks/use-transcript-interactions.js";
import { Loader } from "../../../components/ui/loader.js";
import { type TranscriptControl, useExpansion } from "../state/transcript-view.js";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";
import { Badge } from "../../../components/ui/badge.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { parseRenderHtmlResult } from "../utils/html-preview.js";
import { extractFileEditDiff } from "../utils/file-diff.js";
import type { FileEditDiffData } from "../utils/file-diff.js";
import { getToolCallLabel, getToolDisplayName } from "../utils/tool-display.js";
import { formatDuration } from "../../../lib/turn-summary-format.js";
import { STAGE_REQUEST_OUTPUT_TOOL } from "../../../shared/workflow-template-types.js";
import { isRecord } from "../../../shared/is-record.js";
import { parseBrowserPreviewImage } from "../../../shared/browser-workspace.js";
import { BROWSER_TOOL, browserToolResultHeader } from "../../../shared/browser-tools.js";
import type { RenderHtmlPayload } from "../types.js";
import { HtmlPreview } from "./HtmlPreview.js";
import { FileEditDiff } from "./FileEditDiff.js";
import { McpAppView } from "./McpAppView.js";
import { isToolResultStubContent } from "../../../shared/tool-result-stub.js";
import { CompactedToolResult } from "./CompactedToolResult.js";
import { ToolPayloadBlock } from "./ToolPayloadBlock.js";
import { groupMark, SafetyFilterBadge, SafetyFilterNote } from "./SafetyFilterNote.js";
import { DocumentToolLink } from "./DocumentToolLink.js";
import { ScheduleToolResultLine } from "./schedule/ScheduleChatChip.js";
import { WorkflowTemplateProposalCard } from "./work-board/WorkflowTemplateProposalCard.js";
import { useOptionalChatContext } from "../context/ChatContext.js";
import { PermissionReviewDetail, PermissionReviewStatusCard } from "./PermissionReviewStatusCard.js";
import { commandRouteBackendDetail, commandRouteLabel } from "../../../shared/shell-execution-environment.js";
import type { CommandRoute, TerminalObservedCommand } from "../../../shared/agent-observation.js";
import { useEntersLive } from "../../../components/ui/motion/enter-scope.js";
import { toolArrivalId } from "../utils/history.js";

type PermissionReviewEntry = Extract<ChatEntry, { kind: "permission_review" }>;

/** toolUseId → permission review verdict for that exact tool call. */
export type PermissionReviewsByToolUseId = ReadonlyMap<string, PermissionReviewEntry>;

export type ToolSandboxMode = TerminalObservedCommand["sandbox"]["mode"];
/** toolUseId → how the shell or terminal command that tool ran was confined. */
type ToolSandboxDisplay = CommandRoute | ToolSandboxMode;
export type ToolSandboxModesByToolUseId = ReadonlyMap<string, ToolSandboxDisplay>;

// Least confined first. A tool that ran several commands shows the least confined of them.
const SANDBOX_MODE_ORDER: readonly ToolSandboxMode[] = ["unconfined", "isolated", "disposable"];

export function toolSandboxModes(commands: readonly Pick<TerminalObservedCommand, "toolUseId" | "sandbox" | "route">[]): ToolSandboxModesByToolUseId {
  const observed = new Map<string, { display: ToolSandboxDisplay; rank: number }>();
  for (const { toolUseId, sandbox, route } of commands) {
    const rank = route?.kind === "not-run" ? SANDBOX_MODE_ORDER.length : SANDBOX_MODE_ORDER.indexOf(sandbox.mode);
    const previous = observed.get(toolUseId);
    if (previous === undefined || rank < previous.rank || (rank === previous.rank && route !== undefined)) {
      observed.set(toolUseId, { display: route ?? sandbox.mode, rank });
    }
  }
  return new Map([...observed].map(([toolUseId, { display }]) => [toolUseId, display]));
}

/**
 * The verdict belongs to the tool call. Rows with a header cell the chip can
 * sit in render `PermissionReviewStatusCard` inline; the result-only surfaces
 * (compacted result, write_file sidecar) have no such row, so the chip is
 * placed directly under them instead of as an unrelated sibling card.
 */
function AttachedPermissionReview({
  review,
  className,
}: {
  review: PermissionReviewEntry | undefined;
  className: string;
}) {
  if (!review) return null;
  return (
    <div className={className}>
      <PermissionReviewStatusCard entry={review} variant="attached" />
    </div>
  );
}

/** Lines of a running tool's live output kept visible under its row. */
const LIVE_OUTPUT_VISIBLE_LINES = 6;
// CSI and OSC terminal control sequences; the row is not a terminal.
const TERMINAL_CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** The last lines a terminal would show: carriage returns overwrite their line. */
function liveOutputTail(text: string, lines = LIVE_OUTPUT_VISIBLE_LINES): string {
  const visible = text
    .replace(TERMINAL_CONTROL, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1));
  while (visible.length > 0 && visible[visible.length - 1] === "") visible.pop();
  return visible.slice(-lines).join("\n");
}

// Page pixels are untrusted: only a validated JPEG data URL reaches an <img>.
function ToolBrowserPreview({ tool, inset = "px-3" }: { tool: Extract<ChatEntry, { kind: "tool_group" }>["tools"][number]; inset?: string }) {
  const image = tool.status === "done" ? parseBrowserPreviewImage(tool.browserPreview) : null;
  if (!image) return null;
  return (
    <div className={`${inset} pb-1.5`}>
      <img src={image.dataUrl} width={image.width} height={image.height} alt="" className="max-w-full rounded border" data-testid="tool-browser-preview" />
    </div>
  );
}

/** A browser_execute run that had no OS sandbox says so to the person, not only to the model. */
function BrowserCodeIsolationNotice({ tool, inset = "px-3" }: { tool: ToolItem; inset?: string }) {
  const { t } = useTranslation();
  if (tool.source !== "builtin" || tool.name !== BROWSER_TOOL.execute || (tool.status !== "done" && tool.status !== "error") || typeof tool.result !== "string") return null;
  if (browserToolResultHeader(tool.result)?.confinement !== "none") return null;
  return <p className={`${inset} py-1 text-tiny ave-mark-warning`} role="status" data-testid="browser-code-unconfined">{t("toolGroupCard.browserCodeUnconfined")}</p>;
}

/** The newest output line of a running tool, in the free end of its row. The row stays, so nothing moves when the line comes
 * and goes. It takes only width that is left over: the margin takes back the gap of the row, so cells wrap as they do without it. */
function LiveOutputLine({ tools }: { tools: readonly ToolItem[] }) {
  const line = useMemo(() => tools.reduce((latest, tool) =>
    tool.status === "running" ? tool.liveNote || liveOutputTail(tool.liveOutput ?? "", 1) || latest : latest, ""), [tools]);
  return line ? (
    <span className="-ml-2 min-w-0 flex-1 basis-0 truncate indent-2 text-left font-mono text-tiny" data-testid="tool-live-line" aria-live="off" title={line}>
      {line}
    </span>
  ) : null;
}

/** The last output lines of a running tool whose details are open. The completed result replaces them. */
function LiveToolOutput({ tool }: { tool: Extract<ChatEntry, { kind: "tool_group" }>["tools"][number] }) {
  const tail = useMemo(() => liveOutputTail(tool.liveOutput ?? ""), [tool.liveOutput]);
  if (tool.status !== "running") return null;
  if (tool.liveNote) {
    return <p className="mx-3 mb-1.5 text-tiny leading-[1.35] text-muted-foreground" data-testid="tool-live-output" data-variant="note">{tool.liveNote}</p>;
  }
  if (tail.length === 0) return null;
  return (
    <pre
      className="mx-3 mb-1.5 max-w-full overflow-hidden whitespace-pre-wrap break-words rounded bg-muted/(--opacity-stronger) px-2 py-1 font-mono text-tiny leading-[1.35] text-muted-foreground [overflow-wrap:anywhere]"
      data-testid="tool-live-output"
      aria-live="off"
    >
      {tail}
    </pre>
  );
}

/**
 * Per-tool execution duration badge — `⏱ 1.4s`. Rendered next to the
 * tool name on every ToolGroupCard row (single-tool inline and grouped
 * rows). Hidden while the tool is running (no duration yet) and when
 * `durationMs` is undefined (legacy stream events from a session that
 * predates the per-tool timer instrumentation).
 */
function ToolDurationBadge({ durationMs }: { durationMs?: number }) {
  const { locale } = useTranslation();
  // Hiding on a missing or nonsensical duration is this badge's own rule, not the formatter's — `formatDuration` renders
  // `0s` for those, which would put a meaningless stopwatch on the row.
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return null;
  const label = formatDuration(durationMs, locale);
  return (
    <span
      className="shrink-0 font-mono text-tiny tabular-nums opacity-70"
      title={`${durationMs} ms`}
      data-testid="tool-duration"
    >
      ⏱ {label}
    </span>
  );
}

/**
 * Live ticking elapsed counter while a tool is in-flight. Mirrors the
 * formatted output of `ToolDurationBadge` so a tool's badge shape does
 * not jump when it transitions from running → done. Ticks every 200ms
 * — fine-grained enough to feel alive on short calls, cheap enough not
 * to thrash React for long ones. Returns null until `startedAt` is set
 * (legacy stream events without per-tool start timestamps).
 */
function RunningDurationBadge({ startedAt }: { startedAt?: number }) {
  const { locale, t } = useTranslation();
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (typeof startedAt !== "number") return;
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, [startedAt]);
  if (typeof startedAt !== "number") return null;
  const elapsed = Math.max(0, now - startedAt);
  const label = formatDuration(elapsed, locale);
  return (
    <span
      className="shrink-0 font-mono text-tiny tabular-nums opacity-70"
      title={`${elapsed} ms (${t("toolGroupCard.running")})`}
      data-testid="tool-duration-running"
      // A 200 ms tick is not something to read aloud, and inside the transcript log every text change would be. The finished
      // duration badge carries the number for assistive tech.
      aria-hidden="true"
    >
      ⏱ {label}
    </span>
  );
}

type ToolItem = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

function toolSourceLabel(tool: ToolItem): string | null {
  if (tool.source === "plugin") return `plugin:${tool.pluginId ?? "unknown"}`;
  if (tool.source === "mcp") return `mcp:${tool.mcpServerId ?? "unknown"}`;
  // An own tool needs no word for where it comes from.
  return null;
}

function ToolSourceBadge({ tool }: { tool: ToolItem }) {
  const { t } = useTranslation();
  const label = toolSourceLabel(tool);
  if (!label) return null;
  const title = tool.category
    ? t("toolGroupCard.toolSourceWithCategoryTitle", {
      source: label,
      category: tool.category,
    })
    : t("toolGroupCard.toolSourceTitle", { source: label });
  return (
    <Badge
      variant="outline"
      className="max-w-[160px] shrink-0 truncate px-1 py-0 font-mono text-tiny"
      title={title}
      data-testid="tool-source"
    >
      {label}
    </Badge>
  );
}

/** How the tool's shell or terminal command ran; rows without an observed command show nothing. */
function ToolSandboxBadge({ mode }: { mode?: ToolSandboxDisplay }) {
  const { t } = useTranslation();
  if (!mode) return null;
  const legacy = typeof mode === "string";
  const host = legacy ? mode === "unconfined" : mode.kind === "host";
  const label = legacy ? t(`toolGroupCard.sandbox.${mode}`) : commandRouteLabel(mode, t);
  return (
    <Badge
      variant="outline"
      className={cn("shrink-0 px-1 py-0 text-tiny",
        // A route mark is a tint, not an outline (docs/DESIGN.md, Depth).
                  host ? "border-transparent bg-primary/(--opacity-subtle) text-primary" : "border-transparent bg-agent/(--opacity-subtle) text-agent")}
      title={legacy ? t(`terminalObservation.sandbox.${mode}`) : commandRouteBackendDetail(mode, t) ?? label}
      data-testid="tool-sandbox"
      data-sandbox-mode={legacy ? mode : mode.kind}
    >
      {label}
    </Badge>
  );
}

/** Per-tool status pill — "실패" (error) or "완료" (done). Single source for the success/failure badge shown on every collapsed
 * tool row (single-tool inline + grouped per-tool). */
function ToolStatusBadge({
  status,
}: {
  status: ToolItem["status"];
}) {
  const { t } = useTranslation();
  const isError = status === "error";
  // A user stop is neither a failure nor a completion. `status` carries it as its own value, so every `=== "error"` check
  // elsewhere already excludes it; only the label has to say which of the three happened.
  const isCancelled = status === "cancelled";

  return (
    <Badge
      variant={isError ? "secondary" : "default"}
      className={`shrink-0 px-1 py-0 text-tiny ${isError ? "ave-mark-destructive" : ""} ${isCancelled ? "text-muted-foreground" : ""}`}
      data-testid="tool-status"
    >
      {isError
        ? t("toolGroupCard.failed")
        : isCancelled
          ? t("toolGroupCard.cancelled")
          : t("toolGroupCard.done")}
    </Badge>
  );
}

function WorkflowOutputRefusal({ tool }: { tool: ToolItem }) {
  const { t } = useTranslation();
  if (tool.source !== "builtin" || tool.name !== STAGE_REQUEST_OUTPUT_TOOL || tool.status !== "error" || typeof tool.result !== "string") return null;
  let result: unknown;
  try { result = JSON.parse(tool.result); } catch { return null; }
  if (!isRecord(result) || typeof result.reasonCode !== "string") return null;
  const key = `reasonCodes.${result.reasonCode}`;
  const message = t(key);
  return message === key ? null : <p className="px-3 py-1 ave-mark-destructive" role="status">{message}</p>;
}

// Completed tools are immutable. Share parsed hunks across group expansion and live sibling updates.
const completedDiffs = new WeakMap<ToolItem, FileEditDiffData>();
function fileDiffFor(tool: ToolItem) {
  const prior = completedDiffs.get(tool);
  if (prior) return prior;
  const diff = extractFileEditDiff(tool);
  if (diff) completedDiffs.set(tool, diff);
  return diff;
}

/** Everything after the name of a tool row, for a row of its own and a row inside an open group alike. */
function ToolRowTail({ tool, open, review, sandbox, commandBelow }: {
  tool: Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];
  open: boolean;
  review: PermissionReviewEntry | undefined;
  sandbox: ToolSandboxDisplay | undefined;
  /** The command's own row below says where it runs, its state and its time, so this row does not. */
  commandBelow: boolean;
}) {
  const isRunning = tool.status === "running";
  return (
    <>
      {/* What comes later stands after what is already there, in the order it comes: the verdict, then where the call runs.
          So neither pushes anything aside when it arrives. */}
      {review && <PermissionReviewStatusCard entry={review} variant="attached" />}
      {commandBelow ? null : <ToolSandboxBadge mode={sandbox} />}
      {open ? null : <LiveOutputLine tools={[tool]} />}
      {/* State, time and the fold mark keep the row's right end from the first moment: a late label on the left cannot move them. */}
      {/* As tall as the verdict chip, so the row has its height before the chip comes. */}
      <span className="ml-auto flex min-h-[calc(1lh+--spacing(1)+2px)] shrink-0 items-center gap-2 text-tiny">
        {isRunning ? (
          <Loader size={12} />
        ) : (
          tool.safetyFilter ? <SafetyFilterBadge mark={tool.safetyFilter} /> : commandBelow ? null : <ToolStatusBadge status={tool.status} />
        )}
        {commandBelow ? null : isRunning
          ? <RunningDurationBadge startedAt={tool.startedAt} />
          : <ToolDurationBadge durationMs={tool.durationMs} />}
        {open ? <ChevronDown className="h-3 w-3 flex-shrink-0" /> : <ChevronRight className="h-3 w-3 flex-shrink-0" />}
      </span>
    </>
  );
}

/** Single-tool inline indicator — no collapsible wrapper */
function SingleToolInline({
  control,
  reveal, entryIndex,
  tool,
  sessionId,
  review,
  sandbox,
  commandBelow,
}: {
  control: TranscriptControl;
  tool: Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];
  sessionId?: string;
  review?: PermissionReviewEntry;
  sandbox?: ToolSandboxDisplay;
  commandBelow: boolean;
  reveal?: boolean;
  entryIndex?: number;
}) {
  const { t } = useTranslation();
  const onOpenRoutine = useOptionalChatContext()?.onOpenRoutine;
  const isRunning = tool.status === "running";
  const isError = tool.status === "error";
  const { open: expanded, toggle } = useExpansion(control);
  const open = expanded || !!reveal;
  const previousToolRef = useRef({ toolUseId: tool.toolUseId, status: tool.status });
  const htmlJustFinished =
    previousToolRef.current.toolUseId === tool.toolUseId &&
    previousToolRef.current.status === "running" &&
    tool.status === "done";

  useEffect(() => {
    previousToolRef.current = { toolUseId: tool.toolUseId, status: tool.status };
  }, [tool.status, tool.toolUseId]);

  // Stub result — render collapsible CompactedToolResult instead of raw block. Compaction marks tool_results by role+length,
  // independent of error status, so error tool_results can also be stubs.
  if (!isRunning && typeof tool.result === "string" && isToolResultStubContent(tool.result) && sessionId) {
    return (
      <>
        <CompactedToolResult
          key={control.capture?.key}
          control={control.capture}
          toolUseId={tool.toolUseId}
          toolName={getToolCallLabel(tool.name, tool.input)}
          input={tool.input}
          compactedResultText={tool.result}
          sessionId={sessionId}
        />
        {tool.safetyFilter ? <div className="px-3 pb-1.5"><SafetyFilterBadge mark={tool.safetyFilter} /></div> : null}
        <SafetyFilterNote mark={tool.safetyFilter} sessionId={sessionId} open />
        <AttachedPermissionReview review={review} className="px-3 pb-1.5" />
      </>
    );
  }

  const htmlPayload: RenderHtmlPayload | null =
    tool.name === "render_html" && tool.status === "done"
      ? parseRenderHtmlResult(tool.result)
      : null;
  const fileDiff = fileDiffFor(tool);
  return (
    <div ref={transcriptRow(control)} data-chat-entry-index={entryIndex} data-transcript-row={control.key} className="min-w-0 w-full max-w-full rounded-md text-dense text-muted-foreground">
      {/* The header is a flex surface rather than one <button>: the
          review chip is a focusable tooltip trigger, and interactive content
          cannot nest inside a button. The name group stays the real button
          (keyboard toggle, aria-expanded); its click bubbles up to the row,
          which is the pointer target. The row stays one line: when it is too
          narrow the chip shrinks first, then the name. */}
      <div
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 hover:bg-muted/(--opacity-muted)"
        onClick={toggle}
        data-testid="tool-row-header"
      >
        <button
          type="button"
          className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-left"
          aria-expanded={open}
        >
          <Wrench className="h-3 w-3 flex-shrink-0" />
          <span className="min-w-0 truncate font-medium">{getToolCallLabel(tool.name, tool.input)}</span>
          <ToolSourceBadge tool={tool} />
        </button>
        <ToolRowTail tool={tool} open={open} review={review} sandbox={sandbox} commandBelow={commandBelow} />
      </div>
      <WorkflowOutputRefusal tool={tool} />
      <SafetyFilterNote mark={tool.safetyFilter} sessionId={sessionId} open={open} />
      {open ? <LiveToolOutput tool={tool} /> : null}
      <BrowserCodeIsolationNotice tool={tool} />
      <ToolBrowserPreview tool={tool} />
      <DocumentToolLink name={tool.name} result={tool.result} sessionId={sessionId} failed={isError} />
      <ScheduleToolResultLine name={tool.name} input={tool.input} result={tool.result} failed={isError} onOpenRoutine={onOpenRoutine} />
      {tool.source === "builtin" && <WorkflowTemplateProposalCard name={tool.name} result={tool.result} completed={tool.status === "done"} />}
      {open && (
        <div className="min-w-0 space-y-1 border-t px-3 py-1.5 font-mono text-tiny ave-anim-fade-in">
          {tool.input && (
            <div>
              <div className="mb-0.5 text-tiny uppercase opacity-60">{t("toolGroupCard.input")}</div>
              <ToolPayloadBlock source={tool.input} value={tool.input} />
            </div>
          )}
          {review && <PermissionReviewDetail entry={review} />}
          {tool.result !== undefined && (
            <div>
              <div className={`mb-0.5 text-tiny uppercase opacity-60 ${isError ? "ave-mark-destructive" : ""}`}>{isError ? t("toolGroupCard.error") : t("toolGroupCard.result")}</div>
              <ToolPayloadBlock result={reveal} source={tool} value={tool.result} isError={isError} />
            </div>
          )}
        </div>
      )}
      {htmlPayload && (
        <div className="space-y-2 border-t px-3 py-2">
          <HtmlPreview
            payload={htmlPayload}
            toolUseId={tool.toolUseId}
            sessionId={sessionId}
            justFinished={htmlJustFinished}
          />
        </div>
      )}
      {fileDiff && (
        <div className="border-t px-3 py-2">
          <FileEditDiff control={control} data={fileDiff} source={sessionId ? { sessionId, toolUseId: tool.toolUseId } : undefined} />
        </div>
      )}
      {tool.status === "done" && tool.uiPayload && (
        <McpAppView key={tool.toolUseId} payload={tool.uiPayload} />
      )}
    </div>
  );
}

export const ToolGroupCard = memo(function ToolGroupCard({
  control,
  reveal, entryIndex,
  group,
  sessionId,
  permissionReviews,
  sandboxModes,
  commandBelow,
}: {
  control: TranscriptControl;
  group: Extract<ChatEntry, { kind: "tool_group" }>;
  reveal?: boolean;
  entryIndex?: number;
  /** Active session id for verbatim IPC fetch. When provided, stub results render as CompactedToolResult. */
  sessionId?: string;
  /** Permission review verdicts to render on their own tool rows. */
  permissionReviews?: PermissionReviewsByToolUseId;
  /** Sandbox mode of each shell or terminal command, shown on its tool row. */
  sandboxModes?: ToolSandboxModesByToolUseId;
  /** Whether a call's command has a row of its own below the card. */
  commandBelow?: (tool: ToolItem) => boolean;
}) {
  // All hooks must be declared before any conditional return (Rules of Hooks)
  const { t } = useTranslation();
  const enter = useEntersLive(toolArrivalId(group));
  const onOpenRoutine = useOptionalChatContext()?.onOpenRoutine;
  const tools = [...group.tools].sort((a, b) => a.displayOrder - b.displayOrder);
  const { open: expanded, toggle, mask } = useExpansion(control);
  const open = expanded || !!reveal;
  const previousStatusesRef = useRef<Map<string, string>>(
    new Map(tools.map((tool) => [tool.toolUseId, tool.status])),
  );
  const finishedHtmlToolIds = useMemo(
    () => new Set(
      tools
        .filter((tool) =>
          tool.name === "render_html" &&
          tool.status === "done" &&
          previousStatusesRef.current.get(tool.toolUseId) === "running")
        .map((tool) => tool.toolUseId),
    ),
    [tools],
  );

  useEffect(() => {
    previousStatusesRef.current = new Map(tools.map((tool) => [tool.toolUseId, tool.status]));
  }, [tools]);

  // Single tool: render inline without group wrapper
  if (group.tools.length === 1 && group.tools[0]) {
    return (
      <SingleToolInline
        control={control}
        reveal={reveal} entryIndex={entryIndex}
        tool={group.tools[0]}
        sessionId={sessionId}
        review={permissionReviews?.get(group.tools[0].toolUseId)}
        sandbox={sandboxModes?.get(group.tools[0].toolUseId)}
        commandBelow={commandBelow?.(group.tools[0]) ?? false}
      />
    );
  }
  const doneCount = group.tools.filter((t) => t.status !== "running").length;
  const hasError = group.tools.some((t) => t.status === "error");
  const groupStatus = group.status === "running"
    ? "running"
    : hasError ? "error" : "done";
  const groupTitle = groupStatus === "running" ? t("toolGroupCard.toolsRunning") : t("toolGroupCard.toolsResult");

  const uniqueToolNames = [...new Set(tools.map((t) => getToolDisplayName(t.name)))].join(" · ");
  const uniqueSourceLabels = [...new Set(tools.map((t) => toolSourceLabel(t)).filter((label): label is string => label !== null))].join(" · ");
  const htmlPreviews = tools
    .filter((t) => t.name === "render_html" && t.status === "done")
    .map((t) => ({ toolUseId: t.toolUseId, payload: parseRenderHtmlResult(t.result) }))
    .filter((p): p is { toolUseId: string; payload: RenderHtmlPayload } => p.payload !== null);

  const fileDiffs = tools
    .map((t) => {
      const data = fileDiffFor(t);
      return data != null ? { toolUseId: t.toolUseId, data } : null;
    })
    .filter((entry): entry is { toolUseId: string; data: FileEditDiffData } => entry !== null);

  const worst = groupMark(tools);
  const latestPreviewTool = [...tools].reverse().find((tool) => tool.status === "done" && tool.browserPreview !== undefined);
  // MCP Apps §3.2 — collect tools that carry a uiPayload
  const mcpAppPreviews = tools.filter(
    (t) => t.status === "done" && t.uiPayload != null,
  );

  return (
    <div ref={transcriptRow(control)} data-chat-entry-index={entryIndex} data-transcript-row={control.key} className={`min-w-0 w-full max-w-full rounded-md text-dense text-muted-foreground${enter ? " ave-anim-message-in" : ""}`}>
      <button
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 hover:bg-muted/(--opacity-muted)"
        onClick={toggle}
      >
        <Wrench className="h-3 w-3 flex-shrink-0" />
        <span className="shrink-0 font-medium">{groupTitle}</span>
        <span className="min-w-0 truncate text-tiny opacity-60">{uniqueToolNames}</span>
        {uniqueSourceLabels && (
          <span
            className="max-w-[180px] shrink-0 truncate font-mono text-tiny opacity-70"
            title={t("toolGroupCard.toolSourceTitle", { source: uniqueSourceLabels })}
          >
            {uniqueSourceLabels}
          </span>
        )}
        <Badge variant="outline" className="px-1 py-0 text-tiny flex-shrink-0">
          {groupStatus === "running" ? `${doneCount}/${group.tools.length}` : t("toolGroupCard.toolCount", { count: group.tools.length })}
        </Badge>
        {groupStatus === "running" ? (
          <Loader size={12} />
        ) : (
          <Badge
            variant={groupStatus === "error" ? "secondary" : "default"}
            className={`px-1 py-0 text-tiny flex-shrink-0 ${groupStatus === "error" ? "ave-mark-destructive" : ""}`}
          >
            {groupStatus === "error" ? t("toolGroupCard.hasErrors") : t("toolGroupCard.done")}
          </Badge>
        )}
        {!open && worst ? <SafetyFilterBadge mark={worst} /> : null}
        {open ? <ChevronDown className="h-3 w-3 flex-shrink-0" /> : <ChevronRight className="h-3 w-3 flex-shrink-0" />}
        {/* A collapsed group still shows what its running tools print. */}
        {open ? null : <LiveOutputLine tools={tools} />}
      </button>
      {tools.map(tool => <WorkflowOutputRefusal key={tool.toolUseId} tool={tool} />)}
      {!open && tools.map((tool) => <BrowserCodeIsolationNotice key={tool.toolUseId} tool={tool} />)}
      {/* A collapsed group shows only its latest page thumbnail. */}
      {!open && latestPreviewTool && <ToolBrowserPreview tool={latestPreviewTool} />}
      {open && (
        <div className="min-w-0 space-y-1 border-t px-3 py-1.5 ave-anim-fade-in">
          {tools.map((tool, index) => {
            const isExpanded = reveal || Boolean(mask & (1n << BigInt(index + 1)));
            const review = permissionReviews?.get(tool.toolUseId);
            return (
              <div key={tool.toolUseId} ref={transcriptRow(control.calls?.[index])} data-transcript-row={control.calls?.[index]?.key} className="min-w-0 rounded border border-dashed/50">
                {/* Same row contract as the single-tool header above. */}
                <div
                  className="flex w-full min-w-0 items-center gap-2 px-2 py-1 hover:bg-muted/(--opacity-light)"
                  onClick={() => control.view.toggleCall(control, index)}
                  data-testid="tool-row-header"
                >
                  <button
                    type="button"
                    className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-left"
                    aria-expanded={isExpanded}
                  >
                    <span className="min-w-0 truncate">{getToolCallLabel(tool.name, tool.input)}</span>
                    <ToolSourceBadge tool={tool} />
                  </button>
                  <ToolRowTail tool={tool} open={isExpanded} review={review} sandbox={sandboxModes?.get(tool.toolUseId)} commandBelow={commandBelow?.(tool) ?? false} />
                </div>
                <SafetyFilterNote mark={tool.safetyFilter} sessionId={sessionId} open={isExpanded} />
                {isExpanded ? <LiveToolOutput tool={tool} /> : null}
                <BrowserCodeIsolationNotice tool={tool} inset="px-2" />
                <ToolBrowserPreview tool={tool} inset="px-2" />
                <DocumentToolLink name={tool.name} result={tool.result} sessionId={sessionId} failed={tool.status === "error"} />
                <ScheduleToolResultLine name={tool.name} input={tool.input} result={tool.result} failed={tool.status === "error"} onOpenRoutine={onOpenRoutine} />
                {tool.source === "builtin" && <WorkflowTemplateProposalCard name={tool.name} result={tool.result} completed={tool.status === "done"} />}
                {isExpanded && (
                  <div className="min-w-0 space-y-1 border-t px-2 py-1 font-mono text-tiny ave-anim-fade-in">
                    {tool.input && (
                      <div>
                        <div className="mb-0.5 text-tiny uppercase opacity-60">{t("toolGroupCard.input")}</div>
                        <ToolPayloadBlock source={tool.input} value={tool.input} />
                      </div>
                    )}
                    {review && <PermissionReviewDetail entry={review} />}
                    {tool.result !== undefined && (
                      <div>
                        <div className={`mb-0.5 text-tiny uppercase opacity-60 ${tool.status === "error" ? "ave-mark-destructive" : ""}`}>
                          {tool.status === "error" ? t("toolGroupCard.error") : t("toolGroupCard.result")}
                        </div>
                        {/* Stub results render as collapsible CompactedToolResult. */}
                        {typeof tool.result === "string" && isToolResultStubContent(tool.result) && sessionId ? (
                          <CompactedToolResult
                            key={control.calls?.[index]?.capture?.key}
                            control={control.calls?.[index]?.capture}
                            toolUseId={tool.toolUseId}
                            toolName={getToolCallLabel(tool.name, tool.input)}
                            input={tool.input}
                            compactedResultText={tool.result}
                            sessionId={sessionId}
                          />
                        ) :
(
                          <ToolPayloadBlock result={reveal} source={tool} value={tool.result} isError={tool.status === "error"} />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {htmlPreviews.length > 0 && (
        <div className="border-t px-3 py-2">
          {htmlPreviews.map((p) => (
            <div key={p.toolUseId} className="space-y-2">
              <HtmlPreview
                payload={p.payload}
                toolUseId={p.toolUseId}
                sessionId={sessionId}
                justFinished={finishedHtmlToolIds.has(p.toolUseId)}
              />
            </div>
          ))}
        </div>
      )}
      {fileDiffs.length > 0 && (
        <div className="space-y-2 border-t px-3 py-2">
          {fileDiffs.map((entry) => (
            <FileEditDiff key={entry.toolUseId} control={control} data={entry.data} source={sessionId ? { sessionId, toolUseId: entry.toolUseId } : undefined} />
          ))}
        </div>
      )}
      {mcpAppPreviews.length > 0 && (
        <div className="border-t px-3 py-2 space-y-2">
          {mcpAppPreviews.map((t) => (
            t.uiPayload && <McpAppView key={t.toolUseId} payload={t.uiPayload} />
          ))}
        </div>
      )}
    </div>
  );
});
