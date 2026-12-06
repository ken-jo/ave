import { vi } from "vitest";

/** jsdom has no Web Animations. Each `animate()` call is recorded with a controllable animation. */
export interface RecordedAnimation {
  target: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  id: string;
  cancelled: boolean;
  playState: AnimationPlayState;
  currentTime: number | null;
  effect: { getKeyframes(): Keyframe[]; getTiming(): KeyframeAnimationOptions };
  cancel(): void;
  finish(): void;
  finished: Promise<RecordedAnimation>;
}

export function installWaapi(): { calls: RecordedAnimation[]; restore(): void } {
  const calls: RecordedAnimation[] = [];
  const running = new WeakMap<Element, RecordedAnimation[]>();
  const proto = Element.prototype as unknown as Record<string, unknown>;
  const previous = { animate: proto.animate, getAnimations: proto.getAnimations };
  proto.animate = function animate(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let resolve!: (value: RecordedAnimation) => void;
    const finished = new Promise<RecordedAnimation>((r) => { resolve = r; });
    const record: RecordedAnimation = {
      target: this, keyframes, options, id: "", cancelled: false, finished, playState: "running", currentTime: 0,
      effect: { getKeyframes: () => keyframes, getTiming: () => options },
      cancel() { record.cancelled = true; record.playState = "idle"; },
      finish() { record.playState = "finished"; resolve(record); },
    };
    calls.push(record);
    running.set(this, [...(running.get(this) ?? []), record]);
    return record;
  };
  proto.getAnimations = function getAnimations(this: Element) {
    return (running.get(this) ?? []).filter((a) => !a.cancelled);
  };
  return {
    calls,
    restore() {
      proto.animate = previous.animate;
      proto.getAnimations = previous.getAnimations;
    },
  };
}

export function stubReducedMotion(reduce: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion: reduce") ? reduce : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

/** Lay `[data-flip-id]` and `[data-plate-id]` rows out as a 20px-high column in DOM order, read at call time. */
export function stubColumnLayout(): () => void {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function rect(this: Element) {
    const row = this.hasAttribute("data-flip-id") || this.hasAttribute("data-plate-id");
    const index = row && this.parentElement
      ? [...this.parentElement.children].filter((c) => !c.hasAttribute("data-motion-exiting")).indexOf(this)
      : 0;
    const top = row ? index * 20 : 0;
    const height = row ? 20 : 0;
    const width = row ? 100 : 0;
    return { top, left: 0, bottom: top + height, right: width, width, height, x: 0, y: top, toJSON() {} } as DOMRect;
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
}
