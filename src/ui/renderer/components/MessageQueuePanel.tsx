import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronRight, ChevronUp, CornerDownRight, ListEnd, MessageSquarePlus, Pencil, Send, X } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { useTranslation } from "../../../i18n/react.js";
import { matchesShortcut, useShortcutHint } from "../hooks/use-shortcuts.js";
import { isQueueItemPending, type MessageQueueView, type MessageQueueItem } from "../state/message-queue-store.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS } from "../../../shared/conversation-input-limits.js";
import type { RefusedConversationDraft } from "../state/refused-conversation-drafts.js";
import { queueRefusalMessage } from "../utils/queue-refusal-message.js";
import { sentMessageLabel } from "../utils/sent-message.js";
import { QueueNotice } from "./QueueNotice.js";
import { chatSurface } from "./chat-surface.js";

const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-bar-focus";
const ROW_ACTION = `inline-flex h-5 items-center justify-center rounded text-foreground hover:bg-muted disabled:opacity-40 ${FOCUS_RING}`;

interface MessageQueuePanelProps {
  store: MessageQueueView;
  onSendNow: (item: MessageQueueItem) => void;
  onQueueShortcut?: (event: globalThis.KeyboardEvent) => boolean;
  onResume?: () => void;
  paused?: boolean;
  running?: boolean;
  notice?: string;
  /** The live figure of an over-limit draft, drawn beside the notice but outside its live region. */
  draftCount?: string;
  refusedDrafts?: readonly RefusedConversationDraft[];
  canRestoreDraft?: boolean;
  onRestoreDraft?: (id: number) => void;
  heldByApproval: boolean;
  isFocusHeld?: () => boolean;
}

function displayOrder(items: readonly MessageQueueItem[]): readonly MessageQueueItem[] {
  return [
    ...items.filter(item => !isQueueItemPending(item)),
    ...items.filter(item => isQueueItemPending(item) && item.mode === "steer"),
    ...items.filter(item => isQueueItemPending(item) && item.mode !== "steer"),
  ];
}

export function MessageQueuePanel({
  store, onSendNow, onQueueShortcut, heldByApproval, isFocusHeld, onResume, paused, running, notice, draftCount, refusedDrafts, canRestoreDraft, onRestoreDraft,
}: MessageQueuePanelProps) {
  const { t } = useTranslation();
  const headerId = useId();
  const sendNowHint = useShortcutHint("composer.sendNow");
  const clearHint = useShortcutHint("composer.stop");
  const moveUpHint = useShortcutHint("queue.moveUp");
  const moveDownHint = useShortcutHint("queue.moveDown");
  const items = useSyncExternalStore(store.subscribe, store.getItems, store.getItems);
  const [expanded, setExpanded] = useState(true);
  const [announcement, setAnnouncement] = useState("");
  const [rowNotice, setRowNotice] = useState<string>();
  const [focusedId, setFocusedId] = useState<string>();
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const ordered = displayOrder(items);
  const editable = ordered.filter(isQueueItemPending);
  const activeId = editable.find(item => item.id === focusedId)?.id ?? editable[0]?.id;
  const selectedCount = editable.filter(item => item.selected).length;
  const steerCount = items.filter(item => item.mode === "steer").length;
  const rowRefused = editable.some(item => item.paused);
  const full = items.length >= CONVERSATION_INPUT_MAX_ROWS;
  const messages = [...new Set([
    ...(full ? [t("messageQueuePanel.fullNotice")] : []),
    ...(notice ? [notice] : []),
    ...(rowNotice ? [rowNotice] : []),
    ...items.flatMap(item => item.refusalReason ? [queueRefusalMessage(item.refusalReason, item.mode === "steer" ? "steer" : undefined)] : []),
  ])];
  const hasNotice = messages.length > 0 || (refusedDrafts?.length ?? 0) > 0;
  const announceStale = () => setRowNotice(t("messageQueuePanel.staleRow"));

  const queuePanel = items.length > 0 || hasNotice ? (
    <div
      className={`@container ${chatSurface()} mb-2 min-w-0 text-micro text-input-bar-foreground`}
      data-testid="message-queue-panel"
      onKeyDownCapture={event => {
        if (event.key === "Escape" && isTextEditingTarget(event.target)) return;
        if (onQueueShortcut?.(event.nativeEvent)) event.stopPropagation();
      }}
    >
      {items.length > 0 && <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        className={`flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-t-[inherit] px-3 py-2 text-left text-micro hover:bg-muted ${FOCUS_RING}`}
        aria-expanded={expanded}
      >
        {expanded ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <MessageSquarePlus className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span id={headerId} className="font-medium">{t("messageQueuePanel.panelTitle")}</span>
        <Badge variant={full ? "warning" : "outline"} className={`px-1 py-0 text-tiny ${full ? "" : "border-ui-line"}`} data-testid="message-queue-count">
          {full ? `${items.length}/${CONVERSATION_INPUT_MAX_ROWS}` : items.length}
        </Badge>
        {selectedCount > 0 && (
          <span className="flex flex-wrap items-center gap-1 break-keep text-foreground">
            · {t("messageQueuePanel.selectedCount", { count: selectedCount })}
            {sendNowHint && <><Kbd>{sendNowHint}</Kbd> {t("messageQueuePanel.selectionSendNow")}</>}
            {clearHint && <><Kbd>{clearHint === "⎋" ? "Esc" : clearHint}</Kbd> {t("messageQueuePanel.selectionClear")}</>}
          </span>
        )}
        {heldByApproval ? (
          <span className="ml-2 min-w-0 truncate font-medium text-signal" data-testid="message-queue-held-by-approval" data-signal="approval">
            · {t("messageQueuePanel.heldByApprovalHint")}
          </span>
        ) : !expanded ? (
          <span className="text-muted-foreground">
            · {t("messageQueuePanel.collapsedSummary", { steer: steerCount, after: items.length - steerCount })}
          </span>
        ) : null}
      </button>}
      <QueueNotice
        messages={messages}
        {...(draftCount === undefined ? {} : { count: draftCount })}
        paused={items.length > 0 && paused}
        rowRefused={rowRefused}
        onResume={onResume}
        resumeDisabled={heldByApproval}
        drafts={refusedDrafts}
        canRestoreDraft={canRestoreDraft}
        onRestoreDraft={onRestoreDraft}
      />
      {expanded && items.length > 0 && (
        <TooltipProvider>
          <ul
            aria-labelledby={headerId}
            className="grid max-h-[35vh] grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-2 gap-y-0.5 overflow-y-auto px-2 pb-2"
            data-testid="message-queue-list"
          >
            {ordered.map((item, index) => {
              const editableIndex = editable.indexOf(item);
              const sameMode = (other: MessageQueueItem | undefined) => other
                && (other.mode === "steer") === (item.mode === "steer");
              return (
                <MessageQueueRow
                  key={item.id}
                  item={item}
                  rowRef={node => { if (node) rowRefs.current.set(item.id, node); else rowRefs.current.delete(item.id); }}
                  active={activeId === item.id}
                  onFocus={() => setFocusedId(item.id)}
                  onToggle={() => store.toggleSelect(item.id)}
                  onSendNow={() => onSendNow(item)}
                  sendNowDisabled={heldByApproval}
                  running={running}
                  showPaused={item.paused === true && !paused}
                  onRemove={() => { setRowNotice(undefined); store.remove(item.id, announceStale); }}
                  onEdit={next => { setRowNotice(undefined); return store.update(item.id, next, announceStale); }}
                  onMoveFocus={delta => {
                    const next = editable[(editableIndex + delta + editable.length) % editable.length];
                    if (next) rowRefs.current.get(next.id)?.focus();
                  }}
                  onFocusRow={() => { if (!isFocusHeld?.()) rowRefs.current.get(item.id)?.focus(); }}
                  position={index + 1}
                  count={ordered.length}
                  moveUpEnabled={editableIndex > 0 && Boolean(sameMode(editable[editableIndex - 1]))}
                  moveDownEnabled={editableIndex >= 0 && Boolean(sameMode(editable[editableIndex + 1]))}
                  moveUpHint={moveUpHint}
                  moveDownHint={moveDownHint}
                  onMove={direction => {
                    void store.move(item.id, direction).then(reordered => {
                      const position = displayOrder(reordered).findIndex(candidate => candidate.id === item.id) + 1;
                      if (position === index + 1 || position === 0) return;
                      const row = rowRefs.current.get(item.id);
                      if (!isFocusHeld?.() && (row?.contains(document.activeElement) || document.activeElement === document.body)) row?.focus();
                      setAnnouncement(t("messageQueuePanel.movedAnnouncement", { text: sentMessageLabel(item.text), position, count: reordered.length }));
                    });
                  }}
                />
              );
            })}
          </ul>
        </TooltipProvider>
      )}
    </div>
  ) : null;
  return <>{queuePanel}{announcement && <span role="status" aria-atomic="true" className="sr-only">{announcement}</span>}</>;
}

interface MessageQueueRowProps {
  item: MessageQueueItem;
  rowRef: (node: HTMLLIElement | null) => void;
  active: boolean;
  onFocus: () => void;
  onToggle: () => void;
  onSendNow: () => void;
  sendNowDisabled: boolean;
  showPaused: boolean;
  running?: boolean;
  onRemove: () => void;
  onEdit: (newText: string) => Promise<boolean>;
  onMoveFocus: (delta: 1 | -1) => void;
  onFocusRow: () => void;
  position: number;
  count: number;
  moveUpEnabled: boolean;
  moveDownEnabled: boolean;
  moveUpHint: string | null;
  moveDownHint: string | null;
  onMove: (direction: -1 | 1) => void;
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable
    || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);
}

function MessageQueueRow({
  item, rowRef, active, onFocus, onToggle, onSendNow, sendNowDisabled, showPaused, running, onRemove, onEdit, onMoveFocus, onFocusRow,
  position, count, moveUpEnabled, moveDownEnabled, moveUpHint, moveDownHint, onMove,
}: MessageQueueRowProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string>();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const sending = item.handoffReservationId !== undefined;
  const delivering = item.handedOffAs !== undefined;
  const locked = !isQueueItemPending(item);
  const selected = !locked && item.selected;
  const editing = !locked && draft !== undefined;
  const modeKey = item.mode === "steer" ? "messageQueuePanel.modeSteer" : "messageQueuePanel.modeQueue";
  const ModeIcon = item.mode === "steer" ? CornerDownRight : ListEnd;
  const deliveryTitle = item.afterStop ? t("messageQueuePanel.modeQueueTitle")
    : sending ? t("messageQueuePanel.handoffInProgressTitle")
    : delivering ? t("messageQueuePanel.handedOffTitle") : t("messageQueuePanel.pausedTitle");
  const label = useMemo(() => sentMessageLabel(item.text), [item.text]);
  const sendNowLabel = t(running ? "messageQueuePanel.sendNowRunningAriaLabel" : "messageQueuePanel.sendNowAriaLabel", { text: label });

  useEffect(() => { if (locked) setDraft(undefined); }, [locked]);

  const enterEdit = () => {
    setDraft(item.text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const closeEdit = () => {
    setDraft(undefined);
    requestAnimationFrame(onFocusRow);
  };

  const commit = (restoreFocus: boolean) => {
    if (draft === undefined) return;
    setDraft(undefined);
    if (restoreFocus) requestAnimationFrame(onFocusRow);
    const next = draft.trim();
    if (!next) onRemove();
    else if (next !== item.text) {
      // A refused edit left the row as it was: put the typed text back in the editor.
      void onEdit(next).then(saved => { if (!saved) setDraft(current => current ?? draft); });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (locked || editing || isTextEditingTarget(event.target)) return;
    const rowFocused = event.target === event.currentTarget;
    const moveUp = matchesShortcut("queue.moveUp", event);
    if (rowFocused && (moveUp || matchesShortcut("queue.moveDown", event))) {
      event.preventDefault();
      if (moveUp ? moveUpEnabled : moveDownEnabled) onMove(moveUp ? -1 : 1);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      onMoveFocus(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const actions = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const index = event.target instanceof HTMLButtonElement ? actions.indexOf(event.target) : -1;
      const next = event.key === "ArrowRight" ? actions[index + 1] : actions[index - 1];
      if (next) next.focus();
      else if (!rowFocused && event.key === "ArrowLeft") onFocusRow();
    } else if (rowFocused && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      onToggle();
    } else if (rowFocused && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      onRemove();
    } else if (rowFocused && event.key === "F2") {
      event.preventDefault();
      enterEdit();
    }
  };

  return (
    <li
      ref={rowRef}
      className={`group col-span-4 grid grid-cols-subgrid items-center rounded border border-transparent px-2 py-1 ${FOCUS_RING} ${selected ? "bg-info-wash hover:border-info-fill" : locked ? "" : "hover:border-ui-line hover:bg-accent"}`}
      data-testid="message-queue-row"
      data-selected={selected ? "true" : "false"}
      aria-label={label}
      aria-busy={sending || undefined}
      aria-disabled={locked || undefined}
      tabIndex={locked ? undefined : active && !editing ? 0 : -1}
      aria-posinset={position}
      aria-setsize={count}
      aria-keyshortcuts={locked ? undefined : "Alt+ArrowUp Alt+ArrowDown F2"}
      onFocus={locked ? undefined : onFocus}
      onKeyDown={handleKeyDown}
    >
      {locked ? (
        <span aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <button
          type="button"
          tabIndex={-1}
          onClick={onToggle}
          disabled={editing}
          className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${FOCUS_RING} ${selected ? "border-info-fill bg-info text-info-foreground" : "border-ui-line hover:border-info-fill"}`}
          aria-label={t("messageQueuePanel.selectAriaLabel", { text: label })}
          aria-pressed={selected}
        >
          {selected && <Check className="size-3" strokeWidth={3} aria-hidden="true" />}
        </button>
      )}
      {editing ? (
        <Textarea
          ref={inputRef}
          rows={Math.min(5, item.text.split("\n").length)}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onBlur={() => commit(false)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              commit(true);
            } else if (event.key === "Escape") {
              event.preventDefault();
              closeEdit();
            }
          }}
          data-testid="message-queue-row-edit"
          className={`col-span-3 h-auto min-h-0 w-auto min-w-0 resize-none rounded px-1.5 py-0.5 text-micro text-foreground ${FOCUS_RING}`}
          maxLength={CONVERSATION_INPUT_MAX_CHARS}
          aria-label={t("messageQueuePanel.editInputAriaLabel", { text: label })}
        />
      ) : (
        <>
          <span
            className={`min-w-0 ${locked ? "text-muted-foreground" : "cursor-text text-foreground"}`}
            onDoubleClick={locked ? undefined : enterEdit}
            title={locked ? deliveryTitle : t("messageQueuePanel.doubleClickToEditTitle")}
            data-testid="message-queue-row-text"
          >
            <span className="block truncate">{label}</span>
            {item.terminalWaiting && <span className="block break-words text-muted-foreground">{t("messageQueuePanel.terminalWaiting")}</span>}
          </span>
          {item.mode && !item.afterStop && (
            <Badge
              variant="outline"
              className={`col-start-3 justify-self-end px-1.5 py-0 text-tiny @max-[360px]:px-1 @max-[360px]:py-0.5 ${selected ? "border-info-fill" : "border-ui-line"}`}
              title={t(item.mode === "steer" ? "messageQueuePanel.modeSteerTitle" : "messageQueuePanel.modeQueueTitle")}
              data-testid="message-queue-row-mode"
              data-mode={item.mode}
            >
              {/* A narrow panel gives the row text the width: the chip keeps its name for assistive tech and shows a glyph. */}
              <ModeIcon className="hidden size-3 @max-[360px]:block" aria-hidden="true" data-testid="message-queue-row-mode-icon" />
              <span className="@max-[360px]:sr-only">{t(modeKey)}</span>
            </Badge>
          )}
          <div className="col-start-4 flex flex-col items-end">
            {(locked || showPaused) && (
              <Badge
                variant={locked ? "info" : "warning"}
                className="px-1.5 py-0 text-tiny"
                title={deliveryTitle}
                data-testid={item.afterStop ? "message-queue-row-after-stop" : sending ? "message-queue-row-handoff-in-progress" : delivering ? "message-queue-row-handed-off" : "message-queue-row-paused"}
              >
                {t(item.afterStop ? "composerBusyEnter.queueAction" : sending ? "messageQueuePanel.handoffInProgressBadge" : delivering ? "messageQueuePanel.handedOffBadge" : "messageQueuePanel.paused")}
              </Badge>
            )}
            {!locked && (
              <div className="flex items-center justify-end gap-0.5">
                <div className="hidden items-center gap-0.5 group-hover:flex group-focus-within:flex @min-[560px]:flex">
                  <QueueMoveButton direction={-1} text={label} hint={moveUpHint} disabled={!moveUpEnabled} onMove={onMove} />
                  <QueueMoveButton direction={1} text={label} hint={moveDownHint} disabled={!moveDownEnabled} onMove={onMove} />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={enterEdit}
                    className={`${ROW_ACTION} w-5`}
                    aria-label={t("messageQueuePanel.editButtonAriaLabel", { text: label })}
                    title={t("messageQueuePanel.editButtonTitle")}
                    data-testid="message-queue-row-edit-button"
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                  </button>
                </div>
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={onSendNow}
                  disabled={sendNowDisabled}
                  className={`${ROW_ACTION} gap-0.5 px-1.5 text-tiny font-medium whitespace-nowrap @max-[560px]:w-5 @max-[560px]:px-0`}
                  aria-label={sendNowLabel}
                  title={sendNowLabel}
                  data-testid="message-queue-row-send-now-button"
                >
                  {/* Send is the mark in both forms, so the icon-only button never reads as the composer's Stop right
                      below it. Mid-turn, Send now stops the running response first: a small stop badge in the corner
                      says so as a modifier of Send, not as a Stop control of its own. */}
                  {/* The badge stays inside the 14px icon box, so the label keeps its gap and the icon-only form
                      matches; the glyph is notched under it rather than ringed, so no ground colour is repeated. */}
                  <span className="relative inline-flex size-3.5 shrink-0 items-start justify-start" aria-hidden="true" data-testid="message-queue-row-send-now-mark">
                    <Send className={`size-3 ${running ? "ave-glyph-notch-br" : ""}`} aria-hidden="true" />
                    {running && (
                      <span
                        // Forced colors replace backgrounds with Canvas, which would erase a bg-current badge: keep it CanvasText.
                        className="absolute right-0 bottom-0 size-1.5 bg-current forced-colors:bg-[CanvasText]"
                        data-testid="message-queue-row-send-now-stop-badge"
                      />
                    )}
                  </span>
                  <span className="@max-[560px]:hidden">{t("messageQueuePanel.sendNowLabel")}</span>
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={onRemove}
                  className={`${ROW_ACTION} w-5`}
                  aria-label={t("messageQueuePanel.removeAriaLabel", { text: label })}
                  title={t("messageQueuePanel.removeTitle")}
                  data-testid="message-queue-row-remove-button"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </li>
  );
}

function QueueMoveButton({ direction, text, hint, disabled, onMove }: {
  direction: -1 | 1;
  text: string;
  hint: string | null;
  disabled: boolean;
  onMove: (direction: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  const up = direction === -1;
  const Icon = up ? ChevronUp : ChevronDown;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          tabIndex={-1}
          onClick={() => onMove(direction)}
          disabled={disabled}
          className={`${ROW_ACTION} w-5`}
          aria-label={t(up ? "messageQueuePanel.moveUpAriaLabel" : "messageQueuePanel.moveDownAriaLabel", { text })}
          data-testid={up ? "message-queue-row-move-up" : "message-queue-row-move-down"}
        >
          <Icon className="size-3" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1">
        {t(up ? "messageQueuePanel.moveUp" : "messageQueuePanel.moveDown")}
        {hint && <Kbd>{hint}</Kbd>}
      </TooltipContent>
    </Tooltip>
  );
}
