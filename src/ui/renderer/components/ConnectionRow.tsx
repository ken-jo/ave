/** Use one disclosure row for model and remote connections so state tones and navigation remain consistent. */
import { type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";

/**
 * The one state vocabulary every connection row is worded in.
 *
 * Deliberately coarser than any single connection's own state machine: this
 * word answers "can I be reached here right now, and if not is that on me?" so
 * that the column can be read straight down. The detail — which handshake
 * failed, which approval expired — belongs to the body the row opens.
 */
export type ConnectionRowState =
  /** Working right now. */
  | "connected"
  /** Turning it on needs something from the owner. */
  | "needs-setup"
  /** Waiting on the owner's or the other side's next move. */
  | "pending"
  /** On, but not well. */
  | "attention"
  /** Deliberately off. */
  | "off";

/**
 * The catalog key for each state word.
 *
 * One mapping, inside the component that draws the column, so no embedding
 * list can word the same state differently from the row beside it. The
 * connection's OWN wording — "코드를 기다리는 중", "계정을 다시 페어링하세요" —
 * is not replaced by this; it stays in the body as the explanation, and only
 * the row is reduced to these five so the column can be read straight down.
 */
function connectionStateLabelKey(state: ConnectionRowState): string {
  switch (state) {
    case "connected": return "connectionRow.stateConnected";
    case "needs-setup": return "connectionRow.stateNeedsSetup";
    case "pending": return "connectionRow.statePending";
    case "attention": return "connectionRow.stateAttention";
    case "off": return "connectionRow.stateOff";
  }
}

const STATE_DOT: Record<ConnectionRowState, string> = {
  connected: "bg-success-fill",
  "needs-setup": "bg-muted-foreground/(--opacity-half)",
  pending: "bg-warning-fill",
  attention: "bg-destructive-fill",
  off: "bg-muted-foreground/(--opacity-half)",
};

export interface ConnectionRowProps {
  /** The name a reader would say out loud — the vendor, not the runtime. */
  label: string;
  /** Null until the surface that owns the real state has answered. The row draws no word then rather than inventing a sixth
   * one for "asking". */
  state: ConnectionRowState | null;
  /** Omit absent addresses; rich endpoint nodes own their title and tone so handshake outcomes have one representation. */
  endpoint?: ReactNode;
  /**
   * Contributed under the head and OUTSIDE the disclosure — what the row has
   * to say whether or not it is open.
   *
   * "Why is this provider missing from the model picker" is a question someone
   * has while the row is folded, so answering it in the body would put the
   * answer exactly where it cannot be read.
   */
  note?: ReactNode;
  /** Contributed beside the name — what only the embedding list knows. */
  badges?: ReactNode;
  /** Contributed at the row's right edge, outside the disclosure button. */
  action?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  /** Stem for this row's test ids and for the body's `aria-controls` id. */
  testId: string;
  children?: ReactNode;
}

export function ConnectionRow({
  label,
  state,
  endpoint = null,
  note,
  badges,
  action,
  expanded,
  onToggle,
  testId,
  children,
}: ConnectionRowProps) {
  const { t } = useTranslation();
  const bodyId = `connection-row-body-${testId.replace(/[^\w-]/g, "-")}`;

  return (
    <div
      className="min-w-0 rounded-md border border-border bg-card"
      data-connection-row={testId}
      data-testid={testId}
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <button
          type="button"
          className="flex w-full min-w-0 items-center gap-2 text-left"
          aria-expanded={expanded}
          {...(expanded ? { "aria-controls": bodyId } : {})}
          onClick={onToggle}
          data-testid={`${testId}:toggle`}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate text-body-sm font-medium">{label}</span>
              {state === null ? null : (
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 text-dense",
                    state === "attention" ? "text-destructive" : "text-muted-foreground",
                  )}
                  data-state={state}
                  data-testid={`${testId}:state`}
                >
                  <span className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[state])} aria-hidden={true} />
                  {t(connectionStateLabelKey(state))}
                </span>
              )}
              {badges}
            </span>
            {endpoint === null || endpoint === undefined || endpoint === "" ? null : (
              <span
                className="block truncate font-mono text-dense text-muted-foreground"
                {...(typeof endpoint === "string" ? { title: endpoint } : {})}
                data-testid={`${testId}:endpoint`}
              >
                {endpoint}
              </span>
            )}
          </span>
          <ChevronRight
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
            aria-hidden={true}
          />
        </button>
        {action}
      </div>

      {note === null || note === undefined ? null : (
        <div className="px-3 pb-2" data-testid={`${testId}:note`}>{note}</div>
      )}

      {expanded ? (
        <div
          id={bodyId}
          className="border-t border-border/(--opacity-medium) px-3 py-3"
          data-testid={`${testId}:detail`}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}
