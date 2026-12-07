// @vitest-environment jsdom
/**
 * A menu, popover or select stays on screen through its `.ave-float` exit. A press on its trigger during that exit
 * reopens it, and the reopened layer must then behave like any open one: focus leaving it, an outside press and Escape
 * all close it. Adapted from the review probes of the closing-layer guard.
 */
import "../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../dropdown-menu.js";
import { Popover, PopoverContent, PopoverTrigger } from "../popover.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../select.js";

/** Radix waits for an exit only when the closed content has an animation; jsdom computes none, so give every float one. */
function stubFloatExit() {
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
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const press = (element: Element) => {
  fireEvent.pointerDown(element, { button: 0, ctrlKey: false });
  fireEvent.pointerUp(element, { button: 0 });
  fireEvent.click(element);
};
const popoverState = () => screen.queryByText("inside")?.closest("[data-state]")?.getAttribute("data-state") ?? "gone";
const menuState = () => document.querySelector('[role="menu"]')?.getAttribute("data-state") ?? "gone";

/** A popover opened, closed, then reopened by a press on its trigger while its exit still plays. */
async function reopenedPopover() {
  stubFloatExit();
  render(
    <>
      <Popover>
        <PopoverTrigger>details</PopoverTrigger>
        <PopoverContent><button type="button">inside</button></PopoverContent>
      </Popover>
      <button type="button">elsewhere</button>
    </>,
  );
  const details = screen.getByRole("button", { name: "details" });
  fireEvent.click(details);
  await settle();
  fireEvent.click(details);
  await settle();
  expect(popoverState()).toBe("closed");
  press(details);
  await settle();
  expect(popoverState()).toBe("open");
}

/** A non-modal menu opened, closed by picking an item, then reopened by a press on its trigger during the exit. */
async function reopenedMenu() {
  stubFloatExit();
  render(
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>add</DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuItem>browser</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
      <button type="button">elsewhere</button>
    </>,
  );
  const trigger = screen.getByRole("button", { name: "add" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  await settle();
  fireEvent.click(screen.getByRole("menuitem", { name: "browser" }));
  await settle();
  expect(menuState()).toBe("closed");
  press(trigger);
  await settle();
  expect(menuState()).toBe("open");
}

describe("a layer reopened during its exit", () => {
  it("a popover closes when focus then leaves it", async () => {
    await reopenedPopover();
    act(() => { screen.getByRole("button", { name: "elsewhere" }).focus(); });
    await settle();
    expect(popoverState()).not.toBe("open");
  });

  it("a non-modal menu closes when focus then leaves it", async () => {
    await reopenedMenu();
    act(() => { screen.getByRole("button", { name: "elsewhere" }).focus(); });
    await settle();
    expect(menuState()).not.toBe("open");
  });

  it("a popover closes on an outside press, and stays closed on the next", async () => {
    await reopenedPopover();
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    press(elsewhere);
    await settle();
    const first = popoverState();
    press(elsewhere);
    await settle();
    expect([first, popoverState()]).toEqual(["closed", "closed"]);
  });

  it("a popover closes on Escape", async () => {
    await reopenedPopover();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await settle();
    expect(popoverState()).not.toBe("open");
  });

  it("a select opened again during its exit stays open", async () => {
    stubFloatExit();
    render(
      <Select defaultValue="a">
        <SelectTrigger aria-label="choice"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="a">A</SelectItem><SelectItem value="b">B</SelectItem></SelectContent>
      </Select>,
    );
    const trigger = screen.getByRole("combobox", { name: "choice" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await settle();
    const listbox = () => document.querySelector('[role="listbox"]')?.closest("[data-state]")?.getAttribute("data-state") ?? "gone";
    expect(listbox()).toBe("open");
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    await settle();
    expect(listbox()).toBe("closed");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.click(trigger);
    await settle();
    expect(listbox()).toBe("open");
  });
});

/** End the exit of whichever float is closing: Radix unmounts it, and its close focus runs then. jsdom has no
 * AnimationEvent, so the end event carries the stub's exit name itself. */
const endExit = () => act(() => {
  for (const float of document.querySelectorAll<HTMLElement>('.ave-float[data-state="closed"]')) {
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: "ave-exit-float" });
    float.dispatchEvent(end);
  }
});

describe("a layer whose exit ends after focus moved on", () => {
  // A layer returns focus to its trigger when it unmounts, which is after its exit. Focus taken by something else while the
  // exit played (an approval card the user returned to, a field they clicked into) is not the layer's to move.
  it("a popover closed with Escape leaves focus where it went during its exit", async () => {
    stubFloatExit();
    render(
      <>
        <Popover>
          <PopoverTrigger>details</PopoverTrigger>
          <PopoverContent><button type="button">inside</button></PopoverContent>
        </Popover>
        <button type="button">elsewhere</button>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "details" }));
    await settle();
    act(() => { screen.getByRole("button", { name: "inside" }).focus(); });
    fireEvent.keyDown(screen.getByRole("button", { name: "inside" }), { key: "Escape" });
    await settle();
    expect(popoverState()).toBe("closed");
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    act(() => { elsewhere.focus(); });
    endExit();
    await settle();
    expect(popoverState()).toBe("gone");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a popover closed with Escape leaves focus with what a press during its exit led to", async () => {
    // The approval return: the press lands on a button while the popover's exit plays, and the button's own click hands
    // focus to a card. The press began while the layer was closing, so the layer refuses it as an outside press, and the
    // focus moved while that press was still pending, so it never counted as leaving the layer either.
    stubFloatExit();
    render(
      <>
        <Popover>
          <PopoverTrigger>details</PopoverTrigger>
          <PopoverContent><button type="button">inside</button></PopoverContent>
        </Popover>
        <button type="button" onClick={() => document.querySelector<HTMLElement>('[data-testid="card"]')?.focus()}>return</button>
        <div tabIndex={-1} data-testid="card">card</div>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "details" }));
    await settle();
    act(() => { screen.getByRole("button", { name: "inside" }).focus(); });
    fireEvent.keyDown(screen.getByRole("button", { name: "inside" }), { key: "Escape" });
    await settle();
    expect(popoverState()).toBe("closed");
    const ret = screen.getByRole("button", { name: "return" });
    fireEvent.pointerDown(ret, { button: 0, ctrlKey: false });
    act(() => { ret.focus(); });
    fireEvent.pointerUp(ret, { button: 0 });
    act(() => { fireEvent.click(ret); });
    const card = screen.getByTestId("card");
    expect(document.activeElement).toBe(card);
    endExit();
    await settle();
    expect(popoverState()).toBe("gone");
    expect(document.activeElement).toBe(card);
  });

  it("a popover whose focus stayed with it, or went nowhere, still returns it to its trigger", async () => {
    stubFloatExit();
    render(
      <Popover>
        <PopoverTrigger>details</PopoverTrigger>
        <PopoverContent><button type="button">inside</button></PopoverContent>
      </Popover>,
    );
    const details = screen.getByRole("button", { name: "details" });
    fireEvent.click(details);
    await settle();
    act(() => { screen.getByRole("button", { name: "inside" }).focus(); });
    fireEvent.keyDown(screen.getByRole("button", { name: "inside" }), { key: "Escape" });
    await settle();
    endExit();
    await settle();
    expect(popoverState()).toBe("gone");
    expect(document.activeElement).toBe(details);
  });

  it("a menu closed with Escape leaves focus where it went during its exit", async () => {
    stubFloatExit();
    render(
      <>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger>add</DropdownMenuTrigger>
          <DropdownMenuContent><DropdownMenuItem>browser</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
        <button type="button">elsewhere</button>
      </>,
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "add" }), { button: 0, ctrlKey: false });
    await settle();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await settle();
    expect(menuState()).toBe("closed");
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    act(() => { elsewhere.focus(); });
    endExit();
    await settle();
    expect(menuState()).toBe("gone");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a select closed with Escape leaves focus where it went during its exit", async () => {
    stubFloatExit();
    render(
      <>
        <Select defaultValue="a">
          <SelectTrigger aria-label="choice"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="a">A</SelectItem><SelectItem value="b">B</SelectItem></SelectContent>
        </Select>
        <button type="button" data-testid="elsewhere">elsewhere</button>
      </>,
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "choice" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    await settle();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    await settle();
    const listbox = () => document.querySelector('[role="listbox"]')?.closest("[data-state]")?.getAttribute("data-state") ?? "gone";
    expect(listbox()).toBe("closed");
    const elsewhere = screen.getByTestId("elsewhere");
    act(() => { elsewhere.focus(); });
    endExit();
    await settle();
    expect(listbox()).toBe("gone");
    expect(document.activeElement).toBe(elsewhere);
  });
});
