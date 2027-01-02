// @vitest-environment jsdom
/** The compact running card: a chip that says which phase and turn the agent is on and how long the run has gone, one line of
 * the agent's latest narration, both in the footprint the idle card had. */
import "../../../../../test/renderer/setup.js";
import { withApprovalSurface } from "../../../../../test/renderer/helpers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { WorkBoardPanel } from "../WorkBoardPanel.js";
import { DECISION_PLATE } from "../chat-surface.js";
import type { AveApi } from "../../types.js";
import type {
  RunProgressEventPayload,
  RunTranscriptEvent,
  WorkItemResolved,
} from "../../../../shared/work-board-types.js";
import { t } from "../../../../i18n/runtime.js";

const STARTED_AT = "2026-11-04T03:00:00.000Z";
const STARTED_MS = Date.parse(STARTED_AT);

function item(overrides: Partial<WorkItemResolved> = {}): WorkItemResolved {
  return {
    id: 4,
    title: "Add login regression test",
    detail: "Reproduce the redirect loop",
    status: "in_progress",
    status_resolved: "in_progress",
    priority: "high",
    created_at: "2026-11-04T02:00:00.000Z",
    updated_at: "2026-11-04T02:00:00.000Z",
    runStatus: "executing",
    runId: "run-b",
    runHistory: [{ runId: "run-b", startedAt: STARTED_AT, status: "planning" }],
    ...overrides,
  };
}

const TRANSCRIPT: RunTranscriptEvent[] = [
  { ts: "2026-11-04T03:00:05.000Z", phase: "planning", kind: "turn", turn: 1, text: "Reading the login flow" },
  { ts: "2026-11-04T03:01:00.000Z", phase: "executing", kind: "turn", turn: 1, text: "Writing the failing test" },
  { ts: "2026-11-04T03:03:00.000Z", phase: "executing", kind: "turn", turn: 2, text: "One reproduction failed; finding the cause" },
];

function stubApi(items: WorkItemResolved[], transcript: RunTranscriptEvent[] = TRANSCRIPT) {
  const progress: Array<(p: RunProgressEventPayload) => void> = [];
  const list = vi.fn(async () => ({ status: "ok" as const, items }));
  const noop = () => () => {};
  const api = {
    listWorkBoard: list,

    getWorkBoardRunTranscript: vi.fn(async () => ({ events: transcript })),
    runWorkBoardItem: vi.fn(() => new Promise(() => {})),
    onWorkBoardItemChanged: noop,

    onWorkBoardRunProgress: (h: (p: RunProgressEventPayload) => void) => {
      progress.push(h);
      return () => {};
    },
    onWorkBoardRunStarted: noop,
    onWorkBoardRunFinished: noop,
    onWorkBoardRunFailed: noop,
  } as unknown as AveApi;
  const emit = (ev: Omit<RunProgressEventPayload, "at"> & { at?: string }) =>
    act(() => {
      for (const h of progress) h({ at: "2026-11-04T03:04:00.000Z", ...ev });
    });
  return { api, emit, list };
}

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

describe("Work Board — compact running card", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(STARTED_MS + 252_000);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows phase, the current phase's turn and the elapsed time in one chip", async () => {
    const { api } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));

    const chip = await screen.findByTestId("work-board-live-chip");
    await vi.waitFor(() =>
      expect(chip.textContent).toBe(
        `${t("workBoard.liveChipExecuting")} · ${t("workBoard.liveChipTurn", { turn: 2 })} · 4:12`,
      ),
    );
    expect(chip.getAttribute("data-phase")).toBe("executing");
  });

  it("ticks the elapsed time once a second while the run is live", async () => {
    const { api } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const chip = await screen.findByTestId("work-board-live-chip");
    await vi.waitFor(() => expect(chip.textContent).toMatch(/4:12$/));

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chip.textContent).toMatch(/4:13$/);
  });

  it("narrates the latest turn on one line with its local time", async () => {
    const { api } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));

    const line = await screen.findByTestId("work-board-live-narration");
    await vi.waitFor(() =>
      expect(line.textContent).toBe(`${hhmm(TRANSCRIPT[2]!.ts)} · One reproduction failed; finding the cause`),
    );
    expect(line.className).toContain("truncate");
    expect(line.getAttribute("title")).toBe("One reproduction failed; finding the cause");
  });

  it("keeps the description in the layout, hidden, so the running card stays as tall as the idle one", async () => {
    const { api } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const line = await screen.findByTestId("work-board-live-narration");

    const spacer = line.parentElement?.querySelector('p[aria-hidden="true"]');
    expect(spacer?.textContent).toBe("Reproduce the redirect loop");
    expect(spacer?.className).toContain("invisible");
    expect(spacer?.className).toContain("line-clamp-2");
    // The visible card no longer shows the description or the due line while the run is live.
    expect(screen.queryByText(t("workBoard.noDueDate"))).toBeNull();
  });

  it("follows live turns after the backfill", async () => {
    const { api, emit } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const chip = await screen.findByTestId("work-board-live-chip");
    await vi.waitFor(() => expect(chip.textContent).toContain(t("workBoard.liveChipTurn", { turn: 2 })));

    emit({ itemId: 4, phase: "executing", turn: 3, text: "Fixed the redirect; rerunning" });

    expect(chip.textContent).toContain(t("workBoard.liveChipTurn", { turn: 3 }));
    expect(screen.getByTestId("work-board-live-narration").textContent).toContain("Fixed the redirect; rerunning");
  });

  it("says the plan is waiting for approval without a turn count", async () => {
    const { api } = stubApi([item({ runStatus: "awaiting_approval" })], TRANSCRIPT.slice(0, 1));
    render(withApprovalSurface(<WorkBoardPanel api={api} />));

    const chip = await screen.findByTestId("work-board-live-chip");
    await vi.waitFor(() => expect(chip.getAttribute("data-phase")).toBe("awaiting_approval"));
    expect(chip.textContent).toBe(`${t("workBoard.liveChipAwaitingApproval")} · 4:12`);
    // A plan waiting on the user is "needs you": the signal pill, never the working primary.
    expect(chip.className).toContain("bg-signal-wash");
    expect(chip.getAttribute("data-signal")).toBe("approval");
    expect(chip.className).not.toContain("text-primary");
  });

  it("leaves the elapsed time out while the board still holds a previous run's history", async () => {
    // The live stream says a run is executing, but the listed item is still the finished previous run.
    const { api, emit } = stubApi([item({ runStatus: "completed" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-card");

    emit({ itemId: 4, phase: "executing", turn: 1, text: "working" });

    const chip = screen.getByTestId("work-board-live-chip");
    expect(chip.textContent).toBe(`${t("workBoard.liveChipExecuting")} · ${t("workBoard.liveChipTurn", { turn: 1 })}`);
  });

  it("re-lists the board when a run enters a new phase so the run start is the current one", async () => {
    const { api, emit, list } = stubApi([item()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-card");
    const before = list.mock.calls.length;

    emit({ itemId: 4, phase: "executing", turn: 3, text: "a turn" });
    expect(list.mock.calls.length).toBe(before);

    emit({ itemId: 4, phase: "planning" });
    await vi.waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
  });

  it("puts the narration in the chip's row on a card without a description, so it gains no line at run start", async () => {
    const { api } = stubApi([item({ detail: undefined })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const line = await screen.findByTestId("work-board-live-narration");
    await vi.waitFor(() => expect(line.textContent).toContain("One reproduction failed; finding the cause"));

    // The idle card is title + due line; the running card is title + this one row.
    const row = screen.getByTestId("work-board-live-row");
    expect(line.parentElement).toBe(row);
    expect(within(row).getByTestId("work-board-live-chip")).toBeTruthy();
    expect(line.className).toContain("truncate");
    expect(row.parentElement?.querySelector('p[aria-hidden="true"]')).toBeNull();
  });

  it("subscribes to the progress stream once, so a host that keeps one listener still drives both the card and the re-list", async () => {
    // A preload-shaped stub that keeps only the latest listener: a second subscription would silently replace the first.
    let only: ((p: RunProgressEventPayload) => void) | undefined;
    const subscribe = vi.fn((h: (p: RunProgressEventPayload) => void) => {
      only = h;
      return () => {};
    });
    const { api, list } = stubApi([item()]);
    (api as unknown as { onWorkBoardRunProgress: typeof subscribe }).onWorkBoardRunProgress = subscribe;
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const chip = await screen.findByTestId("work-board-live-chip");
    const before = list.mock.calls.length;

    act(() => only!({ itemId: 4, phase: "executing", turn: 5, text: "turn five", at: "2026-11-04T03:04:00.000Z" }));
    expect(chip.textContent).toContain(t("workBoard.liveChipTurn", { turn: 5 }));

    act(() => only!({ itemId: 4, phase: "planning", at: "2026-11-04T03:04:01.000Z" }));
    await vi.waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it("draws no chip or narration on an item that is not running", async () => {
    const { api } = stubApi([item({ runStatus: "completed" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-card");

    expect(screen.queryByTestId("work-board-live-chip")).toBeNull();
    expect(screen.queryByTestId("work-board-live-narration")).toBeNull();
    expect(screen.getByTestId("work-board-run")).toBeTruthy();
  });
});

/** The board's depth (docs/DESIGN.md, Depth): the columns are wells, the cards plates on them. */
describe("Work Board — depth", () => {
  afterEach(() => cleanup());
  const classes = (el: Element) => el.className.split(/\s+/);

  it("draws every column as the soft well, marked for the census, with no border or drop shadow", async () => {
    const { api } = stubApi([item({ runStatus: "completed" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-card");
    for (const id of ["planned", "in-progress", "review", "completed"]) {
      const column = screen.getByTestId(`work-board-column-${id}`);
      expect(column.getAttribute("data-depth"), id).toBe("sink-soft");
      expect(column.getAttribute("data-depth-role"), id).toBe("lane");
      expect(classes(column), id).toEqual(expect.arrayContaining(["bg-sink-soft", "shadow-(--depth-sink-soft)"]));
      expect(column.className, id).not.toMatch(/(?:^|\s)border(?:-|\s|$)|shadow-e\d/);
      // The heading row is flat on the well: no strip, no rule.
      const heading = column.querySelector("h3")?.parentElement;
      expect(heading?.className, id).not.toMatch(/\bborder|\bbg-/);
    }
  });

  it("keeps a column the same well while a card is held over it: the drop ring follows the drop mark, nothing else", async () => {
    const { api } = stubApi([item({ runStatus: "completed" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-card");
    const column = screen.getByTestId("work-board-column-planned");
    expect(classes(column)).toEqual(expect.arrayContaining(["data-drop-target:ring-2", "data-drop-target:ring-ring"]));
    // At rest no ring is drawn and nothing is marked; the over state adds no ground, border or shadow of its own.
    expect(column.hasAttribute("data-drop-target")).toBe(false);
    expect(classes(column).filter((c) => c.startsWith("data-drop-target:")).sort()).toEqual(["data-drop-target:ring-2", "data-drop-target:ring-ring"]);
    expect(classes(column).filter((c) => /^ring-/.test(c))).toEqual([]);
  });

  it("draws a card as a plate: shadow only, no border, no overlay shadow", async () => {
    const { api } = stubApi([item({ status: "planned", status_resolved: "planned", runStatus: undefined, runId: undefined, runHistory: undefined })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const card = await screen.findByTestId("work-board-card");
    expect(classes(card)).toEqual(expect.arrayContaining(["bg-card", "shadow-(--depth-plane)"]));
    expect(card.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)|shadow-e\d|signal-halo|outline-destructive/);
    expect(card.getAttribute("data-signal")).toBeNull();
  });

  it("draws a done card flat, the well showing through inside its hairline", async () => {
    const { api } = stubApi([item({ status: "completed", status_resolved: "completed", runStatus: "completed" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const card = await screen.findByTestId("work-board-card");
    expect(classes(card)).toEqual(expect.arrayContaining(["bg-transparent", "shadow-(--depth-hairline)"]));
    expect(card.className).not.toMatch(/depth-plane|bg-card/);
  });

  it("lifts the card whose run waits on the user onto the signal halo, and drops it once the run goes on", async () => {
    const { api, emit } = stubApi([item({ runStatus: "awaiting_approval" })], TRANSCRIPT.slice(0, 1));
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const card = await screen.findByTestId("work-board-card");
    await vi.waitFor(() => expect(card.getAttribute("data-signal")).toBe("approval"));
    expect(classes(card)).toContain(DECISION_PLATE);
    // The card and its chip read one predicate.
    expect(within(card).getByTestId("work-board-live-chip").getAttribute("data-signal")).toBe("approval");
    await emit({ itemId: 4, phase: "executing", turn: 3, text: "Approved, writing the test" });
    await vi.waitFor(() => expect(card.getAttribute("data-signal")).toBeNull());
    expect(classes(card)).toContain("shadow-(--depth-plane)");
    expect(card.className).not.toContain("signal-halo");
  });

  it("puts a done card whose run waits on the user on the decision plate: needing you wins over done", async () => {
    const { api } = stubApi([item({ status: "completed", status_resolved: "completed", runStatus: "awaiting_approval" })], TRANSCRIPT.slice(0, 1));
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const card = await screen.findByTestId("work-board-card");
    await vi.waitFor(() => expect(card.getAttribute("data-signal")).toBe("approval"));
    expect(classes(card)).toEqual(expect.arrayContaining(["bg-card", DECISION_PLATE]));
    expect(card.className).not.toMatch(/bg-transparent|depth-hairline/);
  });

  it("lifts a plate one step under the pointer, the raise recipe stacked on its plane and halo, and leaves a done card flat", async () => {
    const { api } = stubApi([
      item({ id: 1, title: "Idle", status: "planned", status_resolved: "planned", runStatus: undefined, runId: undefined, runHistory: undefined }),
      item({ id: 2, title: "Done", status: "completed", status_resolved: "completed", runStatus: "completed" }),
      item({ id: 4, title: "Waiting", runStatus: "awaiting_approval" }),
    ], TRANSCRIPT.slice(0, 1));
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const cards = await screen.findAllByTestId("work-board-card");
    const byTitle = (title: string) => {
      const found = cards.find((card) => within(card).queryByRole("button", { name: title }));
      if (!found) throw new Error(`no card ${title}`);
      return found;
    };
    await vi.waitFor(() => expect(byTitle("Waiting").getAttribute("data-signal")).toBe("approval"));
    const lift = ["transition-shadow", "duration-(--motion-fast)", "ease-standard", "motion-reduce:transition-none"];
    expect(classes(byTitle("Idle"))).toEqual(expect.arrayContaining(["hover:shadow-[var(--depth-plane),var(--depth-raise)]", ...lift]));
    expect(classes(byTitle("Waiting"))).toEqual(expect.arrayContaining(["hover:shadow-[var(--depth-plane),var(--signal-halo),var(--depth-raise)]", ...lift]));
    // The ground never changes under the pointer, and a done card has no hover depth at all.
    for (const title of ["Idle", "Waiting", "Done"]) expect(classes(byTitle(title)).filter((c) => /^hover:bg-/.test(c)), title).toEqual([]);
    expect(classes(byTitle("Done")).filter((c) => /^hover:|^transition/.test(c))).toEqual([]);
  });

  it("keeps the card's badges flat: a tint or nothing, P1's danger in its own edge, running in the working tone", async () => {
    const idle = { status: "planned" as const, status_resolved: "planned" as const, runStatus: undefined, runId: undefined, runHistory: undefined };
    const { api } = stubApi([
      item({ ...idle, id: 1, title: "High", priority: "high" }),
      item({ ...idle, id: 2, title: "Medium", priority: "medium" }),
      item({ ...idle, id: 3, title: "Low", priority: "low" }),
      item({ id: 4, title: "Running", priority: "low" }),
    ]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const chipOf = async (title: string) => {
      const card = (await screen.findAllByTestId("work-board-card")).find((el) => el.textContent?.includes(title));
      if (!card) throw new Error(`no card ${title}`);
      return card.querySelector("span.rounded") as HTMLElement;
    };
    expect(classes(await chipOf("High"))).toEqual(expect.arrayContaining(["border-destructive-fill", "text-foreground"]));
    expect(classes(await chipOf("Medium"))).toEqual(expect.arrayContaining(["border-transparent", "bg-muted", "text-foreground"]));
    expect(classes(await chipOf("Low"))).toEqual(expect.arrayContaining(["border-transparent", "text-muted-foreground"]));
    for (const title of ["High", "Medium", "Low"]) expect((await chipOf(title)).className, title).not.toMatch(/primary|shadow/);
    const running = await screen.findByTestId("work-board-live-chip");
    expect(classes(running)).toEqual(expect.arrayContaining(["border-transparent", "bg-muted", "text-foreground"]));
    expect(running.className).not.toMatch(/primary|warning/);
    expect(classes(screen.getByTestId("work-board-item-count"))).toContain("bg-secondary");
  });

  it("draws the card's actions as ghost pressables, none recessed at rest, and a locked grip flat", async () => {
    const { api } = stubApi([
      item({ id: 1, title: "Idle", status: "planned", status_resolved: "planned", runStatus: undefined, runId: undefined, runHistory: undefined }),
      item({ id: 4, title: "Running" }),
    ]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    await screen.findByTestId("work-board-live-chip");
    const grip = (title: string) => {
      const found = screen.getAllByTestId("work-board-card").find((el) => el.textContent?.includes(title))?.querySelector<HTMLElement>("[data-testid='work-board-drag-handle']");
      if (!found) throw new Error(`no grip on ${title}`);
      return found;
    };
    expect(classes(grip("Idle"))).toEqual(expect.arrayContaining(["ave-press", "ave-press-ghost", "focus-visible:outline-ring"]));
    expect(grip("Idle").className).not.toMatch(/(?:^|\s)ring-|focus-visible:ring/);
    expect(classes(grip("Running"))).not.toContain("ave-press");
    for (const card of screen.getAllByTestId("work-board-card")) {
      for (const button of Array.from(card.querySelectorAll("button"))) {
        expect(button.getAttribute("data-depth") ?? "", button.textContent ?? "").not.toMatch(/^sink/);
      }
    }
  });

  it("draws a narrow board's stage tabs as the segmented track in tab semantics, and keeps every tab a drop target", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    try {
      const { api } = stubApi([item({ runStatus: "completed" })]);
      render(withApprovalSurface(<WorkBoardPanel api={api} />));
      await screen.findByTestId("work-board-card");
      await act(async () => { for (const cb of callbacks) cb([{ contentRect: { width: 640 } } as ResizeObserverEntry], {} as ResizeObserver); });
      const list = screen.getByTestId("work-board-status-tabs");
      // The segmented track in its tab semantics: a sunken track with one raised plate (owner decision on #876).
      expect(list.getAttribute("role")).toBe("tablist");
      expect(list.getAttribute("data-depth")).toBe("sink");
      expect(list.querySelector("[data-selection-plate]")?.getAttribute("data-depth")).toBe("raise");
      const tabs = within(list).getAllByRole("tab");
      expect(tabs.length).toBe(4);
      expect(tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length).toBe(1);
      for (const tab of tabs) {
        expect(classes(tab), tab.textContent ?? "").toEqual(expect.arrayContaining(["data-drop-target:ring-2", "data-drop-target:ring-ring"]));
        expect(tab.className).not.toMatch(/(?:^|\s)(?:ring-|shadow|border)/);
        expect(tab.hasAttribute("data-drop-enabled")).toBe(true);
        expect(tab.getAttribute("data-board-stage")).not.toBeNull();
      }
      const closed = tabs.find((tab) => tab.getAttribute("aria-selected") !== "true");
      if (!closed) throw new Error("no closed tab");
      fireEvent.click(closed);
      expect(closed.getAttribute("aria-selected")).toBe("true");
      expect(within(list).getAllByRole("tab").filter((tab) => tab.getAttribute("aria-selected") === "true")).toEqual([closed]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("marks an overdue card with the 1px destructive edge, not a tinted ground", async () => {
    const { api } = stubApi([item({ status: "planned", status_resolved: "overdue", runStatus: undefined, runId: undefined, runHistory: undefined })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} />));
    const card = await screen.findByTestId("work-board-card");
    expect(classes(card)).toEqual(expect.arrayContaining(["outline", "outline-destructive-fill", "bg-card"]));
    expect(card.className).not.toMatch(/bg-destructive/);
  });
});
