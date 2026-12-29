import { BLOCK_UNITS } from "../../../shared/transcript-blocks.js";
import { ProgressiveContent } from "./ProgressiveContent.js";
import { useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { type CapturedResultState, type TranscriptControl, useControlValue } from "../state/transcript-view.js";
import { getApi } from "../api-client.js";
import { countToolPayloadLines, formatToolPayloadString } from "../utils/tool-payload-format.js";

/** Lazily split content into at most `limit` lines without scanning the full string. */
function splitLines(content: string, limit: number): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let start = 0;
  while (lines.length < limit) {
    const idx = content.indexOf("\n", start);
    if (idx === -1) {
      lines.push(content.slice(start));
      return { lines, truncated: false };
    }
    lines.push(content.slice(start, idx));
    start = idx + 1;
  }
  const truncated = start < content.length;
  return { lines, truncated };
}

function truncateInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";
  const first = keys[0];
  const val = String(input[first] ?? "");
  const pair = `${first}=${val}`;
  return pair.length > 48 ? pair.slice(0, 45) + "…" : pair;
}

function parseStubChars(compactedResultText: string): number | null {
  const m = compactedResultText.match(/(?:origLen|originalBytes)=(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function formatChars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K chars`;
  return `${n} chars`;
}

export interface CompactedToolResultProps {
  control?: TranscriptControl;
  /** tool_use_id that maps to the verbatim in main process history */
  toolUseId: string;
  toolName: string;
  input?: Record<string, unknown>;
  /** Stub content — `[tool_result stripped: ...]` */
  compactedResultText: string;
  /** Active session id — passed to IPC for session guard */
  sessionId: string;
}

export function CompactedToolResult({
  control,
  toolUseId,
  toolName,
  input,
  compactedResultText,
  sessionId,
}: CompactedToolResultProps) {
  const [local, setLocal] = useState<CapturedResultState>();
  const saved = useControlValue(control, (view, key) => view.captured(key));
  const state = local ?? saved;
  const { t } = useTranslation();

  const inputStr = truncateInput(input);
  const origChars = parseStubChars(compactedResultText);
  const expandedContent = state?.status === "loaded" && state.open ? state.content : null;
  const formattedExpanded = useMemo(() => {
    if (expandedContent === null) return null;
    const content = formatToolPayloadString(expandedContent);
    return { content, lineCount: countToolPayloadLines(content) };
  }, [expandedContent]);

  function update(next: CapturedResultState) {
    if (control?.view.saveCaptured(control, next)) {
      setLocal(undefined);
      return true;
    }
    setLocal(next);
    return false;
  }

  async function handleExpand() {
    if (state?.status === "loaded") {
      update({ ...state, open: true });
      return;
    }
    const loading = { status: "loading" } as const;
    const retained = update(loading);
    let result: { content: string } | null = null;
    try {
      result = await getApi().chatGetVerbatimToolResult(sessionId, toolUseId);
    } catch (err) {
      console.error("chatGetVerbatimToolResult failed:", err);
    }
    if (retained && control?.view.captured(control.key) !== loading) return;
    update(result ? { status: "loaded", content: result.content, open: true } : { status: "missing" });
  }

  const headerLabel = inputStr ? `${toolName}(${inputStr})` : toolName;

  if (state?.status === "loaded" && state.open && formattedExpanded) {
    const formattedContent = formattedExpanded.content;
    const formattedLineCount = formattedExpanded.lineCount;
    return (
      <div className="tool-result-expanded min-w-0 w-full max-w-full rounded-md text-dense">
        <button
          type="button"
          className="tre-header flex w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-left hover:bg-muted/(--opacity-muted)"
          style={{ color: "hsl(var(--action-compact))" }}
          onClick={() => update({ ...state, open: false })}
        >
          <span>▼</span>
          <span>📦</span>
          <span className="min-w-0 truncate font-medium text-muted-foreground">{headerLabel}</span>
          <span className="shrink-0 text-muted-foreground/(--opacity-stronger)">· {t("compactedToolResult.lineCount", { count: formattedLineCount })}</span>
          <span className="ml-auto shrink-0 text-tiny text-primary">{t("compactedToolResult.collapseButton")}</span>
        </button>
        <div className="tre-body min-w-0 rounded-b-md border-t max-h-[16rem] overflow-y-auto px-3 py-1 font-mono text-tiny leading-[1.4]"
          style={{ backgroundColor: "hsl(var(--code-bg))", color: "hsl(var(--code-fg))" }}
        >
          {formattedContent.length > BLOCK_UNITS
            ? <ProgressiveContent source={state} text={formattedContent} /> : (() => {
            const MAX_DISPLAY_LINES = 1000;
            const { lines: displayLines, truncated } = splitLines(formattedContent, MAX_DISPLAY_LINES);
            return (
              <div>
                {displayLines.map((line, i) => (
                  <div className="tre-line flex gap-2" key={i}>
                    <span className="tre-ln shrink-0 select-none text-muted-foreground/(--opacity-medium) text-right w-7">{i + 1}</span>
                    <span className="tre-code whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0">{line}</span>
                  </div>
                ))}
                {truncated && (
                  <div className="tre-truncated px-2 py-1 text-muted-foreground/(--opacity-strong) italic">
                    {t("compactedToolResult.displayLimit", { limit: MAX_DISPLAY_LINES })}
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      </div>
    );
  }

  if (state?.status === "missing") {
    return (
      <div
        className="flex min-w-0 w-full max-w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-dense text-muted-foreground/(--opacity-half) cursor-default select-none"
        style={{ backgroundColor: "hsl(var(--muted) / 0.4)" }}
        title={t("compactedToolResult.missingTooltip")}
      >
        <span>▸</span>
        <span>📦</span>
        <span className="min-w-0 truncate">{headerLabel}</span>
        {origChars !== null && (
          <span className="shrink-0 opacity-70">· {formatChars(origChars)}</span>
        )}
        <span className="shrink-0 ml-1">· {t("compactedToolResult.originalLost")}</span>
        <span className="shrink-0 text-tiny" title={t("compactedToolResult.originalLostIconTooltip")}>ⓘ</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="flex min-w-0 w-full max-w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left text-dense text-muted-foreground hover:bg-muted/(--opacity-muted) disabled:cursor-not-allowed disabled:opacity-60"
      style={{ backgroundColor: "hsl(var(--muted) / 0.4)" }}
      disabled={state?.status === "loading"}
      onClick={() => { void handleExpand(); }}
    >
      <span style={{ color: "hsl(var(--action-compact))" }}>
        {state?.status === "loading" ? "⋯" : "▶"}
      </span>
      <span>📦</span>
      <span className="min-w-0 truncate">{headerLabel}</span>
      {origChars !== null && (
        <span className="shrink-0 text-muted-foreground/(--opacity-stronger)">· {formatChars(origChars)}</span>
      )}
      <span
        className="ml-auto shrink-0 text-tiny"
        style={{ color: "hsl(var(--primary))" }}
      >
        {state?.status === "loading" ? t("compactedToolResult.loading") : t("compactedToolResult.expandButton")}
      </span>
    </button>
  );
}
