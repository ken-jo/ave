// @vitest-environment jsdom
/**
 * Radix content animates through `.ave-float` and `.ave-dialog-*` (styles.css). The earlier `animate-in` classes came from
 * a stylesheet that was never imported and the `[data-radix-dialog-*]` selectors matched nothing, so every dialog, menu
 * and select opened and closed without motion. These tests hold the hooks the stylesheet keys on.
 */
import "../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle, HoldWhileClosing } from "../dialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../dropdown-menu.js";
import { Popover, PopoverContent, PopoverTrigger } from "../popover.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../select.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../tooltip.js";

const DEAD_VOCABULARY = /(^|\s)(?:[a-z-]+:)*(?:animate-in|animate-out|fade-in-\d+|fade-out-\d+|zoom-in-\d+|zoom-out-\d+|slide-in-from-\S+)(?=\s|$)/;

function expectFloat(element: Element | null, origin: string) {
  expect(element).not.toBeNull();
  const cls = element?.getAttribute("class") ?? "";
  expect(cls.split(/\s+/)).toContain("ave-float");
  expect(cls).toContain(`origin-(${origin})`);
  expect(cls).not.toMatch(DEAD_VOCABULARY);
}


/** A dialog with a button outside it, the caller listening for outside presses. */
function WithOutside({ open, onPointerDownOutside }: { open: boolean; onPointerDownOutside: () => void }) {
  return (
    <>
      <button type="button">outside</button>
      <Dialog open={open}>
        <DialogContent onPointerDownOutside={onPointerDownOutside}><DialogTitle>t</DialogTitle><DialogDescription>d</DialogDescription></DialogContent>
      </Dialog>
    </>
  );
}

describe("Radix motion hooks", () => {
  it("dialog overlay and content carry the dialog motion classes", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    const content = screen.getByRole("dialog");
    expect(content).toHaveClass("ave-dialog-content");
    expect(content).toHaveAttribute("data-state", "open");
    expect(content.className).not.toMatch(DEAD_VOCABULARY);
    expect(document.querySelector<HTMLElement>(".ave-dialog-overlay")?.style.pointerEvents).toBe("auto");
    expect(content).not.toHaveAttribute("inert");
    expect(content).not.toHaveAttribute("data-motion-exiting");
    const overlay = document.querySelector(".ave-dialog-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("class")).not.toMatch(DEAD_VOCABULARY);
  });

  it("popover, menu and tooltip content float from their Radix origin", () => {
    render(
      <TooltipProvider>
        <Popover open>
          <PopoverTrigger>p</PopoverTrigger>
          <PopoverContent data-testid="popover">body</PopoverContent>
        </Popover>
        <DropdownMenu open modal={false}>
          <DropdownMenuTrigger>m</DropdownMenuTrigger>
          <DropdownMenuContent data-testid="menu"><DropdownMenuItem>i</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
        <Tooltip open>
          <TooltipTrigger>t</TooltipTrigger>
          <TooltipContent data-testid="tooltip">tip</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    expectFloat(screen.getByTestId("popover"), "--radix-popover-content-transform-origin");
    expectFloat(screen.getByTestId("menu"), "--radix-dropdown-menu-content-transform-origin");
    const tooltip = screen.getByTestId("tooltip");
    expectFloat(tooltip, "--radix-tooltip-content-transform-origin");
    expect(tooltip).toHaveClass("ave-float-quick");
    // Tooltip content states are `delayed-open`/`instant-open`, which the stylesheet's open rule lists.
    expect(tooltip.getAttribute("data-state")).toMatch(/^(?:delayed|instant)-open$/);
  });

  it("select content floats from its Radix origin", () => {
    render(
      <Select open value="a">
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent data-testid="select"><SelectItem value="a">A</SelectItem></SelectContent>
      </Select>,
    );
    expectFloat(screen.getByTestId("select"), "--radix-select-content-transform-origin");
  });
});

/** Radix waits for an exit only when the closed content has an animation; jsdom computes none, so give it one. */
function stubExitAnimation() {
  const realStyle = window.getComputedStyle.bind(window);
  const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const style = realStyle(element);
    if (!(element instanceof HTMLElement) || !element.matches(".ave-dialog-content, .ave-dialog-overlay")) return style;
    // Radix keeps this declaration from mount and reads it again on close, so answer from the state at read time.
    return new Proxy(style, {
      get: (target, prop) => prop === "animationName"
        ? element.dataset.state === "closed" ? "ave-exit-float" : "ave-enter-float"
        : Reflect.get(target, prop),
    });
  });
  onTestFinished(() => computed.mockRestore());
}

/** A dialog its parent mounts only while open, with state set up at mount. */
function ItemDialog({ item, onClose }: { item: string; onClose: () => void }) {
  const [draft] = useState(() => `draft for ${item}`);
  const [edited, setEdited] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogTitle>{item}</DialogTitle>
        <DialogDescription>{edited ? "edited" : draft}</DialogDescription>
        <button type="button" onClick={() => setEdited(true)}>edit</button>
      </DialogContent>
    </Dialog>
  );
}

function Parent({ item, onClose = () => {} }: { item: string | null; onClose?: () => void }) {
  return <HoldWhileClosing>{item && <ItemDialog item={item} onClose={onClose} />}</HoldWhileClosing>;
}

/** A controlled dialog beside the control that reopens it; the test drives `open` through `control`. */
function Reopenable({ control }: { control: { setOpen: (open: boolean) => void } }) {
  const [open, setOpen] = useState(true);
  control.setOpen = setOpen;
  return (
    <>
      <button type="button">return here</button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
        </DialogContent>
      </Dialog>
    </>
  );
}

describe("HoldWhileClosing", () => {
  it("keeps a dialog its parent dropped on screen, closed and from its last props, until its exit ends", () => {
    stubExitAnimation();
    const view = render(<Parent item="Export plan" />);
    view.rerender(<Parent item={null} />);
    const content = screen.getByRole("dialog", { hidden: true });
    expect(content).toHaveAttribute("data-state", "closed");
    expect(content).toHaveTextContent("Export plan");
    // Its held handlers cannot fire again: the exiting content takes no keyboard or pointer.
    expect(content).toHaveAttribute("inert");
    // A held dialog is a leaving node: locators that skip exiting ghosts skip it too.
    expect(content).toHaveAttribute("data-motion-exiting");
    expect(content).toHaveAttribute("aria-hidden", "true");
    // Radix sets the overlay's pointer-events inline; while it exits it must let the pointer through.
    expect(document.querySelector<HTMLElement>(".ave-dialog-overlay")?.style.pointerEvents).toBe("none");
    // jsdom has no AnimationEvent, so carry the name Radix matches on by hand.
    const overlay = document.querySelector(".ave-dialog-overlay");
    act(() => {
      for (const node of [content, overlay]) node?.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "ave-exit-float" }));
    });
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    expect(document.querySelector(".ave-dialog-overlay")).toBeNull();
  });

  it("drops the dialog at once when the close has no exit to wait for", () => {
    const view = render(<Parent item="Export plan" />);
    view.rerender(<Parent item={null} />);
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
  });

  it("starts each open as a fresh instance, also when the same item reopens mid-exit", () => {
    stubExitAnimation();
    const view = render(<Parent item="Export plan" />);
    act(() => screen.getByRole("button", { name: "edit" }).click());
    expect(screen.getByRole("dialog")).toHaveTextContent("edited");
    view.rerender(<Parent item={null} />);
    view.rerender(<Parent item="Export plan" />);
    const open = screen.getAllByRole("dialog").filter((node) => node.dataset.state === "open");
    expect(open).toHaveLength(1);
    expect(open[0]).toHaveTextContent("draft for Export plan");
  });

  it("a press that lands while the dialog exits does not close the dialog that press reopens", async () => {
    stubExitAnimation();
    const control: { setOpen: (open: boolean) => void } = { setOpen: () => {} };
    render(<Reopenable control={control} />);
    // Radix arms its outside-press listener a task after mount.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => control.setOpen(false));
    expect(screen.getByRole("dialog", { hidden: true })).toHaveAttribute("data-motion-exiting");
    // Radix defers a left press outside to the click that ends it. In the app the button's click handler reopens the dialog
    // and React commits that before the click reaches the document, so play the press, the committed reopen, then the click.
    const press = screen.getByRole("button", { name: "return here", hidden: true });
    fireEvent.pointerDown(press, { button: 0 });
    act(() => control.setOpen(true));
    fireEvent.click(press);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByRole("dialog")).toHaveAttribute("data-state", "open");
  });

  it("reopens a menu and a popover pressed again while their last close still plays", async () => {
    const realStyle = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = realStyle(element);
      if (!(element instanceof HTMLElement) || !element.matches(".ave-float")) return style;
      return new Proxy(style, {
        get: (target, prop) => prop === "animationName"
          ? element.dataset.state === "closed" ? "ave-exit-float" : "ave-enter-float"
          : Reflect.get(target, prop),
      });
    });
    onTestFinished(() => computed.mockRestore());
    render(
      <>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger>add</DropdownMenuTrigger>
          <DropdownMenuContent><DropdownMenuItem>browser</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
        <Popover>
          <PopoverTrigger>details</PopoverTrigger>
          <PopoverContent>body</PopoverContent>
        </Popover>
      </>,
    );
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const trigger = screen.getByRole("button", { name: "add" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    await settle();
    fireEvent.click(screen.getByRole("menuitem", { name: "browser" }));
    await settle();
    // Closed, still on screen for its exit.
    expect(document.querySelector('[role="menu"]')).toHaveAttribute("data-state", "closed");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger);
    await settle();
    expect(screen.getByRole("menu")).toHaveAttribute("data-state", "open");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await settle();

    const details = screen.getByRole("button", { name: "details" });
    fireEvent.click(details);
    await settle();
    fireEvent.click(details);
    await settle();
    expect(screen.getByText("body").closest("[data-state]")).toHaveAttribute("data-state", "closed");
    fireEvent.pointerDown(details, { button: 0 });
    fireEvent.pointerUp(details, { button: 0 });
    fireEvent.click(details);
    await settle();
    expect(screen.getByText("body").closest("[data-state]")).toHaveAttribute("data-state", "open");
  });

  it("listens for presses on the document only while its content is on screen, open or exiting", () => {
    stubExitAnimation();
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    onTestFinished(() => { added.mockRestore(); removed.mockRestore(); });
    const pressListeners = (spy: typeof added) => spy.mock.calls.filter(([type, , options]) => type === "pointerdown" && options === true).map(([, listener]) => listener);
    const view = render(<Dialog open={false}><DialogContent><DialogTitle>t</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>);
    expect(pressListeners(added)).toEqual([]);
    view.rerender(<Dialog open><DialogContent><DialogTitle>t</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>);
    expect(pressListeners(added)).toHaveLength(1);
    view.rerender(<Dialog open={false}><DialogContent><DialogTitle>t</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>);
    // Exiting, the content still stands, and so does the listener that keeps a press from dismissing its reopen.
    expect(pressListeners(removed)).toEqual([]);
    const content = screen.getByRole("dialog", { hidden: true });
    act(() => {
      content.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "ave-exit-float" }));
      document.querySelector(".ave-dialog-overlay")?.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "ave-exit-float" }));
    });
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    expect(pressListeners(removed)).toEqual(pressListeners(added));
  });

  it("hands the caller's onPointerDownOutside a press begun while open, and not one it refuses", async () => {
    stubExitAnimation();
    const onPointerDownOutside = vi.fn();
    const view = render(<WithOutside open onPointerDownOutside={onPointerDownOutside} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const outside = screen.getByRole("button", { name: "outside", hidden: true });
    await act(async () => {
      fireEvent.pointerDown(outside, { button: 0 });
      fireEvent.click(outside);
    });
    expect(onPointerDownOutside).toHaveBeenCalledTimes(1);
    // A press that starts while the dialog exits is not an outside press of an open dialog: it is refused, and the caller
    // never hears of it.
    view.rerender(<WithOutside open={false} onPointerDownOutside={onPointerDownOutside} />);
    await act(async () => {
      fireEvent.pointerDown(outside, { button: 0 });
      fireEvent.click(outside);
    });
    expect(onPointerDownOutside).toHaveBeenCalledTimes(1);
  });

  it("closes through the dialog's own close as well, and the parent's drop then plays out", () => {
    stubExitAnimation();
    const onClose = vi.fn();
    const view = render(<Parent item="Export plan" onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<Parent item={null} onClose={onClose} />);
    expect(screen.getByRole("dialog", { hidden: true })).toHaveAttribute("data-state", "closed");
  });
});
