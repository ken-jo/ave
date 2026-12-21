// Turn context is written into history once, so a turn sends only the items that changed since the copy still there.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderTurnContext, type TurnContextItem } from "../turn-context.js";
import { turnContextBaseline } from "../../engine/turn/host-parts.js";
import { makeSystemPromptBuilder } from "./test-helpers.js";

const DATE: TurnContextItem = { key: "date", text: "Date: 2026-12-10 (UTC+09:00, Asia/Seoul)" };
const TITLE: TurnContextItem = { key: "title", text: "Current session title: \"Report\"" };
const MEMORY: TurnContextItem = { key: "memory", text: "<ave-user-memory>\nnote A\n</ave-user-memory>" };

describe("renderTurnContext", () => {
  it("does not call a first block partial because skill memory, which shares the state, was written", () => {
    const rendered = renderTurnContext([DATE, TITLE], turnContextBaseline({ skillMemory: "<ave-skill-memory>x</ave-skill-memory>" }));
    expect(rendered.text).toContain(DATE.text);
    expect(rendered.text).not.toContain("Only items that changed");
    expect(rendered.emitted).not.toHaveProperty("skillMemory");
  });

  it("sends every item when history holds no earlier copy", () => {
    const rendered = renderTurnContext([DATE, TITLE, MEMORY]);
    expect(rendered.text).toContain(DATE.text);
    expect(rendered.text).toContain(TITLE.text);
    expect(rendered.text).toContain(MEMORY.text);
    expect(rendered.text).not.toContain("Only items that changed");
    expect(rendered.emitted).toEqual({ date: DATE.text, title: TITLE.text, memory: MEMORY.text });
  });

  it("sends nothing when no item changed", () => {
    const rendered = renderTurnContext([DATE, TITLE], { date: DATE.text, title: TITLE.text });
    expect(rendered).toEqual({ text: undefined, emitted: {} });
  });

  it("sends only the changed item and says the rest still apply", () => {
    const memory = { key: "memory", text: "<ave-user-memory>\nnote B\n</ave-user-memory>" };
    const rendered = renderTurnContext([DATE, TITLE, memory], { date: DATE.text, title: TITLE.text, memory: MEMORY.text });
    expect(rendered.text).toContain("note B");
    expect(rendered.text).not.toContain(DATE.text);
    expect(rendered.text).not.toContain(TITLE.text);
    expect(rendered.text).toContain("Only items that changed");
    expect(rendered.emitted).toEqual({ memory: memory.text });
  });

  it("says so when an item sent before no longer applies, once", () => {
    const first = renderTurnContext([DATE], { date: DATE.text, memory: MEMORY.text });
    expect(first.text).toContain("No saved memory notes are relevant");
    expect(first.emitted).toEqual({ memory: "" });
    expect(renderTurnContext([DATE], { date: DATE.text, memory: "" }).text).toBeUndefined();
  });

  it("sends a per-turn item on every turn that has it", () => {
    const staged: TurnContextItem = { key: "staged", perTurn: true, text: "<staged>warning</staged>" };
    const rendered = renderTurnContext([DATE, staged], { date: DATE.text });
    expect(rendered.text).toContain("<staged>warning</staged>");
    expect(rendered.emitted).toEqual({});
  });
});

describe("SystemPromptBuilder turn-context items", () => {
  afterEach(() => vi.useRealTimers());

  it("gives the date, not the minute, so the item stays the same through the day", () => {
    const builder = makeSystemPromptBuilder();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 10, 9, 5));
    const morning = builder.turnContextItems(undefined, null).find((item) => item.key === "date");
    vi.setSystemTime(new Date(2026, 11, 10, 21, 40));
    const evening = builder.turnContextItems(undefined, null).find((item) => item.key === "date");
    expect(morning?.text).toMatch(/^Date: 2026-12-10 \(UTC[+-]\d\d:\d\d, /);
    expect(morning?.text).not.toMatch(/T\d\d:\d\d/);
    expect(evening).toEqual(morning);
  });
});
