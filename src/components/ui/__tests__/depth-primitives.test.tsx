// @vitest-environment jsdom
/**
 * The depth roles the primitives own (docs/DESIGN.md, Depth): what the user types into is a recess, and its focus is the
 * 2px foreground outline, drawn at once. The ring utilities are gone from these primitives: a ring rides the same
 * box-shadow as the depth, so it would compete with the recess and could ride a transition.
 */
import "../../../../test/renderer/setup.js";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Input } from "../input.js";
import { Textarea } from "../textarea.js";
import { NativeSelect } from "../native-select.js";
import { Select, SelectTrigger, SelectValue } from "../select.js";
import { Switch } from "../switch.js";
import { Slider } from "../slider.js";
import { Progress } from "../progress.js";
import { Button } from "../button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../dialog.js";

const classes = (element: Element | null | undefined) => (element?.getAttribute("class") ?? "").split(/\s+/);

/** The owner's focus: a 2px outline in the ring colour (the foreground), offset from the edge, with no ring and no fade. */
function expectOutlineFocus(cls: string[]) {
  for (const token of ["focus-visible:outline-2", "focus-visible:outline-offset-2", "focus-visible:outline-ring"]) expect(cls).toContain(token);
  expect(cls.filter((token) => /ring/.test(token) && token !== "focus-visible:outline-ring")).toEqual([]);
  expect(cls).not.toContain("focus-visible:outline-none");
  expect(cls.filter((token) => /^transition(?:-colors|-all)?$/.test(token))).toEqual([]);
}

/** A recess: the sink ground and shadow, no drawn border, and the census marks. */
function expectSink(element: Element | null | undefined, role: string) {
  const cls = classes(element);
  expect(cls).toContain("bg-sink");
  expect(cls).toContain("shadow-(--depth-sink)");
  expect(cls.filter((token) => /^(?:[a-z-]+:)*border(?:-|$)/.test(token) && !/^border-0$/.test(token))).toEqual([]);
  expect(element?.getAttribute("data-depth")).toBe("sink");
  expect(element?.getAttribute("data-depth-role")).toBe(role);
  expectOutlineFocus(cls);
}

describe("input primitives are recessed", () => {
  it("draws the text input, the textarea, the native select and the select trigger as a sink with an outline focus", () => {
    const { container } = render(
      <div>
        <Input aria-label="name" />
        <Textarea aria-label="notes" />
        <NativeSelect aria-label="sound"><option>a</option></NativeSelect>
        <Select><SelectTrigger aria-label="model"><SelectValue placeholder="pick" /></SelectTrigger></Select>
      </div>,
    );
    expectSink(container.querySelector("input"), "input");
    expectSink(container.querySelector("textarea"), "input");
    expectSink(container.querySelector("select"), "input");
    expectSink(container.querySelector("[data-slot='select-trigger']"), "input");
  });

  it("marks an invalid input, textarea, native select and select trigger with a 1px destructive outline", () => {
    const { container } = render(
      <div>
        <Input aria-label="name" aria-invalid />
        <Textarea aria-label="notes" aria-invalid />
        <NativeSelect aria-label="sound" aria-invalid><option>a</option></NativeSelect>
        <Select><SelectTrigger aria-label="model" aria-invalid><SelectValue placeholder="pick" /></SelectTrigger></Select>
      </div>,
    );
    for (const field of [container.querySelector("input"), container.querySelector("textarea"), container.querySelector("select"), container.querySelector("[data-slot='select-trigger']")]) {
      expect(classes(field), field?.tagName).toEqual(expect.arrayContaining(["aria-invalid:outline", "aria-invalid:outline-destructive-fill"]));
    }
  });

  it("lets a field that sits inside another recess drop its own, so there is never a recess in a recess", () => {
    const { container } = render(<Textarea aria-label="inner" className="border-0 bg-transparent shadow-none" data-depth={undefined} data-depth-role={undefined} />);
    const area = container.querySelector("textarea");
    expect(classes(area)).toContain("shadow-none");
    expect(classes(area)).not.toContain("shadow-(--depth-sink)");
    expect(classes(area)).not.toContain("bg-sink");
    expect(area?.hasAttribute("data-depth")).toBe(false);
  });
});

describe("value tracks are recessed and their thumbs raised", () => {
  it("draws the toggle as a recessed track with a raised thumb that springs across", () => {
    const { container } = render(<Switch aria-label="on" />);
    const track = container.querySelector("[data-slot='switch']");
    const trackCls = classes(track);
    expect(trackCls).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)", "data-[state=checked]:bg-primary"]));
    expect(track?.getAttribute("data-depth")).toBe("sink");
    expect(track?.getAttribute("data-depth-role")).toBe("track");
    expect(trackCls.filter((token) => /border/.test(token))).toEqual([]);
    expectOutlineFocus(trackCls);
    // The track's colour eases on the standard curve; the outline is never in its transition.
    expect(trackCls).toEqual(expect.arrayContaining(["transition-[background-color]", "ease-standard"]));
    const thumb = container.querySelector("[data-slot='switch-thumb']");
    const thumbCls = classes(thumb);
    expect(thumbCls).toEqual(expect.arrayContaining([
      "from-raise-top", "to-raise-bottom", "shadow-(--depth-raise)", "transition-transform", "duration-(--motion-base)", "ease-spring",
    ]));
    expect(thumb?.getAttribute("data-depth")).toBe("raise");
  });

  it("draws the slider's track as a recess and its thumb raised, with an outline focus and no ring", () => {
    const { container } = render(<Slider aria-label="tint" defaultValue={[40]} />);
    const track = container.querySelector("[data-slot='slider-track']");
    expect(classes(track)).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)"]));
    expect(track?.getAttribute("data-depth")).toBe("sink");
    const thumb = container.querySelector("[data-slot='slider-thumb']");
    const thumbCls = classes(thumb);
    expect(thumbCls).toEqual(expect.arrayContaining(["from-raise-top", "to-raise-bottom", "shadow-(--depth-raise)"]));
    expectOutlineFocus(thumbCls);
    expect(thumbCls.filter((token) => /border|bg-background/.test(token))).toEqual([]);
  });

  it("draws a progress bar as a recessed track with the primary fill", () => {
    const { container } = render(<Progress aria-label="download" value={3} max={10} />);
    const bar = container.querySelector("progress");
    expect(bar?.getAttribute("value")).toBe("3");
    expect(bar?.getAttribute("max")).toBe("10");
    expect(classes(bar)).toEqual(expect.arrayContaining(["bg-sink", "shadow-(--depth-sink)", "appearance-none", "[&::-webkit-progress-value]:bg-primary"]));
    expect(bar?.getAttribute("data-depth")).toBe("sink");
    expect(bar?.getAttribute("data-depth-role")).toBe("track");
  });
});

describe("buttons press", () => {
  const variantClasses = (variant: "default" | "secondary" | "outline" | "ghost" | "destructive" | "link" | "danger" | "caution") => {
    const { container, unmount } = render(<Button variant={variant}>Go</Button>);
    const button = container.querySelector("button");
    const result = { cls: classes(button), depth: button?.getAttribute("data-depth") ?? null, role: button?.getAttribute("data-depth-role") ?? null };
    unmount();
    return result;
  };

  it("raises the secondary and outline buttons on the press plate, with no drawn border", () => {
    for (const variant of ["secondary", "outline"] as const) {
      const { cls, depth, role } = variantClasses(variant);
      expect(cls, variant).toContain("ave-press");
      expect(cls.filter((token) => /^(?:[a-z-]+:)*border(?:-|$)/.test(token)), variant).toEqual([]);
      expect(depth, variant).toBe("raise");
      expect(role, variant).toBe("control");
      expectOutlineFocus(cls);
    }
  });

  it("draws danger and caution on the press plate with their own 1px edge in the mark colour and the label in ink", () => {
    for (const [variant, colour] of [["danger", "destructive"], ["caution", "warning"]] as const) {
      const { cls, depth, role } = variantClasses(variant);
      expect(cls, variant).toEqual(expect.arrayContaining(["ave-press", "border", `border-${colour}-fill`, "text-foreground"]));
      expect(cls.filter((token) => /^hover:bg-/.test(token)), variant).toEqual([]);
      expect(depth, variant).toBe("raise");
      expect(role, variant).toBe("control");
      expectOutlineFocus(cls);
    }
  });

  it("draws the default button as the one primary command on the press plate", () => {
    const { cls, depth } = variantClasses("default");
    expect(cls).toEqual(expect.arrayContaining(["ave-press", "ave-press-primary", "text-primary-foreground"]));
    expect(depth).toBe("primary");
    expectOutlineFocus(cls);
  });

  it("keeps a ghost button flat until hover, and leaves the danger and link buttons as they were", () => {
    const ghost = variantClasses("ghost");
    expect(ghost.cls).toEqual(expect.arrayContaining(["ave-press", "ave-press-ghost"]));
    expect(ghost.depth).toBeNull();
    const danger = variantClasses("destructive");
    expect(danger.cls).toEqual(expect.arrayContaining(["bg-destructive", "text-destructive-foreground"]));
    expect(danger.cls).not.toContain("ave-press");
    expect(variantClasses("link").cls).not.toContain("ave-press");
    for (const variant of ["ghost", "destructive", "link"] as const) expectOutlineFocus(variantClasses(variant).cls);
  });
});

describe("the ground behind a dialog", () => {
  it("is one dim and no blur, which translucent glass surfaces and live pages would show unevenly", () => {
    render(<Dialog open><DialogContent><DialogTitle>t</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>);
    const cls = classes(document.querySelector(".ave-dialog-overlay"));
    expect(cls).toContain("bg-[hsl(var(--overlay)/0.72)]");
    expect(cls.filter((name) => /blur|backdrop/.test(name))).toEqual([]);
  });
});
