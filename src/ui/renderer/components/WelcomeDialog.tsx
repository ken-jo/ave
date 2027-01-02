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
import type { WelcomeOutcome, WelcomeRequest } from "../hooks/use-onboarding-tour-controller.js";
import {
  OnboardingDialogKindContext,
  countOnboardingBlockers,
  subscribeOnboardingBlockers,
  useOnboardingBlocker,
  useOnboardingEntryPresent,
} from "../../../components/ui/modal-presence.js";

export interface WelcomeDialogProps {
  /** The latest Welcome start; a new one opens Welcome, a new one while it is showing keeps its step. */
  request: WelcomeRequest | null;
  /** The window's saved panes and tabs have been put back. */
  workspaceReady: boolean;
  /** The app's chat readiness, null while it loads. */
  providerReady: boolean | null;
  /** A provider is connected and no model is chosen yet: Welcome asks for the model, not for a key. */
  modelMissing: boolean;
  /** The chat has a model to use. */
  modelChosen: boolean;
  /** Welcome painted for this request. */
  onShown: () => void;
  /**
   * Shows the provider settings and returns the onboarding registry key of the Settings view they open in. Welcome stays
   * aside while that view is registered (mounted and drawn in its pane), whichever pane has focus.
   */
  onOpenProviderSettings: () => string;
  /**
   * Opens the chat's model list and returns the registry key it holds while open; Welcome waits the same way. `follow` takes
   * the key of the settings the user opens from that list, which Welcome then waits for instead.
   */
  onOpenModelPicker: (follow: (key: string) => void) => string;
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
  onGateEvaluated?: (seq: number) => void;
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

/** A composition without further events expires so a missing end cannot hold Welcome indefinitely. */
const COMPOSITION_IDLE_LIMIT_MS = 15_000;

function canShowWelcome(workspaceReady: boolean, blockers: number, visible: boolean, typingQuiet: boolean): boolean {
  return workspaceReady && blockers === 0 && visible && typingQuiet;
}

/** The first-run Welcome is dismissible at either step and waits for a visible, clear workspace. */
export function WelcomeDialog({
  request,
  workspaceReady,
  providerReady,
  modelMissing,
  modelChosen,
  onShown,
  onOpenProviderSettings,
  onOpenModelPicker,
  onReturnFromProviderSettings,
  onSettle,
  onCloseForNow,
  onGoToChat,
  onFocusComposer,
  onOpenGettingStarted,
  onGateEvaluated,
}: WelcomeDialogProps) {
  const { t } = useTranslation();
  useShortcutSettings();
  const [phase, setPhase] = useState<Phase>("idle");
  const [step, setStep] = useState<1 | 2>(1);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const stepHeadingFocusPendingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [openSeq, setOpenSeq] = useState<number | null>(null);
  const takenSeqRef = useRef<number | null>(null);
  const evaluatedSeqRef = useRef<number | null>(null);
  const presentedSeqRef = useRef<number | null>(null);
  const currentRef = useRef({ request, phase, workspaceReady, onShown, onGateEvaluated });
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pendingFocusReturnRef = useRef<{ content: HTMLDivElement; restore: () => void } | null>(null);
  const compositionUntilRef = useRef(Number.NEGATIVE_INFINITY);
  const lastEditAtRef = useRef(Number.NEGATIVE_INFINITY);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const evaluate = useCallback(function evaluate(content?: HTMLDivElement | null): boolean {
    clearTimeout(retryTimerRef.current);
    const current = currentRef.current;
    if (current.phase !== "active" || !current.request) {
      setOpenSeq(null);
      return false;
    }
    const { seq, kind, invoker } = current.request;
    const now = performance.now();
    const quietAt = Math.max(compositionUntilRef.current, lastEditAtRef.current + WELCOME_TYPING_QUIET_MS);
    const blockers = countOnboardingBlockers(["welcome", "welcome-pending", "settings"]);
    const visible = document.visibilityState === "visible";
    const quiet = kind === "replay" || now >= quietAt;
    const allowed = canShowWelcome(current.workspaceReady, blockers, visible, quiet);
    setOpenSeq(allowed ? seq : null);
    if (evaluatedSeqRef.current !== seq) {
      evaluatedSeqRef.current = seq;
      current.onGateEvaluated?.(seq);
    }
    if (!quiet && current.workspaceReady && visible && blockers === 0) {
      retryTimerRef.current = setTimeout(evaluate, quietAt - now);
    }
    if (allowed && content?.isConnected && content.dataset.welcomeRequest === String(seq) && presentedSeqRef.current !== seq) {
      presentedSeqRef.current = seq;
      const active = document.activeElement;
      if (invoker) {
        returnFocusRef.current = invoker;
      } else if (active instanceof HTMLElement && active !== document.body && !content.contains(active)) {
        returnFocusRef.current = active;
      }
      current.onShown();
    }
    return allowed;
  }, []);

  // Track editing even before a request arrives. Each source rechecks the same live gate.
  useLayoutEffect(() => {
    const recheck = () => evaluate();
    const resetComposition = () => {
      compositionUntilRef.current = Number.NEGATIVE_INFINITY;
    };
    const handleComposition = () => {
      compositionUntilRef.current = performance.now() + COMPOSITION_IDLE_LIMIT_MS;
      evaluate();
    };
    const handleCompositionEnd = () => {
      resetComposition();
      lastEditAtRef.current = performance.now();
      evaluate();
    };
    const handleEdit = (event: Event) => {
      if (!isEditable(event.target as Element | null)) return;
      lastEditAtRef.current = performance.now();
      evaluate();
    };
    const handleFocusOut = (event: FocusEvent) => {
      resetComposition();
      if (isEditable(event.target as Element | null)) lastEditAtRef.current = Number.NEGATIVE_INFINITY;
      evaluate();
    };
    const handleWindowChange = () => {
      resetComposition();
      evaluate();
    };
    const unsubscribe = subscribeOnboardingBlockers(recheck);
    document.addEventListener("compositionstart", handleComposition, true);
    document.addEventListener("compositionupdate", handleComposition, true);
    document.addEventListener("compositionend", handleCompositionEnd, true);
    document.addEventListener("input", handleEdit, true);
    document.addEventListener("keydown", handleEdit, true);
    document.addEventListener("focusout", handleFocusOut, true);
    document.addEventListener("visibilitychange", handleWindowChange);
    window.addEventListener("blur", handleWindowChange);
    return () => {
      unsubscribe();
      clearTimeout(retryTimerRef.current);
      currentRef.current.request?.releaseHold();
      document.removeEventListener("compositionstart", handleComposition, true);
      document.removeEventListener("compositionupdate", handleComposition, true);
      document.removeEventListener("compositionend", handleCompositionEnd, true);
      document.removeEventListener("input", handleEdit, true);
      document.removeEventListener("keydown", handleEdit, true);
      document.removeEventListener("focusout", handleFocusOut, true);
      document.removeEventListener("visibilitychange", handleWindowChange);
      window.removeEventListener("blur", handleWindowChange);
    };
  }, [evaluate]);

  // Keep proposals queued while Welcome waits, shows, or is away in provider settings.
  useOnboardingBlocker(phase !== "idle", "welcome-pending");
  useLayoutEffect(() => {
    currentRef.current = { request, phase, workspaceReady, onShown, onGateEvaluated };
    if (request && request.seq !== takenSeqRef.current) {
      takenSeqRef.current = request.seq;
      if (phase === "idle" || (phase === "away" && request.kind === "replay")) {
        if (phase === "idle") setStep(1);
        setSaveFailed(false);
        setPhase("active");
        return;
      }
    }
    // The registry already holds Welcome's entry before the incoming request releases its hold.
    if (phase !== "idle") request?.releaseHold();
    evaluate(openSeq === request?.seq ? contentRef.current : null);
  }, [evaluate, onGateEvaluated, onShown, openSeq, phase, request, workspaceReady]);

  const activeOpenSeq = phase === "active" && openSeq === request?.seq ? openSeq : null;
  const open = activeOpenSeq !== null;

  useLayoutEffect(() => {
    // A new opening supersedes the previous close, even when the content survives its exit.
    if (activeOpenSeq !== null) pendingFocusReturnRef.current = null;
  }, [activeOpenSeq]);

  const returnFocus = useCallback((fallbackToComposer: boolean) => {
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    const restore = () => {
      if (target?.isConnected) {
        target.focus();
        if (document.activeElement === target) return;
      }
      if (fallbackToComposer) onFocusComposer();
    };
    // Restore focus after the closing dialog releases its focus scope.
    const content = contentRef.current;
    if (content) pendingFocusReturnRef.current = { content, restore };
    else restore();
  }, [onFocusComposer]);

  // A failed save moves focus to the way out, so a keyboard user does not have to find it.
  const closeForNowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (saveFailed) closeForNowRef.current?.focus();
  }, [saveFailed]);

  // Provider settings is an inline view, so Welcome steps aside while the Settings view they opened in is registered (mounted
  // and drawn in its own pane) and comes back once that view is gone. Focus moving to another pane is not leaving them.
  const [awayKey, setAwayKey] = useState<string | null>(null);
  const providerSettingsPresent = useOnboardingEntryPresent(awayKey ?? "");
  const sawSettingsRef = useRef(false);
  const leftModelPickerRef = useRef(false);

  /** `then` is where the user is going next ("stay": they are already there); without one, focus returns where it came from. */
  const settle = useCallback(async (outcome: WelcomeOutcome, then?: "chat" | "getting-started" | "stay") => {
    if (saving) return;
    setSaving(true);
    const saved = await onSettle(outcome);
    setSaving(false);
    if (!saved) {
      setSaveFailed(true);
      setPhase("active");
      return;
    }
    setSaveFailed(false);
    setPhase("idle");
    if (then === "stay") {
      returnFocusRef.current = null;
    } else if (then === "chat") {
      returnFocusRef.current = null;
      onGoToChat();
    } else if (then === "getting-started") {
      // The replay control lives in Getting Started, so it is still there to take focus back; an editor the guide now covers
      // is not.
      if (currentRef.current.request?.kind === "replay") returnFocus(false);
      else returnFocusRef.current = null;
      onOpenGettingStarted();
    } else {
      returnFocus(true);
    }
  }, [onSettle, saving, onGoToChat, onOpenGettingStarted, returnFocus]);

  useEffect(() => {
    if (phase !== "away") return;
    if (providerSettingsPresent) {
      sawSettingsRef.current = true;
      return;
    }
    if (!sawSettingsRef.current) return;
    sawSettingsRef.current = false;
    setAwayKey(null);
    onReturnFromProviderSettings();
    // Welcome asked for a model and the settings behind the list answered it.
    if (leftModelPickerRef.current && modelChosen) void settle("complete", "stay");
    else setPhase("active");
  }, [phase, providerSettingsPresent, onReturnFromProviderSettings, modelChosen, settle]);

  const closeForNow = useCallback(() => {
    if (saving) return;
    setSaveFailed(false);
    setPhase("idle");
    returnFocus(true);
    onCloseForNow();
  }, [saving, onCloseForNow, returnFocus]);

  const stepAsideFor = useCallback((openSurface: (follow: (key: string) => void) => string) => {
    sawSettingsRef.current = false;
    leftModelPickerRef.current = false;
    setPhase("away");
    setAwayKey(openSurface((key) => {
      if (currentRef.current.phase !== "away") return;
      sawSettingsRef.current = false;
      leftModelPickerRef.current = true;
      setAwayKey(key);
    }));
  }, []);
  const ready = providerReady === true && !modelMissing;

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
    <OnboardingDialogKindContext.Provider value="welcome">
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
        data-welcome-request={activeOpenSeq ?? undefined}
        data-step={step}
        // A stray press outside must not skip Welcome; Skip and Escape do.
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        // Every way out decides where focus goes (back, to the composer, or on to the next view), so Radix does not.
        onOpenAutoFocus={(event) => {
          if (!evaluate(contentRef.current)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const pending = pendingFocusReturnRef.current;
          if (!pending || pending.content !== event.target) return;
          pendingFocusReturnRef.current = null;
          if (contentRef.current) return;
          const { activeElement, body } = pending.content.ownerDocument;
          // The trap's own focus stays inside the closing content. Respect a newer destination outside it.
          if (!activeElement || activeElement === body || pending.content.contains(activeElement)) pending.restore();
        }}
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
            data-ready={ready ? "true" : "false"}
          >
            {ready
              ? <CheckCircle2 className="h-4 w-4 shrink-0 text-success-fill" aria-hidden />
              : <CircleDashed className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
            {t(modelMissing ? "welcomeDialog.modelMissing" : ready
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
            <p role="alert" className="ave-mark-destructive">{t("welcomeDialog.saveFailed")}</p>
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
              {ready ? (
                <Button type="button" disabled={saving} onClick={continueToStart} data-testid="welcome-dialog:continue">
                  {t("welcomeDialog.continue")}
                </Button>
              ) : modelMissing ? (
                <Button type="button" disabled={saving} onClick={() => stepAsideFor(onOpenModelPicker)} data-testid="welcome-dialog:choose-model">
                  {t("modelPicker.choose")}
                </Button>
              ) : (
                <Button type="button" disabled={saving} onClick={() => stepAsideFor(onOpenProviderSettings)} data-testid="welcome-dialog:open-provider-settings">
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
    </OnboardingDialogKindContext.Provider>
  );
}
