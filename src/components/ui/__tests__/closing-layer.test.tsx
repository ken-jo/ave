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
