import {
  useCallback, useLayoutEffect, useRef, useState,
  type AnimationEvent, type HTMLAttributes, type ReactNode, type RefCallback,
} from "react";
import { usePrefersReducedMotion } from "../../../ui/renderer/hooks/use-prefers-reduced-motion.js";
import { isMotionReady } from "./motion-ready.js";

/**
 * Presence for non-Radix surfaces (Radix content has its own). The node stays mounted while its exit plays and leaves on
 * `animationend`, the same contract Radix Presence keeps. Something present at first mount is already there and does not
 * enter (docs/DESIGN.md, Motion R2); under reduced motion, or before the motion gate opens, it appears and leaves at once.
 *
 * An exiting node is `inert`: it is no longer the target of anything. If focus is inside it when the exit starts, focus
 * moves first, to `focusSuccessor()`, so it is never animated away (R4).
 */
export type EnterExitPhase = "enter" | "present" | "exit";

export interface EnterExitState {
  mounted: boolean;
  phase: EnterExitPhase;
  ref: RefCallback<HTMLElement>;
  onAnimationEnd: (event: AnimationEvent<HTMLElement>) => void;
}

/**
 * `still`: this change of presence is state being restored (a saved layout applied at launch), not something happening now,
 * so it is applied at once, like first paint (Motion R2).
 */
export function useEnterExit(
  present: boolean,
  options: { focusSuccessor?: () => HTMLElement | null; still?: boolean } = {},
): EnterExitState {
  const reducedMotion = usePrefersReducedMotion();
  const [state, setState] = useState<{ shown: boolean; mounted: boolean; phase: EnterExitPhase }>(
    { shown: present, mounted: present, phase: "present" },
  );
  const node = useRef<HTMLElement | null>(null);
  const focusSuccessor = useRef(options.focusSuccessor);
  focusSuccessor.current = options.focusSuccessor;

  // Derived during render, so the commit that carries the change already starts its animation.
  if (state.shown !== present) {
    const animate = !options.still && !reducedMotion && isMotionReady();
    if (present) setState({ shown: true, mounted: true, phase: animate ? "enter" : "present" });
    else if (state.mounted && animate && node.current) setState({ shown: false, mounted: true, phase: "exit" });
    else setState({ shown: false, mounted: false, phase: "present" });
  }

  const { phase } = state;
  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    // A cancelled animation (an ancestor turned display:none, the node left the render tree) never ends, so it settles
    // the phase the same way an end does, as the dialog presence does.
    const settle = (event: Event) => {
      if (event.target !== element) return;
      setState((current) => current.phase === "exit"
        ? { ...current, mounted: false, phase: "present" }
        : current.phase === "enter" ? { ...current, phase: "present" } : current);
    };
    element.addEventListener("animationcancel", settle);
    const stopListening = () => element.removeEventListener("animationcancel", settle);
    if (phase !== "exit") {
      element.inert = false;
      return stopListening;
    }
    const active = element.ownerDocument.activeElement;
    if (active && element.contains(active)) {
      const successor = focusSuccessor.current?.() ?? null;
      if (successor) successor.focus();
      else (active as HTMLElement).blur?.();
    }
    element.inert = true;
    // No exit animation resolved (no keyframes, a hidden ancestor): leave now rather than wait for an end that never comes.
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    if (style?.animationName === "none" || style?.display === "none") {
      setState((current) => current.phase === "exit" ? { ...current, mounted: false, phase: "present" } : current);
    }
    return stopListening;
  }, [phase]);

  const ref = useCallback<RefCallback<HTMLElement>>((element) => {
    node.current = element;
  }, []);

  const onAnimationEnd = useCallback((event: AnimationEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    setState((current) => current.phase === "exit"
      ? { ...current, mounted: false, phase: "present" }
      : current.phase === "enter" ? { ...current, phase: "present" } : current);
  }, []);

  return { mounted: state.mounted, phase, ref, onAnimationEnd };
}

const VARIANTS = {
  rise: { enter: "animate-enter-rise", exit: "animate-exit-sink" },
  float: { enter: "animate-enter-float", exit: "animate-exit-float" },
  dock: { enter: "animate-enter-dock", exit: "animate-exit-dock" },
} as const;

export type EnterExitVariant = keyof typeof VARIANTS;

/** The class a phase plays for a variant; empty while settled. */
export function enterExitClass(variant: EnterExitVariant, phase: EnterExitPhase): string {
  if (phase === "enter") return VARIANTS[variant].enter;
  if (phase === "exit") return VARIANTS[variant].exit;
  return "";
}

export function EnterExit({ present, variant = "rise", focusSuccessor, className, children, ...rest }: {
  present: boolean;
  variant?: EnterExitVariant;
  focusSuccessor?: () => HTMLElement | null;
  className?: string;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children" | "className" | "onAnimationEnd">) {
  const motion = useEnterExit(present, focusSuccessor ? { focusSuccessor } : {});
  if (!motion.mounted) return null;
  return (
    <div
      {...rest}
      ref={motion.ref}
      data-motion={motion.phase}
      {...(motion.phase === "exit" ? { "data-motion-exiting": "", "aria-hidden": true } : {})}
      className={[className, enterExitClass(variant, motion.phase)].filter(Boolean).join(" ")}
      onAnimationEnd={motion.onAnimationEnd}
    >
      {children}
    </div>
  );
}
