import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Size a textarea to its content (its CSS `max-height` caps it; past the cap it scrolls).
 *
 * Only typing moves (Motion row 12): when the new text came from an `input` event on the field, the height starts from
 * where it was, so the `.ave-composer-grow` transition runs from there. Every other change is set at once: the first
 * height (first paint never moves), a restored draft or a session switch (a switch does not animate), and a width change
 * that re-wraps the text. The field is measured collapsed to `auto` with its transition off, so measuring never animates,
 * and without its placeholder when empty, so the hint never sizes it.
 */
export function useTextareaGrow(ref: RefObject<HTMLTextAreaElement | null>, text: string): void {
  const typed = useRef(false);

  useEffect(() => {
    const field = ref.current;
    if (!field) return;
    const onInput = () => { typed.current = true; };
    field.addEventListener("input", onInput);
    let width = field.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width ?? width;
      if (next === width) return;
      width = next;
      // A hidden pane reports no width and its text no height. Measured there, the field came back too short and grew a
      // frame after the transcript above had restored its position.
      if (next === 0) return;
      sizeToContent(field, false);
    });
    observer?.observe(field);
    return () => {
      field.removeEventListener("input", onInput);
      observer?.disconnect();
    };
  }, [ref]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect reads the DOM, not `text`; a new text is what makes it re-measure.
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    sizeToContent(field, typed.current);
    typed.current = false;
  }, [ref, text]);
}

function sizeToContent(field: HTMLTextAreaElement, animate: boolean): void {
  // A grow still running is part way to its target: the next one starts from the height painted now, not the target.
  const style = animate ? getComputedStyle(field) : undefined;
  const painted = style?.height ?? "";
  // At the cap, overflow already gives us the content height. Collapsing the field would only
  // reflow the conversation twice. Once the text fits, measure normally so it can shrink.
  if (painted === style?.maxHeight && painted.endsWith("px") && field.value !== "") {
    const height = field.scrollHeight;
    if (height > field.clientHeight) {
      const target = `${height}px`;
      if (target !== field.style.height) field.style.height = target;
      return;
    }
  }
  const from = painted.endsWith("px") ? painted : field.style.height;
  field.style.transition = "none";
  field.style.height = "auto";
  // The browser counts a wrapping placeholder in `scrollHeight`; the field sizes to what was typed, so a longer hint
  // (a busy turn's queue hint) never grows an empty field.
  const placeholder = field.placeholder;
  if (field.value === "" && placeholder) field.placeholder = "";
  const target = `${field.scrollHeight}px`;
  if (field.placeholder !== placeholder) field.placeholder = placeholder;
  if (animate && from && from !== target) {
    // Put the old height back and commit it while the transition is off, then let the new one transition from it.
    field.style.height = from;
    void field.offsetHeight;
    field.style.transition = "";
    field.style.height = target;
    return;
  }
  // Land at once: commit the new height while the transition is still off.
  field.style.height = target;
  void field.offsetHeight;
  field.style.transition = "";
}
