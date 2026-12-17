// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { SNAPSHOT_MAX_CHARS } from "../browser-snapshot.js";
import { READ_NATIVE_OPTIONS, SELECT_NATIVE_OPTION } from "../browser-select-script.js";

const selectOption = new Function(`return (${SELECT_NATIVE_OPTION})`)() as (this: HTMLSelectElement, value: string) => boolean;

describe("native option selection", () => {
  it.each(["<fieldset disabled><select>", "<select disabled>"])("refuses an effectively disabled control: %s", (opening) => {
    document.body.innerHTML = `${opening}<option value="a">A</option><option value="b">B</option></select></fieldset>`;
    const select = document.querySelector("select") as HTMLSelectElement;
    let events = 0;
    select.addEventListener("input", () => { events += 1; });
    select.addEventListener("change", () => { events += 1; });
    expect(selectOption.call(select, "b")).toBe(false);
    expect(select.value).toBe("a");
    expect(events).toBe(0);
  });
  it("keeps the first legend exception for a disabled fieldset", () => {
    document.body.innerHTML = '<fieldset disabled><legend><select><option value="a">A</option><option value="b">B</option></select></legend></fieldset>';
    const select = document.querySelector("select") as HTMLSelectElement;
    expect(selectOption.call(select, "b")).toBe(true);
    expect(select.value).toBe("b");
  });
});

const readOptions = new Function(`return (${READ_NATIVE_OPTIONS})`)() as (this: HTMLSelectElement) =>
  string | { options: { value: string; label: string; disabled: boolean }[]; selected: number };

function nativeSelect(html: string): HTMLSelectElement {
  document.body.innerHTML = `<select>${html}</select>`;
  return document.querySelector("select") as HTMLSelectElement;
}

describe("bounded native option reader", () => {
  it("projects only scalar fields without changing selection or dispatching events", () => {
    const select = nativeSelect('<option value="a">A</option><optgroup disabled><option selected value="b"> B </option></optgroup>');
    const event = vi.fn();
    select.addEventListener("input", event);
    select.addEventListener("change", event);
    expect(readOptions.call(select)).toEqual({ options: [
      { value: "a", label: "A", disabled: false }, { value: "b", label: "B", disabled: true },
    ], selected: 1 });
    expect(select.value).toBe("b");
    expect(event).not.toHaveBeenCalled();
  });

  it("shares 200 options across direct children and many small groups without reading the excess option", () => {
    const select = nativeSelect(Array.from({ length: 40 }, (_, group) =>
      `<optgroup>${Array.from({ length: 5 }, (_, i) => `<option>${5 * group + i}</option>`).join("")}</optgroup>`).join(""));
    const result = readOptions.call(select);
    expect(typeof result === "object" && result.options.length).toBe(200);
    const extra = select.appendChild(document.createElement("option"));
    const read = vi.spyOn(extra, "getAttribute");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["direct", "grouped", "combined"])("counts %s descendants before reading any text beyond 800 nodes", kind => {
    const select = nativeSelect(kind === "direct" ? "<option></option>"
      : kind === "grouped" ? "<optgroup><option></option></optgroup>" : "<option></option><optgroup><option></option></optgroup>");
    const options = Array.from(select.options);
    const parts = 800 - select.querySelectorAll("*").length;
    for (let i = 0; i < parts; i++) options[i % options.length]?.appendChild(document.createTextNode(i % 2 === 0 ? "x" : "y"));
    expect(typeof readOptions.call(select)).toBe("object");
    const excess = document.createTextNode("beyond");
    options.at(-1)?.appendChild(excess);
    const read = vi.spyOn(excess, "data", "get");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["value", "label"])("refuses an oversized %s before retrieving either attribute", attribute => {
    const select = nativeSelect('<optgroup><option value="a">A</option></optgroup><option>B</option>');
    const option = select.options[1];
    if (!option) throw new Error("Missing option");
    option.setAttribute(attribute, "x".repeat(SNAPSHOT_MAX_CHARS + 1));
    const attributeRead = vi.spyOn(option, "getAttribute");
    const valueRead = vi.spyOn(option, "value", "get");
    const labelRead = vi.spyOn(option, "label", "get");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(selectOption.call(select, "a")).toBe(false);
    expect(attributeRead).not.toHaveBeenCalled();
    expect(valueRead).not.toHaveBeenCalled();
    expect(labelRead).not.toHaveBeenCalled();
  });

  it("checks both attribute lengths against the budget left by previous groups", () => {
    const select = nativeSelect('<optgroup><option value="a">A</option></optgroup><option value="b"></option>');
    const option = select.options[1];
    if (!option) throw new Error("Missing option");
    option.label = "x".repeat(SNAPSHOT_MAX_CHARS - 2);
    const label = vi.spyOn(option, "label", "get");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(label).not.toHaveBeenCalled();
  });

  it("selects an implicit native value with a nonbreaking space by exact index", () => {
    const select = nativeSelect("<option>A</option><optgroup><option> B&nbsp;C </option></optgroup>");
    const events: string[] = [];
    for (const name of ["input", "change"]) select.addEventListener(name, () => events.push(name, select.value));
    expect(readOptions.call(select)).toMatchObject({ options: [{ value: "A" }, { value: "B\u00a0C" }] });
    expect(selectOption.call(select, "B C")).toBe(false);
    expect(select.selectedIndex).toBe(0);
    expect(events).toEqual([]);
    expect(selectOption.call(select, "B\u00a0C")).toBe(true);
    expect(select.selectedIndex).toBe(1);
    expect(events).toEqual(["input", "B\u00a0C", "change", "B\u00a0C"]);
  });

  it.each(["clear", "throw"])("restores a failed assignment without dispatching any event (%s)", failure => {
    const select = nativeSelect("<option>A</option><option selected>B</option><option>C</option>");
    const event = vi.fn();
    select.addEventListener("input", event);
    select.addEventListener("change", event);
    const original = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex")?.set;
    if (!original) throw new Error("Missing native setter");
    const setter = vi.spyOn(HTMLSelectElement.prototype, "selectedIndex", "set").mockImplementationOnce(() => {
      original.call(select, -1);
      if (failure === "throw") throw new Error("assignment failed");
    });
    try {
      expect(selectOption.call(select, "C")).toBe(false);
      expect(select.selectedIndex).toBe(1);
      expect(select.value).toBe("B");
      expect(event).not.toHaveBeenCalled();
    } finally {
      setter.mockRestore();
    }
  });

  it("budgets an empty label and implicit value before reading either fallback", () => {
    const select = nativeSelect('<option label=""></option>');
    const option = select.options[0];
    if (!option) throw new Error("Missing option");
    option.textContent = "x".repeat(30_000);
    const valueRead = vi.spyOn(option, "value", "get");
    const labelRead = vi.spyOn(option, "label", "get");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(selectOption.call(select, "x")).toBe(false);
    expect(valueRead).not.toHaveBeenCalled();
    expect(labelRead).not.toHaveBeenCalled();
    option.textContent = "x".repeat(SNAPSHOT_MAX_CHARS / 2);
    expect(typeof readOptions.call(select)).toBe("object");
  });

  it("limits collected and returned characters and stops before copying excess text", () => {
    const select = nativeSelect('<option value="a"></option>');
    const text = document.createTextNode("x".repeat(SNAPSHOT_MAX_CHARS - 1));
    select.options[0]?.appendChild(text);
    expect(typeof readOptions.call(select)).toBe("object");
    text.appendData("x");
    const read = vi.spyOn(text, "data", "get");
    expect(readOptions.call(select)).toBe("ambiguous-select");
    expect(read).not.toHaveBeenCalled();
    const implicit = nativeSelect(`<option>${"a".repeat(SNAPSHOT_MAX_CHARS / 2 + 1)}</option>`);
    const first = implicit.options[0];
    if (!first) throw new Error("Missing implicit option");
    const valueRead = vi.spyOn(first, "value", "get");
    expect(readOptions.call(implicit)).toBe("ambiguous-select");
    expect(valueRead).not.toHaveBeenCalled();
  });

  it.each(['<option value="a">A</option><option value="a">B</option>', '<option value="a"> A </option><option value="b">A</option>'])(
    "refuses an ambiguous label or machine value", html => {
      const select = nativeSelect(html);
      expect(readOptions.call(select)).toBe("ambiguous-select");
      expect(selectOption.call(select, "a")).toBe(false);
    });

  it("refuses a detached select and a control in another document", () => {
    const select = nativeSelect("<option>A</option>");
    select.remove();
    expect(readOptions.call(select)).toBe("wrong-input-target");
    document.implementation.createHTMLDocument().body.appendChild(select);
    expect(readOptions.call(select)).toBe("wrong-input-target");
  });

  it.each(["grow", "replace", "reselect"])("rechecks the live options and selection when input handlers %s", change => {
    const select = nativeSelect('<option value="a">A</option><option value="b">B</option>');
    select.addEventListener("input", () => {
      if (change === "replace") {
        const option = select.options[1];
        if (!option) throw new Error("missing option");
        option.replaceWith(option.cloneNode(true));
        select.selectedIndex = 1;
      } else if (change === "grow") {
        for (let i = 0; i < 800; i++) select.appendChild(document.createTextNode(" "));
      } else select.selectedIndex = 0;
    });
    expect(selectOption.call(select, "b")).toBe(false);
  });
});
