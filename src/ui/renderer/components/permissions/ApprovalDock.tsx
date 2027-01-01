import { chatSurface } from "../chat-surface.js";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { canonicalStringify } from "../../../../shared/canonical-json.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatLocalClock, formatMediumDateTime } from "../../../../shared/format-time.js";
import type { ApprovalDecisionExtras } from "../../hooks/use-approval.js";
import type { ReviewerSuggestion } from "../../hooks/use-permission-signals.js";
import type { ApprovalChoice, ApprovalRequest } from "../../types.js";
import type { UserApprovalVerdict } from "../../../../shared/permissions-events.js";
import { Button } from "../../../../components/ui/button.js";
import { Badge } from "../../../../components/ui/badge.js";
import { useOnboardingBlocker } from "../../../../components/ui/modal-presence.js";
import { approvalAction } from "./approval-action.js";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { FLOATING_LANE_ITEM_WIDTH } from "../FloatingRightLane.js";
import { MODAL_DIALOG_SELECTOR, TEST_IDS, testIdSelector } from "../../../../shared/test-ids.js";
import { isIdStandInTitle, resolveConversationTitle } from "../../../../shared/conversation-title.js";

const APPROVAL_ARMING_DELAY_MS = 500;
const APPROVAL_PANEL_SELECTOR = '[data-testid="tool-approval-panel"]';
// The dock, or the card in it, takes the keyboard focus by itself when a request comes, so that the answer keys work. A box
// the person did not move to must not look chosen: neither draws the focus outline. The controls inside keep theirs.
const SELF_FOCUSED = "outline-none [&_[data-testid=tool-approval-panel]]:outline-none";

function isTextField(element: Element): boolean {
  if (element instanceof HTMLInputElement) {
    return ["text", "search", "email", "password", "tel", "url", "number"].includes(element.type);
  }
  return element.closest('textarea, [role="textbox"], [contenteditable]:not([contenteditable="false"])') !== null;
}

function focusedTextField(): Element | null {
  const active = document.activeElement;
  return active && isTextField(active) ? active : null;
}

function useApprovalKeyboard(requestId: string | null) {
  const armedAtRef = useRef(Infinity);
  const spaceTargetRef = useRef<EventTarget | null>(null);

  useLayoutEffect(() => {
    // Use the same clock as the keydown so a queued event cannot age into a decision.
    armedAtRef.current = requestId === null ? Infinity : new Event("keydown").timeStamp + APPROVAL_ARMING_DELAY_MS;
    spaceTargetRef.current = null;
  }, [requestId]);

  function onKeyDownCapture(event: ReactKeyboardEvent<HTMLElement>) {
    const key = event.key.toLowerCase();
    if (key !== "enter" && key !== " " && key !== "a" && key !== "d" && key !== "escape") return;
    const { target } = event;
    const startedFocused = target instanceof Element && target === document.activeElement;
    if (startedFocused && isTextField(target) && (key === " " || key === "a" || key === "d" || event.nativeEvent.isComposing)) return;
    if (
      !startedFocused || event.repeat || event.nativeEvent.isComposing
      || event.nativeEvent.timeStamp < armedAtRef.current
    ) {
      if (key === " " && !event.repeat) spaceTargetRef.current = null;
      event.preventDefault();
      event.stopPropagation();
    } else if (key === " ") {
      spaceTargetRef.current = target;
    }
  }

  function onKeyUpCapture(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key !== " ") return;
    const pressedTarget = spaceTargetRef.current;
    spaceTargetRef.current = null;
    if (event.target instanceof Element && isTextField(event.target)) return;
    if (pressedTarget !== event.target || event.target !== document.activeElement) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  return {
    onKeyDownCapture,
    onKeyUpCapture,
    onBlurCapture: () => { spaceTargetRef.current = null; },
  };
}

/** A covered pane keeps its requesting conversation visible and reachable. */
export function CoveredConversationApprovalDock({
  conversation,
  ...props
}: Omit<ApprovalDockProps, "conversationLabel"> & {
  conversation: Parameters<typeof resolveConversationTitle>[0];
}) {
  const { t } = useTranslation();
  const title = resolveConversationTitle(conversation, t);
  return <ApprovalDock {...props} conversationLabel={t("approvalAttribution.paneConversation", { title })}
    {...(isIdStandInTitle(conversation.sessionId, title) ? {} : { conversationTitle: title })} />;
}

export interface ApprovalDockProps {
  /** The requests this surface draws, head first. */
  queue: readonly ApprovalRequest[];
  /** What the card calls the conversation that asked; the tile's title, not its id. */
  conversationLabel: string;
  /** The title of the conversation or work item that asked, when the surface has one; the review details name it by this. */
  conversationTitle?: string;
  /** For a conversation without a title that no surface holds: the app's sentence of when it started. */
  conversationStarted?: string;
  /** Return to the conversation while another surface covers its pane. */
  onOpenConversation?: () => void;
  proposedChoice?: ApprovalChoice | null;
  onDecide: (
    choice: ApprovalChoice,
    pattern?: string,
    extras?: ApprovalDecisionExtras,
  ) => void | Promise<void>;
  onOpenPermanentDeny?: (request: ApprovalRequest, verdict: UserApprovalVerdict) => void;
  interactionLocked?: boolean;
  /**
   * Stops the running turn. The card stands where the message field and its Stop button are, so while a turn runs the
   * card carries Stop itself, at a fixed place in its header: the person can stop at any time, not only after answering.
   */
  onStop?: () => void;
  /** The window's held reviewer suggestion, drawn as a band inside the card. A card is the only place it appears, so a suggestion raised while none is up waits for the next one. */
  reviewerSuggestion?: ReviewerSuggestion | null;
}

/** The surface a dock belongs to: the nearest `data-approval-scope` ancestor; a pane's frame, or a side chat's panel. Everything the dock does to its surroundings (inert the composer it covers, hand focus to a question card) stays inside it,
 * so a card raised by one tile is invisible to the keyboard and the composer of every other. A scope holds at most one composer, and may hold none: a pane routed to a view draws its conversation's card in its settle slot with nothing to cover. */
function approvalScopeOf(root: Element | null): HTMLElement | null {
  return root?.closest<HTMLElement>("[data-approval-scope]") ?? null;
}

/** Is a surface that takes over `target`'s composer on screen? A modal dialog anywhere; it is portaled to the body; or an approval card inside the
 * composer's own surface. A card in the tile next door is not one: that tile's keys keep working. A composer in no surface has the window for one. */
export function blockingSurfaceCovers(target: EventTarget | null): boolean {
  if (document.querySelector(MODAL_DIALOG_SELECTOR) !== null) return true;
  const scope = target instanceof Element ? approvalScopeOf(target) : null;
  return (scope ?? document).querySelector(testIdSelector(TEST_IDS.approvalDock)) !== null;
}

/** May a card rooted at `root` take focus? Only when nothing else has it, or when what has it is inside the card's own surface; a user
 * typing in another tile is never interrupted by a card that is not theirs. The approval dock and the user-question card apply the same rule. */
export function focusIsFreeFor(root: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return true;
  return approvalScopeOf(root)?.contains(active) === true;
}

/** The composers a scope can hold: the main dock's, or a side chat's. */
const COMPOSER_SELECTOR = '[data-composer-placement], [data-testid="side-chat-composer-dock"]';
/** What waits hidden behind the card: the composer, and a question card drawn outside it (a side chat's, a routed pane's). */
const COVERED_SELECTOR = `${COMPOSER_SELECTOR}, ${testIdSelector(TEST_IDS.questionOverlay)}`;
/** The card's gap, in rem, to the pane's bottom edge: the composer box's own, so the two bottoms line up. */
const CARD_BOTTOM_REM = 0.75;
const CARD_BOTTOM = `max(${CARD_BOTTOM_REM}rem, env(safe-area-inset-bottom, 0px))`;
/** The narrowest card, in rem, that still sits beside the scope's floating lane; a narrower pane stacks the lane above it. */
const MIN_CARD_BESIDE_LANE_REM = 24;
/** The height, in rem, a lane stacked above the card is given before the card shortens; the lane scrolls, so its own decisions
 * stay reachable. */
const MIN_LANE_ABOVE_CARD_REM = 10;
/** Below that height the card keeps its 8rem floor and the lane yields instead, down to this; it ends above the
 * card either way, and both scroll. Panes shorter than the two floors (under ~14rem of body) are below the supported size. */
const MIN_LANE_VISIBLE_REM = 4;
const DOCK_SELECTOR = testIdSelector(TEST_IDS.approvalDock);
/** Each dock's lane reserve per scope: a routed board's dock and its conversation's dock can share one pane. */
const laneReserveClaims = new WeakMap<HTMLElement, Map<object, number>>();

/** Records `owner`'s reserve (`null` withdraws it) and sets the scope's `--approval-dock-lane-reserve` to the largest one still
 * claimed; FloatingRightLane reads it as its bottom inset. The name stays literal so the CSS-variable check sees the writer. */
function claimLaneReserve(scope: HTMLElement, owner: object, reserve: number | null): void {
  const claims = laneReserveClaims.get(scope) ?? new Map<object, number>();
  if (reserve === null) claims.delete(owner);
  else claims.set(owner, reserve);
  laneReserveClaims.set(scope, claims);
  if (claims.size === 0) scope.style.removeProperty("--approval-dock-lane-reserve");
  else scope.style.setProperty("--approval-dock-lane-reserve", `${Math.max(...claims.values())}px`);
}

interface DockLayout {
  /** The least height, in px, that hides the whole composer behind the card; 0 when the scope draws none. */
  coverHeight: number;
  /** Horizontal insets that end the card left of the floating lane, or `null` for the default insets. */
  insets: { left: number; right: number } | null;
  /** Room, in px from the box's top, kept for a lane stacked above the card; 0 when no lane sits above it. */
  laneRoom: number;
  /** Another dock in the scope paints over this one (same layer, later in the document), so this one takes no input. */
  covered: boolean;
}

const NO_LAYOUT: DockLayout = { coverHeight: 0, insets: null, laneRoom: 0, covered: false };

function sameLayout(a: DockLayout, b: DockLayout): boolean {
  return a.coverHeight === b.coverHeight && a.laneRoom === b.laneRoom && a.covered === b.covered
    && a.insets?.left === b.insets?.left && a.insets?.right === b.insets?.right;
}

/** Lays the card out against its scope's composer and floating lane (host and extension cards). The card always stands over the
 * composer and grows to its height. In a wide pane the card ends left of the lane, its left edge in line with the composer; in a
 * narrow one the lane ends above the card, which shortens to its 8rem floor before it squeezes the lane below
 * MIN_LANE_ABOVE_CARD_REM; past that the lane shrinks. The two never overlap, and both scroll. */
function useDockLayout(rootRef: { readonly current: HTMLElement | null }, active: boolean) {
  const [layout, setLayout] = useState<DockLayout>(NO_LAYOUT);
  const measureRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const box = root ? ((root.offsetParent as HTMLElement | null) ?? root.parentElement) : null;
    if (!active || !root || !box) return;
    const scope = approvalScopeOf(root);
    const found = scope?.querySelector<HTMLElement>(COMPOSER_SELECTOR) ?? null;
    const composer = found && box.contains(found) ? found : null;
    const owner = {};
    const reserve = (px: number | null) => {
      if (scope) claimLaneReserve(scope, owner, px);
    };
    const resizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule());
    const measure = () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const gap = 0.5 * rem;
      const inset = 0.75 * rem;
      const laneMin = MIN_LANE_ABOVE_CARD_REM * rem;
      const boxRect = box.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();

      const lane = scope?.querySelector<HTMLElement>('[data-testid="floating-right-lane"]') ?? null;
      const occupants = lane
        ? [...lane.children].map((child) => child.getBoundingClientRect()).filter((rect) => rect.width > 0 && rect.height > 0)
        : [];
      const laneLeft = Math.min(...occupants.map((rect) => rect.left));
      const maxWidth = Number.parseFloat(getComputedStyle(root).maxWidth);
      const naturalWidth = Math.min(Number.isFinite(maxWidth) ? maxWidth : Number.POSITIVE_INFINITY, boxRect.width - 2 * inset);
      const naturalRight = boxRect.left + (boxRect.width + naturalWidth) / 2;
      let insets: DockLayout["insets"] = null;
      let laneAbove = false;
      if (lane && occupants.length > 0 && rootRect.height > 0 && naturalRight + gap > laneLeft) {
        if (laneLeft - gap - (boxRect.left + inset) >= MIN_CARD_BESIDE_LANE_REM * rem) {
          insets = {
            left: Math.round(Math.max(inset, (boxRect.width - naturalWidth) / 2)),
            right: Math.round(boxRect.right - laneLeft + gap),
          };
        } else {
          laneAbove = true;
        }
      }
      const laneTop = lane?.getBoundingClientRect().top ?? boxRect.top;
      const laneRoom = laneAbove ? Math.max(0, Math.round(laneTop - boxRect.top + laneMin + gap)) : 0;

      const composerRect = composer?.getBoundingClientRect();
      const coverHeight = composerRect && composerRect.height > 0
        ? Math.max(0, Math.ceil(boxRect.bottom - composerRect.top - CARD_BOTTOM_REM * rem))
        : 0;

      if (laneAbove && lane) {
        const laneBottom = ((lane.offsetParent as HTMLElement | null) ?? lane.parentElement ?? lane).getBoundingClientRect().bottom;
        // The lane ends a gap above the card. The card yields to MIN_LANE_ABOVE_CARD_REM first (laneRoom caps it), then holds its
        // floor while the lane shrinks, so the two never overlap in a supported pane.
        const most = Math.max(0, Math.round(laneBottom - (laneTop + MIN_LANE_VISIBLE_REM * rem)));
        reserve(Math.min(most, Math.max(0, Math.round(laneBottom - rootRect.top + gap))));
      } else {
        reserve(null);
      }
      // Docks share one layer, so a later one in the document paints over an earlier one it overlaps (a routed board's dock
      // under its conversation's). The covered one goes inert until it is revealed, so keys and Tab reach only the visible card.
      const covered = scope !== null && rootRect.width > 0 && rootRect.height > 0
        && [...scope.querySelectorAll<HTMLElement>(DOCK_SELECTOR)].some((other) => {
          if (other === root || !(root.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
          resizes?.observe(other);
          const rect = other.getBoundingClientRect();
          return rect.left < rootRect.right && rect.right > rootRect.left && rect.top < rootRect.bottom && rect.bottom > rootRect.top;
        });
      const next = { coverHeight, insets, laneRoom, covered };
      setLayout((current) => (sameLayout(current, next) ? current : next));
    };
    measureRef.current = measure;
    measure();
    let frame = 0;
    function schedule() {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }
    // Lane occupants come and go with host and extension requests anywhere in the scope.
    const mutations = scope ? new MutationObserver(schedule) : null;
    mutations?.observe(scope as HTMLElement, { childList: true, subtree: true });
    resizes?.observe(box);
    resizes?.observe(root);
    if (composer) resizes?.observe(composer);
    return () => {
      measureRef.current = null;
      if (frame !== 0) cancelAnimationFrame(frame);
      mutations?.disconnect();
      resizes?.disconnect();
      reserve(null);
    };
  }, [active, rootRef]);
  // A new layout moves the card without always resizing it; measure once more after each commit. An unchanged layout
  // keeps its state object, so this settles.
  useLayoutEffect(() => {
    measureRef.current?.();
  });
  return active ? layout : NO_LAYOUT;
}

function pendingQuestionIn(scope: HTMLElement | null): HTMLElement | null {
  return scope?.querySelector<HTMLElement>(testIdSelector(TEST_IDS.questionOverlay)) ?? null;
}

/** Another dock still pending in the scope keeps focus: the question and the composer stay behind it until it is answered.
 * Only an interactive dock can take it; true once focus is in that dock or deliberately elsewhere (a draft, another tile). */
function focusRemainingDock(scope: HTMLElement | null): boolean {
  const dock = [...(scope?.querySelectorAll<HTMLElement>(DOCK_SELECTOR) ?? [])].find((each) => !each.inert);
  if (!dock) return false;
  // Text being written elsewhere in the scope keeps its caret, as when a card first arrives.
  if (focusIsFreeFor(dock) && !focusedTextField()) (dock.querySelector<HTMLElement>(APPROVAL_PANEL_SELECTOR) ?? dock).focus();
  return dock.contains(document.activeElement) || focusedTextField() !== null || !focusIsFreeFor(dock);
}

/** A covered dock that the closing one will reveal once its layout catches up. */
function coveredDockIn(scope: HTMLElement | null): boolean {
  return (scope?.querySelector(`${DOCK_SELECTOR}[inert]`) ?? null) !== null;
}

function focusPendingQuestion(scope: HTMLElement | null): boolean {
  const overlay = pendingQuestionIn(scope);
  if (!overlay) return false;
  // In priority order, one selector at a time: a selector list matches in document order, and the question
  // card is itself a tab stop that precedes its answers; a list would focus the card instead of the first answer.
  const selectors = [
    '[role="option"][tabindex="0"]:not(:disabled)',
    '[role="option"]:not(:disabled)',
    'button:not(:disabled)',
    '[tabindex="0"]',
  ];
  for (const selector of selectors) {
    const target = overlay.querySelector<HTMLElement>(selector);
    if (!target) continue;
    target.focus();
    return document.activeElement === target;
  }
  return false;
}

/** Bottom foreground approval surface, one per drawing surface. The dock is deliberately an absolutely positioned sibling of the content of the surface that draws it; a pane's body or a side chat's panel. It never changes that content's measured height and it does not portal over the viewport, so the user can keep
 * reading and navigating around the card, and a card in one tile leaves every other tile untouched: no backdrop, no focus steal, no inert composer outside its own scope. All ApprovalRequest variants share this one queue head and no approval surface uses role=dialog, aria-modal, a backdrop, a focus trap, or body scroll lock. */
export const ApprovalDock = memo(function ApprovalDock({
  queue,
  conversationLabel,
  conversationTitle,
  onOpenConversation,
  proposedChoice = null,
  onDecide,
  onOpenPermanentDeny,
  interactionLocked = false,
  onStop,
  reviewerSuggestion = null,
}: ApprovalDockProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const request = queue[0] ?? null;
  const requestId = request?.id ?? null;
  const approvalKeyboard = useApprovalKeyboard(requestId);
  const activeRequestIdRef = useRef<string | null>(requestId);
  activeRequestIdRef.current = requestId;
  const rootRef = useRef<HTMLElement>(null);
  const { coverHeight, insets: laneInsets, laneRoom, covered } = useDockLayout(rootRef, requestId !== null);
  // A dock overlapping this one owns a decision in the same scope. Pane and panel visibility govern registration.
  const blockerOwner = useMemo(() => Symbol(requestId ?? undefined), [requestId]);
  useOnboardingBlocker(request !== null, "decision", undefined, blockerOwner);
  // The scope outlives the section: once the queue empties the section is gone, and the focus handoff
  // below still has to find this surface's question card. Captured at commit while the section is mounted.
  const scopeRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (rootRef.current) scopeRef.current = approvalScopeOf(rootRef.current);
  });
  const previousRequestIdRef = useRef<string | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusFrameRef = useRef<number | null>(null);
  const dockHadFocusBeforeRender =
    requestId === null && rootRef.current?.contains(document.activeElement) === true;

  const focusApprovalCard = useCallback(() => {
    const root = rootRef.current;
    (root?.querySelector<HTMLElement>(APPROVAL_PANEL_SELECTOR) ?? root)?.focus();
  }, []);

  useEffect(() => () => {
    if (returnFocusFrameRef.current !== null) {
      cancelAnimationFrame(returnFocusFrameRef.current);
    }
  }, []);

  useEffect(() => {
    const previousRequestId = previousRequestIdRef.current;

    if (previousRequestId === null && requestId !== null) {
      // Take focus only from our own surface. Someone working in another tile keeps their caret; the card waits for them to come over.
      if (focusIsFreeFor(rootRef.current)) {
        const activeElement = document.activeElement;
        returnFocusRef.current =
          activeElement instanceof HTMLElement && activeElement !== document.body
            ? activeElement
            : null;
        if (!focusedTextField()) focusApprovalCard();
      } else {
        returnFocusRef.current = null;
      }
      previousRequestIdRef.current = requestId;
    } else if (
      previousRequestId !== null &&
      requestId !== null &&
      previousRequestId !== requestId
    ) {
      // Focus parked on the dock itself is a typist's (see below); only they move it into a card.
      const parked = document.activeElement === rootRef.current;
      if (!parked && focusIsFreeFor(rootRef.current) && !focusedTextField()) focusApprovalCard();
      previousRequestIdRef.current = requestId;
    } else if (previousRequestId !== null && requestId === null) {
      const returnTarget = returnFocusRef.current;
      returnFocusRef.current = null;
      const scope = scopeRef.current;
      const hasPendingQuestion = pendingQuestionIn(scope) !== null;
      if (hasPendingQuestion || dockHadFocusBeforeRender) {
        if (returnFocusFrameRef.current !== null) {
          cancelAnimationFrame(returnFocusFrameRef.current);
        }
        const completeFocusHandoff = (attempt: number) => {
          returnFocusFrameRef.current = null;
          if (activeRequestIdRef.current !== null) return;
          // Focus the user moved anywhere since the card closed stays where it is.
          const active = document.activeElement;
          if (active !== null && active !== document.body && rootRef.current?.contains(active) !== true) return;
          if (focusRemainingDock(scope)) return;
          // A covered dock takes focus once it is revealed; the question behind it waits.
          if (coveredDockIn(scope)) {
            if (attempt < 3) returnFocusFrameRef.current = requestAnimationFrame(() => completeFocusHandoff(attempt + 1));
            return;
          }
          // A question can arrive while its composer subtree is inert beneath the approval overlay. Its one-shot mount
          // focus cannot run again, so hand focus to the now-visible question before restoring the older composer/route target.
          if (focusPendingQuestion(scope)) return;
          if (attempt < 3 && pendingQuestionIn(scope) !== null) {
            returnFocusFrameRef.current = requestAnimationFrame(
              () => completeFocusHandoff(attempt + 1),
            );
            return;
          }
          // Restore only if focus is still free: the card's own button went away with it, so focus sits on the body. If something else took
          // focus meanwhile (the agent clicking into a browser tab it was just allowed to type in, or the user moving on), leave it there.
          if (returnTarget?.isConnected && focusIsFreeFor(rootRef.current)) returnTarget.focus();
        };
        returnFocusFrameRef.current = requestAnimationFrame(() => completeFocusHandoff(0));
        previousRequestIdRef.current = requestId;
      }
    }

    previousRequestIdRef.current = requestId;
  }, [dockHadFocusBeforeRender, focusApprovalCard, requestId]);

  // A dock that another dock now covers hands its focus to the visible one rather than dropping it to the page; a revealed
  // dock takes focus the closed one left on the page, and leaves any the user has moved elsewhere.
  const wasCoveredRef = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const revealed = wasCoveredRef.current && !covered;
    wasCoveredRef.current = covered;
    if (covered && root?.contains(document.activeElement)) focusRemainingDock(approvalScopeOf(root));
    const active = document.activeElement;
    if (revealed && (active === null || active === document.body)) focusApprovalCard();
  }, [covered, focusApprovalCard]);

  // The composer and any question behind the card are hidden and disabled until every dock in the scope is answered; a draft
  // stays mounted.
  useEffect(() => {
    if (requestId === null) return;
    const root = rootRef.current;
    const scope = approvalScopeOf(root);
    if (!root || !scope) return;

    const obscure = () => {
      for (const behind of scope.querySelectorAll<HTMLElement>(COVERED_SELECTOR)) {
        // Someone typing goes to the dock, not to the panel that owns the decision keys, so the rest of their sentence can
        // neither land in the hidden draft nor answer the card. Tab or a click enters the card.
        const active = document.activeElement;
        if (behind.contains(active)) {
          if (focusedTextField()) root.focus();
          else focusApprovalCard();
        }
        behind.inert = true;
        behind.setAttribute("inert", "");
        behind.setAttribute("aria-hidden", "true");
        behind.style.visibility = "hidden";
      }
    };

    obscure();
    const observer = new MutationObserver(obscure);
    observer.observe(scope, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (scope.querySelector(DOCK_SELECTOR) !== null) return;
      for (const behind of scope.querySelectorAll<HTMLElement>(COVERED_SELECTOR)) {
        behind.inert = false;
        behind.removeAttribute("inert");
        behind.removeAttribute("aria-hidden");
        behind.style.removeProperty("visibility");
      }
    };
  }, [focusApprovalCard, requestId]);

  if (!request) return null;

  const title = approvalAction(request, t).title;
  const remaining = Math.max(0, queue.length - 1);
  const roomAbove = `calc(100% - ${CARD_BOTTOM} - 0.75rem)`;
  const laneCap = laneRoom > 0 ? `, calc(100% - ${CARD_BOTTOM} - ${laneRoom}px)` : "";

  const decide = (
    choice: ApprovalChoice,
    pattern?: string,
    extras?: ApprovalDecisionExtras,
  ) => {
    if (interactionLocked || covered || activeRequestIdRef.current !== request.id) return;
    if (extras === undefined) {
      void onDecide(choice, pattern);
    } else {
      void onDecide(choice, pattern, extras);
    }
  };

  return (
    <section
      ref={rootRef}
      {...approvalKeyboard}
      tabIndex={-1}
      data-pip-reservation
      className={`${chatSurface({ elevation: "signal", shape: "composer" })} pointer-events-auto absolute z-40 mx-auto flex min-w-0 max-w-[calc(var(--reading-column-max)-1.5rem)] flex-col overflow-x-hidden overflow-y-auto overscroll-contain text-input-bar-foreground ${SELF_FOCUSED}`}
      style={{
        left: laneInsets === null ? "max(0.75rem, env(safe-area-inset-left, 0px))" : `${laneInsets.left}px`,
        right: laneInsets === null ? "max(0.75rem, env(safe-area-inset-right, 0px))" : `${laneInsets.right}px`,
        width: "auto",
        bottom: CARD_BOTTOM,
        // A minimum wins over the maximum below, so the card outgrows its usual cap to hide a tall composer.
        minHeight: coverHeight > 0 ? `min(${coverHeight}px, ${roomAbove}${laneCap})` : undefined,
        maxHeight: `min(48dvh, 28rem, max(8rem, ${roomAbove})${laneRoom > 0 ? `, max(8rem${laneCap})` : ""})`,
      }}
      data-testid={TEST_IDS.approvalDock}
      data-signal="approval"
      data-overlay-position="bottom"
      data-approval-request-id={request.id}
      data-approval-covered={covered ? "" : undefined}
      inert={covered}
      aria-hidden={covered ? true : undefined}
      data-approval-tool-name={request.toolName}
      data-approval-args={canonicalStringify(request.args)}
      role="region"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      {/* One visible header for every kind — same title placement, same
          queue-depth chip, regardless of what raised the request. */}
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b px-3 py-2">
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-body-sm font-semibold">
          {title}
        </h2>
        {onStop ? (
          <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={onStop} data-testid="approval-dock-stop">
            {t("approvalDock.stop")}
          </Button>
        ) : null}
        {remaining > 0 ? (
          <Badge
            variant="outline"
            className="shrink-0 font-normal text-muted-foreground"
            data-testid={TEST_IDS.approvalDockQueueDepth}
            aria-label={t("toolApprovalDialog.pendingCount", { count: remaining })}
          >
            1 / {queue.length}
          </Badge>
        ) : null}
      </header>
      {onOpenConversation ? (
        <div className="border-b px-3 py-2 text-micro">
          <button type="button" className="text-primary underline" onClick={onOpenConversation}>
            {t("approvalAttribution.returnToConversation")}
          </button>
        </div>
      ) : null}
      <p id={descriptionId} className="sr-only">
        {t("toolApprovalDialog.dialogDescription")}
      </p>

      {/* One frame for every kind. Path-grant (out-of-allowed-dir) requests
          render their evidence and decisions INSIDE ToolApprovalContent —
          the dock never forks to a second component with its own visual
          language. */}
      <ToolApprovalContent
        key={request.id}
        actionTitleVisible={false}
        scrollWhenShort
        keepEvidenceViewport
        open
        request={request}
        conversationLabel={conversationLabel}
        {...(conversationTitle === undefined ? {} : { conversationTitle })}
        pendingCount={queue.length}
        onDecide={decide}
        onOpenPermanentDeny={onOpenPermanentDeny}
        proposedChoice={proposedChoice}
        interactionLocked={interactionLocked}
        reviewerSuggestion={reviewerSuggestion}
        helpBlockerOwner={!covered ? blockerOwner : undefined}
      />

      <ApprovalRequestStatus queue={queue} />
    </section>
  );
});

export function ApprovalRequestStatus({ queue }: Pick<ApprovalDockProps, "queue">) {
  const { t } = useTranslation();
  const request = queue[0];
  const remaining = queue.length - 1;

  return (
    <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {request && (
        <span key={request.id}>
          {t("toolApprovalDialog.waitingForApproval")}. {approvalAction(request, t).title}. {request.toolName}. {remaining > 0
            ? t("toolApprovalDialog.pendingCount", { count: remaining })
            : ""}
        </span>
      )}
    </p>
  );
}

/** The answer-shaped card for a request that names no conversation; a host or plugin ask; drawn in the focused pane's floating lane. Not a dock. A dock covers the composer of the surface whose turn is parked, and there is no such surface here: no composer waits on this answer, so the card inerts nothing and takes
 * nothing's focus. It is in the lane because the lane is where the focused pane already draws what the user may act on without a conversation behind it, and it follows focus for the same reason those cards do. It answers through the same signed `decide` path as every other card and shows the same review details. */
export function ApprovalLaneCard({
  queue,
  conversationLabel,
  conversationTitle,
  conversationStarted,
  proposedChoice = null,
  onDecide,
  onOpenPermanentDeny,
  interactionLocked = false,
  reviewerSuggestion = null,
}: ApprovalDockProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const cardScrollRef = useRef<HTMLElement>(null);
  const request = queue[0];
  const approvalKeyboard = useApprovalKeyboard(request?.id ?? null);
  const requestId = request?.id;
  const blockerOwner = useMemo(() => Symbol(requestId), [requestId]);
  useOnboardingBlocker(request !== undefined, "decision", undefined, blockerOwner);
  if (!request) return null;
  const title = approvalAction(request, t).title;
  const remaining = Math.max(0, queue.length - 1);
  return (
    <section
      ref={cardScrollRef}
      className={`${chatSurface({ elevation: "signal" })} pointer-events-auto flex ${FLOATING_LANE_ITEM_WIDTH} max-h-[min(100%,60dvh,28rem)] min-w-0 flex-col overflow-x-hidden overflow-y-auto overscroll-contain @max-[14rem]:max-h-[min(60dvh,28rem)] text-input-bar-foreground ${SELF_FOCUSED}`}
      {...approvalKeyboard}
      data-testid={TEST_IDS.approvalLaneCard}
      data-signal="approval"
      data-approval-request-id={request.id}
      data-approval-tool-name={request.toolName}
      data-approval-args={canonicalStringify(request.args)}
      role="region"
      aria-labelledby={titleId}
    >
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b px-3 py-2">
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-body-sm font-semibold">
          {title}
        </h2>
        {remaining > 0 ? (
          <Badge
            variant="outline"
            className="shrink-0 font-normal text-muted-foreground"
            data-testid={TEST_IDS.approvalDockQueueDepth}
            aria-label={t("toolApprovalDialog.pendingCount", { count: remaining })}
          >
            1 / {queue.length}
          </Badge>
        ) : null}
      </header>
      <ToolApprovalContent
        key={request.id}
        actionTitleVisible={false}
        narrowLaneScroll
        cardScrollRef={cardScrollRef}
        scrollWhenShort
        open
        request={request}
        conversationLabel={conversationLabel}
        {...(conversationTitle === undefined ? {} : { conversationTitle })}
        {...(conversationStarted === undefined ? {} : { conversationStarted })}
        pendingCount={queue.length}
        onDecide={(choice, pattern, extras) => {
          if (interactionLocked) return;
          if (extras === undefined) void onDecide(choice, pattern);
          else void onDecide(choice, pattern, extras);
        }}
        onOpenPermanentDeny={onOpenPermanentDeny}
        proposedChoice={proposedChoice}
        interactionLocked={interactionLocked}
        reviewerSuggestion={reviewerSuggestion}
        helpBlockerOwner={blockerOwner}
      />
    </section>
  );
}

/**
 * How the review details name a conversation that no surface holds: by its title; without one, by when it started (a
 * scheduled run's start, or the time of the conversation's first message); else by nothing, and the card's label stands.
 */
export function unheldConversationName(
  request: Pick<ApprovalRequest, "sessionId">,
  row: { id: string; title: string; routineFiredAt?: string; startedAt?: number } | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
  now = Date.now(),
): { conversationTitle?: string; conversationStarted?: string } {
  if (request.sessionId === undefined || row === undefined) return {};
  const title = row.title.trim();
  if (title && !isIdStandInTitle(row.id, title)) return { conversationTitle: title };
  const started = row.routineFiredAt !== undefined ? new Date(row.routineFiredAt).getTime() : row.startedAt ?? Number.NaN;
  if (Number.isNaN(started)) return {};
  const sameDay = new Date(started).toDateString() === new Date(now).toDateString();
  return { conversationStarted: t("approvalAttribution.conversationStarted", {
    when: sameDay ? formatLocalClock(started) : formatMediumDateTime(started, locale),
  }) };
}

/**
 * The name of the conversation behind a request that no surface holds. The window's list knows the conversations it shows in
 * the sidebar; one it does not list is read from the host, once for each request. While that answer is out, or when the
 * host cannot read the conversation, nothing is named and the card's label stands.
 */
export function useUnheldConversationName(
  api: { chatSessionHistory(sessionId: string): Promise<{
    ok: boolean; sessionTitle?: string; routineTitle?: string; routineFiredAt?: string; messages: readonly { createdAt?: number }[];
    historyPage?: { before?: string }; preambleChars?: number;
  }> },
  request: Pick<ApprovalRequest, "sessionId"> | null,
  listed: { id: string; title: string; routineFiredAt?: string } | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
): { conversationTitle?: string; conversationStarted?: string } {
  const sessionId = request?.sessionId;
  const [read, setRead] = useState<{ id: string; title: string; routineFiredAt?: string; startedAt?: number } | null>(null);
  const known = listed !== undefined;
  useEffect(() => {
    if (sessionId === undefined || known) return;
    let current = true;
    api.chatSessionHistory(sessionId).then((history) => {
      if (!current || !history.ok) return;
      const first = history.messages[0]?.createdAt;
      setRead({
        id: sessionId,
        title: resolveConversationTitle({ sessionId, messages: history.messages, ...(history.sessionTitle ? { title: history.sessionTitle } : {}),
          ...(history.routineTitle ? { routineTitle: history.routineTitle } : {}) }, t),
        ...(history.routineFiredAt ? { routineFiredAt: history.routineFiredAt } : {}),
        // The first message the host keeps is the conversation's first only when no earlier page and no summary stands before it.
        ...(!history.historyPage?.before && !history.preambleChars && typeof first === "number" ? { startedAt: first } : {}),
      });
    }, () => { /* The host could not read the conversation: the card's label stands. */ });
    return () => { current = false; };
  }, [api, sessionId, known, t]);
  if (!request) return {};
  return unheldConversationName(request, listed ?? (read !== null && read.id === sessionId ? read : undefined), t, locale);
}

/** Name the originating plugin, distinguishing panels from session-bound requests. */
export function unattributedRequestLabel(
  request: Pick<ApprovalRequest, "sessionId" | "sourcePluginId" | "kind">,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (request.kind === "extension-start") return t("approvalAttribution.extensionStart");
  if (request.sourcePluginId !== undefined) {
    return request.sessionId === undefined
      ? t("approvalAttribution.pluginRequest", { plugin: request.sourcePluginId })
      : t("approvalAttribution.extensionSessionRequest", { extension: request.sourcePluginId });
  }
  if (request.sessionId !== undefined) return t("approvalAttribution.headlessSession");
  return t("approvalAttribution.hostRequest");
}
