import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { CheckCircle2, CircleDashed } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog.js";
import { Button } from "../../../components/ui/button.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { matchesShortcut, shortcutHint, useShortcutSettings } from "../hooks/use-shortcuts.js";
import type { WelcomeOutcome, WelcomeQueueHold, WelcomeRequest } from "../hooks/use-onboarding-tour-controller.js";
import { getOnboardingBlockerCount, registerPendingSurface, subscribeOnboardingBlockers } from "../../../components/ui/modal-presence.js";

export interface WelcomeDialogProps {
  /** The latest Welcome start; a new one opens Welcome, a new one while it is showing keeps its step. */
  request: WelcomeRequest | null;
  /** The registry token the accepted start holds until Welcome's step is on screen. */
  queueHold: WelcomeQueueHold;
  /** The window's saved panes and tabs have been put back. An automatic Welcome waits for it. */
  workspaceReady: boolean;
  /** The app's chat readiness, null while it loads. */
  providerReady: boolean | null;
  /** The provider settings page is the view on screen. */
  settingsShown: boolean;
  /** How many drawn panes show Settings. Each one is an onboarding blocker Welcome may be replayed from or sit in front of. */
  settingsViewsDrawn: number;
  /** Welcome painted for this request. */
  onShown: () => void;
  onOpenProviderSettings: () => void;
  /** The user came back from provider settings; readiness is probed again. */
  onReturnFromProviderSettings: () => void;
  onSettle: (outcome: WelcomeOutcome) => Promise<boolean>;
  /** Welcome closed after a failed save, with no outcome saved. */
  onCloseForNow: () => void;
  /** Show the chat and put the caret in the focused pane's composer. Focus only: nothing is sent. */
  onGoToChat: () => void;
  /** Put the caret in the focused pane's composer, for when the control focus came from is gone. */
  onFocusComposer: () => void;
  onOpenGettingStarted: () => void;
}

/** Idle: nothing asked. Active: Welcome wants the screen. Away: the user is in provider settings and Welcome waits. */
type Phase = "idle" | "active" | "away";

/** How long an editor has to be left alone before an automatic Welcome may take focus from it. */
export const WELCOME_TYPING_QUIET_MS = 1500;

const NON_TEXT_INPUT_TYPES = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

function isEditable(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable || element.getAttribute("role") === "textbox") return true;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly && !element.disabled;
  if (element instanceof HTMLInputElement) return !element.readOnly && !element.disabled && !NON_TEXT_INPUT_TYPES.has(element.type);
  return false;
}

/**
 * Something else has the user's attention: an IME composition, a window the user cannot see, or another onboarding blocker
 * (a modal, an approval card, a question, a browser prompt) that is actually on screen. Blockers come from the registry, which
 * only counts a surface whose pane is drawn, minus Welcome's own entries (its queue token, its entry while wanted, its open
 * dialog) and the drawn Settings views it may be replayed from or sit in front of. Welcome waits rather than covering a blocker or pulling focus out
 * of it.
 */
function attentionTaken(composing: boolean, ownBlockers: number): boolean {
  return composing || document.visibilityState === "hidden" || getOnboardingBlockerCount() - ownBlockers > 0;
}

/**
 * The first-run Welcome: two steps, dismissible at any point. Step 1 gets a provider ready, step 2 points to the composer
 * and to Getting Started. Its outcome is saved by the host; a failed save offers to close for now without one.
 *
 * An automatic Welcome is the app's idea, so before it first appears it also waits for the restored workspace and for the
 * user to stop typing: it never takes the caret out of an editor in use or out of an IME composition, and it rechecks when
 * focus moves and once the editor has been quiet for a moment (a composition's commit counts as typing). A replay is the
 * user's own request and only waits for other modals and compositions. Focus goes back to where Welcome took it from.
 */
export function WelcomeDialog({
  request,
  queueHold,
  workspaceReady,
  providerReady,
  settingsShown,
  settingsViewsDrawn,
  onShown,
  onOpenProviderSettings,
  onReturnFromProviderSettings,
  onSettle,
  onCloseForNow,
  onGoToChat,
  onFocusComposer,
  onOpenGettingStarted,
}: WelcomeDialogProps) {
  const { t } = useTranslation();
  useShortcutSettings();
  const [phase, setPhase] = useState<Phase>("idle");
  const [step, setStep] = useState<1 | 2>(1);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const stepHeadingFocusPendingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [held, setHeld] = useState(true);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const requestRef = useRef(request);
  requestRef.current = request;
  const queueHoldRef = useRef(queueHold);
  queueHoldRef.current = queueHold;
  const settingsViewsDrawnRef = useRef(settingsViewsDrawn);
  settingsViewsDrawnRef.current = settingsViewsDrawn;
  // Welcome's dialog node: while it is attached, its DialogContent is one of the registry's open modals.
  const contentRef = useRef<HTMLDivElement>(null);
  // Welcome's own registry entry for as long as it wants the screen (see below).
  const wantedEntryRef = useRef(false);
  const workspaceReadyRef = useRef(workspaceReady);
  workspaceReadyRef.current = workspaceReady;
  // The request Welcome has been on screen for; until then an automatic one still waits for a quiet editor.
  const presentedSeqRef = useRef<number | null>(null);

  // A composition or an edit can happen before Welcome is asked for, so both are tracked for the component's whole life.
  const composingRef = useRef(false);
  const lastEditAtRef = useRef(Number.NEGATIVE_INFINITY);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const evaluate = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    const current = requestRef.current;
    const ownBlockers = (queueHoldRef.current.held() ? 1 : 0)
      + (wantedEntryRef.current ? 1 : 0)
      + (contentRef.current?.isConnected ? 1 : 0)
      + settingsViewsDrawnRef.current;
    let wait = attentionTaken(composingRef.current, ownBlockers);
    if (!wait && current?.kind === "automatic" && presentedSeqRef.current !== current.seq) {
      if (!workspaceReadyRef.current) {
        wait = true;
      } else if (isEditable(document.activeElement)) {
        const quietFor = Date.now() - lastEditAtRef.current;
        if (quietFor < WELCOME_TYPING_QUIET_MS) {
          wait = true;
          retryTimerRef.current = setTimeout(evaluate, WELCOME_TYPING_QUIET_MS - quietFor);
        }
      }
    }
    setHeld((previous) => (previous === wait ? previous : wait));
  }, []);
  useEffect(() => () => {
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
  }, []);
  useEffect(() => {
    const recheckIfAsked = () => {
      if (phaseRef.current === "active") evaluate();
    };
    const onCompositionStart = () => {
      composingRef.current = true;
      recheckIfAsked();
    };
    const onCompositionEnd = () => {
      composingRef.current = false;
      // The commit is typing too: the quiet period starts from it, so Welcome does not land on the next keystroke.
      lastEditAtRef.current = Date.now();
      recheckIfAsked();
    };
    const onEdit = (event: Event) => {
      if (!isEditable(event.target as Element | null)) return;
      lastEditAtRef.current = Date.now();
      recheckIfAsked();
    };
    document.addEventListener("compositionstart", onCompositionStart, true);
    document.addEventListener("compositionend", onCompositionEnd, true);
    document.addEventListener("input", onEdit, true);
    document.addEventListener("keydown", onEdit, true);
    document.addEventListener("focusin", recheckIfAsked, true);
    document.addEventListener("focusout", recheckIfAsked, true);
    return () => {
      document.removeEventListener("compositionstart", onCompositionStart, true);
      document.removeEventListener("compositionend", onCompositionEnd, true);
      document.removeEventListener("input", onEdit, true);
      document.removeEventListener("keydown", onEdit, true);
      document.removeEventListener("focusin", recheckIfAsked, true);
      document.removeEventListener("focusout", recheckIfAsked, true);
    };
  }, [evaluate]);

  // While Welcome wants the screen, follow the blocker registry and the window being shown.
  useEffect(() => {
    if (phase !== "active") return;
    evaluate();
    // A registration lands mid-commit (a dialog registers from its ref callback, before Welcome's own ref is set), so the
    // check waits for the commit to finish, as the registry's own unblock notice does.
    let scheduled = false;
    let live = true;
    const evaluateAfterCommit = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (live) evaluate();
      });
    };
    const stop = subscribeOnboardingBlockers(evaluateAfterCommit);
    document.addEventListener("visibilitychange", evaluate);
    return () => {
      live = false;
      stop();
      document.removeEventListener("visibilitychange", evaluate);
    };
  }, [phase, evaluate]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: evaluate reads both through refs; a new request or a restored workspace changes its answer.
  useEffect(() => {
    if (phaseRef.current === "active") evaluate();
  }, [evaluate, request, workspaceReady, settingsViewsDrawn]);

  const handledSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (request === null || request.seq === handledSeqRef.current) return;
    handledSeqRef.current = request.seq;
    if (phaseRef.current === "active") return;
    if (phaseRef.current === "idle") setStep(1);
    setSaveFailed(false);
    setPhase("active");
  }, [request]);

  const open = phase === "active" && !held;

  // While Welcome is wanted (waiting, showing, stepped aside for another dialog or away in provider settings) it is an
  // onboarding blocker in its own right, so proposals never slip in while it is momentarily off screen. Its dialog is a
  // second entry while it shows; the start's queue token covers the moment before this effect runs.
  useLayoutEffect(() => {
    if (phase === "idle") return;
    const release = registerPendingSurface();
    wantedEntryRef.current = true;
    return () => {
      wantedEntryRef.current = false;
      release();
    };
  }, [phase]);

  // Welcome's step is registered (its dialog is an open modal) by the time this layout effect runs, so the queue token can go
  // without the count touching zero in between.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new start while Welcome is already open takes a new token, which goes at once.
  useLayoutEffect(() => {
    if (open) queueHold.release();
  }, [open, request, queueHold]);
  // A start Welcome never got to show is dropped with it.
  useEffect(() => () => queueHold.release(), [queueHold]);

  // Where focus goes when Welcome closes without handing it on: the replay control the user pressed, or the element Welcome
  // first took focus from.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open || request === null || presentedSeqRef.current === request.seq) return;
    presentedSeqRef.current = request.seq;
    const active = document.activeElement;
    returnFocusRef.current = request.invoker ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    onShown();
  }, [open, request, onShown]);

  const returnFocus = useCallback((fallbackToComposer: boolean) => {
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    requestAnimationFrame(() => {
      if (target?.isConnected) {
        target.focus();
        if (document.activeElement === target) return;
      }
      if (fallbackToComposer) onFocusComposer();
    });
  }, [onFocusComposer]);

  // A failed save moves focus to the way out, so a keyboard user does not have to find it.
  const closeForNowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (saveFailed) closeForNowRef.current?.focus();
  }, [saveFailed]);

  // Provider settings is an inline view, so Welcome steps aside while it is on screen and comes back when the user leaves it.
  const sawSettingsRef = useRef(false);
  useEffect(() => {
    if (phase !== "away") return;
    if (settingsShown) {
      sawSettingsRef.current = true;
      return;
    }
    if (!sawSettingsRef.current) return;
    sawSettingsRef.current = false;
    onReturnFromProviderSettings();
    setPhase("active");
  }, [phase, settingsShown, onReturnFromProviderSettings]);

  /** `then` is where the user is going next; without one, focus returns where it came from. */
  const settle = useCallback(async (outcome: WelcomeOutcome, then?: "chat" | "getting-started") => {
    if (saving) return;
    setSaving(true);
    const saved = await onSettle(outcome);
    setSaving(false);
    if (!saved) {
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    setPhase("idle");
    if (then === "chat") {
      returnFocusRef.current = null;
      onGoToChat();
    } else if (then === "getting-started") {
      onOpenGettingStarted();
      // The replay control lives in Getting Started, so it is still there to take focus back; an editor the guide now covers
      // is not.
      if (requestRef.current?.kind === "replay") returnFocus(false);
      else returnFocusRef.current = null;
    } else {
      returnFocus(true);
    }
  }, [onSettle, saving, onGoToChat, onOpenGettingStarted, returnFocus]);

  const closeForNow = useCallback(() => {
    if (saving) return;
    setSaveFailed(false);
    setPhase("idle");
    onCloseForNow();
    returnFocus(true);
  }, [saving, onCloseForNow, returnFocus]);

  const openProviderSettings = useCallback(() => {
    sawSettingsRef.current = false;
    setPhase("away");
    onOpenProviderSettings();
  }, [onOpenProviderSettings]);

  // Continue hands focus to the new step's heading, so its context is read first and a second Enter does not land on the
  // button that replaced Continue.
  const continueToStart = useCallback(() => {
    stepHeadingFocusPendingRef.current = true;
    setStep(2);
  }, []);
  useEffect(() => {
    if (step !== 2 || !stepHeadingFocusPendingRef.current) return;
    stepHeadingFocusPendingRef.current = false;
    stepHeadingRef.current?.focus();
  }, [step]);

  /**
   * Welcome holds the keyboard while it is open, so the guide shortcut is answered here, never by the window behind it. On
   * step 2, where it is shown, it finishes Welcome exactly like Open Getting Started, failed save included.
   */
  const handleGuideShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing || !matchesShortcut("app.startTour", event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    if (step === 2) void settle("complete", "getting-started");
  }, [step, settle]);

  const guideShortcut = shortcutHint("app.startTour");
  const stepLabel = t("welcomeDialog.stepLabel", { current: String(step), total: "2" });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape is the only way Welcome closes itself; it is a skip.
        if (!next) void settle("dismiss");
      }}
    >
      <DialogContent
        ref={contentRef}
        size="sm"
        data-testid={TEST_IDS.welcomeDialog}
        data-step={step}
        // A stray press outside must not skip Welcome; Skip and Escape do.
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        // Every way out decides where focus goes (back, to the composer, or on to the next view), so Radix does not.
        onCloseAutoFocus={(event) => event.preventDefault()}
        onKeyDown={handleGuideShortcut}
      >
        <DialogHeader>
          <p className="text-dense text-muted-foreground" data-testid="welcome-dialog:step-label">{stepLabel}</p>
          <DialogTitle ref={stepHeadingRef} tabIndex={-1} className="outline-none">{t(step === 1 ? "welcomeDialog.connectTitle" : "welcomeDialog.startTitle")}</DialogTitle>
          <DialogDescription>
            {t(step === 1 ? "welcomeDialog.connectBody" : "welcomeDialog.startBody")}
          </DialogDescription>
        </DialogHeader>

        {step === 1 ? (
          <p
            className="flex items-center gap-2 text-body-sm"
            role="status"
            data-testid="welcome-dialog:provider-status"
            data-ready={providerReady === true ? "true" : "false"}
          >
            {providerReady === true
              ? <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
              : <CircleDashed className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
            {t(providerReady === true
              ? "welcomeDialog.providerReady"
              : providerReady === null ? "welcomeDialog.providerChecking" : "welcomeDialog.providerMissing")}
          </p>
        ) : (
          <div className="flex flex-col gap-2 text-body-sm text-muted-foreground">
            <p>{t("welcomeDialog.gettingStartedHint")}</p>
            {guideShortcut !== null ? (
              <p className="flex items-center gap-2" data-testid="welcome-dialog:guide-shortcut-hint">
                {t("welcomeDialog.guideShortcutHint")}
                <Kbd size="md" aria-label={t("welcomeDialog.shortcutAriaLabel", { label: guideShortcut })}>{guideShortcut}</Kbd>
              </p>
            ) : null}
          </div>
        )}

        {saveFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-body-sm">
            <p role="alert" className="text-destructive">{t("welcomeDialog.saveFailed")}</p>
            <Button ref={closeForNowRef} type="button" variant="link" size="sm" onClick={closeForNow} data-testid="welcome-dialog:close-for-now">
              {t("welcomeDialog.closeForNow")}
            </Button>
          </div>
        ) : null}

        <DialogFooter className="gap-2">
          {step === 1 ? (
            <>
              <Button type="button" variant="ghost" disabled={saving} onClick={() => void settle("dismiss")} data-testid="welcome-dialog:skip">
                {t("welcomeDialog.skip")}
              </Button>
              {providerReady === true ? (
                <Button type="button" disabled={saving} onClick={continueToStart} data-testid="welcome-dialog:continue">
                  {t("welcomeDialog.continue")}
                </Button>
              ) : (
                <Button type="button" disabled={saving} onClick={openProviderSettings} data-testid="welcome-dialog:open-provider-settings">
                  {t("welcomeDialog.openProviderSettings")}
                </Button>
              )}
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => void settle("complete", "getting-started")}
                data-testid="welcome-dialog:open-getting-started"
              >
                {t("welcomeDialog.openGettingStarted")}
              </Button>
              <Button
                type="button"
                disabled={saving}
                onClick={() => void settle("complete", "chat")}
                data-testid="welcome-dialog:go-to-chat"
              >
                {t("welcomeDialog.goToChat")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
