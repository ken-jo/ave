/** Use info foreground tokens; accent is a surface tint and is unreadable as text or a border on light themes. */
import { chatSurface } from "./chat-surface.js";
import { useSyncExternalStore, useState, useMemo, useCallback, useEffect, useRef } from "react";
import { ChevronDown, ChevronRight, MessageSquarePlus, ArrowUp, ArrowDown, Check, X, Pencil, Pause, Play } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { Input } from "../../../components/ui/input.js";
import { isQueueItemPending, type MessageQueueView, type MessageQueueItem } from "../state/message-queue-store.js";
import { useTranslation } from "../../../i18n/react.js";
import { errorMessage } from "../../../shared/error-message.js";
import { useShortcutHint } from "../hooks/use-shortcuts.js";

interface MessageQueuePanelProps {
  store: MessageQueueView;

  onSendNow: (item: MessageQueueItem) => void;
  onSendNowShortcut?: (event: KeyboardEvent) => boolean;
  onResume?: () => void;
  paused?: boolean;
  /** The turn is parked on an approval. Rows drain at the next tool boundary, and a parked turn reaches none until the
   * approval is answered — so the strip says that instead of promising the next break-point. */
  heldByApproval: boolean;
}

export function MessageQueuePanel({ store, onSendNow, onSendNowShortcut, heldByApproval, onResume, paused }: MessageQueuePanelProps) {
  const { t } = useTranslation();
  const sendNowHint = useShortcutHint("composer.sendNow") ?? "";
  const items = useSyncExternalStore<readonly MessageQueueItem[]>(
    store.subscribe,
    () => store.getItems(),
    () => store.getItems(),
  );

  const [expanded, setExpanded] = useState(true);
  const [announcement, setAnnouncement] = useState("");
  const rowRefs = useRef<(HTMLLIElement | null)[]>([]);

  const selectedCount = useMemo(
    () => items.reduce((n, it) => (it.selected && isQueueItemPending(it) ? n + 1 : n), 0),
    [items],
  );

  const announcementRegion = <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{announcement}</span>;
  const announceStale = () => setAnnouncement(t("messageQueuePanel.staleRow"));
  const rowRefused = items.some((item) => item.paused && isQueueItemPending(item));

  const focusRow = (index: number) => {
    if (items.length === 0) return;
    const next = (index + items.length) % items.length;
    rowRefs.current[next]?.focus();
  };

  const queuePanel = items.length > 0 ? (
    <div
      className={`${chatSurface()} mb-2 min-w-0 text-micro text-input-bar-foreground`}
      data-testid="message-queue-panel"
      onKeyDownCapture={(event) => {
        if (onSendNowShortcut?.(event.nativeEvent)) event.stopPropagation();
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="flex w-full min-w-0 items-center gap-2 rounded-t-[inherit] px-3 py-2 text-left text-micro transition-colors duration-(--motion-fast) ease-enter hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus motion-reduce:transition-none"
        aria-expanded={expanded}
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
        )}
        <MessageSquarePlus className="h-3 w-3 shrink-0 text-info" />
        <span className="font-medium">{t("messageQueuePanel.panelTitle")}</span>
        <Badge variant="outline" className="px-1 py-0 text-tiny font-semibold text-info">
          {items.length}
        </Badge>
        {selectedCount > 0 && (
          <span className="min-w-0 truncate text-muted-foreground">
            · <span className="font-medium text-foreground">{t("messageQueuePanel.selectedCount", { count: selectedCount })}</span>
            <span className="ml-1 text-tiny">{t("messageQueuePanel.cmdEnterHint", { shortcut: sendNowHint })}</span>
          </span>
        )}
        {heldByApproval ? (
          <span
            className="ml-2 min-w-0 truncate font-medium text-signal"
            data-testid="message-queue-held-by-approval"
            data-signal="approval"
          >
            · {t("messageQueuePanel.heldByApprovalHint")}
          </span>
        ) : !expanded ? (
          <span className="ml-2 min-w-0 truncate text-muted-foreground">
            · {t("messageQueuePanel.collapsedSummary", { steer: items.filter(item => item.mode === "steer").length, after: items.filter(item => item.mode !== "steer").length })}
          </span>
        ) : null}
      </button>

      {(paused || rowRefused) && (
        <div
          role="status"
          className="mx-2 mb-2 flex min-w-0 items-center gap-2 rounded border border-warning/(--opacity-medium) bg-warning/(--opacity-subtle) px-2 py-1"
          data-testid={paused ? "message-queue-paused-notice" : "message-queue-row-refusal-notice"}
        >
          <Pause className="h-3 w-3 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-micro text-foreground">
            {t(paused ? "messageQueuePanel.pausedNotice" : "messageQueuePanel.rowRefusalNotice")}
          </span>
          {onResume && <button
            type="button"
            onClick={onResume}
            disabled={heldByApproval}
            aria-label={t("messageQueuePanel.resumeAriaLabel")}
            data-testid="message-queue-resume"
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-border bg-background px-1.5 text-tiny font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            {t("messageQueuePanel.resume")}
          </button>}
        </div>
      )}
      {expanded && (
        <ul
          className="flex max-h-[35vh] flex-col gap-0.5 overflow-y-auto px-2 pb-2"
          data-testid="message-queue-list"
        >
          {items.map((item, index) => (
            <MessageQueueRow
              key={item.id}
              item={item}
              rowRef={(node) => { rowRefs.current[index] = node; }}
              onToggle={() => store.toggleSelect(item.id)}
              onSendNow={() => onSendNow(item)}
              sendNowDisabled={heldByApproval}
              onRemove={() => { setAnnouncement(""); store.remove(item.id, announceStale); }}
              onEdit={(next) => { setAnnouncement(""); store.update(item.id, next, announceStale); }}
              onMoveFocus={(delta) => focusRow(index + delta)}
              position={index + 1}
              count={items.length}
              moveUpEnabled={index > 0 && isQueueItemPending(items[index - 1])}
              moveDownEnabled={index < items.length - 1 && isQueueItemPending(items[index + 1])}
              onMove={(direction) => {
                const row = rowRefs.current[index];
                const announce = (reordered: readonly MessageQueueItem[]) => {
                  const position = reordered.findIndex(candidate => candidate.id === item.id) + 1;
                  if (position === index + 1 || position === 0) return;
                  row?.focus();
                  setAnnouncement(t("messageQueuePanel.movedAnnouncement", {
                    text: item.text, position, count: reordered.length,
                  }));
                };
                void store.move(item.id, direction).then(announce);
              }}
            />
          ))}
        </ul>
      )}
    </div>
  ) : null;
  return <>{queuePanel}{announcementRegion}</>;
}

interface MessageQueueRowProps {
  item: MessageQueueItem;
  rowRef: (node: HTMLLIElement | null) => void;
  onToggle: () => void;
  onSendNow: () => void;
  /** A turn-parking approval is pending: delivery waits for its decision. */
  sendNowDisabled: boolean;
  onRemove: () => void;

  onEdit: (newText: string) => void;
  onMoveFocus: (delta: 1 | -1) => void;
  position: number;
  count: number;
  moveUpEnabled: boolean;
  moveDownEnabled: boolean;
  onMove: (direction: -1 | 1) => void;
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

function MessageQueueRow({
  item,
  rowRef,
  onToggle,
  onSendNow,
  sendNowDisabled,
  onRemove,
  onEdit,
  onMoveFocus,
  position,
  count,
  moveUpEnabled,
  moveDownEnabled,
  onMove,
}: MessageQueueRowProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Accepted by the engine, not yet delivered. The row is no longer the
  // user's to change — editing or re-injecting it would diverge from what the
  // engine already holds — but it stays visible so the message is never
  // missing from both the queue and the transcript at once.
  const handedOff = item.handedOffAs !== undefined;
  const handoffInProgress = item.handoffReservationId !== undefined;
  const locked = !isQueueItemPending(item);
  const selected = !locked && item.selected;

  useEffect(() => {
    if (locked) setEditing(false);
  }, [locked]);

  const enterEdit = useCallback(() => {
    setDraft(item.text);
    setEditing(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [item.text]);

  const commit = useCallback(() => {
    const next = draft.trim();
    if (next.length === 0) {
      setEditing(false);
      onRemove();
      return;
    }
    if (next === item.text) {
      setEditing(false);
      return;
    }
    try {
      onEdit(next);
      setEditing(false);
    } catch (err) {
      console.warn("[message-queue] edit rejected:", errorMessage(err));
    }
  }, [draft, item.text, onEdit, onRemove]);

  const cancel = useCallback(() => {
    setDraft(item.text);
    setEditing(false);
  }, [item.text]);

  return (
    <li
      ref={rowRef}
      className={
        "flex items-center gap-2 rounded border px-2 py-1 transition-colors focus:outline-none focus:ring-1 focus:ring-info/(--opacity-strong) motion-reduce:transition-none " +
        (selected
          ? "border-info/(--opacity-medium) bg-info/(--opacity-subtle)"
          : "border-transparent hover:border-info/(--opacity-muted) hover:bg-info/(--opacity-subtle)")
      }
      data-testid="message-queue-row"
      data-selected={selected ? "true" : "false"}
      aria-busy={handoffInProgress || undefined}
      aria-disabled={locked || undefined}
      tabIndex={editing ? -1 : 0}
      aria-selected={locked ? undefined : selected}
      aria-posinset={position}
      aria-setsize={count}
      aria-keyshortcuts={locked ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
      onKeyDown={(e) => {
        if (editing) return;
        if (isTextEditingTarget(e.target)) return;
        if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.target === e.currentTarget
          && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          if (!locked && (e.key === "ArrowDown" ? moveDownEnabled : moveUpEnabled)) {
            onMove(e.key === "ArrowDown" ? 1 : -1);
          }
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          onMoveFocus(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          onMoveFocus(-1);
        } else if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget
          && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          e.preventDefault();
          if (!locked) onToggle();
        } else if ((e.key === "Delete" || e.key === "Backspace") && e.target === e.currentTarget) {
          e.preventDefault();
          if (!locked) onRemove();
        }
      }}
    >
      {locked ? (
        <span aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <button
          type="button"
          onClick={onToggle}
          disabled={editing}
          className={
            "flex size-3.5 shrink-0 items-center justify-center rounded border transition-colors motion-reduce:transition-none " +
            (selected ? "border-info bg-info text-info-foreground" : "border-ui-line hover:border-info")
          }
          aria-label={selected ? t("messageQueuePanel.deselectAriaLabel") : t("messageQueuePanel.selectAriaLabel")}
          aria-pressed={selected}
        >
          {selected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
        </button>
      )}
      {editing ? (
        <Input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel();
            }
          }}
          data-testid="message-queue-row-edit"
          className="h-auto w-auto min-w-0 flex-1 rounded px-1.5 py-0.5 text-micro text-foreground"
          maxLength={8000}
          aria-label={t("messageQueuePanel.editInputAriaLabel")}
        />
      ) : (
        <span
          className={
            "min-w-0 flex-1 truncate text-micro " +
            (locked ? "text-muted-foreground" : "cursor-text text-foreground")
          }
          onDoubleClick={locked ? undefined : enterEdit}
          title={handoffInProgress
            ? t("messageQueuePanel.handoffInProgressTitle") : handedOff
            ? t("messageQueuePanel.handedOffTitle")
            : t("messageQueuePanel.doubleClickToEditTitle")}
          data-testid="message-queue-row-text"
        >
          {item.text}
        </span>
      )}
      {!editing && handoffInProgress && (
        <span
          className="shrink-0 rounded border border-info/(--opacity-medium) bg-info/(--opacity-subtle) px-1.5 py-0.5 text-tiny font-medium text-foreground"
          title={t("messageQueuePanel.handoffInProgressTitle")}
          data-testid="message-queue-row-handoff-in-progress"
        >
          {t("messageQueuePanel.handoffInProgressBadge")}
        </span>
      )}
      {!editing && handedOff && (
        <span
          className="shrink-0 rounded border border-info/(--opacity-medium) bg-info/(--opacity-subtle) px-1.5 py-0.5 text-tiny font-medium text-foreground"
          title={t("messageQueuePanel.handedOffTitle")}
          data-testid="message-queue-row-handed-off"
        >
          {t("messageQueuePanel.handedOffBadge")}
        </span>
      )}
      {!editing && item.mode && (
        <span
          className={
            "shrink-0 rounded border px-1.5 py-0.5 text-tiny font-medium " +
            (item.mode === "steer" ? "border-info/(--opacity-medium) text-foreground" : "border-border text-muted-foreground")
          }
          title={t(item.mode === "steer" ? "messageQueuePanel.modeSteerTitle" : "messageQueuePanel.modeQueueTitle")}
          data-testid="message-queue-row-mode"
          data-mode={item.mode}
        >
          {t(item.mode === "steer" ? "messageQueuePanel.modeSteer" : "messageQueuePanel.modeQueue")}
        </span>
      )}
      {!editing && !locked && item.paused && (
        <span
          className="shrink-0 rounded border border-warning/(--opacity-medium) bg-warning/(--opacity-subtle) px-1.5 py-0.5 text-tiny font-medium text-foreground"
          title={t("messageQueuePanel.pausedTitle")}
          data-testid="message-queue-row-paused"
        >
          {t("messageQueuePanel.paused")}
        </span>
      )}
      {!editing && !locked && (
        /* One action cluster, uniform 20px hit targets and a single gap so the
           actions read as a row.
           "즉시" keeps its label — it is the only destructive-adjacent action
           whose meaning an icon alone does not carry. */
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => onMove(-1)}
            disabled={!moveUpEnabled}
            className="inline-flex h-5 w-5 items-center justify-center rounded border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground disabled:opacity-40 motion-reduce:transition-none"
            aria-label={t("messageQueuePanel.moveUp")}
            title={t("messageQueuePanel.moveUp")}
            data-testid="message-queue-row-move-up"
          >
            <ArrowUp className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => onMove(1)}
            disabled={!moveDownEnabled}
            className="inline-flex h-5 w-5 items-center justify-center rounded border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground disabled:opacity-40 motion-reduce:transition-none"
            aria-label={t("messageQueuePanel.moveDown")}
            title={t("messageQueuePanel.moveDown")}
            data-testid="message-queue-row-move-down"
          >
            <ArrowDown className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={enterEdit}
            className="inline-flex h-5 w-5 items-center justify-center rounded border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground motion-reduce:transition-none"
            aria-label={t("messageQueuePanel.editButtonAriaLabel")}
            title={t("messageQueuePanel.editButtonTitle")}
            data-testid="message-queue-row-edit-button"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onSendNow}
            disabled={sendNowDisabled}
            /** `text-info` at 10px only reaches 4.1:1 on the panel — under AA. The label rests in the readable foreground and the
             * panel's hue carries the hover/focus state instead, where it is decoration rather than the thing you have to read. */
            className="inline-flex h-5 items-center gap-0.5 rounded border border-transparent px-1.5 text-tiny font-medium text-foreground transition-colors hover:border-info/(--opacity-medium) hover:bg-info/(--opacity-subtle) hover:text-info motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-50"
            aria-label={t("messageQueuePanel.sendNowAriaLabel")}
            title={t("messageQueuePanel.sendNowTitle")}
            data-testid="message-queue-row-send-now-button"
          >
            <ArrowUp className="h-3 w-3" />
            {t("messageQueuePanel.sendNowLabel")}
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex h-5 w-5 items-center justify-center rounded border border-transparent text-muted-foreground transition-colors hover:border-destructive/(--opacity-medium) hover:bg-destructive/(--opacity-subtle) hover:text-destructive motion-reduce:transition-none"
            aria-label={t("messageQueuePanel.removeAriaLabel")}
            title={t("messageQueuePanel.removeTitle")}
            data-testid="message-queue-row-remove-button"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </li>
  );
}
